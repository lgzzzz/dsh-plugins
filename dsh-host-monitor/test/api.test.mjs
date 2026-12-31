import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { PassThrough } from 'node:stream'
import {
  API_PREFIX,
  MAX_POWER_BODY_BYTES,
  createHostMonitorApiHandler,
  isCrossSiteRequest,
  registerHostMonitorApi,
} from '../src/host/api.js'
import { PowerError } from '../src/host/power.js'

const OWNER = { principal: { kind: 'owner' } }

function createResponse() {
  const headers = new Map()
  return {
    statusCode: 0,
    headers,
    writableEnded: false,
    destroyed: false,
    headersSent: false,
    body: '',
    setHeader(name, value) {
      headers.set(String(name).toLowerCase(), value)
    },
    getHeader(name) {
      return headers.get(String(name).toLowerCase())
    },
    end(chunk) {
      if (chunk !== undefined) this.body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      this.writableEnded = true
      this.headersSent = true
    },
    json() {
      return JSON.parse(this.body)
    },
  }
}

function createRequest({ method = 'GET', url = '/host-monitor-api/state', headers = {}, socket = {} } = {}) {
  return {
    method,
    url,
    headers: { host: '127.0.0.1:3080', ...headers },
    socket,
  }
}

function createFakeMonitor() {
  const calls = { snapshot: 0, refresh: 0 }
  const state = {
    ok: true,
    generatedAt: 1000,
    refreshedAt: 900,
    intervalMs: 5000,
    hosts: [
      {
        id: 'node1',
        name: '乌班图一',
        host: 'ubuntu1',
        address: '192.168.2.101',
        online: true,
        checkedAt: 1000,
        sampledAt: 1000,
        latencyMs: 12,
        error: null,
        hostname: 'ubuntu1',
        os: 'Ubuntu 24.04.5 LTS',
        kernel: '6.8.0-139-generic',
        uptimeSec: 100,
        cpu: { usagePercent: 1.5, cores: 16, load1: 0.1, load5: 0.2, load15: 0.1, model: 'Test CPU' },
        memory: { totalBytes: 100, usedBytes: 50, availableBytes: 50, usagePercent: 50, swapTotalBytes: 0, swapUsedBytes: 0, swapUsagePercent: 0 },
        disks: [],
        temperatures: [],
      },
    ],
  }
  return {
    calls,
    state,
    snapshot() {
      calls.snapshot += 1
      return state
    },
    refresh() {
      calls.refresh += 1
      state.generatedAt = 2000
      state.refreshedAt = 2000
      return Promise.resolve(state)
    },
  }
}

async function invoke(handler, options = {}) {
  const { method, url, headers, socket } = options
  const peer = Object.hasOwn(options, 'peer') ? options.peer : OWNER
  const req = createRequest({ method, url, headers, ...(socket ? { socket } : {}) })
  const res = createResponse()
  await handler(req, res, peer)
  return res
}

test('路由注册：prefix /host-monitor-api、auth required，并返回 disposer', () => {
  let captured = null
  let disposed = 0
  const webServer = {
    register(route) {
      captured = route
      return () => {
        disposed += 1
      }
    },
  }
  const monitor = createFakeMonitor()
  const dispose = registerHostMonitorApi(webServer, monitor)
  assert.equal(typeof dispose, 'function')
  assert.equal(captured.kind, 'prefix')
  assert.equal(captured.path, '/host-monitor-api')
  assert.equal(captured.auth, 'required')
  assert.equal(typeof captured.handler, 'function')
  dispose()
  assert.equal(disposed, 1)
  assert.equal(API_PREFIX, '/host-monitor-api')
})

