/**
 * 数据服务层边界覆盖（补充未覆盖分支，不改动产品代码）：
 *
 * - 门面分派：Redis / MongoDB 的元数据与不支持操作信封、直接写接口、unwrap；
 * - SQL：分页 page/pageSize 边界、元数据失败与取消、脚本 ROLLBACK / CALL 后果、
 *   count 失败告警、主键缓存淘汰、行写入参数校验、导入源 / mapping / 上限错误；
 * - NoSQL：Mongo 读 / 写参数形状与嵌套上限、count 分支、BigInt 预览兜底、
 *   Redis scan / get / command / write 的参数校验、审批与失败历史；
 * - serialize：行数 / 字节 / 单元格 / 二进制截断，BigInt / Date / NaN / 深层嵌套；
 * - values：JSON 精度改写、布尔 / 数值 / 二进制转换的方言差异；
 * - csv：BOM / CRLF / 字段内换行，以及无法 JSON 化 / String 化的值；
 * - history：clear(connectionId) / clear() 的清理范围。
 *
 * 本机没有真实数据库：全部使用假适配器 / 假驱动，服务方法结论标注「未实测」。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDataService, unwrap } from '../src/host/data.ts'
import { createSqlDataService } from '../src/host/data-sql.ts'
import {
  createMongoDataService,
  createRedisDataService,
  readMongoOperation,
  readMongoWriteOperation,
} from '../src/host/data-nosql.ts'
import { dialectOf } from '../src/host/data-shared.ts'
import { buildResult, normalizeRedisReply } from '../src/host/serialize.ts'
import {
  coerceRow,
  coerceValue,
  isBinaryDataType,
  isJsonDataType,
  parseJsonText,
} from '../src/host/values.ts'
import { escapeCsvCell, parseCsv, stringifyCsv } from '../src/host/csv.ts'
import { createHistoryStore } from '../src/host/history.ts'
import { LIMITS } from '../src/protocol.ts'
import { DbError } from '../src/host/errors.ts'

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

/** 把任意异常收口成可断言的错误码。 */
function throwsCode(fn, code) {
  let caught
  assert.throws(fn, error => {
    caught = error
    return error instanceof DbError && error.code === code
  })
  return caught
}

/** 构造连接记录。 */
function record(id, type, extra = {}) {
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

/** 成功语句结果。 */
function okStatement(index, extra = {}) {
  return {
    index,
    ok: true,
    columns: [{ name: 'id', dataType: 'int' }],
    rows: [[index + 1]],
    rowCount: 1,
    durationMs: 1,
    ...extra,
  }
}

/** 失败语句结果。 */
function failStatement(index, message = 'boom') {
  return { index, ok: false, error: { code: 'QUERY_FAILED', message }, durationMs: 1 }
}

/** 默认表结构：单列主键 id。 */
function defaultDescription() {
  return {
    columns: [{ name: 'id', dataType: 'int', nullable: false, defaultValue: null, key: 'PRI', position: 1 }],
    indexes: [{ name: 'PRIMARY', unique: true, primary: true, columns: ['id'] }],
    foreignKeys: [],
  }
}

/** SQL 假适配器：行为由 options 覆盖，calls 记录入参。 */
function sqlAdapter(options = {}) {
  const calls = { runStatements: [], describe: 0, listDatabases: 0, listSchemas: 0, listTables: 0 }
  const adapter = {
    type: options.type ?? 'mysql',
    calls,
    async test() { return { serverVersion: '8.0.0', latencyMs: 1 } },
    async listDatabases() {
      calls.listDatabases += 1
      if (options.listDatabasesError !== undefined) throw options.listDatabasesError
      return options.databases ?? [{ name: 'db' }]
    },
    async listSchemas(database) {
      calls.listSchemas += 1
      if (options.listSchemasError !== undefined) throw options.listSchemasError
      return [{ name: database ?? 'db' }]
    },
    async listTables(args) {
      calls.listTables += 1
      calls.listTablesArgs = args
      if (options.listTablesError !== undefined) throw options.listTablesError
      return options.tables ?? []
    },
    async describe(args) {
      calls.describe += 1
      calls.describeArgs = args
      if (options.describeError !== undefined) throw options.describeError
      return options.describe ?? defaultDescription()
    },
    async runStatements(args) {
      calls.runStatements.push(args)
      if (typeof options.results === 'function') return await options.results(args)
      return options.results ?? args.statements.map((_, index) => okStatement(index))
    },
    async close() {},
  }
  return adapter
}

/** MongoDB 假适配器；noMongo 时故意缺少 mongo 能力。 */
function mongoAdapter(options = {}) {
  const calls = { find: 0, aggregate: 0, count: 0, distinct: 0, write: [] }
  const base = {
    columns: [{ name: '_id', dataType: 'ObjectId' }],
    rows: [['1']],
    rowCount: 1,
    truncated: false,
    durationMs: 1,
  }
  const adapter = {
    type: 'mongodb',
    calls,
    async test() { return { serverVersion: '7.0.0', latencyMs: 1 } },
    async listDatabases() { return [{ name: 'db' }] },
    async listSchemas() { return [{ name: 'db' }] },
    async listTables() { return [] },
    async describe() { return { columns: [], indexes: [], foreignKeys: [] } },
    async runStatements() { return [] },
    async close() {},
  }
  if (options.noMongo !== true) {
    adapter.mongo = {
      async find() { calls.find += 1; return base },
      async aggregate() { calls.aggregate += 1; return base },
      async count() { calls.count += 1; return options.count ?? 7 },
      async distinct() { calls.distinct += 1; return [1, 2, 3] },
      async write(args) {
        calls.write.push(args)
        return options.writeResult ?? { matched: 1, modified: 1, inserted: 0, deleted: 1 }
      },
    }
  }
  return adapter
}

/** Redis 假适配器；noKeyspace 时故意缺少键空间能力。 */
function redisAdapter(options = {}) {
  const calls = { scan: [], get: [], command: [], write: [] }
  const adapter = {
    type: 'redis',
    calls,
    async test() { return { serverVersion: '7.2.0', latencyMs: 1 } },
    async listDatabases() { return [{ name: '0' }, { name: '3' }] },
    async listSchemas() { return [{ name: '0' }] },
    async listTables() { return [] },
    async describe() { return { columns: [], indexes: [], foreignKeys: [] } },
    async runStatements() { return [] },
    async close() {},
  }
  if (options.noKeyspace !== true) {
    adapter.keyspace = {
      async scan(args) {
        calls.scan.push(args)
        return options.scanResult ?? { keys: [{ key: 'k', type: 'string', ttl: -1, size: 1 }], cursor: '0', scanned: 1, finished: true }
      },
      async get(args) {
        calls.get.push(args)
        return options.getResult ?? { type: 'string', value: 'v', ttl: -1, length: 1 }
      },
      async command(args) {
        calls.command.push(args)
        if (options.commandError !== undefined) throw options.commandError
        return options.commandResult ?? { reply: 'PONG', class: 'read', durationMs: 1 }
      },
      async write(args) {
        calls.write.push(args)
        if (options.writeError !== undefined) throw options.writeError
        return options.writeResult ?? { affected: 1 }
      },
    }
  }
  return adapter
}

/** 数据服务门面 + 各子服务 + 假适配器池。 */
function harness(records) {
  const adapters = new Map()
  const history = []
  const context = {
    connections: {
      requireRecord(id) {
        const found = records.find(item => item.id === id)
        if (found === undefined) throw new DbError('NOT_FOUND', `找不到连接 ${String(id)}`)
        return found
      },
    },
    pool: {
      async run(connection, task) {
        const adapter = adapters.get(connection.id)
        if (adapter === undefined) throw new Error(`缺少假适配器：${connection.id}`)
        return await task(adapter)
      },
    },
    history: { add: async entry => { history.push(entry) } },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  }
  return {
    adapters,
    history,
    context,
    data: createDataService(context),
    sql: createSqlDataService(context),
    mongo: createMongoDataService(context),
    redis: createRedisDataService(context),
  }
}

// ---------------------------------------------------------------------------
// 门面：data.ts
// ---------------------------------------------------------------------------

test('门面：Redis 连接元数据走专用分支，非 SQL 连接以 UNSUPPORTED_OPERATION 信封拒绝', async () => {
  const h = harness([
    record('r1', 'redis', { database: '3' }),
    record('r2', 'redis'),
    record('m1', 'mongodb', { database: 'app' }),
  ])
  h.adapters.set('r1', redisAdapter())
  h.adapters.set('m1', mongoAdapter())

  // Redis 的库列表走适配器。
  const databases = await h.data.listDatabases({ connectionId: 'r1' })
  assert.equal(databases.ok, true)
  assert.deepEqual(databases.databases, [{ name: '0' }, { name: '3' }])

  // Redis 的 schema 是库编号：请求值 > 记录默认库 > '0'。
  const fromRecord = await h.data.listSchemas({ connectionId: 'r1' })
  assert.equal(fromRecord.ok, true)
  assert.deepEqual(fromRecord.schemas, [{ name: '3' }])
  const explicit = await h.data.listSchemas({ connectionId: 'r1', database: '  4  ' })
  assert.deepEqual(explicit.schemas, [{ name: '4' }])
  const fallback = await h.data.listSchemas({ connectionId: 'r2' })
  assert.deepEqual(fallback.schemas, [{ name: '0' }])
  // 非字符串 database 不当作显式值。
  const numeric = await h.data.listSchemas({ connectionId: 'r1', database: 9 })
  assert.deepEqual(numeric.schemas, [{ name: '3' }])

  // Redis 不支持表 / 结构 / SQL 查询。
  const tables = await h.data.listTables({ connectionId: 'r1' })
  assert.equal(tables.error.code, 'UNSUPPORTED_OPERATION')
  assert.match(tables.error.message, /键空间浏览/)
  const describe = await h.data.describe({ connectionId: 'r1', table: 'x' })
  assert.match(describe.error.message, /没有表结构/)
  const query = await h.data.query({ connectionId: 'r1', sql: 'SELECT 1' })
  assert.match(query.error.message, /命令台/)
  const page = await h.data.tablePage({ connectionId: 'r1', table: 'x' })
  assert.equal(page.error.code, 'UNSUPPORTED_OPERATION')
  assert.match(page.error.message, /不支持表格分页/)

  // 行写入落到 SQL 子服务后由能力断言拒绝（Redis 没有 rows）。
  for (const [name, call] of [
    ['insertRow', () => h.data.insertRow({ connectionId: 'r1', table: 'x', values: { a: 1 } })],
    ['updateRow', () => h.data.updateRow({ connectionId: 'r1', table: 'x', key: { id: 1 }, changes: { a: 1 } })],
    ['deleteRow', () => h.data.deleteRow({ connectionId: 'r1', table: 'x', keys: [{ id: 1 }] })],
  ]) {
    const result = await call()
    assert.equal(result.ok, false, name)
    assert.equal(result.error.code, 'UNSUPPORTED_OPERATION', name)
    assert.match(result.error.message, /Redis 连接不支持该操作/, name)
  }

  // MongoDB 行写 / SQL 路径统一拒绝。
  const mongoInsert = await h.data.insertRow({ connectionId: 'm1', table: 'x', values: { a: 1 } })
  assert.match(mongoInsert.error.message, /文档写入接口/)
  assert.match((await h.data.updateRow({ connectionId: 'm1', table: 'x', key: { id: 1 }, changes: { a: 1 } })).error.message, /文档写入接口/)
  assert.match((await h.data.deleteRow({ connectionId: 'm1', table: 'x', keys: [{ id: 1 }] })).error.message, /文档写入接口/)
  assert.match((await h.data.importRows({ connectionId: 'm1', table: 'x', format: 'csv', text: 'a\n1' })).error.message, /只有 SQL 连接支持导入/)
  assert.match((await h.data.script({ connectionId: 'm1', sql: 'SELECT 1' })).error.message, /只有 SQL 连接支持脚本执行/)
  assert.match((await h.data.execute({ connectionId: 'm1', sql: 'SELECT 1' })).error.message, /只有 SQL 连接支持 SQL 执行/)
  assert.match((await h.data.tablePage({ connectionId: 'm1', table: 'x' })).error.message, /不支持表格分页/)

  // Redis 库列表读失败同样给失败信封（未实测：假适配器直接抛错）。
  const broken = harness([record('r9', 'redis')])
  broken.adapters.set('r9', redisAdapter({ noKeyspace: true }))
  broken.adapters.get('r9').listDatabases = async () => { throw new Error('list boom') }
  const failed = await broken.data.listDatabases({ connectionId: 'r9' })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'IO_ERROR')
})

