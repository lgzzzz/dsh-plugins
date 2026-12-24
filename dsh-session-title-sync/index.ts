/**
 * dsh-session-title-sync：所有会话（主会话/Lead、子智能体/团队成员以及所有 origin）
 * 统一走同一个直写标题状态机。
 *
 * 触发：`user/message` 的 source.kind 为 `user` 或 `agent-message` → 75ms debounce 后
 * 生成。生成时把这两类消息各复制一份、统一为人类消息形态 `{ seq, text }`（官方
 * `SessionTitleUserMessage` 同形）交给共享严格字节预算与辅助模型；原始日志事件不动。
 * 标题一律直接 append 为 `{ title, messageSeqs: [], source: { kind: 'user' } }`（v4 合法），
 * 并写 auto-title marker 供重启后区分自动标题与用户改名 pin。
 *
 * 本包不注册 SessionTitleService provider（官方两个 provider 由 cordis.patch.yml 禁用），
 * 不写 `session/title-llm-request`；直接调用辅助模型（src/title-llm.ts）。pin、继承 pin、
 * fallback、dispose 持久化写回、启动补查所有在线会话、失败只 warn 等行为见 README.md。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { bindSessionTitleModel } from '@deepseek-ai/dsh-session-title-llm'
import { DEFAULT_TITLE_SYNC_CONFIG, MAX_INPUT_BYTES, resolveTitleSyncConfig, type TitleSyncConfig } from './src/config.ts'
import { installTitleSync, type TitleSyncExecute } from './src/sync.ts'
import { executeTitleLlm } from './src/title-llm.ts'

/** 插件 id：patch 行与日志前缀都用它。 */
export const name = 'dsh-session-title-sync'

/** 依赖 sessions（在线会话/事件）、llm（辅助模型执行）与 sessionTitle（当前标题）。 */
export const inject = ['sessions', 'llm', 'sessionTitle']

/** 插件配置：执行限制 + 标题长度目标 + 首标题 fallback 上限。 */
export type Config = TitleSyncConfig

/**
 * Loader / 配置编辑器用的 schema，所有字段都带默认值：
 * targetWords 5、targetCjkCharacters 10、maxInputBytes 4096（1–4096）、
 * maxOutputTokens 4096、timeoutMs 60000、maxTitleBytes 80、fallbackMaxWords 5、
 * fallbackMaxBytes 40。
 */
export const Config = z.object({
  targetWords: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.targetWords),
  targetCjkCharacters: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.targetCjkCharacters),
  maxInputBytes: z.number().step(1).min(1).max(MAX_INPUT_BYTES).default(DEFAULT_TITLE_SYNC_CONFIG.maxInputBytes),
  maxOutputTokens: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.maxOutputTokens),
  timeoutMs: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.timeoutMs),
  maxTitleBytes: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.maxTitleBytes),
  fallbackMaxWords: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.fallbackMaxWords),
  fallbackMaxBytes: z.number().step(1).min(1).default(DEFAULT_TITLE_SYNC_CONFIG.fallbackMaxBytes),
})

/**
 * 装配插件：校验配置 → 绑定共享 session-title 辅助模型槽 → 安装统一标题控制器
 * （`installTitleSync` 自己用 ctx.effect 清理并做启动补查）。
 *
 * @param ctx - 宿主 Context（已声明 inject）。
 * @param config - cordis.patch.yml 里这一行的 config（缺省字段由 schema 补默认值）。
 */
export async function apply(ctx: Context, config: unknown = {}): Promise<void> {
  const parsed = Config(config ?? {}) as Config
  const resolved = resolveTitleSyncConfig(parsed)
  // 'builtin' 页：跟随 UI 里「会话标题」的辅助模型/推理等级设置（auxiliary-model-session-title）。
  const slot = bindSessionTitleModel(ctx, 'builtin')

  // 不调官方 executeSessionTitleLlm：它会写 session/title-llm-request，而 v4 校验要求
  // 该事件的 messageSeqs 引用 human user/message；本插件把 user + agent-message 的拷贝
  // 统一按人类消息形态直接交给辅助模型，直接写 session/title（不写该请求事件）。
  const execute: TitleSyncExecute = (request, prepared) =>
    executeTitleLlm(ctx, resolved, request, prepared, slot)

  // 统一直写控制器：所有 origin 会话共用；ctx.on + ctx.effect 清理 + 启动补查所有在线会话。
  await installTitleSync(ctx, resolved, { execute })
}

export { AUTO_RECORD, PIN_RECORD } from './src/ids.ts'
