/** 插件配置：监听地址、目标地址与派生出的 authority / origin。 */

/** `cordis.patch.yml` 里这一行的 config。全部可省略。 */
export interface ProxyConfig {
  /** 监听地址；默认 `0.0.0.0`。 */
  listenHost?: string
  /** 监听端口；默认 `8080`，`0` 表示由系统分配。 */
  listenPort?: number
  /** 上游主机；默认 `127.0.0.1`。 */
  targetHost?: string
  /** 上游端口；默认 `3080`。 */
  targetPort?: number
}

/** 解析后的配置：主机不带方括号，目标地址已拼成 authority / origin。 */
export interface ResolvedConfig {
  listenHost: string
  listenPort: number
  targetHost: string
  targetPort: number
  /** `host:port`；IPv6 带方括号。 */
  targetAuthority: string
  /** `http://host:port`。上游固定按明文 HTTP 访问。 */
  targetOrigin: string
}

/** 允许的主机写法：主机名、IPv4、IPv6（可带方括号）。 */
const HOST_PATTERN = /^[A-Za-z0-9._:[\]-]+$/

/** 去掉 IPv6 的方括号；配置里两种写法都接受。 */
function unbracket(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/** 校验并归一化一个主机字段。 */
function hostOr(value: unknown, fallback: string, field: string): string {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new Error(`dsh-reverse-proxy: ${field} 必须是字符串`)
  const host = unbracket(value.trim())
  if (host === '' || !HOST_PATTERN.test(host) || host.includes('/') || host.includes('@')) {
    throw new Error(`dsh-reverse-proxy: ${field} 不是合法主机名或 IP：${JSON.stringify(value)}`)
  }
  return host
}

/** 校验并归一化一个端口字段；`listenPort` 允许 0。 */
function portOr(value: unknown, fallback: number, field: string, allowZero: boolean): number {
  if (value === undefined || value === null) return fallback
  const port = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  if (!Number.isInteger(port) || port < (allowZero ? 0 : 1) || port > 65535) {
    throw new Error(`dsh-reverse-proxy: ${field} 必须是 ${allowZero ? '0–65535' : '1–65535'} 的整数`)
  }
  return port
}

/** 是否是 IPv6 字面量（用于加方括号）。 */
function isIpv6Literal(host: string): boolean {
  return host.includes(':')
}

/** 拼一个带端口的 authority；IPv6 补方括号。 */
export function formatAuthority(host: string, port: number): string {
  return `${isIpv6Literal(host) ? `[${host}]` : host}:${port}`
}

/** `0.0.0.0` / `::` 这类监听全部网卡的地址。 */
export function isWildcardHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::'
}

/**
 * 归一化 `cordis.patch.yml` 的 config。
 * @param raw - 行 config 的原样值。
 * @returns 可直接用于监听与转发的配置。
 * @throws 主机或端口写法非法，或目标指回监听端口本身时。
 */
export function resolveConfig(raw: unknown): ResolvedConfig {
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as ProxyConfig
  const listenHost = hostOr(input.listenHost, '0.0.0.0', 'listenHost')
  const listenPort = portOr(input.listenPort, 8080, 'listenPort', true)
  const targetHost = hostOr(input.targetHost, '127.0.0.1', 'targetHost')
  const targetPort = portOr(input.targetPort, 3080, 'targetPort', false)

  // 代理指回自己会无限套娃；只拦截能明确判定的组合。
  if (listenPort !== 0 && targetPort === listenPort
    && (isWildcardHost(listenHost) || listenHost === targetHost)) {
    throw new Error('dsh-reverse-proxy: targetHost/targetPort 指回了监听地址，代理会转发给自己')
  }

  return {
    listenHost,
    listenPort,
    targetHost,
    targetPort,
    targetAuthority: formatAuthority(targetHost, targetPort),
    targetOrigin: `http://${formatAuthority(targetHost, targetPort)}`,
  }
}
