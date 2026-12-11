/**
 * SQL 数据服务：Schema 浏览、只读查询、表分页、行编辑、导入与脚本执行。
 *
 * 所有写入都先过 {@link requireWrites}；危险脚本额外要求确认（界面 confirm 或工具审批后的 approved）。
 */

import type {
  ColumnInfo,
  ConnectionRecord,
  ResultSet,
  StatementResult,
  TableDescription,
  TableFilter,
  TableInfo,
  TableSort,
} from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import { parseCsv } from './csv.ts'
import { DbError, failureOf } from './errors.ts'
import {
  type DataContext,
  type DataResult,
  type ImportInput,
  type QueryInput,
  type RowWriteInput,
  type ScriptInput,
  type TablePageInput,
  addHistory,
  assertCapability,
  clampRows,
  clampTimeout,
  columnIndex,
  dialectOf,
  optionalText,
  readBoolean,
  readFilters,
  readSort,
  recordOf,
  requireDangerousApproval,
  requireText,
  requireWrites,
  toResultSet,
} from './data-shared.ts'
import { classifyScript } from './sql/safety.ts'
import { buildCountQuery, buildDelete, buildInsert, buildMultiInsert, buildPageQuery, buildUpdate } from './sql/pagination.ts'
import type { SqlDialect } from './sql/tokenize.ts'
import { coerceRow } from './values.ts'
import type { DriverAdapter, Statement } from './drivers/types.ts'

/** SQL 数据服务。 */
export interface SqlDataService {
  listDatabases(input: { connectionId: unknown; signal?: AbortSignal }): Promise<DataResult<{ databases: { name: string }[] }>>
  listSchemas(input: { connectionId: unknown; database?: unknown; signal?: AbortSignal }): Promise<DataResult<{ schemas: { name: string }[] }>>
  listTables(input: { connectionId: unknown; database?: unknown; schema?: unknown; like?: unknown; signal?: AbortSignal }): Promise<DataResult<{ tables: TableInfo[] }>>
  describe(input: { connectionId: unknown; database?: unknown; schema?: unknown; table: unknown; signal?: AbortSignal }): Promise<DataResult<{ description: TableDescription }>>
  query(input: QueryInput): Promise<DataResult<{ result: ResultSet }>>
  tablePage(input: TablePageInput): Promise<DataResult<{
    columns: ResultSet['columns']
    rows: unknown[][]
    page: number
    pageSize: number
    hasMore: boolean
    total?: number
    durationMs: number
    truncated: boolean
  }>>
  insertRow(input: RowWriteInput): Promise<DataResult<{ affectedRows?: number; statements?: { sql: string; params: unknown[] }[] }>>
  updateRow(input: RowWriteInput): Promise<DataResult<{ affectedRows?: number; statements?: { sql: string; params: unknown[] }[] }>>
  deleteRow(input: RowWriteInput): Promise<DataResult<{ affectedRows?: number; statements?: { sql: string; params: unknown[] }[] }>>
  importRows(input: ImportInput): Promise<DataResult<{
    columns: string[]
    total: number
    inserted?: number
    preview?: unknown[][]
    errors?: { row: number; message: string }[]
  }>>
  script(input: ScriptInput): Promise<DataResult<{
    statements: { index: number; statementClass: string; sql: string }[]
    results?: StatementResult[]
    useTransaction?: boolean
  }>>
}

/** 导入计划。 */
interface ImportPlan {
  columns: string[]
  rows: unknown[][]
  errors: { row: number; message: string }[]
}

