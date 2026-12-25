/**
 * http-live 轮回归（离线，真实库用例见 test/live/http.live.test.mjs）：
 * - 票据摘要必须保留 JSON 自己的 `__proto__` 键：普通对象赋值会把它丢成原型，
 *   两个只差该字段的请求体会共享摘要，签给 A 的票据能拿去执行 B（最低限度：摘要不同、
 *   票据不能跨这两份 body 使用）。
 * - `/history/clear` 的 connectionId 类型校验：非字符串 / 空串必须 400，不能静默升级成
 *   「清空全部历史」；畸形请求不消费票据、不调用 history.clear。
 * - 工具描述必须与真实审批语义一致：MongoDB 的 5 种受保护写（含单文档）都 ask，
 *   insert 不 ask；删除连接 / 打开写开关的审批也要写进描述。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { API_PREFIX, createApiHandler } from '../src/host/http.ts'
import { canonicalJson, createConfirmationStore, payloadDigest } from '../src/host/http-confirmation.ts'
import { createToolDefinitions } from '../src/host/tools.ts'
import { decidePreExecute } from '../src/host/approval.ts'

/** 连接服务假实现（sqlite + 允许写）。 */
function fakeConnections() {
  const record = {
    id: 'c_x',
    name: 'x',
    type: 'sqlite',
    kind: 'sql',
    allowWrites: true,
    color: 'default',
    createdAt: 'x',
    updatedAt: 'x',
  }
  return {
    stateView: () => ({ ok: true, connections: [record], types: [], stats: { count: 1, byType: { sqlite: 1 } } }),
    records: () => [record],
    requireRecord(id) {
      if (id !== record.id) throw new Error('not found')
      return record
    },
    list: async () => ({ ok: true, total: 1, connections: [record] }),
    get: async () => ({ ok: true, connection: record }),
    types: async () => ({ ok: true, count: 1, types: [] }),
    create: async () => ({ ok: true, connection: record }),
    update: async () => ({ ok: true, connection: record }),
    duplicate: async () => ({ ok: true, connection: record }),
    remove: async () => ({ ok: true, deleted: { id: record.id, name: record.name } }),
    test: async () => ({ ok: true, result: { serverVersion: '3.0', latencyMs: 1 } }),
  }
}

/** 数据服务假实现：记录 script 调用。 */
function makeData(calls = []) {
  return {
    listDatabases: async () => ({ ok: true, databases: [] }),
    listSchemas: async () => ({ ok: true, schemas: [] }),
    listTables: async () => ({ ok: true, tables: [] }),
    describe: async () => ({ ok: true, description: { columns: [], indexes: [], foreignKeys: [] } }),
    query: async () => ({ ok: true, result: { columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 1 } }),
    tablePage: async () => ({ ok: true, columns: [], rows: [], page: 1, pageSize: 100, hasMore: false, durationMs: 1, truncated: false }),
    insertRow: async () => ({ ok: true, affectedRows: 1 }),
    updateRow: async () => ({ ok: true, affectedRows: 1 }),
    deleteRow: async () => ({ ok: true, affectedRows: 1 }),
    importRows: async () => ({ ok: true, columns: [], total: 0 }),
    script: async input => {
      calls.push({ name: 'script', input })
      if (input.confirm !== true) {
        return { ok: false, error: { code: 'APPROVAL_REQUIRED', message: '需要确认' } }
      }
      return { ok: true, statements: [] }
    },
    execute: async input => {
      calls.push({ name: 'execute', input })
      return { ok: true, statements: [], results: [] }
    },
    mongoQuery: async () => ({ ok: true, result: { columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 1 } }),
    mongoWrite: async () => ({ ok: true, matched: 0, modified: 0, inserted: 0, deleted: 0 }),
    redisScan: async () => ({ ok: true, keys: [], cursor: '0', scanned: 0, finished: true }),
    redisGet: async () => ({ ok: true, key: 'k', type: 'string', ttlMs: -1, length: 1, value: 'v', truncated: false }),
    redisCommand: async () => ({ ok: true, result: { reply: 'PONG', class: 'read', durationMs: 1 }, command: 'PING' }),
    redisWrite: async () => ({ ok: true, affected: 1, command: 'SET k v' }),
  }
}

