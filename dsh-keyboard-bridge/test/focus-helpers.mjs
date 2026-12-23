/**
 * 行为测试的共享装置:断言与失败计数、假输入 / 假 DOM / 假服务,以及把 `src/client.ts`
 * 装进假 Cordis 上下文的 harness。依赖 Node 22+ 的 Type Stripping 直接 import .ts。
 */
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { normalizeBinding } from '@deepseek-ai/dsh-client-shortcuts/protocol'

import { apply as applyPlugin } from '../src/client.ts'
import { resetFullscreenDismissed } from '../src/fullscreen-dismiss.ts'

/** 本插件的包根目录(测试文件在 test/ 下,即上一级)。 */
export const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0

/** 已失败的断言数,供测试文件自行判断。 */
export function failureCount() {
  return failures
}

export function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  const ok = a === e
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${e},实得 ${a}`}`)
}
export function checkTrue(label, actual) {
  const ok = actual === true
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 true,实得 ${JSON.stringify(actual)}`}`)
}
/** 收集 console.warn 的文本(期间替换实现,不打印原文)。 */
export function captureWarnings(run) {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    run()
  } finally {
    console.warn = original
  }
  return warnings
}
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 打印本文件的结论并设置退出码。每个测试文件末尾调用一次。 */
export function finish() {
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exitCode = failures === 0 ? 0 : 1
}

export function gesture(code, overrides = {}) {
  return {
    code,
    secondCode: undefined,
    control: false,
    alt: false,
    shift: false,
    meta: false,
    repeat: false,
    composing: false,
    defaultPrevented: false,
    ...overrides,
  }
}
export function shortcutContext(overrides = {}) {
  return { modal: null, region: 'page', target: null, ...overrides }
}
/** 一个 keydown 固定输入 + 它的消费计数。 */
export function keydown(gestureValue, contextValue) {
  const consumed = { count: 0 }
  return {
    consumed,
    input: {
      type: 'keydown',
      gesture: gestureValue,
      context: contextValue,
      consume: () => {
        consumed.count += 1
      },
    },
  }
}
export function row(id, binding, extra = {}) {
  return { id, binding, issue: null, conflicts: [], ...extra }
}
/** 一条已挂载的固定行(只读快捷键):存在即预约它的键位。 */
export function fixedRow(id, bindings, extra = {}) {
  return { id, keys: [], bindings, group: 'approval', ...extra }
}
/**
 * 一条已挂载的固定行,绑定按平台规范化 —— 复刻注册表 `registerFixed`:插件声明逻辑
 * `primary`,注册表按平台把它落成 macOS 的 `meta` / 其它平台的 `control`。
 */
export function physicalRow(id, bindings, platform, extra = {}) {
  return fixedRow(id, bindings.map((binding) => normalizeBinding(binding, platform)), extra)
}

export const FULLSCREEN_BINDING = { code: 'Enter', modifiers: ['alt', 'meta'] }
export const SPLIT_BINDING = { code: 'Backslash', modifiers: ['meta'] }
export const PANE_IDS = { fullscreen: 'pane.fullscreen.toggle', split: 'pane.split' }
export const FULLSCREEN_PRESS = gesture('Enter', { alt: true, meta: true })
export const SPLIT_PRESS = gesture('Backslash', { meta: true })

export const PAGE_CLOSE_ID = 'page.close'
/** Web/macOS 上的默认绑定:primary+alt+W(带 Alt,以免被浏览器当成关标签页的 `⌘W`)。 */
export const PAGE_CLOSE_BINDING = { code: 'KeyW', modifiers: ['alt', 'meta'] }
/** Web/Windows 上的同一组合:primary+alt+W(上游没有声明 `web:linux` 默认值)。 */
export const PAGE_CLOSE_WIN_BINDING = { code: 'KeyW', modifiers: ['alt', 'control'] }
export const PAGE_CLOSE_PRESS = gesture('KeyW', { alt: true, meta: true })
export const PAGE_CLOSE_WIN_PRESS = gesture('KeyW', { alt: true, control: true })

export const APPROVAL_IDS = { allow: 'approval.allow', reject: 'approval.reject' }
export const APPROVAL_ALLOW_BINDING = { code: 'Enter', modifiers: [] }
export const APPROVAL_REJECT_BINDING = { code: 'Escape', modifiers: [] }
/** ui-approval 挂载时预约的两条固定行。 */
export const APPROVAL_FIXED_ROWS = [
  fixedRow('approval.allow', [APPROVAL_ALLOW_BINDING]),
  fixedRow('approval.reject', [APPROVAL_REJECT_BINDING]),
]

