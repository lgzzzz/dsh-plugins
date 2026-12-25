/**
 * SQL 数据服务：Schema 浏览、只读查询、表分页、行编辑、导入与脚本执行。
 *
 * 所有写入都先过 {@link requireWrites}；危险脚本额外要求确认（界面 confirm 或工具审批后的 approved）。
 */

import type {
  ColumnInfo,
  ConnectionRecord,
  ResultSet,
  ScriptRunPayload,
  StatementResult,
  TableDescription,
  TableFilter,
  TableInfo,
  TableSort,
} from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import { parseCsv } from './csv.ts'
import { DbError, asErrorCode, failureOf } from './errors.ts'
import { LIMITS as HOST_LIMITS } from './limits.ts'
import {
  type DataContext,
  type DataResult,
  type ImportInput,
  type QueryInput,
  type RowWriteInput,
  type ScriptDataResult,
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
import { classifyScript, type ClassifiedStatement } from './sql/safety.ts'
import {
  assertKeyCoversPrimaryKey,
  buildCountQuery,
  buildDelete,
  buildInsert,
  buildMultiInsert,
  buildPageQuery,
  buildUpdate,
} from './sql/pagination.ts'
import { quoteIdentifier } from './sql/identifiers.ts'
import { firstKeyword, hasMysqlExecutableComment, keywordsOutsideQuotes, scanTokens, type SqlDialect, type SqlToken } from './sql/tokenize.ts'
import { coerceRow, coerceValue, parseJsonText } from './values.ts'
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
    /** `errors` 只返回前 `LIMITS.importErrorPreview` 条；true 表示还有未返回的错误。 */
    errorsTruncated?: true
    /** 全部错误条数（含被截断的部分）。 */
    errorCount?: number
  }>>
  script(input: ScriptInput): Promise<ScriptDataResult>
  execute(input: ScriptInput): Promise<ScriptDataResult>
}

/** 导入计划。 */
interface ImportPlan {
  columns: string[]
  rows: ImportCell[][]
  /** 与 rows 一一对应的源行号（CSV = 文件行号，JSON = 数组下标 + 1）。 */
  rowNumbers: number[]
  errors: { row: number; message: string }[]
  total: number
}

/** 把行错误压成一段可读详情（最多 5 条）。 */
function importErrorDetail(errors: readonly { row: number; message: string }[]): string {
  return errors.slice(0, 5).map(item => `第 ${item.row} 行：${item.message}`).join('；')
}

/**
 * 导入源行：行号用于错误提示，value 以源列名为键。
 *
 * 值的三种语义在导入路径上被严格区分（B-15）：
 * - 对象里**没有**这个键 → 该列沿用数据库 DEFAULT（JSON 路径，按行省略列）；
 * - 键的值是显式 `null` → 写入 NULL；
 * - CSV 空字段（含 `""`）→ 写入 NULL（CSV 没有「缺省」这一概念）。
 */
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

/**
 * 导入单元格的「省略」哨兵：与显式 `null`（NULL）和 `undefined`（历史空值）区分。
 *
 * JSON 里缺键时该列不进入 INSERT 的列清单，数据库会套用列 DEFAULT；
 * CSV 路径不会产生这个哨兵（空字段已在解析阶段转成 NULL）。
 */
const OMIT_COLUMN: unique symbol = Symbol('import-omit')

/** 转换后的导入单元格：真实值或 {@link OMIT_COLUMN}。 */
type ImportCell = unknown | typeof OMIT_COLUMN

/** mapping 里的一条：保留用户写的目标列名用于报错，spec 为源列名 / 序号。 */
interface ImportMappingEntry {
  target: string
  spec: string | number
}

/**
 * 解析 JSON 数组为源行。
 *
 * 对象里缺键的列会在 {@link convertImportRows} 里标记为「省略」，
 * 由生成的 INSERT 不列出该列，从而走数据库 DEFAULT；显式 `null` 保持为 NULL。
 */
