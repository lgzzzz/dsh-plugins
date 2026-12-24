/**
 * dsh-session-title-window 的配置类型与校验。
 *
 * 对齐官方 all-prompts provider 的五个必填字段；不提供库默认值，
 * 由挂载行的 config 显式给出。maxInputBytes 另有本插件的 4096 字节硬上限。
 */
import type {
  ResolvedSessionTitleLlmConfig,
  SessionTitleLlmConfig,
} from '@deepseek-ai/dsh-session-title-llm'
import { resolveSessionTitleLlmConfig } from '@deepseek-ai/dsh-session-title-llm'

/** 标题输入 UTF-8 字节的硬上限；配置更大的 maxInputBytes 会被拒绝。 */
export const MAX_INPUT_BYTES = 4096

/** 标题长度目标（只进入 system prompt，不硬截断标题）。 */
export interface TitleLengthTargets {
  readonly targetWords: number
  readonly targetCjkCharacters: number
}

/** Loader config：共享执行控制 + 本 provider 自己的标题长度目标。 */
export interface TitleWindowConfig extends SessionTitleLlmConfig, TitleLengthTargets {}

/** 校验后的不可变配置。 */
export interface ResolvedTitleWindowConfig extends ResolvedSessionTitleLlmConfig, TitleLengthTargets {}

/**
 * 校验一个正整数标题长度目标。
 *
 * @param name - 字段名。
 * @param value - 待校验值。
 * @returns 原值。
 */
export function assertTitleTarget(
  name: 'targetWords' | 'targetCjkCharacters',
  value: number,
): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`dsh-session-title-window: ${name} must be a positive integer`)
  }
  return value
}

/**
 * 校验完整配置：先拆出本 provider 的 target 字段，再把其余三个执行控制交给
 * 共享的 resolveSessionTitleLlmConfig（它拒绝未知键）。
 *
 * @param config - Loader 传入的未经校验的配置。
 * @returns 含 target 字段的已校验配置。
 */
export function resolveTitleWindowConfig(config: TitleWindowConfig): ResolvedTitleWindowConfig {
  if (config === null || typeof config !== 'object') {
    throw new Error('dsh-session-title-window: configuration is required')
  }
  const { targetWords, targetCjkCharacters, ...execution } = config
  const resolved = resolveSessionTitleLlmConfig(execution)
  if (resolved.maxInputBytes > MAX_INPUT_BYTES) {
    throw new Error(`dsh-session-title-window: maxInputBytes must not exceed ${MAX_INPUT_BYTES}`)
  }
  return {
    ...resolved,
    targetWords: assertTitleTarget('targetWords', targetWords),
    targetCjkCharacters: assertTitleTarget('targetCjkCharacters', targetCjkCharacters),
  }
}
