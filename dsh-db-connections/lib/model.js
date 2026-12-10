/**
 * 连接配置的校验、规范化与对外视图（脱敏）都集中在这里。
 *
 * 设计要点：
 *   - service、工具与 HTTP 共用同一套规则；这里抛出的 {@link ConnectionError} 带稳定的
 *     `code` / `field`，由 service 边界统一转成 `{ ok:false, error }`。
 *   - 存储形态包含明文密码；对外视图 {@link toView} 永远删除 `password`，只给 `hasPassword`，
 *     并把 URL 里的 userinfo 替换成 `***:***`。
 *   - Redis 的 `database` 是 0–15 的库编号；省略即省略（不会强行写 "0"）。
 */

import { randomBytes } from 'node:crypto'
import {
  DEFAULT_SSL_MODE,
  SSL_MODES,
  findConnectionType,
} from './types.js'

/** 连接名最大长度。 */
export const NAME_MAX = 80
/** 主机最大长度。 */
export const HOST_MAX = 255
/** 用户名最大长度。 */
export const USERNAME_MAX = 128
/** 密码最大长度。 */
export const PASSWORD_MAX = 4096
/** database 最大长度。 */
export const DATABASE_MAX = 128
/** URL 最大长度。 */
export const URL_MAX = 2048
/** 备注最大长度。 */
export const NOTES_MAX = 2000
/** Redis 允许的库编号上限（含）。 */
export const REDIS_MAX_DATABASE = 15
/** id 形如 `c_` + 10 位 [a-z0-9]。 */
export const ID_PATTERN = /^c_[a-z0-9]{10}$/

/**
 * 业务错误：`code` 为契约错误码，`field` 指出字段级问题。
 * 只在 service 内部抛出；对外一律转成 `{ ok:false, error:{ code, message, field? } }`。
 */
export class ConnectionError extends Error {
  /**
   * @param {'UNKNOWN_TYPE' | 'NAME_TAKEN' | 'NOT_FOUND' | 'INVALID_INPUT' | 'CONFIRM_MISMATCH' | 'LIMIT_REACHED' | 'IO_ERROR'} code 错误码。
   * @param {string} message 面向用户的中文消息。
   * @param {string} [field] 出错的字段名。
   */
  constructor(code, message, field) {
    super(message)
    this.name = 'ConnectionError'
    this.code = code
    if (field !== undefined) this.field = field
  }
}

/**
 * 是否为普通对象（不含数组、null）。
 * @param {unknown} value 待判断值。
 * @returns {boolean} 是否普通对象。
 */
export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 可选字符串字段：去首尾空白、空串视为未提供、超长报错。
 * @param {unknown} value 原始值。
 * @param {string} label 面向用户的字段名（中文）。
 * @param {number} max 最大长度。
 * @param {string} field 字段名（ASCII）。
 * @returns {string | undefined} 规范化后的值。
 */
function optionalText(value, label, max, field) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new ConnectionError('INVALID_INPUT', `${label}必须是字符串`, field)
  }
  const text = value.trim()
  if (text === '') return undefined
  if (text.length > max) {
    throw new ConnectionError('INVALID_INPUT', `${label}不能超过 ${max} 个字符`, field)
  }
  return text
}

/**
 * 连接名：必填、trim 后 1–80 字符。
 * @param {unknown} value 原始值。
 * @returns {string} 规范化后的名称。
 */
function normalizeName(value) {
  if (typeof value !== 'string') {
    throw new ConnectionError('INVALID_INPUT', `连接名必须是 1–${NAME_MAX} 个字符的字符串`, 'name')
  }
  const name = value.trim()
  if (name === '') {
    throw new ConnectionError('INVALID_INPUT', '连接名不能为空', 'name')
  }
  if (name.length > NAME_MAX) {
    throw new ConnectionError('INVALID_INPUT', `连接名不能超过 ${NAME_MAX} 个字符`, 'name')
  }
  return name
}

