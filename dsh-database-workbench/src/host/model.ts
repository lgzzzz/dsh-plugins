/**
 * 连接记录的校验、规范化、脱敏视图与旧记录迁移。
 *
 * - `normalizeCreateInput` / `normalizePatchInput` 是严格校验，供 create / update 使用；
 * - `normalizeStored` 是宽松迁移，只补默认值，不因为历史脏数据让整份状态失效；
 * - `toView` 永远删除 `password`，URL 的 userinfo 与敏感 query 参数替换成 `***`。
 */

import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import type {
  ConnectionColor,
  ConnectionRecord,
  ConnectionView,
  DbType,
  SslMode,
} from '../protocol.ts'
import { DbError } from './errors.ts'
import { resolveSslModeQuery, sslModeFromQuery } from './drivers/ssl.ts'
import {
  CONNECTION_COLORS,
  DEFAULT_SSL_MODE,
  SSL_MODES,
  findConnectionType,
  isSupportedType,
  typeLabel,
  type TypeDefinition,
} from './types.ts'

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
/** schema 最大长度。 */
export const SCHEMA_MAX = 128
/** URL 最大长度。 */
export const URL_MAX = 2048
/** 备注最大长度。 */
export const NOTES_MAX = 2000
/** Redis 允许的库编号上限（含）。 */
export const REDIS_MAX_DATABASE = 15
/** id 形如 `c_` + 10 位 [a-z0-9]。 */
export const ID_PATTERN = /^c_[a-z0-9]{10}$/

/** 是否为普通对象（不含数组、null）。 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 可选字符串字段：去首尾空白、空串视为未提供、超长报错。 */
function optionalText(value: unknown, label: string, max: number, field: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new DbError('INVALID_INPUT', `${label}必须是字符串`, { field })
  }
  const text = value.trim()
  if (text === '') return undefined
  if (text.length > max) {
    throw new DbError('INVALID_INPUT', `${label}不能超过 ${max} 个字符`, { field })
  }
  return text
}

/** 连接名：必填、trim 后 1–80 字符。 */
export function normalizeName(value: unknown): string {
  if (typeof value !== 'string') {
    throw new DbError('INVALID_INPUT', `连接名必须是 1–${NAME_MAX} 个字符的字符串`, { field: 'name' })
  }
  const name = value.trim()
  if (name === '') throw new DbError('INVALID_INPUT', '连接名不能为空', { field: 'name' })
  if (name.length > NAME_MAX) {
    throw new DbError('INVALID_INPUT', `连接名不能超过 ${NAME_MAX} 个字符`, { field: 'name' })
  }
  if (/[\u0000-\u001f\u007f]/.test(name)) {
    throw new DbError('INVALID_INPUT', '连接名不能包含控制字符', { field: 'name' })
  }
  return name
}

/** 连接类型：必须是五种受支持类型之一。 */
export function requireType(value: unknown): TypeDefinition {
  const key = typeof value === 'string' ? value.trim() : undefined
  const entry = findConnectionType(key)
  if (entry === undefined) {
    const shown = typeof value === 'string' && value.trim() !== '' ? `「${value}」` : ''
    throw new DbError(
      'UNKNOWN_TYPE',
      `不支持的连接类型${shown}；只支持 mysql / postgres / sqlite / mongodb / redis`,
      { field: 'type' },
    )
  }
  return entry
}

/** 端口：1–65535 的整数；空值返回 undefined。 */
function normalizePort(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const number = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : Number.NaN
  if (!Number.isInteger(number) || number < 1 || number > 65535) {
    throw new DbError('INVALID_INPUT', '端口必须是 1–65535 的整数', { field: 'port' })
  }
  return number
}

/** sslMode：四选一；空值返回 undefined（由调用方补默认值）。 */
function normalizeSslMode(value: unknown): SslMode | undefined {
  if (value === undefined || value === null) return undefined
  const mode = typeof value === 'string' ? value.trim() : ''
  if (!SSL_MODES.includes(mode as SslMode)) {
    throw new DbError('INVALID_INPUT', `sslMode 只能是 ${SSL_MODES.join(' / ')}`, { field: 'sslMode' })
  }
  return mode as SslMode
}

