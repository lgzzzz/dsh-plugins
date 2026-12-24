/**
 * 直接调用辅助模型生成标题。
 *
 * 照官方 `executeSessionTitleLlm` 的执行策略（route 准备、输入字节上限、
 * 输出 token 上限、端到端超时、取消、流组装），但**不写**
 * `session/title-llm-request` 事件：v4 格式校验要求该事件的 messageSeqs 引用更早的
 * 原始 human user/message 且内容与之对应；本插件把 user + agent-message 的拷贝统一按
 * 人类消息形态直接交给辅助模型，无法也不应伪造该事件。
 *
 * 返回完整 `FinishReason`（含 error / aborted），由 parseTitle 拒绝。
 */
import type { AuxiliarySlot } from '@deepseek-ai/dsh-auxiliary-model'
import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, FinishReason, GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionTitleModelIdentity, SessionTitleProviderRequest } from '@deepseek-ai/dsh-session-title'
// 仅类型：把 'session-title' 加入 LlmRequestPurposeMap（index.ts 也仍 import bindSessionTitleModel）。
import type {} from '@deepseek-ai/dsh-session-title-llm'
import { deadline } from '@deepseek-ai/dsh-timeout'
import type { ResolvedTitleSyncConfig } from './config.ts'

/** 标题辅助请求的超时 reason code（沿用官方）。 */
export const SESSION_TITLE_TIMEOUT_CODE = 'SESSION_TITLE_TIMEOUT'

/** 标题模型调用需要的最小输入：系统提示词、已裁剪 input、实际纳入的 seq。 */
export interface TitleLlmPreparedInput {
  /** 系统提示词。 */
  readonly system: string
  /** 已按 maxInputBytes 裁好的 JSON framing 用户输入。 */
  readonly input: string
  /** 实际纳入 input 的消息 seq（升序）。 */
  readonly messageSeqs: readonly SessionSeq[]
}

/** 标题模型调用的结果；finish 是完整 FinishReason（可含 error / aborted）。 */
export interface TitleLlmResponse {
  readonly blocks: readonly ContentBlock[]
  readonly finish: FinishReason
  readonly model: SessionTitleModelIdentity
}

/**
 * 直接执行一次标题辅助请求（不写 session/title-llm-request）。
 *
 * @param ctx - 宿主 Context（需 llm 服务）。
 * @param config - 校验后的配置（maxInputBytes / maxOutputTokens / timeoutMs）。
 * @param request - session / route / currentTitle / signal。
 * @param prepared - system / input / messageSeqs（messageSeqs 必须非空）。
 * @param slot - apply 里 bindSessionTitleModel(ctx, 'builtin') 取得的共享槽。
 * @returns 组装好的 blocks、完整 FinishReason 与 route 身份。
 */
export async function executeTitleLlm(
  ctx: Context,
  config: ResolvedTitleSyncConfig,
  request: SessionTitleProviderRequest,
  prepared: TitleLlmPreparedInput,
  slot: AuxiliarySlot,
): Promise<TitleLlmResponse> {
  request.signal.throwIfAborted()
  if (prepared.messageSeqs.length === 0) {
    throw new Error('dsh-session-title-sync: at least one source message is required')
  }
  const inputBytes = Buffer.byteLength(prepared.input, 'utf8')
  if (inputBytes > config.maxInputBytes) {
    throw new Error(
      `dsh-session-title-sync: input is ${inputBytes} bytes, exceeding maxInputBytes ${config.maxInputBytes}`,
    )
  }
  const messages = [createUserMessage({
    content: [{ type: 'text', text: prepared.input }],
    source: { kind: 'dsh-session-title-llm' },
  })]

  using callDeadline = deadline(request.signal, config.timeoutMs, SESSION_TITLE_TIMEOUT_CODE)
  // provider 调用带来的调度路由优先；没有时退回当前会话已记录的 request header。
  const headerConfig = request.session.requestHeader()?.config
  const primaryRoute = request.route ?? (headerConfig === undefined
    ? undefined
    : { provider: headerConfig.provider, model: headerConfig.model })
  const { route, configure } = await slot.resolve(primaryRoute, callDeadline.signal)
  const call = await ctx.llm.prepareCall(
    { ...route, maxTokens: config.maxOutputTokens },
    callDeadline.signal,
    configure,
  )
  const options: GenerateOptions = {
    ...call.config,
    messages,
    system: prepared.system,
    sessionId: request.session.id,
    purpose: 'session-title',
    signal: callDeadline.signal,
  }
  callDeadline.signal.throwIfAborted()
  const assembler = new BlockAssembler()
  for await (const chunk of call.stream(options)) {
    callDeadline.signal.throwIfAborted()
    assembler.push(chunk)
  }
  callDeadline.signal.throwIfAborted()
  return { blocks: assembler.blocks(), finish: assembler.finish, model: route }
}
