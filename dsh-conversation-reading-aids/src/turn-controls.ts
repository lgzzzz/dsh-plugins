/**
 * 手机端轮次按钮：上一轮 / 折叠中间步骤 / 下一轮。
 *
 * 手机档（`rail.ts` 的 `TOUCH_QUERY`）轨道整条藏起来（`css-reading.ts` 的 `visibility:hidden`），
 * 三枚圆角方形按钮接管跳转：手机竖屏（`PHONE_PORTRAIT_QUERY`）挂进输入栏
 * `conversation.input.left` 槽位（.tools 内、权限 / 计划之后、预设与模型之前）里的零布局宿主，
 * 横排在权限 / 计划与模型之间；其它粗指针档
 * （横屏手机、768–1023 触屏平板）仍挂在 ChatView 浮动层（`div.frame`）的第一个子位置，
 * 与轨道同层、不占正文：
 *
 *   - 上一轮 / 下一轮：点轨道里当前刻度的前 / 后一格——与桌面点轨道同一条路径，未加载的轮次
 *     照常翻页加载；到首 / 尾或没有当前轮时置灰；
 *   - 折叠中间步骤：调用 `dsh-turn-process-display-control` 的客户端服务 `turnProcessDisplayControl`，
 *     行为与该插件的 `⌘⌥.` 完全一致（外层 / 单步、锁定跳过、封口、阅读线补偿都是同一份实现）；
 *     服务缺席时置灰。
 *
 * 本模块不直接读 matchMedia：`client.ts` 只在粗指针档安装它，并通过 `isPhonePortrait` 告知
 * 当前是否手机竖屏；桌面档既不挂控件也不挂观察器。
 */
import type { TurnProcessCollapseFace } from './collapse.ts'
import type { TurnControlsKey } from './locales.ts'
import {
  CHAT_COLUMN_QUERY,
  CHAT_FRAME_SELECTOR,
  CONTROLS_ATTRIBUTE,
  CONTROLS_SEAT_SELECTOR,
  CONTROLS_STACK_ATTRIBUTE,
  CONVERSATION_CONTENT_SELECTOR,
  RAIL_QUERY,
} from './rail.ts'
import type { TurnStep } from './rail.ts'
import { readTurnSteps, stepTurn } from './turn-steps.ts'
import type { TurnRailLike } from './turn-steps.ts'

/** 控件用到的元素形状（测试接缝；生产环境是 `Element` / `HTMLButtonElement`）。 */
export interface TurnControlElementLike {
  readonly isConnected?: boolean
  readonly firstElementChild?: TurnControlElementLike | null
  disabled?: boolean
  innerHTML?: string
  setAttribute(name: string, value: string): void
  appendChild(child: TurnControlElementLike): unknown
  insertBefore(child: TurnControlElementLike, reference: TurnControlElementLike | null): unknown
  remove?(): void
  addEventListener?(type: string, listener: () => void): void
  closest?(selector: string): TurnControlElementLike | null
  querySelector?(selector: string): TurnControlElementLike | null
  querySelectorAll?(selector: string): ArrayLike<TurnControlElementLike>
}

/** 控件用到的文档形状。 */
export interface TurnControlDocumentLike {
  readonly body?: TurnControlElementLike | null
  createElement(tag: string): TurnControlElementLike
  querySelectorAll(selector: string): ArrayLike<TurnControlElementLike>
}

/** 安装选项：依赖（文案、折叠服务）、变化通知与帧调度都可注入，便于假 DOM 单测。 */
export interface TurnControlsOptions {
  readonly doc: TurnControlDocumentLike
  /** 文案：`locale.bind(NS)` 的结果，按当前语言现取。 */
  readonly t: (key: TurnControlsKey) => string
  /** 折叠能力；返回 null 时中间按钮置灰。 */
  readonly collapse: () => TurnProcessCollapseFace | null
  /** 变化通知；默认在 `document.body` 上观察子节点与 `aria-current`。 */
  readonly subscribe?: (notify: () => void) => () => void
  /** 帧调度；默认 `requestAnimationFrame`。 */
  readonly raf?: (callback: () => void) => number
  /** 帧取消；默认 `cancelAnimationFrame`。 */
  readonly cancelRaf?: (handle: number) => void
  /** 当前是否手机竖屏；true 时挂输入栏槽位宿主（找不到宿主就先不挂），默认 false。 */
  readonly isPhonePortrait?: () => boolean
}

