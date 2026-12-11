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
import { quoteIdentifier } from './sql/identifiers.ts'
import type { SqlDialect } from './sql/tokenize.ts'
import { coerceRow, coerceValue } from './values.ts'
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
    warnings?: string[]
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
  script(input: ScriptInput): Promise<DataResult<ScriptRunPayload>>
  execute(input: ScriptInput): Promise<DataResult<ScriptRunPayload>>
}

/** 脚本 / 单语句执行的返回载荷。 */
interface ScriptRunPayload {
  statements: { index: number; statementClass: string; sql: string }[]
  results?: StatementResult[]
  useTransaction?: boolean
}

/** 导入计划。 */
interface ImportPlan {
  columns: string[]
  rows: unknown[][]
  errors: { row: number; message: string }[]
  total: number
}

/** 把行错误压成一段可读详情（最多 5 条）。 */
function importErrorDetail(errors: readonly { row: number; message: string }[]): string {
  return errors.slice(0, 5).map(item => `第 ${item.row} 行：${item.message}`).join('；')
}

/** 导入源行：行号用于错误提示，value 以源列名为键。 */
interface ImportSourceRow {
  row: number
  value: Record<string, unknown>
}

/** 解析后的导入源。 */
interface ImportSource {
  rows: ImportSourceRow[]
  errors: { row: number; message: string }[]
  total: number
  /** CSV 是否首行是表头（JSON 恒为 false）。 */
  header: boolean
  /** CSV 列名：表头名称，或无表头时生成的 column_1…column_N。 */
  names: string[]
}

/** 目标列及每列的取值来源。 */
interface ImportMapping {
  columns: ColumnInfo[]
  /** 与 columns 一一对应：源列名或 0 开始的源列序号。 */
  specs: (string | number)[]
}

/** mapping 里的一条：保留用户写的目标列名用于报错，spec 为源列名 / 序号。 */
interface ImportMappingEntry {
  target: string
  spec: string | number
}

/** 解析 JSON 数组为源行。 */
function parseJsonSource(text: string): ImportSource {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new DbError('INVALID_INPUT', 'JSON 解析失败', { detail: error instanceof Error ? error.message : String(error) })
  }
  if (!Array.isArray(parsed)) throw new DbError('INVALID_INPUT', 'JSON 导入需要对象数组')
  const rows: ImportSourceRow[] = []
  const errors: { row: number; message: string }[] = []
  parsed.forEach((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      errors.push({ row: index + 1, message: '不是对象' })
      return
    }
    rows.push({ row: index + 1, value: item as Record<string, unknown> })
  })
  return { rows, errors, total: parsed.length, header: false, names: [] }
}

/** 解析 CSV 为源行（表头校验、列数校验都在这里完成）。 */
function parseCsvSource(input: ImportInput, text: string): ImportSource {
  const rows = parseCsv(text)
  const header = readBoolean(input.header, true)
  const first = rows[0] ?? []
  if (first.length === 0) {
    throw new DbError('INVALID_INPUT', 'CSV 没有可导入的列', {
      field: 'text',
      hint: '请确认内容非空，且开启了「首行是表头」时首行是列名。',
    })
  }
  let names: string[]
  if (header) {
    names = first.map(cell => cell.trim())
    if (names.some(name => name === '')) {
      throw new DbError('INVALID_INPUT', 'CSV 表头存在空列名', {
        field: 'header',
        hint: '请补全表头，或关闭「首行是表头」后按列顺序导入。',
      })
    }
    const seen = new Set<string>()
    for (const name of names) {
      const lower = name.toLowerCase()
      if (seen.has(lower)) {
        throw new DbError('INVALID_INPUT', `CSV 表头存在重复列「${name}」`, { field: 'header' })
      }
      seen.add(lower)
    }
  } else {
    names = first.map((_, index) => `column_${index + 1}`)
  }
  const body = header ? rows.slice(1) : rows
  const baseRow = header ? 2 : 1
  const sourceRows: ImportSourceRow[] = []
  const errors: { row: number; message: string }[] = []
  body.forEach((row, index) => {
    if (row.length !== names.length) {
      errors.push({
        row: baseRow + index,
        message: `列数 ${row.length} 与${header ? '表头' : '首行'} ${names.length} 不一致`,
      })
      return
    }
    const record: Record<string, unknown> = {}
    names.forEach((name, columnIndex) => {
      record[name] = row[columnIndex] ?? null
    })
    sourceRows.push({ row: baseRow + index, value: record })
  })
  return { rows: sourceRows, errors, total: body.length, header, names }
}