/**
 * 连接类型：只允许 mysql / redis / mongodb。
 * @param {unknown} value 原始值。
 * @returns {{key: string, label: string, group: string, mode: string, defaultPort: number, urlSchemes: readonly string[]}} 类型目录项。
 */
export function requireType(value) {
  const key = typeof value === 'string' ? value.trim() : undefined
  const entry = findConnectionType(key)
  if (entry === undefined) {
    const shown = typeof value === 'string' && value.trim() !== '' ? `「${value}」` : ''
    throw new ConnectionError('UNKNOWN_TYPE', `不支持的连接类型${shown}；只支持 mysql / redis / mongodb`, 'type')
  }
  return entry
}

/**
 * 端口：1–65535 的整数；空值返回 undefined。
 * @param {unknown} value 原始值。
 * @returns {number | undefined} 端口号。
 */
function normalizePort(value) {
  if (value === undefined || value === null || value === '') return undefined
  const number = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : Number.NaN
  if (!Number.isInteger(number) || number < 1 || number > 65535) {
    throw new ConnectionError('INVALID_INPUT', '端口必须是 1–65535 的整数', 'port')
  }
  return number
}

/**
 * sslMode：四选一；空值返回 undefined（由调用方补默认值）。
 * @param {unknown} value 原始值。
 * @returns {string | undefined} sslMode。
 */
function normalizeSslMode(value) {
  if (value === undefined || value === null) return undefined
  const mode = typeof value === 'string' ? value.trim() : ''
  if (!SSL_MODES.includes(mode)) {
    throw new ConnectionError('INVALID_INPUT', `sslMode 只能是 ${SSL_MODES.join(' / ')}`, 'sslMode')
  }
  return mode
}

/**
 * database 的通用校验（长度、类型）；Redis 的库编号范围在合并类型后再查。
 * @param {unknown} value 原始值（允许整数字符串或整数）。
 * @returns {string | undefined} 规范化后的 database。
 */
function normalizeDatabaseText(value) {
  if (value === undefined || value === null) return undefined
  let text = value
  if (typeof text === 'number') {
    if (!Number.isInteger(text) || text < 0) {
      throw new ConnectionError('INVALID_INPUT', 'database 必须是字符串或非负整数', 'database')
    }
    text = String(text)
  }
  if (typeof text !== 'string') {
    throw new ConnectionError('INVALID_INPUT', 'database 必须是字符串', 'database')
  }
  const database = text.trim()
  if (database === '') return undefined
  if (database.length > DATABASE_MAX) {
    throw new ConnectionError('INVALID_INPUT', `database 不能超过 ${DATABASE_MAX} 个字符`, 'database')
  }
  return database
}

/**
 * 合并类型之后的 database 语义校验：Redis 必须是 0–15 的库编号整数串。
 * @param {string | undefined} database 规范化后的 database。
 * @param {string} typeKey 连接类型。
 */
function assertDatabaseForType(database, typeKey) {
  if (database === undefined || typeKey !== 'redis') return
  if (!/^(0|[1-9][0-9]?)$/.test(database) || Number(database) > REDIS_MAX_DATABASE) {
    throw new ConnectionError('INVALID_INPUT', `Redis 的 database 必须是 0–${REDIS_MAX_DATABASE} 的整数（库编号）`, 'database')
  }
}

/**
 * password：保留原样（不 trim），只校验类型与长度；空串保留为空串以表达「清除」。
 * @param {unknown} value 原始值。
 * @returns {string | undefined} 密码或 undefined。
 */
function normalizePassword(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new ConnectionError('INVALID_INPUT', '密码必须是字符串', 'password')
  }
  if (value.length > PASSWORD_MAX) {
    throw new ConnectionError('INVALID_INPUT', `密码不能超过 ${PASSWORD_MAX} 个字符`, 'password')
  }
  return value
}

/**
 * URL 的通用校验：长度与 `scheme://` 形状；scheme 与类型的匹配在合并类型后再查。
 * @param {unknown} value 原始值。
 * @returns {string | undefined} 规范化后的 URL。
 */
