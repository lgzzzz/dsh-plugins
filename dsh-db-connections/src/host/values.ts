/**
 * 写入值转换：按列类型把 JSON 里的字符串 / 数字 / 布尔转换成驱动能绑定的值。
 *
 * 规则保守：转换不了的值原样交给驱动，由数据库报错；空字符串在非文本列上视为 NULL。
 */

import type { ColumnInfo } from '../protocol.ts'
import type { SqlDialect } from './sql/tokenize.ts'

/** 安全整数上界（用 BigInt 比较，避免定点整数字面量先被舍入）。 */
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)
/** 安全整数下界。 */
const MIN_SAFE_INTEGER_BIGINT = BigInt(Number.MIN_SAFE_INTEGER)

/** 跳过一个 JSON 字符串字面量（从引号开始），返回右引号之后的位置。 */
function skipJsonString(text: string, start: number): number {
  let index = start + 1
  while (index < text.length) {
    const char = text[index]
    if (char === '\\') {
      index += 2
      continue
    }
    if (char === '"') return index + 1
    index += 1
  }
  return text.length
}

/** 整数字面量是否超出 JS 安全整数范围。 */
function isUnsafeJsonInteger(literal: string): boolean {
  const value = BigInt(literal)
  return value < MIN_SAFE_INTEGER_BIGINT || value > MAX_SAFE_INTEGER_BIGINT
}

/**
 * 把 JSON 文本里超出安全整数范围的整数字面量提前转成字符串。
 *
 * `JSON.parse` 会把 `9007199254740993` 直接舍入成 `9007199254740992`，
 * 解析之后任何转换都无法还原原始数字，所以必须在解析之前按字面量改写成字符串。
 * 只处理「整数字面量」：小数、指数、字符串内容与对象键都原样保留。
 */
function quoteUnsafeIntegers(text: string): string {
  let out = ''
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === '"') {
      const end = skipJsonString(text, index)
      out += text.slice(index, end)
      index = end
      continue
    }
    if (char === '-' || (char >= '0' && char <= '9')) {
      const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index))
      if (match !== null) {
        const literal = match[0]
        if (/^-?\d+$/.test(literal) && isUnsafeJsonInteger(literal)) out += `"${literal}"`
        else out += literal
        index += literal.length
        continue
      }
    }
    out += char
    index += 1
  }
  return out
}

/**
 * 解析导入用的 JSON 文本：超出 `Number.MAX_SAFE_INTEGER` 的整数保留为字符串。
 *
 * **接线需求**：`src/host/data-sql.ts` 的 `parseJsonSource` 目前直接 `JSON.parse(text)`，
 * 大整数在那一步就被舍入；该方法应改用它（`parseJsonText(text)`）才能真正保住精度。
 * 与 CSV 路径对齐：`coerceValue` 对安全范围外的整数文本会原样交给驱动。
 *
 * @param text JSON 文本。
 * @returns 解析结果；语法错误时抛 {@link SyntaxError}（由调用方转成 `INVALID_INPUT`）。
 */
export function parseJsonText(text: string): unknown {
  return JSON.parse(quoteUnsafeIntegers(text))
}

/** 是否数值类型。 */
function isNumericType(dataType: string): boolean {
  return /(int|serial|decimal|numeric|float|double|real|money|number)/i.test(dataType)
}

/** 是否定点数值类型：这类列必须保留原始字符串，转 number 会丢精度。 */
function isExactNumericType(dataType: string): boolean {
  return /(decimal|numeric|money|smallmoney|dec\b|fixed)/i.test(dataType)
}

/** 是否浮点类型：本来就是近似值，可以安全转 number。 */
function isFloatType(dataType: string): boolean {
  return /(float|double|real)/i.test(dataType)
}

/** 是否整数类型。 */
function isIntegerType(dataType: string): boolean {
  return /(tinyint|smallint|mediumint|bigint|integer|int2|int4|int8|\bint\b|serial)/i.test(dataType)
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
    // DECIMAL / NUMERIC / MONEY 等定点类型：原样交给驱动，绝不经过 JS number。
    if (isExactNumericType(type)) return text
    if (isFloatType(type)) {
      const number = Number(text)
      return Number.isFinite(number) ? number : text
    }
    if (isIntegerType(type)) {
      // 只有值确实是安全整数才转 number；超出安全范围（bigint）保留字符串。
      const number = Number(text)
      return Number.isSafeInteger(number) ? number : text
    }
    // 其他数值类型（驱动给的 number 等）：整数且安全才转 number。
    if (/^-?\d+$/.test(text)) {
      const number = Number(text)
      return Number.isSafeInteger(number) ? number : text
    }
    return text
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
