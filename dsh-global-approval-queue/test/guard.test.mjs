/**
 * bash sudo 守卫：只拦 bash / bash_persistent 里直接出现的 sudo，其他工具与普通文本放行。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { installBashGuard } from '../src/host/guard.ts'

function setup() {
  const listeners = []
  const disposers = []
  const ctx = {
    effect() {},
    inject() {},
    get() { return undefined },
    tools: { register: () => () => {} },
    webServer: { register: () => () => {} },
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {
        const index = listeners.indexOf(listeners.find(item => item.listener === listener))
        if (index >= 0) listeners.splice(index, 1)
      }
    },
  }
  const dispose = installBashGuard(ctx)
  disposers.push(dispose)
  const listener = listeners[0].listener
  return { listeners, listener, dispose: disposers[0] }
}

const allow = async () => ({ kind: 'allow' })

test('bash 里直接 sudo 被拒绝，理由指向 sudo_bash', async () => {
  const { listener } = setup()
  const decision = await listener({ name: 'bash', arguments: { command: 'sudo id' } }, allow)
  assert.equal(decision.kind, 'deny')
  assert.match(decision.reason, /sudo_bash/)
  assert.match(decision.reason, /password/i)
})

test('bash_persistent 同样被拦', async () => {
  const { listener } = setup()
  const decision = await listener({ name: 'bash_persistent', arguments: { command: 'sudo id' } }, allow)
  assert.equal(decision.kind, 'deny')
})

test('普通 bash 命令与文字参数放行，并原样调用 next()', async () => {
  const { listener } = setup()
  let calls = 0
  const next = async () => {
    calls += 1
    return { kind: 'allow' }
  }
  const decision = await listener({ name: 'bash', arguments: { command: 'echo sudo; grep sudo file' } }, next)
  assert.deepEqual(decision, { kind: 'allow' })
  assert.equal(calls, 1)
})

test('其他工具即使参数含 sudo 也放行', async () => {
  const { listener } = setup()
  let calls = 0
  const next = async () => {
    calls += 1
    return { kind: 'allow' }
  }
  const decision = await listener({ name: 'write', arguments: { command: 'sudo id' } }, next)
  assert.deepEqual(decision, { kind: 'allow' })
  assert.equal(calls, 1)
  const nonObject = await listener({ name: 'bash', arguments: null }, next)
  assert.deepEqual(nonObject, { kind: 'allow' })
  const noCommand = await listener({ name: 'bash', arguments: {} }, next)
  assert.deepEqual(noCommand, { kind: 'allow' })
  assert.equal(calls, 3)
})

test('返回的清理函数会移除监听', () => {
  const { listeners, dispose } = setup()
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0].event, 'tools/pre-execute')
  dispose()
  assert.equal(listeners.length, 0)
})
