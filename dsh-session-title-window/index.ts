/**
 * dsh-session-title-window：窗口版 all-prompts 标题 provider。
 *
 * 官方 all-prompts 把截至当前的全部合格用户消息都装进输入，历史增长后会在
 * maxInputBytes 处抛错（只 logger.warn，不落 session 事件），自动标题停更。
 * 本插件用同一个 SessionTitleService provider 契约注册替代实现：maxInputBytes
 * 是 4096 字节硬上限；输入从最新的 user 消息往前装填，不再补首条。最新一条单独
 * 都放不下时，只返回该条并在这次执行里把配置的 maxInputBytes 放宽到输入字节数，
 * 避免执行器的校验挡掉兜底。messageSeqs 只包含窗口内的 seq。它不修改官方包，
 * 也不直接写 session/title（由服务校验后接受）。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { SessionTitleProviderId } from '@deepseek-ai/dsh-session-title'
import {
  bindSessionTitleModel,
  executeSessionTitleLlm,
  SessionTitleLlmConfigFields,
} from '@deepseek-ai/dsh-session-title-llm'
import type { TitleWindowConfig } from './src/config.ts'
import { MAX_INPUT_BYTES, resolveTitleWindowConfig } from './src/config.ts'
import { systemPrompt, titleFromResponse } from './src/prompt.ts'
import { frameMessages, windowMessages } from './src/window.ts'

/** 插件名，同时作为 SessionTitleProviderId 的来源；必须是纯字符串字面量。 */
export const name = 'dsh-session-title-window'

/** 需要的服务：标题服务、共享 LLM 执行器、会话服务（与官方 all-prompts 一致）。 */
export const inject = ['sessionTitle', 'llm', 'sessions']

/** Loader config 类型：五个必填字段。 */
export type Config = TitleWindowConfig

/** Loader / 配置编辑器 schema：maxInputBytes 受 4096 上限约束，其余执行控制复用共享 schema；五个字段均必填。 */
export const Config: z<Config> = z.object({
  targetWords: z.number().step(1).min(1).required(),
  targetCjkCharacters: z.number().step(1).min(1).required(),
  maxInputBytes: z.number().step(1).min(1).max(MAX_INPUT_BYTES).required(),
  maxOutputTokens: SessionTitleLlmConfigFields.maxOutputTokens,
  timeoutMs: SessionTitleLlmConfigFields.timeoutMs,
})

/**
 * 装配窗口版 provider：校验配置、绑定共享标题槽一次，再注册唯一 provider。
 *
 * @param ctx - 宿主 Context（已声明 inject）。
 * @param config - 本插件挂载行的 config。
 */
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveTitleWindowConfig(config)
  const slot = bindSessionTitleModel(ctx, 'bundle')
  const providerId = SessionTitleProviderId(name)

  ctx.sessionTitle.register({
    id: providerId,
    automatic: 'all-prompts',
    async generate(request) {
      const anchor = request.currentTitle?.source.kind === 'provider'
        ? request.currentTitle.title
        : undefined
      const messages = windowMessages(request.messages, anchor, resolved.maxInputBytes)
      const messageSeqs = messages.map(message => message.seq)
      const input = frameMessages(messages, anchor)
      const inputBytes = Buffer.byteLength(input, 'utf8')
      const effectiveConfig = inputBytes > resolved.maxInputBytes
        ? { ...resolved, maxInputBytes: inputBytes }
        : resolved
      const response = await executeSessionTitleLlm(ctx, effectiveConfig, request, providerId, {
        slot,
        system: systemPrompt(resolved, anchor !== undefined, messages.length < request.messages.length),
        input,
        messageSeqs,
      })
      return { title: titleFromResponse(response), messageSeqs, model: response.model }
    },
  })
}
