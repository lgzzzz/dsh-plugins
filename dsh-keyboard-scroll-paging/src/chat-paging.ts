/**
 * 消息滚动口的 PageUp/PageDown 补偿，以及 Space 原生翻页屏蔽。
 *
 * 背景：Chat 把底部 sticky 的 composer 放在 `[data-conversation-scroll]` 里，滚动容器的
 * `clientHeight` 因此包含 composer；浏览器原生 PageUp/PageDown 按整个滚动口高度翻页
 * （并保留一段重叠），而用户实际能读的消息带只有 `clientHeight - composerHeight`。
 * 每按一次会多走 `composerHeight - 重叠量`，在 composer 较高或窗口较矮时尤其明显。
 *
 * 本模块在 window 捕获阶段接管落在消息滚动口内的 PageUp/PageDown，用可见消息带重算
 * 步长；Space 的原生翻页同样按整口高度，直接吞掉。输入框、按钮、终端、模态层与内层
 * 可滚动区（过程组 body、代码块、长草稿）保持原生，不抢它们的按键。
 *
 * 焦点不在正文时按焦点归属：左栏会话列表、右栏页面（文件树 / 过程面板等）这些分栏
 * 各自的滚动口只要焦点落在里面，PageUp/PageDown 与 Space 都交回浏览器 —— 原生会滚
 * 焦点所在的那个滚动口，而不是正文。分栏滚动口没有可滚内容时仍回退到正文，保持
 * 「在短面板里也能翻消息」。
 *
 * 右栏还多一层：把键盘交给页面时，焦点常常落在 dockkit 的 pane 容器本身（`tabIndex=-1`，
 * 右栏的指针观察者会主动 focus 它），而页面自己的滚动口是 pane 的**后代**。原生翻页只
 * 滚焦点元素的可滚祖先，于是既不滚右栏、又会被本模块当成正文焦点去翻正文。这一段由
 * `rightbar-paging.ts` 补上：焦点在可见的右栏 pane 里且不在任何滚动口时，翻 pane 自己
 * 的主要内容滚动口，绝不落到正文。
 *
 * 不注册固定行、不消费 fixed-input。命中时只 `preventDefault()`，不 `stopPropagation()`；
 * 另外在写 `scrollTop` 前向滚动口派发一次 `beforematch`：Chat 的 `onIntent` 只监听滚动
 * 口自身，焦点在 `<body>` 或 composer 时真实 keydown 到不了那一层，靠着它才能让 Chat
 * 把这一按当作读者手势、先打断跟随动画并释放历史页消费留下的锚点。翻页直接写
 * `scrollTop`，不做缓动动画；连按即在当前位置继续叠加一页。
 *
 * DOM 锚点 `[data-conversation-scroll]` / `[data-composer-seat]` 由
 * css-contract.json 的 conversation-scroll / composer-seat 两条契约兜住。分栏滚动口
 * 不依赖具名选择器：按 `composedPath()` 找焦点链上第一个「确实有可滚内容」的容器。
 */
import { modalOpen, pressElement, terminalTarget } from './capture.ts'
import { handleRightbarPaging, rightbarPage } from './rightbar-paging.ts'
import { name } from './runtime.ts'
import type {Context} from '@deepseek-ai/cordis'

/** 消息滚动口；Chat 的共享 transcript 滚动容器。 */
const SCROLLER_SELECTOR = '[data-conversation-scroll]'

/** composer 的 sticky 座位；它的高度就是滚动口底部被遮住的部分。 */
const COMPOSER_SELECTOR = '[data-composer-seat]'

/** 读者滚动手势：Chat 滚动口监听的事件类型之一；非冒泡，也不会触发查找或隐藏行 reveal。 */
const READER_INTENT_TYPE = 'beforematch'

/** 模态 / 浮层：打开时所有翻页键都让给它们。 */
const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], [data-menu-popup], [role="menu"], [role="listbox"]'

/** Space 有自己默认动作的控件：按钮激活、输入、选择、播放器等。 */
const SPACE_OWNER_SELECTOR = [
  'button',
  'input',
  'textarea',
  'select',
  'summary',
  'video',
  'audio',
  '[contenteditable="true"]',
  '[contenteditable=""]',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="switch"]',
  '[role="radio"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[role="option"]',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="slider"]',
  '[role="spinbutton"]',
].join(', ')

/** PageUp/PageDown 有自己默认动作的控件：下拉、滑块、数字输入等。 */
const PAGE_OWNER_SELECTOR = [
  'select',
  'input',
  'textarea',
  '[role="combobox"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="slider"]',
  '[role="spinbutton"]',
].join(', ')

