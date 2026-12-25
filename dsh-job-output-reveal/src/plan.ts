/**
 * 滚动目标的纯计算：只吃数字，不碰 DOM，便于逐条测。
 *
 * {@link revealScrollTop} 答一个问题：要让「命令输出 + 它下面那一条任务」整块落在面板内容区的
 * 可视范围里，面板的 `scrollTop` 应该是多少。
 *
 * 几个口径：
 *
 * - 可视范围用视口坐标表示：上沿 = 面板顶 + 上边框 + 上内边距，下沿 = 面板顶 + 上边框 +
 *   `clientHeight` − 下内边距；目标块已经整块在里面时不动它（读者滚到哪儿就是哪儿）；
 * - 只要装得下，就按「最少滚动」对齐：在下面露不出来的往上滚一点，在上面被盖住的往下滚一点；
 * - 目标块本身比可视区还高时没得选，只把它的顶边对齐可视区上沿，让开头先露出来；
 * - 目标可能算出负数（上方已经没有内容），按 0 处理；浏览器还会再按
 *   `scrollHeight - clientHeight` 夹一次。
 */

/** {@link revealScrollTop} 的输入。 */
export interface RevealInput {
  /** 面板顶边距视口顶部的距离（px）。 */
  readonly panelTop: number
  /** 面板的上边框宽度（px）。 */
  readonly panelBorderTop: number
  /** 面板的上内边距（px）。 */
  readonly paddingTop: number
  /** 面板的下内边距（px）。 */
  readonly paddingBottom: number
  /** 面板的可视高度（`clientHeight`，含上下内边距，px）。 */
  readonly clientHeight: number
  /** 面板当前的 `scrollTop`（px）。 */
  readonly scrollTop: number
  /** 目标块顶边距视口顶部的距离（px）。 */
  readonly targetTop: number
  /** 目标块底边距视口顶部的距离（px）。 */
  readonly targetBottom: number
}

/**
 * 让目标块整块落进面板可视范围需要的 `scrollTop`。
 *
 * @param input - 面板与目标块的实测几何。
 * @returns 目标 `scrollTop`（px）。
 */
export function revealScrollTop(input: RevealInput): number {
  const visibleTop = input.panelTop + input.panelBorderTop + input.paddingTop
  const visibleBottom = input.panelTop + input.panelBorderTop + input.clientHeight - input.paddingBottom
  const height = input.targetBottom - input.targetTop
  let delta = 0
  if (height > visibleBottom - visibleTop || input.targetTop < visibleTop) {
    // 装不下（没得选）或上沿被盖住：把目标块的顶边对齐到可视区上沿。
    delta = input.targetTop - visibleTop
  } else if (input.targetBottom > visibleBottom) {
    // 装得下但下沿露不出来：只滚动露不出来的那一段。
    delta = input.targetBottom - visibleBottom
  }
  return Math.max(0, input.scrollTop + delta)
}