export const FOCUS_COMPOSER_ID = 'dsh-keyboard-bridge.focus-composer'
/** 插件声明的逻辑组合(`primary+alt+J`):macOS 落成 `⌘⌥J`,Windows 落成 `Ctrl+Alt+J`。 */
export const FOCUS_COMPOSER_BINDING = { code: 'KeyJ', modifiers: ['primary', 'alt'] }
/** 本插件自己挂载的固定行(Windows/Linux 口径):存在即预约 `Ctrl+Alt+J`。 */
export const FOCUS_COMPOSER_FIXED_ROWS = [
  physicalRow(FOCUS_COMPOSER_ID, [FOCUS_COMPOSER_BINDING], 'windows', { group: 'input' }),
]
/** 同一行的 macOS 口径:注册表把 `primary` 落成 `meta`,即 `⌘⌥J`。 */
export const FOCUS_COMPOSER_MAC_FIXED_ROWS = [
  physicalRow(FOCUS_COMPOSER_ID, [FOCUS_COMPOSER_BINDING], 'macos', { group: 'input' }),
]
export const FOCUS_COMPOSER_PRESS = gesture('KeyJ', { control: true, alt: true })
export const FOCUS_COMPOSER_MAC_PRESS = gesture('KeyJ', { meta: true, alt: true })

export const VOICE_INPUT_ID = 'dsh-keyboard-bridge.voice-input'
/** 插件声明的逻辑组合(`primary+alt+/`):macOS 落成 `⌘⌥/`,Windows 落成 `Ctrl+Alt+/`。 */
export const VOICE_INPUT_BINDING = { code: 'Slash', modifiers: ['primary', 'alt'] }
/** 本插件自己挂载的固定行(Windows/Linux 口径):存在即预约 `Ctrl+Alt+/`。 */
export const VOICE_INPUT_FIXED_ROWS = [
  physicalRow(VOICE_INPUT_ID, [VOICE_INPUT_BINDING], 'windows', { group: 'input' }),
]
/** 同一行的 macOS 口径:注册表把 `primary` 落成 `meta`,即 `⌘⌥/`。 */
export const VOICE_INPUT_MAC_FIXED_ROWS = [
  physicalRow(VOICE_INPUT_ID, [VOICE_INPUT_BINDING], 'macos', { group: 'input' }),
]
export const VOICE_INPUT_PRESS = gesture('Slash', { control: true, alt: true })
export const VOICE_INPUT_MAC_PRESS = gesture('Slash', { meta: true, alt: true })

export const PAGE_CYCLE_ID = 'dsh-keyboard-bridge.page-cycle'
/** 插件声明的逻辑组合(`primary+alt+←/→`)。 */
export const PAGE_PREVIOUS_BINDING = { code: 'ArrowLeft', modifiers: ['primary', 'alt'] }
export const PAGE_NEXT_BINDING = { code: 'ArrowRight', modifiers: ['primary', 'alt'] }
/** 本插件自己挂载的固定行(Windows/Linux 口径):一行同时预约 `Ctrl+Alt+←` 与 `Ctrl+Alt+→`。 */
export const PAGE_CYCLE_FIXED_ROWS = [
  physicalRow(PAGE_CYCLE_ID, [PAGE_PREVIOUS_BINDING, PAGE_NEXT_BINDING], 'windows', { group: 'application' }),
]
/** 同一行的 macOS 口径:`⌘⌥←` / `⌘⌥→`。 */
export const PAGE_CYCLE_MAC_FIXED_ROWS = [
  physicalRow(PAGE_CYCLE_ID, [PAGE_PREVIOUS_BINDING, PAGE_NEXT_BINDING], 'macos', { group: 'application' }),
]
export const PAGE_PREVIOUS_PRESS = gesture('ArrowLeft', { control: true, alt: true })
export const PAGE_NEXT_PRESS = gesture('ArrowRight', { control: true, alt: true })
export const PAGE_PREVIOUS_MAC_PRESS = gesture('ArrowLeft', { meta: true, alt: true })
export const PAGE_NEXT_MAC_PRESS = gesture('ArrowRight', { meta: true, alt: true })

