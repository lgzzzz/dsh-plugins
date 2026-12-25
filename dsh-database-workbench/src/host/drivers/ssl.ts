/**
 * TLS 语义辅助：从连接串 query 解析 sslMode、判定「服务器不支持 TLS」类错误。
 *
 * 支持的 query 参数名：`sslmode`（PostgreSQL）、`ssl-mode` / `ssl_mode`（MySQL，取值
 * `DISABLED` / `PREFERRED` / `REQUIRED` / `VERIFY_CA` / `VERIFY_IDENTITY`）、
 * `tls` / `ssl`（布尔式）。取值的映射见 {@link resolveSslModeQuery}。
 *
 * 四种模式在驱动里的落地方式：
 * - `disable`：不加密；
 * - `prefer`：先试 TLS，服务器不支持 TLS 时只回落一次明文（认证 / 证书类错误不回落）；
 *   Redis 例外：prefer 跟随 URL scheme（`redis://` 明文、`rediss://` TLS，未填 URL 视为明文），
 *   避免明文 Redis 对 TLS ClientHello 不回应导致连接挂起到超时；
 * - `require`：加密但不校验证书；
 * - `verify-full`：加密并校验证书链与主机名。
 */

import type { SslMode } from '../../protocol.ts'

/** query 里 true / false 的常见写法。 */
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on', 'required'])
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off', 'disabled'])

/**
 * `ssl-mode` 参数名：MySQL 客户端 / Connector-J 写 `ssl-mode`，PostgreSQL 写 `sslmode`，
 * 中间还有 `ssl_mode` 的写法。比较时忽略大小写与 `-` / `_` 的差异。
 */
const SSL_MODE_KEY_PATTERN = /^ssl[-_]?mode$/i

/** 取值规范化：去空白、小写，`_` 视同 `-`（同时接受 MySQL 的 `VERIFY_IDENTITY` 与 PG 的 `verify-full`）。 */
function normalizeSslModeValue(raw: string): string {
  return raw.trim().toLowerCase().replace(/_/g, '-')
}

/**
 * 把 `ssl-mode` 取值映射到协议里的四档（见文件头）：
 *
 * | 取值（不区分大小写，`_` = `-`） | 语义 | 映射 |
 * | --- | --- | --- |
 * | `DISABLED` / `disable` | 不加密 | `disable` |
 * | `PREFERRED` / `prefer` / `allow` | 能加密就加密，服务器不支持时回落明文 | `prefer` |
 * | `REQUIRED` / `require` | 必须加密，但不校验证书 | `require` |
 * | `VERIFY_CA` / `verify-ca` | 校验证书链 | `verify-full`（更严格：再校验主机名） |
 * | `VERIFY_IDENTITY` / `verify-identity` / `verify-full` | 校验证书链 + 主机名 | `verify-full` |
 *
 * 无法识别时返回 undefined，由调用方决定报错（严格解析）还是忽略（运行期 / 历史数据）。
 */
function parseSslModeValue(raw: string): SslMode | undefined {
  switch (normalizeSslModeValue(raw)) {
    case 'disable':
    case 'disabled':
      return 'disable'
    case 'allow':
    case 'prefer':
    case 'preferred':
      return 'prefer'
    case 'require':
    case 'required':
      return 'require'
    // 协议只有四档：verify-ca 要求校验证书链，映射到更严格的 verify-full（额外校验主机名）。
    case 'verify-ca':
    case 'verify-full':
    case 'verify-identity':
      return 'verify-full'
    default:
      return undefined
  }
}

/** 读 `ssl-mode` 参数：多个别名同时出现时按固定顺序取第一个非空值，保证结果可复现。 */
function readSslModeParam(params: URLSearchParams): { key: string; value: string } | undefined {
  for (const key of ['sslmode', 'ssl-mode', 'ssl_mode', 'sslMode']) {
    const value = params.get(key)
    if (value !== null && value.trim() !== '') return { key, value }
  }
  for (const [key, value] of params) {
    if (SSL_MODE_KEY_PATTERN.test(key) && value.trim() !== '') return { key, value }
  }
  return undefined
}

/** query 里 sslMode 的解析结果：命中取值时给 `mode`，取值不支持（严格模式）时给 `error`。 */
export interface SslModeQueryResult {
  mode?: SslMode
  /** 严格模式下遇到无法识别的取值时的说明（中文，可直接作为 INVALID_INPUT 的 message）。 */
  error?: string
  /** 命中的 query 参数名，便于提示用户改哪一项。 */
  key?: string
}

/**
 * 从连接串 query 解析 sslMode，支持：
 * - `sslmode=`（PostgreSQL 习惯）、`ssl-mode=` / `ssl_mode=`（MySQL 习惯，同一套取值）；
 * - `tls=` / `ssl=`（MySQL / MongoDB 的布尔式写法）。
 *
 * `strict: true` 时，无法识别的 `ssl-mode` / `tls` / `ssl` 取值会返回 `error` 而不是静默忽略；
 * 运行期（endpoint 复用 URL query）与历史数据迁移用宽松模式，避免旧记录直接不可用。
 */
