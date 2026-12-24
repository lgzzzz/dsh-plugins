/**
 * 统一配置类型与校验。
 *
 * 执行限制（maxInputBytes / maxOutputTokens / timeoutMs）复用官方
 * `@deepseek-ai/dsh-session-title-llm` 的校验与上限；maxInputBytes 另有本插件的
 * 4096 字节硬上限（schema 与 resolver 双重限制）。标题长度目标和 fallback 上限由
 * 本插件自己校验。
 */
import {
  resolveSessionTitleLlmConfig,
  type ResolvedSessionTitleLlmConfig,
  type SessionTitleLlmConfig,
} from '@deepseek-ai/dsh-session-title-llm'

/** 标题输入 UTF-8 字节的硬上限；配置更大的 maxInputBytes 会被拒绝。 */
export const MAX_INPUT_BYTES = 4096

/** 本插件的完整配置形态（Loader 补默认值之后）。 */
export interface TitleSyncConfig extends SessionTitleLlmConfig {
  /** 非 CJK 标题的目标词数。 */
  readonly targetWords: number
  /** CJK 标题的目标字数。 */
  readonly targetCjkCharacters: number
  /** 任何已接受标题的最大 UTF-8 字节数。 */
  readonly maxTitleBytes: number
  /** 确定性首标题 fallback 的最大词数。 */
  readonly fallbackMaxWords: number
  /** 确定性首标题 fallback 的最大 UTF-8 字节数。 */
  readonly fallbackMaxBytes: number
}

/** 校验通过后的只读配置。 */
export interface ResolvedTitleSyncConfig extends ResolvedSessionTitleLlmConfig {
  readonly targetWords: number
  readonly targetCjkCharacters: number
  readonly maxTitleBytes: number
  readonly fallbackMaxWords: number
  readonly fallbackMaxBytes: number
}

/** `Config` schema 的默认值；schema 与测试共用同一份数字。 */
export const DEFAULT_TITLE_SYNC_CONFIG: Readonly<TitleSyncConfig> = Object.freeze({
  targetWords: 5,
  targetCjkCharacters: 10,
  maxInputBytes: 4096,
  maxOutputTokens: 4096,
  timeoutMs: 60_000,
  maxTitleBytes: 80,
  fallbackMaxWords: 5,
  fallbackMaxBytes: 40,
})

/** 校验一个正整数配置项，并原样返回。 */
function assertPositiveInteger(name: string, value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`dsh-session-title-sync: ${name} must be a positive integer`)
  }
  return value
}

/**
 * 校验完整配置：执行限制交给官方 `resolveSessionTitleLlmConfig`（它会拒绝未知键与
 * 超界的 timeout），maxInputBytes 再检查 4096 硬上限；标题目标与 fallback 上限在
 * 这里检查。
 *
 * @param config - Loader 补过默认值后的配置。
 * @returns 校验后的只读配置。
 */
export function resolveTitleSyncConfig(config: TitleSyncConfig): ResolvedTitleSyncConfig {
  if (config === null || typeof config !== 'object') {
    throw new Error('dsh-session-title-sync: configuration is required')
  }
  // 把其余键整体交给官方校验：未知键 / 误放的 provider、model 都会在那里报错。
  const {
    targetWords: rawTargetWords,
    targetCjkCharacters: rawTargetCjkCharacters,
    maxTitleBytes: rawMaxTitleBytes,
    fallbackMaxWords: rawFallbackMaxWords,
    fallbackMaxBytes: rawFallbackMaxBytes,
    ...execution
  } = config
  const resolvedExecution = resolveSessionTitleLlmConfig(execution)
  if (resolvedExecution.maxInputBytes > MAX_INPUT_BYTES) {
    throw new Error(`dsh-session-title-sync: maxInputBytes must not exceed ${MAX_INPUT_BYTES}`)
  }
  const targetWords = assertPositiveInteger('targetWords', rawTargetWords)
  const targetCjkCharacters = assertPositiveInteger('targetCjkCharacters', rawTargetCjkCharacters)
  const maxTitleBytes = assertPositiveInteger('maxTitleBytes', rawMaxTitleBytes)
  const fallbackMaxWords = assertPositiveInteger('fallbackMaxWords', rawFallbackMaxWords)
  const fallbackMaxBytes = assertPositiveInteger('fallbackMaxBytes', rawFallbackMaxBytes)
  if (fallbackMaxBytes > maxTitleBytes) {
    throw new Error('dsh-session-title-sync: fallbackMaxBytes must not exceed maxTitleBytes')
  }
  return Object.freeze({
    ...resolvedExecution,
    targetWords,
    targetCjkCharacters,
    maxTitleBytes,
    fallbackMaxWords,
    fallbackMaxBytes,
  })
}
