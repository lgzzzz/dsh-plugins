/**
 * 与官方 all-prompts provider 相同的 JSON framing，以及按 maxInputBytes 的窗口选择。
 *
 * 窗口只保留最近的消息：从最新向旧装填，能放多少放多少，不再补首条。若最新一条
 * 单独都放不下，则无视预算只返回该条（允许超出预算，不截断文本）。全量消息都在
 * 预算内时，结果与官方 all-prompts 的输入完全相同。
 */
import type { SessionTitleUserMessage } from '@deepseek-ai/dsh-session-title'

/**
 * 把消息数组包进 JSON，避免用户文本破坏结构分隔符。
 *
 * @param messages - 实际要纳入的消息。
 * @param currentTitle - 可锚定的现有 provider 标题；fallback/user 标题不传。
 * @returns 与官方 all-prompts 相同的输入文本。
 */
export function frameMessages(
  messages: readonly SessionTitleUserMessage[],
  currentTitle?: string,
): string {
  if (currentTitle !== undefined) {
    return `Update the session title from this JSON object:\n${JSON.stringify({ currentTitle, messages })}`
  }
  return `Generate the session title from this JSON array of human messages:\n${JSON.stringify(messages)}`
}

/**
 * 选择实际交给标题模型的消息：从最新往前装填，最多用到 maxInputBytes。
 *
 * 预算按最终 framing 文本的 UTF-8 字节数计算，因此 currentTitle 本身也计入。
 * 不再补首条。若最新一条单独都放不下，则无视预算只返回该条（不截断文本）；
 * 调用方会为这次执行放宽输入上限。
 *
 * @param messages - 全部合格标题输入，seq 升序（SessionTitleService 的请求快照）。
 * @param currentTitle - 可锚定的现有 provider 标题。
 * @param maxInputBytes - 最终 input 的 UTF-8 字节上限。
 * @returns 窗口内的消息，仍按 seq 升序；至少一条，除非输入为空。
 */
export function windowMessages(
  messages: readonly SessionTitleUserMessage[],
  currentTitle: string | undefined,
  maxInputBytes: number,
): SessionTitleUserMessage[] {
  if (messages.length === 0) return []
  if (!Number.isInteger(maxInputBytes) || maxInputBytes <= 0) {
    throw new Error('dsh-session-title-window: maxInputBytes must be a positive integer')
  }

  const fits = (candidate: readonly SessionTitleUserMessage[]): boolean =>
    Buffer.byteLength(frameMessages(candidate, currentTitle), 'utf8') <= maxInputBytes

  // 从最新往前装填（顺序保持升序），能放多少放多少。
  const tail: SessionTitleUserMessage[] = []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = [messages[index]!, ...tail]
    if (!fits(candidate)) break
    tail.unshift(messages[index]!)
  }
  // 最新一条都放不下时只返回它本身；这是唯一允许超出预算的窗口。
  if (tail.length === 0) return [messages[messages.length - 1]!]
  return tail
}