/** 原生翻页保留的重叠量：让下一页仍能看到上一页最后一段内容。 */
export const PAGE_OVERLAP = 50

/** 本模块接管的三个键。 */
export type PagingKey = 'PageUp' | 'PageDown' | 'Space'

/** 一次翻页决策的几何读数：滚动口、composer 与当前位置。 */
export interface PagingGeometry {
  readonly clientHeight: number
  readonly composerHeight: number
  readonly scrollTop: number
  readonly scrollHeight: number
}

/** 一次按键的处理结果。 */
export type PagingDecision =
  /** 写入选定的 `scrollTop`（已钳制在滚动范围内）。 */
  | { readonly type: 'page'; readonly top: number }
  /** 吞掉按键，不滚动（Space）。 */
  | { readonly type: 'block' }
  /** 不接管，交回浏览器 / 内层滚动容器。 */
  | { readonly type: 'pass' }

/**
 * 从键盘事件取出本模块负责的键；其它键返回 undefined。
 *
 * Space 同时认 `key === ' '` 与 `code === 'Space'`：前者是标准读数，后者兜住
 * 布局 / 输入法把 `key` 报成别的值的环境。
 */
export function pagingKeyFrom(event: Pick<KeyboardEvent, 'key' | 'code'>): PagingKey | undefined {
  if (event.key === 'PageUp') return 'PageUp'
  if (event.key === 'PageDown') return 'PageDown'
  if (event.key === ' ' || event.key === 'Spacebar' || event.code === 'Space') return 'Space'
  return undefined
}

/** 是否带修饰键；本模块只接管裸键，带修饰键的组合留给页面 / 输入控件。 */
function modified(event: Pick<KeyboardEvent, 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>): boolean {
  return event.ctrlKey || event.altKey || event.shiftKey || event.metaKey
}

/**
 * 按“可见消息带”计算一次翻页的位移。
 *
 * @param clientHeight - 滚动口高度（含 composer）。
 * @param composerHeight - composer 座位高度。
 * @param overlap - 保留的上下文重叠，默认 {@link PAGE_OVERLAP}。
 * @returns 步长；可见带不存在时返回 0。
 */
export function pagingStep(clientHeight: number, composerHeight: number, overlap = PAGE_OVERLAP): number {
  const band = clientHeight - composerHeight
  if (!(band > 0)) return 0
  return Math.max(1, band - Math.max(0, overlap))
}

/**
 * 一次翻页键的决策。
 *
 * `innerScrollable` 为真表示目标与滚动口之间有一个还能在该方向滚动的容器（过程组
 * body、代码块、长草稿输入框等），此时无论哪个键都交回原生：内层先滚，外层等内层
 * 到边界后的下一次按键再接管。
 */
export function decidePaging(
  key: PagingKey,
  geometry: PagingGeometry,
  innerScrollable = false,
  overlap = PAGE_OVERLAP,
): PagingDecision {
  if (innerScrollable) return { type: 'pass' }
  if (!(geometry.composerHeight > 0)) return { type: 'pass' }
  if (key === 'Space') return { type: 'block' }

  const step = pagingStep(geometry.clientHeight, geometry.composerHeight, overlap)
  if (step === 0) return { type: 'pass' }

  const direction = key === 'PageDown' ? 1 : -1
  const floor = Math.max(0, geometry.scrollHeight - geometry.clientHeight)
  const top = Math.max(0, Math.min(floor, geometry.scrollTop + direction * step))
  return top === geometry.scrollTop ? { type: 'pass' } : { type: 'page', top }
}

/** 按 `closest` 能力做鸭子类型收窄；Node 侧测试与无 DOM 环境不会碰 `Element` 全局。 */
function asElement(value: unknown): Element | null {
  return typeof value === 'object' && value !== null && typeof (value as Element).closest === 'function'
    ? value as Element
    : null
}

/**
 * 找到这次按键所属的消息滚动口。
 *
 * 顺序：目标自身最近的消息滚动口 → 当前焦点所在的滚动口 → 页面上唯一可见的滚动口。
 * 多栏同时可见且无法从焦点判定时返回 null（不猜），让原生行为保持原样。
 */
