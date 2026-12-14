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
  ImportResult,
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

/** 请求层文案：不依赖 React 上下文，按浏览器语言选择。 */
export interface ApiMessages {
  /** 响应体不是 JSON。 */
  badResponse: string
  /** 非 2xx 且服务端没有给出错误信封时的兜底文案。 */
  requestFailed: (status: number) => string
}

/** 中英文案。 */
export const API_MESSAGES: { zh: ApiMessages; en: ApiMessages } = {
  zh: {
    badResponse: '服务端返回的不是 JSON',
    requestFailed: status => `请求失败（${status}）`,
  },
  en: {
    badResponse: 'The server response is not JSON',
    requestFailed: status => `Request failed (${status})`,
  },
}

/** 按运行环境语言选默认文案；非浏览器环境按英文处理。 */
export function defaultApiMessages(): ApiMessages {
  // `navigator.language` 在部分宿主（测试环境、隐私模式下的浏览器壳）缺失或不是字符串。
  const language = typeof navigator === 'undefined' || typeof navigator.language !== 'string'
    ? ''
    : navigator.language
  return language.toLowerCase().startsWith('zh') ? API_MESSAGES.zh : API_MESSAGES.en
}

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

/** 服务端签发的二次确认票据（契约 B）。 */
export interface ConfirmationTicket {
  ticket: string
  expiresAt: number
}

/** 票据种类：服务端 `/confirm/issue` 的必填字段（契约 B）。 */
export type ConfirmationKind =
  | 'script'
  | 'rows-write'
  | 'mongo-write'
  | 'redis-command'
  | 'redis-write'
  | 'config'
  | 'history-clear'

/** 签票据时额外要求：kind 必填，signal 与普通请求一致。 */
export interface ConfirmationOptions extends RequestOptions {
  kind: ConfirmationKind
}

/**
 * 需要先弹确认框的错误码。
 *
 * `APPROVAL_REQUIRED` 是旧服务端的探测口径；新服务端危险操作缺少票据时返回
 * `CONFIRM_REQUIRED` / `CONFIRM_EXPIRED` / `CONFIRM_INVALID`。客户端统一按
 * 「这个操作需要确认」处理，但**只有用户确认后**才会去签票据。
 */
const CONFIRMATION_CODES = new Set(['APPROVAL_REQUIRED', 'CONFIRM_REQUIRED', 'CONFIRM_EXPIRED', 'CONFIRM_INVALID'])

/** 错误是否表示「操作需要用户确认」。 */
export function isConfirmationRequired(error: unknown): boolean {
  return error instanceof ApiError && CONFIRMATION_CODES.has(error.code)
}

/**
 * 先签发票据再执行（契约 B）。
 *
 * 只对「票据缺失 / 已过期」自动补签并重试一次：摘要不符或票据已被使用（`CONFIRM_INVALID`）
 * 时再补签也救不回来，且无限重试会把一次误操作放大成多次。
 */
export async function runConfirmed<T>(
  issue: () => Promise<ConfirmationTicket>,
  run: (ticket: string) => Promise<T>,
): Promise<T> {
  const first = await issue()
  try {
    return await run(first.ticket)
  } catch (error) {
    const retryable = error instanceof ApiError
      && (error.code === 'CONFIRM_REQUIRED' || error.code === 'CONFIRM_EXPIRED')
    if (!retryable) throw error
    const retry = await issue()
    return await run(retry.ticket)
  }
}

/**
 * 脚本部分失败信封：`ok:false` 但保留逐条 `statements` / `results`（契约 A）。
 *
 * 这种信封不能当普通请求错误抛出，否则 SqlView 拿不到逐条结果，只能显示一条 toast。
 */
export function isScriptFailureEnvelope(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false
  const payload = body as { ok?: unknown; error?: { code?: unknown } | null; statements?: unknown }
  return payload.ok === false
    && Array.isArray(payload.statements)
    && payload.error?.code === 'SCRIPT_PARTIAL_FAILURE'
}

