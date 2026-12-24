/**
 * 产物装配：`lib/client.js` 只向模块表要它真正需要的外部模块，装配后把浏览占位注册进
 * ui-workspace 的四个目录流位置（含 Edit workspace 对话框的 **Add folder**）；占位把 owner
 * 会话原样转给 `directory.browser.web` 工厂，工厂缺席时渲染 null。
 *
 * 运行：`node test/occupants.test.mjs`（或 pnpm test 跑全部），需要先构建 `lib/client.js`。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = join(here, '..')

const HOLES = [
  'conversation.hero.workspace.directoryFlow',
  'sidebar.workspaces.directoryFlow',
  'workspace.picker.directoryFlow',
  'workspace.dialogs.directoryFlow',
]

const failures = []
let passed = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) { passed++; console.log(`ok   ${label}`) }
  else { failures.push(label); console.log(`FAIL ${label} — 期望 ${JSON.stringify(expected)}，实得 ${JSON.stringify(actual)}`) }
}
function checkTrue(label, actual) { check(label, actual === true, true) }

/** 加载产物，返回它注册进模块表的内容与它要过的模块。 */
function loadArtifact() {
  let registration = null
  const requested = []
  globalThis.window = {
    __ModuleLoader__: { load: (value) => { registration = value } },
  }
  try {
    // eslint-disable-next-line no-eval
    ;(0, eval)(readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8'))
  } finally {
    delete globalThis.window
  }
  const plugin = registration.factory((specifier) => {
    requested.push(specifier)
    throw new Error(`产物要求了未提供的模块：${specifier}`)
  })
  return { registration, plugin, requested }
}

/** 只实现本插件用到的槽位注册面。 */
function fakeSlots() {
  const injected = []
  const registered = []
  const slots = {
    inject(name, callback) {
      injected.push(name)
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    register(options, component) {
      registered.push({ options, component })
      return () => {}
    },
  }
  return { slots, injected, registered }
}

const { registration, plugin, requested } = loadArtifact()
check('模块 id 是包名', registration.id, 'dsh-directory-picker-browse')
check('只注入 slots', plugin.inject, ['slots'])
check('不向模块表要任何外部模块', requested, [])

{
  const { slots, injected, registered } = fakeSlots()
  plugin.apply({ slots, get: (name) => (name === 'slots' ? slots : undefined), effect: () => {} })
  check('四个目录流位置都注入了', injected, HOLES)
  check('四处各注册一个占位', registered.map((item) => item.options.name), HOLES)

  for (const { options, component } of registered) {
    const calls = []
    const owner = {
      open: true,
      busy: false,
      onPicked: () => {},
      onCancel: () => {},
      onError: () => {},
    }
    const rendered = component({
      ...owner,
      renderFactorySlot: (...args) => { calls.push(args); return 'dialog' },
    })
    check(`${options.name} 占位交给 browse 工厂`, calls.length === 1 && calls[0][0], 'directory.browser.web')
    check(`${options.name} 不提供本地组件、缺席回落 null`, calls.length === 1 && calls[0][2].fallback, null)
    const props = calls[0]?.[1] ?? {}
    checkTrue(`${options.name} 原样转交 owner 会话与回调`, props.open === owner.open
      && props.busy === owner.busy
      && props.onPicked === owner.onPicked
      && props.onCancel === owner.onCancel
      && props.onError === owner.onError)
    check(`${options.name} 占位原样返回工厂渲染`, rendered, 'dialog')
  }
}

{
  // 工厂缺席：renderFactorySlot 按 fallback 返回 null，占位不抛。
  const { slots, registered } = fakeSlots()
  plugin.apply({ slots, get: (name) => (name === 'slots' ? slots : undefined), effect: () => {} })
  const rendered = registered[0].component({
    open: true,
    busy: false,
    onPicked: () => {},
    onCancel: () => {},
    onError: () => {},
    renderFactorySlot: (name, props, opts) => opts.fallback,
  })
  check('工厂缺席时渲染 null', rendered, null)
}

{
  // 槽位服务缺席（受限环境）：apply 直接返回，不抛。
  let threw = false
  try {
    plugin.apply({ slots: undefined, get: () => undefined, effect: () => {} })
  } catch {
    threw = true
  }
  check('slots 缺席时 apply 不抛', threw, false)
}

console.log('')
if (failures.length === 0) {
  console.log(`全部通过（${passed} 项断言）`)
} else {
  console.error(`${failures.length} 项失败：${failures.join('，')}`)
  process.exitCode = 1
}
