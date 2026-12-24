/**
 * dsh-subagent-title-sync：让 `header.origin === 'subagent'` 的会话也拥有随对话
 * 更新的标题。
 *
 * 官方 session-title 服务只把 source.kind === 'user' 的 user/message 当标题输入，
 * 子智能体收到的 `agent-message`（relay）因此没有标题。本插件只补子智能体会话：
 * 监听 user/message + request/header，用 session-title 的共享辅助模型槽生成
 * `session/title`。v4 校验要求 messageSeqs 引用 human user/message，所以本插件写的
 * 标题一律是 source.kind === 'user' + messageSeqs: []（官方服务会因此把它当 pin，
 * 不再自动碰子会话标题）；用户显式改名另由 pin marker 记录。
 * 根会话的现有标题行为完全不动。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { bindSessionTitleModel } from '@deepseek-ai/dsh-session-title-llm'
import { DEFAULT_TITLE_SYNC_CONFIG, resolveTitleSyncConfig, type TitleSyncConfig } from './src/config.ts'
import { installTitleSync, OUR_PROVIDER_ID, type TitleSyncExecute } from './src/sync.ts'
import { executeTitleLlm } from './src/title-llm.ts'

/** 插件 id：patch 行与日志前缀都用它。 */
export const name = 'dsh-subagent-title-sync'

/** 依赖 sessions（在线会话/事件）、llm（辅助模型执行）与 sessionTitle（当前标题）。 */
export const inject = ['sessions', 'llm', 'sessionTitle']

/** 插件配置：执行限制 + 标题长度目标 + 首标题 fallback 上限。 */
export type Config = TitleSyncConfig

/**
 * Loader / 配置编辑器用的 schema，所有字段都带默认值：
 * targetWords 5、targetCjkCharacters 10、maxInputBytes 4096、maxOutputTokens 4096、
 * timeoutMs 60000、maxTitleBytes 80、fallbackMaxWords 5、fallbackMaxBytes 40。
 */
export const Config = z.object({
  targetWords: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.targetWords),
  targetCjkCharacters: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.targetCjkCharacters),
  maxInputBytes: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.maxInputBytes),
  maxOutputTokens: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.maxOutputTokens),
  timeoutMs: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.timeoutMs),
  maxTitleBytes: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.maxTitleBytes),
  fallbackMaxWords: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.fallbackMaxWords),
  fallbackMaxBytes: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.fallbackMaxBytes),
})

/**
 * 装配插件：校验配置，绑定共享 session-title 辅助模型槽，安装标题同步。
 *
 * @param ctx - 宿主 Context（已声明 inject）。
 * @param config - cordis.patch.yml 里这一行的 config（缺省字段由 schema 补默认值）。
 */
export async function apply(ctx: Context, config: unknown = {}): Promise<void> {
  const parsed = Config(config ?? {}) as Config
  const resolved = resolveTitleSyncConfig(parsed)
  // 'builtin' 页：跟随 UI 里「会话标题」的辅助模型/推理等级设置（auxiliary-model-session-title）。
  const slot = bindSessionTitleModel(ctx, 'builtin')
  // 不调官方 executeSessionTitleLlm：它会写 session/title-llm-request，而 v4 校验
  // 要求该事件的 messageSeqs 引用 human user/message，子智能体会话没有这种输入。
  // 直接走同一套辅助模型调用，仅不写那个事件；标题本身按 user + messageSeqs:[] 写。
  const execute: TitleSyncExecute = (request, prepared) =>
    executeTitleLlm(ctx, resolved, request, prepared, slot)
  await installTitleSync(ctx, resolved, { execute })
}

export { OUR_PROVIDER_ID }
export { PIN_RECORD } from './src/sync.ts'
