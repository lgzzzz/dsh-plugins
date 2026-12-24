/**
 * dsh-session-title-sync：合并后的会话标题插件，同时维护主会话与子智能体会话。
 *
 * - 主会话（非 subagent，含 Lead 与团队成员）：注册 all-prompts 标题 provider，
 *   从完整日志收集 user + agent-message 两类输入（all-prompts provider 的
 *   `request.messages` 只有人类消息），按 maxInputBytes 严格裁剪后直接调用共享
 *   辅助模型；写回的 `session/title` 是官方 provider 来源。主会话里没有人类输入时
 *   的 agent-message 由 main-refresh 桥在 request/header 后调用公开的
 *   `sessionTitle.refresh()` 触发。
 * - 子智能体会话（header.origin === 'subagent'，含普通、fork 与团队成员）：保留旧
 *   subagent-title-sync 的直写状态机，user + agent-message 都会触发，75ms debounce
 *   后生成并直接 append `session/title`（source.kind === 'user' + messageSeqs: []，
 *   兼容 v4 校验），支持 pin marker、继承 pin、fallback、dispose 持久化写回、启动
 *   补查。对本插件 provider 写出的 provider 来源标题完全忽略。
 *
 * 两种会话共享同一份字节预算与模型调用实现（src/title-llm.ts，直接走辅助模型，
 * 不写 session/title-llm-request）。相关行为与限制见 README.md。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { bindSessionTitleModel } from '@deepseek-ai/dsh-session-title-llm'
import { DEFAULT_TITLE_SYNC_CONFIG, MAX_INPUT_BYTES, resolveTitleSyncConfig, type TitleSyncConfig } from './src/config.ts'
import { PROVIDER_ID, PROVIDER_ID_STRING } from './src/ids.ts'
import { installMainTitleRefresh } from './src/main-refresh.ts'
import { registerMainTitleProvider } from './src/provider.ts'
import { installTitleSync, type TitleSyncExecute } from './src/sync.ts'
import { executeTitleLlm } from './src/title-llm.ts'

/** 插件 id：patch 行与日志前缀都用它。 */
export const name = 'dsh-session-title-sync'

/** 依赖 sessions（在线会话/事件）、llm（辅助模型执行）与 sessionTitle（当前标题）。 */
export const inject = ['sessions', 'llm', 'sessionTitle']

/** 本插件注册的 SessionTitleService provider id。 */
export const OUR_PROVIDER_ID = PROVIDER_ID

/** provider id 的字符串形态。 */
export const OUR_PROVIDER_ID_STRING = PROVIDER_ID_STRING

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
 * 装配插件：校验配置 → 绑定共享 session-title 辅助模型槽 → 注册主会话 provider →
 * 安装子智能体直写控制器 → 安装主会话 agent-message 刷新桥。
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
  // 主会话 provider 与子会话直写共用这一个直接执行器。
  const execute: TitleSyncExecute = (request, prepared) =>
    executeTitleLlm(ctx, resolved, request, prepared, slot)

  // 主会话 all-prompts provider（替代被禁用官方 provider）；register 自带 ctx.effect，
  // 返回的 disposer 在下面装配失败时兜底清理。
  const disposeProvider = registerMainTitleProvider(ctx, resolved, execute)
  let refreshController: ReturnType<typeof installMainTitleRefresh> | undefined
  try {
    // 先装主会话 agent-message 刷新桥：之后 await 启动补查期间也不能漏掉
    // 主会话的 agent-message/request/header 事件。
    refreshController = installMainTitleRefresh(ctx)
    // 子智能体直写状态机：ctx.on + ctx.effect 清理 + 启动补查。
    await installTitleSync(ctx, resolved, { execute })
  } catch (error) {
    refreshController?.dispose()
    await disposeProvider()
    throw error
  }
}

export { PIN_RECORD } from './src/sync.ts'
export { LEGACY_SYNC_PROVIDER_ID, PROVIDER_ID } from './src/ids.ts'
