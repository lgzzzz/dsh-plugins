/** SQL 标识符引用与校验：所有表名 / 列名都必须经过这里。 */

import { DbError } from '../errors.ts'
import type { TableRef } from '../drivers/types.ts'
import type { SqlDialect } from './tokenize.ts'

/** 标识符最大长度。 */
const IDENTIFIER_MAX = 256

/** 校验并返回标识符。 */
export function assertIdentifier(name: unknown, label = '标识符'): string {
  if (typeof name !== 'string' || name.trim() === '') {
    throw new DbError('INVALID_INPUT', `${label}不能为空`)
  }
  const text = name.trim()
  if (text.length > IDENTIFIER_MAX) {
    throw new DbError('INVALID_INPUT', `${label}不能超过 ${IDENTIFIER_MAX} 个字符`)
  }
  if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw new DbError('INVALID_INPUT', `${label}不能包含控制字符`)
  }
  return text
}

/** 按方言引用标识符。 */
export function quoteIdentifier(name: string, dialect: SqlDialect): string {
  const text = assertIdentifier(name)
  if (dialect === 'mysql') return `\`${text.replaceAll('`', '``')}\``
  return `"${text.replaceAll('"', '""')}"`
}

/** 引用表（MySQL 用库名限定，PostgreSQL 用 schema 限定，SQLite 只到表名）。 */
export function quoteTable(table: TableRef, dialect: SqlDialect): string {
  const name = quoteIdentifier(table.table, dialect)
  if (dialect === 'mysql') {
    return table.database === undefined
      ? name
      : `${quoteIdentifier(table.database, dialect)}.${name}`
  }
  if (dialect === 'postgres') {
    return table.schema === undefined
      ? name
      : `${quoteIdentifier(table.schema, dialect)}.${name}`
  }
  return name
}
