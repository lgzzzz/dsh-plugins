/**
 * HTTP 二次确认票据（契约 B）回归：
 * - `canonicalJson` / `payloadDigest` 对键序不敏感，忽略顶层 ticket / confirm / kind；
 * - 票据一次性、短时效，kind / digest 不匹配拒绝；
 * - `/confirm/issue` 原样收 body、校验 kind、签发 90 秒票据；
 * - /script 危险语句、/rows/delete 多 key、/action 改 allowWrites 与 delete、/history/clear、
 *   /mongo/write 批量写、/redis/command 高危命令都必须带票据（无票据 4xx）；
 * - 请求体里的 `confirm: true` 不再放行；
 * - SQLite ATTACH 严格口径：默认拒绝，写开关 + 有效票据才放行。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { API_PREFIX, createApiHandler } from '../src/host/http.ts'
import { canonicalJson, createConfirmationStore, payloadDigest } from '../src/host/http-confirmation.ts'
import { DbError } from '../src/host/errors.ts'

/** 连接服务假实现：带 records / calls，覆盖 /action 的四个动作。 */
function makeConnections(recordList) {
  const records = new Map(recordList.map(record => [record.id, {
    color: 'default',
    createdAt: 'x',
    updatedAt: 'x',
    ...record,
  }]))
  const calls = { create: [], update: [], remove: [], duplicate: [] }
  const view = record => ({
    ...record,
    supported: true,
    typeLabel: record.type,
    kind: record.type === 'sqlite' || record.type === 'mysql' || record.type === 'postgres' ? 'sql' : record.type,
    endpoint: record.host ?? '',
    hasPassword: false,
  })
  return {
    calls,
    stateView: () => ({
      ok: true,
      connections: [...records.values()].map(view),
      types: [],
      stats: { count: records.size, byType: {} },
    }),
    records: () => [...records.values()],
    requireRecord(id) {
      const record = records.get(id)
      if (record === undefined) throw new DbError('NOT_FOUND', '没有这个连接')
      return record
    },
    async create(profile) {
      calls.create.push(profile)
      const record = {
        id: 'c_new',
        name: profile.name ?? 'new',
        type: profile.type ?? 'sqlite',
        allowWrites: profile.allowWrites === true,
      }
      records.set(record.id, record)
      return { ok: true, connection: view(record) }
    },
    async update(id, patch) {
      calls.update.push({ id, patch })
      const record = records.get(id)
      if (record === undefined) return { ok: false, error: { code: 'NOT_FOUND', message: '没有这个连接' } }
      Object.assign(record, patch)
      return { ok: true, connection: view(record) }
    },
    async remove(id, confirmName) {
      calls.remove.push({ id, confirmName })
      const record = records.get(id)
      if (record === undefined) return { ok: false, error: { code: 'NOT_FOUND', message: '没有这个连接' } }
      if (confirmName !== record.name) {
        return { ok: false, error: { code: 'CONFIRM_MISMATCH', message: '连接名不匹配' } }
      }
      records.delete(id)
      return { ok: true, deleted: { id, name: record.name } }
    },
    async duplicate(id, newName) {
      calls.duplicate.push({ id, newName })
      return { ok: true, connection: view(records.get(id)) }
    },
    async test() {
      return { ok: true, result: { serverVersion: '3.0', latencyMs: 1 } }
    },
  }
}

/** 数据服务假实现：只记录调用，便于断言“被拦下时数据层没被调用”。 */
function makeData(overrides = {}) {
  const calls = []
  const record = (name, input) => {
    calls.push({ name, input })
  }
  const data = {
    listDatabases: async input => {
      record('listDatabases', input)
      return { ok: true, databases: [] }
    },
    listTables: async input => {
      record('listTables', input)
      return { ok: true, tables: [] }
    },
    query: async input => {
      record('query', input)
      return { ok: true, result: { columns: [], rows: [], rowCount: 0, truncated: false, durationMs: 1 } }
    },
    tablePage: async input => {
      record('tablePage', input)
      return { ok: true, columns: [], rows: [], page: 1, pageSize: 100, hasMore: false, durationMs: 1, truncated: false }
    },
    insertRow: async input => {
      record('insertRow', input)
      return { ok: true, affectedRows: 1 }
    },
    updateRow: async input => {
      record('updateRow', input)
      return { ok: true, affectedRows: 1 }
    },
    deleteRow: async input => {
      record('deleteRow', input)
      return { ok: true, affectedRows: input.keys?.length ?? 0 }
    },
    script: async input => {
      record('script', input)
      return { ok: true, statements: [] }
    },
    mongoWrite: async input => {
      record('mongoWrite', input)
      return { ok: true, matched: 0, modified: 0, inserted: 0, deleted: 0 }
    },
    redisCommand: async input => {
      record('redisCommand', input)
      return { ok: true, result: { reply: 'OK', class: 'write', durationMs: 1 }, command: input.command }
    },
    ...overrides,
  }
  return { data, calls }
}