test('门面：mongo / redis 直接接口透传，unwrap 还原错误字段', async () => {
  const h = harness([record('m1', 'mongodb', { database: 'app' }), record('r1', 'redis')])
  h.adapters.set('m1', mongoAdapter())
  h.adapters.set('r1', redisAdapter())

  const written = await h.data.mongoWrite({
    connectionId: 'm1',
    operation: { op: 'insertOne', collection: 'users', document: { a: 1 } },
  })
  assert.equal(written.ok, true)
  assert.equal(written.inserted, 0)

  const scan = await h.data.redisScan({ connectionId: 'r1', pattern: '*' })
  assert.equal(scan.ok, true)
  assert.equal(scan.keys.length, 1)
  const get = await h.data.redisGet({ connectionId: 'r1', key: 'k' })
  assert.equal(get.ok, true)
  assert.equal(get.value, 'v')
  const command = await h.data.redisCommand({ connectionId: 'r1', command: 'PING' })
  assert.equal(command.ok, true)
  assert.equal(command.command, 'PING')
  assert.equal(command.result.reply, 'PONG')
  const write = await h.data.redisWrite({ connectionId: 'r1', op: 'set', key: 'k', value: 'v' })
  assert.equal(write.ok, true)
  assert.equal(write.command, 'SET k v')

  // unwrap：成功原样返回，失败还原 code / field / hint / detail。
  assert.equal(unwrap({ ok: true, value: 1 }).value, 1)
  const failure = throwsCode(() => unwrap({
    ok: false,
    error: { code: 'INVALID_INPUT', message: '坏了', field: 'sql', hint: '改一下', detail: '原文' },
  }), 'INVALID_INPUT')
  assert.equal(failure.message, '坏了')
  assert.equal(failure.field, 'sql')
  assert.equal(failure.hint, '改一下')
  assert.equal(failure.detail, '原文')
  const minimal = throwsCode(() => unwrap({ ok: false, error: { code: 'NOT_FOUND', message: '没了' } }), 'NOT_FOUND')
  assert.equal(minimal.field, undefined)
  assert.equal(minimal.hint, undefined)
  assert.equal(minimal.detail, undefined)
})

// ---------------------------------------------------------------------------
// SQL：分页与元数据
// ---------------------------------------------------------------------------

test('分页参数边界：pageSize 取整与钳制、page 下限、坏 sort / filters 返回 INVALID_INPUT', async () => {
  const adapter = sqlAdapter()
  const h = harness([record('s1', 'mysql')])
  h.adapters.set('s1', adapter)

  // pageSize：0 / 负数 → 1；NaN / Infinity / 非数字 → 默认 100；超大 → 500。
  const cases = [
    [0, 1], [-5, 1], [Number.NaN, 100], [Number.POSITIVE_INFINITY, 100], ['50', 100], [1e9, 500], [12.9, 12],
  ]
  for (const [pageSize, expected] of cases) {
    const result = await h.data.tablePage({ connectionId: 's1', table: 't', pageSize })
    assert.equal(result.ok, true, `pageSize=${String(pageSize)}`)
    assert.equal(result.pageSize, expected, `pageSize=${String(pageSize)}`)
    assert.equal(adapter.calls.runStatements.at(-1).maxRows, expected)
  }

  // page：0 / 负数 / NaN → 1；小数向下取整。
  for (const [page, expected] of [[0, 1], [-3, 1], [Number.NaN, 1], [2.9, 2]]) {
    const result = await h.data.tablePage({ connectionId: 's1', table: 't', page, pageSize: 10 })
    assert.equal(result.page, expected, `page=${String(page)}`)
    assert.deepEqual(adapter.calls.runStatements.at(-1).statements[0].params, [11, (expected - 1) * 10])
  }
  const third = await h.data.tablePage({ connectionId: 's1', table: 't', page: 3, pageSize: 10 })
  assert.deepEqual(adapter.calls.runStatements.at(-1).statements[0].params, [11, 20])
  assert.equal(third.hasMore, false)

  // 表名 / filter / sort 形状错误。
  const longTable = await h.data.tablePage({ connectionId: 's1', table: 't'.repeat(300) })
  assert.equal(longTable.error.code, 'INVALID_INPUT')
  assert.equal(longTable.error.field, 'table')
  assert.match(longTable.error.message, /不能超过 256/)

  for (const filters of ['x', 42]) {
    const result = await h.data.tablePage({ connectionId: 's1', table: 't', filters })
    assert.equal(result.error.code, 'INVALID_INPUT', JSON.stringify(filters))
    assert.equal(result.error.field, 'filters')
  }
  for (const filters of [[42], [{ column: 'a', operator: 5 }], [{ column: '', operator: '=' }]]) {
    const result = await h.data.tablePage({ connectionId: 's1', table: 't', filters })
    assert.equal(result.error.code, 'INVALID_INPUT', JSON.stringify(filters))
    assert.match(result.error.field, /^filters/)
  }
  const op = await h.data.tablePage({ connectionId: 's1', table: 't', filters: [{ column: 'a', operator: 'BETWEEN' }] })
  assert.equal(op.error.code, 'INVALID_INPUT')
  assert.match(op.error.message, /不支持的筛选运算符/)

  for (const sort of [[], 5]) {
    const result = await h.data.tablePage({ connectionId: 's1', table: 't', sort })
    assert.equal(result.error.code, 'INVALID_INPUT', JSON.stringify(sort))
    assert.equal(result.error.field, 'sort')
  }
  for (const sort of [{ column: '' }, {}]) {
    const result = await h.data.tablePage({ connectionId: 's1', table: 't', sort })
    assert.equal(result.error.code, 'INVALID_INPUT', JSON.stringify(sort))
    assert.match(result.error.field, /^sort/)
  }
  // 非 desc 的方向一律按 asc。
  const asc = await h.data.tablePage({ connectionId: 's1', table: 't', sort: { column: 'name', direction: 'sideways' } })
  assert.equal(asc.ok, true)
  assert.match(adapter.calls.runStatements.at(-1).statements[0].sql, /ORDER BY `name` ASC, `id` ASC/)

  const missing = await h.data.tablePage({ connectionId: 's1' })
  assert.equal(missing.error.code, 'INVALID_INPUT')
  assert.equal(missing.error.field, 'table')
})

