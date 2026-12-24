/**
 * 标题提示词、输入 JSON framing、严格字节预算与模型输出解析。
 *
 * prompt 结构、framing 结构、整行星号剥离与 finish 拒绝规则都对齐官方
 * all-prompts；输入由 collector 收集 user + agent-message 的拷贝并统一为人类消息
 * 形态 `{ seq, text }`，超预算时按严格 fitInput 从最旧丢起并在只剩最新一条时
 * UTF-8 安全截断。
 */
import type { ContentBlock, FinishReason } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import type { SessionSeq } from '@deepseek-ai/dsh-session'
import { normalizeSessionTitle, truncateTitleUtf8 } from '@deepseek-ai/dsh-session-title'
import type { TitleInputMessage } from './input.ts'

/** 标题长度目标（只取 systemPrompt 需要的两项）。 */
export interface TitleLengthTargets {
  readonly targetWords: number
  readonly targetCjkCharacters: number
}

/**
 * 生成标题的系统指令。hasCurrentTitle 为 true 时追加官方 all-prompts 的
 * 「主题未变就原样保留」稳定性段落；omitted 为 true 时说明部分较早消息因输入
 * 预算被省略（没有 currentTitle 可引用时，省略说明不提 current title）。
 *
 * @param config - 目标词数 / CJK 字数。
 * @param hasCurrentTitle - 是否存在可锚定的当前标题（本插件自动标题 / provider 都算；
 *   fallback 不锚定）。
 * @param omitted - 是否因输入预算漏掉了较早的消息。
 */
export function systemPrompt(
  config: TitleLengthTargets,
  hasCurrentTitle: boolean,
  omitted = false,
): string {
  return [
    'Create a concise title for an AI coding-assistant session from the supplied messages.',
    'Return only the title on one line, **in plain text of natural language**, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.',
    'Use the language of the messages.',
    `Aim for about ${config.targetWords} words in non-CJK languages or ${config.targetCjkCharacters} CJK characters.`,
    'If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.',
    ...hasCurrentTitle ? [
      'An existing title is supplied as currentTitle. If it still accurately describes the main topic or task, return it exactly unchanged.',
      'Follow-up questions, additional details within the same topic, acknowledgements such as "thanks", and requests to continue do not by themselves justify a title change.',
      'Do not reword, polish, shorten, or replace synonyms in an adequate title. Keeping its exact wording takes priority over the target length.',
      'Change the title only when the messages materially change or expand the main topic or task so that the existing title is no longer accurate.',
    ] : [],
    ...omitted ? [
      hasCurrentTitle
        ? 'Some earlier messages were omitted for input length; use only the supplied messages and the current title.'
        : 'Some earlier messages were omitted for input length; use only the supplied messages.',
    ] : [],
  ].join('\n')
}

/**
 * 把统一为人类消息形态的消息数组（每项 `{ seq, text }`）用 JSON 包起来，避免用户
 * 文本破坏结构分隔符。有 currentTitle 锚点时使用 `{currentTitle, messages}` 对象
 * framing，否则用 messages 数组。
 *
 * @param messages - 实际纳入的人类消息拷贝（seq + 清洗后文本）。
 * @param currentTitle - 可锚定的现有非 fallback 标题；fallback 不传。
 */
export function buildInput(
  messages: readonly TitleInputMessage[],
  currentTitle?: string,
): string {
  if (currentTitle !== undefined) {
    return `Update the session title from this JSON object:\n${JSON.stringify({ currentTitle, messages })}`
  }
  return `Generate the session title from this JSON array of messages:\n${JSON.stringify(messages)}`
}

/** `fitInput` 的选项。 */
export interface FitInputOptions {
  /** 可锚定的现有非 fallback 标题；fallback 不传。 */
  readonly currentTitle?: string
  /** UTF-8 字节预算（对应 maxInputBytes）。 */
  readonly maxInputBytes: number
}

/** 预算裁剪后的输入与它实际包含的消息 seq。 */
export interface FittedInput {
  readonly input: string
  readonly messages: readonly TitleInputMessage[]
  readonly messageSeqs: readonly SessionSeq[]
  /** 最新一条仍超预算，文本是否经过 UTF-8 安全截断。 */
  readonly truncated: boolean
}

const EMPTY_FITTED: FittedInput = { input: '', messages: [], messageSeqs: [], truncated: false }

/**
 * 在 maxInputBytes 内构造 JSON framing 输入。
 *
 * 从最新消息往前累加，直到再加一条更旧消息就超预算时立即停止；因此结果是最长
 * 可容纳后缀，只处理预算内的消息（不再从最旧逐个尝试剩余全量后缀）。
 * 最新一条单独仍超时，就对最新文本做 UTF-8 安全截断（不会切开代理对/多字节
 * 字符）。若连空文本 framing 都放不下，返回空结果（messageSeqs 为空 → 调用方
 * 不应发模型请求）。
 *
 * @param messages - 全部合格标题输入，seq 升序。
 * @param options - 锚点与字节预算。
 * @returns 实际 input、纳入的消息与它们的 seq。
 */