/** 装好后可手动重算 / 卸载。 */
export interface TurnControls {
  /** 重新读取轨道与折叠服务，刷新置灰与文案。 */
  sync(): void
  /** 摘观察器、停帧、移除控件。 */
  dispose(): void
}

/** 一个 ChatView 浮动层上的控件实例。 */
interface Entry {
  readonly frame: TurnControlElementLike
  readonly mountTarget: TurnControlElementLike
  readonly root: TurnControlElementLike
  readonly stack: TurnControlElementLike
  readonly previous: TurnControlElementLike
  readonly collapse: TurnControlElementLike
  readonly next: TurnControlElementLike
}

/**
 * 三枚按钮的图标（16px、跟随 currentColor 的固定内联 SVG）。
 * 上一轮朝上、下一轮朝下（轮次沿纵向排列），折叠是「向下收到一条线」。
 */
const ICONS: Record<TurnStep, string> = {
  previous: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">'
    + '<path d="M3.5 10 8 5.5 12.5 10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  collapse: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">'
    + '<path d="M3.5 4 8 8.5 12.5 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>'
    + '<path d="M3 12h10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  next: '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false">'
    + '<path d="M3.5 6 8 10.5 12.5 6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
}

/** 默认变化通知：子节点变动 + `aria-current` 变化（滚动会改当前轮）。 */
function defaultSubscribe(doc: TurnControlDocumentLike): (notify: () => void) => () => void {
  return (notify) => {
    const body = doc.body
    if (body === null || body === undefined) return () => {}
    if (typeof MutationObserver !== 'function') return () => {}
    const observer = new MutationObserver(() => { notify() })
    try {
      observer.observe(body as unknown as Node, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['aria-current'],
      })
    } catch {
      return () => {}
    }
    return () => { observer.disconnect() }
  }
}

/**
 * 装上手机端轮次按钮。
 * @param options - 文档、文案、折叠服务与可注入的通知 / 帧调度。
 * @returns 手动重算、刷新文案与卸载的句柄。
 */