test('SQL 元数据：列表 / 结构读取成功，能力断言与取消异常都返回信封', async () => {
  const adapter = sqlAdapter()
  const h = harness([record('s1', 'mysql')])
  h.adapters.set('s1', adapter)

  const dbs = await h.data.listDatabases({ connectionId: 's1' })
  assert.equal(dbs.ok, true)
  assert.equal(adapter.calls.listDatabases, 1)

  const schemas = await h.data.listSchemas({ connectionId: 's1', database: '  db1  ' })
  assert.equal(schemas.ok, true)
  assert.deepEqual(schemas.schemas, [{ name: 'db1' }])

  const tables = await h.data.listTables({ connectionId: 's1', database: ' db1 ', schema: ' pub ', like: ' us ' })
  assert.equal(tables.ok, true)
  assert.deepEqual(adapter.calls.listTablesArgs, { database: 'db1', schema: 'pub', like: 'us' })

  const description = await h.data.describe({ connectionId: 's1', table: ' users ' })
  assert.equal(description.ok, true)
  assert.equal(adapter.calls.describeArgs.table, 'users')

  // 未知连接类型：能力目录查不到 → UNSUPPORTED_OPERATION。
  const unknown = harness([record('u1', 'weird')])
  const unknownResult = await unknown.sql.listTables({ connectionId: 'u1' })
  assert.equal(unknownResult.error.code, 'UNSUPPORTED_OPERATION')
  assert.match(unknownResult.error.message, /不支持的连接类型/)

  // 已知类型但能力不满足：Redis 没有 rows 能力。
  const wrongCapability = harness([record('r1', 'redis')])
  const capability = await wrongCapability.sql.listDatabases({ connectionId: 'r1' })
  assert.equal(capability.error.code, 'UNSUPPORTED_OPERATION')
  assert.match(capability.error.message, /Redis 连接不支持该操作/)

  // 方言判定对非 SQL 类型直接拒绝（纯函数）。
  throwsCode(() => dialectOf(record('weird', 'weird')), 'UNSUPPORTED_OPERATION')

  // 适配器 reject：带 signal 时走 raceWithSignal 的 reject 分支，错误照常映射。
  const rejecting = sqlAdapter({ listTablesError: new Error('list boom') })
  const second = harness([record('s2', 'mysql')])
  second.adapters.set('s2', rejecting)
  const controller = new AbortController()
  const cancelled = await second.data.listTables({ connectionId: 's2', signal: controller.signal })
  assert.equal(cancelled.ok, false)
  assert.equal(cancelled.error.code, 'IO_ERROR')

  const schemaError = sqlAdapter({ listSchemasError: new Error('schema boom') })
  const third = harness([record('s3', 'mysql')])
  third.adapters.set('s3', schemaError)
  assert.equal((await third.data.listSchemas({ connectionId: 's3' })).error.code, 'IO_ERROR')

  const describeError = sqlAdapter({ describeError: new Error('describe boom') })
  const fourth = harness([record('s4', 'mysql')])
  fourth.adapters.set('s4', describeError)
  assert.equal((await fourth.data.describe({ connectionId: 's4', table: 'x' })).error.code, 'IO_ERROR')
})

// ---------------------------------------------------------------------------
// SQL：查询 / 脚本后果
// ---------------------------------------------------------------------------

test('SQL 查询：多语句与非只读语句被拒，失败结果转 QUERY_FAILED 并写历史', async () => {
  const adapter = sqlAdapter()
  const h = harness([record('s1', 'mysql')])
  h.adapters.set('s1', adapter)

  const multi = await h.data.query({ connectionId: 's1', sql: 'SELECT 1; SELECT 2' })
  assert.equal(multi.error.code, 'MULTIPLE_STATEMENTS')
  const update = await h.data.query({ connectionId: 's1', sql: 'UPDATE t SET a = 1 WHERE id = 1' })
  assert.equal(update.error.code, 'DANGEROUS_SQL')
  const empty = await h.data.query({ connectionId: 's1', sql: '   ' })
  assert.equal(empty.error.code, 'INVALID_INPUT')

  // 参数钳制：NaN 行数 → 默认值，负超时 → 下限。
  const ok = await h.data.query({ connectionId: 's1', sql: 'SELECT 1', maxRows: Number.NaN, timeoutMs: -1 })
  assert.equal(ok.ok, true)
  assert.equal(adapter.calls.runStatements.at(-1).maxRows, LIMITS.toolDefaultRows)
  assert.equal(adapter.calls.runStatements.at(-1).timeoutMs, 1000)
  assert.equal(h.history.at(-1).ok, true)
  assert.equal(h.history.at(-1).text, 'SELECT 1')

  // 驱动没有返回结果 / 返回失败：都映射成 QUERY_FAILED。
  const noResult = sqlAdapter({ results: async () => [] })
  const second = harness([record('s2', 'mysql')])
  second.adapters.set('s2', noResult)
  const emptyResult = await second.data.query({ connectionId: 's2', sql: 'SELECT 1' })
  assert.equal(emptyResult.error.code, 'QUERY_FAILED')
  assert.match(emptyResult.error.message, /没有返回结果/)

  const failed = sqlAdapter({ results: async () => [failStatement(0, 'query boom')] })
  const third = harness([record('s3', 'mysql')])
  third.adapters.set('s3', failed)
  const failure = await third.data.query({ connectionId: 's3', sql: 'SELECT 1' })
  assert.equal(failure.error.code, 'QUERY_FAILED')
  assert.match(failure.error.message, /query boom/)
  assert.equal(third.history.at(-1).ok, false)
  assert.equal(third.history.at(-1).errorCode, 'QUERY_FAILED')
})

