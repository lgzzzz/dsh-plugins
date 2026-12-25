/** 网络辅助：对外的访问地址列表与错误文本。 */

import { networkInterfaces } from 'node:os'
import { formatAuthority, isWildcardHost, type ResolvedConfig } from './config.ts'

/** 最多列出的访问地址数量，避免面板被大量虚拟网卡撑满。 */
const MAX_ADDRESSES = 12

/** 把错误压缩成一行可读文本。 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code
    return code === undefined || error.message.startsWith(`${code}:`) ? error.message : `${code}: ${error.message}`
  }
  return String(error)
}

/** 是否 IPv4 网卡信息（Node 新旧版本 family 字段可能是字符串或数字）。 */
function isIpv4(family: string | number): boolean {
  return family === 'IPv4' || family === 4
}

/** 是否 IPv6 网卡信息。 */
function isIpv6(family: string | number): boolean {
  return family === 'IPv6' || family === 6
}

/** 是否不适合作为局域网访问地址的链路本地 IPv6。 */
function isUnusableIpv6(address: string): boolean {
  return address.toLowerCase().startsWith('fe80:')
}

/**
 * 列出当前监听下可用的访问 URL。
 *
 * `0.0.0.0` 时给出回环 IPv4 与所有非内部 IPv4 网卡；`::` 时给出回环 IPv6 与所有非内部 IPv6 网卡；
 * 具体地址时只给该地址。结果去重并截断。
 * @param config - 解析后的配置。
 * @param port - 实际监听端口（端口 0 时由 `server.address()` 提供）。
 * @returns `http(s)://host:port` 形式的 URL 列表；协议跟随监听 TLS。
 */
export function accessUrls(config: ResolvedConfig, port: number): string[] {
  const hosts: string[] = []

  if (isWildcardHost(config.listenHost)) {
    if (config.listenHost === '0.0.0.0') {
      hosts.push('127.0.0.1')
      for (const entries of Object.values(networkInterfaces())) {
        for (const entry of entries ?? []) {
          if (!entry.internal && isIpv4(entry.family)) hosts.push(entry.address)
        }
      }
    } else {
      hosts.push('::1')
      for (const entries of Object.values(networkInterfaces())) {
        for (const entry of entries ?? []) {
          if (!entry.internal && isIpv6(entry.family) && !isUnusableIpv6(entry.address)) hosts.push(entry.address)
        }
      }
    }
  } else {
    hosts.push(config.listenHost)
  }

  const scheme = config.listenTls === null ? 'http' : 'https'
  const urls: string[] = []
  const seen = new Set<string>()
  for (const host of hosts) {
    const url = `${scheme}://${formatAuthority(host, port)}`
    if (seen.has(url)) continue
    seen.add(url)
    urls.push(url)
    if (urls.length >= MAX_ADDRESSES) break
  }
  return urls
}