/** 历史假实现。 */
function makeHistory() {
  const calls = []
  return {
    calls,
    load: async () => {},
    list: () => [],
    add: async () => {},
    async clear(connectionId) {
      calls.push({ connectionId })
    },
    size: () => 0,
  }
}

/** 起一个临时 HTTP 服务（handler 依赖可替换）。 */
async function withServer(deps, fn) {
  const handler = createApiHandler(deps)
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

/** 从响应里取错误码。 */
async function errorCodeOf(response) {
  const payload = await response.json()
  assert.equal(payload.ok, false)
  return payload.error.code
}

/** 先签发票据；返回 ticket。 */
async function issueTicket(base, body, kind) {
  const response = await postJson(`${base}/confirm/issue`, { ...body, kind })
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.ok, true)
  assert.equal(typeof payload.ticket, 'string')
  assert.ok(payload.ticket.length >= 16, '票据不应太短')
  return payload.ticket
}

/** 通用依赖：一个可写 sqlite 连接 + 一个只读 mysql 连接。 */
function standardDeps(options = {}) {
  const connections = makeConnections([
    { id: 'c_sqlite', name: '本地库', type: 'sqlite', allowWrites: true },
    { id: 'c_read', name: '只读库', type: 'mysql', allowWrites: false },
    { id: 'c_write', name: '可写库', type: 'mysql', allowWrites: true },
  ])
  const { data, calls } = makeData(options.dataOverrides)
  const history = makeHistory()
  const deps = { connections, data, history }
  if (options.confirmations !== undefined) deps.confirmations = options.confirmations
  return { deps, connections, data, calls, history }
}

/** 断言某个数据方法一次都没被调用（被票据拦下）。 */
function assertNoCall(calls, name) {
  assert.equal(calls.some(call => call.name === name), false, `被拦下时不应调用 data.${name}`)
}

// ---------------------------------------------------------------------------
// 纯函数：摘要规范化
// ---------------------------------------------------------------------------

test('票据：canonicalJson 递归排序、丢弃 undefined、数组保序', () => {
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }))
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}')
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}')
  assert.equal(
    canonicalJson({ x: { d: 4, c: { b: 2, a: 1 } } }),
    '{"x":{"c":{"a":1,"b":2},"d":4}}',
  )
  // 数组顺序是语义的一部分，不能排序。
  assert.equal(canonicalJson({ a: [2, 1] }), '{"a":[2,1]}')
  assert.equal(canonicalJson({ a: [1, { y: 2, x: 1 }] }), '{"a":[1,{"x":1,"y":2}]}')
  // 数组里的 undefined 按 JSON 语义变成 null。
  assert.equal(canonicalJson({ a: [1, undefined] }), '{"a":[1,null]}')
  assert.equal(canonicalJson(undefined), 'null')
})

test('票据：payloadDigest 键序无关，忽略 ticket / confirm / kind，其它字段敏感', () => {
  const base = { connectionId: 'c_sqlite', sql: 'DROP TABLE t' }
  const digest = payloadDigest(base)
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal(payloadDigest({ sql: 'DROP TABLE t', connectionId: 'c_sqlite' }), digest)
  // 票据 / 兼容布尔 / 用途元数据都不参与摘要：客户端可以先 issue 再原样执行。
  assert.equal(payloadDigest({ ...base, ticket: 'tk_123' }), digest)
  assert.equal(payloadDigest({ ...base, confirm: true }), digest)
  assert.equal(payloadDigest({ ...base, kind: 'script' }), digest)
  assert.equal(payloadDigest({ ...base, ticket: 'tk_1', confirm: false, kind: 'config' }), digest)
  // 值不同 → 摘要不同。
  assert.notEqual(payloadDigest({ ...base, sql: 'DROP TABLE t2' }), digest)
  assert.notEqual(payloadDigest({ ...base, connectionId: 'c_other' }), digest)
  assert.notEqual(payloadDigest({}), digest)
  // 嵌套结构参与摘要（只有顶层 ticket/confirm/kind 被忽略）。
  assert.notEqual(
    payloadDigest({ operation: { op: 'deleteMany', collection: 'a' } }),
    payloadDigest({ operation: { op: 'deleteMany', collection: 'b' } }),
  )
  assert.notEqual(
    payloadDigest({ values: { confirm: 1 } }),
    payloadDigest({ values: { confirm: 2 } }),
  )
  // 非对象 body 按空对象处理（HTTP 层已拒绝非对象，这里只保证不抛）。
  assert.equal(payloadDigest('x'), payloadDigest({}))
})

