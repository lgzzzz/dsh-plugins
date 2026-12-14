/**
 * task-19 回归：脚本信封的真实后果（P1-2 / P2-8 / P3-4）、导入导出保真
 * （P1-4 负数 CSV、P2-11 JSON 标量、P2-12 二进制、P2-13 超长 DECIMAL）、
 * 导入错误定位（P3-6）与元数据取消兜底（P3-3）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createSqlDataService } from '../src/host/data-sql.ts'
import { stringifyCsv } from '../src/host/csv.ts'
import { coerceValue, parseJsonText } from '../src/host/values.ts'
import { toCsv, toJson, toSqlInsert } from '../src/client/export-formats.ts'
import { DbError } from '../src/host/errors.ts'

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
function fail(index, message = 'boom') {
  return { index, ok: false, error: { code: 'QUERY_FAILED', message }, durationMs: 1 }
}

/** 构造一个只有 SQL 能力的假适配器 + 真实服务层。 */
function harness({ results, describeColumns, listTables, type = 'mysql' } = {}) {
  const calls = { runStatements: [], describe: 0, listTables: 0 }
  const adapter = {
    type,
    async test() { return { serverVersion: '8.0.0', latencyMs: 1 } },
    async listDatabases() { return [{ name: 'db' }] },
    async listSchemas() { return [{ name: 'db' }] },
    async listTables() {
      calls.listTables += 1
      if (typeof listTables === 'function') return await listTables()
      return []
    },
    async describe() {
      calls.describe += 1
      return {
        columns: describeColumns ?? [
          { name: 'id', dataType: 'int', nullable: false, defaultValue: null, key: 'PK', position: 1 },
        ],
        indexes: [],
        foreignKeys: [],
      }
    },
    async runStatements(options) {
      calls.runStatements.push(options)
      return typeof results === 'function' ? await results(options) : results
    },
    async close() {},
  }
  const context = {
    connections: { requireRecord: id => record(String(id), type) },
    pool: { run: async (_connection, task) => await task(adapter) },
    history: { add: async () => {} },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  }
  return { data: createSqlDataService(context), adapter, calls }
}

// ---------------------------------------------------------------------------
// P1-2 / P2-8 / P3-4：脚本失败信封的真实后果
// ---------------------------------------------------------------------------

