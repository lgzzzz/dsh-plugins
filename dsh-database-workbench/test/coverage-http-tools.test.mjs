/**
 * 覆盖率补充：工具注册表（src/host/tools.ts）与 HTTP 路由层（src/host/http.ts）。
 *
 * 重点补齐未被既有用例触达的分支：
 * - tools.ts：19 个执行器（尤其 update / describe / schema_context / mongo_write /
 *   redis_get / redis_command）、output.render、registerTools 逆序注销、
 *   缺参 / 非对象参数 / 数值夹取；
 * - http.ts：readJsonBody 的空体 / 非法 JSON / 超限 / 超时 / error / close / abort，
 *   非 GET/POST 方法、未知路径与尾斜杠、非对象请求体、/test、/describe、/rows、
 *   /import、/mongo/query、/redis/value、/redis/write、连接记录读取异常降级、
 *   错误码→状态码映射、registerApi 校验与注册。
 *
 * 不启动固定端口：用 createServer 监听 0 端口 + fetch，direct 场景用假 req/res。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import {
  API_PREFIX,
  BODY_READ_TIMEOUT_MS,
  createApiHandler,
  readJsonBody,
  registerApi,
} from '../src/host/http.ts'
import { createToolDefinitions, registerTools } from '../src/host/tools.ts'
import { DbError } from '../src/host/errors.ts'

// ---------------------------------------------------------------------------
// 测试替身
// ---------------------------------------------------------------------------

/** 成功信封。 */
function ok(payload = {}) {
  return { ok: true, ...payload }
}

/** 模拟 IncomingMessage。 */
function mockRequest({ url = `${API_PREFIX}/state`, method = 'GET', headers = {}, body, complete = false } = {}) {
  const req = new EventEmitter()
  req.url = url
  req.method = method
  req.headers = headers
  req.complete = complete
  req.resumed = false
  req.resume = () => {
    req.resumed = true
  }
  if (body !== undefined) {
    queueMicrotask(() => {
      req.emit('data', Buffer.from(body))
      req.emit('end')
      req.complete = true
    })
  }
  return req
}

/** 模拟 ServerResponse（记录状态、头与响应体）。 */
function mockResponse() {
  const res = new EventEmitter()
  res.statusCode = 200
  res.writableEnded = false
  res.destroyed = false
  res.headers = {}
  res.payloads = []
  res.setHeader = (name, value) => {
    res.headers[name.toLowerCase()] = value
  }
  res.end = payload => {
    res.payloads.push(payload)
    res.writableEnded = true
  }
  return res
}

/** 解析假响应的 JSON 体。 */
function payloadOf(res) {
  return JSON.parse(res.payloads.at(-1))
}

/** 连接记录脱敏视图。 */
function viewOf(record) {
  return {
    supported: true,
    typeLabel: record.type,
    kind: record.type === 'sqlite' || record.type === 'mysql' || record.type === 'postgres' ? 'sql' : record.type,
    endpoint: record.host ?? '',
    hasPassword: false,
    color: 'default',
    createdAt: 'x',
    updatedAt: 'x',
    ...record,
  }
}

/**
 * 连接服务假实现。
 * @param {{ records?: object[], stateExtra?: object, overrides?: object }} [options]
 */
function makeConnections(options = {}) {
  const records = new Map((options.records ?? []).map(record => [record.id, record]))
  const calls = { create: [], update: [], remove: [], duplicate: [], test: [], requireRecord: [] }
  const view = {
    connections: [...records.values()].map(viewOf),
    types: [],
    stats: { count: records.size, byType: {} },
    ...options.stateExtra,
  }
  const connections = {
    calls,
    stateView: () => view,
    list: async query => {
      calls.list = query
      return ok({ total: view.connections.length, connections: view.connections })
    },
    get: async id => {
      calls.get = id
      return ok({ connection: view.connections[0] })
    },
    types: async query => {
      calls.types = query
      return ok({ count: 1, types: [{ key: 'sqlite', label: 'SQLite' }] })
    },
    async create(profile) {
      calls.create.push(profile)
      return ok({ connection: viewOf({ id: 'c_new', name: profile?.name ?? 'new', type: profile?.type ?? 'sqlite' }) })
    },
    async update(id, patch) {
      calls.update.push({ id, patch })
      return ok({ connection: viewOf({ id, name: '本地库', type: 'sqlite', ...patch }) })
    },
    async duplicate(id, newName) {
      calls.duplicate.push({ id, newName })
      return ok({ connection: viewOf({ id: 'c_new', name: newName ?? '副本', type: 'sqlite' }) })
    },
    async remove(id, confirmName) {
      calls.remove.push({ id, confirmName })
      return ok({ deleted: { id, name: confirmName } })
    },
    async test(input) {
      calls.test.push(input)
      return ok({ result: { serverVersion: '3.0', latencyMs: 1 } })
    },
    requireRecord(id) {
      calls.requireRecord.push(id)
      const record = records.get(id)
      if (record === undefined) throw new DbError('NOT_FOUND', '没有这个连接')
      return record
    },
    ...options.overrides,
  }
  return connections
}

/** 数据服务默认实现：只做形状正确的成功信封。 */
function defaultDataImpl() {
  const resultSet = () => ({ columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 1 })
  return {
    listDatabases: () => ok({ databases: [{ name: 'main' }] }),
    listSchemas: () => ok({ schemas: [{ name: 'main' }] }),
    listTables: () => ok({ tables: [{ name: 'users', kind: 'table' }] }),
    describe: () => ok({ description: { columns: [], indexes: [], foreignKeys: [] } }),
    query: () => ok({ result: resultSet() }),
    tablePage: () => ok({ columns: [], rows: [], page: 1, pageSize: 100, hasMore: false, durationMs: 1, truncated: false }),
    insertRow: () => ok({ affectedRows: 1 }),
    updateRow: () => ok({ affectedRows: 1 }),
    deleteRow: () => ok({ affectedRows: 1 }),
    importRows: () => ok({ columns: ['a'], total: 1 }),
    script: () => ok({ statements: [] }),
    execute: () => ok({ statements: [], results: [] }),
    mongoQuery: () => ok({ result: resultSet() }),
    mongoWrite: () => ok({ matched: 0, modified: 0, inserted: 0, deleted: 0 }),
    redisScan: () => ok({ keys: [], cursor: '0', scanned: 0, finished: true }),
    redisGet: () => ok({ key: 'k', type: 'string', ttlMs: -1, length: 0, value: '', truncated: false }),
    redisCommand: () => ok({ result: { reply: 'PONG', class: 'read', durationMs: 1 }, command: 'PING' }),
    redisWrite: () => ok({ affected: 1, command: 'SET k v' }),
  }
}