// ---------------------------------------------------------------------------
// 票据生命周期
// ---------------------------------------------------------------------------

test('票据：一次性、过期、kind / digest 不匹配都拒绝', () => {
  let now = 1_000_000
  const store = createConfirmationStore({ ttlMs: 90_000, now: () => now })

  const first = store.issue({ kind: 'script', digest: 'd1' })
  assert.ok(first.expiresAt > now)
  assert.equal(store.pending(), 1)
  assert.deepEqual(store.consume({ kind: 'script', digest: 'd1', ticket: first.ticket }), { ok: true })
  // 一次性：第二遍直接失效。
  assert.deepEqual(store.consume({ kind: 'script', digest: 'd1', ticket: first.ticket }), {
    ok: false,
    code: 'CONFIRM_INVALID',
  })

  // 缺票据 / 非字符串。
  for (const ticket of [undefined, null, '', '   ', 42, {}]) {
    const outcome = store.consume({ kind: 'script', digest: 'd1', ticket })
    assert.equal(outcome.ok, false)
    assert.equal(outcome.code, 'CONFIRM_REQUIRED')
  }

  // 伪造票据。
  assert.deepEqual(store.consume({ kind: 'script', digest: 'd1', ticket: 'not-a-ticket' }), {
    ok: false,
    code: 'CONFIRM_INVALID',
  })

  // kind / digest 不匹配：票据不消费，仍可用于它绑定的那份请求。
  const second = store.issue({ kind: 'history-clear', digest: 'd2' })
  assert.deepEqual(store.consume({ kind: 'script', digest: 'd2', ticket: second.ticket }), {
    ok: false,
    code: 'CONFIRM_INVALID',
  })
  assert.deepEqual(store.consume({ kind: 'history-clear', digest: 'other', ticket: second.ticket }), {
    ok: false,
    code: 'CONFIRM_INVALID',
  })
  assert.deepEqual(store.consume({ kind: 'history-clear', digest: 'd2', ticket: second.ticket }), { ok: true })

  // 过期。
  const third = store.issue({ kind: 'script', digest: 'd3' })
  now += 90_000
  assert.deepEqual(store.consume({ kind: 'script', digest: 'd3', ticket: third.ticket }), {
    ok: false,
    code: 'CONFIRM_EXPIRED',
  })
  assert.equal(store.pending(), 0)

  // clear：插件卸载后旧票据不能再用。
  const fourth = store.issue({ kind: 'config', digest: 'd4' })
  assert.ok(fourth.ticket)
  store.clear()
  assert.equal(store.pending(), 0)
  assert.equal(store.consume({ kind: 'config', digest: 'd4', ticket: fourth.ticket }).code, 'CONFIRM_INVALID')
})

// ---------------------------------------------------------------------------
// /confirm/issue
// ---------------------------------------------------------------------------