function normalizeUrlText(value) {
  const url = optionalText(value, 'URL', URL_MAX, 'url')
  if (url === undefined) return undefined
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) {
    throw new ConnectionError('INVALID_INPUT', 'URL 必须形如 scheme://host…，例如 mysql://localhost:3306/db', 'url')
  }
  return url
}

/**
 * URL 的 scheme 必须属于该类型（大小写不敏感）。
 * @param {string | undefined} url 已规范化的 URL。
 * @param {{urlSchemes: readonly string[]}} typeEntry 类型目录项。
 */
function assertUrlScheme(url, typeEntry) {
  if (url === undefined) return
  const scheme = `${url.slice(0, url.indexOf('://') + 3).toLowerCase()}`
  if (!typeEntry.urlSchemes.includes(scheme)) {
    throw new ConnectionError('INVALID_INPUT', `URL 的 scheme 必须是 ${typeEntry.urlSchemes.join(' 或 ')}`, 'url')
  }
}

/**
 * readOnly：布尔值；空值返回 undefined。
 * @param {unknown} value 原始值。
 * @returns {boolean | undefined} 标记值。
 */
function normalizeReadOnly(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') {
    throw new ConnectionError('INVALID_INPUT', 'readOnly 必须是布尔值', 'readOnly')
  }
  return value
}

/**
 * 完整校验并规范化一条连接（createdAt/updatedAt/id 不在此处）。
 * create 与 update 合并后的候选都走这里，保证两条路径的规则完全一致。
 * @param {unknown} record 含业务字段的对象。
 * @returns {{name: string, type: string, host?: string, port: number, username?: string, password?: string, database?: string, sslMode: string, url?: string, notes?: string, readOnly: boolean}} 规范化字段。
 */
export function normalizeComplete(record) {
  if (!isPlainObject(record)) {
    throw new ConnectionError('INVALID_INPUT', '连接参数必须是对象')
  }
  const name = normalizeName(record.name)
  const type = requireType(record.type)
  const host = optionalText(record.host, '主机', HOST_MAX, 'host')
  const url = normalizeUrlText(record.url)
  assertUrlScheme(url, type)
  if (host === undefined && url === undefined) {
    throw new ConnectionError('INVALID_INPUT', '主机（host）与连接 URL（url）至少填一个', 'host')
  }
  const port = normalizePort(record.port) ?? type.defaultPort
  const username = optionalText(record.username, '用户名', USERNAME_MAX, 'username')
  const password = normalizePassword(record.password)
  const database = normalizeDatabaseText(record.database)
  assertDatabaseForType(database, type.key)
  const sslMode = normalizeSslMode(record.sslMode) ?? DEFAULT_SSL_MODE
  const notes = optionalText(record.notes, '备注', NOTES_MAX, 'notes')
  const readOnly = normalizeReadOnly(record.readOnly) ?? false
  return {
    name,
    type: type.key,
    ...(host === undefined ? {} : { host }),
    port,
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
    ...(database === undefined ? {} : { database }),
    sslMode,
    ...(url === undefined ? {} : { url }),
    ...(notes === undefined ? {} : { notes }),
    readOnly,
  }
}

/**
 * 新建时的校验与规范化。
 * @param {unknown} profile 工具 / HTTP 传入的连接字段。
 * @returns {ReturnType<typeof normalizeComplete>} 规范化字段。
 */
export function normalizeCreateInput(profile) {
  return normalizeComplete(profile)
}

/**
 * 修改时的增量校验：只处理显式出现的字段。
 * - 省略的字段不出现在返回值里，表示不改。
 * - 空串 / null 规范化成 undefined，由 service 从合并后的记录里删除该字段（即清除）。
 * - password 的原值保留（空串表示清除，service 会据此删除）。
 * @param {unknown} patch 增量字段。
 * @returns {Record<string, unknown>} 只包含显式字段的对象。
 */
