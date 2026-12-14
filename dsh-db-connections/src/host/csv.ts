/**
 * RFC 4180 CSV 解析（导入用）。
 *
 * 支持：引号包裹、`""` 转义、字段内换行、CRLF、UTF-8 BOM。
 * 纯空行被忽略；显式空值行（单列 `""`、一行 `,`）保留为 `['']` / `['', '']`。
 * 读到文件末尾仍在引号内时抛出带行号的错误。
 */

import { DbError } from './errors.ts'

/** 去掉 BOM。 */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/** 解析 CSV 文本。 */
export function parseCsv(text: string): string[][] {
  const source = stripBom(text)
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let quoteStartLine = 0
  let rowHasContent = false
  let line = 1
  let index = 0
  const pushField = (): void => {
    row.push(field)
    field = ''
  }
  const pushRow = (): void => {
    pushField()
    // 纯空行仍丢弃；带过引号 / 逗号 / 字符的行即使内容为空也保留。
    if (rowHasContent || row.length > 1) rows.push(row)
    row = []
    rowHasContent = false
  }
  while (index < source.length) {
    const char = source[index]
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"'
          index += 2
          continue
        }
        inQuotes = false
        index += 1
        continue
      }
      if (char === '\n') line += 1
      field += char
      index += 1
      continue
    }
    if (char === '"') {
      inQuotes = true
      quoteStartLine = line
      rowHasContent = true
      index += 1
      continue
    }
    if (char === ',') {
      pushField()
      rowHasContent = true
      index += 1
      continue
    }
    if (char === '\r') {
      index += source[index + 1] === '\n' ? 2 : 1
      line += 1
      pushRow()
      continue
    }
    if (char === '\n') {
      index += 1
      line += 1
      pushRow()
      continue
    }
    field += char
    rowHasContent = true
    index += 1
  }
  if (inQuotes) {
    throw new DbError('INVALID_INPUT', `CSV 第 ${quoteStartLine} 行有未闭合的引号`, {
      field: 'text',
      detail: `读到第 ${line} 行末尾仍在引号内，请检查引号是否成对。`,
    })
  }
  if (rowHasContent || row.length > 0) pushRow()
  return rows
}

/** CSV 公式注入前缀：以这些字符开头的单元格会被 Excel / Sheets 当公式执行。 */
const FORMULA_PREFIX = /^[=+\-@\t\r]/

/** 纯数字文本（含负号、小数、指数），表格软件会按数值而不是公式处理。 */
const NUMERIC_TEXT = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/

/**
 * 文本是否需要公式注入前缀。
 *
 * `-` 开头的纯数值（`-5`、`-2147483648`、`-0.0000000001`）在表格软件里是数值，
 * 不是公式；给它们加 `'` 会把数字改写成文本并破坏回导（P1-4）。
 * 其余 `= + - @` / 制表 / 回车开头的文本仍然转义。
 */
function needsFormulaPrefix(text: string): boolean {
  if (!FORMULA_PREFIX.test(text)) return false
  if (text[0] === '-' && NUMERIC_TEXT.test(text)) return false
  return true
}

/**
 * 按 RFC 4180 转义一个已经字符串化的单元格。
 *
 * 公式注入防护只在 `formulaGuard` 为 true 时生效，调用方必须按「值的来源类型」决定：
 * 只有真正的文本才加前导单引号；数字 / 布尔 / 日期与序列化后的 JSON / 二进制文本
 * 必须原样输出，否则 `-5` 会变成文本 `'-5`（P1-4）。
 *
 * 客户端导出与宿主 `stringifyCsv` 共用这一个函数，避免两份实现再次漂移。
 *
 * @param text 已转成文本的单元格内容。
 * @param formulaGuard 是否对危险开头加 `'` 前缀（默认 true，保守）。
 */
export function escapeCsvCell(text: string, formulaGuard = true): string {
  let safe = text
  if (formulaGuard && needsFormulaPrefix(safe)) safe = `'${safe}`
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe
}

/** 把单个值转成安全的文本。 */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'bigint') return value.toString()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString()
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value) ?? ''
    } catch {
      // 循环引用等无法 JSON 化的对象：退回字符串形式，绝不抛错。
      try {
        return String(value)
      } catch {
        return ''
      }
    }
  }
  try {
    return String(value)
  } catch {
    return ''
  }
}

/** 把二维数组序列化成 CSV 文本（导出与测试用）。 */
export function stringifyCsv(rows: readonly (readonly unknown[])[]): string {
  const escapeCell = (value: unknown): string =>
    // 只对真正的文本做公式注入转义；数字、布尔与日期不转义，避免把数值变成文本（P1-4）。
    // 对象字符串化后必然以 `{` / `[` 开头，不需要公式防护，也无需在此特判。
    escapeCsvCell(cellText(value), typeof value === 'string')
  return rows.map(row => row.map(escapeCell).join(',')).join('\r\n')
}
