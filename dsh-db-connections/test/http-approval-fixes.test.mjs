/**
 * HTTP / 工具 / 审批修复回归：
 * - P0-4 allowWrites 自我提权与删除连接必须返回 ask；
 * - GET 数据端点失败按错误码映射状态码；POST 到 GET-only 路由 405 + Allow；413 独立错误码；
 * - 请求体读取超时；取消信号从 HTTP 透传到数据层、从工具透传到数据层；
 * - 工具 schema 边界与 maxRows / limit 实际 clamp；
 * - 危险 HTTP 操作要求服务端签发的一次性票据；请求体里的 confirm:true 不再放行
 *   （票据协议见 test/http-confirmation.test.mjs）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import { API_PREFIX, BODY_READ_TIMEOUT_MS, createApiHandler, readJsonBody } from '../src/host/http.ts'
import { createToolDefinitions } from '../src/host/tools.ts'
import { decidePreExecute } from '../src/host/approval.ts'
import * as approvalModule from '../src/host/approval.ts'
import { requireDangerousApproval } from '../src/host/data-shared.ts'
import { DbError } from '../src/host/errors.ts'

/** 成功信封。 */
function ok(payload = {}) {
  return { ok: true, ...payload }
}

/** 连接服务假实现。 */
function fakeConnections() {
  const connection = {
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
  }
  return {
    stateView: () => ({ connections: [connection], types: [], stats: { count: 1, byType: { sqlite: 1 } } }),
    list: async () => ok({ total: 1, connections: [connection] }),
    get: async () => ok({ connection }),
    types: async () => ok({ count: 0, types: [] }),
    create: async profile => ok({ connection: { ...connection, name: profile.name } }),
    update: async () => ok({ connection }),
    duplicate: async () => ok({ connection }),
    remove: async () => ok({ deleted: { id: connection.id, name: connection.name } }),
    test: async () => ok({ result: { serverVersion: '3.0', latencyMs: 2 } }),
    records: () => [],
    requireRecord: () => {
      throw new Error('not used')
    },
  }
}

/** 数据服务假实现；返回 calls 便于断言参数透传。 */
function makeData(overrides = {}) {
  const calls = []
  const record = (name, input) => {
    calls.push({ name, input })
  }
  const resultSet = () => ({ columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 1 })
  const data = {
    listDatabases: async input => {
      record('listDatabases', input)
      return ok({ databases: [] })
    },
    listSchemas: async input => {
      record('listSchemas', input)
      return ok({ schemas: [] })
    },
    listTables: async input => {
      record('listTables', input)
      return ok({ tables: [] })
    },
    describe: async input => {
      record('describe', input)
      return ok({ description: { columns: [], indexes: [], foreignKeys: [] } })
    },
    query: async input => {
      record('query', input)
      return ok({ result: resultSet() })
    },
    tablePage: async input => {
      record('tablePage', input)
      return ok({ columns: [], rows: [], page: 1, pageSize: 100, hasMore: false, durationMs: 1, truncated: false })
    },
    insertRow: async input => {
      record('insertRow', input)
      return ok({ affectedRows: 1 })
    },
    updateRow: async input => {
      record('updateRow', input)
      return ok({ affectedRows: 1 })
    },
    deleteRow: async input => {
      record('deleteRow', input)
      return ok({ affectedRows: 1 })
    },
    importRows: async input => {
      record('importRows', input)
      return ok({ columns: [], total: 0 })
    },
    script: async input => {
      record('script', input)
      return ok({ statements: [] })
    },
    execute: async input => {
      record('execute', input)
      return ok({ statements: [], results: [] })
    },
    mongoQuery: async input => {
      record('mongoQuery', input)
      return ok({ result: resultSet() })
    },
    mongoWrite: async input => {
      record('mongoWrite', input)
      return ok({ matched: 0, modified: 0, inserted: 0, deleted: 0 })
    },
    redisScan: async input => {
      record('redisScan', input)
      return ok({ keys: [], cursor: '0', scanned: 0, finished: true })
    },
    redisGet: async input => {
      record('redisGet', input)
      return ok({ key: 'k', type: 'string', ttlMs: -1, length: 0, value: '', truncated: false })
    },
    redisCommand: async input => {
      record('redisCommand', input)
      return ok({ result: { reply: 'PONG', class: 'read', durationMs: 1 }, command: 'PING' })
    },
    redisWrite: async input => {
      record('redisWrite', input)
      return ok({ affected: 1, command: 'SET k v' })
    },
    ...overrides,
  }
  return { data, calls }
}

