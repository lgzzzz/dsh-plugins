/**
 * 滚动目标的纯计算：只吃数字，不碰 DOM，便于逐条测。
 *
 * {@link rowScrollTop} 沿用旧版「把任务行顶到面板内容区顶部」的定位口径；{@link revealScrollTop}
 * 在它的基础上回答：要让「详情 + 它下面那一条任务」整块落进可视范围，同时不让被点击的标题行
 * 越过可视区上沿，面板的 `scrollTop` 应该是多少。
 *
 * 几个口径：
 *
 * - 可视范围用视口坐标表示：上沿 = 面板顶 + 上边框 + 上内边距，下沿 = 面板顶 + 上边框 +
 *   `clientHeight` − 下内边距；目标块已经整块在里面时不动它（读者滚到哪儿就是哪儿）；
 * - **标题行保护**：任何结果都不能大于 {@link rowScrollTop} 的结果，即被点击的标题行最多被顶到
 *   可视区上沿；它原本在上沿之上时会被收回上沿；
 * - 详情装不下（比可视区还高）：没有空间同时容纳详情与标题行，按 {@link rowScrollTop} 把标题行
 *   顶到上沿，详情从行下方开始；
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
  /** 面板的上内边距（px）。 */
  readonly paddingTop: number
  /** 面板当前的 `scrollTop`（px）。 */
  readonly scrollTop: number
  /** 被点击的任务行顶边距视口顶部的距离（px）。 */
  readonly rowTop: number
}

/**
 * 把任务行顶到面板内容区顶部需要的 `scrollTop`。
 *
 * 和旧版 `dsh-jobs-detail-reveal` 的定位口径一致：行先换算到滚动内容坐标，再减掉上边框与上内边距，
 * 让行落在内容区起点而不是压在面板顶边的圆角上；不够长时取 0，浏览器会再按
 * `scrollHeight - clientHeight` 夹一次。
 *
 * @param input - 面板与任务行的实测几何。
 * @returns 目标 `scrollTop`（px）。
 */
export function rowScrollTop(input: RowScrollInput): number {
  const rowOffset = input.rowTop - input.panelTop + input.scrollTop - input.panelBorderTop
  return Math.max(0, rowOffset - input.paddingTop)
}

/** {@link revealScrollTop} 的输入：在标题行几何之外再带上详情目标块与面板下沿。 */
export interface RevealInput extends RowScrollInput {
  /** 面板的下内边距（px）。 */
  readonly paddingBottom: number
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
  const visibleBottom = input.panelTop + input.panelBorderTop + input.clientHeight - input.paddingBottom
  const height = input.targetBottom - input.targetTop
  if (height > visibleBottom - visibleTop) {
    // 装不下：没有空间同时容纳详情与标题行；沿用旧版标题行定位，让标题行停在可视区上沿。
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