/** 整页状态。 */
export interface ApiState {
  connections: ConnectionView[]
  types: TypeInfo[]
  stats: { count: number; byType: Record<string, number> }
  history: HistoryEntry[]
  /** 磁盘连接文件的 revision（「被其他宿主实例修改过」时用于提示）。 */
  revision?: number
  /** 最近一次整份留档（解析失败 / 版本不匹配），界面据此给出恢复入口（E-4）。 */
  lastBackup?: { file: string; at: string }
  /** 上一次读盘被跳过的脏记录条数（E-12）。 */
  droppedRecords?: number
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
  /** 分页附带的操作警告（例如统计总数失败，但当前页数据仍有效）。 */
  warnings?: string[]
}

/**
 * 导入响应。
 *
 * 直接复用 `protocol.ts` 的 {@link ImportResult}（契约 B5）：宿主与界面共用一份
 * 字段定义，避免手写镜像漂移。保留 `ImportResponse` 这个导出名给既有调用方。
 */
export type ImportResponse = ImportResult

/** 脚本响应。 */
export interface ScriptResponse {
  ok?: boolean
  error?: { code?: string; message?: string }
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
  /** 失败语句条数（0 表示全部成功，契约 A）。 */
  failedCount?: number
  /** 是否真的回滚过（有事务且失败）。 */
  rolledBack?: boolean
  /** 回滚不可靠：失败语句之前可能已经提交（MySQL DDL / 关闭事务）。 */
  irreversible?: boolean
}

/** 请求参数。 */
export interface RequestOptions {
  signal?: AbortSignal
}

/** HTTP 客户端。 */
export interface DataApi {
  state(options?: RequestOptions): Promise<ApiState>
  /**
   * 为一份「将要执行」的请求体签名票据（契约 B）。
   *
   * `body` 与随后执行的体一致，另加顶层 `kind`；摘要计算会忽略 `kind` / `ticket` / `confirm`，
   * 所以执行时不必回传 `kind`。
   */
  issueConfirmation(body: Record<string, unknown>, options: ConfirmationOptions): Promise<ConfirmationTicket>
  action(body: Record<string, unknown>, options?: RequestOptions): Promise<{
    connections?: ConnectionView[]
    connection?: ConnectionView
    deleted?: { id: string; name: string }
    /** 更新改动了 host / url / type 且未显式提供密码时，服务端会清除旧密码。 */
    passwordCleared?: boolean
  }>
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
  mongoWrite(input: { connectionId: string; database?: string; operation: MongoWriteOperation; confirm?: boolean; ticket?: string }, options?: RequestOptions): Promise<{ matched: number; modified: number; inserted: number; deleted: number }>
  redisKeys(input: { connectionId: string; database?: string; pattern?: string; cursor?: string; count?: number }, options?: RequestOptions): Promise<RedisScanResult>
  redisValue(input: { connectionId: string; database?: string; key: string; cursor?: string; count?: number }, options?: RequestOptions): Promise<RedisValue>
  redisCommand(input: { connectionId: string; database?: string; command: string; confirm?: boolean; ticket?: string }, options?: RequestOptions): Promise<{ result: RedisCommandResult; command: string }>
  redisWrite(input: Record<string, unknown>, options?: RequestOptions): Promise<{ affected: number; command: string }>
  history(input?: { connectionId?: string; limit?: number }, options?: RequestOptions): Promise<{ entries: HistoryEntry[] }>
  clearHistory(connectionId?: string, options?: RequestOptions, extra?: Record<string, unknown>): Promise<{ entries: HistoryEntry[] }>
  sqliteCreate(path: string, options?: RequestOptions): Promise<{ path: string }>
}