/** 历史假实现。 */
function fakeHistory() {
  return {
    load: async () => {},
    list: () => [],
    add: async () => {},
    clear: async () => {},
    size: () => 0,
  }
}

/** 起一个临时 HTTP 服务。 */
async function withServer(fn) {
  const { data } = makeData()
  return await withServerData(data, fn)
}

/** 用指定 data 起临时服务。 */
async function withServerData(data, fn, connections = fakeConnections()) {
  const handler = createApiHandler({ connections, data, history: fakeHistory() })
  const server = createServer((req, res) => {
    void handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    await fn({ base: `http://127.0.0.1:${port}${API_PREFIX}` })
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

/** POST JSON。 */
function postJson(url, body) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('审批：P0-4 allowWrites 自我提权与删除连接必须 ask', () => {
  const records = new Map([
    ['c_read', { id: 'c_read', name: '只读库', type: 'mysql', allowWrites: false }],
    ['c_write', { id: 'c_write', name: '可写库', type: 'mysql', allowWrites: true }],
  ])
  const connections = {
    requireRecord(id) {
      const record = records.get(id)
      if (record === undefined) throw new DbError('NOT_FOUND', '没有这个连接')
      return record
    },
  }

  const createAsk = decidePreExecute({
    name: 'db_connection_create',
    arguments: { name: '新库', type: 'mysql', host: 'h', allowWrites: true },
  }, connections)
  assert.equal(createAsk.kind, 'ask')
  assert.match(createAsk.reason, /新库/)
  assert.match(createAsk.reason, /false\s*→\s*true/)
  assert.equal(decidePreExecute({
    name: 'db_connection_create',
    arguments: { name: '新库', type: 'mysql', host: 'h' },
  }, connections), undefined)

  const updateAsk = decidePreExecute({
    name: 'db_connection_update',
    arguments: { id: 'c_read', allowWrites: true },
  }, connections)
  assert.equal(updateAsk.kind, 'ask')
  assert.match(updateAsk.reason, /只读库/)
  assert.match(updateAsk.reason, /false\s*(?:→|改为)\s*true/)
  assert.equal(decidePreExecute({
    name: 'db_connection_update',
    arguments: { id: 'c_write', allowWrites: true },
  }, connections), undefined)
  assert.equal(decidePreExecute({
    name: 'db_connection_update',
    arguments: { id: 'c_read', allowWrites: false },
  }, connections), undefined)
  assert.equal(decidePreExecute({
    name: 'db_connection_update',
    arguments: { id: 'c_read', name: '改个名' },
  }, connections), undefined)
  assert.equal(decidePreExecute({
    name: 'db_connection_update',
    arguments: { id: 'c_missing', allowWrites: true },
  }, connections), undefined)

  const deleteAsk = decidePreExecute({
    name: 'db_connection_delete',
    arguments: { id: 'c_write', confirmName: '可写库' },
  }, connections)
  assert.equal(deleteAsk.kind, 'ask')
  assert.match(deleteAsk.reason, /可写库/)
  assert.match(deleteAsk.reason, /不可恢复/)
  assert.equal(decidePreExecute({
    name: 'db_connection_delete',
    arguments: { id: 'c_missing', confirmName: 'x' },
  }, connections), undefined)

  assert.equal(decidePreExecute({ name: 'db_connection_list', arguments: {} }, connections), undefined)
  // 审批注册在 index.ts 内联；approval.ts 不再导出死代码。
  assert.equal('registerApproval' in approvalModule, false)
})

test('审批：展示文案脱敏（SQL / Redis / Mongo）', () => {
  const records = new Map([
    ['c_sql', { id: 'c_sql', name: '可写 MySQL', type: 'mysql', allowWrites: true }],
    ['c_redis', { id: 'c_redis', name: '可写 Redis', type: 'redis', allowWrites: true }],
    ['c_mongo', { id: 'c_mongo', name: '可写 Mongo', type: 'mongodb', allowWrites: true }],
  ])
  const connections = {
    requireRecord(id) {
      const record = records.get(id)
      if (record === undefined) throw new DbError('NOT_FOUND', '没有这个连接')
      return record
    },
  }

  /** 审批文案三个字段都不能出现密码，且保留 *** 占位。 */
  function assertRedacted(decision, secret) {
    assert.equal(decision.kind, 'ask')
    for (const text of [decision.reason, decision.displayReason.zh, decision.displayReason.en]) {
      assert.equal(text.includes(secret), false, `审批文案泄漏密码：${text}`)
      assert.ok(text.includes('***'), `审批文案缺少脱敏占位：${text}`)
    }
  }

  assertRedacted(decidePreExecute({
    name: 'db_execute',
    arguments: { id: 'c_sql', sql: "CREATE USER u IDENTIFIED BY 'p@ss-ident'" },
  }, connections), 'p@ss-ident')

  // 行注释跨折行：必须先脱敏再折叠空白，否则 `--` 会把后面的 BY 与密码一起注释掉。
  assertRedacted(decidePreExecute({
    name: 'db_execute',
    arguments: { id: 'c_sql', sql: "CREATE USER u IDENTIFIED -- note\n BY 'line-secret'" },
  }, connections), 'line-secret')

  // MySQL `#` 行注释同理（依赖 history.ts 的 SEP 支持 `#`）。
  assertRedacted(decidePreExecute({
    name: 'db_execute',
    arguments: { id: 'c_sql', sql: "CREATE USER u IDENTIFIED # note\n BY 'hash-secret'" },
  }, connections), 'hash-secret')

  const redisCommands = [
    ['AUTH alice s3cret-pass', 's3cret-pass'],
    ['HELLO 3 AUTH alice s3cret-pass', 's3cret-pass'],
    ['ACL SETUSER bob >s3cret-pass', 's3cret-pass'],
    ['MIGRATE h 6379 key 0 5000 AUTH alice s3cret-pass', 's3cret-pass'],
  ]
  for (const [command, secret] of redisCommands) {
    assertRedacted(decidePreExecute({
      name: 'db_redis_command',
      arguments: { id: 'c_redis', command },
    }, connections), secret)
  }

  assertRedacted(decidePreExecute({
    name: 'db_mongo_write',
    arguments: {
      id: 'c_mongo',
      operation: { op: 'deleteMany', collection: "users IDENTIFIED BY 'mongo-secret'" },
    },
  }, connections), 'mongo-secret')
})

test('工具 schema：数值与长度边界、db_query 上限声明', () => {
  const tools = createToolDefinitions({ connections: {}, data: {}, history: {} })
  const properties = name => tools.find(tool => tool.name === name).parameters.properties

  const profile = properties('db_connection_create')
  assert.equal(profile.port.minimum, 1)
  assert.equal(profile.port.maximum, 65535)
  assert.equal(profile.name.minLength, 1)
  assert.equal(profile.name.maxLength, 80)
  assert.equal(profile.url.maxLength, 2048)
  assert.equal(profile.notes.maxLength, 2000)
  assert.equal(profile.allowWrites.type, 'boolean')

  const query = properties('db_query')
  assert.equal(query.maxRows.minimum, 1)
  assert.equal(query.maxRows.maximum, 1000)
  assert.equal(query.timeoutMs.minimum, 1000)
  assert.equal(query.timeoutMs.maximum, 300000)
  assert.equal(query.sql.maxLength, 1000000)

  assert.equal(properties('db_query_history').limit.minimum, 1)
  assert.equal(properties('db_query_history').limit.maximum, 200)
  assert.equal(properties('db_redis_scan').count.minimum, 1)
  assert.equal(properties('db_redis_scan').count.maximum, 500)
  assert.equal(properties('db_redis_get').count.maximum, 200)
  assert.equal(properties('db_connection_update').id.maxLength, 64)
})

test('工具：maxRows / limit 实际 clamp 与取消信号透传', async () => {
  const calls = []
  const data = {
    query: async input => {
      calls.push({ name: 'query', input })
      return ok({ result: { columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 1 } })
    },
    listTables: async input => {
      calls.push({ name: 'listTables', input })
      return ok({ tables: [] })
    },
    redisScan: async input => {
      calls.push({ name: 'redisScan', input })
      return ok({ keys: [], cursor: '0', scanned: 0, finished: true })
    },
    execute: async input => {
      calls.push({ name: 'execute', input })
      return ok({ statements: [], results: [] })
    },
    script: async () => {
      throw new Error('db_execute 应走 data.execute，不应走 data.script')
    },
  }
  const historyCalls = []
  const history = {
    list(options) {
      historyCalls.push(options)
      return []
    },
    add: async () => {},
    clear: async () => {},
    size: () => 0,
  }
  const tools = createToolDefinitions({ connections: {}, data, history })
  const byName = name => tools.find(tool => tool.name === name)
  const signal = new AbortController().signal

  await byName('db_query').execute({ id: 'c_abcdefghij', sql: 'SELECT 1', maxRows: 5000, timeoutMs: 999999 }, { signal })
  assert.equal(calls.at(-1).input.maxRows, 1000)
  assert.equal(calls.at(-1).input.timeoutMs, 300000)
  assert.equal(calls.at(-1).input.signal, signal)

  await byName('db_query').execute({ id: 'c_abcdefghij', sql: 'SELECT 1' })
  assert.equal(calls.at(-1).input.maxRows, undefined)
  assert.equal(calls.at(-1).input.signal, undefined)

  await byName('db_list_tables').execute({ id: 'c_abcdefghij' }, { signal })
  assert.equal(calls.at(-1).name, 'listTables')
  assert.equal(calls.at(-1).input.signal, signal)

  await byName('db_redis_scan').execute({ id: 'c_abcdefghij', count: 9999 }, { signal })
  assert.equal(calls.at(-1).input.count, 500)
  assert.equal(calls.at(-1).input.signal, signal)

  await byName('db_execute').execute({ id: 'c_abcdefghij', sql: 'INSERT INTO t VALUES (1)' }, { signal })
  assert.equal(calls.at(-1).name, 'execute')
  assert.equal(calls.at(-1).input.signal, signal)
  assert.equal(calls.at(-1).input.approved, true)

  await byName('db_query_history').execute({ limit: 9999 })
  assert.equal(historyCalls.at(-1).limit, 200)
  await byName('db_query_history').execute({ limit: 0 })
  assert.equal(historyCalls.at(-1).limit, 1)
})

test('HTTP：GET 数据端点失败按错误码映射状态码', async () => {
  const { data } = makeData({
    listDatabases: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: '没有连接' } }),
    listSchemas: async () => ({ ok: false, error: { code: 'WRITES_DISABLED', message: '只读' } }),
    listTables: async () => ({ ok: false, error: { code: 'QUERY_FAILED', message: 'boom' } }),
    redisScan: async () => ({ ok: false, error: { code: 'TIMEOUT', message: '太慢' } }),
  })
  await withServerData(data, async ({ base }) => {
    let response = await fetch(`${base}/databases?connectionId=c_abcdefghij`)
    assert.equal(response.status, 404)
    assert.equal((await response.json()).error.code, 'NOT_FOUND')

    response = await fetch(`${base}/schemas?connectionId=c_abcdefghij`)
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'WRITES_DISABLED')

    response = await fetch(`${base}/tables?connectionId=c_abcdefghij`)
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'QUERY_FAILED')

    response = await fetch(`${base}/redis/keys?connectionId=c_abcdefghij`)
    assert.equal(response.status, 504)
    assert.equal((await response.json()).error.code, 'TIMEOUT')
  })
})

