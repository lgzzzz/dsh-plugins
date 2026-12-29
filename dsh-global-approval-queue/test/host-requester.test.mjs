/**
 * 宿主装配：index.ts 把 describeRequester 交给 sudo_bash（不再传入 ctx），
 * 经 `/root-password-api/pending` 看到的卡片只带请求会话 id 与（子会话的）父会话 id，
 * 不读取 sessionProjections / subagents 服务。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.ts'
import { PENDING_PATH } from '../src/protocol.ts'

const PROBE_OUTPUT = 'uid=1000\nuser=lz\nsudo=1\npasswordless=0\n'
const OWNER = { principal: { kind: 'owner' } }

function fakeContext(services) {
  const registeredTools = []
  const routes = []
  const effects = []
  const scope = {
    get(name) {
      return services.get(name)
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') effects.push(dispose)
    },
    inject() {},
    tools: {
      register(definition) {
        registeredTools.push(definition)
        return () => {}
      },
    },
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      },
    },
    on() {
      return () => {}
    },
  }
  const ctx = {
    ...scope,
    inject(_names, callback) {
      callback(scope)
    },
    logger: { info() {}, warn() {} },
  }
  return { ctx, registeredTools, routes, effects }
}

/** 只够走完探测的假 shell：真正执行时测试应已取消，不会走到 sudo。 */
function fakeShell() {
  return {
    resolve(request) {
      return { ...request, timeoutMs: request.timeoutMs ?? 1000 }
    },
    async execute(spec) {
      return {
        async result() {
          return {
            exitCode: 0,
            signal: null,
            timedOut: false,
            aborted: false,
            timeoutMs: spec.timeoutMs ?? 1000,
            stdout: { text: PROBE_OUTPUT, truncated: false },
            stderr: { text: '', truncated: false },
          }
        },
      }
    },
  }
}

function fakeResponse() {
  return {
    writableEnded: false,
    destroyed: false,
    statusCode: 0,
    body: '',
    setHeader() {},
    end(chunk = '') {
      this.body += String(chunk)
      this.writableEnded = true
    },
  }
}

/** 记录 ctx.get 读取了哪些服务；只提供测试显式给出的服务。 */
function recordingServices(entries = []) {
  const requested = []
  const services = new Map(entries)
  return {
    requested,
    services: {
      get(name) {
        requested.push(name)
        return services.get(name)
      },
    },
  }
}

function pendingPrompts(routes) {
  const route = routes.find(item => item.path === PENDING_PATH)
  assert.ok(route, '应注册 /root-password-api/pending 路由')
  const res = fakeResponse()
  route.handler({ method: 'GET', headers: {} }, res, OWNER)
  assert.equal(res.statusCode, 200)
  return JSON.parse(res.body).prompts
}

async function waitForPending(routes, timeoutMs = 2000) {
  const started = Date.now()
  for (;;) {
    const prompts = pendingPrompts(routes)
    if (prompts.length > 0) return prompts[0]
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for a pending prompt')
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}

test('index.ts 装配：root 会话的 requester 只有 sessionId，不依赖 sessionProjections / subagents', async () => {
  const agent = { id: 'sess-wire', session: { header: { id: 'sess-wire' } } }
  const { requested, services } = recordingServices([['shell', fakeShell()]])
  const fake = fakeContext(services)
  apply(fake.ctx, {})

  const tool = fake.registeredTools.find(definition => definition.name === 'sudo_bash')
  assert.ok(tool)
  const done = tool.execute(
    { description: 'Show the root user id', command: 'id -u' },
    { name: 'sudo_bash', arguments: {}, signal: new AbortController().signal, agent },
  )
  done.catch(() => {})

  const prompt = await waitForPending(fake.routes)
  assert.equal(prompt.kind, 'password')
  assert.deepEqual(prompt.requester, { sessionId: 'sess-wire' })
  assert.ok(!('parentSessionId' in prompt.requester))
  assert.ok(!requested.includes('sessionProjections'), '不应读取 sessionProjections 服务')
  assert.ok(!requested.includes('subagents'), '不应读取 subagents 服务')

  // 卸载插件：等待中的提示被拒绝，工具调用收尾（未执行命令）。
  for (const dispose of fake.effects) dispose()
  await assert.rejects(done, /no longer available/)
})

test('index.ts 装配：子智能体 requester 带 parentSessionId，不读取展示服务', async () => {
  const agent = {
    id: 'child-wire',
    session: { header: { id: 'child-wire', origin: 'subagent', parentSession: 'root-wire' } },
  }
  const { requested, services } = recordingServices([['shell', fakeShell()]])
  const fake = fakeContext(services)
  apply(fake.ctx, {})

  const tool = fake.registeredTools.find(definition => definition.name === 'sudo_bash')
  assert.ok(tool)
  const done = tool.execute(
    { description: 'Show the root user id', command: 'id -u' },
    { name: 'sudo_bash', arguments: {}, signal: new AbortController().signal, agent },
  )
  done.catch(() => {})

  const prompt = await waitForPending(fake.routes)
  assert.equal(prompt.kind, 'password')
  assert.deepEqual(prompt.requester, {
    sessionId: 'child-wire',
    parentSessionId: 'root-wire',
  })
  assert.ok(!requested.includes('sessionProjections'), '不应读取 sessionProjections 服务')
  assert.ok(!requested.includes('subagents'), '不应读取 subagents 服务')

  for (const dispose of fake.effects) dispose()
  await assert.rejects(done, /no longer available/)
})
