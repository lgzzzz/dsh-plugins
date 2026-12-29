/**
 * 滚动目标的纯计算：只吃数字，不碰 DOM，便于逐条测。
 *
 * {@link rowScrollTop} 回答「把任务行顶到面板滚动口上沿下方 3px」的定位；{@link planReveal}
 * 回答展开后应该把面板滚到哪里，以及内容是否需要缩成内层滚动视口。
 *
 * 展开后的口径：
 *
 * - 可见内容的下沿始终对齐滚动口底边上方 3px：下面还有一条真实任务行时取它的下沿（目标块）；
 *   没有下一条任务行时不设目标块，取内容块自己的下沿。没有空白占位行。
 * - 内容自然高度超过「行停在顶边下方 3px」时能留给它的高度，就把它限制成这个高度，由内容
 *   容器自己滚动；否则保持自然高度。两种情况都按同一个底边公式滚动。
 * - **标题行保护**：任何结果都不能大于 {@link rowScrollTop} 的结果，即被点击的行最多被顶到
 *   滚动口上沿下方 3px（面板顶 + 上边框 + {@link TITLE_ROW_TOP_INSET_PX}）。内容放得下时，
 *   为了让底边对齐，行可以上移也可以下移；内容放不下时行正好停在这个上限。
 * - 底边对齐需要向上滚但面板已经到 0 时，{@link RevealPlan.desiredScrollTop} 记录期望值、
 *   {@link RevealPlan.scrollTop} 记录夹到 0 后的值，调用方据此记录「被滚动边界夹住」。
 * - 浏览器还会按 `scrollHeight - clientHeight` 再夹一次，调用方应写回后重读实际位置。
 */

/** {@link rowScrollTop} 的输入。 */
export interface RowScrollInput {
  /** 面板顶边距视口顶部的距离（px）。 */
  readonly panelTop: number
  /** 面板的上边框宽度（px）。 */
  readonly panelBorderTop: number
  /** 面板当前的 `scrollTop`（px）。 */
  readonly scrollTop: number
  /** 被点击的任务行顶边距视口顶部的距离（px）。 */
  readonly rowTop: number
}

/**
 * 标题行顶边与滚动口上沿之间保留的余量（px）：不贴住顶边，同时仍让标题行占据大部分上内边距，
 * 避免滚过的内容在面板顶部露出底部。
 */
export const TITLE_ROW_TOP_INSET_PX = 3

/**
 * 可见内容下沿与面板滚动口底边之间保留的余量（px）：与标题行顶部 3px 余量对称；按固定值
 * 计算，不随面板的下内边距变化。
 */
export const REVEAL_BOTTOM_INSET_PX = 3

/**
 * 把任务行顶到面板滚动口上沿下方 3px 需要的 `scrollTop`。
 *
 * 和旧版 `dsh-jobs-detail-reveal` 的定位口径相比，不再减掉整个上内边距，只保留 3px 顶边余量：
 * 标题行最多可以顶到 `panelTop + panelBorderTop + 3px`（实测面板顶 88px 时标题行顶边 91px），
 * 比内容区上沿（94px）多推 3px，既避免贴住面板顶边，也挡住大部分内边距带里滚过的内容。
 * 行先换算到滚动内容坐标，再减掉上边框与 3px；不够长时取 0，浏览器会再按
 * `scrollHeight - clientHeight` 夹一次。
 *
 * @param input - 面板与任务行的实测几何。
 * @returns 目标 `scrollTop`（px）。
 */
export function rowScrollTop(input: RowScrollInput): number {
  const rowOffset = input.rowTop - input.panelTop + input.scrollTop - input.panelBorderTop - TITLE_ROW_TOP_INSET_PX
  return Math.max(0, rowOffset)
}