/** 构建导入计划：解析文本、映射列、按列类型转换。 */
function buildImportPlan(
  input: ImportInput,
  format: 'csv' | 'json',
  text: string,
  columnsByName: Map<string, ColumnInfo>,
  dialect: SqlDialect,
): ImportPlan {
  const errors: { row: number; message: string }[] = []
  let sourceRows: Record<string, unknown>[] = []
  if (format === 'json') {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new DbError('INVALID_INPUT', 'JSON 解析失败', { detail: error instanceof Error ? error.message : String(error) })
    }
    if (!Array.isArray(parsed)) throw new DbError('INVALID_INPUT', 'JSON 导入需要对象数组')
    sourceRows = parsed.map((item, index) => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        errors.push({ row: index + 1, message: '不是对象' })
        return {}
      }
      return item as Record<string, unknown>
    })
  } else {
    const rows = parseCsv(text)
    const header = readBoolean(input.header, true)
    const first = rows[0] ?? []
    const names = header ? first.map(cell => cell.trim()) : first.map((_, index) => `column_${index + 1}`)
    const body = header ? rows.slice(1) : rows
    sourceRows = body.map((row, index) => {
      const record: Record<string, unknown> = {}
      for (let column = 0; column < names.length; column += 1) {
        record[names[column]] = row[column] ?? null
      }
      if (row.length !== names.length) {
        errors.push({ row: index + (header ? 2 : 1), message: `列数 ${row.length} 与表头 ${names.length} 不一致` })
      }
      return record
    })
  }

  const mapping = typeof input.mapping === 'object' && input.mapping !== null && !Array.isArray(input.mapping)
    ? input.mapping as Record<string, unknown>
    : undefined
  const targetColumns = mapping !== undefined
    ? Object.keys(mapping)
    : [...new Set(sourceRows.flatMap(row => Object.keys(row)))]
  if (targetColumns.length === 0) throw new DbError('INVALID_INPUT', '没有可导入的列')

  const resolved = targetColumns.map(target => {
    const column = columnsByName.get(target.toLowerCase())
    if (column === undefined) {
      throw new DbError('INVALID_INPUT', `表中没有列「${target}」`, { field: 'mapping' })
    }
    return column
  })
  const rows = sourceRows.map((source, index) => {
    try {
      return resolved.map(column => {
        const sourceKey = mapping === undefined ? column.name : mapping[column.name]
        const raw = typeof sourceKey === 'number'
          ? source[Object.keys(source)[sourceKey]]
          : sourceKey === undefined ? source[column.name] : source[String(sourceKey)]
        return coerceRow({ [column.name]: raw }, [column], dialect)[column.name]
      })
    } catch (error) {
      errors.push({ row: index + 1, message: error instanceof Error ? error.message : String(error) })
      return resolved.map(() => null)
    }
  })
  return { columns: resolved.map(column => column.name), rows, errors }
}

