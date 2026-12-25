/**
 * 数据服务的公共输入类型与校验工具。
 *
 * SQL / MongoDB / Redis 三个子服务共用这里的参数规范化与能力断言，
 * 保证「写开关」「危险操作确认」「行数 / 超时上限」在各条路径上一致。
 */

import type {
  ColumnInfo,
  ConnectionRecord,
  HistoryEntry,
  ResultSet,
  ScriptRunPayload,
  StatementResult,
  TableFilter,
  TableSort,
  TypeCapabilities,
} from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import { DbError, type FailureError } from './errors.ts'
import type { HistoryStore } from './history.ts'
import type { ConnectionsService } from './connections.ts'
import type { PoolManager } from './pool.ts'
import { createHistoryId } from './history.ts'
import { findConnectionType } from './types.ts'
import type { SqlDialect } from './sql/tokenize.ts'

/** 成功 / 失败信封。 */
export type DataResult<T extends object = Record<string, never>> =
  | ({ ok: true } & T)
  | { ok: false; error: FailureError }

/**
 * 脚本执行的返回信封（契约 A）。
 *
 * 与普通 {@link DataResult} 的区别：失败时仍要保留逐条结果，
 * 让客户端能渲染「第几条失败 / 哪些已执行」，因此失败分支允许带上载荷字段。
 */
export type ScriptDataResult =
  | ({ ok: true } & ScriptRunPayload)
  | ({
    ok: false
    error: FailureError
  } & Partial<Pick<ScriptRunPayload, 'statements' | 'results' | 'useTransaction' | 'failedCount' | 'rolledBack' | 'irreversible'>>)

/** 读操作通用输入。 */
export interface QueryInput {
  connectionId: unknown
  database?: unknown
  schema?: unknown
  sql?: unknown
  operation?: unknown
  maxRows?: unknown
  timeoutMs?: unknown
  signal?: AbortSignal
}

/** 表格分页输入。 */
export interface TablePageInput extends QueryInput {
  table: unknown
  page?: unknown
  pageSize?: unknown
  sort?: unknown
  filters?: unknown
  count?: unknown
}

/** 行写入输入。 */
export interface RowWriteInput extends QueryInput {
  table: unknown
  values?: unknown
  key?: unknown
  keys?: unknown
  changes?: unknown
  dryRun?: unknown
  confirm?: unknown
  approved?: unknown
}

/** 导入输入。 */
export interface ImportInput extends QueryInput {
  table: unknown
  format: unknown
  text: unknown
  header?: unknown
  mapping?: unknown
  dryRun?: unknown
  stopOnError?: unknown
  approved?: unknown
}

/** 脚本输入。 */
export interface ScriptInput extends QueryInput {
  sql: unknown
  useTransaction?: unknown
  stopOnError?: unknown
  dryRun?: unknown
  confirm?: unknown
  approved?: unknown
}

/** MongoDB 查询输入。 */
export interface MongoQueryInput extends QueryInput {
  operation: unknown
}

/** MongoDB 写入输入。 */
export interface MongoWriteInput extends QueryInput {
  operation: unknown
  confirm?: unknown
  approved?: unknown
}

/** Redis 扫描输入。 */
export interface RedisScanInput {
  connectionId: unknown
  database?: unknown
  pattern?: unknown
  cursor?: unknown
  count?: unknown
}

/** Redis 读取输入。 */
export interface RedisGetInput {
  connectionId: unknown
  database?: unknown
  key: unknown
  cursor?: unknown
  count?: unknown
}

/** Redis 命令输入。 */
export interface RedisCommandInput {
  connectionId: unknown
  database?: unknown
  command: unknown
  confirm?: unknown
  approved?: unknown
  timeoutMs?: unknown
  signal?: AbortSignal
}

/** Redis 写入输入。 */
export interface RedisWriteInput {
  connectionId: unknown
  database?: unknown
  op: unknown
  key: unknown
  field?: unknown
  value?: unknown
  score?: unknown
  index?: unknown
  count?: unknown
  side?: unknown
  ttlMs?: unknown
  newKey?: unknown
  dryRun?: unknown
  timeoutMs?: unknown
  /** 工具通道：审批已由 `tools/pre-execute` 完成。 */
  approved?: unknown
  /** HTTP 通道：票据校验通过后由服务端置 true（不信客户端布尔）。 */
  confirm?: unknown
}

/** 数据服务共享上下文。 */
export interface DataContext {
  connections: ConnectionsService
  pool: PoolManager
  history: HistoryStore
  now: () => Date
}

/** 必填字符串。 */
export function requireText(value: unknown, field: string, max = 100000): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DbError('INVALID_INPUT', `缺少 ${field}`, { field })
  }
  const text = value.trim()
  if (text.length > max) {
    throw new DbError('INVALID_INPUT', `${field} 不能超过 ${max} 个字符`, { field })
  }
  return text
}

/** 可选字符串。 */
export function optionalText(value: unknown, field: string, max = 100000): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new DbError('INVALID_INPUT', `${field} 必须是字符串`, { field })
  const text = value.trim()
  if (text === '') return undefined
  if (text.length > max) throw new DbError('INVALID_INPUT', `${field} 不能超过 ${max} 个字符`, { field })
  return text
}

/** 行数上限。 */
export function clampRows(value: unknown, fallback: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.max(1, Math.min(number, LIMITS.uiMaxRows))
}

