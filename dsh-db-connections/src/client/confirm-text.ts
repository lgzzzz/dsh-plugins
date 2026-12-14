/**
 * 客户端纯展示逻辑：脚本结果判定、危险操作确认文案、历史截断判定。
 *
 * 组件里只做渲染，判定与拼装都放在这里，便于 `test/client-fixes.test.mjs` 覆盖
 * （客户端组件没有 E2E，只靠 typecheck 抓不到 P1-1 / P2-9 / P2-29 / P2-30 这类回归）。
 */

import type { Translate } from './format.ts'

/** 轻提示的语义（与实际 `onToast` 的 kind 对齐）。 */
export interface ToastText {
  tone: 'ok' | 'info' | 'error'
  text: string
}

/** 脚本里单条语句的摘要（dryRun / 执行信封共用）。 */
export interface ScriptStatementBrief {
  index?: number
  statementClass?: string
  sql: string
}

/** 执行信封里客户端用到的字段（契约 A）。 */
export interface ScriptRunSummary {
  /** 失败语句条数；缺失时由 results 推算。 */
  failedCount?: number
  /** 是否真的回滚过（有事务且失败）。 */
  rolledBack?: boolean
  /** 回滚不可靠：失败的语句之前可能已经提交。 */
  irreversible?: boolean
  useTransaction?: boolean
  results?: { ok: boolean }[]
  statements?: ScriptStatementBrief[]
}

/** 脚本结果横幅的三种状态。 */
export type ScriptRunOutcome = 'ok' | 'rolled-back' | 'irreversible'

/** 失败语句条数：优先用服务端字段，缺失时按 results 数。 */
export function scriptFailedCount(summary: ScriptRunSummary): number {
  if (typeof summary.failedCount === 'number') return Math.max(0, summary.failedCount)
  return (summary.results ?? []).filter(item => item.ok === false).length
}

/**
 * 判定脚本结果的真实状态。
 *
 * 只要无法确认「整体回滚」，就按不可回滚展示：宁可让用户去核对数据库，
 * 也不能把可能已提交的语句说成「没有发生」。
 */
export function scriptRunOutcome(summary: ScriptRunSummary): ScriptRunOutcome {
  if (scriptFailedCount(summary) === 0) return 'ok'
  if (summary.rolledBack === true && summary.irreversible !== true) return 'rolled-back'
  return 'irreversible'
}

/** 结果区顶部横幅文案：区分全部成功 / 已整体回滚 / 不可回滚。 */
export function scriptBannerText(t: Translate, summary: ScriptRunSummary): string {
  const failed = scriptFailedCount(summary)
  const total = summary.statements?.length ?? summary.results?.length ?? 0
  if (scriptRunOutcome(summary) === 'ok') return t('scriptBannerOk', { count: total })
  if (scriptRunOutcome(summary) === 'rolled-back') return t('scriptBannerRolledBack', { failed })
  return t('scriptBannerIrreversible', { failed })
}

/** 脚本确认框里的「事务 / 遇错停止」摘要行（契约 D）。 */
export function scriptConfirmSummaryLines(
  t: Translate,
  options: { useTransaction: boolean; stopOnError: boolean },
): string[] {
  const value = (on: boolean): string => (on ? t('switchOn') : t('switchOff'))
  const lines = [
    t('scriptTransactionState', { value: value(options.useTransaction) }),
    t('scriptStopOnErrorState', { value: value(options.stopOnError) }),
  ]
  if (!options.useTransaction) lines.push(t('scriptNoTransactionHint'))
  return lines
}

/** 确认框里只列危险语句，且保留完整原文（不折叠换行、不截断）。 */
export function dangerousStatements(statements: readonly ScriptStatementBrief[]): ScriptStatementBrief[] {
  return statements.filter(item => item.statementClass === 'dangerous')
}

/** 批量删除确认框的输入。 */
export interface DeleteRowsMessageInput {
  database?: string
  schema?: string
  table: string
  count: number
  keys: readonly Record<string, unknown>[]
  /** 最多展示几个主键样本，默认 3。 */
  sampleLimit?: number
}

/** 表名限定：database.schema.table（缺哪层就省略哪层）。 */
export function qualifiedTableName(input: { database?: string; schema?: string; table: string }): string {
  return [input.database, input.schema, input.table].filter(value => value !== undefined && value !== '').join('.')
}

/** 主键样本：最多 `limit` 条，单条过长时截断，并提示还有更多。 */
export function primaryKeySamples(
  keys: readonly Record<string, unknown>[],
  limit = 3,
  maxPerKey = 80,
): string {
  if (keys.length === 0) return '—'
  const shown = keys.slice(0, limit).map(key => {
    let text: string
    try {
      text = JSON.stringify(key)
    } catch {
      text = String(key)
    }
    return text.length > maxPerKey ? `${text.slice(0, maxPerKey)}…` : text
  })
  const suffix = keys.length > limit ? ', …' : ''
  return `${shown.join(', ')}${suffix}`
}

/**
 * 批量删除确认文案：表名 + 前 3 个主键样本 + 「只覆盖当前页选中行」+ 不可恢复。
 *
 * 删除的 WHERE 是完整主键，真正容易误删的是「在 A 表标签里确认、实际以为是筛选结果」，
 * 所以必须把可核对的信息全部写进确认框（P2-30）。
 */
export function buildDeleteRowsMessage(t: Translate, input: DeleteRowsMessageInput): string {
  const sample = primaryKeySamples(input.keys, input.sampleLimit ?? 3)
  return [
    t('confirmDeleteRows', { table: qualifiedTableName(input), count: input.count }),
    t('confirmDeleteRowsScope'),
    t('confirmDeleteRowsKeys', { sample }),
    t('irreversibleHint'),
  ].join('\n')
}

/** 删除行成功提示：以服务端 affectedRows 为准，与请求数不一致时说明差额（P2-9）。 */
export function deleteRowsToast(t: Translate, requested: number, affected?: number): ToastText {
  if (affected === undefined || affected === requested) {
    return { tone: 'ok', text: t('rowsAffected', { count: affected ?? requested }) }
  }
  return { tone: 'info', text: t('rowsAffectedMismatch', { requested, affected }) }
}

/** Mongo 覆盖写提示：`matched=0` 不能再说成「影响 0 行」后照常当成功。 */
export function mongoReplaceToast(t: Translate, matched: number): ToastText {
  if (matched === 0) return { tone: 'info', text: t('mongoNoMatch') }
  return { tone: 'ok', text: t('rowsAffected', { count: matched }) }
}

/**
 * Redis 结构化写里需要票据的操作：删除键 / 重命名键（契约 B 的 `redis-write`）。
 *
 * set / hset / lpush 等普通写仍只受「允许写操作」约束，不需要二次签票。
 */
export function redisWriteNeedsTicket(op: unknown): boolean {
  return op === 'del' || op === 'rename'
}

/**
 * 历史条目是否被截断（P2-33）。
 *
 * 字段由服务端提供，可能是 `truncated` / `textTruncated`，或只给 `textLength`；
 * 兼容这三种形状，字段缺失时一律不显示标记。
 */
export function isHistoryTruncated(entry: unknown): boolean {
  if (typeof entry !== 'object' || entry === null) return false
  const record = entry as { truncated?: unknown; textTruncated?: unknown; textLength?: unknown; text?: unknown }
  if (record.truncated === true || record.textTruncated === true) return true
  return typeof record.textLength === 'number'
    && typeof record.text === 'string'
    && record.textLength > record.text.length
}