/** 创建 SQL 数据服务。 */
export function createSqlDataService(context: DataContext): SqlDataService {
  const { connections, pool, history, now } = context
  const timestamp = (): string => now().toISOString()

  const recordOfId = (connectionId: unknown): ConnectionRecord => recordOf(connections, connectionId)

  const run = <T>(record: ConnectionRecord, task: (adapter: DriverAdapter) => Promise<T>): Promise<T> =>
    pool.run(record, task)

  const runStatements = async (
    record: ConnectionRecord,
    database: string | undefined,
    schema: string | undefined,
    statements: Statement[],
    useTransaction: boolean,
    stopOnError: boolean,
    maxRows: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<StatementResult[]> => run(record, adapter => adapter.runStatements({
    ...(database === undefined ? {} : { database }),
    ...(schema === undefined ? {} : { schema }),
    statements,
    useTransaction,
    stopOnError,
    maxRows,
    timeoutMs,
    ...(signal === undefined ? {} : { signal }),
  }))

  const readSql = async (
    record: ConnectionRecord,
    database: string | undefined,
    schema: string | undefined,
    sql: string,
    maxRows: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<ResultSet> => {
    const results = await runStatements(record, database, schema, [{ sql }], false, true, maxRows, timeoutMs, signal)
    const first = results[0]
    if (first === undefined) throw new DbError('QUERY_FAILED', '查询没有返回结果')
    if (!first.ok) throw new DbError('QUERY_FAILED', first.error?.message ?? '查询失败')
    return toResultSet(first, maxRows)
  }

  const tableRefOf = (
    table: string,
    database: string | undefined,
    schema: string | undefined,
  ): { table: string; database?: string; schema?: string } => ({
    table,
    ...(database === undefined ? {} : { database }),
    ...(schema === undefined ? {} : { schema }),
  })

  const describeTable = (
    record: ConnectionRecord,
    table: string,
    database: string | undefined,
    schema: string | undefined,
  ): Promise<TableDescription> => run(record, adapter => adapter.describe({
    table,
    ...(database === undefined ? {} : { database }),
    ...(schema === undefined ? {} : { schema }),
  }))

  return {
    async listDatabases(input) {
      try {
        const record = recordOfId(input.connectionId)
        assertCapability(record, 'rows')
        const databases = await run(record, adapter => adapter.listDatabases())
        return { ok: true, databases }
      } catch (error) {
        return failureOf(error)
      }
    },

    async listSchemas(input) {
      try {
        const record = recordOfId(input.connectionId)
        assertCapability(record, 'rows')
        const database = optionalText(input.database, 'database', 256)
        const schemas = await run(record, adapter => adapter.listSchemas(database))
        return { ok: true, schemas }
      } catch (error) {
        return failureOf(error)
      }
    },

    async listTables(input) {
      try {
        const record = recordOfId(input.connectionId)
        assertCapability(record, 'rows')
        const database = optionalText(input.database, 'database', 256)
        const schema = optionalText(input.schema, 'schema', 256)
        const like = optionalText(input.like, 'like', 256)
        const tables = await run(record, adapter => adapter.listTables({
          ...(database === undefined ? {} : { database }),
          ...(schema === undefined ? {} : { schema }),
          ...(like === undefined ? {} : { like }),
        }))
        return { ok: true, tables }
      } catch (error) {
        return failureOf(error)
      }
    },

    async describe(input) {
      try {
        const record = recordOfId(input.connectionId)
        assertCapability(record, 'rows')
        const description = await describeTable(
          record,
          requireText(input.table, 'table', 256),
          optionalText(input.database, 'database', 256),
          optionalText(input.schema, 'schema', 256),
        )
        return { ok: true, description }
      } catch (error) {
        return failureOf(error)
      }
    },

    async query(input) {
      const record = recordOfId(input.connectionId)
      const database = optionalText(input.database, 'database', 256)
      const schema = optionalText(input.schema, 'schema', 256)
      const maxRows = clampRows(input.maxRows, LIMITS.toolDefaultRows)
      const timeoutMs = clampTimeout(input.timeoutMs)
      const startedAt = timestamp()
      const started = Date.now()
      try {
        assertCapability(record, 'sql')
        const sql = requireText(input.sql, 'sql', 1000000)
        const classified = classifyScript(sql, dialectOf(record))
        if (classified.length === 0) throw new DbError('INVALID_INPUT', 'SQL 不能为空', { field: 'sql' })
        if (classified.length > 1) {
          throw new DbError('MULTIPLE_STATEMENTS', '只读查询一次只能执行一条语句', { field: 'sql' })
        }
        if (classified[0].class !== 'read') {
          throw new DbError('DANGEROUS_SQL', '只读查询只允许 SELECT / SHOW / DESCRIBE / EXPLAIN / WITH 等只读语句', { field: 'sql' })
        }
        const result = await readSql(record, database, schema, sql, maxRows, timeoutMs, input.signal)
        await addHistory(history, record, {
          kind: 'sql', text: sql, database, schema, startedAt,
          durationMs: Date.now() - started, rowCount: result.rowCount, ok: true,
        })
        return { ok: true, result }
      } catch (error) {
        const failure = failureOf(error)
        if (typeof input.sql === 'string') {
          await addHistory(history, record, {
            kind: 'sql', text: input.sql, database, schema, startedAt,
            durationMs: Date.now() - started, rowCount: 0, ok: false, errorCode: failure.error.code,
          })
        }
        return failure
      }
    },

    async tablePage(input) {
      try {
        const record = recordOfId(input.connectionId)
        assertCapability(record, 'rows')
        const dialect = dialectOf(record)
        const table = requireText(input.table, 'table', 256)
        const database = optionalText(input.database, 'database', 256)
        const schema = optionalText(input.schema, 'schema', 256)
        const pageSize = Math.max(1, Math.min(
          typeof input.pageSize === 'number' && Number.isFinite(input.pageSize) ? Math.floor(input.pageSize) : LIMITS.defaultPageSize,
          500,
        ))
        const page = Math.max(1, typeof input.page === 'number' && Number.isFinite(input.page) ? Math.floor(input.page) : 1)
        const filters: TableFilter[] = readFilters(input.filters)
        const sort: TableSort | undefined = readSort(input.sort)
        const timeoutMs = clampTimeout(input.timeoutMs)
        const tableRef = tableRefOf(table, database, schema)
        const query = buildPageQuery({
          dialect,
          table: tableRef,
          filters,
          ...(sort === undefined ? {} : { sort }),
          limit: pageSize,
          offset: (page - 1) * pageSize,
        })
        const started = Date.now()
        const results = await runStatements(record, database, schema, [query], false, true, pageSize, timeoutMs, input.signal)
        const first = results[0]
        if (first === undefined || !first.ok) {
          throw new DbError('QUERY_FAILED', first?.error?.message ?? '读取表数据失败')
        }
        let total: number | undefined
        if (readBoolean(input.count, false)) {
          const countQuery = buildCountQuery({ dialect, table: tableRef, filters })
          const countResults = await runStatements(record, database, schema, [countQuery], false, true, 1, timeoutMs, input.signal)
          const countFirst = countResults[0]
          if (countFirst !== undefined && countFirst.ok) total = Number(countFirst.rows?.[0]?.[0] ?? 0)
        }
        const rows = first.rows ?? []
        return {
          ok: true,
          columns: first.columns ?? [],
          rows,
          page,
          pageSize,
          hasMore: rows.length >= pageSize,
          ...(total === undefined ? {} : { total }),
          durationMs: Date.now() - started,
          truncated: first.truncated === true,
        }
      } catch (error) {
        return failureOf(error)
      }
    },

    async insertRow(input) {
      try {
        const record = recordOfId(input.connectionId)
        assertCapability(record, 'rows')
        requireWrites(record)
        const dialect = dialectOf(record)
        const table = requireText(input.table, 'table', 256)
        const database = optionalText(input.database, 'database', 256)
        const schema = optionalText(input.schema, 'schema', 256)
        if (typeof input.values !== 'object' || input.values === null || Array.isArray(input.values)) {
          throw new DbError('INVALID_INPUT', 'values 必须是对象', { field: 'values' })
        }
        const description = await describeTable(record, table, database, schema)
        const values = coerceRow(input.values as Record<string, unknown>, description.columns, dialect)
        const statement = buildInsert(dialect, tableRefOf(table, database, schema), values)
        if (readBoolean(input.dryRun, false)) return { ok: true, statements: [statement] }
        const results = await runStatements(record, database, schema, [statement], true, true, 1, clampTimeout(input.timeoutMs), input.signal)
        const first = results[0]
        if (first === undefined || !first.ok) throw new DbError('QUERY_FAILED', first?.error?.message ?? '插入失败')
        return { ok: true, affectedRows: first.affectedRows ?? 0 }
      } catch (error) {
        return failureOf(error)
      }
    },

    async updateRow(input) {
      try {
        const record = recordOfId(input.connectionId)
        assertCapability(record, 'rows')
        requireWrites(record)
        const dialect = dialectOf(record)
        const table = requireText(input.table, 'table', 256)
        const database = optionalText(input.database, 'database', 256)
        const schema = optionalText(input.schema, 'schema', 256)
        if (typeof input.key !== 'object' || input.key === null || Array.isArray(input.key)) {
          throw new DbError('INVALID_INPUT', 'key 必须是对象', { field: 'key' })
        }
        if (typeof input.changes !== 'object' || input.changes === null || Array.isArray(input.changes)) {
          throw new DbError('INVALID_INPUT', 'changes 必须是对象', { field: 'changes' })
        }
        const description = await describeTable(record, table, database, schema)
        const key = coerceRow(input.key as Record<string, unknown>, description.columns, dialect)
        const changes = coerceRow(input.changes as Record<string, unknown>, description.columns, dialect)
        const statement = buildUpdate(dialect, tableRefOf(table, database, schema), changes, key)
        if (readBoolean(input.dryRun, false)) return { ok: true, statements: [statement] }
        const results = await runStatements(record, database, schema, [statement], true, true, 1, clampTimeout(input.timeoutMs), input.signal)
        const first = results[0]
        if (first === undefined || !first.ok) throw new DbError('QUERY_FAILED', first?.error?.message ?? '更新失败')
        if ((first.affectedRows ?? 0) === 0) {
          throw new DbError('CONFLICT', '没有行被更新：记录可能已被修改或删除', { hint: '刷新当前页后重试。' })
        }
        return { ok: true, affectedRows: first.affectedRows ?? 0 }
      } catch (error) {
        return failureOf(error)
      }
    },

    async deleteRow(input) {
      try {
        const record = recordOfId(input.connectionId)
        assertCapability(record, 'rows')
        requireWrites(record)
        const dialect = dialectOf(record)
        const table = requireText(input.table, 'table', 256)
        const database = optionalText(input.database, 'database', 256)
        const schema = optionalText(input.schema, 'schema', 256)
        const keys = input.keys
        if (!Array.isArray(keys) || keys.length === 0) {
          throw new DbError('INVALID_INPUT', 'keys 必须是非空数组', { field: 'keys' })
        }
        if (keys.some(item => typeof item !== 'object' || item === null || Array.isArray(item))) {
          throw new DbError('INVALID_INPUT', 'keys 的每一项都必须是对象', { field: 'keys' })
        }
        if (keys.length > 500) throw new DbError('LIMIT_REACHED', '一次最多删除 500 行')
        const description = await describeTable(record, table, database, schema)
        const statements = (keys as Record<string, unknown>[]).map(key => buildDelete(
          dialect,
          tableRefOf(table, database, schema),
          coerceRow(key, description.columns, dialect),
        ))
        if (readBoolean(input.dryRun, false)) return { ok: true, statements }
        const results = await runStatements(record, database, schema, statements, true, true, 1, clampTimeout(input.timeoutMs), input.signal)
        const failed = results.find(result => !result.ok)
        if (failed !== undefined) throw new DbError('QUERY_FAILED', failed.error?.message ?? '删除失败')
        const affectedRows = results.reduce((sum, result) => sum + (result.affectedRows ?? 0), 0)
        return { ok: true, affectedRows }
      } catch (error) {
        return failureOf(error)
      }
    },

    async importRows(input) {
      try {
        const record = recordOfId(input.connectionId)
        assertCapability(record, 'import')
        requireWrites(record)
        const dialect = dialectOf(record)
        const table = requireText(input.table, 'table', 256)
        const database = optionalText(input.database, 'database', 256)
        const schema = optionalText(input.schema, 'schema', 256)
        const format = input.format === 'json' ? 'json' : input.format === 'csv' ? 'csv' : undefined
        if (format === undefined) throw new DbError('INVALID_INPUT', 'format 只能是 csv 或 json', { field: 'format' })
        const text = typeof input.text === 'string' ? input.text : ''
        if (text === '') throw new DbError('INVALID_INPUT', '导入内容为空', { field: 'text' })
        if (Buffer.byteLength(text, 'utf8') > LIMITS.importMaxBytes) {
          throw new DbError('INVALID_INPUT', `导入内容不能超过 ${LIMITS.importMaxBytes} 字节`, { field: 'text' })
        }
        const description = await describeTable(record, table, database, schema)
        const plan = buildImportPlan(input, format, text, columnIndex(description.columns), dialect)
        if (plan.rows.length > LIMITS.importMaxRows) {
          throw new DbError('LIMIT_REACHED', `一次最多导入 ${LIMITS.importMaxRows} 行`)
        }
        if (readBoolean(input.dryRun, false)) {
          return { ok: true, columns: plan.columns, total: plan.rows.length, preview: plan.rows.slice(0, 20), errors: plan.errors }
        }
        if (plan.errors.length > 0) {
          throw new DbError('IMPORT_FAILED', '存在无法转换的行', {
            detail: plan.errors.slice(0, 5).map(item => `第 ${item.row} 行：${item.message}`).join('；'),
          })
        }
        const statements: Statement[] = []
        for (let start = 0; start < plan.rows.length; start += LIMITS.importBatchSize) {
          statements.push(buildMultiInsert(
            dialect,
            tableRefOf(table, database, schema),
            plan.columns,
            plan.rows.slice(start, start + LIMITS.importBatchSize),
          ))
        }
        const results = await runStatements(record, database, schema, statements, true, true, 1, clampTimeout(input.timeoutMs), input.signal)
        const failed = results.find(result => !result.ok)
        if (failed !== undefined) {
          throw new DbError('IMPORT_FAILED', failed.error?.message ?? '导入失败', { hint: '整批已回滚，未写入任何行。' })
        }
        const inserted = results.reduce((sum, result) => sum + (result.affectedRows ?? 0), 0)
        return { ok: true, columns: plan.columns, total: plan.rows.length, inserted }
      } catch (error) {
        return failureOf(error)
      }
    },

    async script(input) {
      const record = recordOfId(input.connectionId)
      const database = optionalText(input.database, 'database', 256)
      const schema = optionalText(input.schema, 'schema', 256)
      const startedAt = timestamp()
      const started = Date.now()
      try {
        assertCapability(record, 'script')
        const sql = requireText(input.sql, 'sql', 1000000)
        const classified = classifyScript(sql, dialectOf(record))
        if (classified.length === 0) throw new DbError('INVALID_INPUT', 'SQL 不能为空', { field: 'sql' })
        const hasWrite = classified.some(item => item.class !== 'read')
        const hasDangerous = classified.some(item => item.class === 'dangerous')
        if (hasWrite) requireWrites(record)
        if (hasDangerous) {
          requireDangerousApproval(
            readBoolean(input.approved, false),
            readBoolean(input.confirm, false),
            '脚本包含危险语句（DDL / 权限 / 事务控制等），需要确认',
          )
        }
        const statements = classified.map((item, index) => ({ index, statementClass: item.class, sql: item.text }))
        if (readBoolean(input.dryRun, false)) return { ok: true, statements }
        const useTransaction = readBoolean(input.useTransaction, true)
        const stopOnError = readBoolean(input.stopOnError, true)
        const results = await runStatements(
          record,
          database,
          schema,
          classified.map(item => ({ sql: item.text })),
          useTransaction,
          stopOnError,
          LIMITS.toolMaxRows,
          clampTimeout(input.timeoutMs),
          input.signal,
        )
        await addHistory(history, record, {
          kind: 'sql', text: sql, database, schema, startedAt,
          durationMs: Date.now() - started,
          rowCount: results.reduce((sum, item) => sum + (item.rowCount ?? 0), 0),
          ok: true,
        })
        return { ok: true, statements, results, useTransaction }
      } catch (error) {
        const failure = failureOf(error)
        if (typeof input.sql === 'string') {
          await addHistory(history, record, {
            kind: 'sql', text: input.sql, database, schema, startedAt,
            durationMs: Date.now() - started, rowCount: 0, ok: false, errorCode: failure.error.code,
          })
        }
        return failure
      }
    },
  }
}
