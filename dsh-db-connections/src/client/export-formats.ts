/** 结果导出：CSV / JSON / SQL INSERT（浏览器端生成，不经过服务端）。 */

import type { ColumnMeta } from '../protocol.ts'
import { isBinaryValue } from './format.ts'

/** SQL 方言（导出时决定标识符引号与字面量写法）。 */
export type ExportDialect = 'mysql' | 'postgres' | 'sqlite'

/** CSV 公式注入前缀：这些字符开头的单元格会被表格软件当成公式执行。 */
const FORMULA_PREFIX = /^[=+\-@\t\r]/

/** 行数组转对象数组。 */
export function rowsToObjects(columns: readonly ColumnMeta[], rows: readonly unknown[][]): Record<string, unknown>[] {
  return rows.map(row => {
    const record: Record<string, unknown> = {}
    columns.forEach((column, index) => {
      record[column.name] = row[index] ?? null
    })
    return record
  })
}

/**
 * 转义单个 CSV 单元格。
 *
 * 公式注入防护：`= + - @` 与制表 / 回车开头的值先加一个单引号，表格软件会按文本处理；
 * 之后再按 RFC 4180 决定是否加引号。
 */
function csvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  let text = isBinaryValue(value) ? value.base64 : (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value))
  if (FORMULA_PREFIX.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

/** 转 CSV。 */
export function toCsv(columns: readonly ColumnMeta[], rows: readonly unknown[][]): string {
  const lines = [columns.map(column => csvCell(column.name)).join(',')]
  for (const row of rows) lines.push(row.map(cell => csvCell(cell)).join(','))
  return lines.join('\r\n')
}

/** 转 JSON。 */
export function toJson(columns: readonly ColumnMeta[], rows: readonly unknown[][]): string {
  return JSON.stringify(rowsToObjects(columns, rows), null, 2)
}

/** 引用标识符。 */
function quoteIdentifier(name: string, dialect: ExportDialect): string {
  if (dialect === 'mysql') return `\`${name.replaceAll('`', '``')}\``
  return `"${name.replaceAll('"', '""')}"`
}

/** SQL 字符串字面量。 */
function stringLiteral(value: string, dialect: ExportDialect): string {
  if (dialect === 'mysql') return `'${value.replaceAll('\\', '\\\\').replaceAll('\'', '\'\'')}'`
  return `'${value.replaceAll('\'', '\'\'')}'`
}

/** 浏览器端的 base64 → 十六进制（不依赖 atob / Buffer，纯函数便于单测）。 */
export function base64ToHex(base64: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  let hex = ''
  let bits = 0
  let value = 0
  for (const char of base64) {
    if (char === '=') break
    const digit = alphabet.indexOf(char)
    if (digit < 0) continue
    value = (value << 6) | digit
    bits += 6
    if (bits >= 8) {
      bits -= 8
      hex += ((value >> bits) & 0xff).toString(16).padStart(2, '0')
      value &= bits === 0 ? 0 : (1 << bits) - 1
    }
  }
  return hex
}

/** 值字面量。 */
function literal(value: unknown, dialect: ExportDialect): string {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  if (typeof value === 'boolean') return dialect === 'sqlite' ? (value ? '1' : '0') : (value ? 'TRUE' : 'FALSE')
  if (isBinaryValue(value)) {
    // 二进制字面量必须用合法写法：MySQL / SQLite 是 X'<hex>'，PostgreSQL 是 decode(<hex>, 'hex')。
    const hex = base64ToHex(value.base64)
    return dialect === 'postgres' ? `decode('${hex}', 'hex')` : `X'${hex}'`
  }
  if (typeof value === 'object') return stringLiteral(JSON.stringify(value), dialect)
  return stringLiteral(String(value), dialect)
}

/** 转 SQL INSERT 语句。 */
export function toSqlInsert(
  table: string,
  columns: readonly ColumnMeta[],
  rows: readonly unknown[][],
  dialect: ExportDialect,
): string {
  const columnList = columns.map(column => quoteIdentifier(column.name, dialect)).join(', ')
  return rows.map(row => {
    const values = row.map(value => literal(value, dialect)).join(', ')
    return `INSERT INTO ${quoteIdentifier(table, dialect)} (${columnList}) VALUES (${values});`
  }).join('\n')
}