test('owner 校验：缺 peer、非 owner 一律 403 JSON，不调用 monitor', async () => {
  const monitor = createFakeMonitor()
  const handler = createHostMonitorApiHandler(monitor)
  const peers = [
    undefined,
    null,
    {},
    { principal: {} },
    { principal: { kind: 'viewer' } },
    { principal: { kind: 'guest' } },
    { principal: { kind: 'owner' }, extra: true },
  ]
  for (const peer of peers) {
    const isOwnerPeer = peer?.principal?.kind === 'owner'
    for (const [method, url] of [['GET', '/host-monitor-api/state'], ['POST', '/host-monitor-api/refresh'], ['GET', '/host-monitor-api/nope']]) {
      const res = await invoke(handler, { method, url, peer })
      if (isOwnerPeer) {
        assert.equal(res.statusCode, method === 'POST' ? 200 : (url.endsWith('/nope') ? 404 : 200))
        continue
      }
      assert.equal(res.statusCode, 403)
      assert.deepEqual(res.json(), { ok: false, error: { code: 'FORBIDDEN', message: '需要主机所有者权限' } })
      assert.equal(res.getHeader('cache-control'), 'no-store')
      assert.equal(res.getHeader('x-content-type-options'), 'nosniff')
      assert.match(res.getHeader('content-type'), /^application\/json; charset=utf-8$/)
    }
  }
  assert.equal(monitor.calls.snapshot, 1)
  assert.equal(monitor.calls.refresh, 1)
})

