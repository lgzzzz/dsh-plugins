/**
 * 结果值归一化：把驱动返回的 Date / BigInt / Buffer / 嵌套对象转成 JSON 安全值，
 * 并按行数、单元格字符数、整体字节数三重上限截断。
 * Redis 回复归一化同样在此：非有限数字转字符串，非普通对象（Date / Map / Set / RegExp /
 * ArrayBuffer / class 实例等）转 String；普通对象仅指原型为 Object.prototype 或 null 的对象。
 */

import { LIMITS } from '../protocol.ts'
import type { ColumnMeta, ResultSet } from '../protocol.ts'

/** 归一化上下文：记录是否发生过截断。 */
interface NormalizeContext {
  truncated: boolean
  maxCellChars: number
  maxBinaryBytes: number
}

/** 是否为真正的普通对象（原型为 Object.prototype 或 null）。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/** 二进制预览：只保留前 N 字节。 */
function binaryPreview(bytes: Uint8Array, context: NormalizeContext): Record<string, unknown> {
  const total = bytes.byteLength
  const kept = total > context.maxBinaryBytes ? bytes.subarray(0, context.maxBinaryBytes) : bytes
  if (kept.byteLength !== total) context.truncated = true
  return {
    type: 'binary',
    bytes: total,
    base64: Buffer.from(kept).toString('base64'),
    truncated: kept.byteLength !== total,
  }
}

/** 递归归一化一个值。 */
function normalizeValue(value: unknown, context: NormalizeContext, depth: number): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return value
    return String(value)
  }
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'string') {
    if (value.length > context.maxCellChars) {
      context.truncated = true
      return `${value.slice(0, context.maxCellChars)}…[truncated]`
    }
    return value
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (value instanceof Uint8Array) return binaryPreview(value, context)
  if (Buffer.isBuffer(value)) return binaryPreview(value, context)
  if (value instanceof ArrayBuffer) return binaryPreview(new Uint8Array(value), context)
  if (Array.isArray(value)) {
    if (depth >= 6) {
      context.truncated = true
      return '[nested]'
    }
    return value.map(item => normalizeValue(item, context, depth + 1))
  }
  if (isPlainObject(value)) {
    if (depth >= 6) {
      context.truncated = true
      return '[nested]'
    }
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      out[key] = normalizeValue(item, context, depth + 1)
    }
    return out
  }
  // 驱动私有对象（ObjectId、Decimal128 等）：转成字符串。
  try {
    return String(value)
  } catch {
    return null
  }
}

/** 估算一个归一化值的 JSON 字节数。 */
function costOf(value: unknown): number {
  if (value === null) return 4
  // 预算按 JSON 输出的 UTF-8 字节数计算：只算字符长度会让中文等多字节文本低估 2–3 倍。
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8') + 2
  if (typeof value === 'number' || typeof value === 'boolean') return 12
  try {
    const text = JSON.stringify(value)
    return text === undefined ? 8 : Buffer.byteLength(text, 'utf8')
  } catch {
    return 8
  }
}

/** 结果构建选项。 */
export interface BuildResultOptions {
  maxRows: number
  maxBytes?: number
  maxCellChars?: number
  durationMs: number
  affectedRows?: number
  warnings?: string[]
  /** 驱动已知还有更多行。 */
  hasMore?: boolean
}

/**
 * 把原始行归一化成 {@link ResultSet}，并施加三重上限。
 */
export function buildResult(
  rawRows: readonly unknown[][],
  columns: readonly ColumnMeta[],
  options: BuildResultOptions,
): ResultSet {
  const context: NormalizeContext = {
    truncated: false,
    maxCellChars: options.maxCellChars ?? LIMITS.maxCellChars,
    maxBinaryBytes: LIMITS.binaryPreviewBytes,
  }
  const maxBytes = options.maxBytes ?? LIMITS.maxResultBytes
  const rows: unknown[][] = []
  let bytes = 0
  let hasMore = options.hasMore === true
  for (const raw of rawRows) {
    if (rows.length >= options.maxRows) {
      hasMore = true
      break
    }
    const row = raw.map(cell => normalizeValue(cell, context, 0))
    const rowCost = row.reduce<number>((sum, cell) => sum + costOf(cell) + 1, 2)
    if (bytes + rowCost > maxBytes) {
      hasMore = true
      context.truncated = true
      break
    }
    bytes += rowCost
    rows.push(row)
  }
  return {
    columns: columns.map(column => ({ ...column })),
    rows,
    rowCount: rows.length,
    truncated: context.truncated,
    durationMs: Math.max(0, Math.round(options.durationMs)),
    ...(options.affectedRows === undefined ? {} : { affectedRows: options.affectedRows }),
    ...(options.warnings === undefined || options.warnings.length === 0 ? {} : { warnings: options.warnings }),
    ...(hasMore ? { hasMore: true } : {}),
  }
}

/**
 * 把 Redis 命令回复归一化成 JSON 安全值（最多 1000 个元素）。
 * 非有限数字（NaN / ±Infinity）转字符串；普通对象与数组递归处理，其余非普通对象转 String。
 */
export function normalizeRedisReply(reply: unknown): unknown {
  if (reply === null || reply === undefined) return null
  if (typeof reply === 'string' || typeof reply === 'boolean') return reply
  if (typeof reply === 'number') return Number.isFinite(reply) ? reply : String(reply)
  if (typeof reply === 'bigint') return reply.toString()
  if (reply instanceof Uint8Array) {
    return { type: 'binary', bytes: reply.byteLength, base64: Buffer.from(reply).toString('base64') }
  }
  if (Array.isArray(reply)) {
    return reply.slice(0, 1000).map(item => normalizeRedisReply(item))
  }
  if (isPlainObject(reply)) {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [key, value] of Object.entries(reply)) {
      if (count >= 1000) break
      out[key] = normalizeRedisReply(value)
      count += 1
    }
    return out
  }
  return String(reply)
}
