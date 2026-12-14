/**
 * 业务错误：稳定错误码 + 面向用户的中文消息 + 可选字段 / 提示 / 驱动原文。
 *
 * service 内部抛 {@link DbError}，边界统一转成 `{ ok:false, error }`；
 * HTTP 层按 {@link STATUS_OF_CODE} 映射状态码。
 */

/** 稳定错误码。 */
export type ErrorCode =
  | 'INVALID_INPUT'
  | 'FORBIDDEN'
  | 'PAYLOAD_TOO_LARGE'
  | 'REQUEST_TIMEOUT'
  | 'UNKNOWN_TYPE'
  | 'NAME_TAKEN'
  | 'NOT_FOUND'
  | 'CONFIRM_MISMATCH'
  | 'LIMIT_REACHED'
  | 'IO_ERROR'
  | 'DRIVER_UNAVAILABLE'
  | 'CONNECTION_FAILED'
  | 'AUTH_FAILED'
  | 'TIMEOUT'
  | 'CANCELLED'
  | 'BUSY'
  | 'WRITES_DISABLED'
  | 'DANGEROUS_SQL'
  | 'DANGEROUS_COMMAND'
  | 'MULTIPLE_STATEMENTS'
  | 'QUERY_FAILED'
  | 'CONFLICT'
  | 'IMPORT_FAILED'
  | 'SQLITE_NOT_FOUND'
  | 'APPROVAL_REQUIRED'
  | 'UNSUPPORTED_OPERATION'
  | 'SCRIPT_PARTIAL_FAILURE'
  | 'MULTI_ROW_AFFECTED'
  | 'TRANSACTION_STATE_UNKNOWN'
  | 'CONFIRM_REQUIRED'
  | 'CONFIRM_INVALID'
  | 'CONFIRM_EXPIRED'
  | 'UNSAFE_VALUE'

/** 对外失败信封里的错误对象。 */
export interface FailureError {
  code: ErrorCode
  message: string
  field?: string
  hint?: string
  detail?: string
}

/** 业务错误。 */
export class DbError extends Error {
  readonly code: ErrorCode
  readonly field: string | undefined
  readonly hint: string | undefined
  readonly detail: string | undefined

  constructor(code: ErrorCode, message: string, options: { field?: string; hint?: string; detail?: string } = {}) {
    super(message)
    this.name = 'DbError'
    this.code = code
    this.field = options.field
    this.hint = options.hint
    this.detail = options.detail
  }
}

/** 错误码 → HTTP 状态码。 */
export const STATUS_OF_CODE: Record<ErrorCode, number> = {
  INVALID_INPUT: 400,
  FORBIDDEN: 403,
  PAYLOAD_TOO_LARGE: 413,
  REQUEST_TIMEOUT: 408,
  UNKNOWN_TYPE: 400,
  NAME_TAKEN: 400,
  NOT_FOUND: 404,
  CONFIRM_MISMATCH: 400,
  LIMIT_REACHED: 400,
  IO_ERROR: 500,
  DRIVER_UNAVAILABLE: 502,
  CONNECTION_FAILED: 502,
  AUTH_FAILED: 502,
  TIMEOUT: 504,
  CANCELLED: 400,
  BUSY: 429,
  WRITES_DISABLED: 403,
  DANGEROUS_SQL: 403,
  DANGEROUS_COMMAND: 403,
  MULTIPLE_STATEMENTS: 400,
  QUERY_FAILED: 400,
  CONFLICT: 409,
  IMPORT_FAILED: 400,
  SQLITE_NOT_FOUND: 404,
  APPROVAL_REQUIRED: 403,
  UNSUPPORTED_OPERATION: 400,
  // 脚本有语句失败：不是「什么都没发生」，也不是干净的成功。
  SCRIPT_PARTIAL_FAILURE: 400,
  // 一次行写命中了多行：多半是调用方给的 key 不唯一。
  MULTI_ROW_AFFECTED: 409,
  // 事务已无法确认状态（COMMIT / ROLLBACK 自身失败）：连接会被丢弃。
  TRANSACTION_STATE_UNKNOWN: 500,
  // HTTP 危险操作缺少/带错一次性确认票据。
  CONFIRM_REQUIRED: 403,
  CONFIRM_INVALID: 403,
  CONFIRM_EXPIRED: 403,
  // 值超出可安全表示的范围（如 JSON 里超过 2^53 的整数）。
  UNSAFE_VALUE: 400,
}