test('跨站保护：Sec-Fetch-Site / Origin / Referer 非 same-origin 拒绝，非浏览器客户端放行', async () => {
  const monitor = createFakeMonitor()
  const handler = createHostMonitorApiHandler(monitor)
  const cases = [
    [{ 'sec-fetch-site': 'cross-site' }, 403],
    [{ 'sec-fetch-site': 'same-site' }, 403],
    [{ 'sec-fetch-site': 'same-origin' }, 200],
    [{ 'sec-fetch-site': 'none' }, 200],
    [{ origin: 'http://evil.example' }, 403],
    [{ origin: 'http://127.0.0.1:3080' }, 200],
    [{ origin: 'https://127.0.0.1:3080' }, 403],
    [{ origin: 'null' }, 403],
    [{ origin: 'not a url' }, 403],
    [{ referer: 'http://127.0.0.1:3080/some/page' }, 200],
    [{ referer: 'http://evil.example/page' }, 403],
    [{ referer: 'http://127.0.0.1:3080/a', origin: 'http://evil.example' }, 403],
    [{ 'sec-fetch-site': ['same-origin', 'cross-site'] }, 403],
    [{}, 200],
  ]
  for (const [headers, expected] of cases) {
    const res = await invoke(handler, { headers })
    assert.equal(res.statusCode, expected, 'headers=' + JSON.stringify(headers))
    if (expected === 403) {
      const body = res.json()
      assert.equal(body.ok, false)
      assert.equal(body.error.code, 'FORBIDDEN')
    } else {
      assert.equal(res.json().ok, true)
    }
  }
  // 直接测试 isCrossSiteRequest 的边界
  assert.equal(isCrossSiteRequest({ headers: { host: '127.0.0.1:3080' } }), false)
  assert.equal(isCrossSiteRequest({ headers: { host: '127.0.0.1:3080', origin: 'null' } }), true)
  assert.equal(isCrossSiteRequest({ headers: { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' } }), false)
  assert.equal(isCrossSiteRequest({ headers: { host: '127.0.0.1:3080', referer: 'http://127.0.0.1:3080/x' } }), false)
  assert.equal(isCrossSiteRequest({ headers: { host: '127.0.0.1:3080', origin: 'ftp://127.0.0.1:3080' } }), true)
  assert.equal(isCrossSiteRequest({ headers: { host: 'bad host', origin: 'http://127.0.0.1:3080' } }), true)
})

test('GET /state：200 JSON、安全响应头与 content-length 正确', async () => {
  const monitor = createFakeMonitor()
  const handler = createHostMonitorApiHandler(monitor)
  for (const url of ['/host-monitor-api/state', '/host-monitor-api/state?ts=1']) {
    const res = await invoke(handler, { url })
    assert.equal(res.statusCode, 200)
    assert.equal(res.getHeader('content-type'), 'application/json; charset=utf-8')
    assert.equal(res.getHeader('cache-control'), 'no-store')
    assert.equal(res.getHeader('x-content-type-options'), 'nosniff')
    assert.equal(Number(res.getHeader('content-length')), Buffer.byteLength(res.body, 'utf8'))
    assert.deepEqual(res.json(), monitor.state)
  }
  assert.equal(monitor.calls.snapshot, 2)
  assert.equal(monitor.calls.refresh, 0)
})

test('POST /refresh：等待 monitor.refresh 完成并返回最新快照', async () => {
  const monitor = createFakeMonitor()
  const handler = createHostMonitorApiHandler(monitor)
  const res = await invoke(handler, { method: 'POST', url: '/host-monitor-api/refresh' })
  assert.equal(res.statusCode, 200)
  assert.equal(monitor.calls.refresh, 1)
  assert.equal(monitor.calls.snapshot, 0)
  assert.deepEqual(res.json(), monitor.state)
  assert.equal(res.json().refreshedAt, 2000)
  assert.equal(res.getHeader('cache-control'), 'no-store')
  assert.equal(res.getHeader('x-content-type-options'), 'nosniff')
})

test('方法不符：405 + Allow，方法/路由未知 404，全部为 JSON 错误信封', async () => {
  const monitor = createFakeMonitor()
  const handler = createHostMonitorApiHandler(monitor)
  const cases = [
    ['GET', '/host-monitor-api/refresh', 405, 'POST'],
    ['PUT', '/host-monitor-api/state', 405, 'GET'],
    ['POST', '/host-monitor-api/state', 405, 'GET'],
    ['DELETE', '/host-monitor-api/state', 405, 'GET'],
    ['HEAD', '/host-monitor-api/state', 405, 'GET'],
    ['DELETE', '/host-monitor-api/refresh', 405, 'POST'],
    ['GET', '/host-monitor-api/power', 405, 'POST'],
    ['PUT', '/host-monitor-api/power', 405, 'POST'],
    ['GET', '/host-monitor-api/unknown', 404, null],
    ['POST', '/host-monitor-api/unknown', 404, null],
    ['GET', '/host-monitor-api', 404, null],
    ['GET', '/host-monitor-api/', 404, null],
    ['GET', '/host-monitor-api/state/extra', 404, null],
    ['GET', '/host-monitor-api//state', 404, null],
    ['GET', '/other-path', 404, null],
  ]
  for (const [method, url, status, allow] of cases) {
    const res = await invoke(handler, { method, url })
    assert.equal(res.statusCode, status, method + ' ' + url)
    const body = res.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, status === 405 ? 'METHOD_NOT_ALLOWED' : 'NOT_FOUND')
    assert.equal(typeof body.error.message, 'string')
    if (allow !== null) assert.equal(res.getHeader('allow'), allow)
    else assert.equal(res.getHeader('allow'), undefined)
    assert.equal(res.getHeader('cache-control'), 'no-store')
    assert.equal(res.getHeader('x-content-type-options'), 'nosniff')
  }
  assert.equal(monitor.calls.snapshot, 0)
  assert.equal(monitor.calls.refresh, 0)
})

test('内部异常：500 通用错误、不泄露细节，并上报 onError', async () => {
  const errors = []
  const handler = createHostMonitorApiHandler({
    snapshot() {
      throw new Error('secret internal path /etc/shadow')
    },
    refresh() {
      return Promise.reject(new Error('secret refresh failure'))
    },
  }, {
    onError: (message, error) => errors.push({ message, error }),
  })

  const res1 = await invoke(handler, { method: 'GET', url: '/host-monitor-api/state' })
  assert.equal(res1.statusCode, 500)
  assert.deepEqual(res1.json(), { ok: false, error: { code: 'INTERNAL', message: '主机监控内部错误' } })
  assert.ok(!res1.body.includes('secret'))
  assert.equal(res1.getHeader('content-type'), 'application/json; charset=utf-8')
  assert.equal(res1.getHeader('cache-control'), 'no-store')
  assert.equal(res1.getHeader('x-content-type-options'), 'nosniff')

  const res2 = await invoke(handler, { method: 'POST', url: '/host-monitor-api/refresh' })
  assert.equal(res2.statusCode, 500)
  assert.deepEqual(res2.json(), { ok: false, error: { code: 'INTERNAL', message: '主机监控内部错误' } })
  assert.ok(!res2.body.includes('secret'))
  assert.equal(errors.length, 2)
  assert.match(errors[0].message, /GET \/state/)
  assert.match(errors[1].message, /POST \/refresh/)
  assert.ok(errors[0].error instanceof Error)
})

test('真实 HTTP 服务器集成：同源 GET /state 与 POST /refresh', async (t) => {
  const monitor = createFakeMonitor()
  const handler = createHostMonitorApiHandler(monitor)
  const server = createServer((req, res) => {
    void handler(req, res, OWNER)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  t.after(async () => {
    await new Promise(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  })
  const port = server.address().port
  const base = 'http://127.0.0.1:' + port

  const stateRes = await fetch(base + '/host-monitor-api/state', { headers: { origin: base } })
  assert.equal(stateRes.status, 200)
  assert.equal(stateRes.headers.get('cache-control'), 'no-store')
  assert.equal(stateRes.headers.get('x-content-type-options'), 'nosniff')
  assert.equal((await stateRes.json()).ok, true)

  const refreshRes = await fetch(base + '/host-monitor-api/refresh', {
    method: 'POST',
    headers: { origin: base },
  })
  assert.equal(refreshRes.status, 200)
  assert.equal((await refreshRes.json()).refreshedAt, 2000)
  assert.equal(monitor.calls.refresh, 1)

  const notFound = await fetch(base + '/host-monitor-api/missing', { headers: { origin: base } })
  assert.equal(notFound.status, 404)
  assert.equal((await notFound.json()).error.code, 'NOT_FOUND')
})

function createFakePower(behavior) {
  const calls = []
  return {
    calls,
    async power(hostId, action) {
      calls.push([hostId, action])
      if (typeof behavior === 'function') return await behavior(hostId, action)
      return {
        ok: true,
        hostId,
        action,
        message: action === 'wake' ? '已向 乌班图一 发送网络唤醒包' : '已向 乌班图一 发送关机指令',
        requestedAt: 999,
      }
    },
  }
}

/** 用 PassThrough 模拟带请求体的 IncomingMessage。 */
async function invokePower(handler, options = {}) {
  const {
    method = 'POST',
    url = '/host-monitor-api/power',
    headers = {},
    body,
    rawBody,
    end = true,
  } = options
  const peer = Object.hasOwn(options, 'peer') ? options.peer : OWNER
  const req = new PassThrough()
  req.method = method
  req.url = url
  req.headers = { host: '127.0.0.1:3080', ...headers }
  req.socket = {}
  const res = createResponse()
  const pending = handler(req, res, peer)
  if (end) {
    queueMicrotask(() => {
      if (rawBody !== undefined) req.end(rawBody)
      else if (body !== undefined) req.end(typeof body === 'string' ? body : JSON.stringify(body))
      else req.end()
    })
  }
  await pending
  if (!end) req.destroy()
  return res
}

test('/power 鉴权与跨站：非 owner / 跨站一律 403，合法 owner 才执行', async () => {
  const monitor = createFakeMonitor()
  const power = createFakePower()
  const handler = createHostMonitorApiHandler(monitor, { power })
  for (const peer of [undefined, {}, { principal: { kind: 'viewer' } }]) {
    const res = await invokePower(handler, { body: { hostId: 'node1', action: 'wake' }, peer })
    assert.equal(res.statusCode, 403)
    assert.equal(res.json().error.code, 'FORBIDDEN')
  }
  const crossSite = await invokePower(handler, {
    body: { hostId: 'node1', action: 'wake' },
    headers: { referer: 'http://evil.example/page' },
  })
  assert.equal(crossSite.statusCode, 403)
  assert.equal(crossSite.json().error.code, 'FORBIDDEN')
  assert.equal(power.calls.length, 0)

  const ok = await invokePower(handler, {
    body: { hostId: 'node1', action: 'wake' },
    headers: { origin: 'http://127.0.0.1:3080', 'sec-fetch-site': 'same-origin' },
  })
  assert.equal(ok.statusCode, 200)
  assert.equal(power.calls.length, 1)
})

test('/power 成功：wake / shutdown 返回 200 { ok, hostId, action, message, requestedAt }', async () => {
  const monitor = createFakeMonitor()
  const power = createFakePower()
  const handler = createHostMonitorApiHandler(monitor, { power })
  const wake = await invokePower(handler, { body: { hostId: 'node1', action: 'wake' } })
  assert.equal(wake.statusCode, 200)
  assert.deepEqual(wake.json(), {
    ok: true,
    hostId: 'node1',
    action: 'wake',
    message: '已向 乌班图一 发送网络唤醒包',
    requestedAt: 999,
  })
  assert.equal(wake.getHeader('content-type'), 'application/json; charset=utf-8')
  assert.equal(wake.getHeader('cache-control'), 'no-store')
  assert.equal(wake.getHeader('x-content-type-options'), 'nosniff')
  assert.equal(Number(wake.getHeader('content-length')), Buffer.byteLength(wake.body, 'utf8'))

  const shutdown = await invokePower(handler, { body: { hostId: ' node1 ', action: 'shutdown' } })
  assert.equal(shutdown.statusCode, 200)
  assert.deepEqual(shutdown.json(), {
    ok: true,
    hostId: 'node1',
    action: 'shutdown',
    message: '已向 乌班图一 发送关机指令',
    requestedAt: 999,
  })
  assert.deepEqual(power.calls, [['node1', 'wake'], ['node1', 'shutdown']])
})

test('/power 请求体校验：坏 JSON、空体、非对象、缺字段、未知 action 都返回 400 INVALID_REQUEST', async () => {
  const monitor = createFakeMonitor()
  const power = createFakePower()
  const handler = createHostMonitorApiHandler(monitor, { power })
  const cases = [
    ['raw', '{bad json'],
    ['raw', ''],
    ['raw', '   '],
    ['raw', '[]'],
    ['raw', 'null'],
    ['raw', '"str"'],
    ['raw', '123'],
    ['body', {}],
    ['body', { action: 'wake' }],
    ['body', { hostId: '', action: 'wake' }],
    ['body', { hostId: '   ', action: 'wake' }],
    ['body', { hostId: 123, action: 'wake' }],
    ['body', { hostId: 'node1' }],
    ['body', { hostId: 'node1', action: 'reboot' }],
    ['body', { hostId: 'node1', action: 'WAKE' }],
    ['body', { hostId: 'node1', action: 1 }],
  ]
  for (const [kind, payload] of cases) {
    const options = kind === 'raw' ? { rawBody: payload } : { body: payload }
    const res = await invokePower(handler, options)
    assert.equal(res.statusCode, 400, JSON.stringify(payload))
    const body = res.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'INVALID_REQUEST')
    assert.equal(typeof body.error.message, 'string')
    assert.equal(res.getHeader('cache-control'), 'no-store')
    assert.equal(res.getHeader('x-content-type-options'), 'nosniff')
  }
  assert.equal(power.calls.length, 0)
})

test('/power 请求体上限 16 KiB：Content-Length 预检与流式超限都返回 413 PAYLOAD_TOO_LARGE', async () => {
  assert.equal(MAX_POWER_BODY_BYTES, 16 * 1024)
  const monitor = createFakeMonitor()
  const power = createFakePower()
  const handler = createHostMonitorApiHandler(monitor, { power })

  // Content-Length 声明超限：不读取正文，直接 413。
  const declared = await invokePower(handler, {
    headers: { 'content-length': String(MAX_POWER_BODY_BYTES + 1) },
    body: '{}',
  })
  assert.equal(declared.statusCode, 413)
  assert.equal(declared.json().error.code, 'PAYLOAD_TOO_LARGE')

  // 实际流式正文超限（用较小的上限便于测试）。
  const smallHandler = createHostMonitorApiHandler(monitor, { power, maxPowerBodyBytes: 32 })
  const streamed = await invokePower(smallHandler, {
    body: { hostId: 'node1', action: 'wake', padding: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' },
  })
  assert.equal(streamed.statusCode, 413)
  assert.equal(streamed.json().error.code, 'PAYLOAD_TOO_LARGE')
  assert.equal(power.calls.length, 0)
})

test('/power 读取请求体超时：408 REQUEST_TIMEOUT', async () => {
  const monitor = createFakeMonitor()
  const power = createFakePower()
  const handler = createHostMonitorApiHandler(monitor, { power, bodyReadTimeoutMs: 25 })
  const started = Date.now()
  const res = await invokePower(handler, {
    headers: { 'content-length': '50' },
    end: false,
  })
  assert.ok(Date.now() - started >= 20)
  assert.equal(res.statusCode, 408)
  assert.equal(res.json().error.code, 'REQUEST_TIMEOUT')
  assert.equal(power.calls.length, 0)
})

test('/power 业务错误映射：404 HOST_NOT_FOUND、400 WAKE_UNAVAILABLE、502 WAKE_FAILED / SHUTDOWN_FAILED', async () => {
  const monitor = createFakeMonitor()
  const cases = [
    [new PowerError(404, 'HOST_NOT_FOUND', '未知主机'), 404, 'HOST_NOT_FOUND', '未知主机'],
    [new PowerError(400, 'WAKE_UNAVAILABLE', '该主机未配置 MAC 地址，无法网络唤醒'), 400, 'WAKE_UNAVAILABLE', '该主机未配置 MAC 地址，无法网络唤醒'],
    [new PowerError(502, 'WAKE_FAILED', '发送网络唤醒包失败'), 502, 'WAKE_FAILED', '发送网络唤醒包失败'],
    [new PowerError(502, 'SHUTDOWN_FAILED', '免密 sudo 不可用'), 502, 'SHUTDOWN_FAILED', '免密 sudo 不可用'],
  ]
  for (const [error, status, code, message] of cases) {
    const power = createFakePower(() => {
      throw error
    })
    const handler = createHostMonitorApiHandler(monitor, { power })
    const res = await invokePower(handler, { body: { hostId: 'node1', action: 'shutdown' } })
    assert.equal(res.statusCode, status)
    assert.deepEqual(res.json(), { ok: false, error: { code, message } })
    assert.equal(res.getHeader('cache-control'), 'no-store')
    assert.equal(res.getHeader('x-content-type-options'), 'nosniff')
  }
})

test('/power 未知内部错误：500 INTERNAL 通用消息，不泄露细节并上报 onError', async () => {
  const errors = []
  const monitor = createFakeMonitor()
  const power = createFakePower(() => {
    throw new Error('secret socket detail')
  })
  const handler = createHostMonitorApiHandler(monitor, { power, onError: (message, error) => errors.push({ message, error }) })
  const res = await invokePower(handler, { body: { hostId: 'node1', action: 'wake' } })
  assert.equal(res.statusCode, 500)
  assert.deepEqual(res.json(), { ok: false, error: { code: 'INTERNAL', message: '主机监控内部错误' } })
  assert.ok(!res.body.includes('secret'))
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /POST \/power/)
})

test('真实 HTTP 服务器集成：POST /power 成功、坏 JSON 400 与超限 413', async (t) => {
  const monitor = createFakeMonitor()
  const power = createFakePower()
  const handler = createHostMonitorApiHandler(monitor, { power })
  const server = createServer((req, res) => {
    void handler(req, res, OWNER)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  t.after(async () => {
    await new Promise(resolve => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  })
  const base = 'http://127.0.0.1:' + server.address().port

  const ok = await fetch(base + '/host-monitor-api/power', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ hostId: 'node1', action: 'wake' }),
  })
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), {
    ok: true,
    hostId: 'node1',
    action: 'wake',
    message: '已向 乌班图一 发送网络唤醒包',
    requestedAt: 999,
  })

  const bad = await fetch(base + '/host-monitor-api/power', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: '{bad',
  })
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).error.code, 'INVALID_REQUEST')

  const big = await fetch(base + '/host-monitor-api/power', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ hostId: 'node1', action: 'wake', pad: 'x'.repeat(MAX_POWER_BODY_BYTES) }),
  })
  assert.equal(big.status, 413)
  assert.equal((await big.json()).error.code, 'PAYLOAD_TOO_LARGE')
  assert.equal(power.calls.length, 1)
})