/**
 * 数据服务假实现：记录每次调用与入参。
 * @param {object} [overrides] 覆盖某个方法的实现（仍会记录调用）。
 */
function makeData(overrides = {}) {
  const calls = []
  const data = {}
  for (const [name, impl] of Object.entries({ ...defaultDataImpl(), ...overrides })) {
    data[name] = async input => {
      calls.push({ name, input })
      return impl(input)
    }
  }
  return { data, calls }
}

/** 历史假实现：记录 list / clear 的入参。 */
function makeHistory(entries = [{ id: 'q_1' }]) {
  const calls = { list: [], clear: [] }
  return {
    calls,
    load: async () => {},
    list: options => {
      calls.list.push(options)
      return entries
    },
    add: async () => {},
    async clear(connectionId) {
      calls.clear.push(connectionId)
    },
    size: () => entries.length,
  }
}

/** 起一个临时 HTTP 服务（监听 0 端口）。 */
async function withServer(deps, fn) {
  const handler = createApiHandler(deps)
  const server = createServer((req, res) => {
    void handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await fn({ base: `http://127.0.0.1:${port}${API_PREFIX}`, origin: `http://127.0.0.1:${port}` })
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

/** POST JSON。 */
function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

/** 先签发票据。 */
async function issueTicket(base, body, kind) {
  const response = await postJson(`${base}/confirm/issue`, { ...body, kind })
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.ok, true)
  return payload.ticket
}

// ---------------------------------------------------------------------------
// tools.ts：注册表与执行器
// ---------------------------------------------------------------------------

test('工具：19 个执行器全部映射到服务，render 与并发标记正确', async () => {
  const connections = makeConnections({ records: [{ id: 'c_sqlite', name: '本地库', type: 'sqlite', allowWrites: true }] })
  const { data, calls } = makeData()
  const history = makeHistory()
  const tools = createToolDefinitions({ connections, data, history })
  const byName = name => tools.find(tool => tool.name === name)

  assert.equal(tools.length, 19)
  assert.equal(new Set(tools.map(tool => tool.name)).size, 19)
  for (const tool of tools) {
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.description, 'string')
    assert.equal(typeof tool.isConcurrencySafe(), 'boolean')
    // output.render 是 19 个工具共用的输出渲染函数。
    assert.deepEqual(tool.output.render({}, { ok: true, n: 1 }), [
      { type: 'text', text: JSON.stringify({ ok: true, n: 1 }, null, 2) },
    ])
  }
  const readOnly = tools.filter(tool => tool.isConcurrencySafe()).map(tool => tool.name)
  const unsafe = tools.filter(tool => !tool.isConcurrencySafe()).map(tool => tool.name)
  assert.equal(readOnly.length, 12)
  assert.deepEqual(new Set(unsafe), new Set([
    'db_connection_create',
    'db_connection_update',
    'db_connection_duplicate',
    'db_connection_delete',
    'db_execute',
    'db_mongo_write',
    'db_redis_command',
  ]))

  const signal = new AbortController().signal

  assert.deepEqual(await byName('db_connection_types').execute({ query: 'sql' }), ok({
    count: 1,
    types: [{ key: 'sqlite', label: 'SQLite' }],
  }))
  assert.deepEqual(connections.calls.types, { query: 'sql' })

  await byName('db_connection_list').execute({ query: '本地', type: 'sqlite' })
  assert.deepEqual(connections.calls.list, { query: '本地', type: 'sqlite' })

  await byName('db_connection_get').execute({ id: 'c_sqlite' })
  assert.equal(connections.calls.get, 'c_sqlite')

  const created = await byName('db_connection_create').execute({ name: '新库', type: 'sqlite' })
  assert.equal(created.connection.name, '新库')
  assert.deepEqual(connections.calls.create.at(-1), { name: '新库', type: 'sqlite' })

  await byName('db_connection_update').execute({ id: 'c_sqlite', name: '改名', password: '' }, { signal })
  assert.deepEqual(connections.calls.update.at(-1), {
    id: 'c_sqlite',
    patch: { name: '改名', password: '' },
  })

  await byName('db_connection_duplicate').execute({ id: 'c_sqlite', newName: '副本' })
  assert.deepEqual(connections.calls.duplicate.at(-1), { id: 'c_sqlite', newName: '副本' })

  await byName('db_connection_delete').execute({ id: 'c_sqlite', confirmName: '本地库' })
  assert.deepEqual(connections.calls.remove.at(-1), { id: 'c_sqlite', confirmName: '本地库' })

  const tested = await byName('db_connection_test').execute({ id: 'c_sqlite' })
  assert.equal(tested.result.latencyMs, 1)
  assert.deepEqual(connections.calls.test.at(-1), { id: 'c_sqlite' })

  await byName('db_list_databases').execute({ id: 'c_sqlite' }, { signal })
  assert.equal(calls.at(-1).name, 'listDatabases')
  assert.equal(calls.at(-1).input.connectionId, 'c_sqlite')
  assert.equal(calls.at(-1).input.signal, signal)

  await byName('db_list_tables').execute({ id: 'c_sqlite', database: 'main', schema: 'public', like: 'u%' }, { signal })
  assert.deepEqual(calls.at(-1), {
    name: 'listTables',
    input: {
      connectionId: 'c_sqlite',
      database: 'main',
      schema: 'public',
      like: 'u%',
      signal,
    },
  })

  await byName('db_describe_table').execute({ id: 'c_sqlite', database: 'main', schema: 'public', table: 'users' }, { signal })
  assert.deepEqual(calls.at(-1), {
    name: 'describe',
    input: { connectionId: 'c_sqlite', database: 'main', schema: 'public', table: 'users', signal },
  })

  await byName('db_query').execute({ id: 'c_sqlite', sql: 'SELECT 1', maxRows: 5, timeoutMs: 1500 }, { signal })
  assert.deepEqual(calls.at(-1), {
    name: 'query',
    input: {
      connectionId: 'c_sqlite',
      database: undefined,
      schema: undefined,
      sql: 'SELECT 1',
      operation: undefined,
      maxRows: 5,
      timeoutMs: 1500,
      signal,
    },
  })

  await byName('db_execute').execute({ id: 'c_sqlite', sql: 'INSERT INTO t VALUES (1)' }, { signal })
  assert.equal(calls.at(-1).name, 'execute')
  assert.equal(calls.at(-1).input.useTransaction, true, '省略 useTransaction 时默认 true')
  assert.equal(calls.at(-1).input.stopOnError, true)
  assert.equal(calls.at(-1).input.approved, true)
  assert.equal(calls.at(-1).input.signal, signal)

  await byName('db_mongo_write').execute({
    id: 'c_sqlite',
    database: 'app',
    operation: { op: 'deleteMany', collection: 'users' },
  }, { signal })
  assert.deepEqual(calls.at(-1), {
    name: 'mongoWrite',
    input: {
      connectionId: 'c_sqlite',
      database: 'app',
      operation: { op: 'deleteMany', collection: 'users' },
      approved: true,
      signal,
    },
  })

  await byName('db_redis_scan').execute({ id: 'c_sqlite', database: '0', pattern: 'u*', cursor: '9', count: 20 }, { signal })
  assert.deepEqual(calls.at(-1), {
    name: 'redisScan',
    input: { connectionId: 'c_sqlite', database: '0', pattern: 'u*', cursor: '9', count: 20, signal },
  })

  await byName('db_redis_get').execute({ id: 'c_sqlite', database: '1', key: 'k', cursor: '2', count: 3 }, { signal })
  assert.deepEqual(calls.at(-1), {
    name: 'redisGet',
    input: { connectionId: 'c_sqlite', database: '1', key: 'k', cursor: '2', count: 3, signal },
  })

  await byName('db_redis_command').execute({ id: 'c_sqlite', database: '2', command: 'GET k' }, { signal })
  assert.deepEqual(calls.at(-1), {
    name: 'redisCommand',
    input: { connectionId: 'c_sqlite', database: '2', command: 'GET k', approved: true, signal },
  })

  const historyResult = await byName('db_query_history').execute({ id: 'c_sqlite', limit: 5 })
  assert.equal(historyResult.ok, true)
  assert.equal(historyResult.entries.length, 1)
  assert.deepEqual(history.calls.list.at(-1), { connectionId: 'c_sqlite', limit: 5 })
})

test('工具：缺参 / 非对象 / 错误类型参数不抛错，按 undefined 交给数据层', async () => {
  const connections = makeConnections({ records: [] })
  const { data, calls } = makeData()
  const history = makeHistory()
  const tools = createToolDefinitions({ connections, data, history })
  const byName = name => tools.find(tool => tool.name === name)

  // 无参数 / null / 字符串 / 数组都按空对象处理。
  for (const args of [undefined, null, 'x', 42, [], true]) {
    await byName('db_query').execute(args)
    assert.equal(calls.at(-1).input.connectionId, undefined)
    assert.equal(calls.at(-1).input.sql, undefined)
  }

  // 字段类型不对时 text() 返回 undefined（不把 42 当字符串透传）。
  await byName('db_connection_types').execute({ query: 42 })
  assert.deepEqual(connections.calls.types, { query: undefined })
  await byName('db_connection_list').execute({ query: ['a'], type: 7 })
  assert.deepEqual(connections.calls.list, { query: undefined, type: undefined })

  // update 需要先把 id 摘出去，其余字段原样作为 patch。
  await byName('db_connection_update').execute({ id: 'c_sqlite', allowWrites: true, notes: null })
  assert.deepEqual(connections.calls.update.at(-1), {
    id: 'c_sqlite',
    patch: { allowWrites: true, notes: null },
  })
  await byName('db_connection_update').execute()
  assert.deepEqual(connections.calls.update.at(-1), { id: undefined, patch: {} })

  // 数字参数不是数字时交给数据层默认值。
  await byName('db_redis_scan').execute({ id: 'c_sqlite', count: '9' })
  assert.equal(calls.at(-1).input.count, undefined)
  await byName('db_redis_get').execute({ id: 'c_sqlite', key: 'k', count: null })
  assert.equal(calls.at(-1).input.count, undefined)

  // 历史工具：id 空串 / 非字符串时不过滤，limit 非数字时默认 50。
  await byName('db_query_history').execute({ id: '', limit: 'x' })
  assert.deepEqual(history.calls.list.at(-1), { limit: 50 })
  await byName('db_query_history').execute({ id: 3 })
  assert.deepEqual(history.calls.list.at(-1), { limit: 50 })
  await byName('db_query_history').execute()
  assert.deepEqual(history.calls.list.at(-1), { limit: 50 })

  // 未声明 signal 的工具不附加 signal 字段。
  await byName('db_redis_scan').execute({ id: 'c_sqlite' })
  assert.equal('signal' in calls.at(-1).input, false)
})

test('工具：数值参数夹取边界（maxRows / timeoutMs / count / limit）', async () => {
  const connections = makeConnections({ records: [] })
  const { data, calls } = makeData()
  const history = makeHistory()
  const tools = createToolDefinitions({ connections, data, history })
  const byName = name => tools.find(tool => tool.name === name)

  const queryCases = [
    [{ maxRows: 0, timeoutMs: 999 }, 1, 1000],
    [{ maxRows: 1001, timeoutMs: 999999 }, 1000, 300000],
    [{ maxRows: -5, timeoutMs: 0 }, 1, 1000],
    [{ maxRows: 3.9, timeoutMs: 1500.9 }, 3, 1500],
    [{ maxRows: Infinity, timeoutMs: NaN }, undefined, undefined],
    [{ maxRows: '5', timeoutMs: '2000' }, undefined, undefined],
  ]
  for (const [args, maxRows, timeoutMs] of queryCases) {
    await byName('db_query').execute({ id: 'c_sqlite', sql: 'SELECT 1', ...args })
    assert.equal(calls.at(-1).input.maxRows, maxRows, `maxRows ${JSON.stringify(args)}`)
    assert.equal(calls.at(-1).input.timeoutMs, timeoutMs, `timeoutMs ${JSON.stringify(args)}`)
  }

  await byName('db_redis_scan').execute({ id: 'c_sqlite', count: 0 })
  assert.equal(calls.at(-1).input.count, 1)
  await byName('db_redis_scan').execute({ id: 'c_sqlite', count: 501 })
  assert.equal(calls.at(-1).input.count, 500)
  await byName('db_redis_scan').execute({ id: 'c_sqlite', count: 99.9 })
  assert.equal(calls.at(-1).input.count, 99)

  await byName('db_redis_get').execute({ id: 'c_sqlite', key: 'k', count: 0 })
  assert.equal(calls.at(-1).input.count, 1)
  await byName('db_redis_get').execute({ id: 'c_sqlite', key: 'k', count: 201 })
  assert.equal(calls.at(-1).input.count, 200)

  const limitCases = [
    [0, 1],
    [201, 200],
    [2.9, 2],
    [-1, 1],
    [undefined, 50],
  ]
  for (const [limit, expected] of limitCases) {
    await byName('db_query_history').execute({ limit })
    assert.equal(history.calls.list.at(-1).limit, expected)
  }
})

test('工具：db_schema_context 结构摘要、表过滤、截断与失败/异常收口', async () => {
  const columnsOf = count => Array.from({ length: count }, (_, index) => ({
    name: `col_${index}`,
    dataType: 'int',
    nullable: index !== 0,
    key: index === 0 ? 'PK' : null,
  }))
  const manyTables = Array.from({ length: 35 }, (_, index) => ({ name: `t${index}`, kind: 'table' }))

  // 正常摘要：最多 30 张表、每表最多 40 列；PK / NOT NULL 标记出现。
  {
    const connections = makeConnections({ records: [] })
    const { data, calls } = makeData({
      listTables: () => ok({ tables: manyTables }),
      describe: () => ok({ description: { columns: columnsOf(45) } }),
    })
    const tool = createToolDefinitions({ connections, data, history: makeHistory() })
      .find(item => item.name === 'db_schema_context')
    const result = await tool.execute({ id: 'c_sqlite' }, { signal: new AbortController().signal })
    assert.equal(result.ok, true)
    assert.equal(result.tableCount, 30)
    const lines = result.context.split('\n')
    assert.equal(lines.length, 30)
    assert.match(lines[0], /^t0\(/)
    assert.match(lines[0], /col_0 int NOT NULL PK/)
    // 40 列 = 39 个分隔符。
    assert.equal((lines[0].match(/, /g) ?? []).length, 39)
    assert.equal(calls.at(-1).name, 'describe')
    assert.equal(calls.at(-1).input.table, 't29')
  }

  // tables 过滤：只摘要点名的那几张；非字符串项被忽略。
  {
    const connections = makeConnections({ records: [] })
    const { data } = makeData({
      listTables: () => ok({ tables: [{ name: 'users' }, { name: 'orders' }, { name: 'logs' }] }),
      describe: () => ok({ description: { columns: [] } }),
    })
    const tool = createToolDefinitions({ connections, data, history: makeHistory() })
      .find(item => item.name === 'db_schema_context')
    const result = await tool.execute({ id: 'c_sqlite', tables: ['orders', 42, null] })
    assert.equal(result.tableCount, 1)
    assert.match(result.context, /^orders\(\)$/)
  }

  // 某张表结构读取失败：占位而不是整体失败。
  {
    const connections = makeConnections({ records: [] })
    const { data } = makeData({
      listTables: () => ok({ tables: [{ name: 'users' }, { name: 'orders' }] }),
      describe: input => (input.table === 'orders'
        ? { ok: false, error: { code: 'QUERY_FAILED', message: 'boom' } }
        : ok({ description: { columns: [{ name: 'id', dataType: 'int' }] } })),
    })
    const tool = createToolDefinitions({ connections, data, history: makeHistory() })
      .find(item => item.name === 'db_schema_context')
    const result = await tool.execute({ id: 'c_sqlite' })
    assert.equal(result.ok, true)
    assert.equal(result.tableCount, 2)
    assert.match(result.context, /orders（结构读取失败）/)
  }

  // 列表失败：原样返回数据层的失败信封，不再继续 describe。
  {
    const failure = { ok: false, error: { code: 'NOT_FOUND', message: '没有这个连接' } }
    const connections = makeConnections({ records: [] })
    const { data, calls } = makeData({ listTables: () => failure })
    const tool = createToolDefinitions({ connections, data, history: makeHistory() })
      .find(item => item.name === 'db_schema_context')
    const result = await tool.execute({ id: 'c_missing' })
    assert.deepEqual(result, failure)
    assert.equal(calls.filter(call => call.name === 'describe').length, 0)
  }

  // 数据层抛 DbError / 未知异常：schema_context 自己收口成失败信封。
  {
    const connections = makeConnections({ records: [] })
    const { data } = makeData({
      listTables: () => {
        throw new DbError('CONNECTION_FAILED', '连不上')
      },
    })
    const tool = createToolDefinitions({ connections, data, history: makeHistory() })
      .find(item => item.name === 'db_schema_context')
    const result = await tool.execute({ id: 'c_sqlite' })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'CONNECTION_FAILED')
  }
  {
    const connections = makeConnections({ records: [] })
    const { data } = makeData({
      listTables: () => {
        throw new Error('boom')
      },
    })
    const tool = createToolDefinitions({ connections, data, history: makeHistory() })
      .find(item => item.name === 'db_schema_context')
    const result = await tool.execute({ id: 'c_sqlite' })
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'IO_ERROR')
    assert.equal('detail' in result.error, false, '未知异常不应泄漏内部细节')
  }
})

