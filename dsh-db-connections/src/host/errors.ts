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

/** 全部稳定错误码的集合（用于校验驱动透传上来的 code，不信任任意字符串）。 */
const ERROR_CODES: ReadonlySet<string> = new Set(Object.keys(STATUS_OF_CODE))

/**
 * 把驱动结果里携带的 `code` 收窄成 {@link ErrorCode}。
 *
 * 驱动的 `StatementResult.error.code` 是可选的 `string`；`readSql` 等路径要把它透传给调用方
 * （否则 `db_query` 会把驱动的 TIMEOUT / CONFLICT / FORBIDDEN 全部塌缩成 QUERY_FAILED，B-7）。
 * 透传前必须校验：只接受本插件定义的稳定错误码，其它值（驱动原名 `ER_*`、第三方错误名）一律视为未知。
 */
export function asErrorCode(value: unknown): ErrorCode | undefined {
  return typeof value === 'string' && ERROR_CODES.has(value) ? value as ErrorCode : undefined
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

/** 读一个有限数字字段：mysql2 的 `code` 是 `ER_*` 字符串，数字错误码在 `errno` 上。 */
function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 一组映射结果：稳定错误码 + 面向用户的中文提示。 */
interface ErrorMapping {
  code: ErrorCode
  hint: string
}

/**
 * MongoDB `MongoServerError` 的数字 `code` → 稳定分类（`drivers/errors.ts` 与
 * `hintForDriverError` 共用）。
 *
 * 这些错误的 `code` 是数字而不是字符串：以前 `readString(shape.code)` 直接丢弃，
 * `MongoServerError` 整类落到 `QUERY_FAILED` + 驱动英文原文（重复键 / 文档校验 / maxTimeMS
 * 超时都被报成「数据库操作失败：E11000 …」）。只收有明确稳定语义的三个：
 * - 11000 DuplicateKey：与 MySQL 1062 / SQLSTATE 23505 对齐 → `CONFLICT`；
 * - 121 DocumentValidationFailure：集合 validator 约束冲突，与 MySQL 3819（CHECK）对齐 → `CONFLICT`；
 * - 50 MaxTimeMSExpired：服务端操作超时 → `TIMEOUT`。
 */
export function mongoServerErrorMapping(code: number): ErrorMapping | undefined {
  switch (code) {
    case 11000:
      return { code: 'CONFLICT', hint: '违反唯一约束（重复键）：目标文档已存在，检查 _id / 唯一索引取值后重试。' }
    case 121:
      return { code: 'CONFLICT', hint: '文档未通过集合校验（validator）：按集合定义的 JSON Schema 修正字段与类型后重试。' }
    case 50:
      return { code: 'TIMEOUT', hint: 'MongoDB 操作超时（maxTimeMS）：检查慢查询、索引与服务器负载。' }
    default:
      return undefined
  }
}

/**
 * MySQL / MariaDB 常见 errno → 映射。
 *
 * 数字码才是稳定的判据：mysql2 的 `sqlState` 是 `42S02` / `42000` 这类五字符 SQLSTATE，
 * 拿 `sqlState === '1146'` / `'1049'` 去比较永远不成立（旧代码里的死分支）。
 */
const MYSQL_ERRNO_MAP: Record<number, ErrorMapping> = {
  1044: { code: 'FORBIDDEN', hint: '没有该数据库的访问权限：请 DBA 授权，或改用有权限的数据库。' },
  1142: { code: 'FORBIDDEN', hint: '没有该表的操作权限：请 DBA 授予对应的 SELECT / INSERT / UPDATE / DELETE 权限。' },
  1143: { code: 'FORBIDDEN', hint: '没有该列的权限：请 DBA 授予对应的列级权限。' },
  1049: { code: 'CONNECTION_FAILED', hint: '数据库不存在：检查数据库名，或先创建它。' },
  1146: { code: 'QUERY_FAILED', hint: '表不存在：刷新对象树确认表名与 schema。' },
  1054: { code: 'QUERY_FAILED', hint: '列不存在：检查列名拼写，或刷新结构确认表结构已变更。' },
  1052: { code: 'QUERY_FAILED', hint: '列名有歧义：给同名列加上表名 / 别名前缀。' },
  1064: { code: 'QUERY_FAILED', hint: 'SQL 语法错误：检查语句拼写与服务端提示的位置。' },
  // 只读事务 / 只读服务器：写操作被服务端拒绝，属于策略限制，不是「查询失败」。
  1792: { code: 'WRITES_DISABLED', hint: '当前事务是只读的，不能执行写操作：改用读查询，或关闭只读事务。' },
  1290: { code: 'WRITES_DISABLED', hint: '服务器处于只读模式（read_only / super_read_only）：请写入主库或联系 DBA。' },
  // 1205 的原文含 "timeout"，必须在消息关键词之前按 errno 判断，否则会被误判成网络超时。
  1205: { code: 'CONFLICT', hint: '锁等待超时：有其它事务长时间持有锁，稍后重试或缩短事务。' },
  1213: { code: 'CONFLICT', hint: '检测到死锁，事务已被回滚：重试整个事务。' },
  // 重复键 / 外键 / CHECK：都是「约束冲突」而不是「查询写错了」，模型应改数据或改定位条件，而不是重试同一条语句。
  // detail 只保留 errno / SQLSTATE，不回显带键值与表名的英文原文（RT-07 / N-8）。
  1062: { code: 'CONFLICT', hint: '违反唯一约束（重复键）：目标记录已存在，检查主键 / 唯一键取值后重试。' },
  // 1451：仍被其它表引用的父行不能删 / 改；1452：要写入的子行找不到父行。
  1451: { code: 'CONFLICT', hint: '违反外键约束：该行仍被其它表引用，先处理引用行或改用级联删除。' },
  1452: { code: 'CONFLICT', hint: '违反外键约束：被引用的父行不存在，先写入父行或修正外键取值。' },
  // 3819：CHECK 约束不满足（MySQL 8.0.16+）。
  3819: { code: 'CONFLICT', hint: '违反 CHECK 约束：写入值不满足表上定义的检查条件，请修正数据。' },
}

/** SQLSTATE 的形态：五个大写字母或数字，恰好不含下划线（`ER_*` 这类错误名会被排除）。 */
const SQLSTATE_SHAPE = /^[0-9A-Z]{5}$/u

/** 通用 SQLSTATE（PostgreSQL / 标准）→ 映射，用于没有数字 errno 的驱动。 */
const SQLSTATE_MAP: Record<string, ErrorMapping> = {
  '42501': { code: 'FORBIDDEN', hint: '权限不足：请 DBA 授予对应对象的权限。' },
  '42703': { code: 'QUERY_FAILED', hint: '列不存在：检查列名拼写，或刷新结构确认表结构已变更。' },
  '42601': { code: 'QUERY_FAILED', hint: 'SQL 语法错误：检查语句拼写与服务端提示的位置。' },
  '42702': { code: 'QUERY_FAILED', hint: '列名有歧义：给同名列加上表名 / 别名前缀。' },
  '23505': { code: 'CONFLICT', hint: '违反唯一约束：目标记录已存在，检查主键 / 唯一键取值。' },
  '23503': { code: 'CONFLICT', hint: '违反外键约束：被引用的记录不存在，或仍被其它记录引用。' },
  // 真实 PG 只给 SQLSTATE 没有 errno：CHECK / NOT NULL 同属「约束冲突」（对应 MySQL 3819 / 1048）。
  '23514': { code: 'CONFLICT', hint: '违反 CHECK 约束：写入值不满足表上定义的检查条件，请修正数据。' },
  '23502': { code: 'CONFLICT', hint: '违反非空约束：必填列不能为 NULL。' },
  // 值本身无法转换成列类型 / 超出长度或数值范围：改数据即可，不是驱动或连接故障。
  '22P02': { code: 'QUERY_FAILED', hint: '数据格式与列类型不匹配：检查写入值的格式与类型。' },
  '22001': { code: 'QUERY_FAILED', hint: '字符串超出列的长度限制：缩短值后重试。' },
  '22003': { code: 'QUERY_FAILED', hint: '数值超出列类型的范围：检查数值大小后重试。' },
  '40001': { code: 'CONFLICT', hint: '事务冲突（序列化失败）：重试整个事务。' },
  '40P01': { code: 'CONFLICT', hint: '检测到死锁，事务已被回滚：重试整个事务。' },
  '55P03': { code: 'CONFLICT', hint: '目标对象被其它事务加锁：稍后重试或缩短事务。' },
  '25006': { code: 'WRITES_DISABLED', hint: '当前事务是只读的，不能执行写操作：改用读查询，或关闭只读事务。' },
}

/**
 * 只保留可诊断的错误码，不透出驱动英文原文。
 *
 * 原文里常带 SQL 片段（1064 的 `near '…'`）、账号与库名（1044 / 1142 的
 * `Access denied for user '…'@'…'`）；这些既没有更多信息量，又会把用户 SQL 带进响应。
 */
function diagnosticDetail(errno: number | undefined, sqlState: string | undefined): string {
  if (errno !== undefined) {
    return sqlState === undefined ? `MySQL errno ${errno}` : `MySQL errno ${errno} / SQLSTATE ${sqlState}`
  }
  return sqlState === undefined ? '数据库返回了未分类的错误' : `SQLSTATE ${sqlState}`
}

/**
 * 读出错对象上的 SQLSTATE。
 *
 * PostgreSQL 与标准驱动的 `code` 本身就是五字符 SQLSTATE（`23505` / `40P01`），
 * 而 mysql2 的 `code` 是 `ER_*` 形态的字符串错误名 —— 后者不能当 SQLSTATE 用，
 * 否则详情里会拼出 `SQLSTATE ER_NO_SUCH_TABLE` 这种无意义内容。
 */
function readSqlState(shape: DriverErrorShape): string | undefined {
  const explicit = readString(shape.sqlState)
  if (explicit !== undefined) return explicit
  const code = readString(shape.code)
  return code !== undefined && SQLSTATE_SHAPE.test(code) ? code : undefined
}

/** 把驱动异常映射成错误码、中文提示与驱动原文。 */
export function hintForDriverError(
  message: string,
  error: unknown,
): { code: ErrorCode; hint: string; detail: string } {
  const shape = (typeof error === 'object' && error !== null ? error : {}) as DriverErrorShape
  const code = readString(shape.code) ?? ''
  const driverName = readString(shape.name) ?? ''
  const numericServerCode = readNumber(shape.code)
  const errno = readNumber(shape.errno)
  const sqlState = readSqlState(shape)
  const lower = message.toLowerCase()
  const detail = message

  // MongoDB 的 MongoServerError 用数字 code（11000 / 121 / 50 …），先按 name + 数字码分类，
  // 避免被消息关键词或末尾兜底吞成 QUERY_FAILED。
  if (driverName.startsWith('Mongo') && numericServerCode !== undefined) {
    const mapped = mongoServerErrorMapping(numericServerCode)
    if (mapped !== undefined) return { ...mapped, detail }
    if (numericServerCode === 18 || numericServerCode === 13 || numericServerCode === 8000) {
      return { code: 'AUTH_FAILED', hint: 'MongoDB 认证失败：检查用户名、密码与 authSource。', detail }
    }
  }
  if (code === 'ECONNREFUSED' || lower.includes('econnrefused')) {
    return { code: 'CONNECTION_FAILED', hint: '目标端口没有服务在监听：确认数据库已启动、主机与端口填写正确。', detail }
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || lower.includes('getaddrinfo')) {
    return { code: 'CONNECTION_FAILED', hint: '主机名解析失败：检查主机名拼写或网络 / DNS。', detail }
  }
  if (code === 'ECONNRESET' || lower.includes('connection reset')) {
    return { code: 'CONNECTION_FAILED', hint: '连接被对端重置：可能是 TLS 配置不匹配或服务端主动断开。', detail }
  }
  // 数字错误码优先于消息关键词：1205 的原文含 "timeout"，先按关键词判断会误判成网络超时。
  if (errno !== undefined) {
    const byErrno = MYSQL_ERRNO_MAP[errno]
    if (byErrno !== undefined) return { ...byErrno, detail: diagnosticDetail(errno, sqlState) }
  }
  if (sqlState !== undefined) {
    const byState = SQLSTATE_MAP[sqlState.toUpperCase()]
    if (byState !== undefined) return { ...byState, detail: diagnosticDetail(errno, sqlState) }
  }
  if (code === 'ER_ACCESS_DENIED_ERROR' || errno === 1045 || sqlState === '28P01' || sqlState === '28000') {
    return { code: 'AUTH_FAILED', hint: '认证失败：检查用户名、密码与允许的来源主机。', detail }
  }
  if (code === 'ER_BAD_DB_ERROR' || sqlState === '3D000') {
    return { code: 'CONNECTION_FAILED', hint: '数据库不存在：检查数据库名，或先创建它。', detail }
  }
  if (code === 'ER_NO_SUCH_TABLE' || sqlState === '42P01') {
    return { code: 'QUERY_FAILED', hint: '表不存在：刷新对象树确认表名与 schema。', detail }
  }
  if (code === 'ER_DBACCESS_DENIED_ERROR') {
    return { code: 'FORBIDDEN', hint: '没有该数据库的访问权限：请 DBA 授权，或改用有权限的数据库。', detail: diagnosticDetail(errno, sqlState) }
  }
  if (code === 'ER_TABLEACCESS_DENIED_ERROR') {
    return { code: 'FORBIDDEN', hint: '没有该表的操作权限：请 DBA 授予对应的 SELECT / INSERT / UPDATE / DELETE 权限。', detail: diagnosticDetail(errno, sqlState) }
  }
  if (code === 'ER_BAD_FIELD_ERROR') {
    return { code: 'QUERY_FAILED', hint: '列不存在：检查列名拼写，或刷新结构确认表结构已变更。', detail: diagnosticDetail(errno, sqlState) }
  }
  if (code === 'ER_PARSE_ERROR') {
    return { code: 'QUERY_FAILED', hint: 'SQL 语法错误：检查语句拼写与服务端提示的位置。', detail: diagnosticDetail(errno, sqlState) }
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
  if (lower.includes('caching_sha2_password') && lower.includes('rsa public key')) {
    return {
      code: 'AUTH_FAILED',
      hint: '明文连接无法完成 caching_sha2_password 认证：把 SSL 模式改为 prefer / require（走 TLS），或让服务器允许明文取公钥。',
      detail: 'MySQL caching_sha2_password 在明文连接下需要 RSA 公钥交换，客户端默认不允许',
    }
  }
  if (code === 'ETIMEDOUT' || lower.includes('timeout') || lower.includes('timed out')) {
    return { code: 'TIMEOUT', hint: '连接或查询超时：检查网络、防火墙与数据库负载。', detail }
  }
  if (lower.includes('self-signed certificate') || lower.includes('certificate')) {
    return { code: 'CONNECTION_FAILED', hint: 'TLS 证书校验失败：调整 SSL 模式，或使用可信任的证书。', detail }
  }
  return { code: 'QUERY_FAILED', hint: '', detail }
}
