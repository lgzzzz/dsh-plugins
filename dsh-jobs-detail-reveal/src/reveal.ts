/**
 * 浏览器半部的全部行为：点开某一行的命令输出后，把这条任务行滚到会话面板内容区顶部。
 *
 * ## 为什么要做
 *
 * 会话面板是个 `max-height` + `overflow-y: auto` 的浮层（上游 `SessionPanel.module.css`）。
 * 后台任务分区的行可以点开命令输出：详情插在行下面，把内容撑高，于是面板出现滚动条。点开时
 * 面板的 `scrollTop` 还停在原来的位置（通常在顶部），详情落在可视区外面，得自己往下滚才看得到；
 * 而「收起」这个动作（再点一次那一行）也跟着滚出了视野。把行顶到内容区顶部之后，收起按钮就在
 * 顶部，详情在它下面整块露出。
 *
 * ## 时序
 *
 * 一次点击要走三段：
 *
 * 1. **等状态落定**：点展开按钮只是把 React 状态翻成展开，`aria-expanded` 要等这一次提交之后
 *    才变成 `"true"`。所以点击后先按帧等，前几帧还读到 `false` 是正常的（也可能这一下是「收起」）。
 * 2. **等详情挂载**：详情要等观察流的第一帧输出到达才渲染（上游 `expanded && view !== undefined`），
 *    这中间什么都测不了。等不到就放弃，不留在后台空转。
 * 3. **滚动**：把行顶到内容区起点。详情已经挂载，行与详情的高度都已就位。
 *
 * ## 与上游的边界
 *
 * 只改一样东西：面板元素的 `scrollTop`。不换类名、不加样式表、不写内联样式、不碰 React 状态；
 * 插件卸载时撤掉监听并取消还在等的帧。上游把面板或任务行换掉时，`isConnected` 与结构判定会
 * 认出来并安静退出，而不是继续往一个已经不在页面上的节点上写值。
 *
 * `window` 可注入：单元测试用最小替身跑同一条时序（见 test/reveal.test.mjs）。
 */

import { isRowExpanded, jobRowOf, jobTargetsOf, rowToggleOf, sessionPanelOf } from './anchors.ts'
import type { JobTargets } from './anchors.ts'
import { rowScrollTop } from './plan.ts'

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
 * 插件用到的那部分 `window`。
 *
 * 写成接口而不是直接用 `Window`：测试替身只需实现这几项，类型检查也不会被浏览器里存在、但
 * `lib.dom` 没声明在 `Window` 接口上的成员影响。
 */
export interface RevealWindow {
  /** 读计算样式：面板的上内边距。 */
  getComputedStyle(element: Element): CSSStyleDeclaration
  /** 排队一帧：等 React 提交展开状态、等详情挂载。 */
  requestAnimationFrame(callback: FrameRequestCallback): number
  cancelAnimationFrame(handle: number): void
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean): void
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean): void
}

/** 点击后还没落定的等待状态。 */
interface Pending {
  /** 被点的任务行。 */
  readonly row: Element
  /** 已经等过的帧数。 */
  frames: number
}

/**
 * 解析计算样式里的像素值。
 * @param value - 计算样式里的长度。
 * @returns 像素数；解析不出数字时按 0 处理（内边距这类可以为 0 的量）。
 */
function pixels(value: string): number {
  const parsed = Number.parseFloat(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 安装「打开命令详情就把它露出来」的行为。
 *
 * 返回卸载函数：撤掉监听、停掉等待。函数本身不假设自己只被安装一次之外的情况——同一页面装两次
 * 会得到两个独立的控制器，它们各自写同一个 `scrollTop`，所以调用方只装一次。
 * @param win - 页面窗口；测试可传替身。
 * @returns 卸载函数。
 */
export function installJobDetailReveal(win: RevealWindow = window): () => void {
  /** 点了行、还在等状态与详情落定的那一次。 */
  let pending: Pending | undefined
  /** 等待循环的帧号；0 表示没有在等。 */
  let frame = 0
  /** 卸载后到达的回调一律不再动作。 */
  let disposed = false

  const stopWait = (): void => {
    if (frame !== 0) win.cancelAnimationFrame(frame)
    frame = 0
  }

  /**
   * 把任务行顶到面板内容区顶部。
   * @param targets - 这一轮定位到的元素。
   */
  const scrollToRow = (targets: JobTargets): void => {
    const { panel, row } = targets
    panel.scrollTop = rowScrollTop({
      panelTop: panel.getBoundingClientRect().top,
      panelBorderTop: panel.clientTop,
      paddingTop: pixels(win.getComputedStyle(panel).paddingTop),
      scrollTop: panel.scrollTop,
      rowTop: row.getBoundingClientRect().top,
    })
  }

  /** 等待循环：一帧一步，等 `aria-expanded` 落定与详情挂载，认下来就归位。 */
  const tick = (): void => {
    frame = 0
    if (disposed) return
    const waiting = pending
    if (waiting === undefined) return
    waiting.frames += 1
    const panel = sessionPanelOf(waiting.row)
    if (panel === null || !waiting.row.isConnected) {
      pending = undefined
      return
    }
    const expanded = isRowExpanded(waiting.row)
    if (!expanded && waiting.frames >= SETTLE_FRAMES) {
      // 这一下是把已经展开的详情收起来，没有要露出的东西。
      pending = undefined
      return
    }
    if (expanded) {
      const targets = jobTargetsOf(waiting.row, panel)
      if (targets !== null) {
        pending = undefined
        scrollToRow(targets)
        return
      }
    }
    if (waiting.frames >= WAIT_FRAMES) {
      pending = undefined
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
    stopWait()
    pending = { row, frames: 0 }
    frame = win.requestAnimationFrame(tick)
  }

  win.addEventListener('click', onClick, true)

  return () => {
    disposed = true
    stopWait()
    pending = undefined
    win.removeEventListener('click', onClick, true)
  }
}