export function fitInput(
  messages: readonly TitleInputMessage[],
  options: FitInputOptions,
): FittedInput {
  const { currentTitle, maxInputBytes } = options
  if (!Number.isInteger(maxInputBytes) || maxInputBytes <= 0) {
    throw new Error('dsh-session-title-sync: maxInputBytes must be a positive integer')
  }
  if (messages.length === 0) return EMPTY_FITTED

  const tail: TitleInputMessage[] = []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    const candidate = [message, ...tail]
    if (Buffer.byteLength(buildInput(candidate, currentTitle), 'utf8') > maxInputBytes) break
    tail.unshift(message)
  }
  if (tail.length > 0) {
    return {
      input: buildInput(tail, currentTitle),
      messages: tail,
      messageSeqs: tail.map(message => message.seq),
      truncated: false,
    }
  }

  // 最新一条单独仍然超预算：对它的 text 做 UTF-8 安全截断。
  const newest = messages[messages.length - 1]!
  const emptyTextInput = buildInput([{ ...newest, text: '' }], currentTitle)
  if (Buffer.byteLength(emptyTextInput, 'utf8') > maxInputBytes) return EMPTY_FITTED

  let low = 0
  let high = Buffer.byteLength(newest.text, 'utf8')
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const text = truncateTitleUtf8(newest.text, mid)
    const input = buildInput([{ ...newest, text }], currentTitle)
    if (Buffer.byteLength(input, 'utf8') <= maxInputBytes) low = mid
    else high = mid - 1
  }
  const text = low === 0 ? '' : truncateTitleUtf8(newest.text, low)
  if (normalizeSessionTitle(text, Number.MAX_SAFE_INTEGER).length === 0) return EMPTY_FITTED
  const truncated: TitleInputMessage = { ...newest, text }
  return {
    input: buildInput([truncated], currentTitle),
    messages: [truncated],
    messageSeqs: [newest.seq],
    truncated: true,
  }
}

/** 整行星号强调，如 `**Title**`。 */
const EMPHASIS_WRAPPER = /^(?<marker>\*{1,3})(?<inner>\S(?:.*\S)?)\k<marker>$/u

/**
 * 取模型输出里的标题：第一个非空行，并剥掉包住整行的星号强调。
 *
 * @param text - 模型输出的文本块拼接结果。
 * @returns 候选标题行（尚未做控制字符清洗/字节截断）。
 */
export function titleFromOutput(text: string): string {
  const line = text.split(/\r?\n/u).map(item => item.trim()).find(item => item.length > 0) ?? ''
  const groups = EMPHASIS_WRAPPER.exec(line)?.groups
  const marker = groups?.['marker']
  const inner = groups?.['inner']
  return marker === undefined || inner === undefined || inner.includes(marker) ? line : inner
}

/** `parseTitle` 需要的响应字段；finish 是完整 FinishReason（含 error / aborted）。 */
export interface TitleResponseLike {
  readonly blocks: readonly ContentBlock[]
  readonly finish: FinishReason
}

/**
 * 从辅助模型响应里解析并规范化标题。
 *
 * 拒绝 tool-calls / max-tokens finish、包含 tool-call 块的响应、规范化后为空
 * 的输出；error / aborted finish 抛 `Error(finish.failure.message)`。其余取第一个
 * 非空行、剥整行星号，再按 maxTitleBytes 做 normalizeSessionTitle。
 *
 * @param response - 标题模型调用返回的 blocks + 完整 FinishReason。
 * @param maxTitleBytes - 标题最大 UTF-8 字节数。
 * @returns 非空、已规范化的标题。
 * @throws {Error} 响应 finish 不可接受、含 tool-call 块、或输出为空。
 */
export function parseTitle(response: TitleResponseLike, maxTitleBytes: number): string {
  // 用宽松形状读 kind：FinishReasonMap 可被合并扩展，未知 kind 也要能拒绝。
  const finish: {
    readonly kind: string
    readonly failure?: { readonly message?: string }
  } = response.finish
  switch (finish.kind) {
    case 'stop':
      break
    case 'tool-calls':
      throw new Error('dsh-session-title-sync: title output must contain text only')
    case 'max-tokens':
      throw new Error('dsh-session-title-sync: title output reached maxOutputTokens')
    case 'error':
    case 'aborted': {
      const message = finish.failure?.message
      throw new Error(
        typeof message === 'string' && message.length > 0
          ? message
          : `dsh-session-title-sync: title request ${finish.kind}`,
      )
    }
    default:
      throw new Error(`dsh-session-title-sync: unexpected title finish "${finish.kind}"`)
  }
  if (response.blocks.some(block => block.type === 'tool-call')) {
    throw new Error('dsh-session-title-sync: title output must contain text only')
  }
  const text = extractTextContent(response.blocks, { separator: ' ' })
  const title = normalizeSessionTitle(titleFromOutput(text), maxTitleBytes)
  if (title.length === 0) throw new Error('dsh-session-title-sync: title model produced no text')
  return title
}

/** 从一组 content 块里抽取纯文本（测试与外部调用的小工具，等同于官方 extractTextContent）。 */
export function textOfBlocks(blocks: readonly ContentBlock[]): string {
  return extractTextContent(blocks, { separator: ' ' })
}
