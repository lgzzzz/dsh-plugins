/**
 * `GET /email-api/events`：真实本地 HTTP 验证 SSE 端点。
 *   - owner-only / 跨站拒绝 / 只允许 GET → 复用 registerApi 的安全边界；
 *   - SSE 响应头、`data: {json}\n\n` 事件帧、可调短的 keep-alive；
 *   - 客户端断开清理订阅；多路订阅互不影响；路由 disposer 关闭在途连接并退订；
 *   - 未知路径 / 405 / 既有路由不回归；
 *   - 插件 `Config`（pollIntervalMs 默认/范围/步进）与无配置 apply 兼容。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { registerApi, SSE_KEEP_ALIVE_INTERVAL_MS } from '../src/host/http.ts'
import { API_PREFIX, API_ROUTES } from '../src/protocol.ts'
import { Config, apply } from '../index.ts'
import { createFakeHost } from './qa-fake-host.mjs'
import { defaultHandlers } from './qa/fake-mail.mjs'

async function waitFor(predicate, label, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
  throw new Error(`等待超时：${label}`)
}

/** 假 `MailOperations`：所有 JSON 端点走默认实现；`watchInbox` 同步记录订阅者。 */
function createService(overrides = {}) {
  const calls = []
  const listeners = new Set()
  const unsubscribed = []
  const handlers = { ...defaultHandlers(), ...overrides }
  const service = {}
  for (const [name, fn] of Object.entries(handlers)) {
    if (name === 'watchInbox') continue
    service[name] = async (...args) => {
      calls.push({ method: name, args })
      return await fn(...args)
    }
  }
  if (Object.hasOwn(overrides, 'watchInbox')) {
    service.watchInbox = (...args) => {
      calls.push({ method: 'watchInbox', args })
      return overrides.watchInbox(...args)
    }
  } else {
    service.watchInbox = (listener) => {
      calls.push({ method: 'watchInbox', args: [] })
      listeners.add(listener)
      let active = true
      return () => {
        if (!active) return
        active = false
        if (listeners.delete(listener)) unsubscribed.push(listener)
      }
    }
  }
  return {
    service,
    calls,
    listeners,
    unsubscribed,
    emit(event) {
      for (const listener of [...listeners]) listener(event)
    },
  }
}

/** 起一个真实 HTTP 服务，按 `prefix` 路由派发并通过 `x-qa-peer` 控制 peer。 */
async function startApi(service, options = {}) {
  const routes = []
  const webServer = {
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }
  const errors = []
  const dispose = registerApi(webServer, service, {
    onError: (message, error) => errors.push([message, error]),
    ...options,
  })
  const server = createServer((req, res) => {
    let pathname
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname
    } catch {
      res.statusCode = 400
      res.end()
      return
    }
    const route = routes.find((entry) => (entry.kind === 'prefix'
      ? pathname === entry.path || pathname.startsWith(`${entry.path}/`)
      : pathname === entry.path))
    if (route === undefined) {
      res.statusCode = 404
      res.end('no route')
      return
    }
    const peerHeader = req.headers['x-qa-peer']
    let peer
    if (peerHeader === 'none') peer = undefined
    else if (peerHeader === 'viewer') peer = { principal: { kind: 'viewer' } }
    else peer = { principal: { kind: 'owner' } }
    Promise.resolve(route.handler(req, res, peer)).catch(() => {
      if (!res.headersSent) res.statusCode = 500
      if (!res.writableEnded) res.end()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    base: `http://127.0.0.1:${address.port}`,
    routes,
    errors,
    dispose,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(resolve)
    }),
  }
}

const routePath = (route) => `${API_PREFIX}${route}`

function callApi(api, path, options = {}) {
  const headers = { ...(options.headers ?? {}) }
  const init = { method: options.method ?? 'GET', headers }
  if (options.body !== undefined) {
    headers['content-type'] ??= 'application/json'
    init.body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body)
  }
  return fetch(`${api.base}${path}`, init)
}

/** 打开 SSE 连接并在后台累积响应文本；支持轮询等待与中断。 */
async function openSse(api, options = {}) {
  const controller = new AbortController()
  const response = await fetch(`${api.base}${routePath(API_ROUTES.events)}`, {
    method: 'GET',
    headers: { ...(options.headers ?? {}) },
    signal: controller.signal,
  })
  const decoder = new TextDecoder()
  let text = ''
  let ended = false
  let failure = null
  const reader = response.body.getReader()
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        text += decoder.decode(value, { stream: true })
      }
    } catch (error) {
      if (error?.name !== 'AbortError') failure = error
    } finally {
      ended = true
    }
  })()
  return {
    response,
    get text() {
      return text
    },
    get ended() {
      return ended
    },
    get failure() {
      return failure
    },
    async waitFor(predicate, label, timeoutMs = 2500) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (predicate(text)) return
        if (failure !== null) throw failure
        await delay(5)
      }
      throw new Error(`等待超时：${label}；已收到 ${JSON.stringify(text)}`)
    },
    async waitEnded(timeoutMs = 2500) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        if (ended) return
        await delay(5)
      }
      throw new Error('等待 SSE 流结束超时')
    },
    abort() {
      controller.abort()
    },
  }
}