/** 按格式解析导入文本。 */
function parseImportSource(input: ImportInput, format: 'csv' | 'json', text: string): ImportSource {
  return format === 'json' ? parseJsonSource(text) : parseCsvSource(input, text)
}

/** 读取并校验 mapping 入参；目标列名统一按小写做键。 */
function readImportMapping(
  input: ImportInput,
  format: 'csv' | 'json',
  source: ImportSource,
): Map<string, ImportMappingEntry> {
  const raw = typeof input.mapping === 'object' && input.mapping !== null && !Array.isArray(input.mapping)
    ? input.mapping as Record<string, unknown>
    : undefined
  const mapping = new Map<string, ImportMappingEntry>()
  if (raw === undefined) return mapping
  for (const [target, spec] of Object.entries(raw)) {
    const targetName = target.trim()
    if (targetName === '') throw new DbError('INVALID_INPUT', 'mapping 的目标列名不能为空', { field: 'mapping' })
    const lower = targetName.toLowerCase()
    if (mapping.has(lower)) {
      throw new DbError('INVALID_INPUT', `mapping 中重复出现目标列「${targetName}」`, { field: 'mapping' })
    }
    if (typeof spec === 'number') {
      if (!Number.isInteger(spec) || spec < 0) {
        throw new DbError('INVALID_INPUT', `mapping.${targetName} 的源列序号必须是非负整数`, { field: 'mapping' })
      }
      if (format === 'csv' && spec >= source.names.length) {
        throw new DbError('INVALID_INPUT', `mapping.${targetName} 的源列序号 ${spec} 超出 CSV 的 ${source.names.length} 列`, { field: 'mapping' })
      }
      mapping.set(lower, { target: targetName, spec })
      continue
    }
    if (typeof spec !== 'string' || spec.trim() === '') {
      throw new DbError('INVALID_INPUT', `mapping.${targetName} 必须是源列名或 0 开始的列序号`, { field: 'mapping' })
    }
    if (format === 'csv' && !source.header) {
      throw new DbError('INVALID_INPUT', '无表头导入时 mapping 的源列请使用 0 开始的列序号', { field: 'mapping' })
    }
    const sourceName = spec.trim()
    if (format === 'csv' && source.header) {
      const exists = source.names.some(name => name.toLowerCase() === sourceName.toLowerCase())
      if (!exists) {
        throw new DbError('INVALID_INPUT', `mapping.${targetName} 指向的源列「${sourceName}」不在 CSV 表头中`, {
          field: 'mapping',
          hint: `可用表头：${source.names.join(' / ')}`,
        })
      }
    }
    mapping.set(lower, { target: targetName, spec: sourceName })
  }
  return mapping
}

/** 源行里出现过的字段名（按首次出现顺序，大小写不敏感去重）。 */
function sourceFieldNames(rows: readonly ImportSourceRow[]): string[] {
  const names: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    for (const key of Object.keys(row.value)) {
      const lower = key.toLowerCase()
      if (seen.has(lower)) continue
      seen.add(lower)
      names.push(key)
    }
  }
  return names
}

