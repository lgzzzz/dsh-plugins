/**
 * 共享标识：pin / auto-title 两种 plugin record 名称。
 *
 * - PIN_RECORD：用户显式改名 pin 住的标题 seq；前缀保持旧包名，兼容旧日志。
 * - AUTO_RECORD：本插件直写自动标题的 seq；新日志用它区分“自动标题”与旧主会话改名 pin。
 */
export const PIN_RECORD = 'plugin:dsh-subagent-title-sync/title-pin' as const

/** 本插件自动标题 marker；记录被 auto marker 引用的 session/title event seq。 */
export const AUTO_RECORD = 'plugin:dsh-session-title-sync/auto-title' as const
