/**
 * 浏览器半部的全部行为：点开任一活动行后，把内容底边对齐到会话面板滚动口底边上方 3px，
 * 内容放不下时把它收成内层滚动视口，并始终保护被点击的标题行。
 *
 * 会话面板是个 `max-height` + `overflow-y: auto` 的浮层（上游 `SessionPanel.module.css`）。详情
 * 插在行下面把内容撑高，但上游点开时只改 `expanded` 状态、**不碰面板的滚动位置**，行又停在靠下
 * 位置时详情就落在可视区外，得自己滚。
 *
 * 展开后的对齐口径：
 *
 * - 内容下面紧邻的真实任务行就是目标块；没有下一条任务行时不设目标块，也不留空白占位。
 * - 可见内容的下沿固定对齐滚动口底边上方 3px：有目标块时是目标行下沿，没有时是内容块下沿。
 *   插件向上或向下滚动面板来对齐这条线，行因此可以上移也可以下移；行顶永远不高于滚动口顶边
 *   下方 3px。
 * - 行顶在 +3px 时能留给内容的高度不够，就把 `[data-activity-content]` 限制成这个高度，写入
 *   `max-height` / `overflow-y: auto` / `overscroll-behavior-y: contain`，由内容自己滚动；放得下
 *   时不写约束，变矮放得下时恢复原样。
 * - 底边对齐需要向上滚但面板已到 `scrollTop = 0`（或浏览器把写入夹住）时，实际底边停在最近
 *   可达位置；日志会记下被哪种边界夹住。
 *
 * 一次点击的时序：先按帧等 `aria-expanded` 落定（前几帧读到 `false` 是正常的，也可能这一下是
 * 收起），再等详情挂载（`[data-activity-content]` 要等这次提交渲染，上游 `isExpand && expanded`），
 * 挂载后反复「量 → 算 → 写样式与滚动」直到几何连续几帧不变（终端卡片要渲染出行、面板要长到
 * 最终高度、运行中的任务还在出输出）。读者自己滚（滚轮 / 触摸 / 按键）就立刻停手，不再自动
 * 滚动，但已应用的约束保留到收起；等不到详情就放弃，不留在后台空转。
 *
 * 只改两样东西：面板元素的 `scrollTop`，以及展开内容元素上的内联 `max-height` /
 * `overflow-y` / `overscroll-behavior-y`。不包裹、不移动、不替换节点，不换类名、不加样式表、
 * 不碰 React 状态。收起、切换或卸载时把内容上的内联值逐项恢复；上游换掉面板或任务行时，
 * `isConnected` 与结构判定会认出来并安静退出。`window` 与日志回调可注入，单元测试用最小替身
 * 跑同一条时序（见 test/reveal.test.mjs）。
 */

import { isRowExpanded, jobRowOf, jobTargetsOf, rowToggleOf, sessionPanelOf } from './anchors.ts'
import type { JobTargets } from './anchors.ts'
import {
  planReveal,
  REVEAL_BOTTOM_INSET_PX,
  REVEAL_EPSILON_PX,
  TITLE_ROW_TOP_INSET_PX,
} from './plan.ts'

/**
 * 等「点开之后详情挂载」的上限（帧）。详情要等观察流的第一帧，通常几十毫秒；按 60fps 折算
 * 这里约 1.5 秒，慢链路也够，等不到就放弃。
 */
const WAIT_FRAMES = 90

/**
 * 点击后至少等这么多帧再判定「这一下是收起」。React 在离散事件里同步提交，第一帧通常已经能读到
 * `aria-expanded="false"`；多等一帧只是给合成事件 / 过渡留余量。
 */
const SETTLE_FRAMES = 2

/**
 * 详情挂载后最多继续校正这么多帧（按 60fps 约 1.5 秒）：终端卡片要渲染出行、面板要长到最终
 * 高度、运行中的任务还在出输出。到点就收手，之后读者怎么滚都不再干涉。
 */
const ADJUST_FRAMES = 90

/** 详情与滚动位置连续这么多帧没变，才算这一轮结束。 */
const STABLE_FRAMES = 3

/**
 * 插件用到的那部分 `window`。
 *
 * 写成接口而不是直接用 `Window`：测试替身只需实现这几项，类型检查也不会被浏览器里存在、但
 * `lib.dom` 没声明在 `Window` 接口上的成员影响。
 */
export interface RevealWindow {
  /** 读计算样式：内容盒模型与边框。 */
  getComputedStyle(element: Element): CSSStyleDeclaration
  /** 排队一帧：等 React 提交展开状态、等详情挂载与几何落定。 */
  requestAnimationFrame(callback: FrameRequestCallback): number
  cancelAnimationFrame(handle: number): void
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean): void
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean): void
}

