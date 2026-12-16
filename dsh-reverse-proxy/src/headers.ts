/**
 * 请求 / 响应头改写。
 *
 * 代理把上游当成「同一站点」：Host 改写为上游 authority（DSH 用 Host 做浏览器信任检查，
 * 并把它签进登录 cookie），同源 Origin 同步改写；跨源 Origin 原样保留，让上游自己的
 * 跨站检查继续拒绝它，而不是被代理洗白。
 *
 * 两侧的协议各由自己那一段决定，互不冒充：`X-Forwarded-Proto` 说客户端用的是 http 还是
 * https（浏览器据此决定 cookie 的 `Secure` 行为），改写回的 `Location` 也用同一个协议。
 */

import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http'

/** 逐跳头：不属于端到端语义，不能原样转发。 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/** 代理期望认识的浏览器标记头；其余头一律原样转发。 */
const FORWARDED_PREFIX = 'x-forwarded-'

/** 转发上下文。 */
export interface ForwardContext {
  /** 上游 `host:port`。 */
  readonly targetAuthority: string
  /** 上游 `http(s)://host:port`。 */
  readonly targetOrigin: string
  /** 上游 `http` 或 `https`。 */
  readonly targetProtocol: 'http' | 'https'
  /** 客户端原本请求的 `host:port`。 */
  readonly incomingHost: string
  /** 客户端到代理用的是 http 还是 https。 */
  readonly incomingProtocol: 'http' | 'https'
  /** 客户端地址，仅用于 `X-Forwarded-For`。 */
  readonly remoteAddress?: string
}

/** 取单个头值；重复头取第一个。 */
function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

/** 解析 `Connection` 里列出的逐跳头名。 */
function connectionTokens(headers: IncomingHttpHeaders): Set<string> {
  const value = first(headers.connection)
  if (value === undefined) return new Set()
  return new Set(value.split(',').map((token) => token.trim().toLowerCase()).filter((token) => token !== ''))
}

/** 把客户端请求目标归一化成 origin-form（绝对 URL 只保留 path 与 query）。 */
export function requestTarget(url: string | undefined): string {
  if (url === undefined || url === '') return '/'
  if (url.startsWith('/')) return url
  try {
    const parsed = new URL(url)
    return `${parsed.pathname}${parsed.search}`
  } catch {
    return url
  }
}

/** 同源判断：Origin 的 host 与客户端请求的 Host 完全一致（协议不参与：同一 authority 可能换过协议）。 */
export function isSameAuthority(origin: string, incomingHost: string): boolean {
  try {
    const originUrl = new URL(origin)
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false
    const hostUrl = new URL(`http://${incomingHost}`)
    return originUrl.host === hostUrl.host
  } catch {
    return false
  }
}

/** 同源 Origin 改写成上游 origin；跨源原样返回。 */
export function rewriteOrigin(
  origin: string | undefined,
  incomingHost: string,
  targetOrigin: string,
): string | undefined {
  if (origin === undefined) return undefined
  return isSameAuthority(origin, incomingHost) ? targetOrigin : origin
}

/**
 * 归一化 `Sec-Fetch-Site`：浏览器用它描述发起方与代理地址的关系，但上游看到的 Host / Origin
 * 已被改写成同源。从外部页面进入局域网地址时浏览器会标成 `cross-site`，原样转发会让 DSH
 * 的跨站栅栏把正常导航拒成 403 `forbidden`。只有不带跨源 Origin 的请求归一为 `same-origin`；
 * 带跨源 Origin 的请求保留原值，仍由上游拒绝。
 * @param site - 客户端 `Sec-Fetch-Site` 头。
 * @param origin - 客户端原始 `Origin` 头。
 * @param incomingHost - 客户端请求的 `host:port`。
 * @returns 转发给上游的值；没有该头时为 undefined。
 */
export function rewriteFetchSite(
  site: string | undefined,
  origin: string | undefined,
  incomingHost: string,
): string | undefined {
  if (site === undefined) return undefined
  if (site.toLowerCase() !== 'cross-site') return site
  if (origin !== undefined && !isSameAuthority(origin, incomingHost)) return site
  return 'same-origin'
}

/**
 * 构造普通 HTTP 转发头。
 * @param headers - 客户端请求头。
 * @param context - 转发上下文。
 * @returns 可交给 `http.request` 的请求头。
 */