/** {@link planReveal} 的输入：面板、任务行、内容、目标块与它们之间的实测间距。 */
export interface RevealInput extends RowScrollInput {
  /** 面板的可视高度（`clientHeight`，含上下内边距，px）。 */
  readonly clientHeight: number
  /** 被点击的任务行高度（px）。 */
  readonly rowHeight: number
  /** 内容块顶边距视口顶部的距离（px）。 */
  readonly contentTop: number
  /** 内容块的自然高度（不被内层视口限制时的高度，px）。 */
  readonly contentNaturalHeight: number
  /** 内容顶边到任务行底边的间距（px）。 */
  readonly gapAbove: number
  /** 目标块顶边到内容底边的间距；没有目标块时为 0。 */
  readonly gapBelow: number
  /** 目标块高度（下一条任务行的高度）；没有目标块时为 0。 */
  readonly targetHeight: number
}

/** {@link planReveal} 的结果。 */
export interface RevealPlan {
  /** 夹到 `[0, 行上限]` 后建议写入的 `scrollTop`（px）。 */
  readonly scrollTop: number
  /** 夹逼前为实现底边对齐希望写入的 `scrollTop`（px），可能为负或超过行上限。 */
  readonly desiredScrollTop: number
  /** 内容需要限制到的视口高度（px）；自然放得下时为 `null`。 */
  readonly contentHeight: number | null
  /** 内容是否放不下、需要内层滚动视口。 */
  readonly constrained: boolean
  /** 行停在顶边下方 3px 时能留给内容的最大高度（px，不小于 0）。 */
  readonly maxContentHeight: number
  /** 按本次输入（含内容是否受限）算出的可见底边位置（视口坐标，px）。 */
  readonly bottomEdge: number
  /** {@link rowScrollTop} 给出的行上限（px）。 */
  readonly rowScrollTopLimit: number
}

/** 比较自然高度与可用高度时的容差（px），避免亚像素舍入让约束来回抖动。 */
export const REVEAL_EPSILON_PX = 0.5

/**
 * 计算展开后的面板滚动位置与内容视口高度。
 *
 * 几何口径（视口坐标）：
 *
 * ```text
 * rowMinTop   = panelTop + panelBorderTop + 3
 * bottomLimit = panelTop + panelBorderTop + clientHeight - 3
 * maxContent  = max(0, bottomLimit - targetHeight - gapBelow - (rowMinTop + rowHeight + gapAbove))
 * ```
 *
 * 内容高度取 `min(natural, maxContent)`；底边取
 * `contentTop + 内容高度 + gapBelow + targetHeight`（没有目标块时 `targetHeight = gapBelow = 0`，
 * 底边就是内容下沿），然后把底边对齐到 `bottomLimit`，最后限制在 `[0, rowScrollTop]`。
 *
 * @param input - 面板、行、内容与目标块的实测几何。
 * @returns 滚动与内容约束计划。
 */
export function planReveal(input: RevealInput): RevealPlan {
  const borderTop = input.panelBorderTop
  const rowMinTop = input.panelTop + borderTop + TITLE_ROW_TOP_INSET_PX
  const bottomLimit = input.panelTop + borderTop + input.clientHeight - REVEAL_BOTTOM_INSET_PX
  const natural = Math.max(0, input.contentNaturalHeight)
  const rowLimit = rowScrollTop(input)
  const maxContentHeight = Math.max(
    0,
    bottomLimit - input.targetHeight - input.gapBelow - (rowMinTop + input.rowHeight + input.gapAbove),
  )
  const constrained = natural > maxContentHeight + REVEAL_EPSILON_PX
  const contentHeight = constrained ? maxContentHeight : natural
  const bottomEdge = input.contentTop + contentHeight + input.gapBelow + input.targetHeight
  const desiredScrollTop = input.scrollTop + (bottomEdge - bottomLimit)
  const scrollTop = Math.min(Math.max(0, desiredScrollTop), rowLimit)
  return {
    scrollTop,
    desiredScrollTop,
    contentHeight: constrained ? maxContentHeight : null,
    constrained,
    maxContentHeight,
    bottomEdge,
    rowScrollTopLimit: rowLimit,
  }
}
