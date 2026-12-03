/** 一行要跑满多久才允许进入「后台任务」分区。 */
export const HOLD_MS = 3_000

/** 输出锚定的最小位移（px）：1px 以内不动，避免亚像素抖动与无意义的 `scrollTop` 写入。 */
export const PIN_EPSILON_PX = 1
