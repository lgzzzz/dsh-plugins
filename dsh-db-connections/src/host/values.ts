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
/**
 * IEEE 754 double 能无损表示的有效十进制位数上限。
 *
 * 超过这个位数的整数字面量（如 `9007199254740993`）和小数字面量
 * （如 `12345678901234567890.1234567890`）在 `JSON.parse` 里都会被舍入成 double，
 * 所以必须在解析之前按字面量改写成字符串（P2-13）。
 */
const MAX_EXACT_DECIMAL_DIGITS = 15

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
 * 整数字面量的有效十进制位数（去掉符号与高位零）。
 *
 * `0` 单独算 1 位，避免把 `0.0001` 这类高位补零算成精度损失。
 */
function significantDigits(literal: string): number {
  const mantissa = literal.replace(/^[+-]/, '').split(/[eE]/)[0] ?? ''
  const digits = mantissa.replace('.', '').replace(/^0+/, '')
  if (digits === '') return 1
  return digits.replace(/0+$/, '').length || 1
}

/**
 * 数字字面量经 `JSON.parse` 是否可能丢精度。
 *
 * - 整数：超出 JS 安全整数范围就丢精度；
 * - 小数 / 指数：有效数字超过 IEEE 754 的双精度上限就丢精度；
 * - 溢出成 Infinity 的字面量同样按字符串保留。
 */
function isLossyJsonNumber(literal: string): boolean {
  if (/^-?\d+$/.test(literal)) return isUnsafeJsonInteger(literal)
  if (!Number.isFinite(Number(literal))) return true
  return significantDigits(literal) > MAX_EXACT_DECIMAL_DIGITS
}

/**
 * 把 JSON 文本里会丢精度的数字字面量提前转成字符串。
 *
 * `JSON.parse` 会把 `9007199254740993` 直接舍入成 `9007199254740992`，
 * 也会把 `12345678901234567890.1234567890` 舍入成近似 double；
 * 解析之后任何转换都无法还原原始数字，所以必须在解析之前按字面量改写成字符串。
 * 字符串内容与对象键都原样保留；能被 double 精确表示的普通小数 / 指数不动。
 *
 * 副作用（与 P1-10 的既有取舍一致）：JSON 文档内的超大数字会从 number 变成 string，
 * 但这是「保精度」优先于「保留 JSON 数字类型」的有意选择；普通数字不受影响。
 */
function quoteLossyNumbers(text: string): string {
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
        if (isLossyJsonNumber(literal)) out += `"${literal}"`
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
  return JSON.parse(quoteLossyNumbers(text))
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

/**
 * 列类型是否 JSON。
 *
 * MySQL 驱动拿不到 `typeName` 时会把 mysql2 的数字类型码当 `dataType`
 * （JSON = `245`，见 P3-1），所以数字码也要认。
 */
export function isJsonDataType(dataType: string | undefined): boolean {
  const text = (dataType ?? '').trim()
  return text === '245' || /json/i.test(text)
}

/** 是否二进制类型。 */
export function isBinaryDataType(dataType: string | undefined): boolean {
  return /(bytea|blob|binary|varbinary)/i.test(dataType ?? '')
}

/** 二进制预览对象（与 protocol / serialize 的 `{type:'binary'}` 对齐）。 */
function binaryBytesOf(value: unknown): Uint8Array | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as { type?: unknown; base64?: unknown }
  if (record.type !== 'binary' || typeof record.base64 !== 'string') return undefined
  try {
    return new Uint8Array(Buffer.from(record.base64, 'base64'))
  } catch {
    return undefined
  }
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
  if (typeof value === 'string' && value === '' && !isJsonDataType(type)) {
    // 文本 / 二进制空串保留；JSON 列的空串走下面的 JSON 分支序列化成 JSON 字符串 `""`
    // （不是合法 JSON 文本的普通字符串都按 JSON 字符串字面量处理，见 P2-11），
    // 不能原样交给数据库或当 NULL（其它非文本列的空串按 NULL 处理）。
    return isTextType(type) || isBinaryDataType(type) ? '' : null
  }
  // 二进制列的导入约定（P2-12）：CSV / JSON 导出写成 `0x<hex>`，
  // 旧版 JSON 导出的 `{type:'binary',base64}` 也继续接受。
  if (isBinaryDataType(type)) {
    if (typeof value === 'string') {
      const text = value.trim()
      if (/^0x[0-9a-f]*$/i.test(text)) return Buffer.from(text.slice(2), 'hex')
    }
    const bytes = binaryBytesOf(value)
    if (bytes !== undefined) return Buffer.from(bytes)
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
  if (isJsonDataType(type)) {
    // JSON 列统一交给数据库 JSON 校验：
    // - 字符串先当 JSON 文本尝试解析（导入 `{"a":1}` / `"s"` / `42` 都走这里）；
    // - 不是合法 JSON 文本的普通字符串按 JSON 字符串字面量序列化，
    //   这样「导出 JSON 字符串标量 → 导入」能还原成 JSON string 而不是 `Invalid JSON text`（P2-11）；
    // - 对象 / 数组 / 数字 / 布尔从 JSON 导入进来时直接序列化。
    if (typeof value === 'string') {
      try {
        JSON.parse(value)
        return value
      } catch {
        return JSON.stringify(value)
      }
    }
    return JSON.stringify(value)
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
