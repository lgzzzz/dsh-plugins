/**
 * 对齐官方 all-prompts 的 system prompt、输出清洗与拒绝规则。
 *
 * 提示词与解析规则是官方 dsh-session-title-all-prompts-llm 的副本（不是运行时
 * import），上游改文案时本包需要手动跟随。
 */
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { normalizeSessionTitle } from '@deepseek-ai/dsh-session-title'
import type { SessionTitleLlmResponse } from '@deepseek-ai/dsh-session-title-llm'
import type { TitleLengthTargets } from './config.ts'

/**
 * 标题系统指令。hasCurrentTitle 为 true 时追加官方 all-prompts 的「主题未变
 * 就原样保留」稳定性段落；omitted 为 true 时说明部分较早消息被省略（没有
 * currentTitle 可引用时，省略说明不提 current title）。
 *
 * @param config - 目标词数 / CJK 字数。
 * @param hasCurrentTitle - 是否存在可锚定的 provider 标题。
 * @param omitted - 是否因输入预算漏掉了较早的消息。
 */
export function systemPrompt(
  config: TitleLengthTargets,
  hasCurrentTitle: boolean,
  omitted = false,
): string {
  return [
    'Create a concise title for an AI coding-assistant session from the supplied human messages.',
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
        ? 'Some earlier human messages were omitted for input length; use only the supplied messages and the current title.'
        : 'Some earlier human messages were omitted for input length; use only the supplied messages.',
    ] : [],
  ].join('\n')
}

/** 整行星号强调，如 `**Title**`。 */
const EMPHASIS_WRAPPER = /^(?<marker>\*{1,3})(?<inner>\S(?:.*\S)?)\k<marker>$/u

/**
 * 取模型输出里的标题：第一个非空 trim 行，并剥掉包住整行的星号强调。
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

/**
 * 从辅助模型响应里解析并规范化标题。
 *
 * 只接受 finish.kind === 'stop'；tool-calls / max-tokens 或响应里含 tool-call
 * block 都拒绝，输出为空也拒绝。其余取第一个非空行、剥整行星号，再规范化。
 *
 * @param response - executeSessionTitleLlm 的返回（blocks + finish）。
 * @returns 非空、已规范化的标题。
 * @throws {Error} 响应 finish 不可接受、含 tool-call 块、或输出为空。
 */
export function titleFromResponse(response: SessionTitleLlmResponse): string {
  switch (response.finish.kind) {
    case 'stop':
      break
    case 'tool-calls':
      throw new Error('session-title-llm: title output must contain text only')
    case 'max-tokens':
      throw new Error('session-title-llm: title output reached maxOutputTokens')
    default:
      throw new Error('session-title-llm: unexpected title finish')
  }
  if (response.blocks.some(block => block.type === 'tool-call')) {
    throw new Error('session-title-llm: title output must contain text only')
  }
  const text = extractTextContent(response.blocks, { separator: ' ' })
  const title = normalizeSessionTitle(titleFromOutput(text), Number.MAX_SAFE_INTEGER)
  if (title.length === 0) throw new Error('session-title-llm: title model produced no text')
  return title
}
