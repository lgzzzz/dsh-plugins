/** 结果导出：CSV / JSON / SQL INSERT（浏览器端生成，不经过服务端）。 */

import type { ColumnMeta } from '../protocol.ts'
import { isBinaryValue } from './format.ts'

/** SQL 方言（导出时决定标识符引号与字面量写法）。 */
export type ExportDialect = 'mysql' | 'postgres' | 'sqlite'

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

/** 转 CSV。 */
export function toCsv(columns: readonly ColumnMeta[], rows: readonly unknown[][]): string {
  const escape = (value: unknown): string => {
    if (value === null || value === undefined) return ''
    if (isBinaryValue(value)) return value.base64
    const text = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
  }
  const lines = [columns.map(column => escape(column.name)).join(',')]
  for (const row of rows) lines.push(row.map(cell => escape(cell)).join(','))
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

/** 值字面量。 */
function literal(value: unknown, dialect: ExportDialect): string {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  if (typeof value === 'boolean') return dialect === 'sqlite' ? (value ? '1' : '0') : (value ? 'TRUE' : 'FALSE')
  if (isBinaryValue(value)) {
    return dialect === 'postgres'
      ? `decode('${value.base64}', 'base64')`
      : `X'${value.base64}'`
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
