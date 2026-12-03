/**
 * dsh-jobs-steady-rows 测试的共享装置：断言、失败计数、最小替身（DOM / 帧 / observer / 时钟）。
 *
 * 跑全部请用 `node test/run-all.mjs`（或 pnpm test）。依赖 Node 22+ 的 Type Stripping 直接
 * import `.ts`。
 *
 * 替身只实现本插件真正用到的那点能力：`querySelector` / `querySelectorAll` / `closest` /
 * `getBoundingClientRect` / `scrollTop` / 帧队列 / MutationObserver / 捕获层 scroll。不装 jsdom，
 * 也不模拟 React——测试关心的是「拿到这几个数之后做什么」，不是上游怎么渲染。
 *
 * 选择器只支持本插件用到的写法：`tag`、`[attr]`、`[attr="value"]`、`tag[attr]`。
 */
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/** 本插件的包根目录（测试文件在 test/ 下，所以是上一级）。 */
export const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0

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

/** 打印本文件的结论并设置退出码。每个测试文件末尾调用一次。 */
export function finish() {
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exitCode = failures === 0 ? 0 : 1
}

const SELECTOR = /^([a-z0-9]*)(?:\[([a-zA-Z-]+)(?:="([^"]*)")?\])?$/

/** 极简选择器匹配：`tag`、`[attr]`、`tag[attr]`、`[attr="value"]`、`tag[attr="value"]`。 */
export function matchesSelector(element, selector) {
  const parsed = SELECTOR.exec(selector)
  if (parsed === null) throw new Error(`测试替身不支持的选择器：${selector}`)
  const [, tag = '', attribute, expected] = parsed
  if (tag !== '' && element.tag !== tag) return false
  if (attribute === undefined) return true
  const value = element.getAttribute(attribute)
  if (value === null) return false
  return expected === undefined || value === expected
}

/**
 * 最小元素替身。
 *
 * `rect.top` 记的是「滚动口 scrollTop = 0 时」它在内容里的位置；祖先滚动口滚过多少，
 * `getBoundingClientRect().top` 就上移多少——不这样算，写完 `scrollTop` 再量只会得到「没变」，
 * 补偿永远测不出来。`scrollTop` 按 `scrollHeight - clientHeight` 夹逼，与浏览器一致。
 *
 * @param {object} [options]
 * @param {string} [options.tag] 标签名
 * @param {Record<string, string>} [options.attributes] 初始属性
 * @param {{ top?: number, height?: number }} [options.rect] 内容里的位置与高度
 * @param {{ scrollTop?: number, clientHeight?: number, scrollHeight?: number }} [options.scroll] 滚动口参数
 */
export function fakeElement({ tag = 'div', attributes = {}, rect = {}, scroll = {} } = {}) {
  const queried = new Map()
  const listed = new Map()
  const el = {
    tag,
    parentElement: null,
    attributes: { ...attributes },
    rect: { top: rect.top ?? 0, height: rect.height ?? 0 },
    scroll: {
      scrollTop: scroll.scrollTop ?? 0,
      clientHeight: scroll.clientHeight ?? 0,
      scrollHeight: scroll.scrollHeight ?? 0,
    },
    get clientHeight() { return el.scroll.clientHeight },
    get scrollHeight() { return el.scroll.scrollHeight },
    get scrollTop() { return el.scroll.scrollTop },
    set scrollTop(value) {
      const max = Math.max(0, el.scroll.scrollHeight - el.scroll.clientHeight)
      el.scroll.scrollTop = Math.min(Math.max(0, value), max)
    },
    getAttribute(name) { return name in el.attributes ? el.attributes[name] : null },
    setAttribute(name, value) { el.attributes[name] = String(value) },
    getBoundingClientRect() {
      let scrolled = 0
      let current = el.parentElement
      while (current !== null) {
        scrolled += current.scrollTop ?? 0
        current = current.parentElement
      }
      const top = el.rect.top - scrolled
      return { top, bottom: top + el.rect.height, height: el.rect.height }
    },
    querySelector(selector) { return queried.get(selector) ?? null },
    querySelectorAll(selector) { return listed.get(selector) ?? [] },
    closest(selector) {
      let current = el
      while (current !== null) {
        if (matchesSelector(current, selector)) return current
        current = current.parentElement ?? null
      }
      return null
    },
    /**
     * 挂一个按选择器可查的子元素（同时回填 parentElement）。
     * @param {string} selector 查询用的选择器
     * @param {any} child 子元素替身
     */
    attach(selector, child) {
      queried.set(selector, child)
      child.parentElement = el
      return child
    },
    /**
     * 登记一组按选择器可查的元素（不改 parentElement：它们可能挂在更深的层级上）。
     * @param {string} selector 查询用的选择器
     * @param {any[]} children 元素替身
     */
    register(selector, children) {
      listed.set(selector, children)
      return children
    },
    /**
     * 只挂父子关系（`closest` 用），不登记查询表。
     * @param {any} child 子元素替身
     */
    chain(child) {
      child.parentElement = el
      return child
    },
  }
  return el
}

/**
 * 最小 document 替身：`querySelector` 查登记表，`scroll` 监听可注入、可手动触发。
 * @param {Record<string, any>} entries 选择器 → 元素
 */
export function fakeDocument(entries = {}) {
  const queries = new Map(Object.entries(entries))
  const scrollListeners = new Set()
  return {
    body: { tag: 'body' },
    querySelector(selector) { return queries.get(selector) ?? null },
    addEventListener(type, listener) {
      if (type === 'scroll') scrollListeners.add(listener)
    },
    removeEventListener(type, listener) {
      if (type === 'scroll') scrollListeners.delete(listener)
    },
    /** 触发一次捕获层 scroll（`target` 是真正滚动的那个元素）。 */
    emitScroll(target) {
      for (const listener of [...scrollListeners]) listener({ target })
    },
    /** 当前登记的 scroll 监听数（卸载测试用）。 */
    scrollListenerCount() { return scrollListeners.size },
  }
}

/** 帧队列替身：`flush()` 把排着的帧全部执行一次。 */
export function fakeFrames() {
  let queue = new Map()
  let nextHandle = 1
  return {
    requestFrame(callback) {
      const handle = nextHandle
      nextHandle += 1
      queue.set(handle, callback)
      return handle
    },
    cancelFrame(handle) { queue.delete(handle) },
    /** 执行当前排队的帧；回调里再排的帧留到下一次 flush。 */
    flush() {
      const pending = [...queue.values()]
      queue = new Map()
      for (const callback of pending) callback()
    },
    /** 当前排队帧数。 */
    pending() { return queue.size },
  }
}

/** `MutationObserver` 替身：记录 observe / disconnect，可手动 fire。 */
export function fakeObserver() {
  const observer = {
    callback: null,
    observed: null,
    disconnected: false,
    observe(target, options) {
      observer.observed = { target, options }
    },
    disconnect() { observer.disconnected = true },
    /** 手动投递一批 mutation 记录。 */
    fire(records = []) {
      if (observer.callback === null) throw new Error('observer 还没有安装回调')
      observer.callback(records)
    },
  }
  return observer
}

/**
 * 可推进的假时钟 + 定时器：`schedule` 收到的回调由 `advance()` 或 `fireDue()` 触发。
 * @param {number} [start] 起始时刻（epoch ms）
 */
export function fakeClock(start = 1_000_000) {
  let now = start
  let nextId = 1
  const timers = new Map()
  const clock = {
    now: () => now,
    schedule(callback, delayMs) {
      const id = nextId
      nextId += 1
      timers.set(id, { at: now + Math.max(0, delayMs), callback })
      return () => { timers.delete(id) }
    },
    /** 推进时钟并触发所有到期定时器（按到期顺序）。 */
    advance(ms) {
      now += ms
      clock.fireDue()
    },
    /** 只触发已经到期的定时器。 */
    fireDue() {
      const due = [...timers.entries()]
        .filter(([, timer]) => timer.at <= now)
        .sort((left, right) => left[1].at - right[1].at)
      for (const [id, timer] of due) {
        timers.delete(id)
        timer.callback()
      }
    },
    /** 当前挂着的定时器数。 */
    pending() { return timers.size },
  }
  return clock
}
