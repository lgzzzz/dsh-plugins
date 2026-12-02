/**
 * 滚动目标的纯计算：只吃数字，不碰 DOM，便于逐条测。
 *
 * {@link rowScrollTop} 答一个问题：把任务行顶到面板内容区顶部时，面板的 `scrollTop` 应该是多少。
 *
 * 几个口径：
 *
 * - 行换算到滚动内容坐标：视口坐标减去面板顶，再加上面板当前的 `scrollTop`；
 * - 行要落在内容区起点而不是压在面板顶边的圆角上，所以还要减掉上边框与上内边距；
 * - 内容不够长、滚不到位时取 0，浏览器自己会再按 `scrollHeight - clientHeight` 夹一次。
 */

/** {@link rowScrollTop} 的输入。 */
export interface ScrollInput {
  /** 面板顶边距视口顶部的距离（px）。 */
  readonly panelTop: number
  /** 面板的上边框宽度（px）。 */
  readonly panelBorderTop: number
  /** 面板的上内边距（px）。 */
  readonly paddingTop: number
  /** 面板当前的 `scrollTop`（px）。 */
  readonly scrollTop: number
  /** 任务行顶边距视口顶部的距离（px）。 */
  readonly rowTop: number
}

/**
 * 把任务行顶到面板内容区顶部需要的 `scrollTop`。
 *
 * @param input - 面板与任务行的实测几何。
 * @returns 目标 `scrollTop`（px）。
 */
export function rowScrollTop(input: ScrollInput): number {
  const rowOffset = input.rowTop - input.panelTop + input.scrollTop - input.panelBorderTop
  return Math.max(0, rowOffset - input.paddingTop)
}