test('HTTP：/confirm/issue 校验 kind、返回 90 秒票据', async () => {
  const { deps } = standardDeps()
  await withServer(deps, async ({ base }) => {
    let response = await postJson(`${base}/confirm/issue`, { connectionId: 'c_sqlite', sql: 'SELECT 1' })
    assert.equal(response.status, 400)
    assert.equal(await errorCodeOf(response), 'INVALID_INPUT')

    response = await postJson(`${base}/confirm/issue`, { connectionId: 'c_sqlite', sql: 'SELECT 1', kind: 'nope' })
    assert.equal(response.status, 400)
    assert.equal(await errorCodeOf(response), 'INVALID_INPUT')

    const before = Date.now()
    response = await postJson(`${base}/confirm/issue`, {
      connectionId: 'c_sqlite',
      sql: 'SELECT 1',
      kind: 'script',
    })
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.ok, true)
    assert.equal(payload.kind, 'script')
    assert.ok(payload.ticket.length >= 16)
    assert.ok(payload.expiresAt >= before + 89_000, `TTL 应接近 90 秒，实际 ${payload.expiresAt - before}`)
    assert.ok(payload.expiresAt <= Date.now() + 91_000)

    // 大 body 也能签（/script 的请求体上限与 issue 一致）。
    response = await postJson(`${base}/confirm/issue`, {
      connectionId: 'c_sqlite',
      sql: 'SELECT 1',
      kind: 'script',
      padding: 'x'.repeat(300 * 1024),
    })
    assert.equal(response.status, 200)

    // GET 该端点 405。
    response = await fetch(`${base}/confirm/issue`)
    assert.equal(response.status, 405)
    assert.equal(response.headers.get('allow'), 'POST')
  })
})

// ---------------------------------------------------------------------------
// 危险端点
// ---------------------------------------------------------------------------

test('HTTP：/script 危险语句要票据，confirm:true 不再放行', async () => {
  const { deps, calls } = standardDeps()
  await withServer(deps, async ({ base }) => {
    const body = { connectionId: 'c_sqlite', sql: 'DROP TABLE t' }

    let response = await postJson(`${base}/script`, body)
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    assertNoCall(calls, 'script')

    // 请求体自证不再是授权。
    response = await postJson(`${base}/script`, { ...body, confirm: true })
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    assertNoCall(calls, 'script')

    // 先 issue 再执行：数据层拿到的 confirm 是核验后的 true。
    const ticket = await issueTicket(base, body, 'script')
    response = await postJson(`${base}/script`, { ...body, ticket })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).name, 'script')
    assert.equal(calls.at(-1).input.confirm, true)

    // 一次性：同一张票据不能再执行。
    response = await postJson(`${base}/script`, { ...body, ticket })
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_INVALID')

    // 换 SQL 后旧票据失效（绑定请求体）。
    const another = await issueTicket(base, body, 'script')
    response = await postJson(`${base}/script`, { ...body, sql: 'DROP TABLE other', ticket: another })
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_INVALID')

    // 用途不匹配：拿 config 票据执行 script。
    const configTicket = await issueTicket(base, body, 'config')
    response = await postJson(`${base}/script`, { ...body, ticket: configTicket })
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_INVALID')

    // 只读脚本不需要票据。
    response = await postJson(`${base}/script`, { connectionId: 'c_sqlite', sql: 'SELECT 1' })
    assert.equal(response.status, 200)

    // dryRun 只预览分类，不执行 → 不需要票据。
    response = await postJson(`${base}/script`, { ...body, dryRun: true })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).name, 'script')
    assert.equal(calls.at(-1).input.confirm, true, 'dryRun 预览要让数据层返回分类结果')
  })
})

test('HTTP：/rows/delete 一次多 key 要票据，单 key 不要', async () => {
  const { deps, calls } = standardDeps()
  await withServer(deps, async ({ base }) => {
    const single = { connectionId: 'c_sqlite', table: 't', keys: [{ id: 1 }] }
    let response = await postJson(`${base}/rows/delete`, single)
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).name, 'deleteRow')

    const batch = { connectionId: 'c_sqlite', table: 't', keys: [{ id: 1 }, { id: 2 }] }
    const before = calls.length
    response = await postJson(`${base}/rows/delete`, batch)
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    assert.equal(calls.length, before, '被拦下时不应再调用 deleteRow')

    const ticket = await issueTicket(base, batch, 'rows-write')
    response = await postJson(`${base}/rows/delete`, { ...batch, ticket })
    assert.equal(response.status, 200)
    assert.equal(calls.length, before + 1)
    // 票据通过后由 HTTP 层向数据层注入 confirm:true（不复信 body.confirm）。
    assert.equal(calls.at(-1).input.confirm, true)
  })
})