/** 把任意异常收口成失败信封；未知异常一律 IO_ERROR，不泄漏内部细节。 */
export function failureOf(error: unknown): { ok: false; error: FailureError } {
  if (error instanceof DbError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.field === undefined ? {} : { field: error.field }),
        ...(error.hint === undefined ? {} : { hint: error.hint }),
        ...(error.detail === undefined ? {} : { detail: error.detail }),
      },
    }
  }
  return { ok: false, error: { code: 'IO_ERROR', message: '服务器内部错误，请稍后重试' } }
}

/** 驱动错误上的常见字段（不同驱动形状不同）。 */
interface DriverErrorShape {
  code?: unknown
  errno?: unknown
  sqlState?: unknown
  message?: unknown
  name?: unknown
  cause?: unknown
}

/** 读一个字符串字段。 */
function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 把驱动异常映射成错误码、中文提示与驱动原文。 */
export function hintForDriverError(
  message: string,
  error: unknown,
): { code: ErrorCode; hint: string; detail: string } {
  const shape = (typeof error === 'object' && error !== null ? error : {}) as DriverErrorShape
  const code = readString(shape.code) ?? ''
  const sqlState = readString(shape.sqlState) ?? readString(shape.code) ?? ''
  const lower = message.toLowerCase()
  const detail = message

  if (code === 'ECONNREFUSED' || lower.includes('econnrefused')) {
    return { code: 'CONNECTION_FAILED', hint: '目标端口没有服务在监听：确认数据库已启动、主机与端口填写正确。', detail }
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || lower.includes('getaddrinfo')) {
    return { code: 'CONNECTION_FAILED', hint: '主机名解析失败：检查主机名拼写或网络 / DNS。', detail }
  }
  if (code === 'ETIMEDOUT' || lower.includes('timeout') || lower.includes('timed out')) {
    return { code: 'TIMEOUT', hint: '连接或查询超时：检查网络、防火墙与数据库负载。', detail }
  }
  if (code === 'ECONNRESET' || lower.includes('connection reset')) {
    return { code: 'CONNECTION_FAILED', hint: '连接被对端重置：可能是 TLS 配置不匹配或服务端主动断开。', detail }
  }
  if (code === 'ER_ACCESS_DENIED_ERROR' || sqlState === '28P01' || sqlState === '28000') {
    return { code: 'AUTH_FAILED', hint: '认证失败：检查用户名、密码与允许的来源主机。', detail }
  }
  if (code === 'ER_BAD_DB_ERROR' || sqlState === '3D000' || sqlState === '1049') {
    return { code: 'CONNECTION_FAILED', hint: '数据库不存在：检查数据库名，或先创建它。', detail }
  }
  if (code === 'ER_NO_SUCH_TABLE' || sqlState === '42P01' || sqlState === '1146') {
    return { code: 'QUERY_FAILED', hint: '表不存在：刷新对象树确认表名与 schema。', detail }
  }
  if (code === 'NOAUTH' || lower.includes('noauth') || lower.includes('authentication required')) {
    return { code: 'AUTH_FAILED', hint: 'Redis 需要认证：填写密码或 ACL 用户名。', detail }
  }
  if (code === 'WRONGPASS' || lower.includes('wrongpass') || lower.includes('invalid username-password')) {
    return { code: 'AUTH_FAILED', hint: 'Redis 认证失败：检查用户名与密码。', detail }
  }
  if (code === 'LOADING') {
    return { code: 'CONNECTION_FAILED', hint: 'Redis 正在加载数据，稍后重试。', detail }
  }
  if (code === 'READONLY') {
    return { code: 'WRITES_DISABLED', hint: 'Redis 当前是只读副本，不能写入。', detail }
  }
  if (code === 'MongoServerError' || code === 'MongoNetworkError' || code === 'MongoAuthenticationError') {
    if (lower.includes('authentication') || lower.includes('auth')) {
      return { code: 'AUTH_FAILED', hint: 'MongoDB 认证失败：检查用户名、密码与 authSource。', detail }
    }
    return { code: 'CONNECTION_FAILED', hint: 'MongoDB 连接失败：检查连接串、副本集与网络。', detail }
  }
  if (code === 'SQLITE_CANTOPEN') {
    return { code: 'SQLITE_NOT_FOUND', hint: 'SQLite 文件不存在或没有读权限：确认路径。', detail }
  }
  if (code === 'SQLITE_NOTADB') {
    return { code: 'QUERY_FAILED', hint: '目标文件不是有效的 SQLite 数据库。', detail }
  }
  if (lower.includes('self-signed certificate') || lower.includes('certificate')) {
    return { code: 'CONNECTION_FAILED', hint: 'TLS 证书校验失败：调整 SSL 模式，或使用可信任的证书。', detail }
  }
  return { code: 'QUERY_FAILED', hint: '', detail }
}