test('脚本后果：ROLLBACK 撤销待提交写入，CALL / DO 保守视为已提交', async () => {
  const results = async options => options.statements.map((_, index) => {
    if (index === 2) return failStatement(2, 'statement boom')
    return okStatement(index, { affectedRows: 1 })
  })

  const rollback = harness([record('s1', 'mysql')])
  rollback.adapters.set('s1', sqlAdapter({ results }))
  const rolled = await rollback.data.script({
    connectionId: 's1',
    sql: 'INSERT INTO t VALUES (1); ROLLBACK; SELECT broken;',
    approved: true,
  })
  assert.equal(rolled.ok, false)
  assert.equal(rolled.failedCount, 1)
  assert.equal(rolled.rolledBack, true)
  assert.equal(rolled.irreversible, undefined, 'ROLLBACK 之后失败不应标成不可回滚')
  assert.match(rolled.error.hint, /没有留下变更/)

  const call = harness([record('s2', 'mysql')])
  call.adapters.set('s2', sqlAdapter({ results }))
  const called = await call.data.script({
    connectionId: 's2',
    sql: 'INSERT INTO t VALUES (1); CALL do_it(); SELECT broken;',
    approved: true,
  })
  assert.equal(called.ok, false)
  assert.equal(called.failedCount, 1)
  assert.equal(called.rolledBack, true)
  assert.equal(called.irreversible, true, 'CALL 可能执行 COMMIT，必须按已提交处理')
  assert.match(called.error.hint, /无法撤销/)

  const doCall = harness([record('s3', 'mysql')])
  doCall.adapters.set('s3', sqlAdapter({ results }))
  const done = await doCall.data.script({
    connectionId: 's3',
    sql: 'INSERT INTO t VALUES (1); DO SLEEP(1); SELECT broken;',
    approved: true,
  })
  assert.equal(done.irreversible, true)
})

test('分页 count：非数字 / 非中止异常记 warnings，中途中止整页失败', async () => {
  const nonNumber = harness([record('s1', 'mysql')])
  nonNumber.adapters.set('s1', sqlAdapter({
    results: async options => {
      if (options.statements[0].sql.includes('COUNT(*)')) {
        return [okStatement(0, { rows: [['abc']], rowCount: 1 })]
      }
      return [okStatement(0, { rows: [[1]], rowCount: 1 })]
    },
  }))
  const page = await nonNumber.data.tablePage({ connectionId: 's1', table: 't', count: true })
  assert.equal(page.ok, true)
  assert.equal(page.total, undefined)
  assert.match(page.warnings[0], /不是数字/)

  const thrown = harness([record('s2', 'mysql')])
  thrown.adapters.set('s2', sqlAdapter({
    results: async options => {
      if (options.statements[0].sql.includes('COUNT(*)')) throw new Error('count boom')
      return [okStatement(0, { rows: [[1]], rowCount: 1 })]
    },
  }))
  const warned = await thrown.data.tablePage({ connectionId: 's2', table: 't', count: true })
  assert.equal(warned.ok, true)
  assert.match(warned.warnings[0], /count boom/)

  const controller = new AbortController()
  controller.abort()
  const aborted = harness([record('s3', 'mysql')])
  aborted.adapters.set('s3', sqlAdapter({
    results: async options => {
      if (options.statements[0].sql.includes('COUNT(*)')) throw new DbError('CANCELLED', 'count cancelled')
      return [okStatement(0, { rows: [[1]], rowCount: 1 })]
    },
  }))
  const cancelPage = await aborted.data.tablePage({
    connectionId: 's3',
    table: 't',
    count: true,
    signal: controller.signal,
  })
  assert.equal(cancelPage.ok, false)
  assert.equal(cancelPage.error.code, 'CANCELLED')

  // 主查询没有返回 / 返回失败。
  const noRows = harness([record('s4', 'mysql')])
  noRows.adapters.set('s4', sqlAdapter({ results: async () => [] }))
  const missing = await noRows.data.tablePage({ connectionId: 's4', table: 't' })
  assert.equal(missing.error.code, 'QUERY_FAILED')
  assert.match(missing.error.message, /读取表数据失败/)

  const failed = harness([record('s5', 'mysql')])
  failed.adapters.set('s5', sqlAdapter({ results: async () => [failStatement(0, 'page boom')] }))
  const pageError = await failed.data.tablePage({ connectionId: 's5', table: 't' })
  assert.equal(pageError.error.code, 'QUERY_FAILED')
  assert.match(pageError.error.message, /page boom/)
})

test('分页主键缓存：命中不重复 describe，超过 100 条淘汰最旧条目', async () => {
  const adapter = sqlAdapter()
  const h = harness([record('s1', 'mysql')])
  h.adapters.set('s1', adapter)

  for (let index = 0; index < 101; index += 1) {
    const result = await h.data.tablePage({ connectionId: 's1', table: `t_${index}`, pageSize: 1 })
    assert.equal(result.ok, true, `第 ${index} 张表`)
  }
  assert.equal(adapter.calls.describe, 101, '每张新表只 describe 一次')

  // 命中缓存：未被淘汰的表再翻页不重新 describe。
  const cached = await h.data.tablePage({ connectionId: 's1', table: 't_100', pageSize: 1 })
  assert.equal(cached.ok, true)
  assert.equal(adapter.calls.describe, 101)
})

// ---------------------------------------------------------------------------
// SQL：行写入与导入
// ---------------------------------------------------------------------------

test('行写入参数校验：values / key / changes / keys 形状错误时不下发语句', async () => {
  const adapter = sqlAdapter()
  const h = harness([record('s1', 'mysql')])
  h.adapters.set('s1', adapter)

  for (const values of [[], null, 'x', 5]) {
    const result = await h.data.insertRow({ connectionId: 's1', table: 't', values })
    assert.equal(result.error.code, 'INVALID_INPUT', JSON.stringify(values))
    assert.equal(result.error.field, 'values')
  }
  for (const key of [[], null, 'x']) {
    const result = await h.data.updateRow({ connectionId: 's1', table: 't', key, changes: { a: 1 } })
    assert.equal(result.error.code, 'INVALID_INPUT', JSON.stringify(key))
    assert.equal(result.error.field, 'key')
  }
  for (const changes of [[], null, 'x']) {
    const result = await h.data.updateRow({ connectionId: 's1', table: 't', key: { id: 1 }, changes })
    assert.equal(result.error.code, 'INVALID_INPUT', JSON.stringify(changes))
    assert.equal(result.error.field, 'changes')
  }
  for (const keys of ['x', [], [null], [1]]) {
    const result = await h.data.deleteRow({ connectionId: 's1', table: 't', keys })
    assert.equal(result.error.code, 'INVALID_INPUT', JSON.stringify(keys))
    assert.equal(result.error.field, 'keys')
  }
  assert.equal(adapter.calls.runStatements.length, 0, '参数校验失败不能执行任何语句')
})