/**
 * 缺省 sslMode 时从 URL query 推断，保证「记录字段权威」且与驱动实际生效值一致：
 * 显式字段 > URL 的 `sslmode` / `tls` / `ssl` > 默认 `prefer`。
 * 解析语义与驱动共用 {@link sslModeFromQuery}（例如 `verify-ca` 按更严格的 verify-full 处理）。
 */
function sslModeFromUrl(url: string | undefined): SslMode | undefined {
  if (url === undefined) return undefined
  try {
    return sslModeFromQuery(new URL(url).searchParams)
  } catch {
    // URL 形状已在 normalizeUrlText 校验；这里只防御无法解析的极端输入。
    return undefined
  }
}

/**
 * 严格版 {@link sslModeFromUrl}：供新建 / 修改使用。
 *
 * URL 的 `ssl-mode` 取值写错时（例如拼成 `verifyidentify`）必须报错，
 * 否则「要求校验证书」会被静默降级成默认的 prefer，属于安全相关的静默忽略。
 * 历史记录迁移仍走宽松版，不因为旧数据让整份配置失效。
 */
function strictSslModeFromUrl(url: string | undefined): SslMode | undefined {
  if (url === undefined) return undefined
  let params: URLSearchParams
  try {
    params = new URL(url).searchParams
  } catch {
    return undefined
  }
  const resolved = resolveSslModeQuery(params, { strict: true })
  if (resolved.error !== undefined) {
    throw new DbError('INVALID_INPUT', resolved.error, { field: 'url' })
  }
  return resolved.mode
}

/** database 的通用校验（长度、类型）；Redis 的库编号范围在合并类型后再查。 */
function normalizeDatabaseText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  let text = value
  if (typeof text === 'number') {
    if (!Number.isInteger(text) || text < 0) {
      throw new DbError('INVALID_INPUT', 'database 必须是字符串或非负整数', { field: 'database' })
    }
    text = String(text)
  }
  if (typeof text !== 'string') {
    throw new DbError('INVALID_INPUT', 'database 必须是字符串', { field: 'database' })
  }
  const database = text.trim()
  if (database === '') return undefined
  if (database.length > DATABASE_MAX) {
    throw new DbError('INVALID_INPUT', `database 不能超过 ${DATABASE_MAX} 个字符`, { field: 'database' })
  }
  return database
}

/** 合并类型之后的 database 语义校验：Redis 必须是 0–15 的库编号整数串。 */
function assertDatabaseForType(database: string | undefined, typeKey: string): void {
  if (database === undefined || typeKey !== 'redis') return
  if (!/^(0|[1-9][0-9]?)$/.test(database) || Number(database) > REDIS_MAX_DATABASE) {
    throw new DbError(
      'INVALID_INPUT',
      `Redis 的 database 必须是 0–${REDIS_MAX_DATABASE} 的整数（库编号）`,
      { field: 'database' },
    )
  }
}

/** password：保留原样（不 trim），只校验类型与长度；空串表示「没有密码」。 */
function normalizePassword(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new DbError('INVALID_INPUT', '密码必须是字符串', { field: 'password' })
  }
  if (value.length > PASSWORD_MAX) {
    throw new DbError('INVALID_INPUT', `密码不能超过 ${PASSWORD_MAX} 个字符`, { field: 'password' })
  }
  return value === '' ? undefined : value
}

/** URL 的通用校验：长度与 `scheme://` 形状；scheme 与类型的匹配在合并类型后再查。 */
function normalizeUrlText(value: unknown): string | undefined {
  const url = optionalText(value, 'URL', URL_MAX, 'url')
  if (url === undefined) return undefined
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) {
    throw new DbError('INVALID_INPUT', 'URL 必须形如 scheme://host…，例如 mysql://localhost:3306/db', { field: 'url' })
  }
  return url
}

/** URL 的 scheme 必须属于该类型（大小写不敏感）。 */
function assertUrlScheme(url: string | undefined, entry: TypeDefinition): void {
  if (url === undefined) return
  const scheme = `${url.slice(0, url.indexOf('://') + 3).toLowerCase()}`
  if (!entry.urlSchemes.includes(scheme)) {
    throw new DbError('INVALID_INPUT', `URL 的 scheme 必须是 ${entry.urlSchemes.join(' 或 ')}`, { field: 'url' })
  }
}

