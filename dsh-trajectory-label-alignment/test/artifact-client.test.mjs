/**
 * 产物装配：把 `lib/client.js` 当成浏览器里的独立 bundle 加载，在替身 ctx / document 上跑一遍
 * `apply`，验证它在 `ctx.effect` 里装上带 `data-plugin` 的 `<style>`、内容与样式表一致，并随
 * 卸载函数一起摘掉。
 *
 * 运行：`node test/artifact-client.test.mjs`（或 pnpm test）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CSS } from '../src/css.ts'

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
let failures = 0

function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  const ok = a === e
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${e},实得 ${a}`}`)
}

/** 载入产物并返回它的注册记录与插件对象。 */
function loadBundle() {
  let registration = null
  globalThis.window = { __ModuleLoader__: { load: (value) => { registration = value } } }
  try {
    // eslint-disable-next-line no-eval
    ;(0, eval)(readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8'))
  } finally {
    delete globalThis.window
  }
  if (registration === null) throw new Error('bundle 没有注册到 __ModuleLoader__')
  const stub = (id) => { throw new Error(`产物要求了未声明的外部模块：${id}`) }
  return { registration, api: registration.factory(stub) }
}

/** 只实现本插件用到的那点能力：`ctx.effect` 与一个能记下 `<style>` 的假文档。 */
function fakeEnvironment() {
  const appended = []
  const doc = {
    head: {
      appendChild(node) { appended.push(node) },
      removeChild(node) {
        const index = appended.indexOf(node)
        if (index !== -1) appended.splice(index, 1)
      },
    },
    createElement() {
      return {
        dataset: {},
        textContent: '',
        removed: false,
        remove() {
          this.removed = true
          const index = appended.indexOf(this)
          if (index !== -1) appended.splice(index, 1)
        },
      }
    },
  }
  const context = { effects: [] }
  context.ctx = {
    effect(fn) {
      const dispose = fn()
      context.effects.push(dispose)
      return dispose
    },
  }
  return { doc, appended, context }
}

if (!existsSync(join(pluginRoot, 'lib', 'client.js'))) {
  console.error('缺少 lib/client.js：先运行 pnpm build')
  process.exit(1)
}

const { registration, api } = loadBundle()

check('模块 id 是包名', registration.id, 'dsh-trajectory-label-alignment')
check('导出 name 是包名', api.name, 'dsh-trajectory-label-alignment')
check('没有服务依赖（inject 为空）', api.inject, undefined)

const { doc, appended, context } = fakeEnvironment()
globalThis.document = doc
try {
  api.apply(context.ctx)
} finally {
  delete globalThis.document
}

check('在 ctx.effect 里安装', context.effects.length, 1)
check('只装一条样式', appended.length, 1)
check('样式带 data-plugin', appended[0]?.dataset.plugin, 'dsh-trajectory-label-alignment')
check('样式内容与样式表一致', appended[0]?.textContent, CSS)

context.effects[0]?.()
check('卸载后样式被摘掉', appended.length, 0)

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