test('导入源校验：JSON / CSV 语法、表头与 mapping 的错误分支', async () => {
  const describe = {
    columns: [
      { name: 'name', dataType: 'text', nullable: true, defaultValue: null, key: null, position: 1 },
      { name: 'age', dataType: 'int', nullable: true, defaultValue: null, key: null, position: 2 },
    ],
    indexes: [],
    foreignKeys: [],
  }
  const h = harness([record('s1', 'mysql')])
  h.adapters.set('s1', sqlAdapter({
    describe,
    results: async options => options.statements.map((_, index) => okStatement(index, { affectedRows: 1 })),
  }))
  const importRows = input => h.data.importRows({ connectionId: 's1', table: 'people', ...input })

  const badJson = await importRows({ format: 'json', text: '{"a":' })
  assert.equal(badJson.error.code, 'INVALID_INPUT')
  assert.match(badJson.error.message, /JSON 解析失败/)
  const notArray = await importRows({ format: 'json', text: '{"a":1}' })
  assert.match(notArray.error.message, /需要对象数组/)
  // 数组里的标量只记行错误，dryRun 不写库。
  const scalars = await importRows({ format: 'json', text: '[1,{"name":"a"}]', dryRun: true })
  assert.equal(scalars.ok, true)
  assert.equal(scalars.errors[0].row, 1)
  assert.match(scalars.errors[0].message, /不是对象/)

  const blank = await importRows({ format: 'csv', text: '\n\n' })
  assert.match(blank.error.message, /CSV 没有可导入的列/)
  const emptyHeader = await importRows({ format: 'csv', text: 'name,\n1,2' })
  assert.match(emptyHeader.error.message, /存在空列名/)
  const duplicateHeader = await importRows({ format: 'csv', text: 'name,NAME\nA,1' })
  assert.match(duplicateHeader.error.message, /重复列/)
  const mismatch = await importRows({ format: 'csv', text: 'name,age\nBob,1\nSue\n' })
  assert.equal(mismatch.error.code, 'IMPORT_FAILED')
  assert.match(mismatch.error.detail, /列数/)

  // mapping 自身的形状 / 目标列 / 源列错误。
  const duplicateTarget = await importRows({ format: 'csv', text: 'name,age\nA,1', mapping: { name: 'name', NAME: 'age' } })
  assert.match(duplicateTarget.error.message, /重复出现目标列/)
  for (const spec of [-1, 1.5]) {
    const result = await importRows({ format: 'csv', text: 'name,age\nA,1', mapping: { name: spec } })
    assert.match(result.error.message, /必须是非负整数/)
  }
  const outOfRange = await importRows({ format: 'csv', text: 'name,age\nA,1', mapping: { name: 2 } })
  assert.match(outOfRange.error.message, /超出 CSV 的 2 列/)
  for (const spec of [true, '', null]) {
    const result = await importRows({ format: 'csv', text: 'name,age\nA,1', mapping: { name: spec } })
    assert.match(result.error.message, /必须是源列名或 0 开始的列序号/)
  }
  const noHeaderString = await importRows({ format: 'csv', text: 'A,1', header: false, mapping: { name: 'Name' } })
  assert.match(noHeaderString.error.message, /无表头导入时 mapping/)
  const unknownSource = await importRows({ format: 'csv', text: 'name,age\nA,1', mapping: { name: 'nickname' } })
  assert.match(unknownSource.error.message, /不在 CSV 表头中/)
  assert.match(unknownSource.error.hint, /可用表头/)
  const unknownTarget = await importRows({ format: 'csv', text: 'name,age\nA,1', mapping: { nickname: 'name' } })
  assert.match(unknownTarget.error.message, /表中没有列/)
  const unknownField = await importRows({ format: 'json', text: '[{"nope":1}]' })
  assert.match(unknownField.error.message, /表中没有列「nope」/)

  // 整行没有可用列值：跳过并记录源行号。
  const omitted = await importRows({
    format: 'json',
    text: '[{"x":1},{"y":2}]',
    mapping: { name: 'x' },
    stopOnError: false,
  })
  assert.equal(omitted.ok, true)
  assert.equal(omitted.inserted, 1)
  assert.equal(omitted.errors[0].row, 2)
  assert.match(omitted.errors[0].message, /没有任何可用的列值/)

  // 字节上限先于 describe 生效。
  const giant = await importRows({ format: 'csv', text: 'x'.repeat(LIMITS.importMaxBytes + 1) })
  assert.equal(giant.error.code, 'INVALID_INPUT')
  assert.match(giant.error.message, /不能超过 8388608 字节/)

  // 行数上限：50000 行以内通过，超过即拒绝。
  const idDescribe = {
    columns: [{ name: 'id', dataType: 'int', nullable: false, defaultValue: null, key: 'PRI', position: 1 }],
    indexes: [{ name: 'PRIMARY', unique: true, primary: true, columns: ['id'] }],
    foreignKeys: [],
  }
  const many = harness([record('s2', 'mysql')])
  many.adapters.set('s2', sqlAdapter({ describe: idDescribe }))
  const tooMany = await many.data.importRows({
    connectionId: 's2',
    table: 't',
    format: 'csv',
    text: `id\n${'1\n'.repeat(LIMITS.importMaxRows + 1)}`,
  })
  assert.equal(tooMany.error.code, 'LIMIT_REACHED')
  assert.match(tooMany.error.message, /一次最多导入 50000 行/)

  // 只有表头 / 全部行都缺列时，字段集合为空 → 没有可导入的列（早于 IMPORT_FAILED）。
  const headerOnly = await importRows({ format: 'csv', text: 'name,age\n' })
  assert.equal(headerOnly.error.code, 'INVALID_INPUT')
  assert.match(headerOnly.error.message, /没有可导入的列/)
  // 每行都缺 mapping 指向的源字段：所有行都无法转换。
  const allBad = await importRows({
    format: 'json',
    text: '[{"y":2}]',
    mapping: { name: 'x' },
    stopOnError: false,
  })
  assert.equal(allBad.error.code, 'IMPORT_FAILED')
  assert.match(allBad.error.message, /所有行都无法转换/)
})

// ---------------------------------------------------------------------------
// NoSQL：Mongo
// ---------------------------------------------------------------------------

/** 构造 depth 层嵌套对象。 */
function deepObject(depth) {
  let value = { leaf: 1 }
  for (let index = 0; index < depth; index += 1) value = { nested: value }
  return value
}

test('Mongo 读参数：嵌套上限与阶段形状错误', () => {
  throwsCode(() => readMongoOperation({ op: 'find', collection: 'c', filter: deepObject(70) }), 'UNSUPPORTED_OPERATION')
  throwsCode(() => readMongoOperation({ op: 'aggregate', collection: 'c', pipeline: [42] }), 'INVALID_INPUT')
  throwsCode(
    () => readMongoOperation({ op: 'aggregate', collection: 'c', pipeline: [{ $match: {}, $limit: 1 }] }),
    'INVALID_INPUT',
  )
  throwsCode(
    () => readMongoOperation({ op: 'aggregate', collection: 'c', pipeline: [{ $facet: { a: 5 } }] }),
    'INVALID_INPUT',
  )
  // 合法嵌套 pipeline 通过。
  assert.equal(readMongoOperation({
    op: 'aggregate',
    collection: 'c',
    pipeline: [{ $lookup: { from: 'b', pipeline: [{ $match: {} }], as: 'x' } }],
  }).op, 'aggregate')
  assert.equal(readMongoOperation({
    op: 'aggregate',
    collection: 'c',
    pipeline: [{ $facet: { a: [{ $match: {} }] } }],
  }).op, 'aggregate')

  // operation 整体形状。
  for (const value of [42, null, []]) {
    throwsCode(() => readMongoOperation(value), 'INVALID_INPUT')
  }
  throwsCode(() => readMongoOperation({ op: 'remove', collection: 'c' }), 'INVALID_INPUT')
  throwsCode(() => readMongoOperation({ op: 'find' }), 'INVALID_INPUT')
  throwsCode(() => readMongoOperation({ op: 'find', collection: 'c', filter: 1 }), 'INVALID_INPUT')
  throwsCode(() => readMongoOperation({ op: 'find', collection: 'c', projection: [] }), 'INVALID_INPUT')
  throwsCode(() => readMongoOperation({ op: 'find', collection: 'c', sort: [] }), 'INVALID_INPUT')
  throwsCode(() => readMongoOperation({ op: 'distinct', collection: 'c' }), 'INVALID_INPUT')
  throwsCode(() => readMongoOperation({ op: 'find', collection: 'c', pipeline: [] }), 'INVALID_INPUT')
  throwsCode(() => readMongoOperation({ op: 'aggregate', collection: 'c', pipeline: 'x' }), 'INVALID_INPUT')
  // skip / limit 转数字。
  const parsed = readMongoOperation({ op: 'find', collection: 'c', skip: '5', limit: '2' })
  assert.equal(parsed.skip, 5)
  assert.equal(parsed.limit, 2)
})

test('Mongo 写参数：文档 / 过滤 / 更新形状与嵌套上限', () => {
  for (const value of [42, null, []]) throwsCode(() => readMongoWriteOperation(value), 'INVALID_INPUT')
  throwsCode(() => readMongoWriteOperation({ op: 'nope', collection: 'c' }), 'INVALID_INPUT')
  throwsCode(() => readMongoWriteOperation({ op: 'insertOne', collection: 'c', document: 1 }), 'INVALID_INPUT')
  throwsCode(() => readMongoWriteOperation({ op: 'deleteOne', collection: 'c', filter: [] }), 'INVALID_INPUT')
  throwsCode(() => readMongoWriteOperation({
    op: 'updateOne', collection: 'c', filter: { _id: 1 }, update: 'x',
  }), 'INVALID_INPUT')
  throwsCode(() => readMongoWriteOperation({ op: 'insertMany', collection: 'c', documents: [1] }), 'INVALID_INPUT')
  throwsCode(() => readMongoWriteOperation({ op: 'insertMany', collection: 'c', documents: 'x' }), 'INVALID_INPUT')
  throwsCode(() => readMongoWriteOperation({
    op: 'updateOne', collection: 'c', filter: { _id: 1 }, update: { $set: { a: 1 } }, upsert: 'yes',
  }), 'INVALID_INPUT')
  throwsCode(() => readMongoWriteOperation({
    op: 'updateOne', collection: 'c', filter: { _id: 1 }, update: deepObject(70),
  }), 'INVALID_INPUT')

  const accepted = readMongoWriteOperation({ op: 'insertOne', collection: 'c', document: { a: 1 } })
  assert.equal(accepted.op, 'insertOne')
  const many = readMongoWriteOperation({ op: 'insertMany', collection: 'c', documents: [{ a: 1 }] })
  assert.equal(many.documents.length, 1)
})