/** 布尔字段；空值返回 undefined。 */
function normalizeBoolean(value: unknown, field: string, label: string): boolean | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') {
    throw new DbError('INVALID_INPUT', `${label}必须是布尔值`, { field })
  }
  return value
}

/** 颜色标记；空值返回 undefined。 */
function normalizeColor(value: unknown): ConnectionColor | undefined {
  if (value === undefined || value === null) return undefined
  const color = typeof value === 'string' ? value.trim() : ''
  if (!CONNECTION_COLORS.includes(color as ConnectionColor)) {
    throw new DbError('INVALID_INPUT', `color 只能是 ${CONNECTION_COLORS.join(' / ')}`, { field: 'color' })
  }
  return color as ConnectionColor
}

/** 展开 `~` 并解析成绝对路径（SQLite 文件）。 */
export function resolveSqlitePath(value: string): string {
  let path = value
  if (path === '~') path = homedir()
  else if (path.startsWith('~/') || path.startsWith('~\\')) path = resolve(homedir(), path.slice(2))
  return isAbsolute(path) ? path : resolve(process.cwd(), path)
}

/** 严格校验后的连接业务字段（不含 id / 时间戳）。 */
export interface NormalizedProfile {
  name: string
  type: DbType
  host?: string
  port?: number
  username?: string
  password?: string
  database?: string
  schema?: string
  sslMode?: SslMode
  url?: string
  notes?: string
  allowWrites: boolean
  color: ConnectionColor
}

/**
 * 完整校验并规范化一条连接（create 与 update 合并后的候选都走这里）。
 * 类型不适用的字段显式传入时报错，避免静默丢字段。
 */
export function normalizeComplete(record: unknown): NormalizedProfile {
  if (!isPlainObject(record)) {
    throw new DbError('INVALID_INPUT', '连接参数必须是对象')
  }
  const name = normalizeName(record.name)
  const entry = requireType(record.type)
  const file = entry.mode === 'file'

  if (file && record.port !== undefined && record.port !== null && record.port !== '') {
    throw new DbError('INVALID_INPUT', 'SQLite 连接不使用端口', { field: 'port' })
  }
  if (file && record.username !== undefined && record.username !== null && record.username !== '') {
    throw new DbError('INVALID_INPUT', 'SQLite 连接不使用用户名', { field: 'username' })
  }
  if (file && record.password !== undefined && record.password !== null && record.password !== '') {
    throw new DbError('INVALID_INPUT', 'SQLite 连接不使用密码', { field: 'password' })
  }
  if (file && record.database !== undefined && record.database !== null && record.database !== '') {
    throw new DbError('INVALID_INPUT', 'SQLite 连接不使用 database 字段', { field: 'database' })
  }
  if (file && record.url !== undefined && record.url !== null && record.url !== '') {
    throw new DbError('INVALID_INPUT', 'SQLite 连接不使用 URL，请填写文件路径', { field: 'url' })
  }
  if (file && record.sslMode !== undefined && record.sslMode !== null && record.sslMode !== '') {
    throw new DbError('INVALID_INPUT', 'SQLite 连接不使用 sslMode', { field: 'sslMode' })
  }
  if (!entry.fields.schema && record.schema !== undefined && record.schema !== null && record.schema !== '') {
    throw new DbError('INVALID_INPUT', `${entry.label} 连接不使用 schema 字段`, { field: 'schema' })
  }

  const rawHost = optionalText(record.host, file ? '文件路径' : '主机', file ? 4096 : HOST_MAX, 'host')
  const host = rawHost === undefined ? undefined : file ? resolveSqlitePath(rawHost) : rawHost
  const url = normalizeUrlText(record.url)
  assertUrlScheme(url, entry)
  if (host === undefined && url === undefined) {
    throw new DbError('INVALID_INPUT', '主机（host）与连接 URL（url）至少填一个', { field: 'host' })
  }
  const port = file ? undefined : (normalizePort(record.port) ?? entry.defaultPort)
  const username = file ? undefined : optionalText(record.username, '用户名', USERNAME_MAX, 'username')
  const password = file ? undefined : normalizePassword(record.password)
  const database = file ? undefined : normalizeDatabaseText(record.database)
  assertDatabaseForType(database, entry.key)
  const schema = file ? undefined : optionalText(record.schema, 'schema', SCHEMA_MAX, 'schema')
  const explicitSslMode = file ? undefined : normalizeSslMode(record.sslMode)
  // 显式 sslMode 优先，但 URL 里的 ssl / tls 取值照样要校验：非法值不能因为旁边有显式字段
  // 就被静默忽略（README 承诺新建 / 修改报 INVALID_INPUT；无显式字段的历史记录在下次保存时被拒）。
  const urlSslMode = file ? undefined : strictSslModeFromUrl(url)
  const sslMode = file ? undefined : (explicitSslMode ?? urlSslMode ?? DEFAULT_SSL_MODE)
  const notes = optionalText(record.notes, '备注', NOTES_MAX, 'notes')
  const allowWrites = normalizeBoolean(record.allowWrites, 'allowWrites', 'allowWrites') ?? false
  const color = normalizeColor(record.color) ?? 'default'

  return {
    name,
    type: entry.key,
    ...(host === undefined ? {} : { host }),
    ...(port === undefined ? {} : { port }),
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
    ...(database === undefined ? {} : { database }),
    ...(schema === undefined ? {} : { schema }),
    ...(sslMode === undefined ? {} : { sslMode }),
    ...(url === undefined ? {} : { url }),
    ...(notes === undefined ? {} : { notes }),
    allowWrites,
    color,
  }
}