/* ------------------------------------------------------------------ SSE 行为 */

test('GET /events：SSE 响应头、事件帧、可调短 keep-alive 与客户端断开清理', async () => {
  assert.equal(SSE_KEEP_ALIVE_INTERVAL_MS, 15_000, '默认 keep-alive 间隔应为 15 秒')
  const fake = createService()
  const api = await startApi(fake.service, { keepAliveIntervalMs: 30 })
  let sse
  try {
    sse = await openSse(api)
    assert.equal(sse.response.status, 200)
    assert.equal(sse.response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
    assert.equal(sse.response.headers.get('cache-control'), 'no-store')
    assert.equal(sse.response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(sse.response.headers.get('connection'), 'keep-alive')
    assert.equal(sse.response.headers.get('x-accel-buffering'), 'no')
    assert.equal(fake.calls.filter((call) => call.method === 'watchInbox').length, 1)
    assert.equal(fake.listeners.size, 1)

    // 事件帧固定为 `data: {json}\n\n`。
    const event = { type: 'inbox', folder: 'INBOX', count: 5, at: '2026-12-15T08:00:00.000Z', reason: 'snapshot' }
    const frame = `data: ${JSON.stringify(event)}\n\n`
    fake.emit(event)
    await sse.waitFor((text) => text.includes(frame), '事件帧')
    assert.ok(sse.text.includes(frame))
    const dataLines = sse.text.split('\n').filter((line) => line.startsWith('data: '))
    assert.equal(dataLines.length, 1)
    assert.deepEqual(JSON.parse(dataLines[0].slice('data: '.length)), event)

    // keep-alive 注释帧。
    await sse.waitFor((text) => text.includes(': keep-alive\n\n'), 'keep-alive 帧')

    // 客户端断开：退订并清理定时器；之后事件不再写入。
    sse.abort()
    await waitFor(() => fake.listeners.size === 0, '断开后清理订阅')
    assert.equal(fake.unsubscribed.length, 1)
    const textAtClose = sse.text
    fake.emit({ ...event, count: 6 })
    await delay(50)
    assert.equal(sse.text, textAtClose, '断开后不应再写事件或 keep-alive')
  } finally {
    sse?.abort()
    api.dispose()
    await api.close()
  }
})

test('GET /events：owner-only、跨站拒绝、只允许 GET；未知路径与既有路由不回归', async () => {
  const fake = createService()
  const api = await startApi(fake.service)
  try {
    // 非 owner / 无 peer：403，且不订阅 watcher。
    for (const peer of ['viewer', 'none']) {
      const response = await callApi(api, routePath(API_ROUTES.events), { headers: { 'x-qa-peer': peer } })
      assert.equal(response.status, 403, peer)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      assert.match(response.headers.get('content-type') ?? '', /application\/json/)
      const body = await response.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'FORBIDDEN')
    }

    // 跨站请求：403。
    for (const site of ['cross-site', 'same-site']) {
      const response = await callApi(api, routePath(API_ROUTES.events), {
        headers: { 'sec-fetch-site': site },
      })
      assert.equal(response.status, 403, site)
      const body = await response.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'FORBIDDEN')
    }
    assert.equal(fake.calls.filter((call) => call.method === 'watchInbox').length, 0, '被拒请求不应订阅 watcher')

    // 只允许 GET：POST / PUT / DELETE / PATCH 均 405 + Allow: GET。
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const response = await callApi(api, routePath(API_ROUTES.events), {
        method,
        ...(method === 'PUT' || method === 'PATCH' ? { body: {} } : {}),
      })
      assert.equal(response.status, 405, method)
      assert.equal(response.headers.get('allow'), 'GET', method)
      const body = await response.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'METHOD_NOT_ALLOWED')
    }

    // 未知路径 / 尾斜杠 / 前缀根 404；旧端点不回归。
    for (const path of [`${API_ROUTES.events}/extra`, '/unknown', '', '/']) {
      const response = await callApi(api, routePath(path))
      assert.equal(response.status, 404, path)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
      const body = await response.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'NOT_FOUND')
    }
    assert.equal(fake.calls.filter((call) => call.method === 'watchInbox').length, 0)

    const account = await callApi(api, routePath(API_ROUTES.account))
    assert.equal(account.status, 200)
    const accountBody = await account.json()
    assert.equal(accountBody.ok, true)
    assert.equal(accountBody.account.configured, true)

    const getSend = await callApi(api, routePath(API_ROUTES.send))
    assert.equal(getSend.status, 405)
    assert.equal(getSend.headers.get('allow'), 'POST')

    // 同源 GET /events 放行；GET 方法仍带完整安全边界。
    const sse = await openSse(api, { headers: { 'sec-fetch-site': 'same-origin' } })
    assert.equal(sse.response.status, 200)
    assert.equal(fake.listeners.size, 1)
    sse.abort()
    await waitFor(() => fake.listeners.size === 0, '同源 SSE 断开清理')
  } finally {
    api.dispose()
    await api.close()
  }
})