test('Mongo 查询服务：count 分支、适配器缺能力与 BigInt filter 的预览兜底', async () => {
  const h = harness([record('m1', 'mongodb', { database: 'app' })])
  h.adapters.set('m1', mongoAdapter({ count: 7 }))
  const counted = await h.data.query({ connectionId: 'm1', operation: { op: 'count', collection: 'users' } })
  assert.equal(counted.ok, true)
  assert.deepEqual(counted.result.columns, [{ name: 'count', dataType: 'number' }])
  assert.deepEqual(counted.result.rows, [[7]])
  assert.equal(counted.result.truncated, false)
  assert.equal(h.history.at(-1).kind, 'mongo')

  // 适配器没有 mongo 能力。
  const missing = harness([record('m2', 'mongodb', { database: 'app' })])
  missing.adapters.set('m2', mongoAdapter({ noMongo: true }))
  const query = await missing.data.query({ connectionId: 'm2', operation: { op: 'find', collection: 'c' } })
  assert.equal(query.error.code, 'UNSUPPORTED_OPERATION')
  const write = await missing.data.mongoWrite({
    connectionId: 'm2',
    operation: { op: 'insertOne', collection: 'c', document: { a: 1 } },
  })
  assert.equal(write.error.code, 'UNSUPPORTED_OPERATION')

  // filter 里有 BigInt：JSON.stringify 预览会抛错，预览兜底不能影响审批与执行。
  const bigint = harness([record('m3', 'mongodb', { database: 'app' })])
  const bigintAdapter = mongoAdapter()
  bigint.adapters.set('m3', bigintAdapter)
  const written = await bigint.data.mongoWrite({
    connectionId: 'm3',
    operation: { op: 'deleteOne', collection: 'users', filter: { _id: 1n } },
    confirm: true,
  })
  assert.equal(written.ok, true)
  assert.equal(written.deleted, 1)
  assert.equal(bigintAdapter.calls.write[0].filter._id, 1n)
})

// ---------------------------------------------------------------------------
// NoSQL：Redis
// ---------------------------------------------------------------------------

test('Redis 扫描：count 钳制与 database / pattern / cursor 透传', async () => {
  const adapter = redisAdapter()
  const h = harness([record('r1', 'redis')])
  h.adapters.set('r1', adapter)

  const scanned = await h.data.redisScan({ connectionId: 'r1', database: ' 2 ', pattern: 'user:*', cursor: '5', count: 10 })
  assert.equal(scanned.ok, true)
  assert.equal(scanned.keys.length, 1)
  assert.deepEqual(adapter.calls.scan.at(-1), { database: '2', pattern: 'user:*', cursor: '5', count: 10 })

  for (const [count, expected] of [[0, 1], [Number.NaN, 100], ['10', 100], [1e9, LIMITS.redisScanMaxKeys], [50.9, 50]]) {
    await h.data.redisScan({ connectionId: 'r1', count })
    assert.equal(adapter.calls.scan.at(-1).count, expected, `count=${String(count)}`)
  }
  // 缺省 / 空白 pattern 与 cursor 回落到 '*' / '0'。
  await h.data.redisScan({ connectionId: 'r1', pattern: '   ', cursor: '  ' })
  assert.equal(adapter.calls.scan.at(-1).pattern, '*')
  assert.equal(adapter.calls.scan.at(-1).cursor, '0')
  assert.equal('database' in adapter.calls.scan.at(-1), false)

  // 坏 cursor 类型。
  assert.equal((await h.data.redisScan({ connectionId: 'r1', cursor: 5 })).error.code, 'INVALID_INPUT')

  // 能力缺失：Mongo / SQL 记录没有 keyspace；Redis 适配器也可能没有键空间。
  const wrongType = harness([record('m1', 'mysql')])
  const noCapability = await wrongType.data.redisScan({ connectionId: 'm1' })
  assert.equal(noCapability.error.code, 'UNSUPPORTED_OPERATION')
  assert.match(noCapability.error.message, /MySQL 连接不支持该操作/)

  const noKeyspace = harness([record('r2', 'redis')])
  noKeyspace.adapters.set('r2', redisAdapter({ noKeyspace: true }))
  const missing = await noKeyspace.data.redisScan({ connectionId: 'r2' })
  assert.equal(missing.error.code, 'UNSUPPORTED_OPERATION')
  assert.match(missing.error.message, /键空间不可用/)
})

test('Redis 读取：key 必填并 trim，cursor / count 只在合法类型时透传', async () => {
  const adapter = redisAdapter()
  const h = harness([record('r1', 'redis')])
  h.adapters.set('r1', adapter)

  const value = await h.data.redisGet({ connectionId: 'r1', key: '  user:1  ', cursor: ' 2 ', count: 5 })
  assert.equal(value.ok, true)
  assert.equal(value.value, 'v')
  assert.deepEqual(adapter.calls.get.at(-1), { key: 'user:1', cursor: '2', count: 5 })

  // 空 cursor / 非数字 count 不作为参数传入。
  await h.data.redisGet({ connectionId: 'r1', key: 'k', cursor: '  ', count: '5' })
  assert.deepEqual(adapter.calls.get.at(-1), { key: 'k' })

  const missingKey = await h.data.redisGet({ connectionId: 'r1', key: '   ' })
  assert.equal(missingKey.error.code, 'INVALID_INPUT')
  assert.equal(missingKey.error.field, 'key')

  const noKeyspace = harness([record('r2', 'redis')])
  noKeyspace.adapters.set('r2', redisAdapter({ noKeyspace: true }))
  assert.match((await noKeyspace.data.redisGet({ connectionId: 'r2', key: 'k' })).error.message, /键空间不可用/)
})

test('Redis 命令：读 / 写 / 高危分类、审批与失败历史', async () => {
  const adapter = redisAdapter()
  const readOnly = harness([record('r1', 'redis', { allowWrites: false })])
  readOnly.adapters.set('r1', adapter)

  const pong = await readOnly.data.redisCommand({ connectionId: 'r1', command: ' PING ', database: ' 1 ' })
  assert.equal(pong.ok, true)
  assert.equal(pong.command, 'PING')
  assert.deepEqual(adapter.calls.command.at(-1).tokens, ['PING'])
  assert.equal(adapter.calls.command.at(-1).database, '1')
  assert.equal(readOnly.history.at(-1).ok, true)
  assert.equal(readOnly.history.at(-1).kind, 'redis-command')

  // 写命令在写开关关闭时被拒。
  const denied = await readOnly.data.redisCommand({ connectionId: 'r1', command: 'SET k v' })
  assert.equal(denied.error.code, 'WRITES_DISABLED')
  assert.equal(readOnly.history.at(-1).ok, false)
  assert.equal(readOnly.history.at(-1).errorCode, 'WRITES_DISABLED')

  // 高危命令需要确认，未确认时不下发、写失败历史。
  const strong = harness([record('r2', 'redis')])
  const strongAdapter = redisAdapter()
  strong.adapters.set('r2', strongAdapter)
  const unconfirmed = await strong.data.redisCommand({ connectionId: 'r2', command: 'FLUSHDB' })
  assert.equal(unconfirmed.error.code, 'APPROVAL_REQUIRED')
  assert.equal(strongAdapter.calls.command.length, 0)
  assert.equal(strong.history.at(-1).errorCode, 'APPROVAL_REQUIRED')

  const confirmed = await strong.data.redisCommand({ connectionId: 'r2', command: 'FLUSHDB', confirm: true })
  assert.equal(confirmed.ok, true)
  assert.equal(strongAdapter.calls.command.length, 1)

  // 空命令 / 非法命令都给失败信封并写历史。
  const empty = await strong.data.redisCommand({ connectionId: 'r2', command: '   ' })
  assert.equal(empty.error.code, 'INVALID_INPUT')
  const invalid = await strong.data.redisCommand({ connectionId: 'r2', command: '1BAD' })
  assert.equal(invalid.error.code, 'INVALID_INPUT')
  assert.equal(strong.history.at(-1).ok, false)

  // 适配器错误映射成失败信封。
  const broken = harness([record('r3', 'redis')])
  broken.adapters.set('r3', redisAdapter({ commandError: new DbError('TIMEOUT', '慢查询') }))
  const timeout = await broken.data.redisCommand({ connectionId: 'r3', command: 'GET k' })
  assert.equal(timeout.error.code, 'TIMEOUT')
})