function parseJsonSource(text: string): ImportSource {
  let parsed: unknown
  try {
    // 用 parseJsonText 而不是 JSON.parse：后者会先把超过 2^53-1 的整数字面量舍入成 double，
    // 之后 coerceValue 再检查也救不回精度（P1-10，与 CSV 路径对齐）。
    parsed = parseJsonText(text)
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

/**
 * 解析 CSV 为源行（表头校验、列数校验都在这里完成）。
 *
 * 空字段统一转成 `null`（即写入 NULL），不会让目标列使用 DEFAULT：
 * CSV 的空单元格无法区分「用户想要 NULL」「用户想要空串」「用户想要默认值」，
 * 这里取最保守的 NULL；需要 DEFAULT 请用 JSON 并省略该键。
 */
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
      const cell = row[columnIndex]
      record[name] = cell === undefined || cell === '' ? null : cell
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

/** 按映射取一行里某列：`present:false` 表示源里根本没有这个键（→ DEFAULT）。 */
function importCellOf(
  row: ImportSourceRow,
  positions: readonly string[],
  lowerValues: ReadonlyMap<string, unknown>,
  spec: string | number,
): { present: boolean; value: unknown } {
  if (typeof spec === 'number') {
    const key = positions[spec]
    if (key === undefined) return { present: false, value: undefined }
    return { present: true, value: row.value[key] }
  }
  const lower = spec.toLowerCase()
  if (!lowerValues.has(lower)) return { present: false, value: undefined }
  return { present: true, value: lowerValues.get(lower) }
}

/**
 * 把源行按映射转换成待插入的行；单行失败只记入 errors。
 *
 * 返回的单元格可能是 {@link OMIT_COLUMN}：只有「源里缺这个键」才会省略，
 * 显式 null 会原样保留并由驱动绑定成 NULL（`coerceValue(null)`）。
 */
function convertImportRows(
  source: ImportSource,
  mapping: ImportMapping,
  dialect: SqlDialect,
): { rows: ImportCell[][]; rowNumbers: number[]; errors: { row: number; message: string }[] } {
  const rows: ImportCell[][] = []
  const rowNumbers: number[] = []
  const errors = [...source.errors]
  for (const sourceRow of source.rows) {
    const positions = Object.keys(sourceRow.value)
    const lowerValues = new Map<string, unknown>()
    for (const [key, value] of Object.entries(sourceRow.value)) lowerValues.set(key.toLowerCase(), value)
    try {
      const cells = mapping.columns.map((column, index) => {
        const cell = importCellOf(sourceRow, positions, lowerValues, mapping.specs[index])
        return cell.present ? coerceValue(cell.value, column.dataType, dialect) : OMIT_COLUMN
      })
      if (cells.every(cell => cell === OMIT_COLUMN)) {
        errors.push({ row: sourceRow.row, message: '这一行没有任何可用的列值' })
        continue
      }
      rows.push(cells)
      rowNumbers.push(sourceRow.row)
    } catch (error) {
      errors.push({ row: sourceRow.row, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { rows, rowNumbers, errors }
}

/** 一组列相同的导入行：同组可以复用一条多行 INSERT。 */
interface ImportGroup {
  columns: string[]
  rows: { values: unknown[]; row: number }[]
}

/**
 * 按「实际出现的列集合」把导入行分组。
 *
 * JSON 每行缺的键可以不同，而多行 INSERT 要求所有行使用同一份列清单；
 * 因此按缺列签名分组，同组生成一条（或按批次拆成多条）INSERT，
 * 缺列的那一组不会在 SQL 里列出该列，从而使用数据库 DEFAULT。
 * 分组只改变跨组行之间的插入顺序，组内顺序保持不变。
 */
function groupImportRows(
  columns: readonly string[],
  rows: readonly ImportCell[][],
  rowNumbers: readonly number[],
): ImportGroup[] {
  const groups = new Map<string, ImportGroup>()
  rows.forEach((row, rowIndex) => {
    const present: number[] = []
    const values: unknown[] = []
    row.forEach((cell, index) => {
      if (cell === OMIT_COLUMN) return
      present.push(index)
      values.push(cell)
    })
    const signature = present.join(',')
    let group = groups.get(signature)
    if (group === undefined) {
      group = { columns: present.map(index => columns[index]), rows: [] }
      groups.set(signature, group)
    }
    group.rows.push({ values, row: rowNumbers[rowIndex] ?? rowIndex + 1 })
  })
  return [...groups.values()]
}

/**
 * 构建导入计划（编排）：解析源、解析列映射、按列类型转换。
 *
 * 列名匹配一律大小写不敏感；`header:false` 且没有 mapping 时按目标列顺序位置映射；
 * 单行失败只记入 `errors`，由调用方按 `stopOnError` 决定整批失败还是跳过该行。
 *
 * 空值语义（B-15）：
 * - JSON 显式 `null` → NULL；
 * - JSON 缺键 → 该列不参与 INSERT（数据库 DEFAULT）；
 * - CSV 空字段 → NULL。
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
    rowNumbers: converted.rowNumbers,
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
  /**
   * 单次执行累计影响行数上限。
   *
   * 宿主侧对**每次含写语句的调用**都传 `LIMITS.multiRowAffected`（不限 dialect、不限
   * `script` / `execute` 入口）：驱动实现了就在执行期拦截并回滚（MySQL 已实现），
   * 未实现的由宿主侧拿到结果后二次校验（`A-3`）。
   */
  maxAffectedRows?: number
  /** 只读路径必须传 true，由驱动开数据库级只读事务兜底。 */
  readOnly: boolean
  signal?: AbortSignal
}

/** 主键缓存条目。 */
interface PrimaryKeyCacheEntry {
  columns: string[]
  expiresAt: number
}

/**
 * 会让 MySQL 隐式提交当前事务的语句首关键字。
 *
 * MySQL 的 DDL、权限语句、LOCK TABLES 在执行前都会先提交当前事务；脚本里出现这些语句时，
 * 事务回滚撤不回它们之前的写入（P1-2）。
 *
 * `BEGIN` / `START TRANSACTION` 与 `COMMIT` / `ROLLBACK` 走 `evaluateScriptOutcome` 的显式分支；
 * `SET autocommit` / `SET … TRANSACTION` 由 {@link mysqlSessionEffect} 单独判定（A-1）——
 * 它们不在这个集合里，因为「是否提交」取决于具体的 SET 形式与取值。
 */
const MYSQL_IMPLICIT_COMMIT_KEYWORDS = new Set([
  'CREATE',
  'DROP',
  'ALTER',
  'RENAME',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'LOCK',
  'UNLOCK',
  'ANALYZE',
  'OPTIMIZE',
  'REPAIR',
  'FLUSH',
  'INSTALL',
  'UNINSTALL',
])

/**
 * 一条会话级语句执行后对脚本事务状态的改变（A-1）。
 *
 * 字段缺省表示「该维度不变」；`commitPending` 的语义是「语句执行前 / 执行时已经提交了
 * 当前事务里尚未提交的写入」，与 MySQL 隐式提交的时机一致（提交发生在语句执行时，
 * 即使后续语句失败，之前的写入也已经落地）。
 */
interface SessionTransactionEffect {
  /** 是否提交当前事务里已执行、尚未提交的写入。 */
  commitPending: boolean
  /** 执行后是否处在事务中；`undefined` 表示保持原状态。 */
  inTransaction?: boolean
  /** 执行后会话的 autocommit 状态；`undefined` 表示保持原状态。 */
  autocommit?: boolean
}

/** `SET` 取值里的真 / 假字面量（MySQL 允许 1 / ON / TRUE 与 0 / OFF / FALSE）。 */
const SET_TRUE_VALUES = new Set(['1', 'ON', 'TRUE'])
const SET_FALSE_VALUES = new Set(['0', 'OFF', 'FALSE'])

/**
 * 解析 MySQL 会话语句对事务边界的影响（A-1）。
 *
 * 判定规则（与 `evaluateScriptOutcome` 一起构成「脚本真实后果」的模型）：
 *
 * | 语句 | 在途写入 | 之后的 inTransaction |
 * | --- | --- | --- |
 * | `BEGIN` / `START TRANSACTION` | 先提交（隐式提交） | true |
 * | `SET autocommit = 1` / `ON` / `TRUE` | 先提交 | false |
 * | `SET autocommit = 0` / `OFF` / `FALSE` | 不提交 | 不变（下一条语句隐式开新事务） |
 * | `SET autocommit = <无法静态判断>` | 保守按提交处理 | false |
 * | `SET [SESSION|GLOBAL] TRANSACTION …` | 保守按提交处理 | false |
 * | 其它 `SET`（`@x`、`sql_mode`、`NAMES` …） | 无影响 | 不变 |
 *
 * 「保守按提交处理」是刻意的：把 `SET` 的值当成未知（例如 `SET autocommit = @@x`）时，
 * 宁可多报一次 `irreversible`，也不能谎称「本次脚本没有留下变更」。
 *
 * 调用方只在 `dialect === 'mysql'` 时使用本函数；其它方言的会话语句不影响脚本事务判定。
 */
function mysqlSessionEffect(statement: ClassifiedStatement): SessionTransactionEffect | undefined {
  const keyword = statement.keyword.toUpperCase()
  if (keyword === 'BEGIN' || keyword === 'START') {
    return { commitPending: true, inTransaction: true }
  }
  if (keyword !== 'SET') return undefined
  const words = keywordsOutsideQuotes(statement.text, 'mysql')
  if (words.length === 0 || words[0] !== 'SET') return undefined
  // `SET @@SESSION.autocommit = 1` / `SET SESSION autocommit = 1`：AUTOCOMMIT 只会出现在前三个词内。
  const autocommitAt = words.findIndex((word, index) => index > 0 && index <= 2 && word === 'AUTOCOMMIT')
  if (autocommitAt > 0) {
    const value = words[autocommitAt + 1]
    if (value !== undefined && SET_FALSE_VALUES.has(value)) {
      // 关掉 autocommit 不会提交在途事务；之后每条语句都进入同一个隐式事务。
      return { commitPending: false, inTransaction: undefined, autocommit: false }
    }
    if (value !== undefined && SET_TRUE_VALUES.has(value)) {
      return { commitPending: true, inTransaction: false, autocommit: true }
    }
    // 取值是表达式 / DEFAULT / 用户变量：无法静态判断，按「已提交」保守处理。
    return { commitPending: true, inTransaction: false }
  }
  // `SET [SESSION|GLOBAL] TRANSACTION …`：改变下一条事务的特征，按事务边界保守处理。
  if (words.includes('TRANSACTION')) {
    return { commitPending: true, inTransaction: false }
  }
  return undefined
}

/** 会改变 schema / 权限、回滚无法撤销的语句首关键字。 */
const SCHEMA_CHANGE_KEYWORDS = new Set([
  'CREATE',
  'DROP',
  'ALTER',
  'RENAME',
  'TRUNCATE',
  'GRANT',
  'REVOKE',
  'COMMENT',
  'VACUUM',
  'REINDEX',
  'CLUSTER',
  'INSTALL',
  'UNINSTALL',
])

/** 脚本执行结果的不可逆判定。 */
interface ScriptOutcome {
  failedCount: number
  /**
   * 事务回滚是否真的执行过：`useTransaction:true`，或脚本里主动关掉了 autocommit
   * （`SET autocommit=0` 之后的写入由驱动收尾时的 ROLLBACK 撤销）。
   *
   * 与 `irreversible` 不是互斥关系（C-3）：两者可以同时为 true，含义是
   * 「事务回滚执行过，但失败点之前的一部分变更已经被隐式提交 / 显式提交」。
   * 客户端按 `irreversible` 渲染风险等级，`rolledBack` 只表示回滚动作发生过，
   * 不能单独作为「没有留下变更」的依据。
   */
  rolledBack: boolean
  irreversible: boolean
  hint: string
}

/** 按「是否真的回滚 / 是否已有变更不可撤销」分档选取错误提示，避免谎称没有留下变更。 */
function scriptFailureHint(rolledBack: boolean, irreversible: boolean): string {
  if (rolledBack && irreversible) {
    return '事务已回滚，但脚本中的 DDL / COMMIT / BEGIN 等语句会隐式提交部分变更，这些变更已生效且无法撤销；请核对数据库当前状态后再决定是否重试。'
  }
  if (rolledBack) return '事务已回滚，本次脚本没有留下变更；请修正失败语句后重试。'
  if (irreversible) {
    return '未开启事务或脚本已显式提交：失败之前的变更已生效且无法回滚；请核对数据库当前状态后再决定是否重试。'
  }
  return '脚本执行失败，但未检测到已提交的数据变更；请修正失败语句后重试。'
}

/**
 * 根据实际执行过的语句判断脚本的真实后果（P1-2 / P2-8 / P3-4）。
 *
 * 不能只看「失败点之前有没有 dangerous 语句」：`stopOnError:false` 时失败点**之后**的
 * DDL / COMMIT 照样会隐式提交前面的写入；反过来，失败前只有空 `BEGIN` 时并没有任何数据被提交。
 * 这里按执行顺序模拟事务状态：
 *
 * - `useTransaction:false`：写入逐条自动提交；
 * - MySQL 的 DDL / COMMIT / BEGIN：把当时的待提交写入标记为已提交；
 * - 只有「确实有写入被提交」或「成功执行了改 schema 的语句」才算 irreversible。
 */
function evaluateScriptOutcome(
  classified: readonly ClassifiedStatement[],
  results: readonly StatementResult[],
  useTransaction: boolean,
  dialect: SqlDialect,
): ScriptOutcome {
  const resultByIndex = new Map<number, StatementResult>()
  results.forEach((result, position) => resultByIndex.set(result.index ?? position, result))
  let failedCount = 0
  /** 当前事务里已执行成功、尚未提交的写入。 */
  let pendingWrites = false
  /** 已经无法回滚的写入。 */
  let committedWrites = false
  /** 已经提交 / 自动提交、无法回滚的 schema / 权限变更（MySQL 的 DDL 总是落这一档）。 */
  let schemaChanged = false
  /**
   * 事务内已成功执行、尚未提交的 DDL（PostgreSQL / SQLite 的 DDL 是事务性的）：
   * 失败时随事务一起回滚，只有显式 COMMIT 或本来就处于 autocommit 时才真正落库。
   */
  let pendingSchema = false
  /** 非 MySQL 脚本里显式执行过 ROLLBACK（脚本自己回滚过事务）。 */
  let explicitRollback = false
  /** 当前是否处在数据库事务里（useTransaction:false + 脚本内 BEGIN 也会进入事务）。 */
  let inTransaction = useTransaction
  /** 会话 autocommit 状态：默认 1；脚本里的 `SET autocommit=0` 会把它关掉。 */
  let autocommit = true
  /** 脚本是否主动关掉过 autocommit：关掉之后的写入由驱动收尾的 ROLLBACK 撤销。 */
  let autocommitDisabled = false
  for (let index = 0; index < classified.length; index += 1) {
    const result = resultByIndex.get(index)
    // stopOnError 之后没有执行的语句不在 results 里，不参与判定。
    if (result === undefined) continue
    if (!result.ok) failedCount += 1
    const statement = classified[index]
    if (statement.class === 'read') continue
    const keyword = statement.keyword.toUpperCase()
    if (statement.class === 'write') {
      // 失败的写入不产生数据（InnoDB 会回滚该语句本身）。
      if (!result.ok) continue
      // autocommit=0 时，即使没有显式 BEGIN，语句也进入一个隐式事务（可被 ROLLBACK 撤销）。
      if (inTransaction || !autocommit) {
        pendingWrites = true
        inTransaction = true
      } else {
        committedWrites = true
      }
      continue
    }
    // 以下都是 dangerous 语句。
    if (keyword === 'COMMIT') {
      if (pendingWrites) committedWrites = true
      if (pendingSchema) schemaChanged = true
      pendingWrites = false
      pendingSchema = false
      inTransaction = false
      continue
    }
    if (keyword === 'ROLLBACK') {
      pendingWrites = false
      pendingSchema = false
      if (result.ok) explicitRollback = true
      inTransaction = false
      continue
    }
    if (dialect === 'mysql') {
      const effect = mysqlSessionEffect(statement)
      if (effect !== undefined) {
        // BEGIN / START TRANSACTION / SET autocommit=1 都会先隐式提交当前事务；
        // 空的 BEGIN 不会提交任何数据（P3-4），所以只有确实有待提交写入时才标记 committed。
        if (effect.commitPending && pendingWrites) committedWrites = true
        if (effect.commitPending) pendingWrites = false
        if (effect.inTransaction !== undefined) inTransaction = effect.inTransaction
        if (effect.autocommit !== undefined) {
          autocommit = effect.autocommit
          if (!effect.autocommit) autocommitDisabled = true
        }
        continue
      }
    }
    if (dialect === 'mysql' && MYSQL_IMPLICIT_COMMIT_KEYWORDS.has(keyword)) {
      // 隐式提交发生在语句执行之前：即使语句本身失败，之前的写入也已经提交。
      if (pendingWrites) committedWrites = true
      pendingWrites = false
      inTransaction = false
      if (result.ok && SCHEMA_CHANGE_KEYWORDS.has(keyword)) schemaChanged = true
      continue
    }
    if (dialect !== 'mysql') {
      // PostgreSQL / SQLite 的 DDL 可以随事务回滚（与 MySQL 不同）：
      // - useTransaction:true 且尚未提交时成功执行 DDL 只记 pendingSchema；
      //   之后的 COMMIT 才把它变成 irreversible，ROLLBACK / 事务末尾自动回滚则清除；
      // - useTransaction:false（autocommit）或脚本自己 COMMIT 之后再执行 DDL：
      //   语句一成功就已经落库，直接记 schemaChanged，后续失败不能再谎称没有变更。
      // BEGIN / START 在事务外开始事务；PostgreSQL 里在已有事务中只是 warning、不提交任何东西。
      if (keyword === 'BEGIN' || keyword === 'START') {
        if (result.ok && !inTransaction) inTransaction = true
        continue
      }
      if (SCHEMA_CHANGE_KEYWORDS.has(keyword)) {
        if (result.ok) {
          if (inTransaction) pendingSchema = true
          else schemaChanged = true
        }
        continue
      }
    }
    // CALL / DO 可能执行包含 COMMIT 的过程体；保守地视为已提交（仅当确有写入待提交）。
    if (keyword === 'CALL' || keyword === 'DO') {
      if (pendingWrites) {
        committedWrites = true
        pendingWrites = false
      }
      if (pendingSchema) {
        schemaChanged = true
        pendingSchema = false
      }
    }
  }
  const irreversible = failedCount > 0 && (committedWrites || schemaChanged)
  // autocommit 被脚本关掉时，驱动的收尾 ROLLBACK 会撤销隐式事务里的写入，按「回滚执行过」处理。
  // PostgreSQL 的 driver 还会在 useTransaction:false + 脚本显式 BEGIN 失败时主动回滚
  // 未提交事务（状态 T/E）；这种真实发生过的回滚同样要计入 rolledBack，不能只报 false。
  const rolledBack = failedCount > 0 && (
    useTransaction
    || autocommitDisabled
    || explicitRollback
    || (dialect === 'postgres' && inTransaction)
  )
  return {
    failedCount,
    rolledBack,
    irreversible,
    hint: scriptFailureHint(rolledBack, irreversible),
  }
}

/** 只读路径里必须拒绝的写 / DDL 关键字（`/*! … *\/` 里的内容会被 MySQL 真的执行）。 */
const EXECUTABLE_COMMENT_WRITE_KEYWORDS = new Set([
  ...MYSQL_IMPLICIT_COMMIT_KEYWORDS,
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'MERGE',
  'SET',
  'RESET',
  'BEGIN',
  'START',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'USE',
  'CALL',
  'DO',
  'LOAD',
  'KILL',
  'SHUTDOWN',
])

/** 匹配 MySQL 可执行注释 `/*! … *\/` 与 `/*M! … *\/`（非贪婪；未闭合时匹配到文本末尾）。 */
const EXECUTABLE_COMMENT_PATTERN = /\/\*M?!([\s\S]*?)(?:\*\/|$)/giu

/**
 * 只读路径的客户端兜底：语句里是否有「引号外的可执行注释包着的写 / DDL」（B-5 / A-4 的宿主侧一层）。
 *
 * 背景：MySQL 的 `START TRANSACTION READ ONLY` **不阻止 DDL**，所以「只读事务」不能作为
 * 「分类器漏判了写语句」的可信兜底。分类器当前对任何 `/*!` / `/*M!` 都 fail-closed 判 dangerous，
 * 只读查询在那一步就会返回 `DANGEROUS_SQL`；这里按关键字再扫一遍是纵深防御，避免只读路径
 * 在分类规则日后放宽时失去这层保护，也不依赖服务端是否开启多语句。
 *
 * 适用范围：只读查询（`readSql`）与「整段脚本都是 read」的只读脚本执行；写脚本不经过这里
 * （写脚本本来就要过写开关与审批）。
 *
 * 判定分两层：先用词法器确认**引号外**确实存在可执行注释（`/*!` / `/*M!`），再按原文正则取出
 * 其中的关键字。不能只用原文正则：`SELECT '… /*! DROP TABLE t *\/ …'` 里的内容只是字符串字面量，
 * 服务端不会执行，用原文匹配会把它误报成写语句。
 */
function executableCommentWrite(sql: string, dialect: SqlDialect): string | undefined {
  if (dialect !== 'mysql') return undefined
  if (!hasMysqlExecutableComment(sql, dialect)) return undefined
  EXECUTABLE_COMMENT_PATTERN.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = EXECUTABLE_COMMENT_PATTERN.exec(sql)) !== null) {
    // 去掉版本号前缀（`/*!50000 … */`），按分号拆成语句，只看每条的首关键字。
    const content = match[1].replace(/^\s*\d*\s*/u, '')
    for (const part of content.split(';')) {
      const keyword = firstKeyword(part, 'mysql')
      if (keyword !== '' && EXECUTABLE_COMMENT_WRITE_KEYWORDS.has(keyword)) return keyword
    }
  }
  return undefined
}

/**
 * 统计 `INSERT / REPLACE … VALUES (…), (…)` 的字面量行数；形状无法静态确认时返回 undefined。
 *
 * 只用于「不套事务的写语句执行前兜底」：这类语句不影响行数估算的正确性以外的语义，
 * 所以拿到确切元组数即可，不需要解析列清单。`INSERT … SELECT`、`INSERT … SET` 返回 undefined
 * （前者行数执行前不可知，后者等价单行，由 `plainCountQuery` / 调用方处理）。
 */
function insertValueRowCount(sql: string, dialect: SqlDialect): number | undefined {
  const tokens = scanTokens(sql, dialect)
  const head = tokens[0]
  if (head === undefined) return undefined
  const first = head.word
  if (first !== 'INSERT' && first !== 'REPLACE') return undefined
  let valuesAt: SqlToken | undefined
  let setAttached = false
  for (const token of tokens) {
    if (token.depth !== 0) continue
    if (token.word === 'VALUES' || token.word === 'VALUE') {
      valuesAt = token
      break
    }
    if (token.word === 'SET') {
      setAttached = true
      break
    }
    if (token.word === 'SELECT' || token.word === 'TABLE' || token.word === 'WITH') return undefined
  }
  if (valuesAt === undefined) return setAttached ? 1 : undefined
  // 从 VALUES 之后按字符扫描：跳过引号 / 注释，统计深度归零的 `( … )` 元组数。
  let index = valuesAt.end
  let depth = 0
  let tuples = 0
  let opened = false
  while (index < sql.length) {
    const char = sql[index]
    if (char === '\'' || char === '"' || char === '`') {
      const quote = char
      index += 1
      while (index < sql.length) {
        const inner = sql[index]
        if (inner === '\\' && dialect === 'mysql') {
          index += 2
          continue
        }
        if (inner === quote) {
          if (sql[index + 1] === quote) {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === '-' && sql[index + 1] === '-') {
      const next = sql[index + 2]
      if (dialect !== 'mysql' || next === undefined || /[\s\u0000-\u001f\u007f]/u.test(next)) {
        const end = sql.indexOf('\n', index)
        index = end === -1 ? sql.length : end + 1
        continue
      }
    }
    if (char === '#' && dialect === 'mysql') {
      const end = sql.indexOf('\n', index)
      index = end === -1 ? sql.length : end + 1
      continue
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2)
      index = end === -1 ? sql.length : end + 2
      continue
    }
    if (char === '(') {
      depth += 1
      if (depth === 1) opened = true
      index += 1
      continue
    }
    if (char === ')') {
      if (depth === 1) {
        opened = false
        tuples += 1
      }
      depth = Math.max(0, depth - 1)
      index += 1
      continue
    }
    if (depth === 0) {
      if (char === ',') {
        index += 1
        continue
      }
      if (char === ';' || /\s/u.test(char)) {
        index += 1
        continue
      }
      // 顶层出现其它字符（`)` 之后的 `ON DUPLICATE`、`RETURNING` 等）→ 元组列表结束。
      break
    }
    index += 1
  }
  if (depth !== 0 || opened || tuples === 0) return undefined
  return tuples
}

/** 单表引用：`` `db`.`t` `` / `t` / `t AS x`；带 JOIN、多表逗号、子查询的一律不匹配。 */
const SIMPLE_TABLE_REF = /^(?:`[^`]+`|"[^"]+"|[A-Za-z_][\w$]*)(?:\.(?:`[^`]+`|"[^"]+"|[A-Za-z_][\w$]*))?(?:\s+(?:AS\s+)?(?:`[^`]+`|"[^"]+"|[A-Za-z_][\w$]*))?$/iu

/**
 * 为「单表 + 顶层 WHERE」的 `UPDATE` / `DELETE` 构造只读的 `SELECT COUNT(*)` 预估语句。
 *
 * 形状不是「单表 + 顶层 WHERE」时返回 undefined（调用方 fail-closed 拒绝，而不是猜一个可能偏小的行数）。
 * `ORDER BY` / `LIMIT` 会保留在 WHERE 之后：`LIMIT` 只会让预估偏大（更保守），不会放过超限语句。
 */
function plainCountQuery(sql: string, dialect: SqlDialect): string | undefined {
  const tokens = scanTokens(sql, dialect)
  const head = tokens[0]
  if (head === undefined) return undefined
  const depthZero = tokens.filter(token => token.depth === 0)
  const whereAt = depthZero.find(token => token.word === 'WHERE')
  if (whereAt === undefined) return undefined
  const whereText = sql.slice(whereAt.start)
  if (head.word === 'UPDATE') {
    const setAt = depthZero.find(token => token.word === 'SET' && token.start > head.end)
    if (setAt === undefined || setAt.start <= head.end || setAt.start > whereAt.start) return undefined
    const tableList = sql.slice(head.end, setAt.start).trim()
    if (!SIMPLE_TABLE_REF.test(tableList)) return undefined
    return `SELECT COUNT(*) FROM ${tableList} ${whereText}`
  }
  if (head.word === 'DELETE') {
    const fromAt = depthZero.find(token => token.word === 'FROM')
    if (fromAt === undefined || fromAt.start <= head.end) return undefined
    // `DELETE t FROM …` / `DELETE FROM a USING …` 这类形状不猜。
    const tableList = sql.slice(fromAt.end, whereAt.start).trim()
    if (!SIMPLE_TABLE_REF.test(tableList)) return undefined
    return `SELECT COUNT(*) FROM ${tableList} ${whereText}`
  }
  return undefined
}

/** 行数上限错误的 hint：必须同时说明「是超限、不是主键不唯一」并带上限数值（B-4）。 */
function multiRowLimitHint(extra: string): string {
  return `这是「影响行数超过上限」，不是「主键定位不唯一命中多行」：单次执行累计影响行数上限为 `
    + `${HOST_LIMITS.multiRowAffected} 行，请缩小 WHERE 范围或拆分多次执行。${extra}`
}

/** `useTransaction:false` 下无法执行前估算时的统一拒绝（fail-closed，A-3）。 */
function unestimableAutocommitWrite(statement: string, detail?: string): DbError {
  return new DbError(
    'MULTI_ROW_AFFECTED',
    '不开事务执行写语句时无法在执行前确认影响行数，已拒绝执行',
    {
      field: 'sql',
      hint: `${multiRowLimitHint('')}不开事务（useTransaction:false）的语句逐条自动提交，超限后无法回滚，`
        + `因此只允许能静态确认行数的 INSERT / REPLACE … VALUES，或在 MySQL 上用 SELECT COUNT(*) 预估的单表 UPDATE / DELETE。`
        + '请改用事务执行（useTransaction:true，默认值），或把语句拆成可静态判定的写入。',
      detail: detail === undefined ? statement : `${statement}（${detail}）`,
    },
  )
}

/**
 * 把异步任务和 AbortSignal 竞速。
 *
 * 元数据读取（listTables / describe 等）的适配器契约没有 signal，不能真正中断在途查询；
 * 这里在服务层保证「取消后调用方立即拿到 CANCELLED」，同时吞掉原任务的后续结果，
 * 避免未处理的 rejection（P3-3 的可行兜底）。
 */
async function raceWithSignal<T>(task: Promise<T>, signal: AbortSignal | undefined, cancelledMessage: string): Promise<T> {
  if (signal === undefined) return await task
  if (signal.aborted) {
    task.catch(() => {})
    throw new DbError('CANCELLED', cancelledMessage)
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(new DbError('CANCELLED', cancelledMessage))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    task.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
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

/**
 * 把调用方声明的 key 列名对齐到表结构里的真实大小写。
 *
 * 客户端一般发送真实列名，但手工调用 / 同源脚本可能发 `ID`；直接拼进 SQL 会让
 * PostgreSQL 的带引号标识符变成另一列。校验主键覆盖之前先做这一步，
 * 未匹配上的列名原样保留（随后会被主键校验或数据库拒绝）。
 */
function canonicalizeKey(
  key: Record<string, unknown>,
  columns: readonly ColumnInfo[],
): Record<string, unknown> {
  const names = new Map(columns.map(column => [column.name.toLowerCase(), column.name]))
  const out: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(key)) {
    out[names.get(name.toLowerCase()) ?? name] = value
  }
  return out
}

/** 创建 SQL 数据服务。 */
export function createSqlDataService(context: DataContext): SqlDataService {
  const { connections, pool, history, now } = context
  const timestamp = (): string => now().toISOString()

  const recordOfId = (connectionId: unknown): ConnectionRecord => recordOf(connections, connectionId)

  const run = <T>(record: ConnectionRecord, task: (adapter: DriverAdapter) => Promise<T>): Promise<T> =>
    pool.run(record, task)

  /** 元数据读取的取消兜底：适配器接口没有 signal，只在服务层保证调用方及时拿到 CANCELLED。 */
  const runCancellable = <T>(
    record: ConnectionRecord,
    signal: AbortSignal | undefined,
    message: string,
    task: (adapter: DriverAdapter) => Promise<T>,
  ): Promise<T> => raceWithSignal(run(record, task), signal, message)

  const runStatements = async (record: ConnectionRecord, options: RunStatementsArgs): Promise<StatementResult[]> =>
    run(record, adapter => adapter.runStatements({
      ...(options.database === undefined ? {} : { database: options.database }),
      ...(options.schema === undefined ? {} : { schema: options.schema }),
      statements: options.statements,
      useTransaction: options.useTransaction,
      stopOnError: options.stopOnError,
      maxRows: options.maxRows,
      timeoutMs: options.timeoutMs,
      ...(options.maxAffectedRows === undefined ? {} : { maxAffectedRows: options.maxAffectedRows }),
      readOnly: options.readOnly,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    }))

  /**
   * `useTransaction:false` 的写语句执行前兜底（A-3）。
   *
   * 不开事务时语句逐条自动提交，「执行完再发现超限」已经来不及回滚——事后报错是假安全。
   * 所以在真正执行前按语句形状估算：
   *
   * 1. `INSERT / REPLACE … VALUES (…),(…)`：按字面量元组数精确判定，无需连库；
   * 2. MySQL 单表 `UPDATE … SET … WHERE …` / `DELETE FROM … WHERE …`：用 `SELECT COUNT(*)`
   *    在只读事务里预估（形状不是「单表 + 顶层 WHERE」时不猜）；
   * 3. 其余（`INSERT … SELECT`、`CALL`、多表 / JOIN 的 UPDATE / DELETE、PG / SQLite 等）：
   *    fail-closed 拒绝，并提示改用事务执行（`useTransaction:true`）——驱动会在事务内按实际
   *    影响行数拦截并回滚。
   *
   * 多语句脚本按累计估算行数比较上限（与驱动的「累计影响行数」口径一致）。
   */
  const guardAutocommitWrites = async (
    record: ConnectionRecord,
    dialect: SqlDialect,
    database: string | undefined,
    schema: string | undefined,
    classified: readonly ClassifiedStatement[],
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<void> => {
    let expectedTotal = 0
    for (const item of classified) {
      if (item.class !== 'write') continue
      const tupleCount = insertValueRowCount(item.text, dialect)
      if (tupleCount !== undefined) {
        expectedTotal += tupleCount
        if (expectedTotal > HOST_LIMITS.multiRowAffected) {
          throw new DbError(
            'MULTI_ROW_AFFECTED',
            `本次执行预计影响 ${expectedTotal} 行，超过单次上限 ${HOST_LIMITS.multiRowAffected} 行：已在执行前拒绝`,
            {
              field: 'sql',
              hint: multiRowLimitHint('语句未执行，库内不会留下本次变更；确需批量改写请显式改用事务执行。'),
            },
          )
        }
        continue
      }
      if (dialect !== 'mysql') {
        if (dialect === 'postgres') {
          // PostgreSQL 驱动自己在执行前用 SELECT COUNT(*) 估算单表 UPDATE / DELETE、
          // INSERT … VALUES / SELECT，估不出的形状（CALL、WITH 数据修改 CTE 等）由驱动
          // fail-closed 拒绝；宿主这里再一刀切会把驱动已能安全估算的语句也挡死（S3）。
          continue
        }
        throw unestimableAutocommitWrite(item.text, '当前方言下无法在执行前可靠估算影响行数')
      }
      const countSql = plainCountQuery(item.text, dialect)
      if (countSql === undefined) {
        throw unestimableAutocommitWrite(item.text, '语句形状不是「单表 + 顶层 WHERE」，无法安全估算')
      }
      const probe = await runStatements(record, {
        database,
        schema,
        statements: [{ sql: countSql }],
        useTransaction: false,
        stopOnError: true,
        maxRows: 1,
        timeoutMs,
        readOnly: true,
        signal,
      })
      const first = probe[0]
      const value = first?.ok === true ? Number(first.rows?.[0]?.[0]) : Number.NaN
      if (!Number.isFinite(value) || value < 0) {
        throw unestimableAutocommitWrite(
          item.text,
          `预估查询没有返回可用行数${first?.error?.message === undefined ? '' : `：${first.error.message}`}`,
        )
      }
      expectedTotal += value
      if (expectedTotal > HOST_LIMITS.multiRowAffected) {
        throw new DbError(
          'MULTI_ROW_AFFECTED',
          `本次执行预计影响 ${expectedTotal} 行，超过单次上限 ${HOST_LIMITS.multiRowAffected} 行：已在执行前拒绝`,
          {
            field: 'sql',
            hint: multiRowLimitHint('语句未执行，库内不会留下本次变更；请缩小 WHERE 范围，或改用事务执行以便按实际行数拦截。'),
            detail: countSql,
          },
        )
      }
    }
  }

  const readSql = async (
    record: ConnectionRecord,
    database: string | undefined,
    schema: string | undefined,
    sql: string,
    maxRows: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<ResultSet> => {
    // B-5：只读事务不是「写操作兜底」。MySQL 的 READ ONLY 事务不阻止 DDL，而分类器跳过注释、
    // 服务端却会执行 `/*! … */` 的内容；只读查询在这里先做客户端侧拒绝，不把安全性交给事务属性。
    const blocked = executableCommentWrite(sql, dialectOf(record))
    if (blocked !== undefined) {
      throw new DbError('WRITES_DISABLED', `只读查询里出现可执行注释中的写语句（${blocked}）：MySQL 会真的执行 /*! … */ 的内容，已拒绝执行`, {
        field: 'sql',
        hint: 'MySQL 的 READ ONLY 事务不阻止 DDL，只读事务不能当作写操作的兜底；写操作请走写脚本（需开启写操作并确认）。',
      })
    }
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
    // B-7：透传驱动给出的稳定错误码（TIMEOUT / CONFLICT / FORBIDDEN / WRITES_DISABLED …），
    // 不能一律塌缩成 QUERY_FAILED，否则 db_query 的调用方无法按码处置。
    // 只接受本插件定义的错误码（`asErrorCode`），驱动原名（`ER_*`）等未知值仍回落 QUERY_FAILED。
    if (!first.ok) throw new DbError(asErrorCode(first.error?.code) ?? 'QUERY_FAILED', first.error?.message ?? '查询失败')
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
  const runScript = async (input: ScriptInput, singleStatement: boolean): Promise<ScriptDataResult> => {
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
      const dialect = dialectOf(record)
      const classified = classifyScript(sql, dialect)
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
      if (readBoolean(input.dryRun, false)) return { ok: true, statements, failedCount: 0, rolledBack: false }
      const useTransaction = readBoolean(input.useTransaction, true)
      const stopOnError = readBoolean(input.stopOnError, true)
      // `useTransaction:false` 没有事后回滚的机会：写语句必须在执行前估算 / 拒绝（A-3）。
      if (hasWrite && !useTransaction) {
        await guardAutocommitWrites(record, dialect, database, schema, classified, clampTimeout(input.timeoutMs), input.signal)
      }
      // 只读脚本才走数据库级只读事务；含危险语句（DDL / 事务控制 / CALL …）的脚本即使没有
      // write 类语句也不能用只读事务——MySQL 的 READ ONLY 不阻止 DDL（B-5），把它当成
      // 「分类器绕过时的兜底」是不成立的假设。这类脚本按普通事务执行，由 irreversible 如实标注风险。
      const readOnly = !hasWrite && !hasDangerous
      if (readOnly) {
        for (const item of classified) {
          const blocked = executableCommentWrite(item.text, dialect)
          if (blocked !== undefined) {
            throw new DbError('WRITES_DISABLED', `只读脚本里出现可执行注释中的写语句（${blocked}）：MySQL 会真的执行 /*! … */ 的内容，已拒绝执行`, {
              field: 'sql',
              hint: 'MySQL 的 READ ONLY 事务不阻止 DDL，只读事务不能当作写操作的兜底；写操作请走写脚本（需开启写操作并确认）。',
            })
          }
        }
      }
      // A-3：行数上限下沉到宿主侧的每一次含写调用，不限 dialect、不限 script / execute 入口。
      // 驱动实现了 `maxAffectedRows` 就在事务内拦截并回滚（MySQL）；未实现的驱动由下面的
      // 结果二次校验兜住，绝不假装有上限。
      const maxAffectedRows = hasWrite ? HOST_LIMITS.multiRowAffected : undefined
      const results = await runStatements(record, {
        database,
        schema,
        statements: classified.map(item => ({ sql: item.text })),
        useTransaction,
        stopOnError,
        maxRows: LIMITS.toolMaxRows,
        timeoutMs: clampTimeout(input.timeoutMs),
        ...(maxAffectedRows === undefined ? {} : { maxAffectedRows }),
        readOnly,
        signal: input.signal,
      })
      if (hasWrite) {
        // 二次校验：驱动尚未实现 `maxAffectedRows`（PG / SQLite 正在补齐）时，宿主侧按实际结果拦一道。
        // MySQL 驱动会在提交前抛错，这里不会重复触发；其它驱动没有执行期拦截，变更可能已经生效，
        // 所以文案只承诺「已拒绝继续执行」，并明确要求核对库内数据。
        const affectedTotal = results.reduce((sum, item) => sum + (item.ok ? (item.affectedRows ?? 0) : 0), 0)
        if (affectedTotal > HOST_LIMITS.multiRowAffected) {
          throw new DbError(
            'MULTI_ROW_AFFECTED',
            `本次执行累计影响 ${affectedTotal} 行，超过单次上限 ${HOST_LIMITS.multiRowAffected} 行`,
            {
              field: 'sql',
              hint: multiRowLimitHint(
                'MySQL 驱动会在事务内回滚本次变更；其它数据库驱动尚未实现执行期拦截，变更可能已经生效，请核对库内数据后再决定是否重试。',
              ),
            },
          )
        }
      }
      // 驱动的约定是「语句失败写进 results[i].ok=false 并正常返回」，服务层必须自己检查，
      // 否则失败会被当成成功进入自动化链路（契约 A / P1-1）。
      // 真实后果必须结合执行顺序判断：失败点之后的 DDL / COMMIT、useTransaction:false
      // 以及脚本内显式提交都会让变更落地（P1-2）；失败前只有空 BEGIN 时则不应误报（P3-4）。
      const outcome = evaluateScriptOutcome(classified, results, useTransaction, dialect)
      const { failedCount, rolledBack, irreversible } = outcome
      await addHistory(history, record, {
        kind: 'sql', text: sql, database, schema, startedAt,
        durationMs: Date.now() - started,
        rowCount: results.reduce((sum, item) => sum + (item.rowCount ?? 0), 0),
        ok: failedCount === 0,
        ...(failedCount === 0 ? {} : { errorCode: 'SCRIPT_PARTIAL_FAILURE' }),
      })
      const payload = {
        statements,
        results,
        useTransaction,
        failedCount,
        rolledBack,
        ...(irreversible ? { irreversible: true } : {}),
      }
      if (failedCount > 0) {
        return {
          ok: false,
          error: {
            code: 'SCRIPT_PARTIAL_FAILURE',
            message: `脚本执行未完全成功：共 ${failedCount} 条语句失败`,
            hint: outcome.hint,
          },
          ...payload,
        }
      }
      return { ok: true, ...payload }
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
        const databases = await runCancellable(record, input.signal, '读取数据库列表已取消', adapter => adapter.listDatabases())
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
        const schemas = await runCancellable(
          record,
          input.signal,
          '读取 schema 列表已取消',
          adapter => adapter.listSchemas(database),
        )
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
        const tables = await runCancellable(record, input.signal, '读取表列表已取消', adapter => adapter.listTables({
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
        const table = requireText(input.table, 'table', 256)
        const database = optionalText(input.database, 'database', 256)
        const schema = optionalText(input.schema, 'schema', 256)
        const description = await runCancellable(
          record,
          input.signal,
          '读取表结构已取消',
          adapter => adapter.describe({
            table,
            ...(database === undefined ? {} : { database }),
            ...(schema === undefined ? {} : { schema }),
          }),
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
        // 分类的文本 == 执行的文本：分类器切分时做了 trim / 去掉尾部语句分隔符，
        // 这里必须执行同一份切片，否则「分类看的是 A、实际执行的是原文」会留下绕过空间（A-3）。
        const executed = classified[0].text
        const result = await readSql(record, database, schema, executed, maxRows, timeoutMs, input.signal)
        await addHistory(history, record, {
          kind: 'sql', text: executed, database, schema, startedAt,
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
          // 多取一行交给驱动判断 hasMore（驱动最多读到 maxRows + 1 行，buildResult 按
          // maxRows=pageSize 截回并只由真实多出来的那一行决定 hasMore）；SQL 自身只取
          // pageSize 时驱动永远看不到第 pageSize+1 行，恰好满页的最后一页无法区分是否还有下一页。
          limit: pageSize + 1,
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
          throw new DbError(asErrorCode(first?.error?.code) ?? 'QUERY_FAILED', first?.error?.message ?? '读取表数据失败')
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
          // 只信驱动多读一行 / 字节预算给出的 hasMore：正好满页不等于还有下一页
          // （否则恰好 N×pageSize 的表最后一页会谎报还有更多行）。
          hasMore: first.hasMore === true,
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
        if (first === undefined || !first.ok) {
          throw new DbError(asErrorCode(first?.error?.code) ?? 'QUERY_FAILED', first?.error?.message ?? '插入失败')
        }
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
        // 服务端不信任调用方对「主键」的声明：key 必须覆盖表结构的全部主键列（P1-5）。
        const key = coerceRow(canonicalizeKey(input.key as Record<string, unknown>, description.columns), description.columns, dialect)
        assertKeyCoversPrimaryKey(key, primaryKeyColumnsOf(description), 'update')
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
        if (first === undefined || !first.ok) {
          throw new DbError(asErrorCode(first?.error?.code) ?? 'QUERY_FAILED', first?.error?.message ?? '更新失败')
        }
        const affectedRows = first.affectedRows ?? 0
        // 主键覆盖校验之后仍命中多行，说明主键元数据不可靠：宁可报错，不假装成功。
        if (affectedRows > 1) {
      throw new DbError('MULTI_ROW_AFFECTED', `更新影响了 ${affectedRows} 行：定位条件没有唯一确定一行`, {
            hint: `这是「主键定位不唯一命中多行」，不是「影响行数超过上限」：该表声明的主键可能与实际唯一性不一致；`
              + '请刷新结构后重试，或改用 SQL 视图手写 WHERE。',
          })
        }
        if (affectedRows === 0) {
          throw new DbError('CONFLICT', '没有行被更新：记录可能已被修改或删除', { hint: '刷新当前页后重试。' })
        }
        return { ok: true, affectedRows }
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
        // 语句条数上限只用来约束请求规模；真正要守的是「实际影响行数 ≤ LIMITS.multiRowAffected」（见下方汇总校验）。
        if (keys.length > HOST_LIMITS.maxDeleteKeys) {
          throw new DbError('LIMIT_REACHED', `一次最多删除 ${HOST_LIMITS.maxDeleteKeys} 行`)
        }
        const description = await describeTable(record, table, database, schema)
        const primaryKey = primaryKeyColumnsOf(description)
        const statements = (keys as Record<string, unknown>[]).map((rawKey, index) => {
          const key = coerceRow(canonicalizeKey(rawKey, description.columns), description.columns, dialect)
          try {
            assertKeyCoversPrimaryKey(key, primaryKey, 'delete')
          } catch (error) {
            // 批量删除时指出是第几个 key 不合格，用户才能定位到具体行。
            if (error instanceof DbError) {
              throw new DbError(error.code, `keys[${index}]：${error.message}`, {
                field: 'keys',
                ...(error.hint === undefined ? {} : { hint: error.hint }),
              })
            }
            throw error
          }
          return buildDelete(dialect, tableRefOf(table, database, schema), key)
        })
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
        if (failed !== undefined) {
          throw new DbError(asErrorCode(failed.error?.code) ?? 'QUERY_FAILED', failed.error?.message ?? '删除失败')
        }
        const over = results.find(result => (result.affectedRows ?? 0) > 1)
        if (over !== undefined) {
          throw new DbError('MULTI_ROW_AFFECTED', `一条删除语句影响了 ${over.affectedRows} 行：主键定位不唯一`, {
            hint: '这是「主键定位不唯一命中多行」，不是「影响行数超过上限」：该表声明的主键可能与实际唯一性不一致；'
              + '已停止并报告，请核对主键定义后重试。',
          })
        }
        const affectedRows = results.reduce((sum, result) => sum + (result.affectedRows ?? 0), 0)
        if (affectedRows > HOST_LIMITS.multiRowAffected) {
          throw new DbError('LIMIT_REACHED', `本次删除影响 ${affectedRows} 行，超过 ${HOST_LIMITS.multiRowAffected} 行上限`, {
            hint: '请缩小选择范围后分批删除。',
          })
        }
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
        // 适配器对不存在的表可能返回空列清单；在 mapping 阶段报「表中没有列」会误导用户（P3-6）。
        if (description.columns.length === 0) {
          throw new DbError('NOT_FOUND', `表「${table}」不存在或没有可见列`, {
            field: 'table',
            hint: '请检查表名、当前库 / schema 与账号权限后重试。',
          })
        }
        const plan = buildImportPlan(input, format, text, description.columns, columnIndex(description.columns), dialect)
        if (plan.rows.length > LIMITS.importMaxRows) {
          throw new DbError('LIMIT_REACHED', `一次最多导入 ${LIMITS.importMaxRows} 行`)
        }
        const stopOnError = readBoolean(input.stopOnError, true)
        if (readBoolean(input.dryRun, false)) {
          // 预览里把「省略列」显示成 null（JSON 里不存在对应值），不影响实际执行的 DEFAULT 语义。
          const preview = plan.rows.slice(0, 20).map(row => row.map(cell => (cell === OMIT_COLUMN ? null : cell)))
          const errorCount = plan.errors.length
          // 与正式执行结果同一套截断约定：宿主最多返回前 100 条，其余只报 errorCount / errorsTruncated，
          // 预览接口同样不能把整份超大错误列表塞进响应。
          return {
            ok: true,
            columns: plan.columns,
            total: plan.total,
            preview,
            errors: plan.errors.slice(0, HOST_LIMITS.importErrorPreview),
            ...(errorCount === 0 ? {} : { errorCount }),
            ...(errorCount > HOST_LIMITS.importErrorPreview ? { errorsTruncated: true as const } : {}),
          }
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
        // 与 statements 一一对应：每条 INSERT 覆盖的源行号，用于把数据库级错误映射回文件行（P3-6）。
        const statementRows: number[][] = []
        // 按每行实际出现的列分组：JSON 缺键的列不出现在 INSERT 里，交给数据库 DEFAULT（B-15）。
        for (const group of groupImportRows(plan.columns, plan.rows, plan.rowNumbers)) {
          for (let start = 0; start < group.rows.length; start += LIMITS.importBatchSize) {
            const batch = group.rows.slice(start, start + LIMITS.importBatchSize)
            statements.push(buildMultiInsert(
              dialect,
              tableRefOf(table, database, schema),
              group.columns,
              batch.map(item => item.values),
            ))
            statementRows.push(batch.map(item => item.row))
          }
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
          const message = failed.error?.message ?? '导入失败'
          const failedIndex = results.indexOf(failed)
          const rows = statementRows[failedIndex] ?? []
          // MySQL 的批量 INSERT 错误会带「at row N」的语句内相对行号；映射回源文件行号。
          const offsetMatch = /at row (\d+)/i.exec(message)
          const offset = offsetMatch === null ? Number.NaN : Number(offsetMatch[1])
          const row = Number.isInteger(offset) && offset > 0 ? rows[offset - 1] : undefined
          const location = row !== undefined
            ? `第 ${row} 行`
            : rows.length === 1
              ? `第 ${rows[0]} 行`
              : rows.length > 1
                ? `第 ${rows[0]}–${rows[rows.length - 1]} 行`
                : '批量导入'
          throw new DbError('IMPORT_FAILED', `${location}写入失败：${message}`, {
            detail: `整批已回滚，未写入任何行；失败语句覆盖 ${rows.length} 行。`,
            hint: '数据库级错误（唯一键 / NOT NULL / 列宽等）不会因 stopOnError:false 被跳过；请修正该行后重试，或先移除冲突行。',
          })
        }
        const inserted = results.reduce((sum, result) => sum + (result.affectedRows ?? 0), 0)
        const errorCount = plan.errors.length
        return {
          ok: true,
          columns: plan.columns,
          total: plan.total,
          inserted,
          ...(errorCount === 0
            ? {}
            : { errors: plan.errors.slice(0, HOST_LIMITS.importErrorPreview), errorCount }),
          ...(errorCount > HOST_LIMITS.importErrorPreview ? { errorsTruncated: true as const } : {}),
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