test('工具：registerTools 注册 19 个并按逆序注销', () => {
  const connections = makeConnections({ records: [] })
  const { data } = makeData()
  const registered = []
  const disposed = []
  const ctx = {
    tools: {
      register(definition) {
        registered.push(definition.name)
        return () => {
          disposed.push(definition.name)
        }
      },
    },
  }
  const dispose = registerTools(ctx, { connections, data, history: makeHistory() })
  assert.equal(registered.length, 19)
  assert.equal(disposed.length, 0)
  dispose()
  assert.equal(disposed.length, 19)
  assert.deepEqual(disposed, [...registered].reverse(), '注销顺序应与注册顺序相反')
})

// ---------------------------------------------------------------------------
// http.ts：请求体读取
// ---------------------------------------------------------------------------

test('HTTP：readJsonBody 空体 / 非法 JSON / 合法 JSON', async () => {
  assert.equal(BODY_READ_TIMEOUT_MS, 10_000)

  // 空体与纯空白都当 {}。
  for (const chunks of [[], [Buffer.from('   ')], [Buffer.from('\n\t')]]) {
    const req = mockRequest()
    const promise = readJsonBody(req, 1024)
    for (const chunk of chunks) req.emit('data', chunk)
    req.emit('end')
    assert.deepEqual(await promise, {})
  }

  // 合法 JSON 原样解析。
  {
    const req = mockRequest()
    const promise = readJsonBody(req, 1024)
    req.emit('data', Buffer.from('{"a":1}'))
    req.emit('end')
    assert.deepEqual(await promise, { a: 1 })
  }

  // 非法 JSON：400 INVALID_INPUT，并释放请求体。
  {
    const req = mockRequest()
    const promise = readJsonBody(req, 1024)
    req.emit('data', Buffer.from('{bad'))
    req.emit('end')
    await assert.rejects(promise, error => (
      error.status === 400
      && error.code === 'INVALID_INPUT'
      && /请求体不是合法 JSON/.test(error.message)
    ))
    assert.equal(req.resumed, true)
  }
})