export function resolvePagingScroller(target: Element | null): HTMLElement | null {
  const direct = target?.closest<HTMLElement>(SCROLLER_SELECTOR)
  if (direct !== null && direct !== undefined) return direct

  if (typeof document === 'undefined') return null
  const active = asElement(document.activeElement)
  const viaActive = active?.closest<HTMLElement>(SCROLLER_SELECTOR)
  if (viaActive !== null && viaActive !== undefined) return viaActive

  if (typeof window === 'undefined' || typeof document.querySelectorAll !== 'function') return null
  const visible = [...document.querySelectorAll<HTMLElement>(SCROLLER_SELECTOR)].filter((element) => {
    if (typeof element.getBoundingClientRect !== 'function') return false
    const rect = element.getBoundingClientRect()
    return rect.height > 0 && rect.bottom > 0 && rect.top < window.innerHeight
  })
  return visible.length === 1 ? visible[0] : null
}

/**
 * 文档根不是分栏滚动口。
 *
 * 焦点落在 `<body>` 这类文档根上时，本模块仍要回到「唯一可见的消息滚动口」的回退
 * 解析，而不是把整页当成一个分栏；缺 DOM 读数（Node 侧测试、极简假 document）时
 * 一律不算。
 */
function isDocumentRoot(element: Element): boolean {
  if (typeof document === 'undefined') return false
  return element === document.documentElement
    || element === document.body
    || element === document.scrollingElement
}

/**
 * 按键焦点链上第一个「确实能滚」的纵向滚动口。
 *
 * 沿 `composedPath()` 由内向外找：`overflow-y` 为 auto / scroll / overlay，且
 * `scrollHeight > clientHeight`。没有可滚内容的容器不算 —— 短面板不吞键，正文回退
 * 才仍然可用。缺 `getComputedStyle` 或 `composedPath` 的环境返回 null。
 */
export function focusedScrollPort(event: KeyboardEvent): HTMLElement | null {
  if (typeof event.composedPath !== 'function') return null
  if (typeof getComputedStyle !== 'function') return null

  for (const value of event.composedPath()) {
    const element = asElement(value) as HTMLElement | null
    if (element === null || isDocumentRoot(element)) continue
    if (typeof element.scrollHeight !== 'number' || typeof element.clientHeight !== 'number') continue
    if (!(element.scrollHeight - element.clientHeight > 0)) continue
    if (!/(auto|scroll|overlay)/.test(getComputedStyle(element).overflowY)) continue
    return element
  }
  return null
}

/**
 * 这次按键是否归消息滚动口之外的另一个滚动口。
 *
 * 返回那个滚动口时，调用方不接管：浏览器会按焦点滚动它（左栏会话列表、右栏文件树、
 * 过程面板…）。返回 null 表示焦点要么就在消息滚动口（含它的内层滚动区，仍由本模块
 * 的让位规则处理），要么链上没有能滚的容器。
 */
export function foreignScrollPort(event: KeyboardEvent, scroller: HTMLElement): HTMLElement | null {
  const port = focusedScrollPort(event)
  if (port === null || port === scroller) return null
  return scroller.contains(port) ? null : port
}

/**
 * 目标与滚动口之间是否有一个还能沿 `direction` 滚动的容器。
 *
 * 沿 `composedPath()` 上溯，因此跨 shadow root 也能看到内层；到达滚动口即停止。
 * `overflow-y` 只认 auto/scroll，到边界（含 1px 取整余量）不算“还能滚”，让外层接管。
 */
function innerScrollableCanConsume(
  event: KeyboardEvent,
  scroller: HTMLElement,
  direction: 1 | -1,
): boolean {
  if (typeof event.composedPath !== 'function') return false
  const path = event.composedPath()
  if (!path.includes(scroller)) return false
  if (typeof getComputedStyle !== 'function') return false

  for (const value of path) {
    if (value === scroller) break
    const element = asElement(value) as HTMLElement | null
    if (element === null) continue
    if (typeof element.scrollHeight !== 'number' || typeof element.clientHeight !== 'number') continue
    const style = getComputedStyle(element)
    if (!/(auto|scroll)/.test(style.overflowY)) continue
    const range = element.scrollHeight - element.clientHeight
    if (range <= 0) continue
    if (direction > 0 ? element.scrollTop < range - 1 : element.scrollTop > 1) return true
  }
  return false
}

/**
 * `terminalTarget` 的布尔包装：type predicate 直接进 `if` 会把 false 分支收窄成 null，
 * 这里保留调用方 `target` 的 `Element | null` 形状。
 */
function isTerminalTarget(target: Element | null): boolean {
  return target !== null && terminalTarget(target)
}

/**
 * 通知 Chat 滚动口这是一次读者滚动，先释放保留中的历史锚点与进行中的跟随动画。
 *
 * Chat 只在 keydown 经过 `[data-conversation-scroll]` 捕获层时才把它当作读者手势：
 * 焦点在 `<body>` 时事件不经过滚动口，焦点在 composer 时 Chat 又主动忽略该 keydown。
 * 历史页消费完留下的锚点于是会在每次写入之后把位置写回原位，看起来完全滚不动。
 * `beforematch` 是 Chat 阅读手势集合中的事件类型（上游 inspector 也在程序化滚动前
 * 用它释放锚点）；派发在滚动口自身且不冒泡，隐藏行自己的 reveal 监听不会被触发。
 * @param scroller - 本次翻页的消息滚动口。
 */
