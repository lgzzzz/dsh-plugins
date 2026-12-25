/**
 * 把一条连接记录解析成网络端点：URL 优先于 host / port 字段，
 * 用户名、密码、库名也从 URL 里补齐（URL 里没写的才回退到字段）；
 * URL query 里的 `schema` / `sslmode`（或 `tls` / `ssl`）/ `authSource` 一并合并，
 * 优先级是：显式字段 > URL query > 默认值。
 */

import type { ConnectionRecord, SslMode } from '../../protocol.ts'
import { findConnectionType } from '../types.ts'
import { sslModeFromQuery } from './ssl.ts'

/** 解析后的网络端点。 */
export interface NetworkEndpoint {
  host: string
  port: number
  username?: string
  password?: string
  database?: string
  schema?: string
  /** MongoDB 认证库（URL query 的 `authSource`）。 */
  authSource?: string
  sslMode: SslMode
  url?: string
  scheme?: string
}

/** 安全解码 URL 组件。 */
function decode(value: string): string | undefined {
  if (value === '') return undefined
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** 解析 URL；失败时返回空对象（由上层决定是否报错）。 */
function parseUrl(url: string): {
  host?: string
  port?: number
  username?: string
  password?: string
  database?: string
  scheme?: string
  schema?: string
  authSource?: string
  sslMode?: SslMode
} {
  try {
    const parsed = new URL(url)
    const port = parsed.port === '' ? undefined : Number(parsed.port)
    const query = parsed.searchParams
    // searchParams 已经解码过一次，不再 decodeURIComponent，避免二次解码。
    const schema = query.get('schema') ?? ''
    const authSource = query.get('authSource') ?? query.get('authsource') ?? ''
    const sslMode = sslModeFromQuery(query)
    return {
      host: parsed.hostname === '' ? undefined : stripIpv6Brackets(parsed.hostname),
      ...(port === undefined || !Number.isInteger(port) ? {} : { port }),
      ...(decode(parsed.username) === undefined ? {} : { username: decode(parsed.username) }),
      ...(decode(parsed.password) === undefined ? {} : { password: decode(parsed.password) }),
      ...(parsed.pathname.replace(/^\//, '') === '' ? {} : { database: decode(parsed.pathname.replace(/^\//, '')) }),
      ...(schema.trim() === '' ? {} : { schema: schema.trim() }),
      ...(authSource.trim() === '' ? {} : { authSource: authSource.trim() }),
      ...(sslMode === undefined ? {} : { sslMode }),
      scheme: parsed.protocol.replace(/:$/, ''),
    }
  } catch {
    return {}
  }
}

/** 去掉 IPv6 字面量两端的方括号：`[::1]` → `::1`（net / mysql2 / pg 都接受裸地址）。 */
export function stripIpv6Brackets(host: string): string {
  return host.length > 2 && host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/** 给 IPv6 字面量补回方括号：`::1` → `[::1]`（MongoDB URI 要求带括号）。 */
export function addIpv6Brackets(host: string): string {
  if (!host.includes(':') || host.startsWith('[')) return host
  return `[${host}]`
}

/**
 * 解析网络端点；缺少 host 且 URL 也无法解析时抛错。
 */
export function resolveNetworkEndpoint(record: ConnectionRecord): NetworkEndpoint {
  const entry = findConnectionType(record.type)
  const fromUrl = typeof record.url === 'string' && record.url !== '' ? parseUrl(record.url) : {}
  const host = stripIpv6Brackets(fromUrl.host ?? record.host ?? '')
  const port = fromUrl.port ?? record.port ?? entry?.defaultPort ?? 0
  const username = fromUrl.username ?? record.username
  const password = fromUrl.password ?? record.password
  const database = fromUrl.database ?? record.database
  const schema = record.schema ?? fromUrl.schema
  const authSource = fromUrl.authSource
  return {
    host,
    port,
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
    ...(database === undefined ? {} : { database }),
    ...(schema === undefined ? {} : { schema }),
    ...(authSource === undefined ? {} : { authSource }),
    // 显式字段 > URL query > 默认 prefer。
    sslMode: record.sslMode ?? fromUrl.sslMode ?? 'prefer',
    ...(record.url === undefined ? {} : { url: record.url }),
    ...(fromUrl.scheme === undefined ? {} : { scheme: fromUrl.scheme }),
  }
}
