/** 插件配置与运行时路径。 */

import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

/** 工具的暴露策略：`skill` 在 `proxy-routing` 技能加载后才给出改写类工具，`always` 全部常驻。 */
export type ToolExposure = 'skill' | 'always'

/** `cordis.patch.yml` 里这一行的 config。全部可省略。 */
export interface ProxyConfig {
  /** xray 可执行文件的绝对路径或 PATH 上的名字；空字符串 = 自动探测 `xray`。 */
  coreBinary?: string
  socksPort?: number
  httpPort?: number
  /** `geosite.dat` / `geoip.dat` 所在目录；空 = `<dataDir>/geo`。 */
  geoDir?: string
  /** 工具暴露策略；默认 `skill`。 */
  toolExposure?: ToolExposure
  /** 是否写访问日志（每条连接的目的与出口）。默认 `true`；关闭后「连接」页签没有记录。 */
  accessLog?: boolean
  /**
   * 插件加载后是否自动启动内核。默认 `true`。
   *
   * 只在有选中节点、二进制可用且端口空闲时启动；任何失败都只写日志，不影响插件加载。
   */
  autoStart?: boolean
  /**
   * 内核看门狗：每隔多少毫秒检测一次内核是否还在跑，停了就重启。默认 `3000`；
   * 设成 `0` 关闭。只接管「内核自己退出」与「进程还在但端口不开」，
   * 用户在面板上主动停止不会把它重新拉起来。
   */
  watchdogIntervalMs?: number
  /** 测节点延迟时经节点请求的测试网址；只接受 http/https 绝对 URL，省略或非法回退默认值。 */
  probeUrl?: string
}

/** 解析后的配置：路径都是绝对路径，端口都有默认值。 */
export interface ResolvedConfig {
  coreBinary: string
  socksPort: number
  httpPort: number
  /** 运行时文件目录（配置、日志），权限 0700。 */
  dataDir: string
  /** geo 数据目录。 */
  geoDir: string
  /** 工具暴露策略：`skill` 或 `always`。 */
  toolExposure: ToolExposure
  /** 是否写访问日志。 */
  accessLog: boolean
  /** 访问日志路径；`accessLog: false` 时不会被使用。 */
  accessLogPath: string
  /** 内核统计 API 的 Unix socket 路径；吞吐采样只连它。 */
  statsSocketPath: string
  /** 每日流量统计文件；长期保留全部日期，插件重载后仍然有效。 */
  usagePath: string
  /** 插件加载后是否自动启动内核。 */
  autoStart: boolean
  /** 内核看门狗的检测间隔（毫秒）；`0` 表示关闭。 */
  watchdogIntervalMs: number
  /** 测节点延迟时经节点请求的测试网址；已归一化为合法的 http/https 绝对 URL。 */
  probeUrl: string
}

/** 默认测试网址：返回 204，体积极小，适合测可用性与延迟。 */
export const DEFAULT_PROBE_URL = 'https://www.gstatic.com/generate_204'

/**
 * 归一化测延迟用的测试网址：只接受 http/https 绝对 URL；空、非法或其它协议回退默认值。
 * 去掉 hash（HTTP 请求不会发送它）。
 * @param value - 配置原值。
 */
export function normalizeProbeUrl(value: unknown): string {
  if (typeof value !== 'string') return DEFAULT_PROBE_URL
  const trimmed = value.trim()
  if (trimmed === '') return DEFAULT_PROBE_URL
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return DEFAULT_PROBE_URL
    if (parsed.hostname === '') return DEFAULT_PROBE_URL
    parsed.hash = ''
    return parsed.href
  } catch {
    return DEFAULT_PROBE_URL
  }
}

function portOr(value: unknown, fallback: number): number {
  const port = Number(value)
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : fallback
}

/** DSH 的 home；宿主进程环境里一定有，缺失时退回 `~/.dsh`。 */
export function dshHome(): string {
  const fromEnv = process.env['DSH_HOME']
  return fromEnv !== undefined && fromEnv !== '' ? fromEnv : join(homedir(), '.dsh')
}

/**
 * 归一化插件配置。
 * @param raw - 行 config 的原样值。
 */
export function resolveConfig(raw: unknown): ResolvedConfig {
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as ProxyConfig
  const dataDir = join(dshHome(), 'proxy')
  const geoDir = typeof input.geoDir === 'string' && input.geoDir !== '' ? resolve(input.geoDir) : join(dataDir, 'geo')
  return {
    coreBinary: typeof input.coreBinary === 'string' ? input.coreBinary.trim() : '',
    socksPort: portOr(input.socksPort, 10808),
    httpPort: portOr(input.httpPort, 10809),
    dataDir,
    geoDir,
    // 认识的只有 'always'；拼错或省略都落到默认的按需暴露。
    toolExposure: input.toolExposure === 'always' ? 'always' : 'skill',
    // 只有显式 false 才关闭：默认要能回答「刚才走没走代理」。
    accessLog: input.accessLog !== false,
    accessLogPath: join(dataDir, 'access.log'),
    // 只在本机可见的 Unix socket：不占 TCP 端口，也不会被局域网里的其它进程连上。
    statsSocketPath: join(dataDir, 'stats.sock'),
    // 滚动 30 天的每日流量：运行时数据，跟着 dataDir 走，不进工作区。
    usagePath: join(dataDir, 'traffic-daily.json'),
    // 默认开启：插件加载后自动拉起内核。只有显式 false 才改为手动启动。
    autoStart: input.autoStart !== false,
    // 默认每 3 秒检测一次；只有显式 0 才是关闭，负数与拼错都走默认值。
    watchdogIntervalMs: intervalOr(input.watchdogIntervalMs, DEFAULT_WATCHDOG_MS),
    // 只接受 http/https 绝对 URL；空、非法或其它协议回退默认测试网址。
    probeUrl: normalizeProbeUrl(input.probeUrl),
  }
}

/** 看门狗的默认检测间隔：探测很便宜（两次 TCP 握手），3 秒足够快也不吵。 */
export const DEFAULT_WATCHDOG_MS = 3000

/** 看门狗间隔的上下界：一秒几十次没必要，间隔太长则「重启」的意义就没了。 */
const MIN_WATCHDOG_MS = 250
const MAX_WATCHDOG_MS = 60_000

/**
 * 归一化看门狗的检测间隔。
 * @param value - 行 config 的原样值。
 * @param fallback - 省略 / 非法时的默认值。
 * @returns 毫秒数；`0` 表示关闭。
 */
function intervalOr(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback
  const ms = Number(value)
  // 显式 0 是「关闭」，负数与非法值退回默认值，而不是悄悄关掉看门狗。
  if (ms === 0) return 0
  if (!Number.isFinite(ms) || ms < MIN_WATCHDOG_MS) return fallback
  return Math.min(Math.floor(ms), MAX_WATCHDOG_MS)
}

/** 建好运行时目录并收紧权限；已存在时只补权限。 */
export function ensureDataDir(config: ResolvedConfig): void {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 })
  mkdirSync(config.geoDir, { recursive: true, mode: 0o700 })
}