/** 历史假实现：记录 clear 的入参。 */
function makeHistory(clearCalls = []) {
  return {
    load: async () => {},
    list: () => [],
    add: async () => {},
    async clear(connectionId) {
      clearCalls.push(connectionId)
    },
    size: () => 0,
  }
}

/** 起一个临时 HTTP 服务。 */
async function withServer(handler, fn) {
  const server = createServer((req, res) => {
    void handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}${API_PREFIX}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

/** 发一段原始 JSON 文本（保留 JSON 自己的 `__proto__` 键）。 */
function postRaw(url, text) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text })
}

test('票据摘要：JSON 自己的 __proto__ 键不能从规范化里消失', () => {
  const plain = JSON.parse('{"a":1}')
  const proto1 = JSON.parse('{"a":1,"__proto__":{"x":1}}')
  const proto2 = JSON.parse('{"a":1,"__proto__":{"x":2}}')

  // 它们在对象上确实是自己的属性（不是原型）。
  assert.equal(Object.hasOwn(proto1, '__proto__'), true)
  assert.equal(Object.getPrototypeOf(proto1), Object.prototype)

  assert.notEqual(payloadDigest(proto1), payloadDigest(plain))
  assert.notEqual(payloadDigest(proto1), payloadDigest(proto2))
  const canonical = canonicalJson(proto1)
  assert.ok(canonical.includes('"__proto__"'), `规范化丢了 __proto__：${canonical}`)
  assert.equal(Object.hasOwn(JSON.parse(canonical), '__proto__'), true)

  // 嵌套对象同样保留。
  const nested = JSON.parse('{"op":{"__proto__":{"x":1},"a":2}}')
  assert.ok(canonicalJson(nested).includes('"__proto__"'))
  assert.notEqual(payloadDigest(nested), payloadDigest(JSON.parse('{"op":{"a":2}}')))

  // 原有语义不变：键序无关、忽略顶层 ticket / confirm / kind、数组保序。
  assert.equal(payloadDigest({ a: 1, b: 2 }), payloadDigest({ b: 2, a: 1 }))
  assert.equal(payloadDigest({ a: [1, 2] }), payloadDigest({ a: [1, 2], confirm: true, ticket: 't', kind: 'script' }))
  assert.notEqual(payloadDigest({ a: [1, 2] }), payloadDigest({ a: [2, 1] }))
})

test('票据：只差 __proto__ 的请求体不能复用同一张票据', async () => {
  const calls = []
  const connections = fakeConnections()
  const handler = createApiHandler({
    connections,
    data: makeData(calls),
    history: makeHistory(),
    confirmations: createConfirmationStore(),
  })
  const issueRaw = '{"connectionId":"c_x","sql":"DROP TABLE t","__proto__":{"x":1},"kind":"script"}'
  await withServer(handler, async base => {
    let response = await postRaw(`${base}/confirm/issue`, issueRaw)
    assert.equal(response.status, 200)
    const { ticket } = await response.json()

    // 换掉 __proto__ 的内容（请求体语义不同）：摘要不同 → 不接受，数据层一次都没被调用。
    const wrong = `{"connectionId":"c_x","sql":"DROP TABLE t","__proto__":{"x":2},"ticket":${JSON.stringify(ticket)}}`
    response = await postRaw(`${base}/script`, wrong)
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'CONFIRM_INVALID')
    assert.equal(calls.length, 0)

    // 原样的请求体 + 同一张票据仍可用：错 body 的失败不会把票据消耗掉。
    const right = `{"connectionId":"c_x","sql":"DROP TABLE t","__proto__":{"x":1},"ticket":${JSON.stringify(ticket)}}`
    response = await postRaw(`${base}/script`, right)
    assert.equal(response.status, 200)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].input.confirm, true)
  })
})

