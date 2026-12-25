/** 驱动异常 → DbError 的统一包装。 */

import { DbError, hintForDriverError, mongoServerErrorMapping } from '../errors.ts'
import type { ErrorCode } from '../errors.ts'

/** 驱动异常上的常见字段（不同驱动形状不同）。 */
interface DriverErrorShape {
  name?: unknown
  code?: unknown
  errno?: unknown
  sqlState?: unknown
  message?: unknown
}

/** 分类结果。 */
interface DriverErrorMapping {
  code: ErrorCode
  hint: string
  detail: string
}

/** 读一个非空字符串字段。 */
function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 读数字码：`code` 或 `errno` 是数字时取之。 */
function readNumberCode(shape: DriverErrorShape): number | undefined {
  if (typeof shape.code === 'number' && Number.isFinite(shape.code)) return shape.code
  if (typeof shape.errno === 'number' && Number.isFinite(shape.errno)) return shape.errno
  return undefined
}

/** 取错误消息里第一个单词，用于 ioredis 的 `READONLY …` 前缀匹配。 */
function messagePrefix(message: string): string {
  const matched = /^[A-Za-z][A-Za-z0-9_]*/.exec(message.trim())
  return matched === null ? '' : matched[0].toUpperCase()
}

/** MongoDB 认证 / 授权错误码：18 AuthenticationFailed、13 Unauthorized、8000 Atlas 认证失败。 */
const MONGO_AUTH_CODES = new Set([13, 18, 8000])

/** MySQL 里表示认证失败的数字错误码。 */
const MYSQL_AUTH_ERRNOS = new Set([1045])

/** MySQL 里表示连接 / 网络失败的数字错误码。 */
const MYSQL_NETWORK_ERRNOS = new Set([2002, 2003, 2006, 2013])

/**
 * 按 `error.name`、数字错误码与消息前缀做驱动特有分类。
 *
 * 通用映射（host/port、SQLSTATE、消息关键词）仍交给 `hintForDriverError`；
 * 这里只补它看不到的三类信号：Mongo 的 `name` / 数字 `code`、ioredis 的
 * `ReplyError` 消息前缀、以及各驱动独有的超时 / 断连文案。
 * 未命中时返回 undefined，由通用映射兜底。
 */
