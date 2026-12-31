/**
 * 启动恢复的纯规划：何时跳过、如何把待处理子智能体合并成一条主会话通知。
 */
import type { PendingEntry } from './ledger.ts'
import type { WakeTurnState } from './turn.ts'

/** 一条待在唤醒消息里列出的子智能体。 */
export interface WakeItem {
  readonly childSessionId: string
  readonly entry: PendingEntry
}

/** 唤醒消息里最多逐个列出的子智能体数量。 */
export const MAX_LISTED_CHILDREN = 12

/** 唤醒消息的整体长度上限（字符）。 */
export const MAX_WAKE_MESSAGE_CHARS = 16000

/**
 * 主会话仍有未结束或被中断的回合时，交给官方会话续跑，不重复唤醒。
 * @param state - 主会话回合投影。
 * @returns true 表示本插件应跳过。
 */
export function shouldSkipWake(state: WakeTurnState): boolean {
  return state.latestTurn === 'open' || state.latestTurn === 'interrupted'
}

function truncateEnd(text: string, max: number): string {
  if (text.length <= max) return text
  const suffix = '…'
  return text.slice(0, Math.max(0, max - suffix.length)) + suffix
}

function describeItem(item: WakeItem, names: ReadonlyMap<string, string>): string {
  const name = names.get(item.childSessionId)
  const ref = name === undefined
    ? `session ${item.childSessionId}`
    : `${name} (session ${item.childSessionId})`
  const { entry } = item
  if (entry.state === 'active') {
    return entry.local
      ? `- ${ref}: was still running at restart; it is stopped and can be continued with send_message.`
      : `- ${ref}: external execution was still running at restart; it is stopped and cannot receive follow-up messages. Delegate again if needed.`
  }
  const reason = entry.stopReason ?? 'unknown'
  const closing = entry.finalText === undefined ? 'no closing message was captured' : entry.finalText
  return entry.local
    ? `- ${ref}: finished or stopped before the restart (${reason}); closing message: ${closing}. Continue it with send_message if its work is incomplete.`
    : `- ${ref}: finished or stopped before the restart (${reason}); closing message: ${closing}. It cannot receive follow-up messages; delegate again if needed.`
}

/**
 * 生成一条主会话恢复通知。列表放在说明之后，超长时只截掉列表尾部，不截掉操作指引。
 * @param items - 同一根会话下的冻结条目。
 * @param names - 子会话 id → 子智能体路径名（可得时）。
 * @returns 模型可见的英文通知文本。
 */
export function buildWakeMessage(items: readonly WakeItem[], names: ReadonlyMap<string, string> = new Map()): string {
  const ordered = [...items].sort((left, right) => {
    const leftRank = left.entry.state === 'active' ? 0 : 1
    const rightRank = right.entry.state === 'active' ? 0 : 1
    return leftRank - rightRank || left.entry.updatedAt - right.entry.updatedAt || left.childSessionId.localeCompare(right.childSessionId)
  })
  const listed = ordered.slice(0, MAX_LISTED_CHILDREN)
  const remaining = ordered.length - listed.length
  const lines = [
    'The Harness was restarted while background subagents you delegated were still running or had just finished.',
    'They were stopped with the Host and will not reply on their own; the user wants you to continue the previous work.',
    '',
    'Use list_agents to inspect your tree. Continue an interrupted or unfinished local child you still need with',
    'send_message({ agent: "<name or session id>", message: "..." }); it resumes from its saved session and will',
    'notify you when it settles. For a nested branch, continue the top-level delegate first so its descendants can',
    'reach you. Re-delegate external children. Check what already finished before repeating work.',
    '',
    'Pending subagents:',
    ...listed.map(item => describeItem(item, names)),
    ...(remaining > 0 ? [`- ... and ${remaining} more pending subagent(s); use list_agents to see them.`] : []),
  ]
  return truncateEnd(lines.join('\n'), MAX_WAKE_MESSAGE_CHARS)
}