test('HTTP：/action 提权要 confirmName 逐字相等 + 票据', async () => {
  const { deps, connections } = standardDeps()
  await withServer(deps, async ({ base }) => {
    const escalate = { action: 'update', id: 'c_read', patch: { allowWrites: true } }

    // 缺 confirmName → CONFIRM_MISMATCH。
    let response = await postJson(`${base}/action`, escalate)
    assert.equal(response.status, 400)
    assert.equal(await errorCodeOf(response), 'CONFIRM_MISMATCH')
    assert.equal(connections.calls.update.length, 0)

    // confirmName 不是逐字相等（少一个字也不行）→ CONFIRM_MISMATCH。
    const withName = { ...escalate, confirmName: '只读' }
    response = await postJson(`${base}/action`, withName)
    assert.equal(response.status, 400)
    assert.equal(await errorCodeOf(response), 'CONFIRM_MISMATCH')
    assert.equal(connections.calls.update.length, 0)

    // 名字对了但没票据 → CONFIRM_REQUIRED。
    const exact = { ...escalate, confirmName: '只读库' }
    response = await postJson(`${base}/action`, exact)
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    assert.equal(connections.calls.update.length, 0)

    // 名字 + 票据 → 提权成功。
    const ticket = await issueTicket(base, exact, 'config')
    response = await postJson(`${base}/action`, { ...exact, ticket })
    assert.equal(response.status, 200)
    assert.equal(connections.calls.update.length, 1)
    assert.equal(connections.records().find(record => record.id === 'c_read').allowWrites, true)
  })
})

test('HTTP：/action 的 create(allowWrites) 与 delete 要票据', async () => {
  const { deps, connections } = standardDeps()
  await withServer(deps, async ({ base }) => {
    // 不带写开关的 create 不需要票据。
    let response = await postJson(`${base}/action`, { action: 'create', profile: { name: '普通库', type: 'sqlite', host: '/tmp/a.db' } })
    assert.equal(response.status, 200)

    // 自带 allowWrites:true 的 create 必须有票据。
    const elevated = { action: 'create', profile: { name: '可写库', type: 'sqlite', host: '/tmp/b.db', allowWrites: true } }
    response = await postJson(`${base}/action`, elevated)
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    assert.equal(connections.calls.create.length, 1, '被拦下时不应调用 create')
    const createTicket = await issueTicket(base, elevated, 'config')
    response = await postJson(`${base}/action`, { ...elevated, ticket: createTicket })
    assert.equal(response.status, 200)
    assert.equal(connections.calls.create.length, 2)

    // 关闭写开关同样要票据（票据绑定方向）。
    const disable = {
      action: 'update',
      id: 'c_write',
      patch: { allowWrites: false },
      confirmName: '可写库',
    }
    response = await postJson(`${base}/action`, disable)
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    const disableTicket = await issueTicket(base, disable, 'config')
    response = await postJson(`${base}/action`, { ...disable, ticket: disableTicket })
    assert.equal(response.status, 200)

    // 删除配置：confirmName + 票据。
    const removal = { action: 'delete', id: 'c_write', confirmName: '可写库' }
    response = await postJson(`${base}/action`, removal)
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    assert.equal(connections.calls.remove.length, 0)
    const removeTicket = await issueTicket(base, removal, 'config')
    response = await postJson(`${base}/action`, { ...removal, ticket: removeTicket })
    assert.equal(response.status, 200)
    assert.equal(connections.calls.remove.length, 1)
  })
})

test('HTTP：/history/clear 要票据', async () => {
  const { deps, history } = standardDeps()
  await withServer(deps, async ({ base }) => {
    let response = await postJson(`${base}/history/clear`, {})
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    assert.equal(history.calls.length, 0)

    const ticket = await issueTicket(base, {}, 'history-clear')
    response = await postJson(`${base}/history/clear`, { ticket })
    assert.equal(response.status, 200)
    assert.equal(history.calls.length, 1)

    // 一次性。
    response = await postJson(`${base}/history/clear`, { ticket })
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_INVALID')
    assert.equal(history.calls.length, 1)
  })
})

