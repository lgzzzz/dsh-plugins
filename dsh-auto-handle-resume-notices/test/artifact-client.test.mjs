/**
 * 遮蔽兜底的产物装配：把 `lib/client.js` 当成浏览器里的独立 bundle 加载，在替身 ctx 上跑一遍 `apply`，
 * 验证本插件仍用比上游更低的 priority 占住同一个 `shell.overlay` 单元格，且组件渲染空。
 * 主动处理恢复通知的宿主半部（index.ts / src/handler.ts）由 handler / plugin-shape / cordis-integration 测试覆盖。
 *
 * 运行：`node test/artifact-client.test.mjs`（或 `npm test` 跑全部）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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

/** 只实现本插件用到的那点能力：effect 与 slots.inject / slots.register。 */
function fakeContext() {
  const context = { injected: [], registered: [], effectCalls: 0 }
  context.ctx = {
    effect(fn) {
      context.effectCalls += 1
      const dispose = fn()
      return () => {
        dispose?.()
      }
    },
    slots: {
      inject(key, callback) {
        context.injected.push(key)
        return callback()
      },
      register(options, component) {
        context.registered.push({ options, component })
        return () => {}
      },
    },
  }
  return context
}

const { registration, api } = loadBundle()

check('模块 id 是包名', registration.id, 'dsh-auto-handle-resume-notices')
check('导出 name 是包名', api.name, 'dsh-auto-handle-resume-notices')
check('只注入 slots', api.inject, ['slots'])

const context = fakeContext()
api.apply(context.ctx)

check('在 ctx.effect 里安装', context.effectCalls, 1)
check('等待并注册的槽位是 shell.overlay', context.injected, ['shell.overlay'])
check('只注册一个条目', context.registered.length, 1)
check('单元格 id 与上游卡片一致', context.registered[0]?.options.id, 'session-auto-resume.card')
check('priority 低于上游默认的 0', context.registered[0]?.options.priority, -1)
check('组件渲染空', context.registered[0]?.component(), null)

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
