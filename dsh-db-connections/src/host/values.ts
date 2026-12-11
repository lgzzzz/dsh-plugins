/**
 * 写入值转换：按列类型把 JSON 里的字符串 / 数字 / 布尔转换成驱动能绑定的值。
 *
 * 规则保守：转换不了的值原样交给驱动，由数据库报错；空字符串在非文本列上视为 NULL。
 */

import type { ColumnInfo } from '../protocol.ts'
import type { SqlDialect } from './sql/tokenize.ts'

/** 是否数值类型。 */
function isNumericType(dataType: string): boolean {
  return /(int|serial|decimal|numeric|float|double|real|money|number)/i.test(dataType)
}

/** 是否布尔类型。 */
function isBooleanType(dataType: string): boolean {
  return /^(bool|boolean|bit)/i.test(dataType)
}

/** 是否 JSON 类型。 */
function isJsonType(dataType: string): boolean {
  return /json/i.test(dataType)
}

/** 是否二进制类型。 */
function isBinaryType(dataType: string): boolean {
  return /(bytea|blob|binary|varbinary)/i.test(dataType)
}

/** 是否文本类型。 */
function isTextType(dataType: string): boolean {
  return /(char|text|string|uuid|enum|set|inet|cidr|macaddr|xml|tsvector)/i.test(dataType)
}

/** 转换单个值。 */
export function coerceValue(value: unknown, dataType: string | undefined, dialect: SqlDialect): unknown {
  if (value === undefined) return null
  if (value === null) return null
  const type = dataType ?? ''
  if (typeof value === 'string' && value === '') {
    return isTextType(type) || isJsonType(type) || isBinaryType(type) ? '' : null
  }
  if (isBooleanType(type)) {
    if (typeof value === 'boolean') return dialect === 'sqlite' ? (value ? 1 : 0) : value
    if (typeof value === 'string') {
      const lower = value.trim().toLowerCase()
      if (['1', 'true', 'yes', 'on'].includes(lower)) return dialect === 'sqlite' ? 1 : true
      if (['0', 'false', 'no', 'off'].includes(lower)) return dialect === 'sqlite' ? 0 : false
    }
    return value
  }
  if (isNumericType(type) && typeof value === 'string' && value.trim() !== '') {
    const text = value.trim()
    if (/^-?\d+$/.test(text)) {
      const number = Number(text)
      return Number.isSafeInteger(number) ? number : text
    }
    const number = Number(text)
    return Number.isFinite(number) ? number : text
  }
  if (isJsonType(type) && typeof value === 'string') {
    try {
      JSON.parse(value)
      return value
    } catch {
      return value
    }
  }
  return value
}

/** 按列类型转换整行。 */
export function coerceRow(
  values: Record<string, unknown>,
  columns: readonly ColumnInfo[],
  dialect: SqlDialect,
): Record<string, unknown> {
  const types = new Map(columns.map(column => [column.name.toLowerCase(), column.dataType]))
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(values)) {
    out[key] = coerceValue(value, types.get(key.toLowerCase()), dialect)
  }
  return out
}
