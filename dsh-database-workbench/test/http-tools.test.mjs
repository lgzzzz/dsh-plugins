/** HTTP 路由与工具定义：状态码映射、路由分派、19 个工具的形状与执行。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createApiHandler, API_PREFIX } from '../src/host/http.ts'
import { createToolDefinitions } from '../src/host/tools.ts'

/** 连接服务假实现。 */
function fakeConnections() {
  const connections = [{
    id: 'c_abcdefghij',
    name: 'local',
    type: 'sqlite',
    supported: true,
    typeLabel: 'SQLite',
    kind: 'sql',
    endpoint: '/tmp/a.db',
    hasPassword: false,
    allowWrites: true,
    color: 'default',
    createdAt: 'x',
    updatedAt: 'x',
  }]
  return {
    stateView: () => ({ ok: true, connections, types: [{ key: 'sqlite', label: 'SQLite' }], stats: { count: 1, byType: { sqlite: 1 } } }),
    list: async () => ({ ok: true, total: 1, connections }),
    get: async () => ({ ok: true, connection: connections[0] }),
    types: async () => ({ ok: true, count: 1, types: [{ key: 'sqlite', label: 'SQLite' }] }),
    create: async profile => ({ ok: true, connection: { ...connections[0], name: profile.name } }),
    update: async () => ({ ok: true, connection: connections[0] }),
    duplicate: async () => ({ ok: true, connection: connections[0] }),
    remove: async () => ({ ok: true, deleted: { id: 'c_abcdefghij', name: 'local' } }),
    test: async () => ({ ok: true, result: { serverVersion: '3.0', latencyMs: 2 } }),
    records: () => [],
    requireRecord: () => { throw new Error('not used') },
  }
}

/** 数据服务假实现。 */
function fakeData() {
  const ok = payload => ({ ok: true, ...payload })
  return {
    listDatabases: async () => ok({ databases: [{ name: 'main' }] }),
    listSchemas: async () => ok({ schemas: [{ name: 'main' }] }),
    listTables: async () => ok({ tables: [{ name: 'users', kind: 'table' }] }),
    describe: async () => ok({ description: { columns: [], indexes: [], foreignKeys: [] } }),
    query: async input => {
      if (input.sql === 'bad') return { ok: false, error: { code: 'QUERY_FAILED', message: 'boom' } }
      return ok({ result: { columns: [{ name: 'n', dataType: 'int' }], rows: [[1]], rowCount: 1, truncated: false, durationMs: 1 } })
    },
    tablePage: async () => ok({ columns: [], rows: [], page: 1, pageSize: 100, hasMore: false, durationMs: 1, truncated: false }),
    insertRow: async () => ok({ affectedRows: 1 }),
    updateRow: async () => ok({ affectedRows: 1 }),
    deleteRow: async () => ok({ affectedRows: 1 }),
    importRows: async () => ok({ columns: ['a'], total: 1 }),
    script: async () => ok({ statements: [] }),
    mongoQuery: async () => ok({ result: { columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 1 } }),
    mongoWrite: async () => ok({ matched: 0, modified: 0, inserted: 0, deleted: 0 }),
    redisScan: async () => ok({ keys: [], cursor: '0', scanned: 0, finished: true }),
    redisGet: async () => ok({ key: 'k', type: 'string', ttlMs: -1, length: 1, value: 'v', truncated: false }),
    redisCommand: async () => ok({ result: { reply: 'PONG', class: 'read', durationMs: 1 }, command: 'PING' }),
    redisWrite: async () => ok({ affected: 1, command: 'SET k v' }),
  }
}

/** 历史假实现。 */
function fakeHistory() {
  return {
    load: async () => {},
    list: () => [{ id: 'q_1', connectionId: 'c_abcdefghij', connectionName: 'local', kind: 'sql', text: 'SELECT 1', startedAt: 'x', durationMs: 1, rowCount: 1, ok: true }],
    add: async () => {},
    clear: async () => {},
    size: () => 1,
  }
}

/** 起一个临时 HTTP 服务。 */
async function withServer(fn) {
  const connections = fakeConnections()
  const data = fakeData()
  const history = fakeHistory()
  const handler = createApiHandler({ connections, data, history })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await fn({ port, connections, data, history })
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

test('HTTP：状态、动作、查询与错误映射', async () => {
  await withServer(async ({ port }) => {
    const base = `http://127.0.0.1:${port}${API_PREFIX}`
    const state = await fetch(`${base}/state`).then(response => response.json())
    assert.equal(state.ok, true)
    assert.equal(state.connections.length, 1)
    assert.equal(state.types[0].key, 'sqlite')

    const created = await fetch(`${base}/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'create', profile: { name: 'x' } }),
    }).then(response => response.json())
    assert.equal(created.ok, true)
    assert.equal(created.connection.name, 'x')

    const databases = await fetch(`${base}/databases?connectionId=c_abcdefghij`).then(response => response.json())
    assert.deepEqual(databases.databases, [{ name: 'main' }])

    const good = await fetch(`${base}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'c_abcdefghij', sql: 'SELECT 1' }),
    })
    assert.equal(good.status, 200)
    assert.equal((await good.json()).result.rowCount, 1)

    const bad = await fetch(`${base}/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ connectionId: 'c_abcdefghij', sql: 'bad' }),
    })
    assert.equal(bad.status, 400)
    assert.equal((await bad.json()).error.code, 'QUERY_FAILED')

    const missing = await fetch(`${base}/nope`)
    assert.equal(missing.status, 404)

    const wrongMethod = await fetch(`${base}/action`)
    assert.equal(wrongMethod.status, 405)

    const history = await fetch(`${base}/history`).then(response => response.json())
    assert.equal(history.entries.length, 1)
  })
})

test('工具：19 个定义与执行映射', async () => {
  const connections = fakeConnections()
  const data = fakeData()
  const history = fakeHistory()
  const tools = createToolDefinitions({ connections, data, history })
  assert.equal(tools.length, 19)
  assert.equal(new Set(tools.map(tool => tool.name)).size, 19)
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.parameters.type, 'object')
    assert.equal(typeof tool.execute, 'function')
  }
  const byName = name => tools.find(tool => tool.name === name)
  assert.deepEqual(await byName('db_list_tables').execute({ id: 'c_abcdefghij' }), { ok: true, tables: [{ name: 'users', kind: 'table' }] })
  const query = await byName('db_query').execute({ id: 'c_abcdefghij', sql: 'SELECT 1' })
  assert.equal(query.ok, true)
  assert.equal(query.result.rows[0][0], 1)
  const historyResult = await byName('db_query_history').execute({ limit: 5 })
  assert.equal(historyResult.entries.length, 1)
  const types = await byName('db_connection_types').execute({})
  assert.equal(types.types[0].key, 'sqlite')
})