test('HTTP：readJsonBody 超限 / 超时 / error / close / abort', async () => {
  // 超限 413：多块累加计数。
  {
    const req = mockRequest()
    const promise = readJsonBody(req, 1024)
    req.emit('data', Buffer.alloc(600))
    req.emit('data', Buffer.alloc(600))
    await assert.rejects(promise, error => error.status === 413 && error.code === 'PAYLOAD_TOO_LARGE')
    assert.equal(req.resumed, true)
  }

  // 超时 408。
  {
    const req = mockRequest()
    await assert.rejects(
      readJsonBody(req, 1024, 10),
      error => error.status === 408 && error.code === 'REQUEST_TIMEOUT' && /超时/.test(error.message),
    )
  }

  // 流错误原样抛出。
  {
    const req = mockRequest()
    const promise = readJsonBody(req, 1024)
    const boom = new Error('boom')
    req.emit('error', boom)
    await assert.rejects(promise, error => error === boom)
  }

  // 请求体未读完连接就关闭 → 408。
  {
    const req = mockRequest()
    const promise = readJsonBody(req, 1024)
    req.emit('close')
    await assert.rejects(promise, error => error.status === 408 && /还没读完/.test(error.message))
  }

  // 取消信号：读取中 abort 与已 abort 都按 408 结束。
  {
    const controller = new AbortController()
    const req = mockRequest()
    const promise = readJsonBody(req, 1024, 10_000, controller.signal)
    controller.abort()
    await assert.rejects(promise, error => error.status === 408 && /请求已取消/.test(error.message))
  }
  {
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(
      readJsonBody(mockRequest(), 1024, 10_000, controller.signal),
      error => error.status === 408 && error.code === 'REQUEST_TIMEOUT',
    )
  }
})