test('Redis 结构化写：op 校验、删除 / 重命名审批、dryRun 与参数透传', async () => {
  const adapter = redisAdapter()
  const h = harness([record('r1', 'redis')])
  h.adapters.set('r1', adapter)

  const invalid = await h.data.redisWrite({ connectionId: 'r1', op: 'hset', key: 'k' })
  assert.equal(invalid.error.code, 'INVALID_INPUT')
  assert.equal(invalid.error.field, 'op')

  const rename = await h.data.redisWrite({ connectionId: 'r1', op: 'rename', key: 'a', newKey: 'b' })
  assert.equal(rename.error.code, 'APPROVAL_REQUIRED')
  assert.match(rename.error.message, /覆盖目标键/)
  assert.equal(adapter.calls.write.length, 0)

  // dryRun 只生成命令，不调用适配器。
  const dry = await h.data.redisWrite({ connectionId: 'r1', op: 'listSet', key: 'l', index: 2, value: 'v', dryRun: true })
  assert.equal(dry.ok, true)
  assert.equal(dry.affected, 0)
  assert.equal(dry.command, 'LSET l 2 v')
  assert.equal(adapter.calls.write.length, 0)

  // 值不 trim；database / signal / 数值参数原样透传。
  const controller = new AbortController()
  const written = await h.data.redisWrite({
    connectionId: 'r1',
    op: 'hashSet',
    key: 'h',
    field: 'f',
    value: '  padded  ',
    database: ' 3 ',
    timeoutMs: 2000,
    signal: controller.signal,
  })
  assert.equal(written.ok, true)
  assert.equal(written.command, 'HSET h f   padded  ')
  const options = adapter.calls.write.at(-1)
  assert.equal(options.database, '3')
  assert.equal(options.value, '  padded  ')
  assert.equal(options.timeoutMs, 2000)
  assert.equal(options.signal, controller.signal)

  // side / score / count / ttlMs 只在合法类型时进入命令。
  const push = await h.data.redisWrite({ connectionId: 'r1', op: 'listPush', key: 'l', value: 'a', side: 'left' })
  assert.equal(push.command, 'LPUSH l a')
  const zadd = await h.data.redisWrite({ connectionId: 'r1', op: 'zsetAdd', key: 'z', value: 'm', score: 1.5 })
  assert.equal(zadd.command, 'ZADD z 1.5 m')
  const expire = await h.data.redisWrite({ connectionId: 'r1', op: 'set', key: 'k', value: 'v', ttlMs: 1000 })
  assert.equal(expire.command, 'SET k v PX 1000')

  // 适配器缺键空间能力。
  const noKeyspace = harness([record('r2', 'redis')])
  noKeyspace.adapters.set('r2', redisAdapter({ noKeyspace: true }))
  const missing = await noKeyspace.data.redisWrite({ connectionId: 'r2', op: 'set', key: 'k', value: 'v' })
  assert.equal(missing.error.code, 'UNSUPPORTED_OPERATION')
  assert.match(missing.error.message, /键空间不可用/)
})

// ---------------------------------------------------------------------------
// serialize.ts / values.ts / csv.ts
// ---------------------------------------------------------------------------

test('序列化：行数 / 字节 / 单元格 / 二进制四类截断与元数据', () => {
  const columns = [{ name: 'v', dataType: 'text' }]

  const limited = buildResult([[1], [2], [3]], columns, { maxRows: 2, durationMs: 5 })
  assert.equal(limited.rows.length, 2)
  assert.equal(limited.rowCount, 2)
  assert.equal(limited.hasMore, true)
  assert.equal(limited.truncated, false)

  // 字节预算：第一行就超限时不留任何行，但仍标记 hasMore / truncated。
  const bytes = buildResult([['aaaaaaaaaa'], ['bbbbbbbbbb']], columns, { maxRows: 10, maxBytes: 5, durationMs: 0 })
  assert.equal(bytes.rows.length, 0)
  assert.equal(bytes.hasMore, true)
  assert.equal(bytes.truncated, true)

  // 单元格字符上限。
  const cell = buildResult([['abcdefgh']], columns, { maxRows: 10, maxCellChars: 5, durationMs: 0 })
  assert.equal(cell.rows[0][0], 'abcde…[truncated]')
  assert.equal(cell.truncated, true)

  // 二进制预览只保留前 4096 字节。
  const bigBinary = buildResult([[new Uint8Array(5000)]], columns, { maxRows: 10, durationMs: 0 })
  const preview = bigBinary.rows[0][0]
  assert.equal(preview.type, 'binary')
  assert.equal(preview.bytes, 5000)
  assert.equal(preview.truncated, true)
  assert.equal(Buffer.from(preview.base64, 'base64').byteLength, LIMITS.binaryPreviewBytes)
  assert.equal(bigBinary.truncated, true)

  const small = buildResult([[Buffer.from([1, 2])]], columns, { maxRows: 10, durationMs: 0 })
  assert.deepEqual(small.rows[0][0], { type: 'binary', bytes: 2, base64: Buffer.from([1, 2]).toString('base64'), truncated: false })

  const arrayBuffer = new Uint8Array([3, 4]).buffer
  const fromArrayBuffer = buildResult([[arrayBuffer]], columns, { maxRows: 10, durationMs: 0 })
  assert.equal(Buffer.from(fromArrayBuffer.rows[0][0].base64, 'base64').toString('hex'), '0304')

  // 列元数据是副本；耗时取整且不为负；可选字段按条件出现。
  const sourceColumns = [{ name: 'v' }]
  const meta = buildResult([], sourceColumns, {
    maxRows: 1,
    durationMs: -5,
    affectedRows: 3,
    warnings: ['w'],
  })
  sourceColumns[0].name = 'changed'
  assert.equal(meta.columns[0].name, 'v')
  assert.equal(meta.durationMs, 0)
  assert.equal(meta.affectedRows, 3)
  assert.deepEqual(meta.warnings, ['w'])
  const noWarnings = buildResult([], columns, { maxRows: 1, durationMs: 1, warnings: [] })
  assert.equal('warnings' in noWarnings, false)
  assert.equal('affectedRows' in noWarnings, false)
  assert.equal('hasMore' in noWarnings, false)
})

test('序列化：BigInt / Date / NaN / Infinity / 深层嵌套 / 私有对象', () => {
  const columns = [{ name: 'v' }]
  const result = buildResult(
    [[NaN, Infinity, -Infinity, 10n, new Date('2026-01-01T00:00:00.000Z'), new Date('bad')]],
    columns,
    { maxRows: 10, durationMs: 0 },
  )
  const row = result.rows[0]
  assert.equal(row[0], 'NaN')
  assert.equal(row[1], 'Infinity')
  assert.equal(row[2], '-Infinity')
  assert.equal(row[3], '10')
  assert.equal(row[4], '2026-01-01T00:00:00.000Z')
  assert.equal(row[5], null)

  // 深层嵌套只保留到第 6 层。
  let nested = 1
  for (let index = 0; index < 7; index += 1) nested = [nested]
  const deep = buildResult([[nested]], columns, { maxRows: 10, durationMs: 0 })
  assert.match(JSON.stringify(deep.rows[0][0]), /\[nested\]/)
  assert.equal(deep.truncated, true)

  let nestedObject = 1
  for (let index = 0; index < 7; index += 1) nestedObject = { child: nestedObject }
  const deepObjectResult = buildResult([[nestedObject]], columns, { maxRows: 10, durationMs: 0 })
  assert.match(JSON.stringify(deepObjectResult.rows[0][0]), /\[nested\]/)

  // 驱动私有值：函数 / symbol 退回 String，String 抛错时给 null。
  const printable = () => {}
  printable.toString = () => 'FN'
  const throwing = () => {}
  throwing.toString = () => { throw new Error('toString boom') }
  const custom = buildResult([[printable, Symbol('sym'), throwing]], columns, { maxRows: 10, durationMs: 0 })
  assert.equal(custom.rows[0][0], 'FN')
  assert.equal(custom.rows[0][1], 'Symbol(sym)')
  assert.equal(custom.rows[0][2], null)

  // Redis 回复归一化：标量 / BigInt / 二进制 / 数组与对象各自截断到 1000。
  assert.equal(normalizeRedisReply(null), null)
  assert.equal(normalizeRedisReply('ok'), 'ok')
  assert.equal(normalizeRedisReply(42), 42)
  assert.equal(normalizeRedisReply(true), true)
  assert.equal(normalizeRedisReply(12n), '12')
  const binary = normalizeRedisReply(Uint8Array.from([0, 255, 16]))
  assert.equal(binary.type, 'binary')
  assert.equal(binary.bytes, 3)
  assert.equal(Buffer.from(binary.base64, 'base64').toString('hex'), '00ff10')
  assert.equal(normalizeRedisReply(Array.from({ length: 1001 }, (_, index) => index)).length, 1000)
  const wide = {}
  for (let index = 0; index < 1005; index += 1) wide[`k${index}`] = index
  assert.equal(Object.keys(normalizeRedisReply(wide)).length, 1000)
  assert.equal(normalizeRedisReply(Symbol('x')), 'Symbol(x)')
})