export function requestHeaders(headers: IncomingHttpHeaders, context: ForwardContext): OutgoingHttpHeaders {
  const named = connectionTokens(headers)
  const outgoing: OutgoingHttpHeaders = {}

  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (lower === 'host' || lower === 'expect' || lower === 'origin' || lower === 'sec-fetch-site') continue
    if (HOP_BY_HOP.has(lower) || named.has(lower)) continue
    // 客户端自带的 Forwarded 头不可信：插件按真实链路重写这几个。
    if (lower.startsWith(FORWARDED_PREFIX)) continue
    outgoing[lower] = value
  }

  outgoing.host = context.targetAuthority
  const origin = first(headers.origin)
  if (origin !== undefined) outgoing.origin = rewriteOrigin(origin, context.incomingHost, context.targetOrigin)
  const fetchSite = rewriteFetchSite(first(headers['sec-fetch-site']), origin, context.incomingHost)
  if (fetchSite !== undefined) outgoing['sec-fetch-site'] = fetchSite
  if (context.remoteAddress !== undefined) outgoing['x-forwarded-for'] = context.remoteAddress
  outgoing['x-forwarded-host'] = context.incomingHost
  outgoing['x-forwarded-proto'] = context.incomingProtocol
  return outgoing
}

/**
 * 把上游响应里的绝对跳转改写回代理地址。
 * @param location - 上游 `Location` 头。
 * @param context - 转发上下文。
 * @returns 改写后的 Location，或原值。
 */
export function rewriteLocation(location: string | undefined, context: ForwardContext): string | undefined {
  if (location === undefined) return undefined
  const proxyOrigin = `${context.incomingProtocol}://${context.incomingHost}`
  if (location.startsWith(context.targetOrigin)) {
    const rest = location.slice(context.targetOrigin.length)
    if (rest === '' || rest.startsWith('/') || rest.startsWith('?') || rest.startsWith('#')) {
      return `${proxyOrigin}${rest}`
    }
  }
  const protocolRelative = `//${context.targetAuthority}`
  if (location.startsWith(protocolRelative)) {
    const rest = location.slice(protocolRelative.length)
    if (rest === '' || rest.startsWith('/') || rest.startsWith('?') || rest.startsWith('#')) {
      return `${proxyOrigin}${rest}`
    }
  }
  return location
}

/**
 * 构造转发给客户端的响应头。
 * @param headers - 上游响应头。
 * @param context - 转发上下文。
 * @returns 可交给 `res.writeHead` 的响应头。
 */
export function responseHeaders(headers: IncomingHttpHeaders, context: ForwardContext): OutgoingHttpHeaders {
  const named = connectionTokens(headers)
  const outgoing: OutgoingHttpHeaders = {}

  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue
    const lower = name.toLowerCase()
    if (HOP_BY_HOP.has(lower) || named.has(lower)) continue
    if (lower === 'location') {
      outgoing.location = rewriteLocation(first(value), context)
      continue
    }
    // 上游要求浏览器「下次一律用 HTTPS 来」；经明文代理时这条要求无法兑现，
    // 会让浏览器把随后的请求升级到代理并不提供的端口。由监听自己决定协议。
    if (lower === 'strict-transport-security' && context.incomingProtocol !== 'https') continue
    outgoing[lower] = value
  }
  return outgoing
}

/**
 * 为 WebSocket（以及任何 `Upgrade` 协议）构造原始上游握手请求。
 *
 * 使用 `rawHeaders` 保留重复头与顺序；只替换 Host、Origin 并补 `X-Forwarded-*`，
 * 其余字节原样转发，协议协商仍由两端完成。
 * @param request - Node 收到的 upgrade 请求。
 * @param context - 转发上下文。
 * @returns 含请求行和空行的 Buffer（latin1 编码，保持头字节不变）。
 */
export function buildUpgradeRequest(
  request: { method?: string; url?: string; rawHeaders: string[] },
  context: ForwardContext,
): Buffer {
  const lines = [
    `${request.method ?? 'GET'} ${requestTarget(request.url)} HTTP/1.1`,
    `Host: ${context.targetAuthority}`,
  ]

  let rawOrigin: string | undefined
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === 'origin') {
      rawOrigin = request.rawHeaders[index + 1]
      break
    }
  }

  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index]
    const value = request.rawHeaders[index + 1]
    if (name === undefined || value === undefined) continue
    const lower = name.toLowerCase()
    if (lower === 'host' || lower === 'proxy-connection' || lower === 'proxy-authorization' || lower === 'expect') continue
    if (lower.startsWith(FORWARDED_PREFIX)) continue
    if (lower === 'origin') {
      lines.push(`${name}: ${rewriteOrigin(value, context.incomingHost, context.targetOrigin) ?? value}`)
      continue
    }
    if (lower === 'sec-fetch-site') {
      const rewritten = rewriteFetchSite(value, rawOrigin, context.incomingHost)
      if (rewritten !== undefined) lines.push(`${name}: ${rewritten}`)
      continue
    }
    lines.push(`${name}: ${value}`)
  }

  if (context.remoteAddress !== undefined) lines.push(`X-Forwarded-For: ${context.remoteAddress}`)
  lines.push(`X-Forwarded-Host: ${context.incomingHost}`)
  lines.push(`X-Forwarded-Proto: ${context.incomingProtocol}`)
  return Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1')
}