export const SESSION_CYCLE_ID = 'dsh-keyboard-bridge.session-cycle'
/** 插件声明的逻辑组合(`primary+↑/↓`)。 */
export const SESSION_PREVIOUS_BINDING = { code: 'ArrowUp', modifiers: ['primary'] }
export const SESSION_NEXT_BINDING = { code: 'ArrowDown', modifiers: ['primary'] }
export const SESSION_ACTIVE_CYCLE_ID = 'dsh-keyboard-bridge.session-active-cycle'
/** 插件声明的逻辑组合(`primary+alt+↑/↓`)。 */
export const SESSION_ACTIVE_PREVIOUS_BINDING = { code: 'ArrowUp', modifiers: ['primary', 'alt'] }
export const SESSION_ACTIVE_NEXT_BINDING = { code: 'ArrowDown', modifiers: ['primary', 'alt'] }
/** 本插件自己挂载的两条固定行(Windows/Linux 口径):`Ctrl+↑/↓` 走全部候选,`Ctrl+Alt+↑/↓` 只走活跃会话。 */
export const SESSION_CYCLE_FIXED_ROWS = [
  physicalRow(SESSION_CYCLE_ID, [SESSION_PREVIOUS_BINDING, SESSION_NEXT_BINDING], 'windows', { group: 'application' }),
  physicalRow(SESSION_ACTIVE_CYCLE_ID, [SESSION_ACTIVE_PREVIOUS_BINDING, SESSION_ACTIVE_NEXT_BINDING], 'windows', { group: 'application' }),
]
/** 同一对的 macOS 口径:`⌘↑/↓` 走全部候选,`⌘⌥↑/↓` 只走活跃会话。 */
export const SESSION_CYCLE_MAC_FIXED_ROWS = [
  physicalRow(SESSION_CYCLE_ID, [SESSION_PREVIOUS_BINDING, SESSION_NEXT_BINDING], 'macos', { group: 'application' }),
  physicalRow(SESSION_ACTIVE_CYCLE_ID, [SESSION_ACTIVE_PREVIOUS_BINDING, SESSION_ACTIVE_NEXT_BINDING], 'macos', { group: 'application' }),
]
export const SESSION_PREVIOUS_PRESS = gesture('ArrowUp', { control: true })
export const SESSION_NEXT_PRESS = gesture('ArrowDown', { control: true })
export const SESSION_ACTIVE_PREVIOUS_PRESS = gesture('ArrowUp', { control: true, alt: true })
export const SESSION_ACTIVE_NEXT_PRESS = gesture('ArrowDown', { control: true, alt: true })
export const SESSION_PREVIOUS_MAC_PRESS = gesture('ArrowUp', { meta: true })
export const SESSION_NEXT_MAC_PRESS = gesture('ArrowDown', { meta: true })
export const SESSION_ACTIVE_PREVIOUS_MAC_PRESS = gesture('ArrowUp', { meta: true, alt: true })
export const SESSION_ACTIVE_NEXT_MAC_PRESS = gesture('ArrowDown', { meta: true, alt: true })

/** 内置"展开/折叠右侧栏"命令 id,展开补位跟随它的有效行。 */
export const SIDEBAR_TOGGLE_ID = 'sidebar.right.toggle'
/** Web 上的默认绑定:primary+shift+B(Windows/Linux 的 primary 是 control)。 */
export const SIDEBAR_TOGGLE_BINDING = { code: 'KeyB', modifiers: ['control', 'shift'] }
export const SIDEBAR_TOGGLE_PRESS = gesture('KeyB', { control: true, shift: true })

/** 内置"新建会话"命令 id:Web 上的默认键位就是 primary+alt+N(桌面端是 primary+N)。 */
export const SESSION_NEW_ID = 'session.new'
/** Web/Windows 的默认绑定:`Ctrl+Alt+N`(上游没有声明 `web:linux` 默认值)。 */
export const SESSION_NEW_BINDING = { code: 'KeyN', modifiers: ['control', 'alt'] }
/** Web/macOS 的同一份默认绑定:`⌘⌥N`。 */
export const SESSION_NEW_MAC_BINDING = { code: 'KeyN', modifiers: ['alt', 'meta'] }
export const SESSION_NEW_PRESS = gesture('KeyN', { control: true, alt: true })
export const SESSION_NEW_MAC_PRESS = gesture('KeyN', { meta: true, alt: true })
/** 生效目录里的 `session.new` 行(Windows/Linux 口径)。 */
export const SESSION_NEW_ROWS = [row(SESSION_NEW_ID, SESSION_NEW_BINDING)]
/** 同一行的 macOS 口径。 */
export const SESSION_NEW_MAC_ROWS = [row(SESSION_NEW_ID, SESSION_NEW_MAC_BINDING)]

/** 本插件挂载的"聚焦右边栏"固定行 id。 */
export const FOCUS_PAGE_ID = 'dsh-keyboard-bridge.focus-page'
/** 插件声明的逻辑组合(`primary+alt+K`):macOS 落成 `⌘⌥K`,Windows 落成 `Ctrl+Alt+K`。 */
export const FOCUS_PAGE_BINDING = { code: 'KeyK', modifiers: ['primary', 'alt'] }
/** 本插件自己挂载的固定行(Windows/Linux 口径)。 */
export const FOCUS_PAGE_FIXED_ROWS = [
  physicalRow(FOCUS_PAGE_ID, [FOCUS_PAGE_BINDING], 'windows', { group: 'application' }),
]
/** 同一行的 macOS 口径:注册表把 `primary` 落成 `meta`,即 `⌘⌥K`。 */
export const FOCUS_PAGE_MAC_FIXED_ROWS = [
  physicalRow(FOCUS_PAGE_ID, [FOCUS_PAGE_BINDING], 'macos', { group: 'application' }),
]
export const FOCUS_PAGE_PRESS = gesture('KeyK', { control: true, alt: true })
export const FOCUS_PAGE_MAC_PRESS = gesture('KeyK', { meta: true, alt: true })