test('HTTP：GET-only 路由收到 POST 返回 405 + Allow: GET', async () => {
  const { data, calls } = makeData()
  await withServerData(data, async ({ base }) => {
    const response = await postJson(`${base}/state`, {})
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'GET')
    const body = await response.json()
    assert.equal(body.ok, false)
    assert.equal(calls.length, 0)
  })
})

test('HTTP：请求体超限返回 413 + PAYLOAD_TOO_LARGE', async () => {
  const { data, calls } = makeData()
  await withServerData(data, async ({ base }) => {
    const response = await postJson(`${base}/query`, {
      connectionId: 'c_abcdefghij',
      sql: 'SELECT 1',
      padding: 'x'.repeat(300 * 1024),
    })
    assert.equal(response.status, 413)
    assert.equal((await response.json()).error.code, 'PAYLOAD_TOO_LARGE')
    assert.equal(calls.length, 0)
  })
})

test('HTTP：Sec-Fetch-Site 纵深防御', async () => {
  const { data } = makeData()
  await withServerData(data, async ({ base }) => {
    for (const value of ['cross-site', 'same-site']) {
      const response = await fetch(`${base}/state`, { headers: { 'sec-fetch-site': value } })
      assert.equal(response.status, 403, `Sec-Fetch-Site: ${value}`)
      assert.equal((await response.json()).error.code, 'FORBIDDEN')
    }
    for (const value of ['same-origin', 'none']) {
      const response = await fetch(`${base}/state`, { headers: { 'sec-fetch-site': value } })
      assert.equal(response.status, 200, `Sec-Fetch-Site: ${value}`)
    }
    const missing = await fetch(`${base}/state`)
    assert.equal(missing.status, 200)
  })
})