/** 解析目标列与每列取值来源：显式 mapping > 无表头位置映射 > 同名列。 */
function resolveImportMapping(
  input: ImportInput,
  format: 'csv' | 'json',
  source: ImportSource,
  columns: readonly ColumnInfo[],
  columnsByName: Map<string, ColumnInfo>,
): ImportMapping {
  const mapping = readImportMapping(input, format, source)
  const targets: ColumnInfo[] = []
  const specs: (string | number)[] = []
  const push = (column: ColumnInfo, spec: string | number): void => {
    if (targets.includes(column)) {
      throw new DbError('INVALID_INPUT', `mapping 中多个目标列解析到同一列「${column.name}」`, { field: 'mapping' })
    }
    targets.push(column)
    specs.push(spec)
  }
  if (mapping.size > 0) {
    for (const entry of mapping.values()) {
      const column = columnsByName.get(entry.target.toLowerCase())
      if (column === undefined) {
        throw new DbError('INVALID_INPUT', `表中没有列「${entry.target}」`, {
          field: 'mapping',
          hint: `可用列：${columns.map(item => item.name).join(' / ')}`,
        })
      }
      push(column, entry.spec)
    }
    return { columns: targets, specs }
  }
  if (format === 'csv' && !source.header) {
    // 没有表头也没有 mapping：按目标列顺序位置映射。
    if (source.names.length > columns.length) {
      throw new DbError('INVALID_INPUT', `无表头导入：CSV 有 ${source.names.length} 列，超过表的 ${columns.length} 列`, {
        field: 'mapping',
        hint: '请提供 mapping 指定目标列，或勾选「首行是表头」。',
      })
    }
    columns.slice(0, source.names.length).forEach((column, index) => push(column, index))
  } else {
    // 由源数据字段决定目标列；字段名与表列名大小写不敏感匹配。
    for (const name of sourceFieldNames(source.rows)) {
      const column = columnsByName.get(name.toLowerCase())
      if (column === undefined) {
        throw new DbError('INVALID_INPUT', `表中没有列「${name}」`, {
          field: 'mapping',
          hint: `可用列：${columns.map(item => item.name).join(' / ')}`,
        })
      }
      push(column, column.name)
    }
  }
  if (targets.length === 0) throw new DbError('INVALID_INPUT', '没有可导入的列')
  return { columns: targets, specs }
}

/** 按映射取一行里某列的原始值（源列名大小写不敏感）。 */
function importCellOf(
  row: ImportSourceRow,
  positions: readonly string[],
  lowerValues: ReadonlyMap<string, unknown>,
  spec: string | number,
): unknown {
  if (typeof spec === 'number') {
    const key = positions[spec]
    return key === undefined ? undefined : row.value[key]
  }
  return lowerValues.get(spec.toLowerCase())
}

