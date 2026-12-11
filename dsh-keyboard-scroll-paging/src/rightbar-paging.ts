/**
 * 焦点落在右栏页面自身时的 PageUp/PageDown：翻右栏页面的内容，而不是正文。
 *
 * 背景：右栏把键盘交给页面时，焦点通常在 dockkit 的 pane 容器上（`[data-dockkit-pane]`
 * / `[data-dockkit-float]`；section 带 `tabIndex=-1`，右栏的指针观察者也会主动 focus 它）。
 * 页面自己的滚动口是 pane 的**后代**而非祖先，浏览器的原生 PageUp/PageDown 只滚「焦点
 * 元素的可滚祖先」，在 pane 上找不到，于是既不滚右栏；消息滚动口的捕获层反而把它当成
 * 正文焦点，去翻正文。本模块补上这一段：焦点在可见的右栏 pane 里、且不在任何内层滚动口
 * 时，找到 pane 的主要内容滚动口（可视面积最大的可滚容器），按它自己的可视高度翻页。
 *
 * 只处理裸 PageUp/PageDown。Space 保持原来的路径（正文的 Space 屏蔽与分栏让位都不变）。
 * 终端页整页让回原生：`.xterm` 的滚动条与键盘语义由 xterm 自己管。找不到可滚内容、
 * 已在边界或面板收起时不消费按键 —— 但这一按仍归右栏，不再交回正文翻页。
 *
 * DOM 锚点是上游已发布的 `data-*`：`data-sidebar-right-session`（右栏所有权）、
 * `data-sidebar-right-open`（停靠面板展开）、`data-dockkit-pane` / `data-dockkit-float`
 * （页面容器）。它们由 `css-contract.json` 的四条契约兜住；改名后本模块退化为 no-op，
 * 最坏回到「焦点在右栏、翻的却是正文」，不会滚错页面。
 */
import type { PagingKey } from './chat-paging.ts'

/** 右栏所有权标记；只有它下面的 dockkit 容器才归本模块处理。 */
const SIDEBAR_ROOT_SELECTOR = '[data-sidebar-right-session]'

/** 停靠右栏面板展开时带的值属性。 */
const SIDEBAR_OPEN_ATTR = 'data-sidebar-right-open'

/** 页面容器：停靠的 dock 与浮动面板都算。 */
const PANE_SELECTOR = '[data-dockkit-pane], [data-dockkit-float]'

/** 浮动面板自己的标记；它不受「停靠面板展开」约束。 */
const FLOAT_ATTR = 'data-dockkit-float'

/** 隐藏子树：未选中的页签、收起成 rail 的会话、非当前 Session 都靠它排除。 */
const HIDDEN_SELECTOR = '[hidden], [aria-hidden="true"]'

/** 终端页：页面里有 `.xterm` 时整页让回原生。 */
const TERMINAL_SELECTOR = '.xterm'

/** 右栏页面的翻页重叠量：与正文翻页一致，保留上一页最后一段上下文。 */
export const PANE_OVERLAP = 50

/** 遍历上限：pane 里没有可滚内容时不至于按键一次就扫完整棵文件树。 */
const SCAN_LIMIT = 2000

/** 遍历深度上限：页面自己的滚动口都在内容树的上几层。 */
const DEPTH_LIMIT = 12

/** 一次右栏翻页的几何读数。 */
export interface PaneScrollGeometry {
  readonly clientHeight: number
  readonly scrollTop: number
  readonly scrollHeight: number
}

/**
 * 这次按键所在的右栏页面容器，以及它此刻是否真的可翻页。
 *
 * 只认右栏所有权标记下面的 dockkit 容器。停靠页需要面板展开、浮动页始终算可见；
 * 位于 `hidden` / `aria-hidden="true"` 子树里的（未选中的页签、非当前 Session、收起
 * 的面板）不算可见。不可见时调用方仍认领这一按：焦点既然在右栏里，就不该回退去翻正文。
 */
export interface RightbarPage {
  /** 页面容器（`[data-dockkit-pane]` 或 `[data-dockkit-float]`）。 */
  readonly pane: HTMLElement
  /** 页面是否可见且可接收翻页（停靠栏已展开 / 浮动页，且不在隐藏子树里）。 */
  readonly visible: boolean
}

/**
 * 解析这次按键所在的右栏页面。
 *
 * @param target - 本次 keydown 的按键元素。
 * @returns 页面容器与可见性；目标不在右栏里时返回 null。
 */
export function rightbarPage(target: Element | null): RightbarPage | null {
  const pane = target?.closest<HTMLElement>(PANE_SELECTOR)
  if (pane === null || pane === undefined) return null
  const owner = pane.closest<HTMLElement>(SIDEBAR_ROOT_SELECTOR)
  if (owner === null || owner === undefined) return null
  const visible = pane.closest(HIDDEN_SELECTOR) === null
    && (pane.hasAttribute(FLOAT_ATTR) || owner.hasAttribute(SIDEBAR_OPEN_ATTR))
  return { pane, visible }
}