/** 新建时的校验与规范化。 */
export function normalizeCreateInput(profile: unknown): NormalizedProfile {
  return normalizeComplete(profile)
}

/**
 * 修改时的增量校验：只处理显式出现的字段。
 * - 省略的字段不出现在返回值里，表示不改；
 * - 空串 / null 规范化成 undefined，由 service 从合并后的记录里删除该字段（即清除）；
 * - `password: ''` 表示清除密码；
 * - 旧的 `readOnly: true` 迁移为 `allowWrites: false`，`readOnly: false` 不改写入开关。
 */
export function normalizePatchInput(patch: unknown): Record<string, unknown> {
  if (!isPlainObject(patch)) {
    throw new DbError('INVALID_INPUT', 'patch 必须是对象')
  }
  const normalized: Record<string, unknown> = {}
  if (Object.hasOwn(patch, 'name')) normalized.name = normalizeName(patch.name)
  if (Object.hasOwn(patch, 'type')) normalized.type = requireType(patch.type).key
  if (Object.hasOwn(patch, 'host')) {
    normalized.host = optionalText(patch.host, '主机', 4096, 'host')
  }
  if (Object.hasOwn(patch, 'port')) normalized.port = normalizePort(patch.port)
  if (Object.hasOwn(patch, 'username')) {
    normalized.username = optionalText(patch.username, '用户名', USERNAME_MAX, 'username')
  }
  if (Object.hasOwn(patch, 'password')) normalized.password = normalizePassword(patch.password)
  if (Object.hasOwn(patch, 'database')) normalized.database = normalizeDatabaseText(patch.database)
  if (Object.hasOwn(patch, 'schema')) {
    normalized.schema = optionalText(patch.schema, 'schema', SCHEMA_MAX, 'schema')
  }
  if (Object.hasOwn(patch, 'sslMode')) normalized.sslMode = normalizeSslMode(patch.sslMode)
  if (Object.hasOwn(patch, 'url')) normalized.url = normalizeUrlText(patch.url)
  if (Object.hasOwn(patch, 'notes')) normalized.notes = optionalText(patch.notes, '备注', NOTES_MAX, 'notes')
  if (Object.hasOwn(patch, 'allowWrites')) {
    normalized.allowWrites = normalizeBoolean(patch.allowWrites, 'allowWrites', 'allowWrites')
  }
  if (Object.hasOwn(patch, 'color')) normalized.color = normalizeColor(patch.color)
  if (Object.hasOwn(patch, 'readOnly')) {
    const readOnly = normalizeBoolean(patch.readOnly, 'readOnly', 'readOnly')
    if (readOnly === true && normalized.allowWrites === undefined) normalized.allowWrites = false
  }
  return normalized
}

