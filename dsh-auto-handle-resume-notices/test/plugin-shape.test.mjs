/**
 * 插件形状与宿主装配：纯 Host（无客户端半部）、导出 name/apply、通过
 * `ctx.inject(['sessionAutoResume'])` 等官方服务、在 ctx.effect 里启动 watch 并在 effect 卸载时中止；
 * 不依赖 `dsh-hide-auto-resume-card` 或它的任何模块/服务。
 *
 * 运行：`node test/plugin-shape.test.mjs`（或 `npm test` 跑全部）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as plugin from '../index.ts'

const here = dirname(fileURLToPath(import.meta.url))
const manifest = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))

assert.equal(plugin.name, 'dsh-auto-handle-resume-notices')
assert.equal(typeof plugin.apply, 'function')
assert.equal('inject' in plugin, false, '服务用 ctx.inject 现等，不声明插件级 inject（官方包缺席时仍可加载）')
assert.ok([...manifest.description].length <= 80, 'description 不超过 80 字符')
assert.equal(manifest.dsh.client, undefined, '纯 Host：不声明客户端半部')
assert.equal(manifest.exports['./client'], undefined, '纯 Host：没有客户端产物导出')
for (const kind of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
  assert.equal(manifest[kind]?.['dsh-hide-auto-resume-card'], undefined, `不依赖遮蔽插件（${kind}）`)
}
for (const file of ['index.ts', 'src/handler.ts']) {
  const source = readFileSync(join(here, '..', file), 'utf8')
  assert.equal(/from\s+['"][^'"]*dsh-hide-auto-resume-card/.test(source), false, `${file} 不 import card-off`)
}

const view = {
  previousRun: 'unsettled',
  selectionLimit: 10,
  items: [
    { sessionId: 'awaiting', status: 'awaiting-decision' },
    { sessionId: 'settled', status: 'failed' },
  ],
  earlierRuns: [{ runId: 'run-1' }],
}
const injects = []
const effects = []
const decisions = []
const logs = []
let watchSignal

const logger = {
  info(...args) { logs.push(['info', ...args]) },
  warn(...args) { logs.push(['warn', ...args]) },
  debug(...args) { logs.push(['debug', ...args]) },
}
const service = {
  watch(signal) {
    watchSignal = signal
    return (async function* () {
      yield view
      await new Promise((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', resolve, { once: true })
      })
    })()
  },
  decide(decision) { decisions.push(decision) },
}

const ctx = {
  inject(dependencies, callback) {
    injects.push(dependencies)
    callback({
      sessionAutoResume: service,
      logger,
      effect(execute, label) {
        effects.push({ label, dispose: execute() })
        return () => {}
      },
    })
    return () => {}
  },
}

plugin.apply(ctx)
assert.deepEqual(injects, [['sessionAutoResume']], '只现取官方 sessionAutoResume 服务')
assert.equal(effects.length, 1, '只在 effect 里安装一份 watch')
assert.equal(typeof effects[0].label, 'string')
assert.match(effects[0].label, /recovery notifications/)

await new Promise(resolve => setImmediate(resolve))
assert.equal(decisions.length, 1, '服务就绪后自动处理收到的 view（无 card-off 参与）')
assert.deepEqual(decisions[0], {
  resume: ['awaiting'],
  dismiss: ['settled'],
  acknowledge: ['run-1'],
})
assert.ok(watchSignal instanceof AbortSignal, 'watch 收到 AbortSignal')
assert.equal(watchSignal.aborted, false)

effects[0].dispose()
assert.equal(watchSignal.aborted, true, 'effect 卸载时中止 watch')
await new Promise(resolve => setImmediate(resolve))
assert.equal(decisions.length, 1, '卸载后不再 decide')

console.log('plugin-shape checks passed')
