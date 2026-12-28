/**
 * 滚动目标的纯计算：只吃数字，不碰 DOM，便于逐条测。
 *
 * {@link rowScrollTop} 回答「把任务行顶到面板滚动口上沿下方 3px」的定位；{@link revealScrollTop}
 * 在它的基础上回答：要让「详情 + 它下面那一条任务」整块落进可视范围，同时不让被点击的标题行
 * 越过滚动口上沿，面板的 `scrollTop` 应该是多少。
 *
 * 几个口径：
 *
 * - 可视范围用视口坐标表示：上沿 = 面板顶 + 上边框 + 上内边距，下沿 = 面板顶 + 上边框 +
 *   `clientHeight` − {@link REVEAL_BOTTOM_INSET_PX}（固定 3px 底部余量）；目标块已经整块在
 *   里面时不动它（读者滚到哪儿就是哪儿）；
 * - **标题行保护**：任何结果都不能大于 {@link rowScrollTop} 的结果，即被点击的标题行最多被顶到
 *   滚动口上沿下方 3px（面板顶 + 上边框 + {@link TITLE_ROW_TOP_INSET_PX}）；它原本在上沿之上
 *   时会被收回上沿。相比内容区上沿，标题行多吃掉 `上内边距 − 3px`，既占去大部分内边距带、
 *   避免滚过的内容在面板顶部露出，又在面板顶边保留 3px 余量；
 * - 详情装不下（比可视区还高）：没有空间同时容纳详情与标题行，按 {@link rowScrollTop} 把标题行
 *   顶到滚动口上沿下方 3px，详情从行下方开始；
 * - 详情装得下：按「最少滚动」对齐——在下面露不出来的往上滚一点，在上面被盖住的往下滚一点，
 *   再受标题行上沿钳制；
 * - 目标可能算出负数（上方已经没有内容），按 0 处理；浏览器还会再按
 *   `scrollHeight - clientHeight` 夹一次。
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
 * 详情目标块下沿与面板滚动口底边之间保留的余量（px）：与标题行顶部 3px 余量对称；下沿按这个
 * 固定值计算，不随面板的下内边距变化。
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

/** {@link revealScrollTop} 的输入：在标题行几何之外再带上详情目标块与面板下沿。 */
export interface RevealInput extends RowScrollInput {
  /** 面板的上内边距（px）；用于详情目标块的可视区上沿。 */
  readonly paddingTop: number
  /** 面板的可视高度（`clientHeight`，含上下内边距，px）。 */
  readonly clientHeight: number
  /** 目标块顶边距视口顶部的距离（px）。 */
  readonly targetTop: number
  /** 目标块底边距视口顶部的距离（px）。 */
  readonly targetBottom: number
}

/**
 * 让目标块整块落进面板可视范围、同时不把标题行顶出上沿所需的 `scrollTop`。
 *
 * @param input - 面板、任务行与目标块的实测几何。
 * @returns 目标 `scrollTop`（px）。
 */
export function revealScrollTop(input: RevealInput): number {
  const visibleTop = input.panelTop + input.panelBorderTop + input.paddingTop
  const visibleBottom = input.panelTop + input.panelBorderTop + input.clientHeight - REVEAL_BOTTOM_INSET_PX
  const height = input.targetBottom - input.targetTop
  if (height > visibleBottom - visibleTop) {
    // 装不下：没有空间同时容纳详情与标题行；让标题行停在滚动口上沿下方 3px。
    return rowScrollTop(input)
  }
  let delta = 0
  if (input.targetTop < visibleTop) {
    // 上沿被盖住：往回滚，让详情顶边回到可视区。
    delta = input.targetTop - visibleTop
  } else if (input.targetBottom > visibleBottom) {
    // 下沿露不出来：只滚动露不出来的那一段。
    delta = input.targetBottom - visibleBottom
  }
  const target = Math.max(0, input.scrollTop + delta)
  // 详情装得下也不能为了露出下沿把标题行顶出上沿；行原本在上沿之上时收回上沿。
  return Math.min(target, rowScrollTop(input))
}
