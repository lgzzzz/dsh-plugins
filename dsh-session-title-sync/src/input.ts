/**
 * 标题输入判定与收集（所有会话的统一标题输入）。
 *
 * 只收 `user/message` 且 source.kind 为 `user` / `agent-message` 的消息；其它来源
 * （agent-instructions、runtime-context、skill-catalog、time-context…）忽略。收集到的
 * 消息被复制成统一的人类消息形态 `{ seq, text }` 用于标题生成，原始日志事件不动，
 * 也不再暴露来源种类。
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { normalizeSessionTitle } from '@deepseek-ai/dsh-session-title'

/** 可以进入标题输入的消息来源种类。 */
export const TITLE_INPUT_SOURCE_KINDS = ['user', 'agent-message'] as const

/** 一种可以进入标题输入的来源种类。 */
export type TitleInputSourceKind = typeof TITLE_INPUT_SOURCE_KINDS[number]

/**
 * source 的宽松形态：真实事件传 `{ kind }`，测试也可直接传 kind 字符串。
 */
export type TitleInputSourceLike = { readonly kind?: unknown } | string | undefined

/** 一条纳入标题输入的 user/message 拷贝：清洗后的文本 + 原事件 seq（人类消息形态）。 */
export interface TitleInputMessage {
  readonly seq: SessionSeq
  readonly text: string
}

/** `Agent <name> sent a message: ` 前缀（官方 createAgentMessage 的第一个 text 块）。 */
const AGENT_MESSAGE_PREFIX = /^Agent\s+.+?\s+sent a message:\s*/u

/** 官方 withResultDeliveryGuidance 追加给子智能体初始任务的引导块开头。 */
const RESULT_DELIVERY_GUIDANCE_PREFIX
  = 'Your final answer is delivered automatically if your parent is still online.'

/** 取 source 的 kind；source 可以是对象或字符串。 */
function sourceKindOf(source: TitleInputSourceLike): string | undefined {
  if (typeof source === 'string') return source
  return typeof source?.kind === 'string' ? source.kind : undefined
}

/**
 * 取白名单内的来源种类；不在白名单（或形状不合法）时返回 undefined。
 * @param source - 消息 source 或 kind 字符串。
 */
export function titleInputSourceKind(source: TitleInputSourceLike): TitleInputSourceKind | undefined {
  const kind = sourceKindOf(source)
  return kind === 'user' || kind === 'agent-message' ? kind : undefined
}

/**
 * 该 source 是否属于标题输入白名单（user / agent-message）。
 * @param source - 消息 source 或 kind 字符串。
 */
export function isTitleInputSource(source: TitleInputSourceLike): boolean {
  return titleInputSourceKind(source) !== undefined
}

/** 某个 text 块是否是结果投递引导块。 */
function isResultDeliveryGuidanceBlock(block: ContentBlock): boolean {
  return block.type === 'text' && block.text.trim().startsWith(RESULT_DELIVERY_GUIDANCE_PREFIX)
}

/**
 * 把一条 user/message 的 content 清洗成标题输入文本。
 *
 * - `agent-message` 的第一个 `Agent <name> sent a message: ` 前缀 text 块被去掉；
 * - `Your final answer is delivered automatically ...` 引导块被去掉；
 * - 其余 text 块按 `\n` 连接并 trim；非 text 块不进入文本。
 *
 * @param content - 事件的 content 块（也接受已拼好的字符串，便于测试）。
 * @param source - 消息 source 或 kind 字符串；只有 agent-message 才去 Agent 前缀。
 * @returns 清洗后的文本；全部被清掉时为空字符串。
 */
export function cleanMessageContent(
  content: readonly ContentBlock[] | string,
  source?: TitleInputSourceLike,
): string {
  const kind = sourceKindOf(source)
  if (typeof content === 'string') {
    return cleanMessageText(content, kind)
  }
  let droppedAgentPrefix = false
  const kept: ContentBlock[] = []
  for (const block of content) {
    let current = block
    if (current.type === 'text') {
      if (kind === 'agent-message' && !droppedAgentPrefix) {
        const match = AGENT_MESSAGE_PREFIX.exec(current.text.trimStart())
        if (match !== null) {
          droppedAgentPrefix = true
          // 官方前缀是独立块；若前缀与正文挤在同一个 text 块里，也把前缀剥掉。
          const rest = current.text.trimStart().slice(match[0].length).trimStart()
          if (rest.length === 0) continue
          current = { ...current, text: rest }
        }
      }
      if (isResultDeliveryGuidanceBlock(current)) continue
    }
    kept.push(current)
  }
  return extractTextContent(kept, { separator: '\n' }).trim()
}

/** 纯文本输入的清洗：去首行 Agent 前缀与从引导句开始的尾部。 */
function cleanMessageText(text: string, kind: string | undefined): string {
  let cleaned = text.trim()
  if (kind === 'agent-message') {
    cleaned = cleaned.replace(/^Agent\s+.+?\s+sent a message:\s*/u, '')
  }
  const guidanceIndex = cleaned.indexOf(RESULT_DELIVERY_GUIDANCE_PREFIX)
  if (guidanceIndex >= 0) cleaned = cleaned.slice(0, guidanceIndex)
  return cleaned.trim()
}

/**
 * 从会话日志收集全部合格标题输入，按 seq 升序。
 *
 * 只认 `user/message` 且 source 为 `user` / `agent-message` 的事件；fork/seeded
 * 历史也在 readEvents() 的日志里，一并计入。清洗后为空（或只有控制字符）的消息跳过。
 *
 * @param events - `session.readEvents()` 返回的日志（不要求调用方已排序）。
 * @param throughSeq - 可选的包含式 seq 上界（调试/测试用）。
 * @returns 合格消息拷贝（`{ seq, text }`，统一人类消息形态），seq 升序；无合格输入时为空数组。
 */
export function collectTitleMessages(
  events: readonly SessionEvent[],
  throughSeq?: SessionSeq,
): TitleInputMessage[] {
  const ordered = [...events].sort((a, b) => a.seq - b.seq)
  const messages: TitleInputMessage[] = []
  for (const event of ordered) {
    if (throughSeq !== undefined && event.seq > throughSeq) break
    if (event.type !== 'user/message') continue
    const source = event.data.source
    const sourceKind = titleInputSourceKind(source)
    if (sourceKind === undefined) continue
    const text = cleanMessageContent(event.data.content, source)
    if (normalizeSessionTitle(text, Number.MAX_SAFE_INTEGER).length === 0) continue
    messages.push({ seq: event.seq, text })
  }
  return messages
}

/**
 * 会话日志里是否有至少一条合格标题输入。
 * @param events - 会话日志。
 */
export function hasTitleInput(events: readonly SessionEvent[]): boolean {
  return collectTitleMessages(events).length > 0
}