/** 把规范化后的增量合并到现有记录上；值为 undefined 的显式字段被删除。 */
export function mergePatch(
  existing: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing }
  for (const key of Object.keys(patch)) {
    if (patch[key] === undefined) delete merged[key]
    else merged[key] = patch[key]
  }
  return merged
}

/**
 * 宽松迁移一条落盘记录：补默认值、丢弃旧 `readOnly`，不因历史脏数据抛错。
 * 类型不受支持时保留原字段（`supported:false` 在视图里体现）。
 */
export function normalizeStored(record: unknown): ConnectionRecord {
  const source = isPlainObject(record) ? record : {}
  const rawType = typeof source.type === 'string' ? source.type : ''
  const supported = isSupportedType(rawType)
  const entry = supported ? findConnectionType(rawType) : undefined
  const file = entry?.mode === 'file'
  const readString = (key: string): string | undefined => (
    typeof source[key] === 'string' && source[key] !== '' ? source[key] : undefined
  )
  const port = typeof source.port === 'number' && Number.isInteger(source.port) && source.port >= 1 && source.port <= 65535
    ? source.port
    : entry?.defaultPort
  const url = readString('url')
  const sslMode = typeof source.sslMode === 'string' && SSL_MODES.includes(source.sslMode as SslMode)
    ? source.sslMode as SslMode
    : file ? undefined : (sslModeFromUrl(url) ?? DEFAULT_SSL_MODE)
  const color = typeof source.color === 'string' && CONNECTION_COLORS.includes(source.color as ConnectionColor)
    ? source.color as ConnectionColor
    : 'default'
  const createdAt = typeof source.createdAt === 'string' && source.createdAt !== ''
    ? source.createdAt
    : new Date(0).toISOString()
  const updatedAt = typeof source.updatedAt === 'string' && source.updatedAt !== ''
    ? source.updatedAt
    : createdAt
  return {
    id: typeof source.id === 'string' ? source.id : '',
    name: typeof source.name === 'string' && source.name.trim() !== '' ? source.name.trim() : '未命名连接',
    type: rawType,
    ...(readString('host') === undefined ? {} : { host: readString('host') }),
    ...(port === undefined ? {} : { port }),
    ...(readString('username') === undefined ? {} : { username: readString('username') }),
    ...(readString('password') === undefined ? {} : { password: readString('password') }),
    ...(readString('database') === undefined ? {} : { database: readString('database') }),
    ...(readString('schema') === undefined ? {} : { schema: readString('schema') }),
    ...(sslMode === undefined ? {} : { sslMode }),
    ...(url === undefined ? {} : { url }),
    ...(readString('notes') === undefined ? {} : { notes: readString('notes') }),
    allowWrites: source.allowWrites === true,
    color,
    createdAt,
    updatedAt,
  }
}

/**
 * URL query 中可能携带凭据的参数名（比较前规范化为小写、去掉非字母数字）。
 * `tlsCertificateKeyFilePassword`、`client_secret` 之类由规则的后缀 / 包含判断覆盖。
 */
const SENSITIVE_URL_QUERY_KEYS: ReadonlySet<string> = new Set([
  'password',
  'pass',
  'passwd',
  'pwd',
  'auth',
  'authorization',
  'token',
  'secret',
  'apikey',
  'accesskey',
  'tlscertificatekeyfilepassword',
])

/** query 参数名是否敏感；键名先解码，再做大小写与分隔符无关的匹配。 */
function isSensitiveUrlQueryKey(rawKey: string): boolean {
  let key = rawKey
  try {
    key = decodeURIComponent(rawKey)
  } catch {
    // 非法百分号编码：保留原串继续判断，不能让脱敏因为坏字符失效。
  }
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (normalized === '') return false
  return SENSITIVE_URL_QUERY_KEYS.has(normalized)
    || normalized.includes('password')
    || normalized.includes('secret')
    || normalized.endsWith('token')
    || normalized.endsWith('apikey')
}

