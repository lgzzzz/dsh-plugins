/**
 * dsh-host-monitor 配置解析与校验。
 *
 * 不依赖 @deepseek-ai/schemastery：插件在 apply() 里调用 resolveConfig()，
 * 非法配置直接抛出 ConfigError（插件不激活），默认值见 DEFAULT_*。
 */

import { normalizeMac } from './mac.js'

/** 插件 id：patch 行、路由、日志前缀一致使用它。 */
export const PLUGIN_ID = 'dsh-host-monitor'

/** 默认轮询间隔（毫秒）。 */
export const DEFAULT_INTERVAL_MS = 5000
export const MIN_INTERVAL_MS = 2000
export const MAX_INTERVAL_MS = 60000

/** 默认单台主机 SSH 超时（毫秒）。 */
export const DEFAULT_TIMEOUT_MS = 6000
export const MIN_TIMEOUT_MS = 1000
export const MAX_TIMEOUT_MS = 30000

/** 默认 SSH 用户与端口。 */
export const DEFAULT_SSH_USER = 'lgzzz'
export const DEFAULT_SSH_PORT = 22

/** 默认 Wake-on-LAN 广播地址与 UDP 端口。 */
export const DEFAULT_BROADCAST_ADDRESS = '192.168.2.255'
export const DEFAULT_WOL_PORT = 9

/** 默认监控的五台迷你主机（node1–node5 = 乌班图一–五 = ubuntu1–ubuntu5），MAC 来自 mini-pc-inventory。 */
export const DEFAULT_HOSTS = Object.freeze([
  Object.freeze({ id: 'node1', name: '乌班图一', host: 'ubuntu1', address: '192.168.2.101', mac: '0C:47:A9:61:03:04' }),
  Object.freeze({ id: 'node2', name: '乌班图二', host: 'ubuntu2', address: '192.168.2.102', mac: '0C:47:A9:61:02:E4' }),
  Object.freeze({ id: 'node3', name: '乌班图三', host: 'ubuntu3', address: '192.168.2.103', mac: '0C:47:A9:61:00:B6' }),
  Object.freeze({ id: 'node4', name: '乌班图四', host: 'ubuntu4', address: '192.168.2.104', mac: '0C:47:A9:61:03:3B' }),
  Object.freeze({ id: 'node5', name: '乌班图五', host: 'ubuntu5', address: '192.168.2.105', mac: '0C:47:A9:61:00:8D' }),
])

/** 配置不合法。 */
export class ConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ConfigError'
  }
}

const ALLOWED_KEYS = new Set(['intervalMs', 'timeoutMs', 'sshUser', 'hosts', 'broadcastAddress', 'wolPort'])
const HOST_KEYS = new Set(['id', 'name', 'host', 'address', 'user', 'port', 'mac'])
const IPV4_PATTERN = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readInteger(value, field, min, max, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${field} 必须是 ${min}–${max} 之间的整数`)
  }
  return value
}

function readText(value, field) {
  if (typeof value !== 'string') throw new ConfigError(`${field} 必须是非空字符串`)
  const text = value.trim()
  if (text === '') throw new ConfigError(`${field} 必须是非空字符串`)
  return text
}

/** SSH 目标（用户名 / 地址）不能含空白、控制字符，也不能以 '-' 开头以免被当作选项。 */
function readSshToken(value, field) {
  const text = readText(value, field)
  if (/[\s\u0000-\u001f\u007f]/.test(text)) throw new ConfigError(`${field} 不能包含空白或控制字符`)
  if (text.startsWith('-')) throw new ConfigError(`${field} 不能以 - 开头`)
  return text
}

function readIpv4(value, field, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new ConfigError(`${field} 必须是合法的 IPv4 地址`)
  const text = value.trim()
  if (!IPV4_PATTERN.test(text)) throw new ConfigError(`${field} 必须是合法的 IPv4 地址`)
  return text
}

function readHost(raw, index, defaults) {
  const field = `hosts[${index}]`
  if (!isRecord(raw)) throw new ConfigError(`${field} 必须是对象`)
  for (const key of Object.keys(raw)) {
    if (!HOST_KEYS.has(key)) throw new ConfigError(`${field} 含未知字段 ${key}`)
  }
  const id = readText(raw.id, `${field}.id`)
  const name = readText(raw.name, `${field}.name`)
  const host = readText(raw.host, `${field}.host`)
  const address = readSshToken(raw.address, `${field}.address`)
  const user = raw.user === undefined ? defaults.sshUser : readSshToken(raw.user, `${field}.user`)
  let port = DEFAULT_SSH_PORT
  if (raw.port !== undefined) {
    if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
      throw new ConfigError(`${field}.port 必须是 1–65535 之间的整数`)
    }
    port = raw.port
  }
  let mac = null
  if (raw.mac !== undefined && raw.mac !== null) {
    mac = normalizeMac(raw.mac)
    if (mac === null) throw new ConfigError(`${field}.mac 必须是合法的 MAC 地址`)
  }
  return { id, name, host, address, user, port, mac }
}

/**
 * 校验并补全配置。
 * @param {unknown} raw - cordis.patch.yml 里该行的 config（可省略）。
 * @returns 已校验的配置：intervalMs、timeoutMs、sshUser、broadcastAddress、wolPort 与 hosts
 *   （每项含 id/name/host/address/user/port/mac，未配置 mac 时为 null）。
 */
export function resolveConfig(raw) {
  if (raw === undefined || raw === null) raw = {}
  if (!isRecord(raw)) throw new ConfigError('config 必须是对象')
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) throw new ConfigError(`未知配置项：${key}`)
  }
  const intervalMs = readInteger(raw.intervalMs, 'intervalMs', MIN_INTERVAL_MS, MAX_INTERVAL_MS, DEFAULT_INTERVAL_MS)
  const timeoutMs = readInteger(raw.timeoutMs, 'timeoutMs', MIN_TIMEOUT_MS, MAX_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
  let sshUser = DEFAULT_SSH_USER
  if (raw.sshUser !== undefined) sshUser = readSshToken(raw.sshUser, 'sshUser')
  const broadcastAddress = readIpv4(raw.broadcastAddress, 'broadcastAddress', DEFAULT_BROADCAST_ADDRESS)
  const wolPort = readInteger(raw.wolPort, 'wolPort', 1, 65535, DEFAULT_WOL_PORT)

  let hosts
  if (raw.hosts === undefined) {
    hosts = DEFAULT_HOSTS.map(item => ({ ...item, user: sshUser, port: DEFAULT_SSH_PORT }))
  } else {
    if (!Array.isArray(raw.hosts)) throw new ConfigError('hosts 必须是数组')
    hosts = raw.hosts.map((item, index) => readHost(item, index, { sshUser }))
    const seen = new Set()
    for (const item of hosts) {
      if (seen.has(item.id)) throw new ConfigError(`hosts 中 id 重复：${item.id}`)
      seen.add(item.id)
    }
  }
  return { intervalMs, timeoutMs, sshUser, broadcastAddress, wolPort, hosts }
}

/** SSH 连接目标地址；host 字段只用于展示（如 ubuntu1），address 才是连接地址。 */
export function sshTargetOf(host) {
  return host.address
}