test('值转换：布尔 / 整数 / 浮点 / 定点 / 二进制的方言差异', () => {
  // 布尔：SQLite 用 0/1，其他方言用 true/false。
  assert.equal(coerceValue(true, 'boolean', 'sqlite'), 1)
  assert.equal(coerceValue(false, 'boolean', 'sqlite'), 0)
  assert.equal(coerceValue(true, 'bool', 'mysql'), true)
  assert.equal(coerceValue('TRUE', 'boolean', 'postgres'), true)
  assert.equal(coerceValue('yes', 'bool', 'mysql'), true)
  assert.equal(coerceValue('on', 'bit', 'mysql'), true)
  assert.equal(coerceValue('NO', 'bool', 'sqlite'), 0)
  assert.equal(coerceValue('off', 'bool', 'mysql'), false)
  assert.equal(coerceValue('maybe', 'bool', 'mysql'), 'maybe')
  assert.equal(coerceValue(1, 'boolean', 'mysql'), 1)

  // 整数：安全整数转 number，超出保留字符串，非整数原样交驱动。
  assert.equal(coerceValue('42', 'int', 'mysql'), 42)
  assert.equal(coerceValue('  -7  ', 'smallint', 'mysql'), -7)
  assert.equal(coerceValue('1.5', 'int', 'mysql'), '1.5')
  assert.equal(coerceValue('9223372036854775808', 'bigint', 'postgres'), '9223372036854775808')

  // 浮点：能转就转，非有限值保留原文。
  assert.equal(coerceValue('1e3', 'double', 'mysql'), 1000)
  assert.equal(coerceValue('abc', 'float', 'mysql'), 'abc')
  assert.equal(coerceValue('1e999', 'double', 'mysql'), '1e999')

  // 通用数值类型（dataType 不含具体 int/decimal 词）走整数兜底。
  assert.equal(coerceValue('42', 'number', 'mysql'), 42)
  assert.equal(coerceValue('9007199254740993', 'number', 'mysql'), '9007199254740993')
  assert.equal(coerceValue('1.5', 'number', 'mysql'), '1.5')

  // 定点类型保留原始字符串（含空白以外的原始形态）。
  assert.equal(coerceValue(' 12.50 ', 'decimal(10,2)', 'mysql'), '12.50')
  assert.equal(coerceValue('12.50', 'money', 'postgres'), '12.50')

  // 二进制：0x hex 解码；非法 hex 原样返回；旧 base64 对象兼容。
  const hex = coerceValue('0x00FF', 'blob', 'mysql')
  assert.equal(Buffer.isBuffer(hex), true)
  assert.equal(hex.toString('hex'), '00ff')
  assert.equal(coerceValue('0xzz', 'blob', 'mysql'), '0xzz')
  const base64 = coerceValue({ type: 'binary', base64: 'AQID' }, 'varbinary(8)', 'mysql')
  assert.equal(base64.toString('hex'), '010203')

  // 空字符串：文本 / JSON / 二进制保留，其余视为 NULL。
  assert.equal(coerceValue('', 'varchar', 'mysql'), '')
  assert.equal(coerceValue('', 'blob', 'mysql'), '')
  assert.equal(coerceValue('', 'int', 'mysql'), null)
  assert.equal(coerceValue(undefined, 'int', 'mysql'), null)
  assert.equal(coerceValue(null, 'int', 'mysql'), null)

  // 类型判定与整行转换（列名大小写不敏感）。
  assert.equal(isJsonDataType('245'), true)
  assert.equal(isJsonDataType('JSON'), true)
  assert.equal(isJsonDataType(undefined), false)
  assert.equal(isBinaryDataType('bytea'), true)
  assert.equal(isBinaryDataType('text'), false)
  const row = coerceRow(
    { NAME: ' hi ', AGE: '7' },
    [
      { name: 'Name', dataType: 'text' },
      { name: 'Age', dataType: 'int' },
    ],
    'mysql',
  )
  assert.deepEqual(row, { NAME: ' hi ', AGE: 7 })
})

test('JSON 文本精度改写：跳过字符串转义、未闭合字符串交给 JSON.parse 报错', () => {
  const parsed = parseJsonText(String.raw`{"s":"a\"b","t":"c\\d","big":12345678901234567890,"ok":1.5,"exp":1e3}`)
  assert.equal(parsed.s, 'a"b')
  assert.equal(parsed.t, 'c\\d')
  assert.equal(parsed.big, '12345678901234567890')
  assert.equal(parsed.ok, 1.5)
  assert.equal(parsed.exp, 1000)
  // 数组末尾的超长整数同样保留。
  assert.deepEqual(parseJsonText('[9007199254740993]'), ['9007199254740993'])
  assert.throws(() => parseJsonText('"unterminated'), SyntaxError)
})

test('CSV：BOM / CRLF / 字段内换行 / 末尾空字段与行尾判定', () => {
  assert.deepEqual(parseCsv('\ufeffa,b\r\n1,2\r\n'), [['a', 'b'], ['1', '2']])
  assert.deepEqual(parseCsv('a\rb\r'), [['a'], ['b']])
  assert.deepEqual(parseCsv('"a\r\nb",c'), [['a\r\nb', 'c']])
  assert.deepEqual(parseCsv('a,b,\n'), [['a', 'b', '']])
  assert.deepEqual(parseCsv('"a""b"'), [['a"b']])
  assert.deepEqual(parseCsv('a,b'), [['a', 'b']])
  // 只有引号的行保留为空值行；纯空行丢弃。
  assert.deepEqual(parseCsv('""\n\n""'), [[''], ['']])
  assert.deepEqual(parseCsv(''), [])
})

test('CSV：无法 JSON 化 / 无法 String 化的值不抛错', () => {
  assert.equal(stringifyCsv([[null, undefined]]), ',')
  assert.equal(stringifyCsv([[new Date('2026-01-01T00:00:00.000Z'), new Date('bad')]]), '2026-01-01T00:00:00.000Z,')

  const circular = {}
  circular.self = circular
  assert.equal(stringifyCsv([[circular]]), '[object Object]')

  const badObject = {
    toJSON() { throw new Error('json boom') },
    toString() { throw new Error('string boom') },
  }
  assert.equal(stringifyCsv([[badObject]]), '')

  const badFunction = () => {}
  badFunction.toString = () => { throw new Error('string boom') }
  assert.equal(stringifyCsv([[badFunction]]), '')
  assert.equal(stringifyCsv([[Symbol('x')]]), 'Symbol(x)')

  // formulaGuard 关闭时只做 RFC 4180 转义。
  assert.equal(escapeCsvCell('=x', false), '=x')
  assert.equal(escapeCsvCell('a,b', false), '"a,b"')
  assert.equal(escapeCsvCell('a"b', false), '"a""b"')
})

// ---------------------------------------------------------------------------
// history.ts
// ---------------------------------------------------------------------------

test('历史：clear(connectionId) 只清指定连接，clear() 清空全部', async () => {
  const root = existsSync('/private/tmp') ? '/private/tmp' : tmpdir()
  const dir = mkdtempSync(join(root, 'dsh-cov-data-layer-'))
  const history = createHistoryStore({ file: join(dir, 'history.json') })
  const entry = connectionId => ({
    id: `h_${connectionId}`,
    connectionId,
    connectionName: connectionId,
    kind: 'sql',
    text: 'SELECT 1',
    startedAt: '2026-01-01T00:00:00.000Z',
    durationMs: 1,
    rowCount: 0,
    ok: true,
  })
  try {
    await history.load()
    await history.add(entry('c1'))
    await history.add(entry('c2'))
    assert.equal(history.size(), 2)

    await history.clear('c1')
    assert.equal(history.size(), 1)
    assert.deepEqual(history.list().map(item => item.connectionId), ['c2'])

    await history.clear()
    assert.equal(history.size(), 0)
    assert.deepEqual(history.list(), [])

    // 没有指定连接、且本来就没有条目时不写盘也不报错。
    await history.clear('c_missing')
    assert.equal(history.size(), 0)
  } finally {
    history.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