// ---------------------------------------------------------------------------
// http.ts：路由分派与错误映射
// ---------------------------------------------------------------------------

test('HTTP：方法与路径 —— 405 + Allow、404、尾斜杠与非 API 前缀', async () => {
  const deps = { connections: makeConnections(), data: makeData().data, history: makeHistory() }
  await withServer(deps, async ({ base, origin }) => {
    // 非 GET/POST：405，Allow 依路由集合决定。
    let response = await fetch(`${base}/state`, { method: 'PUT' })
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'GET')
    assert.equal((await response.json()).error.code, 'INVALID_INPUT')

    response = await fetch(`${base}/query`, { method: 'OPTIONS' })
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'GET, POST')

    // POST-only 路由收到 GET：405 + Allow: POST。
    response = await fetch(`${base}/action`)
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'POST')

    // GET-only 路由收到 POST：405 + Allow: GET。
    response = await postJson(`${base}/history`, {})
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'GET')
    assert.match((await response.json()).error.message, /只接受 GET/)

    // 未知端点、尾斜杠、去掉前缀的路径都 404。
    for (const path of [`${base}/nope`, `${base}/state/`, `${base}/query/`, `${origin}/other`]) {
      response = await fetch(path)
      assert.equal(response.status, 404, path)
      assert.equal((await response.json()).error.code, 'NOT_FOUND')
    }

    // POST 到前缀根路径：读完 body 后 404。
    response = await postJson(base, {})
    assert.equal(response.status, 404)

    // 成功响应带统一头。
    response = await fetch(`${base}/state`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  })
})