test('P1-2：失败之后的 DDL 隐式提交写入时，irreversible:true 且 hint 不再谎称没有留下变更', async () => {
  const { data } = harness({ results: [ok(0), fail(1), ok(2), ok(3)] })
  const result = await data.script({
    connectionId: 'c1',
    sql: 'INSERT INTO t VALUES (1); INSERT INTO t VALUES (1); CREATE TABLE t2 (id INT); INSERT INTO t VALUES (2);',
    approved: true,
    stopOnError: false,
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'SCRIPT_PARTIAL_FAILURE')
  assert.equal(result.failedCount, 1)
  assert.equal(result.rolledBack, true)
  assert.equal(result.irreversible, true)
  assert.doesNotMatch(result.error.hint, /没有留下变更/)
  assert.match(result.error.hint, /无法撤销|核对数据库/)
})

test('P2-8：DDL 在失败点之前时 hint 说明变更已提交，不再声称无变更', async () => {
  const { data } = harness({ results: [ok(0), ok(1), fail(2)] })
  const result = await data.script({
    connectionId: 'c1',
    sql: 'INSERT INTO t VALUES (1); CREATE TABLE t2 (id INT); INSERT INTO t VALUES (1);',
    approved: true,
  })
  assert.equal(result.ok, false)
  assert.equal(result.irreversible, true)
  assert.equal(result.rolledBack, true)
  assert.doesNotMatch(result.error.hint, /没有留下变更/)
  assert.match(result.error.hint, /隐式提交|无法撤销/)
})

test('P3-4：失败前只有空 BEGIN 时不误标 irreversible，hint 才说没有留下变更', async () => {
  const { data } = harness({ results: [ok(0), ok(1), fail(2)] })
  const result = await data.script({
    connectionId: 'c1',
    sql: 'BEGIN; INSERT INTO t VALUES (1); INSERT INTO t VALUES (1);',
    approved: true,
  })
  assert.equal(result.ok, false)
  assert.equal(result.rolledBack, true)
  assert.equal(result.irreversible, undefined)
  assert.match(result.error.hint, /没有留下变更/)
})

test('P1-2：useTransaction:false 的已提交写入标记 irreversible；纯读失败不误报', async () => {
  const write = harness({ results: [ok(0), fail(1)] })
  const committed = await write.data.script({
    connectionId: 'c1',
    sql: 'INSERT INTO t VALUES (1); INSERT INTO t VALUES (1);',
    useTransaction: false,
  })
  assert.equal(committed.ok, false)
  assert.equal(committed.rolledBack, false)
  assert.equal(committed.irreversible, true)
  assert.doesNotMatch(committed.error.hint, /没有留下变更/)

  const read = harness({ results: [ok(0), fail(1)] })
  const readOnly = await read.data.script({
    connectionId: 'c1',
    sql: 'SELECT 1; SELECT 2;',
    useTransaction: false,
  })
  assert.equal(readOnly.ok, false)
  assert.equal(readOnly.irreversible, undefined, '没有写入时不应夸大风险')
  assert.match(readOnly.error.hint, /未检测到已提交的数据变更/)
})

test('P1-2：脚本内 COMMIT 提交了待提交写入，之后失败仍标 irreversible', async () => {
  const { data } = harness({ results: [ok(0), fail(1), ok(2)] })
  const result = await data.script({
    connectionId: 'c1',
    sql: 'INSERT INTO t VALUES (1); INSERT INTO t VALUES (1); COMMIT;',
    approved: true,
    stopOnError: false,
  })
  assert.equal(result.ok, false)
  assert.equal(result.rolledBack, true)
  assert.equal(result.irreversible, true)
  assert.doesNotMatch(result.error.hint, /没有留下变更/)
})

// ---------------------------------------------------------------------------
// P2-9：db_execute 单条写语句的 500 行上限（交给 MySQL 适配器在事务内回滚）
// ---------------------------------------------------------------------------

test('P2-9：含写语句的调用都传 maxAffectedRows=500（不限入口与方言），只读路径不传', async () => {
  const mysql = harness({ results: [ok(0, { affectedRows: 1 })] })
  const executed = await mysql.data.execute({ connectionId: 'c1', sql: 'DELETE FROM t WHERE id < 10' })
  assert.equal(executed.ok, true)
  assert.equal(mysql.calls.runStatements[0].maxAffectedRows, 500)

  // 多条语句走脚本入口：上限同样下沉到宿主侧（A-3，不再只限 db_execute）。
  const script = harness({ results: [ok(0), ok(1)] })
  await script.data.script({ connectionId: 'c1', sql: 'DELETE FROM t WHERE id=1; DELETE FROM t WHERE id=2;' })
  assert.equal(script.calls.runStatements[0].maxAffectedRows, 500)

  // 只读 db_execute 不是写入，不传上限。
  const read = harness({ results: [ok(0)] })
  await read.data.execute({ connectionId: 'c1', sql: 'SELECT 1' })
  assert.equal(read.calls.runStatements[0].maxAffectedRows, undefined)

  // PG / SQLite 也传：宿主侧统一传参，驱动未实现时由宿主侧结果二次校验兜底。
  const postgres = harness({ type: 'postgres', results: [ok(0)] })
  const pg = await postgres.data.execute({ connectionId: 'c1', sql: 'DELETE FROM t WHERE id < 10' })
  assert.equal(pg.ok, true)
  assert.equal(postgres.calls.runStatements[0].maxAffectedRows, 500)
})

// ---------------------------------------------------------------------------
// P1-4：CSV 公式转义只对字符串生效，客户端与宿主规则一致
// ---------------------------------------------------------------------------

test('P1-4：负数 / 负大整数原样导出，非数值的 "-" 开头文本才加公式前缀；两份实现一致', () => {
  const columns = [{ name: 'v' }]
  assert.equal(toCsv(columns, [[-5]]), 'v\r\n-5')
  assert.equal(toCsv(columns, [[-2147483648]]), 'v\r\n-2147483648')
  // 数据库把 BIGINT / DECIMAL 以字符串返回时同样是数值文本，不能加前缀。
  assert.equal(toCsv(columns, [['-5']]), 'v\r\n-5')
  assert.equal(toCsv(columns, [['-2147483648']]), 'v\r\n-2147483648')
  assert.equal(toCsv(columns, [['-0.0000000001']]), 'v\r\n-0.0000000001')
  assert.equal(toCsv(columns, [['-1+1']]), "v\r\n'-1+1")
  assert.equal(toCsv(columns, [['=1+1']]), "v\r\n'=1+1")
  assert.equal(toCsv(columns, [[true]]), 'v\r\ntrue')
  // 客户端导出与宿主 stringifyCsv 对同一行给出相同结果（表头之外的部分）。
  for (const row of [[-5, 1.5, true], ['-5', '=x', '@y']]) {
    const clientRow = toCsv([{ name: 'a' }, { name: 'b' }, { name: 'c' }], [row]).split('\r\n')[1]
    const hostRow = stringifyCsv([row])
    assert.equal(clientRow, hostRow)
  }
})

// ---------------------------------------------------------------------------
// P2-11：JSON 列顶层标量按列类型序列化
// ---------------------------------------------------------------------------

test('P2-11：JSON 列标量在 CSV / SQL 导出中保持 JSON 形态，导入端可解析', () => {
  const columns = [{ name: 'doc', dataType: '245' }]
  assert.equal(toCsv(columns, [['s']]), 'doc\r\n"""s"""')
  assert.equal(toCsv(columns, [[42]]), 'doc\r\n42')
  assert.equal(toCsv(columns, [[true]]), 'doc\r\ntrue')
  assert.equal(toCsv(columns, [[{ k: [1, 2] }]]), 'doc\r\n"{""k"":[1,2]}"')
  assert.equal(
    toSqlInsert('t', columns, [['s']], 'mysql'),
    'INSERT INTO `t` (`doc`) VALUES (\'"s"\');',
  )
  // 导入端：合法 JSON 文本原样交给数据库；普通字符串序列化成 JSON 字符串。
  assert.equal(coerceValue('"s"', '245', 'mysql'), '"s"')
  assert.equal(coerceValue('42', '245', 'mysql'), '42')
  assert.equal(coerceValue('true', '245', 'mysql'), 'true')
  assert.equal(coerceValue('{"k":[1,2]}', 'json', 'mysql'), '{"k":[1,2]}')
  assert.equal(coerceValue('s', 'json', 'mysql'), '"s"')
  assert.equal(coerceValue(42, 'json', 'mysql'), '42')
})

test('P2-11：JSON 导出（toJson）保留 JSON 值形态，字符串标量不会丢引号', () => {
  const columns = [{ name: 'doc', dataType: 'json' }]
  assert.deepEqual(JSON.parse(toJson(columns, [['s'], [42], [true]])), [
    { doc: 's' },
    { doc: 42 },
    { doc: true },
  ])
})

// ---------------------------------------------------------------------------
// P2-12：二进制导出与导入对齐为 0x<hex>
// ---------------------------------------------------------------------------

test('P2-12：CSV / JSON 导出的二进制为 0x<hex>，导入端解码回字节', () => {
  const binary = { type: 'binary', bytes: 3, base64: 'AP8Q' }
  assert.equal(toCsv([{ name: 'bin' }], [[binary]]), 'bin\r\n0x00ff10')
  assert.deepEqual(JSON.parse(toJson([{ name: 'bin' }], [[binary]])), [{ bin: '0x00ff10' }])
  assert.equal(
    toSqlInsert('t', [{ name: 'bin' }], [[binary]], 'mysql'),
    "INSERT INTO `t` (`bin`) VALUES (X'00ff10');",
  )
  const decoded = coerceValue('0x00ff10', 'blob', 'mysql')
  assert.ok(Buffer.isBuffer(decoded))
  assert.equal(decoded.toString('hex'), '00ff10')
  // 旧版 JSON 导出的 {type:'binary'} 仍然接受。
  const legacy = coerceValue(binary, 'varbinary(8)', 'mysql')
  assert.equal(legacy.toString('hex'), '00ff10')
})

// ---------------------------------------------------------------------------
// P2-13：JSON 导入的超长 DECIMAL 字面量保精度
// ---------------------------------------------------------------------------

test('P2-13：未加引号的超长小数经 parseJsonText 保留为字符串，普通数字不受影响', () => {
  const parsed = parseJsonText(
    '{"dec":12345678901234567890.1234567890,"n":1.5,"exp":1e3,"int":42,"big":9007199254740993}',
  )
  assert.equal(parsed.dec, '12345678901234567890.1234567890')
  assert.equal(parsed.n, 1.5)
  assert.equal(parsed.exp, 1000)
  assert.equal(parsed.int, 42)
  assert.equal(parsed.big, '9007199254740993')
  // 不动 JSON 字符串内容。
  assert.equal(parseJsonText('{"s":"12345678901234567890.1234567890"}').s, '12345678901234567890.1234567890')
})

// ---------------------------------------------------------------------------
// P3-6：导入错误定位 / 截断标记 / 不存在的表
// ---------------------------------------------------------------------------

test('P3-6：数据库级错误映射回源文件行号', async () => {
  const { data } = harness({
    describeColumns: [{ name: 'id', dataType: 'int', nullable: false, defaultValue: null, key: 'PK', position: 1 }],
    results: [{ index: 0, ok: false, error: { code: 'QUERY_FAILED', message: "Duplicate entry '3' for key 'PRIMARY' at row 2" }, durationMs: 1 }],
  })
  const result = await data.importRows({
    connectionId: 'c1',
    table: 't',
    format: 'csv',
    text: 'id\n2\n3\n4\n',
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'IMPORT_FAILED')
  assert.match(result.error.message, /第 3 行/)
  assert.match(result.error.detail, /整批已回滚/)
  assert.match(result.error.hint, /stopOnError/)
})

test('P3-6：导入不存在的表给出 NOT_FOUND，而不是「表中没有列」', async () => {
  const { data } = harness({ describeColumns: [] })
  const result = await data.importRows({
    connectionId: 'c1',
    table: 'missing',
    format: 'csv',
    text: 'id\n1\n',
  })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'NOT_FOUND')
  assert.match(result.error.message, /不存在/)
})

test('P3-6：errors 超过 100 条时带 errorsTruncated / errorCount 标记', async () => {
  const badRows = Array.from({ length: 125 }, (_, index) => `${index + 2},extra`).join('\n')
  const { data } = harness({
    describeColumns: [{ name: 'id', dataType: 'int', nullable: true, defaultValue: null, key: null, position: 1 }],
    results: [{ index: 0, ok: true, affectedRows: 1, durationMs: 1 }],
  })
  const result = await data.importRows({
    connectionId: 'c1',
    table: 't',
    format: 'csv',
    text: `id\n${badRows}\n1\n`,
    stopOnError: false,
  })
  assert.equal(result.ok, true)
  assert.equal(result.inserted, 1)
  assert.equal(result.errors.length, 100)
  assert.equal(result.errorCount, 125)
  assert.equal(result.errorsTruncated, true)
})

// ---------------------------------------------------------------------------
// P3-3：元数据读取的取消兜底
// ---------------------------------------------------------------------------

test('P3-3：listTables / describe 在 abort 后立即返回 CANCELLED（不等适配器）', async () => {
  const never = () => new Promise(() => {})
  const { data } = harness({ listTables: never })
  const controller = new AbortController()
  const pending = data.listTables({ connectionId: 'c1', signal: controller.signal })
  controller.abort()
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'CANCELLED')

  const already = new AbortController()
  already.abort()
  const tables = await data.listTables({ connectionId: 'c1', signal: already.signal })
  assert.equal(tables.ok, false)
  assert.equal(tables.error.code, 'CANCELLED')

  // describe 同样是元数据读取，取消后不能一直挂着（适配器此处用同一个 never Promise 模拟）。
  const describeController = new AbortController()
  const describePending = data.describe({ connectionId: 'c1', table: 't', signal: describeController.signal })
  describeController.abort()
  const description = await describePending
  assert.equal(description.ok, false)
  assert.equal(description.error.code, 'CANCELLED')

  assert.throws(
    () => { throw new DbError('CANCELLED', 'x') },
    error => error instanceof DbError && error.code === 'CANCELLED',
  )
})
