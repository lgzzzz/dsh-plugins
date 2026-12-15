/**
 * 同源 HTTP 路由：owner 校验、跨站拒绝、方法 / 请求体限制、不回显密码、一次性回答。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createPromptStore } from '../src/host/prompts.ts'
import { registerApi } from '../src/host/http.ts'
import { ANSWER_PATH, PENDING_PATH } from '../src/protocol.ts'

async function startServer(store, options = {}) {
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
  const peer = 'peer' in options ? options.peer : { principal: { kind: 'owner' } }
  const dispose = registerApi(webServer, store, options.registerOptions ?? {})
  const server = createServer((req, res) => {
    let pathname
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname
    } catch {
      res.statusCode = 400
      res.end()
      return
    }
    const route = routes.find(item => item.path === pathname)
    if (route === undefined) {
      res.statusCode = 404
      res.end('no route')
      return
    }
    Promise.resolve(route.handler(req, res, peer)).catch(() => {
      if (!res.headersSent) res.statusCode = 500
      res.end()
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
    dispose,
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

function prompt(overrides = {}) {
  return {
    kind: 'password',
    description: 'Show the user id',
    command: 'id',
    cwd: '/tmp',
    hostLabel: null,
    user: 'lz',
    attempt: 1,
    maxAttempts: 3,
    reason: null,
    ...overrides,
  }
}

function request(base, path, { method = 'GET', body, headers = {} } = {}) {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  })
}

test('注册两个精确路由，均要求认证', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const api = await startServer(store)
  try {
    assert.deepEqual(api.routes.map(route => [route.kind, route.path, route.auth]), [
      ['exact', PENDING_PATH, 'required'],
      ['exact', ANSWER_PATH, 'required'],
    ])
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('GET pending 返回等待提示，响应不含密码字段与请求体', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const api = await startServer(store)
  try {
    const empty = await request(api.base, PENDING_PATH)
    assert.equal(empty.status, 200)
    assert.equal(empty.headers.get('cache-control'), 'no-store')
    assert.equal(empty.headers.get('x-content-type-options'), 'nosniff')
    assert.match(empty.headers.get('content-type'), /application\/json/)
    assert.deepEqual(await empty.json(), { prompts: [] })

    const waiting = store.ask(prompt({ lastError: 'Sorry, try again.' }), new AbortController().signal)
    waiting.catch(() => {})
    const response = await request(api.base, PENDING_PATH)
    assert.equal(response.status, 200)
    const data = await response.json()
    assert.equal(data.prompts.length, 1)
    const view = data.prompts[0]
    assert.equal(view.command, 'id')
    assert.equal(view.cwd, '/tmp')
    assert.equal(view.lastError, 'Sorry, try again.')
    assert.equal(view.reason, null)
    assert.equal(view.hostLabel, null)
    assert.ok(!('password' in view))
    assert.ok(!JSON.stringify(data).includes('secret-password'))
    store.answer(view.id, 'cancel')
    await waiting
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('POST answer 提交密码后完成等待，重复回答 404', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const api = await startServer(store)
  try {
    const waiting = store.ask(prompt(), new AbortController().signal)
    const id = store.pending()[0].id
    const response = await request(api.base, ANSWER_PATH, {
      method: 'POST',
      body: { id, action: 'submit', password: 'secret-password' },
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const text = await response.text()
    assert.equal(text, '{"ok":true}')
    assert.ok(!text.includes('secret-password'))
    assert.deepEqual(await waiting, { action: 'submit', password: 'secret-password' })
    const again = await request(api.base, ANSWER_PATH, {
      method: 'POST',
      body: { id, action: 'cancel' },
    })
    assert.equal(again.status, 404)
    const failure = await again.json()
    assert.equal(failure.ok, false)
    assert.equal(failure.error.code, 'NOT_FOUND')
    const after = await request(api.base, PENDING_PATH)
    assert.deepEqual(await after.json(), { prompts: [] })
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('确认提示只接受 confirm / cancel', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const api = await startServer(store)
  try {
    const waiting = store.ask(prompt({ kind: 'confirm', reason: 'root', attempt: 1, maxAttempts: 1 }), new AbortController().signal)
    const id = store.pending()[0].id
    const wrong = await request(api.base, ANSWER_PATH, {
      method: 'POST',
      body: { id, action: 'submit', password: 'pw' },
    })
    assert.equal(wrong.status, 400)
    assert.equal((await wrong.json()).error.code, 'INVALID_ANSWER')
    const good = await request(api.base, ANSWER_PATH, {
      method: 'POST',
      body: { id, action: 'confirm' },
    })
    assert.equal(good.status, 200)
    assert.deepEqual(await waiting, { action: 'confirm' })
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('取消回答：取消卡片后等待结束', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const api = await startServer(store)
  try {
    const waiting = store.ask(prompt(), new AbortController().signal)
    const id = store.pending()[0].id
    const response = await request(api.base, ANSWER_PATH, {
      method: 'POST',
      body: { id, action: 'cancel' },
    })
    assert.equal(response.status, 200)
    assert.deepEqual(await waiting, { action: 'cancel' })
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('非 owner 一律 403，且不消耗提示', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const api = await startServer(store, { peer: { principal: { kind: 'viewer' } } })
  try {
    const waiting = store.ask(prompt(), new AbortController().signal)
    const id = store.pending()[0].id
    const pending = await request(api.base, PENDING_PATH)
    assert.equal(pending.status, 403)
    assert.equal((await pending.json()).error.code, 'FORBIDDEN')
    const answer = await request(api.base, ANSWER_PATH, {
      method: 'POST',
      body: { id, action: 'submit', password: 'secret-password' },
    })
    assert.equal(answer.status, 403)
    assert.equal(store.pending().length, 1)
    store.answer(id, 'cancel')
    await waiting
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('缺少 peer 时拒绝访问', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const api = await startServer(store, { peer: null })
  try {
    const response = await request(api.base, PENDING_PATH)
    assert.equal(response.status, 403)
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('跨站 Sec-Fetch-Site 拒绝；same-origin / none 放行', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const api = await startServer(store)
  try {
    for (const value of ['cross-site', 'same-site']) {
      const response = await request(api.base, PENDING_PATH, { headers: { 'sec-fetch-site': value } })
      assert.equal(response.status, 403, value)
    }
    for (const value of ['same-origin', 'none']) {
      const response = await request(api.base, PENDING_PATH, { headers: { 'sec-fetch-site': value } })
      assert.equal(response.status, 200, value)
    }
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('方法不匹配返回 405 与 Allow 头', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const api = await startServer(store)
  try {
    const postPending = await request(api.base, PENDING_PATH, { method: 'POST', body: {} })
    assert.equal(postPending.status, 405)
    assert.equal(postPending.headers.get('allow'), 'GET')
    const getAnswer = await request(api.base, ANSWER_PATH)
    assert.equal(getAnswer.status, 405)
    assert.equal(getAnswer.headers.get('allow'), 'POST')
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('非法请求体分类：JSON / 形状 / 字段 / 空密码', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const api = await startServer(store)
  try {
    const waiting = store.ask(prompt(), new AbortController().signal)
    const id = store.pending()[0].id
    const badJson = await request(api.base, ANSWER_PATH, { method: 'POST', body: 'not json' })
    assert.equal(badJson.status, 400)
    assert.equal((await badJson.json()).error.code, 'INVALID_JSON')
    for (const body of ['', '[]', '{}', JSON.stringify({ id, action: 'nope' }), JSON.stringify({ id: 1, action: 'cancel' }), JSON.stringify({ id: 'x'.repeat(129), action: 'cancel' })]) {
      const response = await request(api.base, ANSWER_PATH, { method: 'POST', body })
      assert.equal(response.status, 400, body)
      assert.equal((await response.json()).error.code, 'INVALID_REQUEST', body)
    }
    const emptyPassword = await request(api.base, ANSWER_PATH, {
      method: 'POST',
      body: { id, action: 'submit', password: '' },
    })
    assert.equal(emptyPassword.status, 400)
    assert.equal((await emptyPassword.json()).error.code, 'INVALID_ANSWER')
    const badPasswordType = await request(api.base, ANSWER_PATH, {
      method: 'POST',
      body: { id, action: 'submit', password: 123 },
    })
    assert.equal(badPasswordType.status, 400)
    assert.equal((await badPasswordType.json()).error.code, 'INVALID_REQUEST')
    assert.equal(store.pending().length, 1)
    store.answer(id, 'cancel')
    await waiting
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('超过 16 KiB 的请求体返回 413，不消耗提示', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const api = await startServer(store)
  try {
    const waiting = store.ask(prompt(), new AbortController().signal)
    const id = store.pending()[0].id
    const response = await request(api.base, ANSWER_PATH, {
      method: 'POST',
      body: { id, action: 'submit', password: 'x'.repeat(20_000) },
    })
    assert.equal(response.status, 413)
    assert.equal((await response.json()).error.code, 'PAYLOAD_TOO_LARGE')
    assert.equal(store.pending().length, 1)
    store.answer(id, 'cancel')
    await waiting
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('超时后的提示不可再回答', async () => {
  const store = createPromptStore({ timeoutMs: 30 })
  const api = await startServer(store)
  try {
    const waiting = store.ask(prompt(), new AbortController().signal)
    const id = store.pending()[0].id
    await assert.rejects(waiting, error => error.code === 'PROMPT_TIMEOUT')
    const response = await request(api.base, ANSWER_PATH, {
      method: 'POST',
      body: { id, action: 'submit', password: 'x' },
    })
    assert.equal(response.status, 404)
  } finally {
    api.dispose()
    await api.close()
    store.dispose()
  }
})

test('内部错误返回 500 且只报告通用消息', async () => {
  const store = createPromptStore({ timeoutMs: 5000 })
  const broken = {
    ask: (...args) => store.ask(...args),
    answer: () => {
      throw new Error('boom: secret-password')
    },
    pending: () => {
      throw new Error('boom')
    },
    dispose: () => store.dispose(),
  }
  const messages = []
  const api = await startServer(broken, { registerOptions: { onError: (message, error) => messages.push([message, error instanceof Error ? error.message : String(error)]) } })
  try {
    const pending = await request(api.base, PENDING_PATH)
    assert.equal(pending.status, 500)
    const pendingBody = await pending.text()
    assert.ok(!pendingBody.includes('boom'))
    const answered = await request(api.base, ANSWER_PATH, {
      method: 'POST',
      body: { id: 'abc', action: 'cancel' },
    })
    assert.equal(answered.status, 500)
    const answeredBody = await answered.text()
    assert.ok(!answeredBody.includes('secret-password'))
    assert.equal(messages.length, 2)
    assert.deepEqual(messages.map(([message]) => message).sort(), [
      'failed to answer a root password prompt',
      'failed to list pending root password prompts',
    ])
  } finally {
    api.dispose()
    await api.close()
  }
})
