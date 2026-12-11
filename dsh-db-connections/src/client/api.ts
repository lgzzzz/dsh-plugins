/**
 * 浏览器半部的 HTTP 客户端：所有请求都走同源 `/db-connections-api`。
 *
 * 服务端失败信封 `{ ok:false, error:{ code, message, field?, hint? } }` 会转成
 * {@link ApiError}，界面统一按 code / hint 展示。
 */

import type {
  ConnectionView,
  DatabaseInfo,
  HistoryEntry,
  MongoQueryOperation,
  MongoWriteOperation,
  RedisCommandResult,
  RedisScanResult,
  RedisValue,
  ResultSet,
  SchemaInfo,
  TableDescription,
  TableFilter,
  TableInfo,
  TableSort,
  TestResult,
  TypeInfo,
} from '../protocol.ts'

/** API 前缀。 */
const API = '/db-connections-api'

/** 服务端错误。 */
export class ApiError extends Error {
  readonly code: string
  readonly status: number
  readonly field: string | undefined
  readonly hint: string | undefined

  constructor(code: string, status: number, message: string, field?: string, hint?: string) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
    this.field = field
    this.hint = hint
  }
}

/** 整页状态。 */
export interface ApiState {
  connections: ConnectionView[]
  types: TypeInfo[]
  stats: { count: number; byType: Record<string, number> }
  history: HistoryEntry[]
}

/** 行写入响应。 */
export interface RowWriteResponse {
  affectedRows?: number
  statements?: { sql: string; params: unknown[] }[]
}

/** 表分页响应。 */
export interface TablePageResponse {
  columns: ResultSet['columns']
  rows: unknown[][]
  page: number
  pageSize: number
  hasMore: boolean
  total?: number
  durationMs: number
  truncated: boolean
}

/** 导入响应。 */
export interface ImportResponse {
  columns: string[]
  total: number
  inserted?: number
  preview?: unknown[][]
  errors?: { row: number; message: string }[]
}

/** 脚本响应。 */
export interface ScriptResponse {
  statements: { index: number; statementClass: string; sql: string }[]
  results?: {
    index: number
    ok: boolean
    affectedRows?: number
    rowCount?: number
    columns?: ResultSet['columns']
    rows?: unknown[][]
    error?: { code?: string; message: string }
    durationMs: number
  }[]
  useTransaction?: boolean
}

/** 请求参数。 */
export interface RequestOptions {
  signal?: AbortSignal
}

/** HTTP 客户端。 */
export interface DataApi {
  state(options?: RequestOptions): Promise<ApiState>
  action(body: Record<string, unknown>, options?: RequestOptions): Promise<{ connections?: ConnectionView[]; connection?: ConnectionView; deleted?: { id: string; name: string } }>
  test(input: { id?: string; profile?: Record<string, unknown> }, options?: RequestOptions): Promise<{ result: TestResult }>
  databases(connectionId: string, options?: RequestOptions): Promise<{ databases: DatabaseInfo[] }>
  schemas(connectionId: string, database?: string, options?: RequestOptions): Promise<{ schemas: SchemaInfo[] }>
  tables(connectionId: string, database?: string, schema?: string, like?: string, options?: RequestOptions): Promise<{ tables: TableInfo[] }>
  describe(input: { connectionId: string; database?: string; schema?: string; table: string }, options?: RequestOptions): Promise<{ description: TableDescription }>
  query(input: { connectionId: string; database?: string; schema?: string; sql?: string; operation?: MongoQueryOperation; maxRows?: number; timeoutMs?: number }, options?: RequestOptions): Promise<{ result: ResultSet }>
  rows(input: { connectionId: string; database?: string; schema?: string; table: string; page?: number; pageSize?: number; sort?: TableSort; filters?: TableFilter[]; count?: boolean }, options?: RequestOptions): Promise<TablePageResponse>
  insertRow(input: Record<string, unknown>, options?: RequestOptions): Promise<RowWriteResponse>
  updateRow(input: Record<string, unknown>, options?: RequestOptions): Promise<RowWriteResponse>
  deleteRow(input: Record<string, unknown>, options?: RequestOptions): Promise<RowWriteResponse>
  importRows(input: Record<string, unknown>, options?: RequestOptions): Promise<ImportResponse>
  script(input: Record<string, unknown>, options?: RequestOptions): Promise<ScriptResponse>
  mongoQuery(input: { connectionId: string; database?: string; operation: MongoQueryOperation; maxRows?: number; timeoutMs?: number }, options?: RequestOptions): Promise<{ result: ResultSet }>
  mongoWrite(input: { connectionId: string; database?: string; operation: MongoWriteOperation; confirm?: boolean }, options?: RequestOptions): Promise<{ matched: number; modified: number; inserted: number; deleted: number }>
  redisKeys(input: { connectionId: string; database?: string; pattern?: string; cursor?: string; count?: number }, options?: RequestOptions): Promise<RedisScanResult>
  redisValue(input: { connectionId: string; database?: string; key: string; cursor?: string; count?: number }, options?: RequestOptions): Promise<RedisValue>
  redisCommand(input: { connectionId: string; database?: string; command: string; confirm?: boolean }, options?: RequestOptions): Promise<{ result: RedisCommandResult; command: string }>
  redisWrite(input: Record<string, unknown>, options?: RequestOptions): Promise<{ affected: number; command: string }>
  history(input?: { connectionId?: string; limit?: number }, options?: RequestOptions): Promise<{ entries: HistoryEntry[] }>
  clearHistory(connectionId?: string, options?: RequestOptions): Promise<{ entries: HistoryEntry[] }>
  sqliteCreate(path: string, options?: RequestOptions): Promise<{ path: string }>
}

