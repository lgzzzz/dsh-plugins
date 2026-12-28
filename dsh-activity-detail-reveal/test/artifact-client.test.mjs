/**
 * 产物装配：把 `lib/client.js` 当成浏览器里的独立 bundle 加载，验证模块 id / 插件名 /
 * apply 的作用域，并在替身 window 上跑一遍「点开详情 → 滚动 → 卸载」。
 *
 * 这一层测的是**构建产物**：TS 擦除、打包边界、`window.__ModuleLoader__` 外壳是否都对。
 * 运行：`node test/artifact-client.test.mjs`（或 `pnpm test` 跑全部）。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, computedStyleOf, connect, fakeElement, finish, pluginRoot } from './helpers.mjs'

/** 载入产物并返回它的插件对象。 */
function loadPlugin() {
  let registration = null
  globalThis.window = {
    __ModuleLoader__: {
      load: (value) => { registration = value },
    },
  }
  try {
    // eslint-disable-next-line no-eval
    ;(0, eval)(readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8'))
  } finally {
    delete globalThis.window
  }
  if (registration === null) throw new Error('bundle 没有注册到 __ModuleLoader__')
  return registration.factory((id) => {
    throw new Error(`产物要求了未声明的外部模块：${id}`)
  })
}

/** 最小 window 替身：与 reveal.test.mjs 同一套接口，rAF 手动推进。 */
function fakeWindow() {
  const listeners = new Map()
  const queue = []
  const cancelled = new Set()
  let nextId = 1
  const win = {
    addEventListener(type, fn) { listeners.set(type, fn) },
    removeEventListener(type) { listeners.delete(type) },
    listener(type) { return listeners.get(type) },
    requestAnimationFrame(fn) {
      const id = nextId++
      queue.push({ id, fn })
      return id
    },
    cancelAnimationFrame(id) { cancelled.add(id) },
    getComputedStyle(element) { return computedStyleOf(element) },
    runFrames(count) {
      let ran = 0
      while (ran < count) {
        const index = queue.findIndex(item => !cancelled.has(item.id))
        if (index === -1) break
        const [{ fn }] = queue.splice(index, 1)
        fn(0)
        ran += 1
      }
      return ran
    },
  }
  return win
}

/** 搭「面板 → 列表 → 行（外套 HoverCard span）+ 详情」：面板顶 12、高 600、内容 1200。 */
function buildDom({ rowTop = 500 } = {}) {
  const panel = fakeElement({
    tag: 'aside',
    attributes: { 'data-session-panel': 'docked' },
    rect: { top: 12, height: 600 },
    computed: { paddingTop: '6px', paddingBottom: '6px' },
    scroll: { scrollHeight: 1200, clientHeight: 600 },
  })
  const list = fakeElement({ tag: 'ul' })
  const item = fakeElement({ tag: 'li', rect: { top: rowTop - 10, height: 340 } })
  const wrapper = fakeElement({ tag: 'span' })
  const row = fakeElement({ tag: 'div', attributes: { 'data-activity-row': 'job-1' }, rect: { top: rowTop, height: 28 } })
  const toggle = fakeElement({ tag: 'button', attributes: { 'aria-expanded': 'false' } })
  const detail = fakeElement({ tag: 'div', rect: { top: rowTop + 30, height: 310 } })
  const terminal = fakeElement({ tag: 'div', attributes: { 'data-terminal': '' } })
  connect(panel, list)
  connect(list, item)
  connect(item, wrapper)
  connect(wrapper, row)
  row.attach('button[aria-expanded]', toggle)
  connect(item, detail)
  connect(detail, terminal)
  // 列表里的下一条任务行：详情块下边距 6px 之后。
  const next = fakeElement({ tag: 'li', rect: { top: rowTop + 30 + 310 + 6, left: 0, width: 290, height: 28 } })
  connect(list, next)
  return { panel, item, row, toggle, detail, terminal, next }
}

console.log('--- A：bundle 注册与插件声明 ---')
const plugin = loadPlugin()
check('模块 id', plugin.id ?? plugin.name, 'dsh-activity-detail-reveal')
check('插件名', plugin.name, 'dsh-activity-detail-reveal')
check('apply 是函数', typeof plugin.apply, 'function')
check('不声明额外 inject', plugin.inject, undefined)

console.log('--- B：apply 装上行为，点开详情就把它整块滚进可视区 ---')
const win = fakeWindow()
const dom = buildDom()
let cleanup
let effectLabel
globalThis.window = win
try {
  plugin.apply({
    effect: (callback, label) => {
      effectLabel = label
      cleanup = callback()
    },
  })
  check('effect 标签带插件名', effectLabel, 'dsh-activity-detail-reveal: reveal activity details')
  check('装上点击监听', typeof win.listener('click'), 'function')

  win.listener('click')({ target: dom.toggle })
  dom.toggle.setAttribute('aria-expanded', 'true')
  dom.item.children['[data-activity-content]'] = dom.detail
  win.runFrames(6)
  // 可视范围 18–609（面板顶 12 + 上内边距 6 ~ 面板顶 + 高 600 − 底部余量 3；下内边距仍是 6）；
  // 详情 530–840，下一条任务行 846–874 → 滚到 874 − 609：详情整块 + 下一行整行可见。
  check('产物把详情和下一条任务整块滚进可视区', dom.panel.scrollTop, 874 - 609)
  check('产物不写面板内联样式', dom.panel.style.size, 0)
} finally {
  delete globalThis.window
}

console.log('--- C：卸载 ---')
check('cleanup 是函数', typeof cleanup, 'function')
cleanup()
check('卸载后撤掉监听', win.listener('click'), undefined)

finish()
