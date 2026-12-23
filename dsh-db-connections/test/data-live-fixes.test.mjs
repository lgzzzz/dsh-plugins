/**
 * 真实数据库联调轮（PG / Mongo / MySQL）在数据服务层修出的缺陷回归：
 *
 * - Mongo distinct 改走 buildResult：单元格 / 二进制 / 字节预算截断，行数上限只报 hasMore；
 * - evaluateScriptOutcome：PG / SQLite 的事务性 DDL 计账（COMMIT / autocommit 才不可回滚）、
 *   PG 显式 BEGIN 在 useTransaction:false 下失败由驱动回滚 → rolledBack:true；
 * - useTransaction:false 的 PG 写语句交给驱动执行前估算（S3），SQLite 仍由宿主拒绝；
 * - 行写 / 分页保留驱动稳定错误码（CONFLICT / FORBIDDEN 等），未知码回落 QUERY_FAILED；
 * - tablePage hasMore 只信驱动多读一行 / 字节预算，恰好满页不再谎报还有下一页；
 * - importRows dryRun 的错误列表同样截断到 100 条并带 errorCount / errorsTruncated；
 * - values：JSON 列空串写成 JSON 字符串 `""`（文本 / 二进制空串保留，其余为 NULL）；
 * - serialize：结果字节预算按 UTF-8 字节数计算（不是 JS 字符数）。
 *
 * 全部使用假适配器；真实库端到端在 test/live/data.live.test.mjs（env gate）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createDataService } from '../src/host/data.ts'
import { buildResult } from '../src/host/serialize.ts'
import { coerceRow, coerceValue } from '../src/host/values.ts'
import { DbError } from '../src/host/errors.ts'

/** 连接记录。 */
function record(id, type = 'mysql', extra = {}) {
  return {
    id,
    name: id,
    type,
    allowWrites: true,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

/** 单条成功语句结果。 */
function ok(index, extra = {}) {
  return { index, ok: true, affectedRows: 1, durationMs: 1, ...extra }
}

/** 单条失败语句结果。 */
function fail(index, message = 'boom', code = 'QUERY_FAILED') {
  return { index, ok: false, error: { code, message }, durationMs: 1 }
}

/** 默认表结构：单列主键 id。 */
function describeDefault() {
  return {
    columns: [
      { name: 'id', dataType: 'int', nullable: false, defaultValue: null, key: 'PK', position: 1 },
      { name: 'v', dataType: 'text', nullable: true, defaultValue: null, key: null, position: 2 },
    ],
    indexes: [{ name: 'PRIMARY', unique: true, primary: true, columns: ['id'] }],
    foreignKeys: [],
  }
}

/** 构造门面 + 假适配器（只走服务层逻辑，不碰真实数据库）。 */
function harness(records, adapter) {
  const history = []
  const calls = { runStatements: [], describe: [] }
  const connections = {
    requireRecord(id) {
      const found = records.find(item => item.id === id)
      if (found === undefined) throw new DbError('NOT_FOUND', `找不到连接 ${String(id)}`)
      return found
    },
  }
  const context = {
    connections,
    pool: {
      async run(connection, task) {
        return await task(adapter)
      },
    },
    history: { add: async entry => { history.push(entry) } },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  }
  return { data: createDataService(context), calls, history }
}

/** 通用 SQL 假适配器：默认 describe 返回单主键表；runStatements 由调用方给结果或函数。 */
function sqlAdapter(options = {}) {
  const calls = { runStatements: [], describe: [] }
  const adapter = {
    type: options.type ?? 'postgres',
    calls,
    async test() { return { serverVersion: 'x', latencyMs: 1 } },
    async listDatabases() { return [{ name: 'db' }] },
    async listSchemas() { return [{ name: 'public' }] },
    async listTables() { return [] },
    async describe(args) {
      calls.describe.push(args)
      return options.describe ?? describeDefault()
    },
    async runStatements(args) {
      calls.runStatements.push(args)
      if (typeof options.results === 'function') return await options.results(args)
      if (options.results !== undefined) return options.results
      return args.statements.map((_, index) => ok(index))
    },
    async close() {},
  }
  return adapter
}

/** 通用 Mongo 假适配器；distinct 结果由 options.distinct 提供。 */
function mongoAdapter(options = {}) {
  const calls = { distinct: [] }
  const adapter = {
    type: 'mongodb',
    calls,
    async test() { return { serverVersion: '8.0', latencyMs: 1 } },
    async listDatabases() { return [{ name: 'app' }] },
    async listSchemas() { return [{ name: 'app' }] },
    async listTables() { return [] },
    async describe() { return { columns: [], indexes: [], foreignKeys: [] } },
    async runStatements() { return [] },
    async close() {},
    mongo: {
      async find() { throw new Error('unused') },
      async aggregate() { throw new Error('unused') },
      async count() { return 0 },
      async write() { return { matched: 0, modified: 0, inserted: 0, deleted: 0 } },
      async distinct(args) {
        calls.distinct.push(args)
        return await options.distinct(args)
      },
    },
  }
  return adapter
}

// ---------------------------------------------------------------------------
// Mongo distinct：buildResult 统一截断与 hasMore / truncated 分离
// ---------------------------------------------------------------------------

test('Mongo distinct：长字符串 / 二进制走 buildResult 截断，行数上限只报 hasMore', async () => {
  const recordMongo = record('m1', 'mongodb', { database: 'app' })
  const adapter = mongoAdapter({
    distinct: async args => {
      if (args.field === 'long') return ['L'.repeat(70000), 'short']
      if (args.field === 'bin') return [Buffer.alloc(5000, 7)]
      return ['alpha', 'beta', 'gamma']
    },
  })
  const { data } = harness([recordMongo], adapter)

  // 长字符串：单格 64 KiB 上限（65535 字符 + 截断标记），truncated:true；第 2 个值也被行数上限截掉。
  const long = await data.query({
    connectionId: 'm1',
    operation: { op: 'distinct', collection: 'c', field: 'long' },
    maxRows: 1,
  })
  assert.equal(long.ok, true)
  assert.deepEqual(long.result.columns, [{ name: 'long', dataType: 'string' }])
  assert.equal(long.result.rows.length, 1)
  assert.equal(long.result.rows[0][0].length, 65548)
  assert.match(long.result.rows[0][0], /…\[truncated\]$/)
  assert.equal(long.result.truncated, true)
  assert.equal(long.result.hasMore, true)
  assert.equal(long.result.rowCount, 1)

  // 二进制：4 KiB 预览，base64 只保留前 4096 字节。
  const bin = await data.query({
    connectionId: 'm1',
    operation: { op: 'distinct', collection: 'c', field: 'bin' },
    maxRows: 5,
  })
  assert.equal(bin.ok, true)
  assert.equal(bin.result.rows[0][0].type, 'binary')
  assert.equal(bin.result.rows[0][0].bytes, 5000)
  assert.equal(bin.result.rows[0][0].truncated, true)
  assert.equal(Buffer.from(bin.result.rows[0][0].base64, 'base64').byteLength, 4096)
  assert.equal(bin.result.truncated, true)
  assert.equal(bin.result.hasMore, undefined)

  // 行数上限命中：只有 hasMore，truncated 为 false（没有单元格被切）。
  const limited = await data.query({
    connectionId: 'm1',
    operation: { op: 'distinct', collection: 'c', field: 'name' },
    maxRows: 2,
  })
  assert.equal(limited.ok, true)
  assert.deepEqual(limited.result.rows, [['alpha'], ['beta']])
  assert.equal(limited.result.rowCount, 2)
  assert.equal(limited.result.truncated, false)
  assert.equal(limited.result.hasMore, true)

  // 未命中上限：hasMore 不出现，truncated 为 false。
  const complete = await data.query({
    connectionId: 'm1',
    operation: { op: 'distinct', collection: 'c', field: 'name' },
    maxRows: 5,
  })
  assert.equal(complete.ok, true)
  assert.equal(complete.result.rows.length, 3)
  assert.equal(complete.result.truncated, false)
  assert.equal('hasMore' in complete.result, false)
})

// ---------------------------------------------------------------------------
// 脚本后果：PG / SQLite 的事务性 DDL、PG 显式 BEGIN 回滚
// ---------------------------------------------------------------------------

test('脚本后果：PG 事务内 DDL 失败随事务回滚不标 irreversible；COMMIT / autocommit 后才不可回滚', async () => {
  const pgRecord = record('pg', 'postgres')

  // 事务内：DDL + INSERT 成功，第三条失败 → 驱动的 ROLLBACK 连 DDL 一起撤销。
  const rollback = harness([pgRecord], sqlAdapter({ results: [ok(0), ok(1), fail(2)] }))
  const inTransaction = await rollback.data.script({
    connectionId: 'pg',
    sql: 'CREATE TABLE app.t (id int); INSERT INTO app.t VALUES (1); INSERT INTO app.t VALUES (bad);',
    approved: true,
  })
  assert.equal(inTransaction.ok, false)
  assert.equal(inTransaction.error.code, 'SCRIPT_PARTIAL_FAILURE')
  assert.equal(inTransaction.failedCount, 1)
  assert.equal(inTransaction.rolledBack, true)
  assert.equal(inTransaction.irreversible, undefined, 'PG 的事务内 DDL 随 ROLLBACK 撤销，不应报 irreversible')
  assert.match(inTransaction.error.hint, /没有留下变更/)

  // 显式 COMMIT 之后再失败：DDL 已随 COMMIT 落库，必须标 irreversible。
  const committed = harness([pgRecord], sqlAdapter({ results: [ok(0), ok(1), fail(2)] }))
  const afterCommit = await committed.data.script({
    connectionId: 'pg',
    sql: 'CREATE TABLE app.t (id int); COMMIT; INSERT INTO app.t VALUES (bad);',
    approved: true,
  })
  assert.equal(afterCommit.ok, false)
  assert.equal(afterCommit.failedCount, 1)
  assert.equal(afterCommit.rolledBack, true)
  assert.equal(afterCommit.irreversible, true)
  assert.doesNotMatch(afterCommit.error.hint, /没有留下变更/)

  // useTransaction:false 的 DDL 立即生效：后续语句失败同样不可回滚。
  const autocommit = harness([pgRecord], sqlAdapter({ results: [ok(0), fail(1)] }))
  const durablyCreated = await autocommit.data.script({
    connectionId: 'pg',
    sql: 'CREATE TABLE app.t (id int); INSERT INTO app.t VALUES (bad);',
    approved: true,
    useTransaction: false,
  })
  assert.equal(durablyCreated.ok, false)
  assert.equal(durablyCreated.rolledBack, false)
  assert.equal(durablyCreated.irreversible, true)
  assert.doesNotMatch(durablyCreated.error.hint, /没有留下变更/)

  // 显式 ROLLBACK 撤销事务内 DDL：不标 irreversible，hint 说明无残留。
  const rolled = harness([pgRecord], sqlAdapter({ results: [ok(0), ok(1), fail(2)] }))
  const afterRollback = await rolled.data.script({
    connectionId: 'pg',
    sql: 'CREATE TABLE app.t (id int); ROLLBACK; INSERT INTO app.t VALUES (bad);',
    approved: true,
  })
  assert.equal(afterRollback.ok, false)
  assert.equal(afterRollback.rolledBack, true)
  assert.equal(afterRollback.irreversible, undefined)
  assert.match(afterRollback.error.hint, /没有留下变更/)

  // SQLite 的 DDL 同样是事务性的；事务外（useTransaction:false）执行成功才算不可回滚。
  const sqliteRecord = record('sq', 'sqlite')
  const sqliteTx = harness([sqliteRecord], sqlAdapter({ type: 'sqlite', results: [ok(0), fail(1)] }))
  const sqliteRolled = await sqliteTx.data.script({
    connectionId: 'sq',
    sql: 'CREATE TABLE t (id int); INSERT INTO t VALUES (bad);',
    approved: true,
  })
  assert.equal(sqliteRolled.irreversible, undefined)
  assert.equal(sqliteRolled.rolledBack, true)

  const sqliteAuto = harness([sqliteRecord], sqlAdapter({ type: 'sqlite', results: [ok(0), fail(1)] }))
  const sqlitePersisted = await sqliteAuto.data.script({
    connectionId: 'sq',
    sql: 'CREATE TABLE t (id int); INSERT INTO t VALUES (bad);',
    approved: true,
    useTransaction: false,
  })
  assert.equal(sqlitePersisted.irreversible, true)
  assert.equal(sqlitePersisted.rolledBack, false)
})

test('脚本后果：PG useTransaction:false 显式 BEGIN 失败时 driver 已回滚 → rolledBack:true', async () => {
  const pgRecord = record('pg', 'postgres')

  const begun = harness([pgRecord], sqlAdapter({ results: [ok(0), ok(1), fail(2)] }))
  const rolled = await begun.data.script({
    connectionId: 'pg',
    sql: 'BEGIN; INSERT INTO t VALUES (1); INSERT INTO t VALUES (bad);',
    approved: true,
    useTransaction: false,
  })
  assert.equal(rolled.ok, false)
  assert.equal(rolled.error.code, 'SCRIPT_PARTIAL_FAILURE')
  assert.equal(rolled.failedCount, 1)
  assert.equal(rolled.rolledBack, true, 'driver 已 ROLLBACK 显式 BEGIN 的事务')
  assert.equal(rolled.irreversible, undefined)
  assert.match(rolled.error.hint, /没有留下变更/)

  // BEGIN → INSERT → COMMIT 后再失败：已提交，不再算回滚。
  const committed = harness([pgRecord], sqlAdapter({ results: [ok(0), ok(1), ok(2), fail(3)] }))
  const afterCommit = await committed.data.script({
    connectionId: 'pg',
    sql: 'BEGIN; INSERT INTO t VALUES (1); COMMIT; INSERT INTO t VALUES (bad);',
    approved: true,
    useTransaction: false,
  })
  assert.equal(afterCommit.ok, false)
  assert.equal(afterCommit.rolledBack, false)
  assert.equal(afterCommit.irreversible, true)

  // BEGIN → INSERT → ROLLBACK 后失败：显式回滚发生过。
  const explicit = harness([pgRecord], sqlAdapter({ results: [ok(0), ok(1), ok(2), fail(3)] }))
  const afterExplicit = await explicit.data.script({
    connectionId: 'pg',
    sql: 'BEGIN; INSERT INTO t VALUES (1); ROLLBACK; INSERT INTO t VALUES (bad);',
    approved: true,
    useTransaction: false,
  })
  assert.equal(afterExplicit.ok, false)
  assert.equal(afterExplicit.rolledBack, true)
  assert.equal(afterExplicit.irreversible, undefined)
})

// ---------------------------------------------------------------------------
// useTransaction:false：PG 交给驱动估算；SQLite 仍由宿主拒绝
// ---------------------------------------------------------------------------

test('useTransaction:false：PG 写语句透传驱动（不预拦），SQLite 仍在宿主拒绝', async () => {
  const pgRecord = record('pg', 'postgres')
  const adapter = sqlAdapter({ type: 'postgres' })
  const pg = harness([pgRecord], adapter)
  const update = await pg.data.execute({
    connectionId: 'pg',
    sql: 'UPDATE t SET v = 1 WHERE id <= 5',
    approved: true,
    useTransaction: false,
  })
  assert.equal(update.ok, true)
  assert.equal(adapter.calls.runStatements.length, 1, 'PG 不应被宿主预拦或额外发 COUNT 探测')
  assert.equal(adapter.calls.runStatements[0].statements[0].sql, 'UPDATE t SET v = 1 WHERE id <= 5')
  assert.equal(adapter.calls.runStatements[0].useTransaction, false)
  assert.equal(adapter.calls.runStatements[0].maxAffectedRows, 500)

  const pgInsertAdapter = sqlAdapter({ type: 'postgres' })
  const pgInsert = harness([pgRecord], pgInsertAdapter)
  const script = await pgInsert.data.script({
    connectionId: 'pg',
    sql: 'INSERT INTO t VALUES (1),(2);',
    useTransaction: false,
    approved: true,
  })
  assert.equal(script.ok, true)
  assert.equal(pgInsertAdapter.calls.runStatements.length, 1)
  assert.equal(pgInsertAdapter.calls.runStatements[0].maxAffectedRows, 500)

  // SQLite 没有可靠的执行前估算：宿主仍在调池前拒绝。
  const sqliteAdapter = sqlAdapter({ type: 'sqlite' })
  const sqlite = harness([record('sq', 'sqlite')], sqliteAdapter)
  const denied = await sqlite.data.execute({
    connectionId: 'sq',
    sql: 'UPDATE t SET v = 1 WHERE id <= 5',
    approved: true,
    useTransaction: false,
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'MULTI_ROW_AFFECTED')
  assert.match(denied.error.message, /无法在执行前确认影响行数/)
  assert.equal(sqliteAdapter.calls.runStatements.length, 0)
})

// ---------------------------------------------------------------------------
// 行写 / 分页：保留驱动稳定错误码
// ---------------------------------------------------------------------------

test('行写与分页保留驱动错误码：CONFLICT / FORBIDDEN 透传，未知码回落 QUERY_FAILED', async () => {
  const pgRecord = record('pg', 'postgres')

  for (const [code, expected] of [['CONFLICT', 'CONFLICT'], ['FORBIDDEN', 'FORBIDDEN'], ['ER_DUP_ENTRY', 'QUERY_FAILED']]) {
    const adapter = sqlAdapter({
      type: 'postgres',
      results: [fail(0, '驱动错误消息', code)],
    })
    const { data } = harness([pgRecord], adapter)

    const inserted = await data.insertRow({ connectionId: 'pg', table: 't', values: { id: 1, v: 'x' } })
    assert.equal(inserted.ok, false)
    assert.equal(inserted.error.code, expected, `insertRow ${code}`)
    assert.equal(inserted.error.message, '驱动错误消息')

    const updated = await data.updateRow({ connectionId: 'pg', table: 't', key: { id: 1 }, changes: { v: 'y' } })
    assert.equal(updated.ok, false)
    assert.equal(updated.error.code, expected, `updateRow ${code}`)
    assert.equal(updated.error.message, '驱动错误消息')

    const deleted = await data.deleteRow({ connectionId: 'pg', table: 't', keys: [{ id: 1 }] })
    assert.equal(deleted.ok, false)
    assert.equal(deleted.error.code, expected, `deleteRow ${code}`)
    assert.equal(deleted.error.message, '驱动错误消息')

    const page = await data.tablePage({ connectionId: 'pg', table: 't' })
    assert.equal(page.ok, false)
    assert.equal(page.error.code, expected, `tablePage ${code}`)
    assert.equal(page.error.message, '驱动错误消息')
  }
})

test('tablePage hasMore 只信驱动：恰好满页不代表还有下一页', async () => {
  const pgRecord = record('pg', 'postgres')
  const full = sqlAdapter({
    type: 'postgres',
    results: [{
      index: 0,
      ok: true,
      columns: [{ name: 'id', dataType: 'int4' }],
      rows: [[1], [2]],
      rowCount: 2,
      durationMs: 1,
    }],
  })
  const exact = harness([pgRecord], full)
  const lastPage = await exact.data.tablePage({ connectionId: 'pg', table: 't', pageSize: 2 })
  assert.equal(lastPage.ok, true)
  assert.equal(lastPage.rows.length, 2)
  assert.equal(lastPage.hasMore, false, '恰好满页但驱动没有多返回一行')

  const more = sqlAdapter({
    type: 'postgres',
    results: [{
      index: 0,
      ok: true,
      columns: [{ name: 'id', dataType: 'int4' }],
      rows: [[1], [2]],
      rowCount: 2,
      hasMore: true,
      durationMs: 1,
    }],
  })
  const hasNext = harness([pgRecord], more)
  const page = await hasNext.data.tablePage({ connectionId: 'pg', table: 't', pageSize: 2 })
  assert.equal(page.ok, true)
  assert.equal(page.hasMore, true)
})

// ---------------------------------------------------------------------------
// importRows dryRun 错误截断
// ---------------------------------------------------------------------------

test('importRows dryRun：错误列表同样截断到 100 条并带 errorCount / errorsTruncated', async () => {
  const mysqlRecord = record('my', 'mysql')
  const adapter = sqlAdapter({
    type: 'mysql',
    describe: {
      columns: [{ name: 'name', dataType: 'varchar', nullable: true, defaultValue: null, key: null, position: 1 }],
      indexes: [],
      foreignKeys: [],
    },
  })
  const { data } = harness([mysqlRecord], adapter)

  const text = JSON.stringify([{ name: 'ok' }, ...Array.from({ length: 105 }, () => 1)])
  const dry = await data.importRows({
    connectionId: 'my',
    table: 'people',
    format: 'json',
    text,
    dryRun: true,
  })
  assert.equal(dry.ok, true)
  assert.equal(dry.total, 106)
  assert.deepEqual(dry.preview, [['ok']])
  assert.equal(dry.errors.length, 100)
  assert.equal(dry.errorCount, 105)
  assert.equal(dry.errorsTruncated, true)
  assert.equal(dry.errors[0].row, 2)
  assert.equal(adapter.calls.runStatements.length, 0, 'dryRun 不写库也不查库')

  const clean = await data.importRows({
    connectionId: 'my',
    table: 'people',
    format: 'json',
    text: '[{"name":"ok"}]',
    dryRun: true,
  })
  assert.equal(clean.ok, true)
  assert.deepEqual(clean.errors, [])
  assert.equal('errorCount' in clean, false)
  assert.equal('errorsTruncated' in clean, false)
})

// ---------------------------------------------------------------------------
// values / serialize
// ---------------------------------------------------------------------------

test('values：JSON 列空串写成 JSON 字符串，文本 / 二进制空串保留，数值空串为 NULL', () => {
  assert.equal(coerceValue('', 'jsonb', 'postgres'), '""')
  assert.equal(coerceValue('', 'json', 'mysql'), '""')
  assert.equal(coerceValue('', 'json', 'sqlite'), '""')
  assert.equal(coerceValue('', 'text', 'postgres'), '')
  assert.equal(coerceValue('', 'varchar', 'mysql'), '')
  assert.equal(coerceValue('', 'blob', 'mysql'), '')
  assert.equal(coerceValue('', 'int', 'mysql'), null)
  assert.equal(coerceValue('', 'decimal(10,2)', 'mysql'), null)
  assert.equal(coerceValue('', 'boolean', 'postgres'), null)

  const row = coerceRow(
    { name: '', meta: '', age: '' },
    [
      { name: 'name', dataType: 'text' },
      { name: 'meta', dataType: 'jsonb' },
      { name: 'age', dataType: 'int' },
    ],
    'postgres',
  )
  assert.deepEqual(row, { name: '', meta: '""', age: null })
})

test('serialize：结果字节预算按 UTF-8 字节计（中文 / 嵌套 JSON）', () => {
  const columns = [{ name: 'v' }]

  // 行成本 = 单元格成本（'你好' 6 字节 + 2 引号 = 8）+ 1 分隔 + 2 行括号 = 11；预算 10 放不下。
  // 旧实现按 JS 字符长度算（2 + 2 + 1 + 2 = 7）会误放行 2 个中文字符。
  const tooSmall = buildResult([['你好']], columns, { maxRows: 10, maxBytes: 10, durationMs: 0 })
  assert.equal(tooSmall.rows.length, 0)
  assert.equal(tooSmall.truncated, true)
  assert.equal(tooSmall.hasMore, true)

  const fits = buildResult([['你好']], columns, { maxRows: 10, maxBytes: 11, durationMs: 0 })
  assert.deepEqual(fits.rows, [['你好']])
  assert.equal(fits.truncated, false)
  assert.equal(fits.hasMore, undefined)

  // 嵌套对象：{"s":"中"} = 12 字节（字符长度只有 10）+ 1 + 2 = 15；预算 14 放不下。
  const nestedCost = Buffer.byteLength(JSON.stringify({ s: '中' }), 'utf8') + 3
  const nestedTooSmall = buildResult([[{ s: '中' }]], columns, { maxRows: 10, maxBytes: nestedCost - 1, durationMs: 0 })
  assert.equal(nestedTooSmall.rows.length, 0)
  assert.equal(nestedTooSmall.truncated, true)
  const nestedFits = buildResult([[{ s: '中' }]], columns, { maxRows: 10, maxBytes: nestedCost, durationMs: 0 })
  assert.deepEqual(nestedFits.rows, [[{ s: '中' }]])
  assert.equal(nestedFits.truncated, false)

  // ASCII 预算：'abcd' = 4 + 2 + 1 + 2 = 9。
  const ascii = buildResult([['abcd']], columns, { maxRows: 10, maxBytes: 9, durationMs: 0 })
  assert.deepEqual(ascii.rows, [['abcd']])
})