export function installTurnControls(options: TurnControlsOptions): TurnControls {
  const entries = new Map<TurnControlElementLike, Entry>()
  const scheduleFrame = options.raf ?? (callback => globalThis.requestAnimationFrame(callback))
  const cancelFrame = options.cancelRaf ?? (handle => { globalThis.cancelAnimationFrame(handle) })
  const collapseAvailable = (): boolean => options.collapse() !== null
  let scheduled: number | null = null

  const setLabels = (entry: Entry): void => {
    entry.stack.setAttribute('aria-label', options.t('turn.group'))
    entry.previous.setAttribute('aria-label', options.t('turn.previous'))
    entry.collapse.setAttribute('aria-label', options.t('turn.collapse'))
    entry.next.setAttribute('aria-label', options.t('turn.next'))
  }

  /** 点按钮：跳转就点相邻刻度，折叠就交给另一个插件的服务。失败只中止本次动作。 */
  const press = (step: TurnStep, frame: TurnControlElementLike, button: TurnControlElementLike): void => {
    try {
      if (step === 'collapse') {
        const api = options.collapse()
        if (api === null) return
        // 目标元素决定折叠哪个会话；按钮无论挂浮动层还是输入栏槽位都在会话滚动口内，
        // 服务会解析到它所在的会话滚动口。
        api.collapse(button as unknown as Element)
        return
      }
      const rail = frame.querySelector?.(RAIL_QUERY) ?? null
      stepTurn(rail as TurnRailLike | null, step === 'previous' ? -1 : 1)
      schedule()
    } catch {
      // 上游结构变化时按钮退化为无操作，不把异常抛给页面。
    }
  }

  const createButton = (step: TurnStep, frame: TurnControlElementLike): TurnControlElementLike => {
    const button = options.doc.createElement('button')
    button.setAttribute('type', 'button')
    button.setAttribute('data-turn-step', step)
    if (button.innerHTML !== undefined) button.innerHTML = ICONS[step]
    button.addEventListener?.('click', () => { press(step, frame, button) })
    return button
  }

  const findSeat = (frame: TurnControlElementLike): TurnControlElementLike | null => {
    const content = frame.closest?.(CONVERSATION_CONTENT_SELECTOR) ?? null
    return content?.querySelector?.(CONTROLS_SEAT_SELECTOR) ?? null
  }

  const mount = (frame: TurnControlElementLike, target: TurnControlElementLike): Entry => {
    const root = options.doc.createElement('div')
    root.setAttribute(CONTROLS_ATTRIBUTE, '')
    const stack = options.doc.createElement('div')
    stack.setAttribute(CONTROLS_STACK_ATTRIBUTE, '')
    stack.setAttribute('role', 'toolbar')
    const previous = createButton('previous', frame)
    const collapse = createButton('collapse', frame)
    const next = createButton('next', frame)
    stack.appendChild(previous)
    stack.appendChild(collapse)
    stack.appendChild(next)
    root.appendChild(stack)
    target.insertBefore(root, target.firstElementChild ?? null)
    return { frame, mountTarget: target, root, stack, previous, collapse, next }
  }

  function sync(): void {
    const seen = new Set<TurnControlElementLike>()
    const serviceReady = collapseAvailable()
    const phonePortrait = options.isPhonePortrait?.() === true
    const columns = options.doc.querySelectorAll(CHAT_COLUMN_QUERY)
    for (let index = 0; index < columns.length; index += 1) {
      const column = columns[index]
      if (column === undefined || column === null) continue
      const frame = column.closest?.(CHAT_FRAME_SELECTOR) ?? null
      if (frame === null) continue
      const target = phonePortrait ? findSeat(frame) : frame
      if (target === null) {
        // 手机竖屏但输入栏槽位还没渲染（例如输入栏暂时还没挂出）：不退回浮动层，避免旧位置闪现。
        const stale = entries.get(frame)
        if (stale !== undefined) {
          stale.root.remove?.()
          entries.delete(frame)
        }
        seen.add(frame)
        continue
      }
      seen.add(frame)
      let entry = entries.get(frame)
      if (entry === undefined || entry.mountTarget !== target || entry.root.isConnected === false) {
        entry?.root.remove?.()
        entry = mount(frame, target)
        entries.set(frame, entry)
      } else if (target.firstElementChild !== entry.root) {
        // React 重排子节点后把控件放回第一个位置：浮动层里 sticky 只有在这个位置才随滚动停在轨道层。
        target.insertBefore(entry.root, target.firstElementChild ?? null)
      }
      const rail = frame.querySelector?.(RAIL_QUERY) ?? null
      const steps = readTurnSteps(rail as TurnRailLike | null)
      entry.previous.disabled = steps === null || steps.previous === null
      entry.next.disabled = steps === null || steps.next === null
      entry.collapse.disabled = !serviceReady
      setLabels(entry)
    }
    for (const [frame, entry] of [...entries]) {
      if (seen.has(frame) && frame.isConnected !== false) continue
      entry.root.remove?.()
      entries.delete(frame)
    }
  }

  function schedule(): void {
    if (scheduled !== null) return
    scheduled = scheduleFrame(() => {
      scheduled = null
      sync()
    })
  }

  const unsubscribe = (options.subscribe ?? defaultSubscribe(options.doc))(() => { schedule() })
  sync()

  return {
    sync,
    dispose() {
      unsubscribe()
      if (scheduled !== null) {
        cancelFrame(scheduled)
        scheduled = null
      }
      for (const entry of entries.values()) entry.root.remove?.()
      entries.clear()
    },
  }
}