/** 把 query 中非空的敏感参数值替换成 `***`，其余参数保持原样。 */
function maskUrlQuery(query: string): string {
  return query.split('&').map(part => {
    const equals = part.indexOf('=')
    if (equals <= 0) return part
    const key = part.slice(0, equals)
    const value = part.slice(equals + 1)
    if (value === '' || !isSensitiveUrlQueryKey(key)) return part
    return `${key}=***`
  }).join('&')
}

/** 脱敏 `userinfo` 之后的文本：query 参数照旧处理，fragment 原样保留。 */
function maskUrlQueryAndFragment(text: string): string {
  const fragmentIndex = text.indexOf('#')
  const beforeFragment = fragmentIndex === -1 ? text : text.slice(0, fragmentIndex)
  const fragment = fragmentIndex === -1 ? '' : text.slice(fragmentIndex)
  const queryIndex = beforeFragment.indexOf('?')
  if (queryIndex === -1) return `${beforeFragment}${fragment}`
  return `${beforeFragment.slice(0, queryIndex)}?${maskUrlQuery(beforeFragment.slice(queryIndex + 1))}${fragment}`
}

/** `scheme://` 前缀与其后的全部文本。 */
const URL_SCHEME_PREFIX = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([\s\S]*)$/

/** userinfo 定位结果。 */
interface UrlUserinfoSplit {
  /** `scheme://` 前缀（原样保留）。 */
  prefix: string
  /** 凭据段；`undefined` 表示没有 userinfo。 */
  userinfo: string | undefined
  /** userinfo 之后可原样返回的地址 / path / query / fragment。 */
  rest: string
  /** `rest` 是否含有地址（区分 `u:p@host` 与缺 host 的 `u:p#frag`）。 */
  hasAddress: boolean
}

/** 解析 URL；形状非法（密码里有未编码的 `#` / `?` / `@` 等）时返回 undefined。 */
function tryParseUrl(url: string): URL | undefined {
  try {
    return new URL(url)
  } catch {
    return undefined
  }
}

/**
 * 定位 URL 的 userinfo 段。
 *
 * 关键点：先找 `scheme://` 之后的 `@`，而不是先按 `?` / `#` 切串。密码里未编码的
 * `#` / `?` 会让「先切 query / fragment」的做法把 `@` 留在地址段之外，随后
 * `scheme://userinfo@` 正则匹配不到，整条凭据就漏遮了（P1-3）。
 *
 * 判定顺序：
 * 1. URL 可解析：只有 authority 段（首个 `/` / `?` / `#` 之前）里的 `@` 才是分隔符；
 *    多个 `@` 时取 authority 段里**最后一个**（RFC 3986 里 `@` 只能以 `%40` 出现）；
 * 2. URL 不可解析：没有可信的 authority 边界，取整串**最后一个** `@`，宁可多遮；
 * 3. 完全没有 `@`：没有 userinfo 语法；若串形如 `u:pass`（缺 host 的畸形凭据）则整段遮掉。
 */