/** 一条结构化诊断日志；事件名与字段都只用于观察，不参与布局决策。 */
export interface RevealLogEvent {
  /** 事件类型：`click` / `frame` / `skip` / `settle` / `restore` / `relax` / `pending`。 */
  readonly event: string
  /** 被点行的事件项 id（`data-activity-row` 的值）。 */
  readonly row?: string
  /** 其余量：坐标、间距、滚动值、约束与夹逼原因。 */
  readonly [key: string]: unknown
}

/** 日志接收器；不传时插件不输出任何日志。 */
export type RevealLogger = (event: RevealLogEvent) => void

/** {@link installJobDetailReveal} 的选项。 */
export interface RevealOptions {
  /** 可选的结构化日志接收器。 */
  readonly log?: RevealLogger | undefined
}

/** 点击后还没收尾的那一次。 */
interface Pending {
  /** 被点的任务行。 */
  readonly row: Element
  /** 行 id，给日志用（行稍后可能被移除）。 */
  readonly rowId: string
  /** 这一次点击是展开还是收起；收起只做样式清理，不去滚动。 */
  readonly intent: 'expand' | 'collapse'
  /** 点击后已经等过的帧数。 */
  frames: number
  /** 详情挂载后已经校正过的帧数；详情还没认到时为 0。 */
  adjusted: number
  /** 上一帧的几何签名：内容高 / 可视高 / 详情高 / 滚动位置等。 */
  signature: string
  /** 连续多少帧几何没变。 */
  stable: number
  /** 最近一帧的日志字段，收手时并进 `settle` 事件。 */
  last: RevealLogEvent
}

/** 内容元素上被插件改过的内联属性原值。 */
interface StyleBackup {
  readonly maxHeight: string
  readonly overflowY: string
  readonly overscrollBehaviorY: string
}

/** 一条展开内容当前的约束记录。 */
interface Applied {
  /** 所属活动行。 */
  readonly row: Element
  /** 展开内容元素。 */
  readonly content: HTMLElement
  /** 行 id，给恢复日志用。 */
  readonly rowId: string
  /** 首次改写前的内联值；没有改动过时为 `undefined`。 */
  backup: StyleBackup | undefined
  /** 当前是否由本插件限制了内容高度。 */
  constrained: boolean
}

/**
 * 解析计算样式里的像素值。
 * @param value - 计算样式里的长度。
 * @returns 像素数；解析不出数字时按 0 处理（内边距这类可以为 0 的量）。
 */
function pixels(value: string | undefined): number {
  const parsed = Number.parseFloat(value ?? '')
  return Number.isFinite(parsed) ? parsed : 0
}

/** 日志里的数值保留两位小数，避免长浮点串刷屏。 */
function rounded(value: number): number {
  return Math.round(value * 100) / 100
}

/** 读行 id；没有时返回空串，日志仍能区分「无 id」。 */
function rowIdOf(row: Element): string {
  return row.getAttribute('data-activity-row') ?? ''
}

/** 读一个内联样式值（没设置时为空串）。 */
function inlineValue(element: HTMLElement, property: string): string {
  return element.style.getPropertyValue(property)
}

/**
 * 写一个内联样式值；空串表示移除，值没变时不写。
 * @param element - 目标元素。
 * @param property - CSS 属性名。
 * @param value - 完整 CSS 值；空串移除属性。
 */
function writeInline(element: HTMLElement, property: string, value: string): void {
  if (inlineValue(element, property) === value) return
  if (value === '') element.style.removeProperty(property)
  else element.style.setProperty(property, value)
}

/**
 * 安装「展开活动行就把底边对齐到 3px 线并保护标题行」的行为。
 *
 * 返回卸载函数：撤掉监听、停掉等待、恢复所有被改过的内联样式。同一页面装两次会得到两个独立
 * 的控制器，它们各自写同一个 `scrollTop`，所以调用方只装一次。
 * @param win - 页面窗口；测试可传替身。
 * @param options - 可选日志回调；不传时完全静默。
 * @returns 卸载函数。
 */
