/**
 * 分页、筛选、行编辑与批量插入的 SQL 生成：全部使用参数绑定，
 * 标识符经过 {@link quoteIdentifier}，不接受字符串拼接。
 */

import type { TableFilter, TableSort } from '../../protocol.ts'
import type { TableRef } from '../drivers/types.ts'
import { DbError } from '../errors.ts'
import { quoteIdentifier, quoteTable } from './identifiers.ts'
import type { SqlDialect } from './tokenize.ts'

/** 生成结果。 */
export interface SqlWithParams {
  sql: string
  params: unknown[]
}

/** 分页查询选项。 */
export interface PageQueryOptions {
  dialect: SqlDialect
  table: TableRef
  filters: readonly TableFilter[]
  sort?: TableSort
  limit: number
  offset: number
}

/**
 * 行级删除 / 更新的主键守卫。
 *
 * `key` 由调用方声明，服务端不能假设它就是主键：必须覆盖表结构里的全部主键列，
 * 否则 `WHERE` 会命中多行（复合主键缺列、用普通列当 key）。列名比较大小写不敏感。
 * 没有主键的表直接拒绝行级写——无法唯一确定一行时只能走 SQL 视图手写完整条件。
 */
export function assertKeyCoversPrimaryKey(
  key: Record<string, unknown>,
  primaryKey: readonly string[],
  action: 'delete' | 'update',
): void {
  const label = action === 'delete' ? '删除' : '更新'
  if (primaryKey.length === 0) {
    throw new DbError('INVALID_INPUT', `该表没有主键，无法按行${label}`, {
      field: 'key',
      hint: `没有主键就无法唯一确定一行；请改用 SQL 视图手写带完整 WHERE 的语句。`,
    })
  }
  const provided = new Set(Object.keys(key).map(column => column.toLowerCase()))
  const missing = primaryKey.filter(column => !provided.has(column.toLowerCase()))
  if (missing.length > 0) {
    throw new DbError('INVALID_INPUT', `key 缺少主键列「${missing.join('、')}」，已拒绝${label}`, {
      field: 'key',
      hint: `该表主键为 (${primaryKey.join(', ')})，key 必须包含全部主键列；否则 WHERE 会命中多行。`,
    })
  }
}

/** 位置占位符：MySQL / SQLite 用 `?`，PostgreSQL 用 `$n`。 */
function placeholder(dialect: SqlDialect, index: number): string {
  return dialect === 'postgres' ? `$${index}` : '?'
}

/** 校验非负整数。 */
function nonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new DbError('INVALID_INPUT', `${field} 必须是非负整数`, { field })
  }
  return value
}

/** 生成 WHERE 子句。 */
function buildWhere(
  filters: readonly TableFilter[],
  dialect: SqlDialect,
  params: unknown[],
): string {
  const parts: string[] = []
  for (const filter of filters) {
    const column = quoteIdentifier(filter.column, dialect)
    const operator = filter.operator
    if (operator === 'IS NULL' || operator === 'IS NOT NULL') {
      parts.push(`${column} ${operator}`)
      continue
    }
    if (!['=', '!=', '>', '>=', '<', '<=', 'LIKE'].includes(operator)) {
      throw new DbError('INVALID_INPUT', `不支持的筛选运算符：${String(operator)}`, { field: 'filters' })
    }
    params.push(filter.value ?? '')
    parts.push(`${column} ${operator} ${placeholder(dialect, params.length)}`)
  }
  return parts.length === 0 ? '' : ` WHERE ${parts.join(' AND ')}`
}

/** 生成分页查询。 */
export function buildPageQuery(options: PageQueryOptions): SqlWithParams {
  const params: unknown[] = []
  const where = buildWhere(options.filters, options.dialect, params)
  let order = ''
  if (options.sort !== undefined) {
    const direction = options.sort.direction === 'desc' ? 'DESC' : 'ASC'
    order = ` ORDER BY ${quoteIdentifier(options.sort.column, options.dialect)} ${direction}`
  }
  const limit = nonNegativeInteger(options.limit, 'limit')
  const offset = nonNegativeInteger(options.offset, 'offset')
  params.push(limit, offset)
  const sql = `SELECT * FROM ${quoteTable(options.table, options.dialect)}${where}${order}`
    + ` LIMIT ${placeholder(options.dialect, params.length - 1)} OFFSET ${placeholder(options.dialect, params.length)}`
  return { sql, params }
}

