/**
 * 输出锚定的纯计算：输出块在屏幕上移动了多少，就把面板的 `scrollTop` 补回多少。
 *
 * 视口里的位置 = 内容里的偏移 − `scrollTop`（面板自身的位置不变）。内容里多出一段（上行插入、
 * 「已结束 N」分组头出现、行从运行中组搬到已结束组……）会让输出块下移 d，于是把 `scrollTop`
 * 也加 d，输出块就回到原来的屏幕位置；移动是负方向时同理。
 */

/** 一次补偿的输入。 */
export interface PinPlanInput {
  /** 上一次量到的输出块顶边（视口坐标）。 */
  readonly lastTop: number
  /** 这一次量到的输出块顶边（视口坐标）。 */
  readonly currentTop: number
  /** 面板当前的滚动位置。 */
  readonly scrollTop: number
  /** 面板可滚动的最大值（`scrollHeight - clientHeight`，不小于 0）。 */
  readonly maxScroll: number
  /** 视为「没动」的阈值（px），默认 1。 */
  readonly epsilon?: number
}

/**
 * 算出要让输出块回到原位置应写入的 `scrollTop`。
 * @param input - 两次测量与面板状态。
 * @returns 新的 `scrollTop`；不需要写、或已经夹到边界写不动时为 `undefined`。
 */
export function planPin(input: PinPlanInput): number | undefined {
  const epsilon = input.epsilon ?? 1
  const delta = input.currentTop - input.lastTop
  if (!Number.isFinite(delta) || Math.abs(delta) < epsilon) return undefined
  if (!Number.isFinite(input.scrollTop) || !Number.isFinite(input.maxScroll)) return undefined
  const maxScroll = Math.max(0, input.maxScroll)
  const target = Math.min(Math.max(input.scrollTop + delta, 0), maxScroll)
  if (Math.abs(target - input.scrollTop) < epsilon) return undefined
  return target
}
