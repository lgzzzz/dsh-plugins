/**
 * 浏览器半部的全部行为：点开某一行的命令输出后，把这块输出整块滚进会话面板的可视范围。
 *
 * ## 为什么要做
 *
 * 会话面板是个 `max-height` + `overflow-y: auto` 的浮层（上游 `SessionPanel.module.css`）。
 * 后台任务的行可以点开命令输出：详情插在行下面，把内容撑高。点开时上游只改 `expanded` 状态，
 * **不碰面板的滚动位置**——行如果停在可视区靠下的位置，详情就落在可视区外面，得自己往下滚才
 * 看得到完成的输出。这里只做一件事：把详情（命令输出那一块）滚进可视范围。
 *
 * 不追求「把行顶到面板顶部」：读者要的是输出整块看得见，行停在哪儿无所谓。所以按「最少滚动」
 * 对齐——详情已经整块在里面就一动不动；下沿露不出来就只滚露不出来的那一段；上沿被盖住就往下
 * 滚回来。详情比可视区还高时没得选，只把它的顶边对齐上沿，先让开头露出来。
 *
 * 对齐时多留**一个任务行的高度**：详情下沿不再正好压在面板底边上。同一条列表里还有下一条任务
 * 时，连它的整行一起带进来（状态点、名称、时长都在），「这块已经结束、下面是下一条」一眼可见，
 * 而不是让读者怀疑输出被切掉了；已经被点到最后一条时，就多让一个行高当留白。
 *
 * ## 时序
 *
 * 一次点击要走四段：
 *
 * 1. **等状态落定**：点展开按钮只是把 React 状态翻成展开，`aria-expanded` 要等这一次提交之后
 *    才变成 `"true"`。所以点击后先按帧等，前几帧还读到 `false` 是正常的（也可能这一下是「收起」）。
 * 2. **等详情挂载**：详情（`[data-activity-content]`）要等这一次提交把展开态渲染出来才存在
 *    （上游 `isExpand && expanded`），这中间什么都测不了。等不到就放弃，不留在后台空转。
 * 3. **校正**：详情挂载的那一帧，里面的终端卡片可能还没渲染出行、面板也还没长到最终高度；运行中的任务
 *    还会继续出输出，详情一直在长高。所以接下来若干帧里反复「量 → 滚」，直到几何连续几帧不变。
 * 4. **收手**：读者自己滚一下（滚轮 / 触摸 / 按键）就立刻停手，不把镜头拽回来。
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
import { revealScrollTop } from './plan.ts'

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
  /** 读计算样式：面板的上下内边距。 */
  getComputedStyle(element: Element): CSSStyleDeclaration
  /** 排队一帧：等 React 提交展开状态、等详情挂载与几何落定。 */
  requestAnimationFrame(callback: FrameRequestCallback): number
  cancelAnimationFrame(handle: number): void
  addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean): void
  removeEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: AddEventListenerOptions | boolean): void
}

/** 点击后还没收尾的那一次。 */
interface Pending {
  /** 被点的任务行。 */
  readonly row: Element
  /** 点击后已经等过的帧数。 */
  frames: number
  /** 详情挂载后已经校正过的帧数；详情还没认到时为 0。 */
  adjusted: number
  /** 上一帧的几何签名：内容高 / 可视高 / 详情高 / 滚动位置。 */
  signature: string
  /** 连续多少帧几何没变。 */
  stable: number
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
   * 把详情（外加一个任务行的高度）整块滚进面板可视范围，并算出这一帧的几何签名。
   * @param targets - 这一轮定位到的元素。
   * @returns 几何签名：内容高 / 可视高 / 详情高 / 滚动位置。
   */
  const reveal = (targets: JobTargets): string => {
    const { panel, row, detail } = targets
    const style = win.getComputedStyle(panel)
    const paddingTop = pixels(style.paddingTop)
    const paddingBottom = pixels(style.paddingBottom)
    const panelRect = panel.getBoundingClientRect()
    const detailRect = detail.getBoundingClientRect()
    const visibleHeight = panel.clientHeight - paddingTop - paddingBottom
    // 多让出一个任务行：详情下沿不压在面板底边上，下一条任务的状态跟着露出来。
    // 下面还有任务行时按它的整行算（那一行连同详情块自己的下边距一起露出来）；
    // 已经是最后一条时就让一个行高当留白。详情本来就快占满可视区时不多让，免得把输出顶出去。
    const rowHeight = row.getBoundingClientRect().height
    const next = detail.parentElement?.nextElementSibling ?? null
    const nextBottom = next === null ? detailRect.bottom : next.getBoundingClientRect().bottom
    const withNextRow = Math.max(detailRect.bottom + rowHeight, nextBottom)
    const targetBottom = withNextRow - detailRect.top <= visibleHeight ? withNextRow : detailRect.bottom
    const target = revealScrollTop({
      panelTop: panelRect.top,
      panelBorderTop: panel.clientTop,
      paddingTop,
      paddingBottom,
      clientHeight: panel.clientHeight,
      scrollTop: panel.scrollTop,
      targetTop: detailRect.top,
      targetBottom,
    })
    if (target !== panel.scrollTop) panel.scrollTop = target
    return `${Math.round(panel.scrollHeight)}:${Math.round(panel.clientHeight)}:${Math.round(detailRect.height)}:${Math.round(panel.scrollTop)}`
  }

  /** 等待与校正循环：一帧一步。 */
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
        const signature = reveal(targets)
        waiting.adjusted += 1
        waiting.stable = signature === waiting.signature ? waiting.stable + 1 : 0
        waiting.signature = signature
        if (waiting.stable >= STABLE_FRAMES || waiting.adjusted >= ADJUST_FRAMES) {
          pending = undefined
          return
        }
        frame = win.requestAnimationFrame(tick)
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
    pending = { row, frames: 0, adjusted: 0, signature: '', stable: 0 }
    frame = win.requestAnimationFrame(tick)
  }

  /**
   * 读者自己滚了：立刻停手，不把镜头拽回去。
   */
  const onUserScroll = (): void => {
    if (pending === undefined) return
    stopWait()
    pending = undefined
  }

  win.addEventListener('click', onClick, true)
  win.addEventListener('wheel', onUserScroll, true)
  win.addEventListener('touchstart', onUserScroll, true)
  win.addEventListener('keydown', onUserScroll, true)

  return () => {
    disposed = true
    stopWait()
    pending = undefined
    win.removeEventListener('click', onClick, true)
    win.removeEventListener('wheel', onUserScroll, true)
    win.removeEventListener('touchstart', onUserScroll, true)
    win.removeEventListener('keydown', onUserScroll, true)
  }
}