function classifyDriverError(error: unknown): DriverErrorMapping | undefined {
  const shape = (typeof error === 'object' && error !== null ? error : {}) as DriverErrorShape
  const name = readString(shape.name) ?? ''
  const code = readString(shape.code) ?? ''
  const numeric = readNumberCode(shape)
  const message = readString(shape.message) ?? (error instanceof Error ? error.message : String(error))
  const lower = message.toLowerCase()
  const prefix = messagePrefix(message)
  const detail = message

  // MongoDB：认证 / 网络 / 服务器选择错误都带 name，不能只看 message。
  if (name === 'MongoAuthenticationError' || name === 'MongoMissingCredentialsError') {
    return { code: 'AUTH_FAILED', hint: 'MongoDB 认证失败：检查用户名、密码与 authSource。', detail }
  }
  if (name === 'MongoNetworkTimeoutError' || name === 'MongoOperationTimeoutError') {
    return { code: 'TIMEOUT', hint: 'MongoDB 操作超时：检查网络与服务器负载。', detail }
  }
  if (
    name === 'MongoNetworkError'
    || name === 'MongoServerSelectionError'
    || name === 'MongoTopologyClosedError'
    || name === 'MongoNotConnectedError'
    || name === 'MongoClientClosedError'
  ) {
    return { code: 'CONNECTION_FAILED', hint: 'MongoDB 连接失败：检查连接串、副本集与网络。', detail }
  }
  if (numeric !== undefined && MONGO_AUTH_CODES.has(numeric)) {
    return { code: 'AUTH_FAILED', hint: 'MongoDB 认证失败：检查用户名、密码与 authSource。', detail }
  }
  // MongoServerError 的数字 code（重复键 11000 / 校验失败 121 / maxTimeMS 超时 50）：
  // 以前这一整类错误没有命中点，落到 QUERY_FAILED + 英文原文。
  if (name.startsWith('Mongo') && numeric !== undefined) {
    const mapped = mongoServerErrorMapping(numeric)
    if (mapped !== undefined) return { ...mapped, detail }
  }

  // MySQL / MariaDB：数字 errno 在 code 不是字符串时同样可用。
  if (numeric !== undefined && MYSQL_AUTH_ERRNOS.has(numeric)) {
    return { code: 'AUTH_FAILED', hint: '认证失败：检查用户名、密码与允许的来源主机。', detail }
  }
  if (numeric !== undefined && MYSQL_NETWORK_ERRNOS.has(numeric)) {
    return { code: 'CONNECTION_FAILED', hint: '数据库连接中断：确认服务在运行、网络可达。', detail }
  }

  // ioredis 的 ReplyError 没有 code，只能按 Redis 错误回包前缀识别。
  if (name === 'ReplyError' || prefix !== '') {
    if (prefix === 'READONLY') {
      return { code: 'WRITES_DISABLED', hint: 'Redis 当前是只读副本，不能写入。', detail }
    }
    if (prefix === 'LOADING') {
      return { code: 'BUSY', hint: 'Redis 正在加载数据，稍后重试。', detail }
    }
    if (prefix === 'NOAUTH' || prefix === 'WRONGPASS' || prefix === 'NOPERM') {
      return { code: 'AUTH_FAILED', hint: 'Redis 认证失败：检查用户名与密码。', detail }
    }
    if (prefix === 'MISCONF') {
      return { code: 'WRITES_DISABLED', hint: 'Redis 写入被服务端配置禁止：检查持久化 / 主从配置。', detail }
    }
  }
  if (name === 'MaxRetriesPerRequestError') {
    return { code: 'CONNECTION_FAILED', hint: 'Redis 连接已断开且重试耗尽：检查网络与服务状态。', detail }
  }

  // 各驱动把「连接在任务中途断开」写成普通 Error，没有 code。
  // pg 连接池的「Connection terminated due to connection timeout」也以 connection terminated 开头，
  // 必须先按超时判，否则超时会被归成连接中断（CONNECTION_FAILED）。
  if (lower.includes('connection timeout') || lower.includes('timeout expired')) {
    return { code: 'TIMEOUT', hint: '连接超时：检查主机、端口、网络与数据库负载。', detail }
  }
  if (
    lower.includes('connection terminated unexpectedly')
    || lower.includes('connection terminated')
    || lower.includes('connection is closed')
    || lower.includes("stream isn't writeable")
  ) {
    return { code: 'CONNECTION_FAILED', hint: '数据库连接已断开：请重试；持续出现时检查网络与服务器。', detail }
  }
  if (code === 'PROTOCOL_SEQUENCE_TIMEOUT' || lower.includes('query inactivity timeout')) {
    return { code: 'TIMEOUT', hint: '查询超时：检查慢查询、锁等待与网络。', detail }
  }
  if (lower.includes('does not support ssl connections') || lower.includes('does not support secure connection')) {
    return { code: 'CONNECTION_FAILED', hint: '服务器不支持 TLS：把 SSL 模式改为 prefer 或 disable。', detail }
  }
  if (name === 'TimeoutError' || code === 'ABORT_ERR' && lower.includes('timeout')) {
    return { code: 'TIMEOUT', hint: '操作超时：检查网络与服务器负载。', detail }
  }
  return undefined
}

/** 把驱动异常包装成 DbError；已经是 DbError 的原样返回。 */
export function wrapDriverError(error: unknown): DbError {
  if (error instanceof DbError) return error
  const message = error instanceof Error ? error.message : String(error)
  const mapped = classifyDriverError(error) ?? hintForDriverError(message, error)
  return new DbError(
    mapped.code,
    mapped.hint === '' ? `数据库操作失败：${message}` : mapped.hint,
    { detail: mapped.detail },
  )
}