/** 元素是否是「此刻确实能纵向滚动」的容器。 */
function isVerticalScrollPort(element: Element): boolean {
  const port = element as HTMLElement
  if (typeof port.scrollHeight !== 'number' || typeof port.clientHeight !== 'number') return false
  if (!(port.scrollHeight - port.clientHeight > 0)) return false
  if (typeof getComputedStyle !== 'function') return false
  return /(auto|scroll|overlay)/.test(getComputedStyle(element).overflowY)
}

/**
 * 页面容器里的主要内容滚动口。
 *
 * 按层序（BFS）找，因此更容易命中「最外层的页面滚动口」而不是它里面某个深层的代码块：
 * 一旦某个元素自身就能滚，就不再往下走。同时比较可见面积，取最大的那个 —— 分栏页面
 * （改动页的文件列表 + diff、检查器的目录 + 详情）里，主要内容通常占得最多，而工具栏
 * 里的小下拉（`max-height` 限高）不会因为先出现就被选中。未选中的页签、隐藏子树整枝
 * 跳过；页签行这类只有横向溢出的容器不会被命中（`overflow-y` 不是 auto/scroll/overlay）。
 *
 * @param pane - 右栏页面容器。
 * @returns 滚动口，或 null（没有可滚内容 / 环境缺样式读数）。
 */
export function findPaneScrollPort(pane: Element): HTMLElement | null {
  if (typeof getComputedStyle !== 'function') return null
  const queue: Array<{ element: Element; depth: number }> = []
  for (const child of pane.children) queue.push({ element: child, depth: 0 })

  let scanned = 0
  let best: HTMLElement | null = null
  let bestArea = -1
  for (let index = 0; index < queue.length && scanned < SCAN_LIMIT; index += 1) {
    const { element, depth } = queue[index]
    scanned += 1
    if (element.closest(HIDDEN_SELECTOR) !== null) continue
    if (isVerticalScrollPort(element)) {
      const area = visibleArea(element as HTMLElement)
      // 严格大于才换：面积读数缺失（测试 / 极简假 DOM）时保持先出现的那一个。
      if (area > bestArea) {
        bestArea = area
        best = element as HTMLElement
      }
      continue
    }
    if (depth >= DEPTH_LIMIT) continue
    for (const child of element.children) queue.push({ element: child, depth: depth + 1 })
  }
  return best
}

/** 滚动口的可见面积；优先用布局矩形，没有该读数时退回 `clientHeight × clientWidth`。 */
function visibleArea(element: HTMLElement): number {
  if (typeof element.getBoundingClientRect === 'function') {
    const rect = element.getBoundingClientRect()
    return Math.max(0, rect.width) * Math.max(0, rect.height)
  }
  const width = typeof element.clientWidth === 'number' ? element.clientWidth : 0
  return Math.max(0, element.clientHeight) * Math.max(0, width)
}

/**
 * 一次 PageUp/PageDown 要写入的位置。
 *
 * @param key - 已识别的翻页键（Space 不在此列）。
 * @param geometry - 滚动口的可视高度、当前位置与内容高度累积。
 * @param overlap - 保留的上下文重叠，默认 {@link PANE_OVERLAP}。
 * @returns 新的 `scrollTop`；没有位移（已在边界 / 没有滚动范围）时返回 null。
 */
export function panePagingTop(
  key: PagingKey,
  geometry: PaneScrollGeometry,
  overlap = PANE_OVERLAP,
): number | null {
  if (key === 'Space') return null
  const range = geometry.scrollHeight - geometry.clientHeight
  if (!(range > 0)) return null
  const step = Math.max(1, geometry.clientHeight - overlap)
  const direction = key === 'PageDown' ? 1 : -1
  const top = Math.max(0, Math.min(range, geometry.scrollTop + direction * step))
  return top === geometry.scrollTop ? null : top
}

/**
 * 处理一次落在右栏页面里的 PageUp/PageDown。
 *
 * 焦点已在内层滚动口（例如文件树行、代码块）时整次让回原生：浏览器会滚那个滚动口。
 * 焦点在 pane 容器 / 页签 / 页面空白处时，翻 pane 里的主要内容滚动口。
 *
 * @param event - 原生 keydown；只用于 `preventDefault`。
 * @param key - 已识别的翻页键。
 * @param page - {@link rightbarPage} 解析出的页面。
 * @param focusedInScrollPort - 焦点链上是否已有能滚的容器。
 * @returns 是否认领这一按：true 时调用方不再走正文翻页（无论是否 `preventDefault`）。
 */
export function handleRightbarPaging(
  event: KeyboardEvent,
  key: PagingKey,
  page: RightbarPage,
  focusedInScrollPort: boolean,
): boolean {
  // Space 保持原路径：正文的 Space 屏蔽与分栏让位不变。
  if (key === 'Space') return false

  const { pane } = page
  const port = !page.visible || focusedInScrollPort || pane.querySelector(TERMINAL_SELECTOR) !== null
    ? null
    : findPaneScrollPort(pane)
  if (port === null) return true

  const top = panePagingTop(key, port)
  if (top === null) return true
  event.preventDefault()
  port.scrollTop = top
  return true
}
