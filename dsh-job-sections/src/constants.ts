/** 前台任务跑满多久才允许出现在「前台任务」活动里（毫秒）。 */
export const FOREGROUND_SHOW_AFTER_MS = 1_000

/**
 * 一行分类不出来时最多等多久再按「后台任务」处理（毫秒）。
 *
 * 分类要靠会话事件；页面重开后，窗口之外的老任务的登记事件可能已经翻页出去了。等不到就按后台
 * 显示，保证它不会永久消失——代价是最多晚这么久才回到「后台任务」。
 */
export const CLASSIFY_GIVE_UP_MS = 2_000

/** 输出锚定的最小位移（px）：1px 以内不动，避免亚像素抖动与无意义的 `scrollTop` 写入。 */
export const PIN_EPSILON_PX = 1