test('HTTP：/mongo/write 数据层要确认的 5 种写都要票据，insert 不要', async () => {
  const { deps, calls } = standardDeps()
  await withServer(deps, async ({ base }) => {
    const batch = { connectionId: 'c_write', operation: { op: 'deleteMany', collection: 'users' } }
    let response = await postJson(`${base}/mongo/write`, batch)
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    assertNoCall(calls, 'mongoWrite')

    const insert = { connectionId: 'c_write', operation: { op: 'insertOne', collection: 'users' } }
    response = await postJson(`${base}/mongo/write`, insert)
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).name, 'mongoWrite')

    // 单文档写与批量写同一名单：deleteOne / updateOne / replaceOne 也要票据。
    for (const op of ['deleteOne', 'updateOne', 'replaceOne']) {
      response = await postJson(`${base}/mongo/write`, {
        connectionId: 'c_write',
        operation: { op, collection: 'users', filter: { id: 1 } },
      })
      assert.equal(response.status, 403, `${op} 应该要求票据`)
      assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    }
    const single = { connectionId: 'c_write', operation: { op: 'deleteOne', collection: 'users', filter: { id: 1 } } }
    const singleTicket = await issueTicket(base, single, 'mongo-write')
    response = await postJson(`${base}/mongo/write`, { ...single, ticket: singleTicket })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).input.confirm, true)

    const ticket = await issueTicket(base, batch, 'mongo-write')
    response = await postJson(`${base}/mongo/write`, { ...batch, ticket })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).input.confirm, true)

    // 拿 insertOne 的票据去执行 deleteMany：摘要不同 → 拒绝。
    const insertTicket = await issueTicket(base, insert, 'mongo-write')
    response = await postJson(`${base}/mongo/write`, { ...batch, ticket: insertTicket })
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_INVALID')
  })
})

test('HTTP：/redis/command 高危命令要票据，普通写不要', async () => {
  const { deps, calls } = standardDeps()
  await withServer(deps, async ({ base }) => {
    const flush = { connectionId: 'c_write', command: 'FLUSHALL' }
    let response = await postJson(`${base}/redis/command`, flush)
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    assertNoCall(calls, 'redisCommand')

    // 自证 confirm 不再是授权。
    response = await postJson(`${base}/redis/command`, { ...flush, confirm: true })
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')

    // 普通写命令（SET）不需要票据。
    const set = { connectionId: 'c_write', command: 'SET k v' }
    response = await postJson(`${base}/redis/command`, set)
    assert.equal(response.status, 200)

    const ticket = await issueTicket(base, flush, 'redis-command')
    response = await postJson(`${base}/redis/command`, { ...flush, ticket })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).input.confirm, true)
  })
})

test('HTTP：SQLite ATTACH 默认拒绝，写开关 + 票据才放行', async () => {
  const connections = makeConnections([
    { id: 'c_ro', name: '只读 sqlite', type: 'sqlite', allowWrites: false },
    { id: 'c_rw', name: '可写 sqlite', type: 'sqlite', allowWrites: true },
  ])
  const { data, calls } = makeData()
  await withServer({ connections, data, history: makeHistory() }, async ({ base }) => {
    const attach = {
      connectionId: 'c_ro',
      sql: "ATTACH DATABASE '/private/tmp/fix-http/outside.db' AS side",
    }
    // 只读连接：即使带了有效票据也拒绝（策略拒绝，不是“缺票据”）。
    const roTicket = await issueTicket(base, attach, 'script')
    let response = await postJson(`${base}/script`, { ...attach, ticket: roTicket })
    assert.equal(response.status, 400)
    assert.equal(await errorCodeOf(response), 'INVALID_INPUT')
    assertNoCall(calls, 'script')

    // 可写连接：没票据 → CONFIRM_REQUIRED。
    const rw = { connectionId: 'c_rw', sql: attach.sql }
    response = await postJson(`${base}/script`, rw)
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_REQUIRED')
    assertNoCall(calls, 'script')

    // 可写连接 + 票据 → 放行。
    const rwTicket = await issueTicket(base, rw, 'script')
    response = await postJson(`${base}/script`, { ...rw, ticket: rwTicket })
    assert.equal(response.status, 200)
    assert.equal(calls.at(-1).input.confirm, true)

    // 字符串字面量里的 ATTACH 不是语句，不该被误杀。
    response = await postJson(`${base}/script`, { connectionId: 'c_ro', sql: "SELECT 'ATTACH DATABASE x' AS s" })
    assert.equal(response.status, 200)
  })
})

test('HTTP：过期票据返回 CONFIRM_EXPIRED', async () => {
  let now = 2_000_000
  const confirmations = createConfirmationStore({ ttlMs: 90_000, now: () => now })
  const { deps } = standardDeps({ confirmations })
  await withServer(deps, async ({ base }) => {
    const body = { connectionId: 'c_sqlite', sql: 'DROP TABLE t' }
    const ticket = await issueTicket(base, body, 'script')
    now += 90_000
    const response = await postJson(`${base}/script`, { ...body, ticket })
    assert.equal(response.status, 403)
    assert.equal(await errorCodeOf(response), 'CONFIRM_EXPIRED')
  })
})