test('HTTP：读取请求体超时按 408 结束', async () => {
  assert.equal(BODY_READ_TIMEOUT_MS, 10000)
  const req = new EventEmitter()
  req.resume = () => {}
  await assert.rejects(
    readJsonBody(req, 1024, 20),
    error => error.status === 408 && error.code === 'REQUEST_TIMEOUT',
  )
})

test('HTTP：数据调用拿到取消信号，客户端断开时信号中止', async () => {
  let captured
  const { data } = makeData()
  data.listDatabases = input => {
    captured = input
    return new Promise(resolve => {
      const done = () => resolve(ok({ databases: [] }))
      if (input.signal?.aborted === true) {
        done()
        return
      }
      input.signal?.addEventListener('abort', done, { once: true })
      setTimeout(done, 1000)
    })
  }
  await withServerData(data, async ({ base }) => {
    const controller = new AbortController()
    const pending = fetch(`${base}/databases?connectionId=c_abcdefghij`, { signal: controller.signal })
      .catch(error => error)
    setTimeout(() => controller.abort(), 30)
    await pending
    for (let index = 0; index < 100 && captured?.signal?.aborted !== true; index += 1) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.ok(captured, '数据层应收到请求输入')
    assert.equal(typeof captured.signal?.aborted, 'boolean')
    assert.equal(captured.signal.aborted, true)
  })
})