test('GET /events：缺 Sec-Fetch-Site 时 Origin/Referer 回退拒绝跨源，同源 Origin 放行', async () => {
  const fake = createService()
  const api = await startApi(fake.service)
  let sse
  try {
    for (const headers of [
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { origin: `${api.base}.evil.example` },
      { referer: 'https://evil.example/page' },
      { referer: 'null' },
      { origin: api.base.replace(/^http:/, 'https:') },
    ]) {
      const response = await callApi(api, routePath(API_ROUTES.events), { headers })
      assert.equal(response.status, 403, JSON.stringify(headers))
      assert.match(response.headers.get('content-type') ?? '', /application\/json/)
      const body = await response.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'FORBIDDEN')
    }
    assert.equal(fake.calls.filter((call) => call.method === 'watchInbox').length, 0, '被拒 SSE 不应订阅 watcher')

    sse = await openSse(api, { headers: { origin: api.base } })
    assert.equal(sse.response.status, 200)
    assert.equal(fake.listeners.size, 1)
    sse.abort()
    await waitFor(() => fake.listeners.size === 0, '同源 Origin SSE 断开清理')
    sse = undefined
  } finally {
    sse?.abort()
    api.dispose()
    await api.close()
  }
})

test('多路 SSE：单路断开不影响其它订阅；路由 disposer 关闭在途连接并退订', async () => {
  const fake = createService()
  const api = await startApi(fake.service, { keepAliveIntervalMs: 20 })
  let sse1
  let sse2
  try {
    sse1 = await openSse(api)
    await waitFor(() => fake.listeners.size === 1, '第一条 SSE 订阅')
    sse2 = await openSse(api)
    await waitFor(() => fake.listeners.size === 2, '第二条 SSE 订阅')
    assert.equal(fake.calls.filter((call) => call.method === 'watchInbox').length, 2)
    assert.equal(api.routes.length, 1)

    const event = { type: 'inbox', folder: 'INBOX', count: 7, at: '2026-12-15T09:00:00.000Z', reason: 'snapshot' }
    const frame = `data: ${JSON.stringify(event)}\n\n`
    fake.emit(event)
    await sse1.waitFor((text) => text.includes(frame), '第一条连接收事件')
    await sse2.waitFor((text) => text.includes(frame), '第二条连接收事件')

    // 断开第一条：第二条继续订阅并收到后续事件。
    sse1.abort()
    await waitFor(() => fake.listeners.size === 1, '第一条断开清理')
    const event2 = { ...event, count: 8 }
    const frame2 = `data: ${JSON.stringify(event2)}\n\n`
    fake.emit(event2)
    await sse2.waitFor((text) => text.includes(frame2), '第二条连接继续收事件')

    // 路由 disposer：关闭所有在途 SSE 连接并退订（监听者清空 → watcher 停止）。
    api.dispose()
    assert.equal(api.routes.length, 0)
    await waitFor(() => fake.listeners.size === 0, 'disposer 退订所有在途 SSE 连接')
    assert.equal(fake.unsubscribed.length, 2)
    await sse2.waitEnded()
    const textAfterDispose = sse2.text
    await delay(80)
    assert.equal(sse2.text, textAfterDispose, 'disposer 后不应继续写 keep-alive')
  } finally {
    sse1?.abort()
    sse2?.abort()
    api.dispose()
    await api.close()
  }
})

/* ------------------------------------------------------------------ Config / apply */

test('Config：pollIntervalMs 默认 60000、范围 30000–600000、步进 1000；无配置 apply 仍只注册一个 /email-api', () => {
  assert.deepEqual(Config({}), { pollIntervalMs: 60_000 })
  assert.deepEqual(Config({ pollIntervalMs: 45_000 }), { pollIntervalMs: 45_000 })
  assert.equal(Config({ pollIntervalMs: 30_000 }).pollIntervalMs, 30_000)
  assert.equal(Config({ pollIntervalMs: 600_000 }).pollIntervalMs, 600_000)
  assert.throws(() => Config({ pollIntervalMs: 29_999 }), />= 30000/)
  assert.throws(() => Config({ pollIntervalMs: 600_001 }), /<= 600000/)
  assert.throws(() => Config({ pollIntervalMs: 30_500 }), /multiple of 1000/)
  assert.throws(() => Config({ pollIntervalMs: '45000' }), /expected number/)

  const credentials = {
    async readRecord() { return undefined },
    async modifyRecord() { return undefined },
    async deleteRecord() {},
  }
  const boot = (config) => {
    const host = createFakeHost({ ctx: { credentials } })
    try {
      if (config === undefined) apply(host.ctx)
      else apply(host.ctx, config)
      assert.equal(host.routes.length, 1, 'SSE 与其它端点共用同一个 prefix 路由')
      assert.equal(host.routes[0].kind, 'prefix')
      assert.equal(host.routes[0].path, API_PREFIX)
      assert.equal(host.routes[0].auth, 'required')
      assert.equal(host.skills.length, 1)
    } finally {
      host.dispose()
    }
  }
  boot(undefined)
  boot({})
  boot({ pollIntervalMs: 45_000 })
  assert.throws(() => boot({ pollIntervalMs: 10_000 }), />= 30000/)
})