export function normalizePatchInput(patch) {
  if (!isPlainObject(patch)) {
    throw new ConnectionError('INVALID_INPUT', 'patch 必须是对象')
  }
  const normalized = {}
  if (Object.hasOwn(patch, 'name')) normalized.name = normalizeName(patch.name)
  if (Object.hasOwn(patch, 'type')) normalized.type = requireType(patch.type).key
  if (Object.hasOwn(patch, 'host')) normalized.host = optionalText(patch.host, '主机', HOST_MAX, 'host')
  if (Object.hasOwn(patch, 'port')) normalized.port = normalizePort(patch.port)
  if (Object.hasOwn(patch, 'username')) normalized.username = optionalText(patch.username, '用户名', USERNAME_MAX, 'username')
  if (Object.hasOwn(patch, 'password')) normalized.password = normalizePassword(patch.password)
  if (Object.hasOwn(patch, 'database')) normalized.database = normalizeDatabaseText(patch.database)
  if (Object.hasOwn(patch, 'sslMode')) normalized.sslMode = normalizeSslMode(patch.sslMode)
  if (Object.hasOwn(patch, 'url')) normalized.url = normalizeUrlText(patch.url)
  if (Object.hasOwn(patch, 'notes')) normalized.notes = optionalText(patch.notes, '备注', NOTES_MAX, 'notes')
  if (Object.hasOwn(patch, 'readOnly')) normalized.readOnly = normalizeReadOnly(patch.readOnly)
  return normalized
}

/**
 * 把规范化后的增量合并到现有记录上；值为 undefined 的显式字段被删除。
 * @param {Record<string, unknown>} existing 现有记录。
 * @param {Record<string, unknown>} patch 规范化增量。
 * @returns {Record<string, unknown>} 合并后的候选记录。
 */
export function mergePatch(existing, patch) {
  const merged = { ...existing }
  for (const key of Object.keys(patch)) {
    if (patch[key] === undefined) delete merged[key]
    else merged[key] = patch[key]
  }
  return merged
}

/**
 * URL 的 userinfo 脱敏：`scheme://user:pass@host` → `scheme://***:***@host`。
 * 没有 userinfo 的 URL 原样返回；非字符串返回 undefined。
 * @param {unknown} url 原始 URL。
 * @returns {string | undefined} 脱敏后的 URL。
 */
export function maskUrl(url) {
  if (typeof url !== 'string' || url === '') return undefined
  return url.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#]*@)/, '$1***:***@')
}

/**
 * 从 URL 里读端口；解析失败或无端口返回 undefined。
 * @param {unknown} url 原始 URL。
 * @returns {number | undefined} 端口号。
 */
function portFromUrl(url) {
  if (typeof url !== 'string' || url === '') return undefined
  try {
    const parsed = new URL(url)
    if (parsed.port === '') return undefined
    const port = Number(parsed.port)
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
  } catch {
    return undefined
  }
}

/**
 * 对外视图（脱敏）：删除 password，补 hasPassword / typeLabel / mode / effectivePort。
 * 绝不返回存储路径或任何密钥。
 * @param {unknown} record 存储形态的记录。
 * @returns {Record<string, unknown>} 脱敏视图。
 */
export function toView(record) {
  const source = isPlainObject(record) ? record : {}
  const typeEntry = findConnectionType(source.type)
  const label = typeEntry?.label ?? (typeof source.type === 'string' ? source.type : '')
  const port = Number.isInteger(source.port) && source.port >= 1 && source.port <= 65535 ? source.port : undefined
  // URL 优先于 host / port：有显式 URL 端口时 effectivePort 用它，其次用存储的 port，最后类型默认。
  const effectivePort = portFromUrl(source.url) ?? port ?? typeEntry?.defaultPort
  const password = typeof source.password === 'string' ? source.password : undefined
  const maskedUrl = maskUrl(source.url)
  const view = {
    id: typeof source.id === 'string' ? source.id : '',
    name: typeof source.name === 'string' ? source.name : '',
    type: typeof source.type === 'string' ? source.type : '',
    typeLabel: { zh: label, en: label },
    mode: 'network',
    ...(typeof source.host === 'string' && source.host !== '' ? { host: source.host } : {}),
    ...(port === undefined ? {} : { port }),
    ...(effectivePort === undefined ? {} : { effectivePort }),
    ...(typeof source.username === 'string' && source.username !== '' ? { username: source.username } : {}),
    ...(typeof source.database === 'string' && source.database !== '' ? { database: source.database } : {}),
    ...(typeof source.sslMode === 'string' && source.sslMode !== '' ? { sslMode: source.sslMode } : {}),
    ...(maskedUrl === undefined ? {} : { url: maskedUrl }),
    ...(typeof source.notes === 'string' && source.notes !== '' ? { notes: source.notes } : {}),
    readOnly: source.readOnly === true,
    hasPassword: password !== undefined && password !== '',
    createdAt: typeof source.createdAt === 'string' ? source.createdAt : '',
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : '',
  }
  return view
}