/**
 * 一个真正空闲的组合(`Ctrl+Alt+U` / `⌘⌥U`):本插件与内置命令都没有占用。
 * 让位类用例改用它,以免与"聚焦右边栏"的 `primary+alt+K` 或"打开变更页"的
 * `primary+alt+Y` 撞车。
 */
export const UNUSED_PRESS = gesture('KeyU', { control: true, alt: true })

export class FakeNode {
  constructor(tag = 'div', attrs = []) {
    this.tag = tag
    this.attrs = new Set(attrs)
    this.parent = null
    this.children = []
  }
  append(child) {
    child.parent = this
    this.children.push(child)
    return child
  }
  /** 真实 DOM 的读数名:本插件的分组归属按 `parentElement` 上溯。 */
  get parentElement() {
    return this.parent
  }
  closest(selector) {
    for (let node = this; node !== null; node = node.parent) {
      for (const part of selector.split(',')) {
        if (matchesSelector(node, part.trim())) return node
      }
    }
    return null
  }
  contains(other) {
    for (let node = other; node !== null && node !== undefined; node = node.parent) {
      if (node === this) return true
    }
    return false
  }
}
/**
 * 选择器匹配:支持 `[attr]` / `[attr="value"]`(可多个连续谓词,如
 * `[role="dialog"][aria-modal="true"]`) / `.class` / 裸标签名。
 * `.class` 按 `getAttribute('class')` 的空白分词匹配;`FakeNode` 没有该读数,
 * 故 `.class` 与带值谓词对它恒假。
 */