test('HTTP：危险操作要求一次性票据，请求体 confirm:true 不再放行', async () => {
  const { data, calls } = makeData({
    script: async input => {
      calls.push({ name: 'script', input })
      if (input.confirm !== true) {
        return { ok: false, error: { code: 'APPROVAL_REQUIRED', message: '该脚本属于危险操作，需要确认' } }
      }
      return ok({ statements: [] })
    },
  })
  // 需要一个能解析出方言与写开关的连接：危险判定依赖连接记录（sqlite + allowWrites）。
  const connections = fakeConnections()
  connections.requireRecord = id => {
    if (id !== 'c_abcdefghij') throw new DbError('NOT_FOUND', '没有这个连接')
    return { id: 'c_abcdefghij', name: 'local', type: 'sqlite', allowWrites: true }
  }
  const body = { connectionId: 'c_abcdefghij', sql: 'DROP TABLE t' }

  await withServerData(data, async ({ base }) => {
    // 只带请求体 confirm:true：自证不再是授权，数据层一次都不该被调用。
    let response = await postJson(`${base}/script`, { ...body, confirm: true })
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'CONFIRM_REQUIRED')
    assert.equal(calls.length, 0)

    // 先 issue 再执行：票据绑定这份 body，成功后数据层拿到核验过的 confirm:true。
    const issued = await postJson(`${base}/confirm/issue`, { ...body, kind: 'script' })
    assert.equal(issued.status, 200)
    const { ticket } = await issued.json()
    response = await postJson(`${base}/script`, { ...body, ticket })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).input.confirm, true)

    // 一次性：同一张票据再执行被拒。
    response = await postJson(`${base}/script`, { ...body, ticket })
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'CONFIRM_INVALID')
    assert.equal(calls.length, 1)
  }, connections)
})

test('服务层：危险操作必须 confirm:true 或工具审批 approved', () => {
  assert.throws(
    () => requireDangerousApproval(false, false, '危险操作'),
    error => error instanceof DbError && error.code === 'APPROVAL_REQUIRED',
  )
  assert.doesNotThrow(() => requireDangerousApproval(false, true, '危险操作'))
  assert.doesNotThrow(() => requireDangerousApproval(true, false, '危险操作'))
})