/** 把源行按映射转换成待插入的行；单行失败只记入 errors。 */
function convertImportRows(
  source: ImportSource,
  mapping: ImportMapping,
  dialect: SqlDialect,
): { rows: unknown[][]; errors: { row: number; message: string }[] } {
  const rows: unknown[][] = []
  const errors = [...source.errors]
  for (const sourceRow of source.rows) {
    const positions = Object.keys(sourceRow.value)
    const lowerValues = new Map<string, unknown>()
    for (const [key, value] of Object.entries(sourceRow.value)) lowerValues.set(key.toLowerCase(), value)
    try {
      rows.push(mapping.columns.map((column, index) => {
        const raw = importCellOf(sourceRow, positions, lowerValues, mapping.specs[index])
        return coerceValue(raw, column.dataType, dialect)
      }))
    } catch (error) {
      errors.push({ row: sourceRow.row, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { rows, errors }
}

/**
 * 构建导入计划（编排）：解析源、解析列映射、按列类型转换。
 *
 * 列名匹配一律大小写不敏感；`header:false` 且没有 mapping 时按目标列顺序位置映射；
 * 单行失败只记入 `errors`，由调用方按 `stopOnError` 决定整批失败还是跳过该行。
 */
function buildImportPlan(
  input: ImportInput,
  format: 'csv' | 'json',
  text: string,
  columns: readonly ColumnInfo[],
  columnsByName: Map<string, ColumnInfo>,
  dialect: SqlDialect,
): ImportPlan {
  const source = parseImportSource(input, format, text)
  const mapping = resolveImportMapping(input, format, source, columns, columnsByName)
  const converted = convertImportRows(source, mapping, dialect)
  return {
    columns: mapping.columns.map(column => column.name),
    rows: converted.rows,
    errors: converted.errors,
    total: source.total,
  }
}

/** 批量执行语句的选项。 */
interface RunStatementsArgs {
  database?: string
  schema?: string
  statements: Statement[]
  useTransaction: boolean
  stopOnError: boolean
  maxRows: number
  timeoutMs: number
  /** 只读路径必须传 true，由驱动开数据库级只读事务兜底。 */
  readOnly: boolean
  signal?: AbortSignal
}

/** 主键缓存条目。 */
interface PrimaryKeyCacheEntry {
  columns: string[]
  expiresAt: number
}

/** 主键缓存有效期：结构变更通常由 UI 重新描述感知，这里只避免翻页重复 describe。 */
const PRIMARY_KEY_CACHE_TTL_MS = 60_000
/** 主键缓存条数上限。 */
const PRIMARY_KEY_CACHE_MAX = 100

/** 从表结构里取主键列：优先 indexes 的 primary 标记，其次列上的 key 标记。 */
function primaryKeyColumnsOf(description: TableDescription): string[] {
  const index = description.indexes.find(item => item.primary === true)
  if (index !== undefined && index.columns.length > 0) return [...index.columns]
  return description.columns
    .filter(column => typeof column.key === 'string' && /^(pri|pk|p)$/i.test(column.key.trim()))
    .map(column => column.name)
}

/**
 * 在分页查询的 LIMIT 前补上主键排序：
 * - 没有用户排序时默认按主键升序；
 * - 有用户排序时把其余主键列作为 tiebreaker，避免重复值下 OFFSET 翻页重复 / 漏行。
 *
 * `buildPageQuery` 只支持单列排序，这里在其固定形状（`… LIMIT <占位符> OFFSET <占位符>`）上追加；
 * 形状对不上时原样返回，绝不让分页因为拿不到排序而失败。
 */
function stabilizePageQuery(
  query: { sql: string; params: unknown[] },
  dialect: SqlDialect,
  sort: TableSort | undefined,
  primaryKey: readonly string[],
): { sql: string; params: unknown[] } {
  if (primaryKey.length === 0) return query
  const extra = primaryKey
    .filter(column => sort === undefined || column.toLowerCase() !== sort.column.toLowerCase())
    .map(column => `${quoteIdentifier(column, dialect)} ASC`)
  if (extra.length === 0) return query
  const marker = ' LIMIT '
  const at = query.sql.lastIndexOf(marker)
  if (at < 0) return query
  const order = sort === undefined ? ` ORDER BY ${extra.join(', ')}` : `, ${extra.join(', ')}`
  return { sql: `${query.sql.slice(0, at)}${order}${query.sql.slice(at)}`, params: query.params }
}

/** 创建 SQL 数据服务。 */
export function createSqlDataService(context: DataContext): SqlDataService {
  const { connections, pool, history, now } = context
  const timestamp = (): string => now().toISOString()

  const recordOfId = (connectionId: unknown): ConnectionRecord => recordOf(connections, connectionId)

  const run = <T>(record: ConnectionRecord, task: (adapter: DriverAdapter) => Promise<T>): Promise<T> =>
    pool.run(record, task)

  const runStatements = async (record: ConnectionRecord, options: RunStatementsArgs): Promise<StatementResult[]> =>
    run(record, adapter => adapter.runStatements({
      ...(options.database === undefined ? {} : { database: options.database }),
      ...(options.schema === undefined ? {} : { schema: options.schema }),
      statements: options.statements,
      useTransaction: options.useTransaction,
      stopOnError: options.stopOnError,
      maxRows: options.maxRows,
      timeoutMs: options.timeoutMs,
      readOnly: options.readOnly,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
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
    const results = await runStatements(record, {
      database,
      schema,
      statements: [{ sql }],
      useTransaction: false,
      stopOnError: true,
      maxRows,
      timeoutMs,
      readOnly: true,
      signal,
    })
    const first = results[0]
    if (first === undefined) throw new DbError('QUERY_FAILED', '查询没有返回结果')
    if (!first.ok) throw new DbError('QUERY_FAILED', first.error?.message ?? '查询失败')
    return toResultSet(first)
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

  /** 主键小缓存：避免每次翻页都重新 describe（结构变化 60 秒内由 TTL 兜底）。 */
  const primaryKeyCache = new Map<string, PrimaryKeyCacheEntry>()

  const primaryKeyOf = async (
    record: ConnectionRecord,
    table: string,
    database: string | undefined,
    schema: string | undefined,
  ): Promise<string[]> => {
    const key = [record.id, database ?? '', schema ?? '', table].join('\u0000')
    const nowMs = Date.now()
    const cached = primaryKeyCache.get(key)
    if (cached !== undefined && cached.expiresAt > nowMs) return cached.columns
    let columns: string[] = []
    try {
      columns = primaryKeyColumnsOf(await describeTable(record, table, database, schema))
    } catch {
      // 视图 / 权限不足时 describe 可能失败：没有主键就退化为用户排序，分页仍然可用。
      columns = []
    }
    if (primaryKeyCache.size >= PRIMARY_KEY_CACHE_MAX) {
      const oldest = primaryKeyCache.keys().next().value
      if (oldest !== undefined) primaryKeyCache.delete(oldest)
    }
    primaryKeyCache.set(key, { columns, expiresAt: nowMs + PRIMARY_KEY_CACHE_TTL_MS })
    return columns
  }

  /**
   * 脚本执行内核：`script` 允许一条或多条语句，`execute`（db_execute）只允许一条。
   * 参数校验全部放在 try 内，坏连接 / 坏参数都返回失败信封而不是 reject。
   */
  const runScript = async (input: ScriptInput, singleStatement: boolean): Promise<DataResult<ScriptRunPayload>> => {
    const startedAt = timestamp()
    const started = Date.now()
    let record: ConnectionRecord | undefined
    let database: string | undefined
    let schema: string | undefined
    try {
      record = recordOfId(input.connectionId)
      database = optionalText(input.database, 'database', 256)
      schema = optionalText(input.schema, 'schema', 256)
      assertCapability(record, 'script')
      const sql = requireText(input.sql, 'sql', 1000000)
      const classified = classifyScript(sql, dialectOf(record))
      if (classified.length === 0) throw new DbError('INVALID_INPUT', 'SQL 不能为空', { field: 'sql' })
      if (singleStatement && classified.length > 1) {
        throw new DbError('MULTIPLE_STATEMENTS', 'db_execute 一次只能执行一条语句', {
          field: 'sql',
          hint: '请拆成多次调用；需要一次执行多条语句请使用脚本接口（HTTP /script）。',
        })
      }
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
      const results = await runStatements(record, {
        database,
        schema,
        statements: classified.map(item => ({ sql: item.text })),
        useTransaction,
        stopOnError,
        maxRows: LIMITS.toolMaxRows,
        timeoutMs: clampTimeout(input.timeoutMs),
        // 纯读脚本也走只读事务兜底；含写语句的脚本不能开只读。
        readOnly: !hasWrite,
        signal: input.signal,
      })
      await addHistory(history, record, {
        kind: 'sql', text: sql, database, schema, startedAt,
        durationMs: Date.now() - started,
        rowCount: results.reduce((sum, item) => sum + (item.rowCount ?? 0), 0),
        ok: true,
      })
      return { ok: true, statements, results, useTransaction }
    } catch (error) {
      const failure = failureOf(error)
      if (record !== undefined && typeof input.sql === 'string') {
        await addHistory(history, record, {
          kind: 'sql', text: input.sql, database, schema, startedAt,
          durationMs: Date.now() - started, rowCount: 0, ok: false, errorCode: failure.error.code,
        })
      }
      return failure
    }
  }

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
      const startedAt = timestamp()
      const started = Date.now()
      let record: ConnectionRecord | undefined
      let database: string | undefined
      let schema: string | undefined
      try {
        record = recordOfId(input.connectionId)
        database = optionalText(input.database, 'database', 256)
        schema = optionalText(input.schema, 'schema', 256)
        const maxRows = clampRows(input.maxRows, LIMITS.toolDefaultRows)
        const timeoutMs = clampTimeout(input.timeoutMs)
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
        // 连接都解析不出来时没有可写入的历史记录，但错误仍以信封返回。
        if (record !== undefined && typeof input.sql === 'string') {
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
        // 分页稳定排序：没有 sort 时默认按主键升序，有 sort 时追加其余主键列做 tiebreaker。
        const primaryKey = await primaryKeyOf(record, table, database, schema)
        const query = stabilizePageQuery(buildPageQuery({
          dialect,
          table: tableRef,
          filters,
          ...(sort === undefined ? {} : { sort }),
          limit: pageSize,
          offset: (page - 1) * pageSize,
        }), dialect, sort, primaryKey)
        const started = Date.now()
        const results = await runStatements(record, {
          database,
          schema,
          statements: [query],
          useTransaction: false,
          stopOnError: true,
          maxRows: pageSize,
          timeoutMs,
          readOnly: true,
          signal: input.signal,
        })
        const first = results[0]
        if (first === undefined || !first.ok) {
          throw new DbError('QUERY_FAILED', first?.error?.message ?? '读取表数据失败')
        }
        const warnings: string[] = []
        let total: number | undefined
        if (readBoolean(input.count, false)) {
          const countQuery = buildCountQuery({ dialect, table: tableRef, filters })
          try {
            const countResults = await runStatements(record, {
              database,
              schema,
              statements: [countQuery],
              useTransaction: false,
              stopOnError: true,
              maxRows: 1,
              timeoutMs,
              readOnly: true,
              signal: input.signal,
            })
            const countFirst = countResults[0]
            if (countFirst !== undefined && countFirst.ok) {
              const value = Number(countFirst.rows?.[0]?.[0] ?? 0)
              if (Number.isFinite(value)) total = value
              else warnings.push('统计总数失败：数据库返回的不是数字')
            } else {
              warnings.push(`统计总数失败：${countFirst?.error?.message ?? '没有返回结果'}`)
            }
          } catch (error) {
            if (input.signal?.aborted === true) throw error
            warnings.push(`统计总数失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        const rows = first.rows ?? []
        return {
          ok: true,
          columns: first.columns ?? [],
          rows,
          page,
          pageSize,
          // 驱动明确还有更多行，或当前页正好满页（可能还有下一页）。
          hasMore: first.hasMore === true || rows.length >= pageSize,
          ...(total === undefined ? {} : { total }),
          durationMs: Date.now() - started,
          // 如实返回驱动的截断标记：字节 / 单元格上限命中时为 true，而不是靠行数猜。
          truncated: first.truncated === true,
          ...(warnings.length === 0 ? {} : { warnings }),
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
        const results = await runStatements(record, {
          database,
          schema,
          statements: [statement],
          useTransaction: true,
          stopOnError: true,
          maxRows: 1,
          timeoutMs: clampTimeout(input.timeoutMs),
          readOnly: false,
          signal: input.signal,
        })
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
        const results = await runStatements(record, {
          database,
          schema,
          statements: [statement],
          useTransaction: true,
          stopOnError: true,
          maxRows: 1,
          timeoutMs: clampTimeout(input.timeoutMs),
          readOnly: false,
          signal: input.signal,
        })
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
        const results = await runStatements(record, {
          database,
          schema,
          statements,
          useTransaction: true,
          stopOnError: true,
          maxRows: 1,
          timeoutMs: clampTimeout(input.timeoutMs),
          readOnly: false,
          signal: input.signal,
        })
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
        const plan = buildImportPlan(input, format, text, description.columns, columnIndex(description.columns), dialect)
        if (plan.rows.length > LIMITS.importMaxRows) {
          throw new DbError('LIMIT_REACHED', `一次最多导入 ${LIMITS.importMaxRows} 行`)
        }
        const stopOnError = readBoolean(input.stopOnError, true)
        if (readBoolean(input.dryRun, false)) {
          return { ok: true, columns: plan.columns, total: plan.total, preview: plan.rows.slice(0, 20), errors: plan.errors }
        }
        if (plan.errors.length > 0 && stopOnError) {
          throw new DbError('IMPORT_FAILED', '存在无法转换的行', {
            detail: importErrorDetail(plan.errors),
            hint: '整批未写入；可设置 stopOnError:false 跳过错误行后重试。',
          })
        }
        if (plan.rows.length === 0) {
          throw new DbError('IMPORT_FAILED', plan.errors.length === 0 ? '没有可导入的行' : '所有行都无法转换', {
            detail: importErrorDetail(plan.errors),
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
        const results = await runStatements(record, {
          database,
          schema,
          statements,
          useTransaction: true,
          stopOnError: true,
          maxRows: 1,
          timeoutMs: clampTimeout(input.timeoutMs),
          readOnly: false,
          signal: input.signal,
        })
        const failed = results.find(result => !result.ok)
        if (failed !== undefined) {
          throw new DbError('IMPORT_FAILED', failed.error?.message ?? '导入失败', { hint: '整批已回滚，未写入任何行。' })
        }
        const inserted = results.reduce((sum, result) => sum + (result.affectedRows ?? 0), 0)
        return {
          ok: true,
          columns: plan.columns,
          total: plan.total,
          inserted,
          ...(plan.errors.length === 0 ? {} : { errors: plan.errors.slice(0, 100) }),
        }
      } catch (error) {
        return failureOf(error)
      }
    },

    /** 脚本接口：允许一次执行多条语句（HTTP /script 使用）。 */
    script(input) {
      return runScript(input, false)
    },

    /** 单语句执行接口：db_execute 使用，切出多条语句时返回 MULTIPLE_STATEMENTS。 */
    execute(input) {
      return runScript(input, true)
    },
  }
}