function matchesSelector(node, selector) {
  if (selector.startsWith('.')) {
    const className = node.getAttribute?.('class') ?? ''
    return className.split(/\s+/).includes(selector.slice(1))
  }
  const groups = [...selector.matchAll(/\[([a-zA-Z-]+)(?:="([^"]*)")?\]/g)]
  if (groups.length > 0) {
    // 连续多个 [attr] 谓词须全部匹配;一旦出现括号外内容(如标签前缀),回落为标签名比较。
    if (groups.map((group) => group[0]).join('') !== selector.replace(/\s/g, '')) return node.tag === selector
    return groups.every(([, name, value]) => {
      if (value === undefined) return node.attrs.has(name) || node.values?.has(name) === true
      return node.getAttribute?.(name) === value
    })
  }
  return node.tag === selector
}

export const domBody = new FakeNode('body')
export const domSession = domBody.append(new FakeNode('div', ['data-conversation-session']))
export const domRegion = domSession.append(new FakeNode('div', ['data-conversation-region']))
export const domComposer = domRegion.append(new FakeNode('textarea'))
export const domApproval = domRegion.append(new FakeNode('div', ['data-approval-key']))
export const domFrame = domRegion.append(new FakeNode('iframe'))
export const domInert = domRegion.append(new FakeNode('div', ['inert']))
export const domLooseRegion = domBody.append(new FakeNode('div', ['data-conversation-region']))

/** 提问卡片的请求键(测试里发的待答提问与卡片标记必须同名)。 */
export const QUESTION_KEY = 'question:s1:call-1'
/** Plan-review 卡片的请求键(与提问卡片同形,只是换一个根标记)。 */
export const PLAN_REVIEW_KEY = 'question:s1:call-2'

/**
 * 值感知的假元素:属性带值,同时保留 `FakeNode` 的 `attrs` 存在性匹配;并支持
 * `data-dsh-automatic-focus` 标记所需的真实属性写入与 `blur` / `keydown` 监听。
 */
export class FakeElement extends FakeNode {
  constructor(tag = 'div', attributes = {}) {
    super(tag)
    this.values = new Map()
    for (const [name, value] of Object.entries(attributes)) {
      this.attrs.add(name)
      this.values.set(name, value)
    }
    this.focusCount = 0
    this.lastFocusOptions = undefined
    this.listeners = new Map()
    /** 页签文案:视图切换只把它当诊断信息,测试按需赋值。 */
    this.text = ''
    /** `click()` 调用次数:视图切换就是点页签按钮。 */
    this.clickCount = 0
  }
  /** 与真实 DOM 同义:自身文字加上所有后代的文字。 */
  get textContent() {
    return this.text + this.children.map((child) => child.textContent ?? '').join('')
  }
  set textContent(value) {
    this.text = String(value)
  }
  click() {
    this.clickCount += 1
  }
  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? new Set()
    listeners.add(listener)
    this.listeners.set(type, listeners)
  }
  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener)
  }
  /** 手动派发一个合成事件给本元素的监听(测试用;不做冒泡)。 */
  dispatch(type, event = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }
  /** 与真实 DOM 同名:把事件派发给本元素的监听(测试用;不冒泡,始终返回 true)。 */
  dispatchEvent(event) {
    this.dispatch(event?.type ?? '', event)
    return true
  }
  listenerCount(type) {
    return this.listeners.get(type)?.size ?? 0
  }
  getAttribute(name) {
    return this.values.has(name) ? this.values.get(name) : null
  }
  hasAttribute(name) {
    return this.values.has(name)
  }
  setAttribute(name, value) {
    this.attrs.add(name)
    this.values.set(name, value)
  }
  removeAttribute(name) {
    this.attrs.delete(name)
    this.values.delete(name)
  }
  querySelectorAll(selector) {
    const found = []
    const parts = selector.split(',').map((part) => part.trim())
    const walk = (node) => {
      for (const child of node.children) {
        if (parts.some((part) => matchesSelector(child, part))) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null
  }
  focus(options) {
    this.focusCount += 1
    this.lastFocusOptions = options
  }
}

/** 提问卡片根 + 它的自定义答案文本域(焦点常落在文本域里)。 */
export const domQuestionCard = domRegion.append(new FakeElement('div', { 'data-question-key': QUESTION_KEY }))
export const domQuestionField = domQuestionCard.append(new FakeElement('textarea'))
/** Plan-review 卡片根 + 它的一个动作按钮(与提问卡片同形,换根标记)。 */
export const domPlanReviewCard = domRegion.append(new FakeElement('div', { 'data-plan-review-key': PLAN_REVIEW_KEY }))
export const domPlanReviewButton = domPlanReviewCard.append(new FakeElement('button'))
/** 没有 `getAttribute` 的裸卡片根:属性存在性匹配命中,值比较无从谈起。 */
export const domBareQuestionCard = domRegion.append(new FakeNode('div', ['data-question-key']))

/** 假 document:只实现本插件用到的三个读数(根级选择查询 + 当前焦点)。 */
export function fakeDocument({ root, activeElement = null } = {}) {
  return {
    activeElement,
    querySelectorAll(selector) {
      return root === undefined ? [] : root.querySelectorAll(selector)
    },
    querySelector(selector) {
      const found = root === undefined ? [] : root.querySelectorAll(selector)
      return found[0] ?? null
    },
  }
}

/**
 * 假 window:登记捕获 / 冒泡阶段的任意事件监听,`emit` 按事件类型和 phase 调用对应那批。
 * 翻页补偿除 keydown 外还要监听 wheel / touchstart / pointerdown 来取消动画。
 */
export function fakeWindow() {
  const listeners = new Set()
  const capture = (options) => options === true || (typeof options === 'object' && options !== null && options.capture === true)
  return {
    listeners,
    addEventListener(type, listener, options) {
      listeners.add({ type, listener, atCapture: capture(options) })
    },
    removeEventListener(type, listener) {
      for (const entry of [...listeners]) {
        if (entry.type === type && entry.listener === listener) listeners.delete(entry)
      }
    },
    emit(event, phase = 'capture') {
      this.emitType(event?.type ?? 'keydown', event, phase)
    },
    /** 派发一个指定类型的事件;没有 `type` 字段的假事件也能走这里。 */
    emitType(type, event = {}, phase = 'capture') {
      for (const entry of [...listeners]) {
        if (entry.type === type && entry.atCapture === (phase === 'capture')) entry.listener(event)
      }
    },
  }
}

/**
 * 置入假 document / 假 window(捕获监听就装在上面),用完 `restore()` 还原。
 *
 * 捕获路径的测试都要先装 DOM 再装配插件 —— 桥接是在装配那一刻往 `window` 上挂监听的。
 * @param root - 充当 document 根的假元素(模态、侧栏树等锚点都挂在它下面)。
 * @param activeElement - `document.activeElement` 的假值。
 */
export function withWindowDom({ root, activeElement = null } = {}) {
  const window = fakeWindow()
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  globalThis.document = fakeDocument({ root, activeElement })
  globalThis.window = window
  return {
    window,
    restore() {
      if (previousDocument === undefined) delete globalThis.document
      else globalThis.document = previousDocument
      if (previousWindow === undefined) delete globalThis.window
      else globalThis.window = previousWindow
    },
  }
}

/**
 * 假键盘事件:记录 preventDefault / stopPropagation 的调用次数,
 * `composedPath` 返回测试给的元素链。
 */
export function fakeKeyEvent({
  path = [],
  type = 'keydown',
  code = '',
  key = code,
  ctrlKey = false,
  altKey = false,
  shiftKey = false,
  metaKey = false,
  repeat = false,
  isComposing = false,
  keyCode = 0,
  altGraph = false,
} = {}) {
  const event = {
    type,
    code,
    key,
    ctrlKey,
    altKey,
    shiftKey,
    metaKey,
    repeat,
    isComposing,
    keyCode,
    getModifierState: (state) => state === 'AltGraph' ? altGraph : false,
    prevented: 0,
    stopped: 0,
    immediateStopped: 0,
    composedPath: () => path,
    preventDefault() {
      event.prevented += 1
    },
    stopPropagation() {
      event.stopped += 1
    },
    stopImmediatePropagation() {
      event.stopped += 1
      event.immediateStopped += 1
    },
  }
  return event
}

export function fakeShortcuts({ runtime = 'web', platform = 'windows', rows = [], fixedRows = [], stopSequenceMs = 500 } = {}) {
  const listeners = new Set()
  // 固定行表按平台规范化,与注册表 `registerFixed` 的读数一致。
  const normalizeRow = (row) => ({
    ...row,
    bindings: row.bindings.map((binding) => normalizeBinding(binding, platform)),
  })
  const fixed = fixedRows.map(normalizeRow)
  const registrations = new Map()
  const invocations = []
  return {
    runtime,
    platform,
    stopSequenceMs,
    catalog: { getSnapshot: () => rows },
    fixedCatalog: { getSnapshot: () => fixed },
    // 合并后的固定键组要调官方命令注册表；记录调用，便于断言"只转交、不复制动作"。
    invocations,
    registry: {
      invoke(id, context) {
        invocations.push({ id, context })
      },
    },
    observeFixedInput(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    registerFixed(command) {
      if (registrations.has(command.id)) return () => {}
      const entry = {
        id: command.id,
        label: command.label(),
        keys: command.keys,
        group: command.group,
        bindings: command.bindings.map((binding) => normalizeBinding(binding, platform)),
      }
      registrations.set(command.id, entry)
      fixed.push(entry)
      return () => {
        if (registrations.get(command.id) !== entry) return
        registrations.delete(command.id)
        const index = fixed.indexOf(entry)
        if (index >= 0) fixed.splice(index, 1)
      }
    },
    emit(input) {
      for (const listener of [...listeners]) listener(input)
    },
    listenerCount: () => listeners.size,
  }
}

export function fakeSidebar() {
  const sidebar = {
    focused: undefined,
    command: undefined,
    expanded: true,
    current: true,
    closeable: true,
    calls: [],
    // "聚焦右边栏"桥要读的屏幕会话;没有会话的默认面 —— 该键在缺会话时不动作。
    mounted: { getSnapshot: () => undefined },
    focusedTarget: () => sidebar.focused,
    // 复刻官方 `commandTarget`:焦点已在面板内直接返回;焦点在侧栏容器内(陈旧标记)时不回退
    // 到活动 pane;其余情形回退到活动 dock pane。
    commandTarget: (element) => (sidebar.focused !== undefined || element?.closest?.('[data-sidebar-right-session]') ? sidebar.focused : sidebar.command),
    isExpanded: () => sidebar.expanded,
    // 全屏关栏桥用的折叠动作:记录每一次调用(与面板自带的折叠按钮同一条服务动词)。
    toggleExpanded: () => {
      sidebar.calls.push(['toggleExpanded'])
    },
    isTargetCurrent: () => sidebar.current,
    toggleFullscreen: (target) => sidebar.calls.push(['fullscreen', target]),
    split: (paneId) => {
      sidebar.calls.push(['split', paneId])
      return 'new-pane'
    },
    canCloseTarget: () => sidebar.closeable,
    closeTarget: (target) => {
      sidebar.calls.push(['close', target])
      return 'closed'
    },
  }
  return sidebar
}

/**
 * 页面循环桥用的侧栏假面:`mounted` / `tabsIn` / `active` / `isExpanded` / `focus`。
 * `list` 是按记录顺序的页面 id,`active` 是当前页;`null` 表示"没有当前页 / 没有会话"。
 * `isExpanded()` 读可变字段 `expanded`。
 */
export function fakePageSidebar({ list = ['t1', 't2', 't3'], active = 't1', expanded = true, mounted = 's1' } = {}) {
  const mountedId = mounted === null ? undefined : mounted
  const activeId = active === null ? undefined : active
  const sidebar = {
    mounted: { getSnapshot: () => mountedId },
    expanded,
    isExpanded: () => sidebar.expanded,
    tabsIn: (sessionId) => (sessionId !== mountedId ? [] : list.map((id) => ({ id }))),
    active: () => (activeId === undefined ? undefined : { id: activeId }),
    focusCalls: [],
    focus(tabId) {
      sidebar.focusCalls.push(tabId)
    },
  }
  return sidebar
}

/**
 * 会话导航假面:上游 `UiWorkspace` 的公开面里本插件要用的两个动词 ——
 * `openSession` 记录每一次切换(`opened` 就是调用顺序),`startSession` 记录每一次
 * 「新建会话」(`started` 里是那一次调用带的工作区参数,省略参数时是 undefined)。
 */
export function fakeSessionNavigation() {
  const navigation = {
    opened: [],
    started: [],
    openSession(target) {
      navigation.opened.push(target)
    },
    startSession(workspaceId) {
      navigation.started.push(workspaceId)
    },
  }
  return navigation
}

/** 会话状态表:按 id → 部分状态构造(未给的字段取假值),供活跃判定读取。 */
export function statusTable(entries = {}) {
  return new Map(Object.entries(entries).map(([id, status]) => [id, {
    running: false,
    pendingInteraction: undefined,
    completionUnread: false,
    ...status,
  }]))
}

/**
 * 一段侧栏工作区浏览器的假 DOM:外层是 `role="tree"` 的列表,里面一个分组一层容器。
 *
 * 容器里的顺序与官方渲染一致:自己的分组行 →(嵌套子分组)→ 自己名下的会话行 →
 *(「展开更多」行);分组行与会话行外面都包着一层 HoverCard 的 `span`,所以本插件
 * 按「最近的 div 祖先」找分组容器。
 *
 * @param groups - `[{ key, sessions?, children?, overflow?, archived? }]`;
 *   `key` 为 `''` 表示「未分组」桶,`archived` 里的会话行带官方那个「不可打开」标记。
 */
export function sidebarTree(groups = []) {
  const tree = new FakeElement('div', { role: 'tree' })
  for (const group of groups) tree.append(sidebarGroup(group))
  return tree
}

/** 一个分组容器;`hoverRow` 复刻官方那层 HoverCard 包装。 */
function sidebarGroup({ key, sessions = [], children = [], overflow = false, archived = [] }) {
  const section = new FakeElement('div')
  section.append(hoverRow(`workspace:${key}`))
  if (children.length > 0) {
    const nested = section.append(new FakeElement('div', { role: 'group' }))
    for (const child of children) nested.append(sidebarGroup(child))
  }
  for (const id of sessions) {
    const attributes = { 'data-row-key': `session:${id}` }
    if (archived.includes(id)) attributes['aria-description'] = 'Archived sessions cannot be opened.'
    section.append(hoverRow(undefined, attributes))
  }
  if (overflow) section.append(new FakeElement('button', { 'data-row-key': `overflow:${key}` }))
  return section
}

/** 官方给每个行外面包一层 HoverCard 的 `span`;行本身是它唯一的锚点子节点。 */
function hoverRow(rowKey, attributes = {}) {
  const wrapper = new FakeElement('span')
  wrapper.append(new FakeElement('div', rowKey === undefined ? attributes : { 'data-row-key': rowKey, ...attributes }))
  return wrapper
}

export function fakeSessions({ summary = {}, bindingSnapshot = {}, scope, projections = {} } = {}) {
  const binding = {
    session: {
      getSnapshot: () => ({
        running: true,
        removed: false,
        subagent: null,
        ...bindingSnapshot,
      }),
    },
  }
  const projectionsBySession = Object.fromEntries(
    Object.entries(projections).map(([id, values]) => [id, { values, state: 'idle', error: null }]),
  )
  const sessions = {
    list: {
      getSnapshot: () => ({
        ids: Object.keys(summary),
        byId: summary,
        phase: 'ready',
        projectionsBySession,
      }),
    },
    binding: (id) => (summary[id] === undefined ? undefined : binding),
    scope: (id) => (scope === undefined ? undefined : scope(id)),
    bindingObject: binding,
  }
  return sessions
}

export function session(id, { mainView = 1, running = true } = {}) {
  return { id, running, retainedBy: mainView > 0 ? { mainView } : {} }
}

/** 一个可作答的审批(与 `PendingApproval` 同形):记录每次决定,可注入失败。 */
export function approvalPending({ key = 'approval:1', kind = 'approval', answerable = true, onAnswer } = {}) {
  const pending = {
    key,
    kind,
    answerable,
    answers: [],
    answer(outcome) {
      pending.answers.push(outcome)
      return onAnswer === undefined ? Promise.resolve() : onAnswer(outcome)
    },
  }
  return pending
}

/**
 * 一个可关闭的待答提问(与 `PendingQuestion` 的公开面同形):记录每次关闭,可注入失败;
 * `kind`(`question` / `plan-review`)与 `dismiss()` 决定它是否可关。
 */
export function questionPending({ key = QUESTION_KEY, kind = 'question', onDismiss } = {}) {
  const pending = {
    key,
    kind,
    dismissals: 0,
    dismiss() {
      pending.dismissals += 1
      return onDismiss === undefined ? Promise.resolve() : onDismiss()
    },
  }
  return pending
}

/**
 * 一个可批准的计划评审(与 `PendingQuestion` 的 plan-review 面同形):带题目、选项、
 * 作答答案与卡片状态;`channel` 决定作答后要不要收掉面板(waterfall / rpc / none)。
 */
export function planReviewPending({ key = PLAN_REVIEW_KEY, channel = 'waterfall', label = 'Approve', onAnswer, onDismiss } = {}) {
  const pending = {
    key,
    kind: 'plan-review',
    dismissals: 0,
    answers: [],
    questions: [{
      id: 'plan-review',
      header: 'Plan review',
      question: 'Approve this plan and leave plan mode?',
      detail: '# 计划\n\n先做第一步。',
      options: [{ label }, { label: 'Keep planning' }],
      intent: { kind: 'plan-review', approve: label, callId: 'call-plan' },
    }],
    snapshot() {
      return { state: 'open', waitState: 'counting', countdown: undefined, channel, closed: false }
    },
    answer(answer) {
      pending.answers.push(answer)
      return onAnswer === undefined ? Promise.resolve() : onAnswer(answer)
    },
    dismiss() {
      pending.dismissals += 1
      return onDismiss === undefined ? Promise.resolve() : onDismiss()
    },
  }
  return pending
}

/** 待答交互发布者:状态表按引用读取,测试可随时改写。 */
export function fakeUiSession({ status = new Map() } = {}) {
  return { sessionStatus: { getSnapshot: () => status } }
}

/** 把一条待答交互发布给某个会话的状态表。 */
export function statusWith(sessionId, pendingInteraction) {
  return new Map([[sessionId, { running: true, pendingInteraction, completionUnread: false }]])
}

export class FakeCtx {
  constructor(services) {
    this.services = services
    this.effects = []
    /** 依赖未就绪的注入:复刻 Cordis 的「等」,而不是直接放弃。 */
    this.pending = []
  }
  /**
   * 按服务名取值。子服务名带点(如 `uiSession.sessionStatus`),与 Cordis 一样沿路径解析:
   * 这个服务由 ui-session-status 包挂在父服务下,测试里只放父服务就够。
   */
  lookup(name) {
    if (this.services[name] !== undefined) return this.services[name]
    if (!name.includes(".")) return undefined
    let value = this.services
    for (const part of name.split(".")) {
      if (value === null || value === undefined) return undefined
      value = value[part]
    }
    return value
  }
  get(name) {
    return this.lookup(name)
  }
  /** 新增一项服务,并按 Cordis 的语义重试等待中的注入。 */
  provide(name, value) {
    this.services[name] = value
    const waiting = this.pending
    this.pending = []
    for (const entry of waiting) this.inject(entry.deps, entry.callback)
  }
  /** 顶层 effect：与本插件 client.apply 里 installCollapseSeal 的用法一致。 */
  effect(execute, label) {
    const dispose = execute()
    this.effects.push({ label, dispose })
    return { dispose }
  }
  inject(deps, callback) {
    if (deps.some((name) => this.lookup(name) === undefined)) {
      // 服务缺席时 Cordis 让这段逻辑停在等待中,服务到齐后再跑(见 provide)。
      this.pending.push({ deps, callback })
      return undefined
    }
    const scope = {
      get: (name) => this.services[name],
      effect: (execute, label) => {
        const dispose = execute()
        this.effects.push({ label, dispose })
        return { dispose }
      },
    }
    for (const [key, value] of Object.entries(this.services)) scope[key] = value
    callback(scope)
    return scope
  }
}

/** 装配一次性完整场景,返回各部件与已注册的固定输入监听。 */
export function harness({
  runtime = 'web',
  platform = 'windows',
  rows = [
    row('pane.fullscreen.toggle', FULLSCREEN_BINDING),
    row('pane.split', SPLIT_BINDING),
  ],
  fixedRows = APPROVAL_FIXED_ROWS,
  summary = { s1: session('s1') },
  bindingSnapshot = {},
  projections = {},
  sidebar = fakeSidebar(),
  conversation = { cancel: () => Promise.resolve() },
  uiSession = fakeUiSession(),
  navigation = fakeSessionNavigation(),
  withSidebar = true,
  withSessions = true,
  withUiSession = true,
  withUiWorkspace = true,
} = {}) {
  const shortcuts = fakeShortcuts({ runtime, platform, rows, fixedRows })
  const sessions = fakeSessions({ summary, bindingSnapshot, projections, scope: () => ({ get: (name) => (name === 'conversation' ? conversation ?? undefined : undefined) }) })
  const services = { shortcuts }
  if (withSidebar) services.sidebarRight = sidebar
  if (withSessions) services.sessions = sessions
  if (withUiSession) services.uiSession = uiSession
  if (withUiWorkspace) services.uiWorkspace = navigation
  const ctx = new FakeCtx(services)
  // 关栏宽限是模块级状态：每个新场景从干净的状态开始，避免跨场景串味。
  resetFullscreenDismissed()
  const warnings = captureWarnings(() => applyPlugin(ctx))
  return { ctx, shortcuts, sessions, sidebar, conversation, uiSession, navigation, warnings }
}

export { applyPlugin }
