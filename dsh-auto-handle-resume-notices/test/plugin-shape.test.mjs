/**
 * 插件形状与宿主装配：Host + Client 混合插件——导出 name/apply、通过 `ctx.inject(['sessionAutoResume'])`
 * 等官方服务、在 ctx.effect 里启动 watch 并在 effect 卸载时中止；同时校验客户端半部声明、bundle patch
 * 挂载与续跑策略覆盖、依赖 / 源码 import 白名单（不依赖其它插件）。
 *
 * 运行：`node test/plugin-shape.test.mjs`（或 `npm test` 跑全部）。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as plugin from '../index.ts'
import * as client from '../src/client.ts'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

// ---- 混合插件形态：宿主入口 + 客户端半部 + bundle 挂载 / 策略覆盖 ----
assert.equal(plugin.name, 'dsh-auto-handle-resume-notices')
assert.equal(typeof plugin.apply, 'function')
assert.equal('inject' in plugin, false, '服务用 ctx.inject 现等，不声明插件级 inject（官方包缺席时仍可加载）')
assert.equal(client.name, 'dsh-auto-handle-resume-notices')
assert.deepEqual(client.inject, ['slots'])
assert.equal(typeof client.apply, 'function')
assert.ok([...manifest.description].length <= 80, 'description 不超过 80 字符')
assert.equal(manifest.dsh?.client?.platform, 'web', '客户端半部平台为 web')
assert.equal(manifest.dsh?.client?.immediately, true, '客户端半部 immediately 挂载')
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml', 'bundle patch 指向 cordis.patch.yml')
const clientExport = manifest.exports?.['./client']
const clientTarget = typeof clientExport === 'object' && clientExport !== null ? clientExport.default : clientExport
assert.equal(typeof clientTarget, 'string', 'exports["./client"] 存在')
assert.equal(clientTarget, './lib/client.js', 'exports["./client"] 指向 .js 产物')
assert.ok(clientTarget.endsWith('.js'))

// 依赖只包含本插件所需包；不依赖其它插件（无 dependencies / peer / optional）。
const expectedDevDependencies = [
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-layout',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-session-auto-resume',
  '@types/node',
  '@types/react',
  'tsdown',
  'typescript',
]
assert.deepEqual(Object.keys(manifest.devDependencies ?? {}).sort(), expectedDevDependencies.sort(), 'devDependencies 是合并后的完整并集')
for (const kind of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
  assert.equal(manifest[kind], undefined, `不声明 ${kind}（宿主与客户端依赖都走 devDependencies）`)
}

// 源码只 import 本插件自己的模块与官方 / 共享包。
const allowedImports = new Set([
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-layout/client',
  '@deepseek-ai/dsh-client-ui-renderer/client',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-session-auto-resume',
  './src/handler.ts',
])
for (const file of ['index.ts', 'src/handler.ts', 'src/client.ts']) {
  const source = readFileSync(join(root, file), 'utf8')
  for (const match of source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
    assert.ok(allowedImports.has(match[1]), `${file} import 了未声明模块 ${match[1]}`)
  }
}

// cordis.patch.yml：只 insert 本插件，并把官方 session-auto-resume 的 config 覆盖为 resume / resume。
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
assert.match(patch, /^\s*-\s+id:\s*dsh-auto-handle-resume-notices\s*$/m, 'insert 本插件的 patch id')
assert.match(patch, /^\s*name:\s*dsh-auto-handle-resume-notices\s*$/m, 'insert 本插件的 patch name')
assert.equal(patch.match(/^\s*-\s+id:\s*dsh-auto-handle-resume-notices\s*$/gm)?.length, 1, '本插件只出现一条 insert')
assert.match(patch, /^\s*-\s+id:\s*session-auto-resume\s*$/m, '按 id 覆盖官方 session-auto-resume 行')
assert.match(patch, /^\s*name:\s*'@deepseek-ai\/dsh-session-auto-resume'\s*$/m, '覆盖行点名官方包')
assert.match(patch, /config:\s*\n\s*policy:\s*resume\s*\n\s*unsettledPolicy:\s*resume/, '续跑策略覆盖为 resume / resume')

// ---- 宿主 apply 行为：ctx.inject(['sessionAutoResume'])、effect 启动与卸载中止 ----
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
assert.equal(decisions.length, 1, '服务就绪后自动处理收到的 view')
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