/** 超时（毫秒）。 */
export function clampTimeout(value: unknown): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : LIMITS.defaultTimeoutMs
  return Math.max(1000, Math.min(number, LIMITS.maxTimeoutMs))
}

/** 布尔开关。 */
export function readBoolean(value: unknown, fallback = false): boolean {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') throw new DbError('INVALID_INPUT', '布尔参数必须是 true / false')
  return value
}

/** 类型能力断言。 */
export function assertCapability(record: ConnectionRecord, key: keyof TypeCapabilities): void {
  const entry = findConnectionType(record.type)
  if (entry === undefined) {
    throw new DbError('UNSUPPORTED_OPERATION', `不支持的连接类型：${record.type}`)
  }
  if (!entry.capabilities[key]) {
    throw new DbError('UNSUPPORTED_OPERATION', `${entry.label} 连接不支持该操作`)
  }
}

/** SQL 方言。 */
export function dialectOf(record: ConnectionRecord): SqlDialect {
  if (record.type === 'mysql') return 'mysql'
  if (record.type === 'postgres') return 'postgres'
  if (record.type === 'sqlite') return 'sqlite'
  throw new DbError('UNSUPPORTED_OPERATION', `${record.type} 连接不支持 SQL`)
}

/** 写入开关断言。 */
export function requireWrites(record: ConnectionRecord): void {
  if (record.allowWrites !== true) {
    throw new DbError(
      'WRITES_DISABLED',
      `连接「${record.name}」未开启写操作`,
      { hint: '在连接编辑里打开「允许写操作」后重试。' },
    )
  }
}

/** 危险操作确认断言。 */
export function requireDangerousApproval(approved: boolean, confirm: boolean, message: string): void {
  if (approved || confirm) return
  throw new DbError('APPROVAL_REQUIRED', message, { hint: '在界面上确认，或让用户批准这次操作。' })
}

/**
 * 把 StatementResult 转成 ResultSet。
 *
 * 截断标记只信驱动：`truncated` 表示单元格 / 字节预算真的被切掉，
 * `hasMore` 表示还有未读取的行。用 `rowCount >= maxRows` 猜测会误报
 * （恰好等于上限）或漏报（字节上限命中），因此不能用行数推断。
 */
export function toResultSet(statement: StatementResult): ResultSet {
  const rows = statement.rows ?? []
  return {
    columns: statement.columns ?? [],
    rows,
    rowCount: statement.rowCount ?? rows.length,
    truncated: statement.truncated === true,
    durationMs: statement.durationMs,
    ...(statement.affectedRows === undefined ? {} : { affectedRows: statement.affectedRows }),
    ...(statement.hasMore === true ? { hasMore: true } : {}),
  }
}

/** 校验筛选条件。 */
export function readFilters(value: unknown): TableFilter[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new DbError('INVALID_INPUT', 'filters 必须是数组', { field: 'filters' })
  return value.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new DbError('INVALID_INPUT', `filters[${index}] 必须是对象`, { field: 'filters' })
    }
    const filter = item as Record<string, unknown>
    const column = requireText(filter.column, `filters[${index}].column`, 256)
    const operator = filter.operator
    if (typeof operator !== 'string') {
      throw new DbError('INVALID_INPUT', `filters[${index}].operator 必须是字符串`, { field: 'filters' })
    }
    return {
      column,
      operator: operator as TableFilter['operator'],
      ...(filter.value === undefined ? {} : { value: String(filter.value) }),
    }
  })
}

/** 校验排序条件。 */
export function readSort(value: unknown): TableSort | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new DbError('INVALID_INPUT', 'sort 必须是对象', { field: 'sort' })
  }
  const sort = value as Record<string, unknown>
  const column = requireText(sort.column, 'sort.column', 256)
  const direction = sort.direction === 'desc' ? 'desc' : 'asc'
  return { column, direction }
}

/** 列名小写索引。 */
export function columnIndex(columns: readonly ColumnInfo[]): Map<string, ColumnInfo> {
  return new Map(columns.map(column => [column.name.toLowerCase(), column]))
}

/** 连接 id → 记录（找不到抛 NOT_FOUND）。 */
export function recordOf(connections: ConnectionsService, connectionId: unknown): ConnectionRecord {
  return connections.requireRecord(connectionId)
}

/**
 * 追加一条查询历史；历史写入是旁路记录，失败不影响主流程结果。
 *
 * 内部收口 `history.add` 的异常：既不能让成功命令因历史失败变成失败信封或 reject，
 * 也不能让失败命令进入 catch 后把同一次调用再记一遍。
 */
export async function addHistory(
  history: HistoryStore,
  record: ConnectionRecord,
  entry: {
    kind: HistoryEntry['kind']
    text: string
    database?: string
    schema?: string
    startedAt: string
    durationMs: number
    rowCount: number
    ok: boolean
    errorCode?: string
  },
): Promise<void> {
  try {
    await history.add({
      id: createHistoryId(),
      connectionId: record.id,
      connectionName: record.name,
      ...(entry.database === undefined ? {} : { database: entry.database }),
      ...(entry.schema === undefined ? {} : { schema: entry.schema }),
      kind: entry.kind,
      text: entry.text,
      startedAt: entry.startedAt,
      durationMs: entry.durationMs,
      rowCount: entry.rowCount,
      ok: entry.ok,
      ...(entry.errorCode === undefined ? {} : { errorCode: entry.errorCode }),
    })
  } catch {
    // 查询历史只是旁路记录：写入失败（含 store 抛错）在这里静默收口。
  }
}
