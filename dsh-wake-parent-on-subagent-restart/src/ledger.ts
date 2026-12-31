/**
 * 持久账本的状态机（不依赖 Cordis）：记录哪些子智能体运行还没有被主智能体处理。
 *
 * 关键约定：子智能体结束时不立即删除条目。Host 优雅重启会取消子智能体并触发
 * subagent/end，但主会话不会收到 turn/end；只有父会话真正结束过回合，才表示
 * 它已经处理了这条委派。启动时把已有条目标为 frozen，作为一次性恢复批次，
 * 父会话下一次 turn/end 后清除。
 */

/** 一条待处理子智能体的持久状态。 */
export interface PendingEntry {
  /** 归属的树根普通会话（非 subagent 会话）。 */
  readonly rootSessionId: string
  /** 直属创建者会话；多层树中可能是子智能体。 */
  readonly parentSessionId: string
  /** 是否为可冷恢复的本地子智能体；false 表示外部一次性执行。 */
  readonly local: boolean
  /** active：本轮运行尚未结算；settled：已收到 subagent/end 但父会话尚未确认处理。 */
  readonly state: 'active' | 'settled'
  /** 启动时从存储载入的旧条目；冻结批次在根会话下一次 turn/end 后清除。 */
  readonly frozen?: boolean
  /** 子智能体的终态原因（settled 时写入）。 */
  readonly stopReason?: string
  /** 有界的最终文本（settled 时写入）。 */
  readonly finalText?: string
  /** 子智能体结算时父会话的 seq，用于启动时判断父会话之后是否已完成回合。 */
  readonly rootSeqAtSettle?: number
  /** 最近一次状态变更时间（毫秒）。 */
  readonly updatedAt: number
}

/** 单个子智能体最终文本的存储上限（字符）。 */
export const MAX_FINAL_TEXT_CHARS = 1200

/** 账本条目按子会话 id 索引。 */
export type EntryMap = Map<string, PendingEntry>

/**
 * 截断子智能体最终文本。
 * @param text - 拼接后的文本；空串或空白视为没有内容。
 * @returns 有界文本，或 undefined。
 */
export function boundFinalText(text: string | undefined): string | undefined {
  if (text === undefined) return undefined
  const trimmed = text.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.length <= MAX_FINAL_TEXT_CHARS) return trimmed
  return `${trimmed.slice(0, MAX_FINAL_TEXT_CHARS - 1)}…`
}

/** 记录一次子智能体启动，重置该子会话的旧状态。 */
export interface StartRecord {
  readonly childSessionId: string
  readonly rootSessionId: string
  readonly parentSessionId: string
  readonly local: boolean
  readonly now: number
}

/**
 * 把子智能体标记为 active。同一子会话再次启动（冷恢复）时覆盖旧条目。
 * @param entries - 账本。
 * @param record - 启动信息。
 * @returns 新条目。
 */
export function recordStart(entries: EntryMap, record: StartRecord): PendingEntry {
  const next: PendingEntry = {
    rootSessionId: record.rootSessionId,
    parentSessionId: record.parentSessionId,
    local: record.local,
    state: 'active',
    updatedAt: record.now,
  }
  entries.set(record.childSessionId, next)
  return next
}

/** 记录一次子智能体结算；不删除条目。 */
export interface EndRecord {
  readonly childSessionId: string
  readonly stopReason: string
  readonly finalText?: string
  readonly rootSeq?: number
  readonly now: number
}

/**
 * 把 active 条目改为 settled，并记下终态与有界文本。
 * @param entries - 账本。
 * @param record - 结算信息。
 * @returns 更新后的条目；没有 active 条目时返回 undefined。
 */
export function recordEnd(entries: EntryMap, record: EndRecord): PendingEntry | undefined {
  const current = entries.get(record.childSessionId)
  if (current === undefined || current.state !== 'active') return undefined
  const next: PendingEntry = {
    ...current,
    state: 'settled',
    stopReason: record.stopReason,
    ...(record.finalText === undefined ? {} : { finalText: record.finalText }),
    ...(record.rootSeq === undefined ? {} : { rootSeqAtSettle: record.rootSeq }),
    updatedAt: record.now,
  }
  entries.set(record.childSessionId, next)
  return next
}

/** 把启动时加载的条目冻结为恢复批次。 */
export function freezeEntries(entries: EntryMap, childSessionIds: readonly string[]): string[] {
  const changed: string[] = []
  for (const childSessionId of childSessionIds) {
    const current = entries.get(childSessionId)
    if (current === undefined || current.frozen === true) continue
    entries.set(childSessionId, { ...current, frozen: true })
    changed.push(childSessionId)
  }
  return changed
}

/**
 * 父会话结束回合后的确认清理：
 * - 非冻结的 settled 条目由直属父会话的 turn/end 清除；
 * - 冻结的恢复批次由树根会话的 turn/end 清除（避免每次重启重复唤醒）；
 * - 仍 active 的条目不清理，主智能体可以正常结束回合后继续等待子智能体。
 * @param entries - 账本。
 * @param sessionId - 刚结束回合的会话。
 * @returns 被删除的子会话 id。
 */
export function acknowledgeTurn(entries: EntryMap, sessionId: string): string[] {
  const removed: string[] = []
  for (const [childSessionId, entry] of entries) {
    const clear = entry.frozen === true
      ? entry.rootSessionId === sessionId
      : entry.state === 'settled' && entry.parentSessionId === sessionId
    if (!clear) continue
    entries.delete(childSessionId)
    removed.push(childSessionId)
  }
  return removed
}

/**
 * 判断冻结的 settled 条目是否已经被父会话后续回合处理。
 * @param entries - 账本。
 * @param rootSessionId - 树根会话。
 * @param lastTurnEndSeq - 根会话最新 turn/end 的 seq；null 表示没有结束过回合。
 * @returns 被判定为已处理并删除的子会话 id。
 */
export function reconcileSettled(entries: EntryMap, rootSessionId: string, lastTurnEndSeq: number | null): string[] {
  if (lastTurnEndSeq === null) return []
  const dropped: string[] = []
  for (const [childSessionId, entry] of entries) {
    if (entry.frozen !== true || entry.rootSessionId !== rootSessionId || entry.state !== 'settled') continue
    if (entry.rootSeqAtSettle === undefined || lastTurnEndSeq <= entry.rootSeqAtSettle) continue
    entries.delete(childSessionId)
    dropped.push(childSessionId)
  }
  return dropped
}

/**
 * 删除某个根会话的全部冻结条目。
 * @param entries - 账本。
 * @param rootSessionId - 树根会话。
 * @returns 被删除的子会话 id。
 */
export function dropFrozenRoot(entries: EntryMap, rootSessionId: string): string[] {
  const removed: string[] = []
  for (const [childSessionId, entry] of entries) {
    if (entry.frozen !== true || entry.rootSessionId !== rootSessionId) continue
    entries.delete(childSessionId)
    removed.push(childSessionId)
  }
  return removed
}
