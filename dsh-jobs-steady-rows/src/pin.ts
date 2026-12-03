/**
 * 输出锚定的副作用层：任务从运行中转入已结束（行被搬到「已结束」组）时，如果读者正展开看着
 * 它的输出，就把面板的 `scrollTop` 补回来，让输出块停在屏幕原处。
 *
 * ## 为什么
 *
 * 上游按「运行中 → 已结束」两组渲染任务行；一条任务 settle 后，同一个 jobId 的 `<li>` 在另一组里
 * 重新挂载，展开的详情连同输出块整体搬家。面板不会跟着调整滚动位置，于是读者眼前的输出直接跳走。
 * 顺带地，别的行在输出**上方**出现或消失（又一条 >3 秒的命令插到顶部）时也是同一个问题，这里
 * 一并按「顶边不动」处理。
 *
 * ## 时序
 *
 * 1. 一个 `MutationObserver` 盯整页的结构变化（行插入 / 删除 / 搬家都在里面），合并到一帧。
 * 2. 每帧重新找「当前展开的行 → 它的输出块」，量它的顶边；和上一次比，差多少就补多少。
 * 3. 读者自己滚（或别的插件滚）时，`scroll` 事件把基线重置成新位置——镜头交给读者，不硬拽。
 * 4. 节点重建不影响：记的是坐标不是元素；行搬家后在新 DOM 里重新找到输出块接着比。
 *
 * 只改一样东西：面板的 `scrollTop`。不碰 React 状态、不加样式、不改上游产物。
 */

import { expandedOutputOf, insideTerminal } from './anchors.ts'
import type { AnchorElement, AnchorQuery } from './anchors.ts'
import { PIN_EPSILON_PX } from './constants.ts'
import { planPin } from './plan.ts'

/** 一条 mutation 记录里本插件读的字段。 */
export interface MutationRecordLike {
  /** 变化的节点。 */
  readonly target: unknown
}

/** `MutationObserver` 的最小形状。 */
export interface MutationObserverLike {
  observe(target: unknown, options: { readonly childList: true; readonly subtree: true }): void
  disconnect(): void
}

/** 页面能力（测试可注入替身）。 */
export interface PinEnvironment {
  /** 查元素：生产环境是 `document`。 */
  readonly query: AnchorQuery
  /** 观察的根：生产环境是 `document.body`（没有 body 时退回 `documentElement`）。 */
  readonly root: unknown
  /** 排一帧。 */
  requestFrame(callback: () => void): number
  /** 取消一帧。 */
  cancelFrame(handle: number): void
  /** 建一个结构变化观察器；浏览器不支持时返回 `undefined`。 */
  createObserver(callback: (records: readonly MutationRecordLike[]) => void): MutationObserverLike | undefined
  /**
   * 订阅整页的滚动（捕获阶段，`passive`）。
   * @param listener - 收到滚动事件所在元素（`event.target`）的回调。
   * @returns 退订函数。
   */
  addScrollListener(listener: (target: unknown) => void): () => void
}

/** 上一次量到的位置与它属于哪一条行。 */
interface Baseline {
  /** 输出块顶边（视口坐标）。 */
  readonly top: number
  /** 展开按钮的 `aria-label`：换了一条行的展开就重新取基线。 */
  readonly identity: string
}

/**
 * 安装「展开的输出不因行搬家而跳动」的行为。
 * @param env - 页面能力；测试可注入替身。
 * @returns 卸载函数：断开观察器、退订、取消待执行的帧。
 */
export function installOutputPin(env: PinEnvironment): () => void {
  let baseline: Baseline | undefined
  /** 最近一次看到的滚动口：只跟着它自己的滚动重设基线。 */
  let panel: AnchorElement | undefined
  let frame = 0
  let scheduled = false
  let disposed = false

  /** 按当前 DOM 重取基线，不补偿。 */
  function rebaseline(): void {
    const anchor = expandedOutputOf(env.query)
    panel = anchor?.panel
    if (anchor === undefined) {
      baseline = undefined
      return
    }
    const rect = anchor.terminal.getBoundingClientRect()
    baseline = Number.isFinite(rect.top) ? { top: rect.top, identity: anchor.identity } : undefined
  }

  /** 一帧：量输出块顶边，按差值补 `scrollTop`。 */
  function measure(): void {
    frame = 0
    scheduled = false
    if (disposed) return
    const anchor = expandedOutputOf(env.query)
    panel = anchor?.panel
    if (anchor === undefined) {
      baseline = undefined
      return
    }
    const rect = anchor.terminal.getBoundingClientRect()
    if (!Number.isFinite(rect.top) || rect.bottom - rect.top <= 0) {
      baseline = undefined
      return
    }
    if (baseline === undefined || baseline.identity !== anchor.identity) {
      baseline = { top: rect.top, identity: anchor.identity }
      return
    }
    const scroller = anchor.panel
    // 只在输出块真的落在面板可视范围里时补：读者已经滚开时再补，等于把镜头硬拽回去。
    const panelRect = scroller.getBoundingClientRect()
    const watching = rect.bottom > panelRect.top && rect.top < panelRect.bottom
    if (!watching) {
      // 读者已经滚开：这一段位移与他无关，基线一并丢掉——等他看回来再取新的。
      baseline = undefined
      return
    }
    const target = planPin({
      lastTop: baseline.top,
      currentTop: rect.top,
      scrollTop: scroller.scrollTop ?? 0,
      maxScroll: Math.max(0, (scroller.scrollHeight ?? 0) - (scroller.clientHeight ?? 0)),
      epsilon: PIN_EPSILON_PX,
    })
    if (target !== undefined && scroller.scrollTop !== undefined) {
      scroller.scrollTop = target
      // 写入可能被浏览器夹到边界：量一次再记基线，下一帧才不会重复补。
      baseline = { top: anchor.terminal.getBoundingClientRect().top, identity: anchor.identity }
      return
    }
    baseline = { top: rect.top, identity: anchor.identity }
  }

  /** 合并到下一帧。 */
  function schedule(): void {
    if (disposed || scheduled) return
    scheduled = true
    frame = env.requestFrame(measure)
  }

  const stopScroll = env.addScrollListener((target) => {
    if (disposed) return
    // 只认会话面板自己的滚动：正文、右栏、终端的滚动与这里无关。
    // 还没有锚点（没有展开的输出）时也没有基线要重设——等下一次结构变化重新取基线即可，
    // 那时取到的位置已经包含了这段滚动。
    if (panel === undefined || target !== panel) return
    rebaseline()
  })

  const observer = env.createObserver((records) => {
    if (disposed) return
    // 终端内部的流式文本不改变输出块的位置。
    if (records.length > 0 && records.every(insideTerminal)) return
    schedule()
  })
  observer?.observe(env.root, { childList: true, subtree: true })

  return () => {
    if (disposed) return
    disposed = true
    observer?.disconnect()
    stopScroll()
    if (scheduled) env.cancelFrame(frame)
    frame = 0
    scheduled = false
    baseline = undefined
    panel = undefined
  }
}
