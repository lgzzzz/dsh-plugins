/**
 * 定义结果的归一化与定义点击手势判定。
 *
 * Host 已经返回规范化后的 LocationItem，但编辑器仍防御性地校验、裁剪并去重
 * 结果：不可跳转的条目被丢弃，范围倒置被纠正；最终把结果分成 failed / empty /
 * single / multiple 四种情况，供编辑器直接决定提示、直接跳转或弹出选择浮层。
 */
import type { DefinitionRequestResult } from '../contracts.ts'
import type { LocationItem, Position, Range } from '../../shared/protocol.ts'

/** 定义请求处理结果。 */
export type DefinitionOutcome =
  | { readonly kind: 'failed' }
  | { readonly kind: 'empty' }
  | { readonly kind: 'single'; readonly item: LocationItem; readonly truncated: boolean }
  | { readonly kind: 'multiple'; readonly items: readonly LocationItem[]; readonly truncated: boolean }

function comparePosition(a: Position, b: Position): number {
  return a.line - b.line || a.character - b.character
}

function normalizePosition(value: unknown): Position | null {
  if (value === null || typeof value !== 'object') return null
  const candidate = value as { line?: unknown; character?: unknown }
  if (typeof candidate.line !== 'number' || !Number.isFinite(candidate.line)) return null
  if (typeof candidate.character !== 'number' || !Number.isFinite(candidate.character)) return null
  return {
    line: Math.max(0, Math.trunc(candidate.line)),
    character: Math.max(0, Math.trunc(candidate.character)),
  }
}

/** 校验并纠正 LSP 范围；任一端非法时返回 null。 */
export function normalizeRange(value: unknown): Range | null {
  if (value === null || typeof value !== 'object') return null
  const candidate = value as { start?: unknown; end?: unknown }
  const start = normalizePosition(candidate.start)
  const end = normalizePosition(candidate.end)
  if (start === null || end === null) return null
  return comparePosition(start, end) <= 0 ? { start, end } : { start: end, end: start }
}

/**
 * 校验单个位置条目；要求 address 非空且至少存在一个合法范围。
 * range 与 selectionRange 缺一时相互回退，snippet 仅保留字符串值。
 * @param value - 未知输入。
 * @returns 规范化条目，或 null。
 */
export function normalizeLocationItem(value: unknown): LocationItem | null {
  if (value === null || typeof value !== 'object') return null
  const candidate = value as Record<string, unknown>
  const address = candidate.address
  if (typeof address !== 'string' || address.length === 0) return null
  const range = normalizeRange(candidate.range)
  const selectionRange = normalizeRange(candidate.selectionRange)
  if (range === null && selectionRange === null) return null
  const finalRange = range ?? selectionRange
  const finalSelection = selectionRange ?? range
  if (finalRange === null || finalSelection === null) return null
  const path = typeof candidate.path === 'string' && candidate.path.length > 0 ? candidate.path : address
  const item: LocationItem = {
    address,
    path,
    range: finalRange,
    selectionRange: finalSelection,
    ...(typeof candidate.snippet === 'string' ? { snippet: candidate.snippet } : {}),
  }
  return item
}

function itemKey(item: LocationItem): string {
  const { start, end } = item.selectionRange
  return `${item.address}\u0000${start.line}:${start.character}-${end.line}:${end.character}`
}

/**
 * 归一化定义响应并分类。null/非法结构/条目全部不可用时为 failed，
 * 合法条目为空时为 empty；相同地址与选区范围的重复条目只保留第一个。
 * @param result - requestDefinition 的返回值。
 * @returns 分类后的处理结果。
 */
export function normalizeDefinitionResult(result: DefinitionRequestResult | null | undefined): DefinitionOutcome {
  if (result === null || result === undefined || typeof result !== 'object') return { kind: 'failed' }
  const items = (result as { items?: unknown }).items
  if (!Array.isArray(items)) return { kind: 'failed' }
  if (items.length === 0) return { kind: 'empty' }
  const normalized: LocationItem[] = []
  const seen = new Set<string>()
  for (const raw of items) {
    const item = normalizeLocationItem(raw)
    if (item === null) continue
    const key = itemKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push(item)
  }
  if (normalized.length === 0) return { kind: 'failed' }
  const truncated = (result as { truncated?: unknown }).truncated === true
  if (normalized.length === 1) return { kind: 'single', item: normalized[0], truncated }
  return { kind: 'multiple', items: normalized, truncated }
}

/** 平台字符串是否属于 macOS/iOS 系（用于决定 Cmd+Click 还是 Ctrl+Click）。 */
export function isMacPlatform(platform: string | null | undefined): boolean {
  return typeof platform === 'string' && /Mac|iPhone|iPad|iPod/i.test(platform)
}

/** 定义点击所需的鼠标事件字段。 */
export interface DefinitionClickEvent {
  readonly button?: number
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey?: boolean
  readonly shiftKey?: boolean
}

/**
 * 判断一次 mousedown 是否是“转到定义”手势。
 * macOS 只认 Cmd+Click（Ctrl+Click 是系统右键菜单，必须排除）；Windows/Linux 只认 Ctrl+Click。
 * 带 Alt/Shift 或非主键的点击不触发。
 * @param event - mousedown 事件字段。
 * @param isMac - 当前是否为 macOS 系平台。
 * @returns 是否触发定义请求。
 */
export function isDefinitionClick(event: DefinitionClickEvent, isMac: boolean): boolean {
  if (event.button !== undefined && event.button !== 0) return false
  if (event.altKey === true || event.shiftKey === true) return false
  return isMac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey
}

/** 浮层展示用的路径与 1 基行列。 */
export interface LocationSummary {
  readonly path: string
  readonly line: number
  readonly column: number
}

/**
 * 提取浮层显示的路径与 1 基行列（取 selectionRange 起点）。
 * @param item - 已归一化的位置条目。
 * @returns 展示摘要。
 */
export function summarizeLocation(item: LocationItem): LocationSummary {
  const start = item.selectionRange.start
  return { path: item.path, line: start.line + 1, column: start.character + 1 }
}