/** 生成 COUNT 查询。 */
export function buildCountQuery(options: Omit<PageQueryOptions, 'limit' | 'offset' | 'sort'>): SqlWithParams {
  const params: unknown[] = []
  const where = buildWhere(options.filters, options.dialect, params)
  return {
    sql: `SELECT COUNT(*) AS count FROM ${quoteTable(options.table, options.dialect)}${where}`,
    params,
  }
}

/** 生成 INSERT。 */
export function buildInsert(
  dialect: SqlDialect,
  table: TableRef,
  values: Record<string, unknown>,
): SqlWithParams {
  const columns = Object.keys(values)
  const target = quoteTable(table, dialect)
  if (columns.length === 0) {
    return {
      sql: dialect === 'mysql'
        ? `INSERT INTO ${target} () VALUES ()`
        : `INSERT INTO ${target} DEFAULT VALUES`,
      params: [],
    }
  }
  const params = columns.map(column => values[column])
  const placeholders = columns.map((_, index) => placeholder(dialect, index + 1))
  return {
    sql: `INSERT INTO ${target} (${columns.map(column => quoteIdentifier(column, dialect)).join(', ')})`
      + ` VALUES (${placeholders.join(', ')})`,
    params,
  }
}

/** 生成 UPDATE（key 为空时报错，避免全表更新）。 */
export function buildUpdate(
  dialect: SqlDialect,
  table: TableRef,
  changes: Record<string, unknown>,
  key: Record<string, unknown>,
): SqlWithParams {
  const changeColumns = Object.keys(changes)
  const keyColumns = Object.keys(key)
  if (changeColumns.length === 0) {
    throw new DbError('INVALID_INPUT', '没有要修改的字段', { field: 'changes' })
  }
  if (keyColumns.length === 0) {
    throw new DbError('INVALID_INPUT', '缺少主键条件', { field: 'key' })
  }
  const params: unknown[] = []
  const set = changeColumns.map(column => {
    params.push(changes[column])
    return `${quoteIdentifier(column, dialect)} = ${placeholder(dialect, params.length)}`
  })
  const where = keyColumns.map(column => {
    params.push(key[column])
    return `${quoteIdentifier(column, dialect)} = ${placeholder(dialect, params.length)}`
  })
  return {
    sql: `UPDATE ${quoteTable(table, dialect)} SET ${set.join(', ')} WHERE ${where.join(' AND ')}`,
    params,
  }
}

/** 生成 DELETE（key 为空时报错，避免全表删除）。 */
export function buildDelete(
  dialect: SqlDialect,
  table: TableRef,
  key: Record<string, unknown>,
): SqlWithParams {
  const keyColumns = Object.keys(key)
  if (keyColumns.length === 0) {
    throw new DbError('INVALID_INPUT', '缺少主键条件', { field: 'key' })
  }
  const params: unknown[] = []
  const where = keyColumns.map(column => {
    params.push(key[column])
    return `${quoteIdentifier(column, dialect)} = ${placeholder(dialect, params.length)}`
  })
  return {
    sql: `DELETE FROM ${quoteTable(table, dialect)} WHERE ${where.join(' AND ')}`,
    params,
  }
}

/** 生成多行 INSERT（导入用）。 */
export function buildMultiInsert(
  dialect: SqlDialect,
  table: TableRef,
  columns: readonly string[],
  rows: readonly unknown[][],
): SqlWithParams {
  if (columns.length === 0 || rows.length === 0) {
    throw new DbError('INVALID_INPUT', '导入列与行不能为空')
  }
  const params: unknown[] = []
  const groups = rows.map(row => {
    const placeholders = row.map(value => {
      params.push(value)
      return placeholder(dialect, params.length)
    })
    return `(${placeholders.join(', ')})`
  })
  return {
    sql: `INSERT INTO ${quoteTable(table, dialect)}`
      + ` (${columns.map(column => quoteIdentifier(column, dialect)).join(', ')})`
      + ` VALUES ${groups.join(', ')}`,
    params,
  }
}