test('HTTP：非对象请求体 400，空体按 {} 继续', async () => {
  const { data, calls } = makeData()
  const deps = { connections: makeConnections(), data, history: makeHistory() }
  await withServer(deps, async ({ base }) => {
    for (const raw of ['[]', 'null', '"x"', '42', 'true']) {
      const response = await postJson(`${base}/query`, raw)
      assert.equal(response.status, 400, raw)
      assert.equal((await response.json()).error.code, 'INVALID_INPUT')
    }
    assert.equal(calls.length, 0, '非对象请求体不应进入数据层')

    // 空体当 {}：路由照常分派，参数全是 undefined。
    const response = await fetch(`${base}/describe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    })
    assert.equal(response.status, 200)
    assert.deepEqual(calls.at(-1), {
      name: 'describe',
      input: {
        connectionId: undefined,
        database: undefined,
        schema: undefined,
        table: undefined,
        signal: calls.at(-1).input.signal,
      },
    })
    assert.equal(calls.at(-1).input.signal instanceof AbortSignal, true)
  })
})

test('HTTP：/test 与 /describe 的参数透传与失败映射', async () => {
  const connections = makeConnections({
    overrides: {
      test: async input => {
        connections.calls.test.push(input)
        return input.id === 'c_ok'
          ? ok({ result: { serverVersion: '8.0', latencyMs: 3 } })
          : { ok: false, error: { code: 'CONNECTION_FAILED', message: '连不上' } }
      },
    },
  })
  const { data, calls } = makeData({
    describe: input => (input.table === 'missing'
      ? { ok: false, error: { code: 'NOT_FOUND', message: '没有这张表' } }
      : ok({ description: { columns: [], indexes: [], foreignKeys: [] } })),
  })
  const deps = { connections, data, history: makeHistory() }
  await withServer(deps, async ({ base }) => {
    let response = await postJson(`${base}/test`, {
      id: 'c_ok',
      profile: { type: 'mysql', host: 'db' },
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).result.latencyMs, 3)
    assert.deepEqual(connections.calls.test.at(-1), { id: 'c_ok', profile: { type: 'mysql', host: 'db' } })

    response = await postJson(`${base}/test`, { id: 'c_bad' })
    assert.equal(response.status, 502)
    assert.equal((await response.json()).error.code, 'CONNECTION_FAILED')

    response = await postJson(`${base}/describe`, {
      connectionId: 'c_sqlite',
      database: 'main',
      schema: 'public',
      table: 'users',
    })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).name, 'describe')
    assert.equal(calls.at(-1).input.connectionId, 'c_sqlite')
    assert.equal(calls.at(-1).input.table, 'users')
    assert.equal(calls.at(-1).input.signal instanceof AbortSignal, true)

    response = await postJson(`${base}/describe`, { connectionId: 'c_sqlite', table: 'missing' })
    assert.equal(response.status, 404)
    assert.equal((await response.json()).error.code, 'NOT_FOUND')
  })
})

test('HTTP：/rows 与 /import、/mongo/query、/redis/value 参数透传', async () => {
  const { data, calls } = makeData()
  const deps = { connections: makeConnections(), data, history: makeHistory() }
  await withServer(deps, async ({ base }) => {
    // /rows：分页、排序、过滤、count、timeoutMs 全部透传。
    let response = await postJson(`${base}/rows`, {
      connectionId: 'c_sqlite',
      database: 'main',
      schema: 'public',
      table: 'users',
      page: 2,
      pageSize: 50,
      sort: [{ column: 'id', direction: 'desc' }],
      filters: [{ column: 'name', op: 'like', value: 'a%' }],
      count: true,
      timeoutMs: 5000,
    })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).name, 'tablePage')
    assert.deepEqual(
      { ...calls.at(-1).input, signal: undefined },
      {
        connectionId: 'c_sqlite',
        database: 'main',
        schema: 'public',
        table: 'users',
        page: 2,
        pageSize: 50,
        sort: [{ column: 'id', direction: 'desc' }],
        filters: [{ column: 'name', op: 'like', value: 'a%' }],
        count: true,
        timeoutMs: 5000,
        signal: undefined,
      },
    )
    assert.equal(calls.at(-1).input.signal instanceof AbortSignal, true)

    // /import：大请求体上限（8 MiB）路径，300 KiB 不该被 413。
    response = await postJson(`${base}/import`, {
      connectionId: 'c_sqlite',
      table: 'users',
      format: 'csv',
      text: `id,name\n${'x'.repeat(300 * 1024)}`,
      header: true,
      mapping: { id: 'id' },
      dryRun: true,
      stopOnError: false,
    })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).name, 'importRows')
    assert.equal(calls.at(-1).input.format, 'csv')
    assert.equal(calls.at(-1).input.header, true)
    assert.equal(calls.at(-1).input.dryRun, true)
    assert.equal(calls.at(-1).input.stopOnError, false)

    // /mongo/query。
    response = await postJson(`${base}/mongo/query`, {
      connectionId: 'c_mongo',
      database: 'app',
      operation: { op: 'find', collection: 'users' },
      maxRows: 10,
      timeoutMs: 1000,
    })
    assert.equal(response.status, 200)
    assert.deepEqual(calls.at(-1), {
      name: 'mongoQuery',
      input: {
        connectionId: 'c_mongo',
        database: 'app',
        operation: { op: 'find', collection: 'users' },
        maxRows: 10,
        timeoutMs: 1000,
        signal: calls.at(-1).input.signal,
      },
    })

    // /redis/value。
    response = await postJson(`${base}/redis/value`, {
      connectionId: 'c_redis',
      database: '3',
      key: 'user:1',
      cursor: '4',
      count: 25,
    })
    assert.equal(response.status, 200)
    assert.deepEqual(calls.at(-1), {
      name: 'redisGet',
      input: {
        connectionId: 'c_redis',
        database: '3',
        key: 'user:1',
        cursor: '4',
        count: 25,
        signal: calls.at(-1).input.signal,
      },
    })
  })
})

test('HTTP：/redis/write 的 del / rename 要票据，普通 op 不要', async () => {
  const { data, calls } = makeData()
  const deps = { connections: makeConnections(), data, history: makeHistory() }
  await withServer(deps, async ({ base }) => {
    const set = { connectionId: 'c_redis', database: '0', op: 'set', key: 'k', value: 'v', ttlMs: 1000 }
    let response = await postJson(`${base}/redis/write`, set)
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).name, 'redisWrite')
    assert.equal(calls.at(-1).input.op, 'set')
    assert.equal('confirm' in calls.at(-1).input, false, '普通 op 不注入 confirm')

    for (const op of ['del', 'rename']) {
      const body = { ...set, op, key: 'k', newKey: 'k2' }
      response = await postJson(`${base}/redis/write`, body)
      assert.equal(response.status, 403, `${op} 需要票据`)
      assert.equal((await response.json()).error.code, 'CONFIRM_REQUIRED')
      const ticket = await issueTicket(base, body, 'redis-write')
      response = await postJson(`${base}/redis/write`, { ...body, ticket })
      assert.equal(response.status, 200)
      assert.equal(calls.at(-1).input.op, op)
      assert.equal(calls.at(-1).input.newKey, 'k2')
      assert.equal(calls.at(-1).input.confirm, true)
    }

    // 未知 op：不要求票据，交数据层报参数错误。
    response = await postJson(`${base}/redis/write`, { connectionId: 'c_redis', op: 'nope' })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).input.op, 'nope')
  })
})

test('HTTP：/redis/command 非法命令名不拦截（分类异常降级）', async () => {
  const { data, calls } = makeData()
  const deps = { connections: makeConnections(), data, history: makeHistory() }
  await withServer(deps, async ({ base }) => {
    // 首 token 不是合法命令名：classifyRedisCommand 抛错 → 不在 HTTP 层拦截。
    let response = await postJson(`${base}/redis/command`, { connectionId: 'c_redis', command: '123' })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).name, 'redisCommand')
    assert.equal(calls.at(-1).input.confirm, false)

    // 空命令也不拦。
    response = await postJson(`${base}/redis/command`, { connectionId: 'c_redis', command: '   ' })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).input.command, '   ')
  })
})

test('HTTP：连接记录读取异常与方言异常安全降级', async () => {
  const throwingConnections = makeConnections({
    overrides: {
      requireRecord: () => {
        throw new Error('record backend down')
      },
    },
  })
  const { data, calls } = makeData()
  await withServer({ connections: throwingConnections, data, history: makeHistory() }, async ({ base }) => {
    // requireRecord 抛未知异常 → recordOrUndefined 吞掉 → 分类为 undefined，不要求票据。
    let response = await postJson(`${base}/script`, {
      connectionId: 'c_sqlite',
      sql: 'DROP TABLE t',
    })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).name, 'script')
    assert.equal(calls.at(-1).input.confirm, false)

    // /action 提权时也读不到记录：仍然要求票据（提权路径不因异常放行）。
    response = await postJson(`${base}/action`, {
      action: 'update',
      id: 'c_missing',
      patch: { allowWrites: true },
    })
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'CONFIRM_REQUIRED')
  })

  // 非 SQL 连接（Redis）走 dialectOf 抛 UNSUPPORTED_OPERATION → 同样按“未知方言”降级。
  const redisConnections = makeConnections({
    records: [{ id: 'c_redis', name: '缓存', type: 'redis', allowWrites: false }],
  })
  const { data: data2, calls: calls2 } = makeData()
  await withServer({ connections: redisConnections, data: data2, history: makeHistory() }, async ({ base }) => {
    const response = await postJson(`${base}/script`, {
      connectionId: 'c_redis',
      sql: 'DROP TABLE t',
    })
    assert.equal(response.status, 200)
    assert.equal(calls2.at(-1).name, 'script')
    assert.equal(calls2.at(-1).input.confirm, false)
  })
})

test('HTTP：/action 未知 action、duplicate 与缺失记录提权', async () => {
  const connections = makeConnections({ records: [{ id: 'c_sqlite', name: '本地库', type: 'sqlite', allowWrites: true }] })
  const { data } = makeData()
  const deps = { connections, data, history: makeHistory() }
  await withServer(deps, async ({ base }) => {
    let response = await postJson(`${base}/action`, { action: 'nope' })
    assert.equal(response.status, 400)
    let payload = await response.json()
    assert.equal(payload.error.code, 'INVALID_INPUT')
    assert.match(payload.error.message, /create \/ update \/ delete \/ duplicate/)

    // duplicate 不需要票据。
    response = await postJson(`${base}/action`, {
      action: 'duplicate',
      id: 'c_sqlite',
      newName: '副本',
    })
    assert.equal(response.status, 200)
    assert.deepEqual(connections.calls.duplicate.at(-1), { id: 'c_sqlite', newName: '副本' })
    payload = await response.json()
    assert.equal(payload.connections.length, 1)

    // update 不带 allowWrites：不需要票据。
    response = await postJson(`${base}/action`, {
      action: 'update',
      id: 'c_sqlite',
      patch: { name: '新名' },
    })
    assert.equal(response.status, 200)
    assert.deepEqual(connections.calls.update.at(-1), { id: 'c_sqlite', patch: { name: '新名' } })

    // 记录不存在时提权：不弹 CONFIRM_MISMATCH，但仍要求票据。
    response = await postJson(`${base}/action`, {
      action: 'update',
      id: 'c_missing',
      patch: { allowWrites: true },
    })
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'CONFIRM_REQUIRED')
    assert.equal(connections.calls.update.length, 1)
  })
})

test('HTTP：/state 的 history 参数、可选字段与未知查询值', async () => {
  const history = makeHistory([{ id: 'q_1' }])
  const connections = makeConnections({
    records: [{ id: 'c_sqlite', name: '本地库', type: 'sqlite' }],
    stateExtra: { revision: 7, lastBackup: '2026-01-01T00:00:00Z', droppedRecords: 2 },
  })
  const { data, calls } = makeData()
  const deps = { connections, data, history }
  await withServer(deps, async ({ base }) => {
    let payload = await fetch(`${base}/state`).then(response => response.json())
    assert.equal(payload.ok, true)
    assert.equal(payload.revision, 7)
    assert.equal(payload.lastBackup, '2026-01-01T00:00:00Z')
    assert.equal(payload.droppedRecords, 2)
    assert.equal(payload.history.length, 1)
    assert.deepEqual(history.calls.list.at(-1), { limit: 50 })

    // 没有 lastBackup / droppedRecords 时不出现这些字段。
    const minimal = makeConnections({ records: [], stateExtra: { revision: 1 } })
    await withServer({ connections: minimal, data, history }, async ({ base: base2 }) => {
      payload = await fetch(`${base2}/state`).then(response => response.json())
      assert.equal('lastBackup' in payload, false)
      assert.equal('droppedRecords' in payload, false)
    })

    // /history：limit 非数字回退 50；connectionId 空值视作未提供。
    payload = await fetch(`${base}/history?connectionId=&limit=abc`).then(response => response.json())
    assert.equal(payload.ok, true)
    assert.deepEqual(history.calls.list.at(-1), { limit: 50 })
    payload = await fetch(`${base}/history?connectionId=c_sqlite&limit=2`).then(response => response.json())
    assert.deepEqual(history.calls.list.at(-1), { connectionId: 'c_sqlite', limit: 2 })

    // GET 数据端点：缺省参数也带 signal；count 非数字变成 NaN 交给数据层。
    await fetch(`${base}/databases`).then(response => response.json())
    assert.equal(calls.at(-1).name, 'listDatabases')
    assert.equal(calls.at(-1).input.connectionId, undefined)
    assert.equal(calls.at(-1).input.signal instanceof AbortSignal, true)

    await fetch(`${base}/redis/keys?connectionId=c_redis&count=abc`).then(response => response.json())
    assert.equal(calls.at(-1).name, 'redisScan')
    assert.equal(Number.isNaN(calls.at(-1).input.count), true)
  })
})

test('HTTP：数据层抛错按 DbError / 未知异常映射状态码', async () => {
  const reported = []
  const { data } = makeData({
    listDatabases: () => {
      throw new DbError('WRITES_DISABLED', '只读连接')
    },
  })
  const deps = {
    connections: makeConnections(),
    data,
    history: makeHistory(),
    onError: (message, error) => reported.push({ message, error }),
  }
  await withServer(deps, async ({ base }) => {
    let response = await fetch(`${base}/databases?connectionId=c_read`)
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'WRITES_DISABLED')
    // 不合法请求（带 status 的读取错误）在 catch 前已处理；DbError 走统一上报分支。
    assert.equal(reported.length, 1)
    assert.equal(reported[0].error.code, 'WRITES_DISABLED')

    // 未知异常：IO_ERROR / 500，并通知 onError。
    data.listDatabases = async () => {
      throw new Error('boom')
    }
    response = await fetch(`${base}/databases?connectionId=c_read`)
    assert.equal(response.status, 500)
    const payload = await response.json()
    assert.equal(payload.error.code, 'IO_ERROR')
    assert.equal('detail' in payload.error, false)
    assert.equal(reported.length, 2)
    assert.match(reported[1].message, /处理 \/db-connections-api 请求失败/)
    assert.equal(reported[1].error.message, 'boom')

    // 没有注入 onError 时也要正常工作。
    await withServer({ connections: makeConnections(), data: makeData().data, history: makeHistory() }, async () => {})
  })
})

test('HTTP：已结束 / 已销毁的响应不重复写入，请求地址不合法 400', async () => {
  const handler = createApiHandler({
    connections: makeConnections(),
    data: makeData().data,
    history: makeHistory(),
  })

  // res.writableEnded → sendJson 直接返回。
  const ended = mockResponse()
  ended.writableEnded = true
  await handler(mockRequest({ url: `${API_PREFIX}/state` }), ended)
  assert.equal(ended.payloads.length, 0)

  // res.destroyed → 同样不写。
  const destroyed = mockResponse()
  destroyed.destroyed = true
  await handler(mockRequest({ url: `${API_PREFIX}/state` }), destroyed)
  assert.equal(destroyed.payloads.length, 0)

  // 非法 URL：400 INVALID_INPUT，且不进入路由分派。
  const bad = mockResponse()
  await handler(mockRequest({ url: 'http://[::1' }), bad)
  assert.equal(bad.statusCode, 400)
  assert.deepEqual(payloadOf(bad), {
    ok: false,
    error: { code: 'INVALID_INPUT', message: '请求地址不合法' },
  })

  // 通过假 req/res 直接走 POST：非对象请求体也能拿到 400（覆盖 readJsonBody + isPlainObject）。
  const bodyRes = mockResponse()
  await handler(mockRequest({
    url: `${API_PREFIX}/query`,
    method: 'POST',
    body: '[]',
  }), bodyRes)
  assert.equal(bodyRes.statusCode, 400)
  assert.equal(payloadOf(bodyRes).error.message, '请求体必须是 JSON 对象')
})

// ---------------------------------------------------------------------------
// http.ts：注册入口
// ---------------------------------------------------------------------------

test('HTTP：registerApi 校验 webServer 并注册前缀路由', async () => {
  const deps = { connections: makeConnections(), data: makeData().data, history: makeHistory() }
  for (const webServer of [undefined, null, {}, { register: null }]) {
    assert.throws(() => registerApi(webServer, deps), {
      name: 'TypeError',
      message: 'registerApi 需要 webServer 服务',
    })
  }

  const routes = []
  const disposed = []
  let handler
  const webServer = {
    register(route) {
      routes.push(route)
      handler = route.handler
      return () => disposed.push(route.path)
    },
  }
  const dispose = registerApi(webServer, deps)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, API_PREFIX)
  assert.equal(typeof handler, 'function')

  // 注册出来的 handler 能直接处理请求。
  const res = mockResponse()
  await handler(mockRequest({ url: `${API_PREFIX}/state` }), res)
  assert.equal(res.statusCode, 200)
  assert.equal(payloadOf(res).ok, true)

  dispose()
  assert.deepEqual(disposed, [API_PREFIX])
})
