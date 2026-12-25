/** 结果导出：CSV / JSON / SQL INSERT（浏览器端生成，不经过服务端）。 */

import type { ColumnMeta } from '../protocol.ts'
import { escapeCsvCell } from '../host/csv.ts'
import { isBinaryValue } from './format.ts'

/** SQL 方言（导出时决定标识符引号与字面量写法）。 */
export type ExportDialect = 'mysql' | 'postgres' | 'sqlite'

/**
 * 二进制列的导出约定（P2-12）：CSV / JSON 统一写成 `0x<hex>` 文本。
 *
 * 导入端 `coerceValue` 识别 `0x…` 并还原成 Buffer，因此 CSV / JSON 也能字节级 round-trip；
 * SQL 导出仍用合法的二进制字面量（MySQL/SQLite `X'…'`、PostgreSQL `decode(…, 'hex')`）。
 */
function binaryText(value: { base64: string }): string {
  return `0x${base64ToHex(value.base64)}`
}

/**
 * 列是否 JSON 类型（含 mysql2 的数字类型码 245，见 P3-1）。
 *
 * 与宿主 `values.ts` 的 `isJsonDataType` 保持同一判定；这里不 import 宿主模块，
 * 避免浏览器产物被 Node 专用的值转换代码（Buffer 等）牵连。
 */
function isJsonColumn(column: ColumnMeta | undefined): boolean {
  const type = (column?.dataType ?? '').trim()
  return type === '245' || /json/i.test(type)
}

/**
 * 把值转成 JSON 列的 JSON 文本。
 *
 * - 字符串先当 JSON 文本使用（驱动有时直接给 `{"a":1}` 这样的文本）；
 * - 不是合法 JSON 的普通字符串按 JSON 字符串字面量序列化（`s` → `"s"`）；
 * - 对象 / 数组 / 数字 / 布尔直接 `JSON.stringify`。
 *
 * 这样 JSON 列顶层标量（`"s"` / `42` / `true`）导出后能原样回导，
 * 而不是以裸文本写回导致 `Invalid JSON text`（P2-11）。
 */
function jsonColumnText(value: unknown): string {
  if (typeof value === 'string') {
    try {
      JSON.parse(value)
      return value
    } catch {
      return JSON.stringify(value)
    }
  }
  return JSON.stringify(value) ?? ''
}

/** 行数组转对象数组；二进制预览对象转成可回导的 `0x<hex>` 文本。 */
export function rowsToObjects(columns: readonly ColumnMeta[], rows: readonly unknown[][]): Record<string, unknown>[] {
  return rows.map(row => {
    const record: Record<string, unknown> = {}
    columns.forEach((column, index) => {
      const value = row[index] ?? null
      record[column.name] = isBinaryValue(value) ? binaryText(value) : value
    })
    return record
  })
}

/**
 * 转义单个 CSV 单元格。
 *
 * 公式注入防护只对「真正的文本」生效（P1-4）：数字 / 布尔不再被加上 `'`，
 * 否则 `-5` 会导出成文本 `'-5`，既改写数据又无法回导。
 * JSON 列与二进制列输出的是序列化后的数据文本，不做公式前缀，保证可逆。
 * RFC 4180 的引号转义由宿主的 {@link escapeCsvCell} 统一处理，和 `stringifyCsv` 共用同一规则。
 */
function csvCell(value: unknown, column?: ColumnMeta): string {
  if (value === null || value === undefined) return ''
  if (isBinaryValue(value)) return escapeCsvCell(binaryText(value), false)
  if (isJsonColumn(column)) return escapeCsvCell(jsonColumnText(value), false)
  if (typeof value === 'string') return escapeCsvCell(value, true)
  if (typeof value === 'number' || typeof value === 'boolean') return escapeCsvCell(String(value), false)
  if (value instanceof Date) return escapeCsvCell(Number.isNaN(value.getTime()) ? '' : value.toISOString(), false)
  return escapeCsvCell(JSON.stringify(value) ?? String(value), false)
}

/** 转 CSV。 */
export function toCsv(columns: readonly ColumnMeta[], rows: readonly unknown[][]): string {
  const lines = [columns.map(column => csvCell(column.name)).join(',')]
  for (const row of rows) lines.push(row.map((cell, index) => csvCell(cell, columns[index])).join(','))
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
function literal(value: unknown, dialect: ExportDialect, column?: ColumnMeta): string {
  if (value === null || value === undefined) return 'NULL'
  // JSON 列必须写成 JSON 文本字面量：顶层字符串标量要带引号、布尔要写 true/false，
  // 否则 MySQL 会把 `'s'` / `TRUE` 当成非 JSON 值拒绝或改类型（P2-11）。
  if (isJsonColumn(column)) return stringLiteral(jsonColumnText(value), dialect)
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
    const values = row.map((value, index) => literal(value, dialect, columns[index])).join(', ')
    return `INSERT INTO ${quoteIdentifier(table, dialect)} (${columnList}) VALUES (${values});`
  }).join('\n')
}