/** 发一个请求并解析信封。 */
async function request<T>(
  fetchImpl: typeof fetch,
  path: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal },
): Promise<T> {
  let response: Response
  try {
    response = await fetchImpl(`${API}${path}`, {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      credentials: 'same-origin',
      headers: init.body === undefined ? undefined : { 'content-type': 'application/json' },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    throw new ApiError('NETWORK_ERROR', 0, error instanceof Error ? error.message : String(error))
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new ApiError('BAD_RESPONSE', response.status, '服务端返回的不是 JSON')
  }
  const payload = (typeof body === 'object' && body !== null ? body : {}) as {
    ok?: boolean
    error?: { code?: string; message?: string; field?: string; hint?: string }
  }
  if (!response.ok || payload.ok === false) {
    const error = payload.error ?? {}
    throw new ApiError(
      error.code ?? 'HTTP_ERROR',
      response.status,
      error.message ?? `请求失败（${response.status}）`,
      error.field,
      error.hint,
    )
  }
  return body as T
}

/** 查询字符串。 */
function queryString(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text === '' ? '' : `?${text}`
}

/** 创建 HTTP 客户端（测试可注入 fetch）。 */
export function createDataApi(fetchImpl: typeof fetch = fetch): DataApi {
  return {
    state: options => request<ApiState>(fetchImpl, '/state', { ...options }),

    action: (body, options) => request(fetchImpl, '/action', { body, ...options }),

    test: (input, options) => request(fetchImpl, '/test', { body: input, ...options }),

    databases: (connectionId, options) => request(
      fetchImpl,
      `/databases${queryString({ connectionId })}`,
      { ...options },
    ),

    schemas: (connectionId, database, options) => request(
      fetchImpl,
      `/schemas${queryString({ connectionId, database })}`,
      { ...options },
    ),

    tables: (connectionId, database, schema, like, options) => request(
      fetchImpl,
      `/tables${queryString({ connectionId, database, schema, like })}`,
      { ...options },
    ),

    describe: (input, options) => request(fetchImpl, '/describe', { body: input, ...options }),

    query: (input, options) => request(fetchImpl, '/query', { body: input, ...options }),

    rows: (input, options) => request(fetchImpl, '/rows', { body: input, ...options }),

    insertRow: (input, options) => request(fetchImpl, '/rows/insert', { body: input, ...options }),

    updateRow: (input, options) => request(fetchImpl, '/rows/update', { body: input, ...options }),

    deleteRow: (input, options) => request(fetchImpl, '/rows/delete', { body: input, ...options }),

    importRows: (input, options) => request(fetchImpl, '/import', { body: input, ...options }),

    script: (input, options) => request(fetchImpl, '/script', { body: input, ...options }),

    mongoQuery: (input, options) => request(fetchImpl, '/mongo/query', { body: input, ...options }),

    mongoWrite: (input, options) => request(fetchImpl, '/mongo/write', { body: input, ...options }),

    redisKeys: (input, options) => request(
      fetchImpl,
      `/redis/keys${queryString({
        connectionId: input.connectionId,
        database: input.database,
        pattern: input.pattern,
        cursor: input.cursor,
        count: input.count,
      })}`,
      { ...options },
    ),

    redisValue: (input, options) => request(fetchImpl, '/redis/value', { body: input, ...options }),

    redisCommand: (input, options) => request(fetchImpl, '/redis/command', { body: input, ...options }),

    redisWrite: (input, options) => request(fetchImpl, '/redis/write', { body: input, ...options }),

    history: (input = {}, options) => request(
      fetchImpl,
      `/history${queryString({ connectionId: input.connectionId, limit: input.limit })}`,
      { ...options },
    ),

    clearHistory: (connectionId, options) => request(fetchImpl, '/history/clear', {
      body: connectionId === undefined ? {} : { connectionId },
      ...options,
    }),

    sqliteCreate: (path, options) => request(fetchImpl, '/sqlite/create', { body: { path, confirm: true }, ...options }),
  }
}
