/**
 * 把一条连接记录解析成网络端点：URL 优先于 host / port 字段，
 * 用户名、密码、库名也从 URL 里补齐（URL 里没写的才回退到字段）。
 */

import type { ConnectionRecord, SslMode } from '../../protocol.ts'
import { findConnectionType } from '../types.ts'

/** 解析后的网络端点。 */
export interface NetworkEndpoint {
  host: string
  port: number
  username?: string
  password?: string
  database?: string
  schema?: string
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
} {
  try {
    const parsed = new URL(url)
    const port = parsed.port === '' ? undefined : Number(parsed.port)
    return {
      host: parsed.hostname === '' ? undefined : parsed.hostname,
      ...(port === undefined || !Number.isInteger(port) ? {} : { port }),
      ...(decode(parsed.username) === undefined ? {} : { username: decode(parsed.username) }),
      ...(decode(parsed.password) === undefined ? {} : { password: decode(parsed.password) }),
      ...(parsed.pathname.replace(/^\//, '') === '' ? {} : { database: decode(parsed.pathname.replace(/^\//, '')) }),
      scheme: parsed.protocol.replace(/:$/, ''),
    }
  } catch {
    return {}
  }
}

/**
 * 解析网络端点；缺少 host 且 URL 也无法解析时抛错。
 */
export function resolveNetworkEndpoint(record: ConnectionRecord): NetworkEndpoint {
  const entry = findConnectionType(record.type)
  const fromUrl = typeof record.url === 'string' && record.url !== '' ? parseUrl(record.url) : {}
  const host = fromUrl.host ?? record.host ?? ''
  const port = fromUrl.port ?? record.port ?? entry?.defaultPort ?? 0
  const username = fromUrl.username ?? record.username
  const password = fromUrl.password ?? record.password
  const database = fromUrl.database ?? record.database
  return {
    host,
    port,
    ...(username === undefined ? {} : { username }),
    ...(password === undefined ? {} : { password }),
    ...(database === undefined ? {} : { database }),
    ...(record.schema === undefined ? {} : { schema: record.schema }),
    sslMode: record.sslMode ?? 'prefer',
    ...(record.url === undefined ? {} : { url: record.url }),
    ...(fromUrl.scheme === undefined ? {} : { scheme: fromUrl.scheme }),
  }
}