function splitUrlUserinfo(url: string): UrlUserinfoSplit | undefined {
  const matched = URL_SCHEME_PREFIX.exec(url)
  if (matched === null) return undefined
  const prefix = matched[1] ?? ''
  const rest = matched[2] ?? ''
  const parsed = tryParseUrl(url)
  if (parsed !== undefined) {
    const authorityEnd = rest.search(/[/?#]/)
    const limit = authorityEnd === -1 ? rest.length : authorityEnd
    if (limit === 0) return { prefix, userinfo: undefined, rest, hasAddress: true }
    const at = rest.lastIndexOf('@', limit - 1)
    if (at === -1) return { prefix, userinfo: undefined, rest, hasAddress: true }
    return { prefix, userinfo: rest.slice(0, at), rest: rest.slice(at + 1), hasAddress: true }
  }
  const at = rest.lastIndexOf('@')
  if (at !== -1) {
    return { prefix, userinfo: rest.slice(0, at), rest: rest.slice(at + 1), hasAddress: true }
  }
  if (looksLikeBareUserinfo(rest)) {
    return { prefix, userinfo: rest, rest: '', hasAddress: false }
  }
  return { prefix, userinfo: undefined, rest, hasAddress: true }
}

/**
 * 「缺 host 的畸形凭据」判断：`u:pass` / `u:pass#frag` 这类没有 `@` 的串。
 * `host:3306`（端口是纯数字）不算，避免把正常地址误当凭据整段遮掉。
 */
function looksLikeBareUserinfo(rest: string): boolean {
  const end = rest.search(/[/?#]/)
  const head = end === -1 ? rest : rest.slice(0, end)
  const colon = head.indexOf(':')
  if (colon <= 0) return false
  const after = head.slice(colon + 1)
  return after !== '' && !/^\d+$/.test(after)
}

/** URL 的 userinfo 脱敏：`scheme://user:pass@host` → `scheme://***:***@host`。 */
export function maskUrl(url: unknown): string | undefined {
  if (typeof url !== 'string' || url === '') return undefined
  const split = splitUrlUserinfo(url)
  if (split === undefined) return maskUrlQueryAndFragment(url)
  if (split.userinfo !== undefined) {
    const tail = split.hasAddress ? `@${maskUrlQueryAndFragment(split.rest)}` : ''
    return `${split.prefix}***:***${tail}`
  }
  return `${split.prefix}${maskUrlQueryAndFragment(split.rest)}`
}

/** `?query` 里是否存在非空的敏感参数。 */
function urlQueryHasPassword(rest: string): boolean {
  const fragmentIndex = rest.indexOf('#')
  const beforeFragment = fragmentIndex === -1 ? rest : rest.slice(0, fragmentIndex)
  const queryIndex = beforeFragment.indexOf('?')
  if (queryIndex === -1) return false
  for (const part of beforeFragment.slice(queryIndex + 1).split('&')) {
    const equals = part.indexOf('=')
    if (equals <= 0) continue
    if (part.slice(equals + 1) !== '' && isSensitiveUrlQueryKey(part.slice(0, equals))) return true
  }
  return false
}

/**
 * URL 是否携带凭据：userinfo 里的密码段，或任一非空的敏感 query 参数。
 * 只有用户名（`scheme://user@host`）不算密码；userinfo 的定位方式与 {@link maskUrl} 完全一致。
 */
export function urlHasPassword(url: unknown): boolean {
  if (typeof url !== 'string' || url === '') return false
  const split = splitUrlUserinfo(url)
  if (split === undefined) return urlQueryHasPassword(url)
  if (split.userinfo !== undefined) {
    const colon = split.userinfo.indexOf(':')
    if (colon !== -1 && split.userinfo.slice(colon + 1) !== '') return true
  }
  return urlQueryHasPassword(split.rest)
}

/** 从 URL 里读端口；解析失败或无端口返回 undefined。 */
function portFromUrl(url: unknown): number | undefined {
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

/** 从 URL 里读主机名；解析失败返回 undefined。 */
function hostFromUrl(url: unknown): string | undefined {
  if (typeof url !== 'string' || url === '') return undefined
  try {
    const host = new URL(url).hostname
    return host === '' ? undefined : host
  } catch {
    return undefined
  }
}

/** 连接的外部地址展示：SQLite 为文件路径，网络类型为 host:port。 */
export function resolveEndpoint(record: Pick<ConnectionRecord, 'type' | 'host' | 'port' | 'url'>): string {
  const entry = findConnectionType(record.type)
  if (entry?.mode === 'file') return record.host ?? ''
  const host = record.host ?? hostFromUrl(record.url) ?? ''
  const port = portFromUrl(record.url) ?? record.port ?? entry?.defaultPort
  return host === '' ? '' : port === undefined ? host : `${host}:${port}`
}

/**
 * SQLite 连接是否指向一个**已经存在**的文件（E-13）。
 *
 * 只做存在性判断，不做限制、不读内容：存量库是常见用法（工具本来就该能打开已有库），
 * 但「连到了其他应用的数据文件」必须可见——视图里标记 `externalFile`，
 * 保存时由 connections 业务层记一条日志。相对路径按宿主 cwd 解析（`resolveSqlitePath`），
 * 这里拿到的是规范化后的绝对路径。
 */
export function isExternalSqliteFile(record: Pick<ConnectionRecord, 'type' | 'host'>): boolean {
  if (record.type !== 'sqlite') return false
  if (typeof record.host !== 'string' || record.host === '') return false
  try {
    return existsSync(record.host)
  } catch {
    // 无权限 / 路径非法时不标记，避免因为一次 stat 失败影响整个列表渲染。
    return false
  }
}

/** 对外视图（脱敏）：删除 password，补 hasPassword / typeLabel / kind / endpoint。 */
export function toView(record: ConnectionRecord): ConnectionView {
  const entry = findConnectionType(record.type)
  const label = typeLabel(record.type)
  const maskedUrl = maskUrl(record.url)
  const hasPassword = (typeof record.password === 'string' && record.password !== '')
    || urlHasPassword(record.url)
  const externalFile = isExternalSqliteFile(record)
  return {
    id: record.id,
    name: record.name,
    type: record.type,
    supported: entry !== undefined,
    typeLabel: label,
    kind: entry?.kind ?? 'unsupported',
    ...(record.host === undefined ? {} : { host: record.host }),
    ...(record.port === undefined ? {} : { port: record.port }),
    ...(record.username === undefined ? {} : { username: record.username }),
    hasPassword,
    ...(record.database === undefined ? {} : { database: record.database }),
    ...(record.schema === undefined ? {} : { schema: record.schema }),
    ...(record.sslMode === undefined ? {} : { sslMode: record.sslMode }),
    ...(maskedUrl === undefined ? {} : { url: maskedUrl }),
    ...(record.notes === undefined ? {} : { notes: record.notes }),
    allowWrites: record.allowWrites === true,
    color: record.color,
    endpoint: resolveEndpoint(record),
    ...(externalFile ? { externalFile: true } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

/** 名称的比较键：trim + 小写，用于大小写不敏感的唯一性判断。 */
export function nameKey(name: unknown): string {
  return typeof name === 'string' ? name.trim().toLowerCase() : ''
}

/** 名称是否已被其它连接占用（大小写不敏感）。 */
export function isNameTaken(
  name: string,
  connections: readonly ConnectionRecord[],
  exceptId?: string,
): boolean {
  const key = nameKey(name)
  if (key === '') return false
  return connections.some(entry => entry.id !== exceptId && nameKey(entry.name) === key)
}

/** 名称唯一性断言；冲突时抛 NAME_TAKEN。 */
export function assertNameAvailable(
  connections: readonly ConnectionRecord[],
  name: string,
  exceptId?: string,
): void {
  if (isNameTaken(name, connections, exceptId)) {
    throw new DbError('NAME_TAKEN', `连接名「${name}」已存在（名称不区分大小写）`, { field: 'name' })
  }
}

/** 按最大长度裁剪名称，为后缀留出空间。 */
function fitName(base: string, suffix = ''): string {
  const room = NAME_MAX - suffix.length
  const head = base.length > room ? base.slice(0, room) : base
  return `${head}${suffix}`
}

/** 复制连接时的默认名称：`${name} 副本`，重名自动追加 ` 2` / ` 3` … */
export function uniqueCopyName(base: string, connections: readonly ConnectionRecord[]): string {
  const trimmed = typeof base === 'string' && base.trim() !== '' ? base.trim() : '副本'
  const primary = fitName(trimmed)
  if (!isNameTaken(primary, connections)) return primary
  for (let index = 2; index <= 999; index += 1) {
    const candidate = fitName(trimmed, ` ${index}`)
    if (!isNameTaken(candidate, connections)) return candidate
  }
  throw new DbError('LIMIT_REACHED', '同名副本过多，请换一个名称', { field: 'name' })
}

/** 生成一个新的连接 id：`c_` + 10 位 crypto 随机 [a-z0-9]，并避开已有 id。 */
export function createConnectionId(connections: readonly ConnectionRecord[] = []): string {
  const existing = new Set(connections.map(entry => entry.id))
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  for (;;) {
    const bytes = randomBytes(10)
    let id = 'c_'
    for (const byte of bytes) id += alphabet[byte % alphabet.length]
    if (!existing.has(id)) return id
  }
}