export function resolveSslModeQuery(
  params: URLSearchParams,
  options: { strict?: boolean } = {},
): SslModeQueryResult {
  const sslmode = readSslModeParam(params)
  if (sslmode !== undefined) {
    const mode = parseSslModeValue(sslmode.value)
    if (mode !== undefined) return { mode, key: sslmode.key }
    if (options.strict === true) {
      return {
        key: sslmode.key,
        error: `URL 的 ${sslmode.key}=${sslmode.value} 无法识别；支持 disable / preferred / required / verify-ca / verify-identity`,
      }
    }
  }
  for (const key of ['tls', 'ssl']) {
    const rawValue = params.get(key)
    const raw = (rawValue ?? '').trim().toLowerCase()
    if (raw === '') continue
    if (TRUE_VALUES.has(raw)) return { mode: 'require', key }
    if (FALSE_VALUES.has(raw)) return { mode: 'disable', key }
    if (options.strict === true) {
      return { key, error: `URL 的 ${key}=${rawValue ?? ''} 无法识别；请写成 true / false，或改用 ssl-mode` }
    }
  }
  return {}
}

/**
 * 宽松解析：显式字段（`record.sslMode`）优先于本结果，本结果优先于默认值。
 * query 未给出可识别取值时返回 undefined（运行期与历史数据迁移使用）。
 */
export function sslModeFromQuery(params: URLSearchParams): SslMode | undefined {
  return resolveSslModeQuery(params).mode
}

/** 收集异常链上的 code / name / message，供 TLS 判定使用。 */
function collectErrorFacts(
  error: unknown,
  facts: { codes: string[]; names: string[]; messages: string[] },
  depth: number,
): void {
  if (depth > 3 || typeof error !== 'object' || error === null) return
  const shape = error as {
    code?: unknown
    name?: unknown
    message?: unknown
    cause?: unknown
    errors?: unknown
  }
  if (typeof shape.code === 'string' && shape.code !== '') facts.codes.push(shape.code)
  if (typeof shape.code === 'number') facts.codes.push(String(shape.code))
  if (typeof shape.name === 'string' && shape.name !== '') facts.names.push(shape.name)
  if (typeof shape.message === 'string' && shape.message !== '') facts.messages.push(shape.message)
  collectErrorFacts(shape.cause, facts, depth + 1)
  if (Array.isArray(shape.errors)) {
    for (const item of shape.errors.slice(0, 3)) collectErrorFacts(item, facts, depth + 1)
  }
}

/** 是否是被认证 / 授权拒绝类的错误（这类错误不能触发 TLS → 明文回落）。 */
function isAuthFailure(facts: { codes: string[]; names: string[]; messages: string[] }): boolean {
  const codes = facts.codes.map(code => code.toUpperCase())
  const names = facts.names.map(name => name.toLowerCase())
  const text = facts.messages.join('\n').toLowerCase()
  if (names.some(name => name.includes('mongoauthentication') || name.includes('mongomissingcredentials'))) {
    return true
  }
  if (codes.includes('18') || codes.includes('13')) return true
  if (codes.some(code => ['ER_ACCESS_DENIED_ERROR', 'ER_NOT_SUPPORTED_AUTH_MODE', 'NOAUTH', 'WRONGPASS', 'NOPERM', '28P01', '28000', '1045'].includes(code))) {
    return true
  }
  return /authentication failed|not authorized|access denied|invalid username-password|wrongpass|noauth/.test(text)
}

/**
 * 判定错误是否表示「服务器不支持 TLS」，可安全回落到明文。
 *
 * 认证与授权失败、证书校验失败都不算：那说明 TLS 已经建立或配置本身有问题，
 * 回落只会把真实错误藏起来。
 */
export function isTlsUnsupportedError(error: unknown): boolean {
  const facts = { codes: [] as string[], names: [] as string[], messages: [] as string[] }
  collectErrorFacts(error, facts, 0)
  if (isAuthFailure(facts)) return false
  if (facts.codes.some(code => code.toUpperCase() === 'HANDSHAKE_NO_SSL_SUPPORT')) return true
  const text = facts.messages.join('\n').toLowerCase()
  if (
    text.includes('does not support secure connection')
    || text.includes('does not support ssl')
    || text.includes('does not support tls')
    || text.includes('ssl is not enabled')
    || text.includes('not configured for ssl')
    || text.includes('not configured for tls')
    || text.includes('no ssl support')
  ) {
    return true
  }
  // 明文服务器收到 TLS ClientHello 时的典型 OpenSSL 报错。
  return text.includes('wrong version number')
    || text.includes('unsupported protocol')
    || text.includes('unknown protocol')
    || text.includes('packet length too large')
}
