/**
 * 导入错误截断的展示口径（B-3 / M2）。
 *
 * 宿主 `importRows` 下发的 `errors` 可能被截断（`errorsTruncated` + `errorCount`），
 * 界面只逐行渲染前 {@link IMPORT_DISPLAY_ERRORS} 条，剩下的必须显式提示
 * 「另有 N 条」，不能静默丢弃。这里只放纯函数，便于在 Node 里直接断言。
 */

import type { ImportResult } from '../protocol.ts'
import type { Translate } from './format.ts'

/** 界面最多逐行渲染的导入错误条数（宿主最多下发 100 条）。 */
export const IMPORT_DISPLAY_ERRORS = 50

/** 导入错误里与截断展示相关的字段。 */
export type ImportErrorFields = Pick<ImportResult, 'errors' | 'errorCount' | 'errorsTruncated'>

/** 截断统计。 */
export interface ImportErrorSummary {
  /** 实际渲染的错误条数。 */
  shown: number
  /** 未渲染的错误条数；0 表示没有隐藏项。 */
  hidden: number
  /** 全部错误条数：优先 `errorCount`，缺失时退化为 `errors.length`。 */
  total: number
}

/** 合法错误条数：非负整数，其余一律按缺失处理。 */
function normalizeCount(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return fallback
  return value
}

/** 展示上限归一化：非法值退回默认上限。 */
function normalizeLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return IMPORT_DISPLAY_ERRORS
  return value
}

/**
 * 统计导入错误的展示 / 隐藏条数。
 *
 * `errorCount` 是宿主给的权威总数；它缺失（或不是非负整数，或比实际下发的
 * `errors` 还少）时以实际下发的 `errors.length` 为准——总数不可能比已经拿到的
 * 明细还少，否则会把已经展示的错误算成「不存在」。
 *
 * 注意：`errorsTruncated === false` 也不代表界面上没有隐藏项——宿主最多下发
 * 100 条，而界面只渲染 50 条，所以「要不要提示」由 `hidden > 0` 决定。
 */
export function summarizeImportErrors(
  result: ImportErrorFields,
  displayLimit: number = IMPORT_DISPLAY_ERRORS,
): ImportErrorSummary {
  const available = Array.isArray(result.errors) ? result.errors.length : 0
  const limit = normalizeLimit(displayLimit)
  const shown = Math.min(available, limit)
  // 下发的明细条数是总数的下界：`errorCount` 缺失 / 非法 / 偏小时都不能低于它。
  const total = Math.max(normalizeCount(result.errorCount, available), available)
  return { shown, hidden: Math.max(0, total - shown), total }
}

/**
 * 「另有 N 条」提示文案；没有隐藏项时返回 `null`（界面据此不渲染提示行）。
 *
 * 传 `Translate` 而不直接拼中文，保持与项目其余文案同一套词条机制。
 */
export function importErrorsNotice(
  t: Translate,
  result: ImportErrorFields,
  displayLimit: number = IMPORT_DISPLAY_ERRORS,
): string | null {
  const summary = summarizeImportErrors(result, displayLimit)
  if (summary.hidden <= 0) return null
  return t('importErrorsMore', { count: summary.hidden, total: summary.total })
}