/** 发一个请求并解析信封。 */
async function request<T>(
  fetchImpl: typeof fetch,
  path: string,
  init: { method?: string; body?: unknown; signal?: AbortSignal },
  messages: ApiMessages,
  acceptFailure?: (body: unknown) => boolean,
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
    throw new ApiError('BAD_RESPONSE', response.status, messages.badResponse)
  }
  const payload = (typeof body === 'object' && body !== null ? body : {}) as {
    ok?: boolean
    error?: { code?: string; message?: string; field?: string; hint?: string }
  }
  if (!response.ok || payload.ok === false) {
    // 脚本部分失败是「正常业务结果」：仍有 statements / results 可渲染，不能丢成异常。
    if (acceptFailure?.(body) === true) return body as T
    const error = payload.error ?? {}
    throw new ApiError(
      error.code ?? 'HTTP_ERROR',
      response.status,
      error.message ?? messages.requestFailed(response.status),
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
export function createDataApi(fetchImpl: typeof fetch = fetch, messages: ApiMessages = defaultApiMessages()): DataApi {
  return {
    state: options => request<ApiState>(fetchImpl, '/state', { ...options }, messages),

    issueConfirmation: (body, options) => request<ConfirmationTicket>(
      fetchImpl,
      '/confirm/issue',
      {
        body: { ...body, kind: options.kind },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      },
      messages,
    ),

    action: (body, options) => request(fetchImpl, '/action', { body, ...options }, messages),

    test: (input, options) => request(fetchImpl, '/test', { body: input, ...options }, messages),

    databases: (connectionId, options) => request(
      fetchImpl,
      `/databases${queryString({ connectionId })}`,
      { ...options },
      messages,
    ),

    schemas: (connectionId, database, options) => request(
      fetchImpl,
      `/schemas${queryString({ connectionId, database })}`,
      { ...options },
      messages,
    ),

    tables: (connectionId, database, schema, like, options) => request(
      fetchImpl,
      `/tables${queryString({ connectionId, database, schema, like })}`,
      { ...options },
      messages,
    ),

    describe: (input, options) => request(fetchImpl, '/describe', { body: input, ...options }, messages),

    query: (input, options) => request(fetchImpl, '/query', { body: input, ...options }, messages),

    rows: (input, options) => request(fetchImpl, '/rows', { body: input, ...options }, messages),

    insertRow: (input, options) => request(fetchImpl, '/rows/insert', { body: input, ...options }, messages),

    updateRow: (input, options) => request(fetchImpl, '/rows/update', { body: input, ...options }, messages),

    deleteRow: (input, options) => request(fetchImpl, '/rows/delete', { body: input, ...options }, messages),

    importRows: (input, options) => request(fetchImpl, '/import', { body: input, ...options }, messages),

    script: (input, options) => request(
      fetchImpl,
      '/script',
      { body: input, ...options },
      messages,
      isScriptFailureEnvelope,
    ),

    mongoQuery: (input, options) => request(fetchImpl, '/mongo/query', { body: input, ...options }, messages),

    mongoWrite: (input, options) => request(fetchImpl, '/mongo/write', { body: input, ...options }, messages),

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
      messages,
    ),

    redisValue: (input, options) => request(fetchImpl, '/redis/value', { body: input, ...options }, messages),

    redisCommand: (input, options) => request(fetchImpl, '/redis/command', { body: input, ...options }, messages),

    redisWrite: (input, options) => request(fetchImpl, '/redis/write', { body: input, ...options }, messages),

    history: (input = {}, options) => request(
      fetchImpl,
      `/history${queryString({ connectionId: input.connectionId, limit: input.limit })}`,
      { ...options },
      messages,
    ),

    clearHistory: (connectionId, options, extra) => request(fetchImpl, '/history/clear', {
      body: {
        ...(connectionId === undefined ? {} : { connectionId }),
        ...extra,
      },
      ...options,
    }, messages),

    sqliteCreate: (path, options) => request(fetchImpl, '/sqlite/create', { body: { path, confirm: true }, ...options }, messages),
  }
}
