/**
 * 共享标识：provider id 与 pin marker。
 *
 * provider id 单独放在这里，避免 `sync.ts` 与 `provider.ts` 互相 import；
 * pin marker 的前缀仍是旧包名，用于兼容已经写入日志的旧 pin 记录。
 */
import { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title'

/** 本插件注册的 SessionTitleService provider id（也是 session/title source.provider）。 */
export const PROVIDER_ID: SessionTitleProviderId = SessionTitleProviderId('dsh-session-title-sync')

/** provider id 的字符串形态（日志、测试与对照用）。 */
export const PROVIDER_ID_STRING = 'dsh-session-title-sync' as const

/** 旧 subagent 标题包的 provider id；旧日志里的 provider 来源标题也要被直写控制器忽略。 */
export const LEGACY_SYNC_PROVIDER_ID: SessionTitleProviderId = SessionTitleProviderId('dsh-subagent-title-sync')

/** 旧 sync provider id 的字符串形态。 */
export const LEGACY_SYNC_PROVIDER_ID_STRING = 'dsh-subagent-title-sync' as const

/**
 * pin marker：用户显式改名（session/title source.kind === 'user' 且非本插件写入）时，
 * 记录被 pin 的标题 seq。字符串保持旧包记法，兼容旧日志里的 pin 记录。
 */
export const PIN_RECORD = 'plugin:dsh-subagent-title-sync/title-pin' as const