function releaseReaderAnchor(scroller: HTMLElement): void {
  if (typeof scroller.dispatchEvent !== 'function') return
  scroller.dispatchEvent(new Event(READER_INTENT_TYPE))
}

/**
 * 处理一次 keydown；命中时消费按键并直接写入翻页位置。
 *
 * 只在 window 捕获阶段调用。Space 命中且没有内层可滚动容器时吞掉按键但不滚动；
 * PageUp/PageDown 在到达顶部 / 底部时返回 pass，让浏览器自行处理边界与滚动链。
 * 焦点在其它分栏的滚动口里时整次按键交回原生，由浏览器滚动焦点所在的滚动口。
 * 焦点在右栏页面自身（pane 容器 / 页签 / 页面空白）时翻右栏内容，不落到正文。
 * 真正翻页前先派发阅读手势，释放 Chat 在历史页消费期间保留的锚点。
 * 其它按键不处理，也不拦截。
 */
export function handlePagingKeydown(event: KeyboardEvent): void {
  if (event.type !== 'keydown') return

  const key = pagingKeyFrom(event)
  if (key === undefined) return
  if (event.defaultPrevented || event.isComposing) return
  if (modified(event)) return

  const target = pressElement(event)
  if (isTerminalTarget(target)) return
  if (target !== null) {
    if (target.closest(MODAL_SELECTOR) !== null) return
    const owner = key === 'Space' ? SPACE_OWNER_SELECTOR : PAGE_OWNER_SELECTOR
    if (target.closest(owner) !== null) return
  }
  if (modalOpen()) return

  // 焦点在右栏页面里、但不在任何滚动口上（pane 容器、页签、页面空白）：页面自己的
  // 滚动口是 pane 的后代，原生翻页找不到它；这里直接翻那一页，不再落到正文。
  const rightbar = rightbarPage(target)
  if (rightbar !== null
    && handleRightbarPaging(event, key, rightbar, key !== 'Space' && focusedScrollPort(event) !== null)) return

  const scroller = resolvePagingScroller(target)
  if (scroller === null) return
  // 焦点在别的分栏滚动口里：那一栏自己滚。原生按焦点找滚动口，交给它比在这里
  // 猜「读者想看正文」更准；消息滚动口自己的内层滚动区不在此列。
  if (foreignScrollPort(event, scroller) !== null) return
  const composer = scroller.querySelector<HTMLElement>(COMPOSER_SELECTOR)
  if (composer === null) return
  const composerHeight = composer.offsetHeight
  if (!(composerHeight > 0)) return

  const direction = key === 'PageUp' ? -1 : 1
  if (innerScrollableCanConsume(event, scroller, direction)) return

  const decision = decidePaging(key, {
    clientHeight: scroller.clientHeight,
    composerHeight,
    scrollTop: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
  })
  if (decision.type === 'pass') return

  event.preventDefault()
  if (decision.type === 'block') return
  // 先告诉 Chat 这是读者滚动：历史页消费期间保留的锚点会在每次滚动后写回原位，
  // 不释放的话这次写入会被立刻撤销，读者看到的就是「翻页没反应」。
  releaseReaderAnchor(scroller)
  scroller.scrollTop = decision.top
}

/**
 * 安装消息滚动口的翻页补偿；随插件 scope 卸载。
 *
 * 没有 `window`（Node 侧测试、SSR）时只登记一个空释放函数，不碰任何全局；卸载时
 * 摘掉 window 捕获监听即可 —— 本模块不持有动画帧或滚动占用。
 */
export function installChatPaging(ctx: Pick<Context, 'inject'>): void {
  // 空依赖注入：本模块不依赖任何服务，但沿 Cordis 的 scope 生命周期注册监听，
  // 这样插件卸载时监听随 scope 一起释放；也兼容测试里的假上下文（只有 scope.effect）。
  ctx.inject([], (scope) => {
    scope.effect(() => {
      if (typeof window === 'undefined') return () => {}
      const onKeydown = (event: KeyboardEvent): void => {
        handlePagingKeydown(event)
      }
      window.addEventListener('keydown', onKeydown, true)
      return () => {
        window.removeEventListener('keydown', onKeydown, true)
      }
    }, `${name}: chat paging`)
  })
}
