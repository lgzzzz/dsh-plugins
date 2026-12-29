/**
 * dsh-activity-detail-reveal 测试的共享装置：断言、失败计数、最小 DOM 替身。
 *
 * 跑全部请用 `node test/run-all.mjs`（或 pnpm test）。依赖 Node 22+ 的 Type Stripping
 * 直接 import `.ts`。
 *
 * 替身只实现本插件真正用到的那点 DOM：`closest` / `querySelector` / `parentElement` /
 * `isConnected` / `getBoundingClientRect` / `style` / `scrollTop` / `clientTop`。不装 jsdom，
 * 也不模拟 React——测试关心的是「拿到这几个数之后做什么」，不是上游怎么渲染。
 *
 * 除了单个元素替身，{@link buildPanelScene} 还会搭一棵会**按内联 max-height 重排**的会话
 * 面板：内容被限制高度后，它自己的 `clientHeight` 变小、`scrollHeight` 保持自然高度，下面的
 * 任务行随之上移，面板的 `scrollHeight` 与滚动上限同步变化。这样测试才能从几何与日志上验证
 * 「底边固定 3px」「内容内滚动」「行不越过顶边」。
 *
 * 选择器只支持本插件用到的两种写法：`tag` 与 `tag[attr]`（可带 `="value"`）。`querySelector`
 * 按**完整选择器字符串**查调用方登记的表，`closest` 则逐级往上跑 `matches`。
 */
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

/** 本插件的包根目录（测试文件在 test/ 下，所以是上一级）。 */
export const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

let failures = 0

/** 已失败的断言数。 */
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

/** 打印本文件的结论并设置退出码。每个测试文件末尾调用一次。 */
export function finish() {
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exitCode = failures === 0 ? 0 : 1
}

