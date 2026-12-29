/**
 * 产物装配：把 `lib/client.js` 当成浏览器里的独立 bundle 加载，验证模块 id / 插件名 /
 * apply 的作用域，并在替身 window 上跑一遍「展开 → 对齐底边/约束内容 → 收起/卸载恢复」。
 *
 * 这一层测的是**构建产物**：TS 擦除、打包边界、`window.__ModuleLoader__` 外壳、调试日志开关
 * 是否都对，以及内联样式与滚动位置确实写到了只属于上游的锚点上。
 * 运行：`node test/artifact-client.test.mjs`（或 `pnpm test` 跑全部）。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildPanelScene, check, computedStyleOf, finish, pluginRoot } from './helpers.mjs'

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

/** 最小 window 替身：rAF 手动推进，`getComputedStyle` 读替身自己的字段。 */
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
    pendingFrames() { return queue.filter(item => !cancelled.has(item.id)).length },
  }
  return win
}

/** 用产物装一次行为，返回清理函数与 effect 标签。 */
function applyPlugin(win) {
  let cleanup
  let effectLabel
  globalThis.window = win
  try {
    plugin0.apply({
      effect: (callback, label) => {
        effectLabel = label
        cleanup = callback()
      },
    })
  } finally {
    delete globalThis.window
  }
  return { cleanup, effectLabel }
}

console.log('--- A：bundle 注册与插件声明 ---')
const plugin0 = loadPlugin()
check('模块 id', plugin0.id ?? plugin0.name, 'dsh-activity-detail-reveal')
check('插件名', plugin0.name, 'dsh-activity-detail-reveal')
check('apply 是函数', typeof plugin0.apply, 'function')
check('不声明额外 inject', plugin0.inject, undefined)

console.log('\n--- B：产物展开短内容 → 目标行下沿对齐滚动口底边上方 3px ---')
{
  const win = fakeWindow()
  // 面板顶 12、高 600、上内边距 6：滚动口底边 612，对齐线 609；第一行在 scrollTop=0 时位于 500。
  const scene = buildPanelScene({
    panelTop: 12,
    panelHeight: 600,
    aboveHeight: 482,
    rows: [{ id: 'job-1', detail: { naturalHeight: 310 } }, { id: 'job-2' }],
  })
  const debugCalls = []
  const originalDebug = console.debug
  console.debug = (...args) => { debugCalls.push(args) }
  const { cleanup, effectLabel } = applyPlugin(win)
  try {
    check('effect 标签带插件名', effectLabel, 'dsh-activity-detail-reveal: reveal activity details')
    check('装上点击监听', typeof win.listener('click'), 'function')
    win.listener('click')({ target: scene.rows[0].toggle })
    scene.open(0)
    win.runFrames(6)
    const m = scene.metrics(0)
    // 内容 530–840，目标行 846–874；底边对齐线 609 → 滚 265px（874 − 609）。
    check('产物滚到 265px', m.panelScrollTop, 265)
    check('目标行下沿在 609px', m.targetBottom, 609)
    check('底边余量 3px', m.bottomMargin, 3)
    check('放得下时不写内容内联样式', m.inlineMaxHeight, '')
    check('不改任务行 li 的内联样式', m.itemInlineStyleSize, 0)
    check('校正结束后不再排帧', win.pendingFrames(), 0)
    cleanup()
    check('卸载后撤掉点击监听', win.listener('click'), undefined)
    check('默认不写控制台日志', debugCalls.length, 0)
  } finally {
    console.debug = originalDebug
  }
}

console.log('\n--- C：产物展开长内容 → 约束内层视口，卸载时恢复样式 ---')
{
  const win = fakeWindow()
  const scene = buildPanelScene({
    panelTop: 12,
    panelHeight: 600,
    aboveHeight: 482,
    rows: [{ id: 'job-long', detail: { naturalHeight: 900 } }, { id: 'next-row' }],
  })
  const { cleanup } = applyPlugin(win)
  win.listener('click')({ target: scene.rows[0].toggle })
  scene.open(0)
  win.runFrames(2)
  const m = scene.metrics(0)
  // 可用内容高度 = 609 − 28 − 6 − (15 + 28 + 2) = 530；行顶在 15px。
  check('行顶停在 15px（滚动口顶边下方 3px）', m.rowTop, 15)
  check('内容视口高度 530px', m.contentHeight, 530)
  check('写入 max-height 530px', m.inlineMaxHeight, '530px')
  check('开启 overflow-y: auto', m.inlineOverflowY, 'auto')
  check('目标行下沿仍在 609px', m.targetBottom, 609)
  check('底边余量 3px', m.bottomMargin, 3)
  check('内容保留自然 scrollHeight 900px', m.contentScrollHeight, 900)
  cleanup()
  const restored = scene.metrics(0)
  check('卸载后 max-height 恢复为空', restored.inlineMaxHeight, '')
  check('卸载后 overflow-y 恢复为空', restored.inlineOverflowY, '')
  check('卸载后 overscroll 恢复为空', restored.inlineOverscroll, '')
}

console.log('\n--- D：调试日志开关只认 localStorage 的 "1" ---')
{
  const win = fakeWindow()
  const scene = buildPanelScene({
    panelTop: 12,
    panelHeight: 600,
    aboveHeight: 482,
    rows: [{ id: 'debug-job', detail: { naturalHeight: 900 } }, { id: 'next-row' }],
  })
  const calls = []
  const originalDebug = console.debug
  console.debug = (...args) => { calls.push(args) }
  globalThis.localStorage = { getItem: (key) => (key === 'dsh-activity-detail-reveal:debug' ? '1' : null) }
  let cleanup
  try {
    ({ cleanup } = applyPlugin(win))
    win.listener('click')({ target: scene.rows[0].toggle })
    scene.open(0)
    win.runFrames(2)
    cleanup()
  } finally {
    console.debug = originalDebug
    delete globalThis.localStorage
  }
  check('开启调试后有日志输出', calls.length > 0, true)
  const rendered = calls.map(args => args.join(' '))
  check('日志带插件前缀', rendered.every(line => line.startsWith('[dsh-activity-detail-reveal] ')), true)
  const parsed = rendered
    .map(line => line.slice('[dsh-activity-detail-reveal] '.length))
    .map(line => JSON.parse(line))
  check('日志里有 frame 事件', parsed.some(event => event.event === 'frame'), true)
  const firstFrame = parsed.find(event => event.event === 'frame')
  check('frame 日志带底边余量与约束状态', firstFrame.bottomMargin === 3 && firstFrame.constrained === true, true)
  check('日志里没有凭据或会话正文', rendered.every(line => !/Bearer|apiKey|password/i.test(line)), true)
}

finish()
