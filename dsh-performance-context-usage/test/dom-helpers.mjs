/**
 * dsh-performance-context-usage 的假 DOM 装置：元素树、document、MutationObserver、样式容器与捕获监听。
 *
 * 只实现设置行锁定 UI 与产物装配测试用到的选择器子集：逗号分组、可选标签前缀、
 * 若干 `[attr]` / `[attr="value"]` 谓词，以及 `tag[attr]`。不实现后代 / 子代组合器。
 */

/** 只支持本测试使用的选择器子集。 */
function matchesSelector(element, selector) {
  const part = selector.trim()
  if (part === '') return false
  if (part.startsWith('.')) {
    const className = element.getAttribute?.('class') ?? ''
    return className.split(/\s+/).includes(part.slice(1))
  }
  const tag = /^([a-zA-Z][\w-]*)/.exec(part)?.[1] ?? null
  if (tag !== null && element.tag !== tag) return false
  const predicates = [...part.matchAll(/\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/g)]
  if (predicates.length === 0) return tag !== null && element.tag === tag
  return predicates.every(([, name, value]) => {
    if (!element.hasAttribute(name)) return false
    return value === undefined || element.getAttribute(name) === value
  })
}

/** 假元素：属性、子树、点击与焦点计数。 */
export class FakeElement {
  constructor(tag = 'div', attributes = {}) {
    this.tag = tag
    this.parent = null
    this.children = []
    this.attrs = new Map(Object.entries(attributes))
    this.dataset = {}
    this.textContent = ''
    this.clicks = 0
    this.focusCount = 0
    this.removed = false
  }

  append(child) {
    child.parent = this
    this.children.push(child)
    return child
  }

  remove() {
    this.removed = true
    if (this.parent === null) return
    if (Array.isArray(this.parent.children)) {
      this.parent.children = this.parent.children.filter((child) => child !== this)
    }
    // 样式容器（假 document.head）用 `nodes` 记录子节点：remove() 也要把它摘掉。
    if (Array.isArray(this.parent.nodes)) {
      this.parent.nodes = this.parent.nodes.filter((child) => child !== this)
    }
  }

  getAttribute(name) {
    return this.attrs.has(name) ? this.attrs.get(name) : null
  }

  hasAttribute(name) {
    return this.attrs.has(name)
  }

  setAttribute(name, value) {
    this.attrs.set(name, String(value))
  }

  removeAttribute(name) {
    this.attrs.delete(name)
  }

  closest(selector) {
    for (let node = this; node !== null; node = node.parent) {
      for (const part of selector.split(',')) {
        if (matchesSelector(node, part)) return node
      }
    }
    return null
  }

  querySelectorAll(selector) {
    const parts = selector.split(',').map((part) => part.trim())
    const found = []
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

  click() {
    this.clicks += 1
    this.onClick?.(this)
  }

  focus() {
    this.focusCount += 1
  }
}

/** 记录 MutationObserver 的假实现。 */
export class FakeObserver {
  static instances = []

  constructor(callback) {
    this.callback = callback
    this.observed = []
    this.disconnected = false
    FakeObserver.instances.push(this)
  }

  observe(target, options) {
    this.observed.push({ target, options })
  }

  disconnect() {
    this.disconnected = true
  }

  emit() {
    this.callback([])
  }

  static last() {
    return FakeObserver.instances[FakeObserver.instances.length - 1]
  }

  static reset() {
    FakeObserver.instances = []
  }
}

/** 假 document：根树、样式容器（同时支持 appendChild 与 append）、捕获监听与可选 observer。 */
export class FakeDocument {
  constructor({ root = new FakeElement('html'), withObserver = false } = {}) {
    this.documentElement = root
    this.head = {
      nodes: [],
      append: (node) => {
        this.head.nodes.push(node)
        node.parent = this.head
      },
      appendChild: (node) => {
        this.head.nodes.push(node)
        node.parent = this.head
        return node
      },
      removeChild: (node) => {
        this.head.nodes = this.head.nodes.filter((item) => item !== node)
        node.parent = null
      },
    }
    this.listeners = []
    this.defaultView = withObserver ? { MutationObserver: FakeObserver } : {}
  }

  createElement(tag) {
    return new FakeElement(tag)
  }

  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector)
  }

  querySelector(selector) {
    return this.documentElement.querySelector(selector)
  }

  addEventListener(type, listener, capture) {
    this.listeners.push({ type, listener, capture })
  }

  removeEventListener(type, listener, capture) {
    this.listeners = this.listeners.filter((item) => item.type !== type || item.listener !== listener || item.capture !== capture)
  }

  /** 只派发给捕获阶段监听。 */
  dispatch(type, event) {
    for (const item of this.listeners) {
      if (item.type === type && item.capture === true) item.listener(event)
    }
  }
}