/**
 * 名称的比较键：trim + 小写，用于大小写不敏感的唯一性判断。
 * @param {unknown} name 名称。
 * @returns {string} 比较键。
 */
export function nameKey(name) {
  return typeof name === 'string' ? name.trim().toLowerCase() : ''
}

/**
 * 名称是否已被其它连接占用（大小写不敏感）。
 * @param {string} name 待检查的名称。
 * @param {Array<Record<string, unknown>>} connections 现有记录。
 * @param {string} [exceptId] 忽略的 id（改名时排除自己）。
 * @returns {boolean} 是否重复。
 */
export function isNameTaken(name, connections, exceptId) {
  const key = nameKey(name)
  if (key === '') return false
  return connections.some(entry => (
    isPlainObject(entry)
    && entry.id !== exceptId
    && nameKey(entry.name) === key
  ))
}

/**
 * 名称唯一性断言；冲突时抛 NAME_TAKEN。
 * @param {Array<Record<string, unknown>>} connections 现有记录。
 * @param {string} name 候选名称。
 * @param {string} [exceptId] 忽略的 id。
 */
export function assertNameAvailable(connections, name, exceptId) {
  if (isNameTaken(name, connections, exceptId)) {
    throw new ConnectionError('NAME_TAKEN', `连接名「${name}」已存在（名称不区分大小写）`, 'name')
  }
}

/**
 * 按最大长度裁剪名称，为后缀留出空间。
 * @param {string} base 基础名称。
 * @param {string} suffix 后缀（如 ` 2`）。
 * @returns {string} 裁剪后的名称。
 */
function fitName(base, suffix = '') {
  const room = NAME_MAX - suffix.length
  const head = base.length > room ? base.slice(0, room) : base
  return `${head}${suffix}`
}

/**
 * 复制连接时的默认名称：`${name} 副本`，重名自动追加 ` 2` / ` 3` …
 * @param {string} base 期望名称。
 * @param {Array<Record<string, unknown>>} connections 现有记录。
 * @returns {string} 可用的名称。
 */
export function uniqueCopyName(base, connections) {
  const trimmed = typeof base === 'string' && base.trim() !== '' ? base.trim() : '副本'
  const primary = fitName(trimmed)
  if (!isNameTaken(primary, connections)) return primary
  for (let index = 2; index <= 999; index += 1) {
    const candidate = fitName(trimmed, ` ${index}`)
    if (!isNameTaken(candidate, connections)) return candidate
  }
  throw new ConnectionError('LIMIT_REACHED', '同名副本过多，请换一个名称', 'name')
}

/**
 * 生成一个新的连接 id：`c_` + 10 位 crypto 随机 [a-z0-9]，并避开已有 id。
 * @param {Array<Record<string, unknown>>} [connections] 现有记录。
 * @returns {string} 新 id。
 */
export function createConnectionId(connections = []) {
  const existing = new Set(
    connections
      .filter(entry => isPlainObject(entry) && typeof entry.id === 'string')
      .map(entry => entry.id),
  )
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  for (;;) {
    const bytes = randomBytes(10)
    let id = 'c_'
    for (const byte of bytes) id += alphabet[byte % alphabet.length]
    if (!existing.has(id)) return id
  }
}
