/**
 * 三方审核 A-1 / A-3 / B-4 / B-5 / B-7 的回归用例（E-1 的 1 / 3 / 8 / 9 / 11）。
 *
 * 全部用假适配器注入：这些判定发生在**宿主侧**，不依赖任何真实数据库；
 * 驱动侧的 errno 映射用 `hintForDriverError` 的纯函数断言，服务层的错误码透传用
 * `StatementResult.error.code` 模拟驱动的最终输出。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createSqlDataService } from '../src/host/data-sql.ts'
import { decidePreExecute } from '../src/host/approval.ts'
import { asErrorCode, hintForDriverError } from '../src/host/errors.ts'
import { LIMITS as HOST_LIMITS } from '../src/host/limits.ts'

/** 构造连接记录。 */
function record(id = 'c1', type = 'mysql') {
  return {
    id,
    name: id,
    type,
    allowWrites: true,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

/** 成功语句结果。 */
function ok(index, extra = {}) {
  return { index, ok: true, affectedRows: 1, durationMs: 1, ...extra }
}

/** 失败语句结果。 */
function fail(index, message = 'boom', code = 'QUERY_FAILED') {
  return { index, ok: false, error: { code, message }, durationMs: 1 }
}

/** 默认表结构：id 主键 + v 普通列。 */
const DEFAULT_COLUMNS = [
  { name: 'id', dataType: 'int', nullable: false, defaultValue: null, key: 'PK', position: 1 },
  { name: 'v', dataType: 'int', nullable: true, defaultValue: null, key: null, position: 2 },
]

/** 构造一个只有 SQL 能力的假适配器 + 真实服务层。 */
function harness({ results, type = 'mysql', describeColumns = DEFAULT_COLUMNS } = {}) {
  const calls = { runStatements: [] }
  const adapter = {
    type,
    async test() { return { serverVersion: '8.0.0', latencyMs: 1 } },
    async listDatabases() { return [{ name: 'db' }] },
    async listSchemas() { return [{ name: 'db' }] },
    async listTables() { return [] },
    async describe() {
      return {
        columns: describeColumns,
        indexes: [{ name: 'PRIMARY', unique: true, primary: true, columns: ['id'] }],
        foreignKeys: [],
      }
    },
    async runStatements(options) {
      calls.runStatements.push(options)
      return typeof results === 'function' ? await results(options) : results
    },
    async close() {},
  }
  const connectionRecord = record('c1', type)
  const context = {
    connections: { requireRecord: () => connectionRecord },
    pool: { run: async (_connection, task) => await task(adapter) },
    history: { add: async () => {} },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  }
  return { data: createSqlDataService(context), calls, adapter, connectionRecord }
}

/** 从失败信封里取出错误（失败时给出可读断言）。 */
function errorOf(result) {
  assert.equal(result.ok, false, '期望失败信封，实际是成功')
  return result.error
}

// ===========================================================================
// A-1：MySQL 会话语句的隐式提交必须进 irreversible，hint 不能谎称「没有留下变更」
// ===========================================================================

test('A-1：INSERT; INSERT(失败); SET autocommit=1 → irreversible:true 且 hint 不含「没有留下变更」', async () => {
  const { data } = harness({ results: [ok(0), fail(1), ok(2)] })
  const result = await data.script({
    connectionId: 'c1',
    sql: 'INSERT INTO t VALUES (1); INSERT INTO t VALUES (1); SET autocommit = 1;',
    approved: true,
    stopOnError: false,
  })
  assert.equal(result.ok, false)
  assert.equal(result.failedCount, 1)
  assert.equal(result.rolledBack, true)
  assert.equal(result.irreversible, true, 'SET autocommit=1 会隐式提交在途写入')
  assert.doesNotMatch(result.error.hint, /没有留下变更/)
  assert.match(result.error.hint, /隐式提交|无法撤销/)
})

test('A-1：SET autocommit=0 之后 COMMIT 提交在途写入 → irreversible:true（useTransaction:false 形态）', async () => {
  const { data } = harness({ results: [ok(0), ok(1), fail(2), ok(3)] })
  const result = await data.script({
    connectionId: 'c1',
    sql: 'SET autocommit = 0; INSERT INTO t VALUES (1); INSERT INTO t VALUES (1); COMMIT;',
    approved: true,
    useTransaction: false,
    stopOnError: false,
  })
  assert.equal(result.ok, false)
  assert.equal(result.failedCount, 1)
  assert.equal(result.irreversible, true, '脚本自己关掉 autocommit 后显式 COMMIT，变更已落地')
  assert.doesNotMatch(result.error.hint, /没有留下变更/)
  assert.match(result.error.hint, /隐式提交|显式提交|无法撤销/)
})

test('A-1：BEGIN 隐式提交失败点之前的写入 → irreversible:true', async () => {
  const { data } = harness({ results: [ok(0), fail(1), ok(2)] })
  const result = await data.script({
    connectionId: 'c1',
    sql: 'INSERT INTO t VALUES (1); INSERT INTO t VALUES (1); BEGIN;',
    approved: true,
    stopOnError: false,
  })
  assert.equal(result.ok, false)
  assert.equal(result.rolledBack, true)
  assert.equal(result.irreversible, true, 'BEGIN 会先提交当前事务')
  assert.doesNotMatch(result.error.hint, /没有留下变更/)
  assert.match(result.error.hint, /隐式提交|无法撤销/)
})

test('A-1：START TRANSACTION 隐式提交失败点之前的写入 → irreversible:true', async () => {
  const { data } = harness({ results: [ok(0), fail(1), ok(2)] })
  const result = await data.script({
    connectionId: 'c1',
    sql: 'INSERT INTO t VALUES (1); INSERT INTO t VALUES (1); START TRANSACTION;',
    approved: true,
    stopOnError: false,
  })
  assert.equal(result.ok, false)
  assert.equal(result.irreversible, true)
  assert.doesNotMatch(result.error.hint, /没有留下变更/)
})

test('A-1：不改变事务边界的 SET（@x / sql_mode）不误报 irreversible，hint 仍可说没有留下变更', async () => {
  const { data } = harness({ results: [ok(0), fail(1), ok(2), ok(3)] })
  const result = await data.script({
    connectionId: 'c1',
    sql: "INSERT INTO t VALUES (1); INSERT INTO t VALUES (1); SET @x = 1; SET SESSION sql_mode = 'STRICT_ALL_TABLES';",
    approved: true,
    stopOnError: false,
  })
  assert.equal(result.ok, false)
  assert.equal(result.rolledBack, true)
  assert.equal(result.irreversible, undefined, 'SET @x / sql_mode 不提交在途事务')
  assert.match(result.error.hint, /没有留下变更/)
})

test('A-1：SET @@SESSION.autocommit=1 / 无法静态判断的取值按「已提交」保守处理', async () => {
  for (const setSql of ['SET @@SESSION.autocommit = 1', 'SET autocommit = @@autocommit']) {
    const { data } = harness({ results: [ok(0), fail(1), ok(2)] })
    const result = await data.script({
      connectionId: 'c1',
      sql: `INSERT INTO t VALUES (1); INSERT INTO t VALUES (1); ${setSql};`,
      approved: true,
      stopOnError: false,
    })
    assert.equal(result.irreversible, true, `${setSql} 提交了在途写入`)
    assert.doesNotMatch(result.error.hint, /没有留下变更/, setSql)
  }
})

test('A-1：SET autocommit=0 本身不提交在途写入，不误报 irreversible', async () => {
  const { data } = harness({ results: [ok(0), fail(1), ok(2)] })
  const result = await data.script({
    connectionId: 'c1',
    sql: 'INSERT INTO t VALUES (1); INSERT INTO t VALUES (1); SET autocommit = 0;',
    approved: true,
    stopOnError: false,
  })
  assert.equal(result.ok, false)
  assert.equal(result.rolledBack, true)
  assert.equal(result.irreversible, undefined, '关掉 autocommit 不提交在途事务')
  assert.match(result.error.hint, /没有留下变更/)
})

/** 构造一个只需要 requireRecord 的连接服务。 */
function approvalConnections() {
  return { requireRecord: () => record('c1') }
}

/** 判定一次 db_execute 的审批结果。 */
function decideExecute(sql) {
  return decidePreExecute({ name: 'db_execute', arguments: { connectionId: 'c1', sql } }, approvalConnections())
}

test('A-1：审批文案把 SET autocommit / SET SESSION TRANSACTION / BEGIN / START 标为不可回滚', () => {
  const cases = [
    ['SET autocommit = 1', /不可回滚/u],
    ['SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED', /不可回滚/u],
    ['BEGIN', /不可回滚/u],
    ['START TRANSACTION', /不可回滚/u],
    ['COMMIT', /不可回滚/u],
  ]
  for (const [sql, pattern] of cases) {
    const decision = decideExecute(sql)
    assert.equal(decision?.kind, 'ask', `${sql} 必须弹审批`)
    assert.match(decision.reason, pattern, `${sql} 的审批文案要提示不可回滚`)
  }
  // 反向保护：普通 SET 也是危险语句（弹审批），但不能声称会隐式提交。
  const plainSet = decideExecute('SET @x = 1')
  assert.equal(plainSet?.kind, 'ask')
  assert.doesNotMatch(plainSet.reason, /不可回滚/)
})

// ===========================================================================
// A-3：500 行上限下沉到脚本入口 + useTransaction:false 执行前拒绝
// ===========================================================================

test('A-3：data.script 的单条 UPDATE 影响 600 行 → MULTI_ROW_AFFECTED，不当作成功', async () => {
  const { data, calls } = harness({ results: [ok(0, { affectedRows: 600 })] })
  const result = await data.script({
    connectionId: 'c1',
    sql: 'UPDATE t SET v = 1 WHERE id > 0;',
  })
  const error = errorOf(result)
  assert.equal(error.code, 'MULTI_ROW_AFFECTED')
  assert.match(error.message, /600/)
  assert.match(error.message, /500/)
  // 上限必须真的下发到适配器（不限 script / execute 入口），否则驱动无法在事务内拦截。
  assert.equal(calls.runStatements.length, 1)
  assert.equal(calls.runStatements[0].maxAffectedRows, HOST_LIMITS.multiRowAffected)
  assert.equal(calls.runStatements[0].readOnly, false)
  assert.equal(calls.runStatements[0].useTransaction, true)
})

test('A-3：data.script 的 INSERT … SELECT 影响 5000 行 → MULTI_ROW_AFFECTED 且 hint 说明不是主键语义', async () => {
  const { data } = harness({ results: [ok(0, { affectedRows: 5000 })] })
  const result = await data.script({
    connectionId: 'c1',
    sql: 'INSERT INTO t SELECT * FROM big;',
  })
  const error = errorOf(result)
  assert.equal(error.code, 'MULTI_ROW_AFFECTED')
  assert.match(error.message, /5000/)
  assert.match(error.hint, /影响行数超过上限/)
  assert.doesNotMatch(error.hint, /^这是「主键定位不唯一命中多行」/)
})

test('A-3：data.execute + useTransaction:false 的 600 行 UPDATE 在执行前被拒绝，强更新语句从未下发', async () => {
  const { data, calls } = harness({
    results: options => (options.readOnly === true
      ? [ok(0, { rows: [[600]], rowCount: 1 })]
      : [ok(0, { affectedRows: 600 })]),
  })
  const result = await data.execute({
    connectionId: 'c1',
    sql: 'UPDATE t SET v = 1 WHERE id > 0;',
    useTransaction: false,
  })
  const error = errorOf(result)
  assert.equal(error.code, 'MULTI_ROW_AFFECTED')
  assert.match(error.message, /600/)
  assert.match(error.message, /执行前拒绝/)
  // 只应下发一条只读的 COUNT 预估；真正的 UPDATE 不能被发出（事后报错是假安全）。
  assert.equal(calls.runStatements.length, 1)
  const probe = calls.runStatements[0]
  assert.equal(probe.readOnly, true)
  assert.equal(probe.statements.length, 1)
  assert.match(probe.statements[0].sql, /^SELECT COUNT\(\*\) FROM t WHERE id > 0$/u)
  assert.equal(probe.maxAffectedRows, undefined, '预估查询不是写语句，不传影响行数上限')
  for (const call of calls.runStatements) {
    for (const statement of call.statements) {
      assert.doesNotMatch(statement.sql, /^UPDATE/iu, '执行前拒绝时不能下发写语句')
    }
  }
})

test('A-3：data.execute + useTransaction:false 的 INSERT … SELECT 无法估算 → fail-closed 拒绝且不下发', async () => {
  const { data, calls } = harness({ results: [ok(0, { affectedRows: 5000 })] })
  const result = await data.execute({
    connectionId: 'c1',
    sql: 'INSERT INTO t SELECT * FROM big;',
    useTransaction: false,
  })
  const error = errorOf(result)
  assert.equal(error.code, 'MULTI_ROW_AFFECTED')
  assert.match(error.message, /无法在执行前确认影响行数/u)
  assert.match(error.hint, /useTransaction:true|改用事务/u)
  assert.equal(calls.runStatements.length, 0, '无法估算时不能先执行再说')
})

test('A-3：data.execute + useTransaction:false 的 600 行 VALUES 按字面量元组数在执行前拒绝', async () => {
  const tuples = Array.from({ length: 600 }, (_, index) => `(${index + 1})`).join(',')
  const { data, calls } = harness({ results: [ok(0, { affectedRows: 600 })] })
  const result = await data.execute({
    connectionId: 'c1',
    sql: `INSERT INTO t VALUES ${tuples};`,
    useTransaction: false,
  })
  const error = errorOf(result)
  assert.equal(error.code, 'MULTI_ROW_AFFECTED')
  assert.match(error.message, /预计影响 600 行/u)
  assert.equal(calls.runStatements.length, 0)
})

test('A-3 反向保护：useTransaction:false 的小批量写入照常执行，不因上限被误拦', async () => {
  const { data, calls } = harness({ results: [ok(0, { affectedRows: 2 })] })
  const result = await data.execute({
    connectionId: 'c1',
    sql: 'INSERT INTO t VALUES (1), (2);',
    useTransaction: false,
  })
  assert.equal(result.ok, true)
  assert.equal(calls.runStatements.length, 1)
  assert.equal(calls.runStatements[0].useTransaction, false)
  assert.equal(calls.runStatements[0].maxAffectedRows, HOST_LIMITS.multiRowAffected)
})

// ===========================================================================
// B-5：只读路径的 DDL —— 分类器先拒绝；只读事务绝不能被当成 DDL 的兜底
// ===========================================================================

test('B-5：db_query 的 DDL 被客户端侧拒绝（DANGEROUS_SQL），语句不下发', async () => {
  const { data, calls } = harness({ results: [] })
  const result = await data.query({ connectionId: 'c1', sql: 'CREATE TABLE t2 (id INT);' })
  const error = errorOf(result)
  assert.equal(error.code, 'DANGEROUS_SQL')
  assert.equal(error.field, 'sql')
  assert.match(error.message, /只读查询/u)
  assert.equal(calls.runStatements.length, 0, 'DDL 不能在只读查询路径上被下发')
})

test('B-5：只读查询里 MySQL 可执行注释中的 DDL 同样被拒绝，不下发', async () => {
  const { data, calls } = harness({ results: [] })
  const result = await data.query({ connectionId: 'c1', sql: 'SELECT 1 /*!50000 ; DROP TABLE victim */;' })
  const error = errorOf(result)
  assert.equal(error.code, 'DANGEROUS_SQL')
  assert.match(error.message, /只读查询/u)
  assert.equal(calls.runStatements.length, 0)
})

test('B-5：字符串字面量里的 /*! … */ 不是可执行注释，不能被误判成只读路径的写语句', async () => {
  const { data, calls } = harness({ results: [ok(0, { rows: [['literal']], rowCount: 1 })] })
  const result = await data.query({
    connectionId: 'c1',
    sql: "SELECT '/*!50000 DROP TABLE victim */' AS literal;",
  })
  assert.equal(result.ok, true, '字符串字面量不会被服务端执行，只读查询应放行')
  assert.equal(calls.runStatements.length, 1)
  assert.equal(calls.runStatements[0].readOnly, true)
})

test('B-5：纯读脚本传 readOnly:true；含 DDL 的脚本不用只读事务兜底（READ ONLY 不阻止 DDL）', async () => {
  const read = harness({ results: [ok(0, { rows: [[1]], rowCount: 1 }), ok(1, { rows: [[1]], rowCount: 1 })] })
  const readResult = await read.data.script({ connectionId: 'c1', sql: 'SELECT 1; SELECT 2;' })
  assert.equal(readResult.ok, true)
  assert.equal(read.calls.runStatements[0].readOnly, true)
  assert.equal(read.calls.runStatements[0].maxAffectedRows, undefined)

  const dangerous = harness({ results: [ok(0, { affectedRows: 0 })] })
  const dangerousResult = await dangerous.data.script({
    connectionId: 'c1',
    sql: 'CREATE TABLE t2 (id INT);',
    approved: true,
  })
  assert.equal(dangerousResult.ok, true)
  assert.equal(dangerous.calls.runStatements[0].readOnly, false, '含 DDL 的脚本不能用 READ ONLY 事务')
})

test('B-5：只读查询确实以 readOnly:true 下发（只读事务仍然启用，只是不再充当 DDL 兜底）', async () => {
  const { data, calls } = harness({ results: [ok(0, { rows: [[1]], rowCount: 1 })] })
  const result = await data.query({ connectionId: 'c1', sql: 'SELECT 1;' })
  assert.equal(result.ok, true)
  assert.equal(calls.runStatements[0].readOnly, true)
})

// ===========================================================================
// B-7：errno 映射（1062 / 1451 / 1452 / 3819 → CONFLICT）与 db_query 错误码透传
// ===========================================================================

test('B-7：1062 / 1451 / 1452 / 3819 → CONFLICT，detail 只留 errno / SQLSTATE 不回显英文原文', () => {
  const cases = [
    { errno: 1062, sqlState: '23000', message: "Duplicate entry '3' for key 'PRIMARY'", hint: /唯一约束|重复键/u },
    { errno: 1451, sqlState: '23000', message: 'Cannot delete or update a parent row: a foreign key constraint fails', hint: /外键/u },
    { errno: 1452, sqlState: '23000', message: 'Cannot add or update a child row: a foreign key constraint fails', hint: /外键/u },
    { errno: 3819, sqlState: 'HY000', message: 'Check constraint t_chk_1 is violated.', hint: /CHECK/u },
  ]
  for (const item of cases) {
    const mapped = hintForDriverError(item.message, { errno: item.errno, sqlState: item.sqlState })
    assert.equal(mapped.code, 'CONFLICT', `errno ${item.errno}`)
    assert.match(mapped.hint, item.hint)
    assert.equal(
      mapped.detail,
      `MySQL errno ${item.errno} / SQLSTATE ${item.sqlState}`,
      `errno ${item.errno} 的 detail 只给可诊断码`,
    )
    assert.doesNotMatch(mapped.detail, /Duplicate entry|foreign key constraint|Check constraint/u)
    assert.doesNotMatch(mapped.hint, /Duplicate entry|foreign key constraint|Check constraint/u)
  }
})

test('B-7：权限 / 表不存在仍映射 FORBIDDEN / QUERY_FAILED，detail 不含驱动英文原文', () => {
  const forbidden = [
    { errno: 1044, mapped: hintForDriverError("Access denied for user 'app'@'%' to database 'x'", { errno: 1044, sqlState: '42000' }) },
    { errno: 1142, mapped: hintForDriverError("INSERT command denied to user 'app'@'%' for table 't'", { errno: 1142, sqlState: '42000' }) },
  ]
  for (const { errno, mapped } of forbidden) {
    assert.equal(mapped.code, 'FORBIDDEN')
    assert.doesNotMatch(mapped.detail, /Access denied|command denied/u)
    assert.equal(mapped.detail, `MySQL errno ${errno} / SQLSTATE 42000`)
  }
  const missing = hintForDriverError("Table 'db.t' doesn't exist", { errno: 1146, sqlState: '42S02' })
  assert.equal(missing.code, 'QUERY_FAILED')
  assert.equal(missing.detail, 'MySQL errno 1146 / SQLSTATE 42S02')
  assert.doesNotMatch(missing.detail, /doesn't exist/u)
  // SQLSTATE 形态校验：mysql2 的 ER_* 错误名不能被当成 SQLSTATE 拼进 detail。
  const byName = hintForDriverError("Table 'db.t' doesn't exist", { code: 'ER_NO_SUCH_TABLE' })
  assert.equal(byName.code, 'QUERY_FAILED')
  assert.doesNotMatch(byName.detail, /SQLSTATE ER_/u)
})

test('B-7：db_query 透传驱动的稳定错误码（TIMEOUT / CONFLICT / FORBIDDEN），不再塌缩成 QUERY_FAILED', async () => {
  const cases = [
    ['TIMEOUT', '查询执行超时'],
    ['CONFLICT', '违反唯一约束'],
    ['FORBIDDEN', '没有该表的操作权限'],
  ]
  for (const [code, message] of cases) {
    const { data } = harness({ results: [{ index: 0, ok: false, error: { code, message }, durationMs: 1 }] })
    const result = await data.query({ connectionId: 'c1', sql: 'SELECT 1;' })
    const error = errorOf(result)
    assert.equal(error.code, code, `db_query 必须保留 ${code}`)
    assert.equal(error.message, message)
  }
  // 未知 / 驱动原名的 code 不可信：回落 QUERY_FAILED。
  const unknown = harness({ results: [{ index: 0, ok: false, error: { code: 'ER_DUP_ENTRY', message: 'boom' }, durationMs: 1 }] })
  assert.equal(errorOf(await unknown.data.query({ connectionId: 'c1', sql: 'SELECT 1;' })).code, 'QUERY_FAILED')
  // asErrorCode 只接受本插件定义的稳定错误码。
  assert.equal(asErrorCode('TIMEOUT'), 'TIMEOUT')
  assert.equal(asErrorCode('ER_DUP_ENTRY'), undefined)
  assert.equal(asErrorCode(1062), undefined)
  assert.equal(asErrorCode(undefined), undefined)
})

test('B-7：SELECT SLEEP 超时走 TIMEOUT（不是 QUERY_FAILED），且查询在只读路径下发', async () => {
  const { data, calls } = harness({
    results: [{ index: 0, ok: false, error: { code: 'TIMEOUT', message: '查询超过 1000 毫秒未完成，已中断' }, durationMs: 1001 }],
  })
  const result = await data.query({ connectionId: 'c1', sql: 'SELECT SLEEP(8);', timeoutMs: 1000 })
  const error = errorOf(result)
  assert.equal(error.code, 'TIMEOUT')
  assert.notEqual(error.code, 'QUERY_FAILED')
  assert.equal(calls.runStatements[0].readOnly, true)
  assert.equal(calls.runStatements[0].statements[0].sql, 'SELECT SLEEP(8)')
})

// ===========================================================================
// B-4：500 行上限常量化，MULTI_ROW_AFFECTED 的两种语义在 hint 上可区分
// ===========================================================================

test('B-4：HOST_LIMITS.multiRowAffected 是唯一来源且等于 500；超限 hint 明确分类', async () => {
  assert.equal(HOST_LIMITS.multiRowAffected, 500)
  const { data } = harness({ results: [ok(0, { affectedRows: HOST_LIMITS.multiRowAffected + 1 })] })
  const result = await data.script({ connectionId: 'c1', sql: 'UPDATE t SET v = 1 WHERE id > 0;' })
  const error = errorOf(result)
  assert.equal(error.code, 'MULTI_ROW_AFFECTED')
  assert.ok(error.hint.startsWith('这是「影响行数超过上限」'), `hint 要先说清是哪一种语义：${error.hint}`)
  assert.match(error.hint, new RegExp(`上限为 ${HOST_LIMITS.multiRowAffected} 行`, 'u'))
})

test('B-4：主键定位不唯一的 MULTI_ROW_AFFECTED 用相反的分类文案，两种语义可区分', async () => {
  const { data } = harness({ results: [ok(0, { affectedRows: 2 })] })
  const result = await data.updateRow({
    connectionId: 'c1',
    table: 't',
    key: { id: 1 },
    changes: { v: 2 },
  })
  const error = errorOf(result)
  assert.equal(error.code, 'MULTI_ROW_AFFECTED')
  assert.match(error.message, /定位条件没有唯一确定一行/u)
  assert.ok(error.hint.startsWith('这是「主键定位不唯一命中多行」'), `hint 要先说清是哪一种语义：${error.hint}`)

  const overLimit = harness({ results: [ok(0, { affectedRows: 600 })] })
  const over = errorOf(await overLimit.data.script({ connectionId: 'c1', sql: 'UPDATE t SET v = 1 WHERE id > 0;' }))
  // 两条 hint 互为正反：用开头分类即可区分，不会让模型去改 key 而不是缩小 WHERE。
  assert.notEqual(error.hint.slice(0, 12), over.hint.slice(0, 12))
  assert.match(over.hint, /缩小 WHERE/u)
})