test('HTTP /history/clear：connectionId 非字符串或空串必须 400，不静默清空全部', async () => {
  const clearCalls = []
  const confirmations = createConfirmationStore()
  const handler = createApiHandler({
    connections: fakeConnections(),
    data: makeData(),
    history: makeHistory(clearCalls),
    confirmations,
  })
  await withServer(handler, async base => {
    // 合法：带字符串只清该连接。
    let response = await postRaw(`${base}/confirm/issue`, JSON.stringify({ connectionId: 'c_x', kind: 'history-clear' }))
    assert.equal(response.status, 200)
    let ticket = (await response.json()).ticket
    response = await postRaw(`${base}/history/clear`, JSON.stringify({ connectionId: 'c_x', ticket }))
    assert.equal(response.status, 200)
    assert.deepEqual(clearCalls, ['c_x'])

    // 合法：省略 connectionId 才是清空全部。
    response = await postRaw(`${base}/confirm/issue`, JSON.stringify({ kind: 'history-clear' }))
    ticket = (await response.json()).ticket
    response = await postRaw(`${base}/history/clear`, JSON.stringify({ ticket }))
    assert.equal(response.status, 200)
    assert.deepEqual(clearCalls, ['c_x', undefined])

    // 非字符串 / 空串：400 INVALID_INPUT，且不能清空全部、也不消耗票据。
    for (const bad of [123, null, '', '   ', { id: 'c_x' }, ['c_x']]) {
      const body = { connectionId: bad, kind: 'history-clear' }
      response = await postRaw(`${base}/confirm/issue`, JSON.stringify(body))
      assert.equal(response.status, 200)
      ticket = (await response.json()).ticket
      const pendingBefore = confirmations.pending()
      response = await postRaw(`${base}/history/clear`, JSON.stringify({ connectionId: bad, ticket }))
      assert.equal(response.status, 400, `connectionId=${JSON.stringify(bad)}`)
      const payload = await response.json()
      assert.equal(payload.ok, false)
      assert.equal(payload.error.code, 'INVALID_INPUT')
      assert.equal(payload.error.field, 'connectionId')
      assert.deepEqual(clearCalls, ['c_x', undefined], '畸形请求不能调用 history.clear')
      assert.equal(confirmations.pending(), pendingBefore, '校验在消费票据之前，畸形请求不能烧掉票据')
    }
  })
})

test('工具描述与审批语义一致：Mongo 5 种受保护写都 ask，insert 不 ask', () => {
  const tools = createToolDefinitions({ connections: {}, data: {}, history: {} })
  const description = name => tools.find(tool => tool.name === name).description

  const mongo = description('db_mongo_write')
  for (const op of ['updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany']) {
    assert.ok(mongo.includes(op), `db_mongo_write 描述缺少 ${op}`)
  }
  assert.match(mongo, /单文档/)
  assert.match(mongo, /审批|批准/)
  assert.doesNotMatch(mongo, /批量修改 \/ 删除会要求用户批准/, '旧文案暗示单文档写不需要审批')

  assert.match(description('db_connection_delete'), /审批|批准/)
  assert.match(description('db_connection_create'), /允许写操作[^。]*审批|审批[^。]*允许写操作/)
  assert.match(description('db_connection_update'), /允许写操作[^。]*审批|审批[^。]*允许写操作/)

  // 审批实现与文案对齐：5 种受保护写都 ask；insertOne / insertMany 放行。
  const record = { id: 'c_mongo', name: 'mo', type: 'mongodb', allowWrites: true }
  const connections = { requireRecord: id => (id === record.id ? record : (() => { throw new Error('missing') })()) }
  for (const op of ['updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany']) {
    const decision = decidePreExecute({
      name: 'db_mongo_write',
      arguments: { id: 'c_mongo', operation: { op, collection: 'c', filter: { a: 1 } } },
    }, connections)
    assert.equal(decision?.kind, 'ask', `${op} 应请求审批`)
  }
  for (const op of ['insertOne', 'insertMany']) {
    assert.equal(decidePreExecute({
      name: 'db_mongo_write',
      arguments: { id: 'c_mongo', operation: { op, collection: 'c', document: { a: 1 } } },
    }, connections), undefined, `${op} 不应请求审批`)
  }
})
