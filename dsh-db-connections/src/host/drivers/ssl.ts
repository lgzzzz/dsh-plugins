/**
 * TLS 语义辅助：从连接串 query 解析 sslMode、判定「服务器不支持 TLS」类错误。
 *
 * 四种模式在驱动里的落地方式：
 * - `disable`：不加密；
 * - `prefer`：先试 TLS，服务器不支持 TLS 时只回落一次明文（认证 / 证书类错误不回落）；
 * - `require`：加密但不校验证书；
 * - `verify-full`：加密并校验证书链与主机名。
 */

import type { SslMode } from '../../protocol.ts'

/** query 里 true / false 的常见写法。 */
const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on', 'required'])
const FALSE_VALUES = new Set(['0', 'false', 'no', 'off', 'disabled'])

/**
 * 从连接串 query 解析 sslMode。
 *
 * 支持 `sslmode=`（PostgreSQL 习惯）、`tls=` / `ssl=`（MySQL / MongoDB 习惯）。
 * 显式字段（`record.sslMode`）优先于本结果，本结果优先于默认值。
 * @param params URL 的 query。
 * @returns 解析出的模式；query 未给出有效值时返回 undefined。
 */
export function sslModeFromQuery(params: URLSearchParams): SslMode | undefined {
  const sslmode = (params.get('sslmode') ?? '').trim().toLowerCase()
  if (sslmode !== '') {
    switch (sslmode) {
      case 'disable':
        return 'disable'
      case 'allow':
      case 'prefer':
        return 'prefer'
      case 'require':
        return 'require'
      // 协议只有四档：verify-ca 要求校验证书链，映射到更严格的 verify-full（额外校验主机名）。
      case 'verify-ca':
      case 'verify-full':
        return 'verify-full'
      default:
        return undefined
    }
  }
  for (const key of ['tls', 'ssl']) {
    const raw = (params.get(key) ?? '').trim().toLowerCase()
    if (raw === '') continue
    if (TRUE_VALUES.has(raw)) return 'require'
    if (FALSE_VALUES.has(raw)) return 'disable'
  }
  return undefined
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
 * @param error 连接 / 握手阶段抛出的异常。
 * @returns 可以尝试一次明文连接时为 true。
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
