/**
 * 真实 Cordis 集成：用 `new Context()` 起宿主，验证插件不声明 inject，等官方
 * `sessionAutoResume` 服务出现才启动 watch，并在插件 fiber 卸载时中止 watch。
 * 假的 service / view 只用来观察装配；行为细节见 handler.test.mjs。
 */
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from '../index.ts'

const settle = async () => {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}

const view = {
  items: [
    { sessionId: 'awaiting', status: 'awaiting-decision' },
    { sessionId: 'settled', status: 'resumed' },
  ],
  earlierRuns: [{ runId: 'run-1' }],
}
let watches = 0
let signal
const decisions = []
const service = {
  watch(s) {
    watches += 1
    signal = s
    return (async function* () {
      yield view
      await new Promise((resolve) => {
        if (s.aborted) resolve()
        else s.addEventListener('abort', resolve, { once: true })
      })
    })()
  },
  decide(decision) { decisions.push(decision) },
}

const root = new Context()
const fiber = root.plugin(plugin)
await settle()
assert.equal(watches, 0, 'sessionAutoResume 服务缺席时插件不启动 watch')

root.provide('sessionAutoResume', service)
await settle()
assert.equal(watches, 1, '服务出现后 ctx.inject 的回调启动 watch')
await settle()
assert.equal(decisions.length, 1)
assert.deepEqual(decisions[0], {
  resume: ['awaiting'],
  dismiss: ['settled'],
  acknowledge: ['run-1'],
})
assert.equal(signal.aborted, false)

await fiber.dispose()
await settle()
assert.equal(signal.aborted, true, '插件卸载时 effect 清理中止 watch')
await root.fiber.dispose()

console.log('cordis integration checks passed')