export function installJobDetailReveal(win: RevealWindow = window, options: RevealOptions = {}): () => void {
  /** 点了行、还在等状态与详情落定的那一次。 */
  let pending: Pending | undefined
  /** 等待循环的帧号；0 表示没有在等。 */
  let frame = 0
  /** 卸载后到达的回调一律不再动作。 */
  let disposed = false
  /** 当前所有被约束过的展开内容；切换分节展开时可能同时有多条。 */
  const applied = new Map<HTMLElement, Applied>()
  const log: RevealLogger = options.log ?? (() => {})

  const stopWait = (): void => {
    if (frame !== 0) win.cancelAnimationFrame(frame)
    frame = 0
  }

  /** 收尾当前等待并记一条 `settle`。 */
  const settlePending = (reason: string): void => {
    const done = pending
    if (done === undefined) return
    pending = undefined
    log({
      ...done.last,
      event: 'settle',
      row: done.rowId,
      reason,
      frames: done.frames,
      adjusted: done.adjusted,
      stable: done.stable,
    })
  }

  /** 首次改写内容样式前，记下三项目标属性的原内联值。 */
  const backupContentStyles = (content: HTMLElement): StyleBackup => ({
    maxHeight: inlineValue(content, 'max-height'),
    overflowY: inlineValue(content, 'overflow-y'),
    overscrollBehaviorY: inlineValue(content, 'overscroll-behavior-y'),
  })

  /**
   * 把内容上由本插件写过的内联属性恢复成原值。
   * @param entry - 约束记录。
   * @returns 是否真的恢复过（之前处于被改写状态）。
   */
  const resetContentStyles = (entry: Applied): boolean => {
    if (entry.backup === undefined) {
      entry.constrained = false
      return false
    }
    writeInline(entry.content, 'max-height', entry.backup.maxHeight)
    writeInline(entry.content, 'overflow-y', entry.backup.overflowY)
    writeInline(entry.content, 'overscroll-behavior-y', entry.backup.overscrollBehaviorY)
    entry.backup = undefined
    entry.constrained = false
    return true
  }

  /**
   * 恢复一条记录并移除跟踪。
   * @param entry - 约束记录。
   * @param reason - 日志用的原因：收起、切换、节点卸载等。
   */
  const restoreEntry = (entry: Applied, reason: string): void => {
    const changed = resetContentStyles(entry)
    applied.delete(entry.content)
    if (changed) {
      log({
        event: 'restore',
        row: entry.rowId,
        reason,
        contentConnected: entry.content.isConnected,
      })
    }
  }

  /** 检查所有已跟踪展开项，清掉已经收起、被移除或内容已卸载的记录。 */
  const cleanupInactive = (): void => {
    for (const entry of [...applied.values()]) {
      let reason: string | undefined
      if (!entry.row.isConnected) reason = 'row-removed'
      else if (!isRowExpanded(entry.row)) reason = 'row-collapsed'
      else if (!entry.content.isConnected) reason = 'content-removed'
      if (reason !== undefined) restoreEntry(entry, reason)
    }
  }

  /** 恢复所有记录；卸载时用。 */
  const restoreAll = (reason: string): void => {
    for (const entry of [...applied.values()]) restoreEntry(entry, reason)
  }

  /**
   * 找出或建立一条内容元素的约束记录。
   * @param row - 所属活动行。
   * @param content - 展开内容元素。
   * @returns 约束记录。
   */
  const ensureEntry = (row: Element, content: HTMLElement): Applied => {
    const existing = applied.get(content)
    if (existing !== undefined) {
      if (existing.row === row) return existing
      restoreEntry(existing, 'row-changed')
    }
    const entry: Applied = {
      row,
      content,
      rowId: rowIdOf(row),
      backup: undefined,
      constrained: false,
    }
    applied.set(content, entry)
    return entry
  }

  /**
   * 按计划给内容加约束，或者恢复原样。
   * @param entry - 约束记录。
   * @param plan - 本帧的滚动与约束计划。
   */
  const applyContentPlan = (entry: Applied, plan: ReturnType<typeof planReveal>): void => {
    if (plan.contentHeight === null) {
      if (resetContentStyles(entry)) log({ event: 'relax', row: entry.rowId, reason: 'fits' })
      return
    }
    if (entry.backup === undefined) entry.backup = backupContentStyles(entry.content)
    const style = win.getComputedStyle(entry.content)
    const boxSizing = style.boxSizing === 'border-box' ? 'border-box' : 'content-box'
    const chrome = pixels(style.paddingTop) + pixels(style.paddingBottom)
      + pixels(style.borderTopWidth) + pixels(style.borderBottomWidth)
    const available = Math.max(0, plan.contentHeight)
    const cssHeight = boxSizing === 'border-box' ? available : Math.max(0, available - chrome)
    writeInline(entry.content, 'max-height', `${rounded(cssHeight)}px`)
    writeInline(entry.content, 'overflow-y', 'auto')
    writeInline(entry.content, 'overscroll-behavior-y', 'contain')
    entry.constrained = true
  }

  /**
   * 量一帧、应用约束、写滚动位置，并生成几何签名与日志字段。
   * @param waiting - 当前等待轮次。
   * @param targets - 这一轮定位到的元素。
   * @returns 本帧几何签名。
   */
  const reveal = (waiting: Pending, targets: JobTargets): string => {
    const { panel, row, detail, nextRow } = targets
    const panelRect = panel.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    const contentRect = detail.getBoundingClientRect()
    const nextRect = nextRow === null ? null : nextRow.getBoundingClientRect()
    const scrollportTop = panelRect.top + panel.clientTop
    const scrollportBottom = scrollportTop + panel.clientHeight

    if (panel.clientHeight <= 0 || rowRect.height <= 0) {
      const skip: RevealLogEvent = {
        event: 'skip',
        row: waiting.rowId,
        reason: 'hidden',
        panelClientHeight: rounded(panel.clientHeight),
        rowHeight: rounded(rowRect.height),
      }
      waiting.last = skip
      log(skip)
      return waiting.signature === '' ? 'skip' : waiting.signature
    }

    const contentStyle = win.getComputedStyle(detail)
    const entry = ensureEntry(row, detail)
    const verticalBorders = pixels(contentStyle.borderTopWidth) + pixels(contentStyle.borderBottomWidth)
    // 已经限制着高度时，scrollHeight 仍是内容的完整高度；不要为了测量清掉样式，否则会打断
    // 读者在内容视口里的滚动位置。
    const naturalHeight = entry.constrained
      ? Math.max(contentRect.height, detail.scrollHeight + verticalBorders)
      : contentRect.height
    const gapAbove = contentRect.top - rowRect.bottom
    const gapBelow = nextRect === null ? 0 : nextRect.top - contentRect.bottom
    const targetHeight = nextRect === null ? 0 : nextRect.height
    const scrollBefore = panel.scrollTop
    const plan = planReveal({
      panelTop: panelRect.top,
      panelBorderTop: panel.clientTop,
      clientHeight: panel.clientHeight,
      scrollTop: scrollBefore,
      rowTop: rowRect.top,
      rowHeight: rowRect.height,
      contentTop: contentRect.top,
      contentNaturalHeight: naturalHeight,
      gapAbove,
      gapBelow,
      targetHeight,
    })

    applyContentPlan(entry, plan)
    if (plan.scrollTop !== panel.scrollTop) panel.scrollTop = plan.scrollTop

    const actualScrollTop = panel.scrollTop
    const rowAfter = row.getBoundingClientRect()
    const contentAfter = detail.getBoundingClientRect()
    const nextAfter = nextRow === null ? null : nextRow.getBoundingClientRect()
    const bottomEdge = nextAfter === null ? contentAfter.bottom : nextAfter.bottom
    const bottomMargin = scrollportBottom - bottomEdge
    const bottomLimit = scrollportTop + panel.clientHeight - REVEAL_BOTTOM_INSET_PX
    const rowInset = rowAfter.top - scrollportTop
    let clamped: string | null = null
    if (plan.desiredScrollTop < -REVEAL_EPSILON_PX) clamped = 'scroll-top'
    else if (plan.desiredScrollTop > plan.rowScrollTopLimit + REVEAL_EPSILON_PX) clamped = 'row-top-limit'
    else if (Math.abs(actualScrollTop - plan.scrollTop) > REVEAL_EPSILON_PX) clamped = 'browser-limit'

    const summary: RevealLogEvent = {
      event: 'frame',
      row: waiting.rowId,
      frame: waiting.frames,
      rowTop: rounded(rowAfter.top),
      rowInset: rounded(rowInset),
      rowMinInset: TITLE_ROW_TOP_INSET_PX,
      target: nextAfter === null ? 'content' : 'next-row',
      targetTop: rounded(nextAfter === null ? contentAfter.top : nextAfter.top),
      targetBottom: rounded(nextAfter === null ? contentAfter.bottom : nextAfter.bottom),
      targetHeight: rounded(targetHeight),
      gapAbove: rounded(gapAbove),
      gapBelow: rounded(gapBelow),
      contentNatural: rounded(naturalHeight),
      contentHeight: rounded(contentAfter.height),
      contentLimit: rounded(plan.maxContentHeight),
      contentConstraint: plan.contentHeight === null ? null : rounded(plan.contentHeight),
      constrained: plan.constrained,
      bottomEdge: rounded(bottomEdge),
      bottomLimit: rounded(bottomLimit),
      bottomMargin: rounded(bottomMargin),
      aligned: Math.abs(bottomMargin - REVEAL_BOTTOM_INSET_PX) <= REVEAL_EPSILON_PX,
      rowProtected: rowInset >= TITLE_ROW_TOP_INSET_PX - REVEAL_EPSILON_PX,
      scrollBefore: rounded(scrollBefore),
      desiredScrollTop: rounded(plan.desiredScrollTop),
      plannedScrollTop: rounded(plan.scrollTop),
      rowScrollTopLimit: rounded(plan.rowScrollTopLimit),
      actualScrollTop: rounded(actualScrollTop),
      scrollClamped: clamped,
      panelScrollHeight: rounded(panel.scrollHeight),
      panelClientHeight: rounded(panel.clientHeight),
    }
    waiting.last = summary
    log(summary)
    return [
      Math.round(panel.scrollHeight),
      Math.round(panel.clientHeight),
      Math.round(rowAfter.top),
      Math.round(naturalHeight),
      Math.round(contentAfter.height),
      nextAfter === null ? 'none' : Math.round(nextAfter.top),
      nextAfter === null ? 'none' : Math.round(nextAfter.bottom),
      Math.round(actualScrollTop),
      plan.constrained ? 'c' : 'f',
      plan.contentHeight === null ? 'n' : Math.round(plan.contentHeight),
    ].join(':')
  }

  /** 等待与校正循环：一帧一步。 */
  const tick = (): void => {
    frame = 0
    if (disposed) return
    const waiting = pending
    if (waiting === undefined) return
    waiting.frames += 1
    cleanupInactive()
    const panel = sessionPanelOf(waiting.row)
    if (panel === null || !waiting.row.isConnected) {
      settlePending('row-gone')
      return
    }
    const expanded = isRowExpanded(waiting.row)
    if (waiting.intent === 'collapse') {
      if (!expanded || waiting.frames >= SETTLE_FRAMES) {
        settlePending('collapsed')
        return
      }
      frame = win.requestAnimationFrame(tick)
      return
    }
    if (!expanded && waiting.frames >= SETTLE_FRAMES) {
      // 这一下是把已经展开的详情收起来，没有要露出的东西。
      settlePending('collapsed')
      return
    }
    if (expanded) {
      const targets = jobTargetsOf(waiting.row, panel)
      if (targets !== null) {
        const signature = reveal(waiting, targets)
        waiting.adjusted += 1
        waiting.stable = signature === waiting.signature ? waiting.stable + 1 : 0
        waiting.signature = signature
        if (waiting.stable >= STABLE_FRAMES || waiting.adjusted >= ADJUST_FRAMES) {
          settlePending(waiting.stable >= STABLE_FRAMES ? 'stable' : 'adjust-limit')
          return
        }
        frame = win.requestAnimationFrame(tick)
        return
      }
    }
    if (waiting.frames >= WAIT_FRAMES) {
      settlePending('wait-timeout')
      return
    }
    frame = win.requestAnimationFrame(tick)
  }

  /**
   * 捕获阶段的点击：只认任务行里的展开按钮。点停止按钮、点详情里的复制按钮都不算。
   * @param event - 页面上的点击。
   */
  const onClick = (event: Event): void => {
    const target = event.target as Element | null
    if (target === null || typeof target.closest !== 'function') return
    if (rowToggleOf(target) === null) return
    const row = jobRowOf(target)
    if (row === null) return
    const wasExpanded = isRowExpanded(row)
    stopWait()
    settlePending('replaced')
    const rowId = rowIdOf(row)
    pending = {
      row,
      rowId,
      intent: wasExpanded ? 'collapse' : 'expand',
      frames: 0,
      adjusted: 0,
      signature: '',
      stable: 0,
      last: { event: 'pending', row: rowId },
    }
    log({ event: 'click', row: rowId, intent: pending.intent })
    frame = win.requestAnimationFrame(tick)
  }

  /**
   * 读者自己滚了：立刻停手，不把镜头拽回去；已应用的约束保留到收起或卸载。
   */
  const onUserScroll = (): void => {
    if (pending === undefined) return
    stopWait()
    settlePending('user-scroll')
    cleanupInactive()
  }

  win.addEventListener('click', onClick, true)
  win.addEventListener('wheel', onUserScroll, true)
  win.addEventListener('touchstart', onUserScroll, true)
  win.addEventListener('keydown', onUserScroll, true)

  return () => {
    disposed = true
    stopWait()
    settlePending('disposed')
    restoreAll('disposed')
    win.removeEventListener('click', onClick, true)
    win.removeEventListener('wheel', onUserScroll, true)
    win.removeEventListener('touchstart', onUserScroll, true)
    win.removeEventListener('keydown', onUserScroll, true)
  }
}