const SELECTOR = /^([a-z0-9]*)(?:\[([a-zA-Z-]+)(?:="([^"]*)")?\])?$/

/**
 * 极简选择器匹配：`tag`、`[attr]`、`tag[attr]`、`tag[attr="value"]`。
 * @param {any} element 元素替身
 * @param {string} selector 选择器
 */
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
 * 滚动口的两条真实行为在这里也照做：`scrollTop` 按 `scrollHeight - clientHeight` 夹逼，
 * 祖先滚过多少，后代的 `getBoundingClientRect().top` 就上移多少。不照做的话「滚到位」永远
 * 判定不成立，校正循环也就测不出来。
 *
 * @param {object} [options]
 * @param {string} [options.tag] 标签名
 * @param {Record<string, string>} [options.attributes] 初始属性
 * @param {Record<string, any>} [options.children] 选择器 → 子元素
 * @param {object} [options.rect] `getBoundingClientRect()` 的返回值（滚动口 `scrollTop = 0` 时）
 * @param {object} [options.computed] 计算样式：`paddingTop` / `paddingBottom`
 * @param {object} [options.scroll] 滚动口：`scrollHeight` / `clientHeight` / `scrollTop`
 */
export function fakeElement({
  tag = 'div',
  attributes = {},
  children = {},
  rect = { top: 0, left: 0, width: 0, height: 0 },
  computed = {},
  scroll = {},
  onStyleChange = undefined,
} = {}) {
  const styleValues = new Map()
  const element = {
    tag,
    children,
    parentElement: null,
    attributes: { ...attributes },
    isConnected: true,
    clientTop: 0,
    rect,
    computed,
    scrollHeight: scroll.scrollHeight ?? 0,
    clientHeight: scroll.clientHeight ?? 0,
    /** 未夹逼的 scrollTop，只给 getter 用。 */
    rawScrollTop: scroll.scrollTop ?? 0,
    get scrollTop() {
      const max = Math.max(0, element.scrollHeight - element.clientHeight)
      return Math.min(element.rawScrollTop, max)
    },
    set scrollTop(value) {
      const max = Math.max(0, element.scrollHeight - element.clientHeight)
      element.rawScrollTop = Math.min(Math.max(0, value), max)
    },
    /** 内联样式记录；`onStyleChange` 用来在样式改动后重排版。 */
    style: {
      setProperty(name, value) {
        styleValues.set(name, value)
        onStyleChange?.(element)
      },
      removeProperty(name) {
        styleValues.delete(name)
        onStyleChange?.(element)
      },
      getPropertyValue(name) { return styleValues.get(name) ?? '' },
      get size() { return styleValues.size },
    },
    /** 同级顺序：由 {@link connect} 记录，`nextElementSibling` 读它。 */
    childElements: [],
    get nextElementSibling() {
      const siblings = element.parentElement?.childElements ?? []
      const index = siblings.indexOf(element)
      return index === -1 ? null : (siblings[index + 1] ?? null)
    },
    getAttribute(name) { return name in element.attributes ? element.attributes[name] : null },
    setAttribute(name, value) { element.attributes[name] = String(value) },
    /**
     * 视口坐标：`rect` 记的是滚动口在 `scrollTop = 0` 时的位置，祖先滚动口滚过多少就整体上移多少。
     * 不这样算的话，写完 `scrollTop` 再量一次行只会得到「行的位置没变」，校正循环永远到不了位。
     */
    getBoundingClientRect() {
      let scrolled = 0
      let current = element.parentElement
      while (current !== null) {
        scrolled += current.scrollTop ?? 0
        current = current.parentElement
      }
      const top = (element.rect.top ?? 0) - scrolled
      const height = element.rect.height ?? 0
      return {
        top,
        left: element.rect.left ?? 0,
        width: element.rect.width ?? 0,
        height,
        bottom: top + height,
        right: (element.rect.left ?? 0) + (element.rect.width ?? 0),
      }
    },
    querySelector(selector) { return children[selector] ?? null },
    matches(selector) { return matchesSelector(element, selector) },
    contains(other) {
      let current = other ?? null
      while (current !== null) {
        if (current === element) return true
        current = current.parentElement ?? null
      }
      return false
    },
    /** 挂一个子元素：登记选择器表，并回填 `parentElement`。 */
    attach(selector, child) {
      children[selector] = child
      child.parentElement = element
      return child
    },
    closest(selector) {
      let current = element
      while (current !== null) {
        if (current.matches?.(selector) === true) return current
        current = current.parentElement ?? null
      }
      return null
    },
  }
  return element
}

/**
 * 替身 `getComputedStyle`：内联样式盖过创建时给的计算样式，字段名与 `CSSStyleDeclaration` 对齐。
 * @param {any} element 替身元素
 */
export function computedStyleOf(element) {
  const inline = (name) => element.style.getPropertyValue(name)
  return {
    paddingTop: inline('padding-top') || element.computed?.paddingTop || '0px',
    paddingBottom: inline('padding-bottom') || element.computed?.paddingBottom || '0px',
    paddingLeft: element.computed?.paddingLeft || '0px',
    paddingRight: element.computed?.paddingRight || '0px',
    borderTopWidth: element.computed?.borderTopWidth || '0px',
    borderBottomWidth: element.computed?.borderBottomWidth || '0px',
    boxSizing: element.computed?.boxSizing || 'content-box',
    overflowY: inline('overflow-y') || element.computed?.overflowY || 'visible',
    overscrollBehaviorY: inline('overscroll-behavior-y') || element.computed?.overscrollBehaviorY || 'auto',
    maxHeight: inline('max-height') || element.computed?.maxHeight || 'none',
  }
}

/**
 * 把 child 挂到 parent 下：回填 `parentElement`，并按挂载顺序登记，供 `nextElementSibling` 查找。
 * 选择器表（`children`）不在这里登记——那是 `attach` 的事。
 * @param {any} parent 父元素替身
 * @param {any} child 子元素替身
 */
export function connect(parent, child) {
  child.parentElement = parent
  parent.childElements.push(child)
  return child
}

/** 把计算样式里的长度解析成数字；不是数字时按 0。 */
export function px(value) {
  const parsed = Number.parseFloat(value ?? '')
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 搭一棵会按展开内容的内联 `max-height` 重排的会话面板。
 *
 * 几何口径与真实页面一致：
 *
 * - 面板根 `[data-session-panel]` 是唯一滚动口；它的 `scrollHeight` 由所有行与内边距推出，
 *   `scrollTop` 按 `scrollHeight - clientHeight` 夹逼；
 * - 每一行是 `li` 包着 HoverCard 的 `<span>` → 行身 `[data-activity-row]`；展开时 `li` 末尾
 *   挂上 `[data-activity-content]`；
 * - 内容块是 `content-box`（无内边距/边框时与 border-box 一样），内联 `max-height` 会限制它的
 *   可见高度；内容自己的 `scrollHeight` 仍保留自然高度，`clientHeight` 是可见高度，于是内容
 *   可以独立滚动；
 * - 下一个 `li` 紧跟在当前 `li` 后面；它含有一行活动，因此会被认作目标块；把 `detail` 设为
 *   `null` 时这一行没有详情，继续排在后面。
 *
 * @param {object} [options]
 * @param {number} [options.panelTop] 面板顶边在视口里的位置
 * @param {number} [options.panelHeight] 面板可视高度（`clientHeight`）
 * @param {number} [options.paddingTop] 面板上内边距
 * @param {number} [options.paddingBottom] 面板下内边距
 * @param {number} [options.aboveHeight] 第一行上方的内容高度（不含上内边距）
 * @param {number} [options.belowHeight] 最后一行下方的剩余内容高度
 * @param {number} [options.scrollTop] 初始滚动位置
 * @param {Array<object>} [options.rows] 行配置：`id`、`height`、`detail`
 */
export function buildPanelScene({
  panelTop = 88,
  panelHeight = 757,
  paddingTop = 6,
  paddingBottom = 6,
  aboveHeight = 406,
  belowHeight = 400,
  scrollTop = 0,
  rows = [{ id: 'job-1', detail: { naturalHeight: 340 } }],
} = {}) {
  const panel = fakeElement({
    tag: 'aside',
    attributes: { 'data-session-panel': 'docked' },
    rect: { top: panelTop, left: 0, width: 300, height: panelHeight },
    computed: { paddingTop: `${paddingTop}px`, paddingBottom: `${paddingBottom}px` },
    scroll: { scrollHeight: 0, clientHeight: panelHeight },
  })
  // 面板的滚动上限按它自己的 scrollHeight 算，由 update() 维护。
  panel.rawScrollTop = scrollTop
  const list = fakeElement({ tag: 'ul' })
  connect(panel, list)

  const handles = []
  for (const spec of rows) {
    const rowHeight = spec.height ?? 28
    const item = fakeElement({ tag: 'li', rect: { top: 0, left: 0, width: 290, height: rowHeight } })
    const wrapper = fakeElement({ tag: 'span', rect: { top: 0, left: 0, width: 290, height: rowHeight } })
    const row = fakeElement({
      tag: 'div',
      attributes: { 'data-activity-row': spec.id },
      rect: { top: 0, left: 0, width: 290, height: rowHeight },
    })
    const toggle = fakeElement({ tag: 'button', attributes: { 'aria-expanded': 'false' } })
    const stop = fakeElement({ tag: 'button', attributes: { 'aria-label': `停止任务 ${spec.id}` } })
    connect(list, item)
    connect(item, wrapper)
    connect(wrapper, row)
    row.attach('button[aria-expanded]', toggle)
    connect(row, stop)
    // 下一行的 `querySelector('[data-activity-row]')` 要能找到这一行；行身仍挂在 HoverCard 的
    // span 下面（parentElement 链不变），这里只登记查询结果。
    item.children['[data-activity-row]'] = row

    let detail = null
    let detailState = null
    if (spec.detail !== undefined && spec.detail !== null) {
      const d = {
        naturalHeight: 300,
        gapAbove: 2,
        gapBelow: 6,
        boxSizing: 'content-box',
        paddingTop: 0,
        paddingBottom: 0,
        borderTop: 0,
        borderBottom: 0,
        ...spec.detail,
      }
      detailState = {
        naturalHeight: d.naturalHeight,
        gapAbove: d.gapAbove,
        gapBelow: d.gapBelow,
        boxSizing: d.boxSizing,
        paddingTop: d.paddingTop,
        paddingBottom: d.paddingBottom,
        borderTop: d.borderTop,
        borderBottom: d.borderBottom,
      }
      let refresh = () => {}
      detail = fakeElement({
        tag: 'div',
        rect: { top: 0, left: 0, width: 290, height: d.naturalHeight },
        computed: {
          boxSizing: d.boxSizing,
          paddingTop: `${d.paddingTop}px`,
          paddingBottom: `${d.paddingBottom}px`,
          borderTopWidth: `${d.borderTop}px`,
          borderBottomWidth: `${d.borderBottom}px`,
        },
        scroll: { scrollHeight: d.naturalHeight - d.borderTop - d.borderBottom, clientHeight: 0 },
        onStyleChange: () => refresh(),
      })
      detail.isConnected = false
      connect(item, detail)
      refresh = () => { update() }
    }

    const handle = {
      id: spec.id,
      rowHeight,
      item,
      wrapper,
      row,
      toggle,
      stop,
      detail,
      detailState,
      expanded: false,
    }
    handles.push(handle)
  }

  /** 当前某一行的展开内容可见高度（已应用内联 max-height 时按它收缩）。 */
  function visibleHeightOf(handle) {
    const state = handle.detailState
    if (state === null) return 0
    const raw = px(handle.detail.style.getPropertyValue('max-height'))
    const hasMax = handle.detail.style.getPropertyValue('max-height') !== ''
    if (!hasMax) return state.naturalHeight
    const chrome = state.paddingTop + state.paddingBottom + state.borderTop + state.borderBottom
    const limit = state.boxSizing === 'border-box' ? raw : raw + chrome
    return Math.min(state.naturalHeight, Math.max(0, limit))
  }

  /** 按当前展开状态与内联样式重排所有行、面板滚动高度和目标块位置。 */
  function update() {
    let y = panelTop + paddingTop + aboveHeight
    for (const handle of handles) {
      const state = handle.detailState
      const contentHeight = handle.expanded && state !== null ? visibleHeightOf(handle) : 0
      const itemHeight = handle.rowHeight + (handle.expanded && state !== null
        ? state.gapAbove + contentHeight + state.gapBelow
        : 0)
      handle.item.rect = { top: y, left: 0, width: 290, height: itemHeight }
      handle.wrapper.rect = { top: y, left: 0, width: 290, height: handle.rowHeight }
      handle.row.rect = { top: y, left: 0, width: 290, height: handle.rowHeight }
      if (handle.detail !== null && state !== null) {
        const top = y + handle.rowHeight + state.gapAbove
        handle.detail.rect = { top, left: 0, width: 290, height: contentHeight }
        const borders = state.borderTop + state.borderBottom
        handle.detail.scrollHeight = Math.max(0, state.naturalHeight - borders)
        handle.detail.clientHeight = Math.max(0, contentHeight - borders)
        const contentMax = Math.max(0, handle.detail.scrollHeight - handle.detail.clientHeight)
        handle.detail.rawScrollTop = Math.min(Math.max(0, handle.detail.rawScrollTop ?? 0), contentMax)
      }
      y += itemHeight
    }
    const totalWithoutPadding = aboveHeight + (y - (panelTop + paddingTop + aboveHeight)) + belowHeight
    panel.scrollHeight = Math.max(panelHeight, paddingTop + totalWithoutPadding + paddingBottom)
    const max = Math.max(0, panel.scrollHeight - panel.clientHeight)
    panel.rawScrollTop = Math.min(Math.max(0, panel.rawScrollTop ?? 0), max)
  }

  const scene = {
    panel,
    list,
    rows: handles,
    panelTop,
    panelHeight,
    paddingTop,
    paddingBottom,
    aboveHeight,
    belowHeight,
    update,
    /** 展开第 index 行并挂上内容（模拟 React 提交后详情已渲染）。 */
    open(index = 0) {
      const handle = handles[index]
      handle.expanded = true
      handle.toggle.setAttribute('aria-expanded', 'true')
      handle.item.children['[data-activity-content]'] = handle.detail
      handle.detail.isConnected = true
      update()
      return scene
    },
    /** 只把展开状态改成 true、不挂详情（模拟详情还要等观察流）。 */
    setExpandedFlag(index, value) {
      const handle = handles[index]
      handle.toggle.setAttribute('aria-expanded', String(value))
      return scene
    },
    /** 收起第 index 行：卸载内容、状态回到 false。 */
    close(index = 0) {
      const handle = handles[index]
      handle.expanded = false
      handle.toggle.setAttribute('aria-expanded', 'false')
      delete handle.item.children['[data-activity-content]']
      if (handle.detail !== null) handle.detail.isConnected = false
      update()
      return scene
    },
    /** 改内容的自然高度（流式输出继续变长）。 */
    setNaturalHeight(index, height) {
      handles[index].detailState.naturalHeight = height
      update()
      return scene
    },
    /** 直接滚面板（测试初始位置或模拟读者滚动）。 */
    setScrollTop(value) {
      panel.scrollTop = value
      return scene
    },
    /** 当前可见几何，供断言与日志打印。 */
    metrics(index = 0) {
      const handle = handles[index]
      const state = handle.detailState
      const panelRect = panel.getBoundingClientRect()
      const rowRect = handle.row.getBoundingClientRect()
      const contentRect = handle.detail?.getBoundingClientRect() ?? null
      const nextHandle = handles[index + 1] ?? null
      const nextRect = nextHandle === null ? null : nextHandle.item.getBoundingClientRect()
      const scrollportTop = panelRect.top + panel.clientTop
      const scrollportBottom = scrollportTop + panel.clientHeight
      const bottomEdge = nextRect === null ? (contentRect?.bottom ?? rowRect.bottom) : nextRect.bottom
      return {
        index,
        panelScrollTop: panel.scrollTop,
        panelScrollHeight: panel.scrollHeight,
        panelClientHeight: panel.clientHeight,
        maxScroll: Math.max(0, panel.scrollHeight - panel.clientHeight),
        scrollportTop,
        scrollportBottom,
        rowTop: rowRect.top,
        rowInset: rowRect.top - scrollportTop,
        contentTop: contentRect?.top ?? null,
        contentBottom: contentRect?.bottom ?? null,
        contentHeight: contentRect?.height ?? 0,
        contentNaturalHeight: state?.naturalHeight ?? 0,
        contentClientHeight: handle.detail?.clientHeight ?? 0,
        contentScrollHeight: handle.detail?.scrollHeight ?? 0,
        contentScrollTop: handle.detail?.scrollTop ?? 0,
        targetKind: nextRect === null ? 'none' : 'next-row',
        targetTop: nextRect?.top ?? null,
        targetBottom: nextRect?.bottom ?? null,
        bottomMargin: scrollportBottom - bottomEdge,
        // 目标下沿是否正是滚动口底边上方 3px；没有目标块时看内容下沿。
        bottomAligned: Math.abs(scrollportBottom - bottomEdge - 3) <= 0.5,
        rowProtected: rowRect.top >= scrollportTop + 3 - 0.5,
        inlineMaxHeight: handle.detail?.style.getPropertyValue('max-height') ?? '',
        inlineOverflowY: handle.detail?.style.getPropertyValue('overflow-y') ?? '',
        inlineOverscroll: handle.detail?.style.getPropertyValue('overscroll-behavior-y') ?? '',
        itemInlineStyleSize: handle.item.style.size,
        nextItemStyleSize: nextHandle?.item.style.size ?? 0,
      }
    },
  }
  update()
  panel.scrollTop = scrollTop
  return scene
}
