/**
 * 插件配置：监听地址与监听 TLS、目标地址与目标 TLS，以及派生出的 authority / origin。
 *
 * 本插件的上游默认就是「本进程的 DSH Web UI」。DSH 用 `dsh web --tls-cert/--tls-key`
 * 启动时上游是 HTTPS，而且签发的登录 cookie 带 `Secure`；这两点决定了代理必须同时支持
 * 「上游走 HTTPS」和「监听走 HTTPS」，否则浏览器不会保存登录 cookie。
 */

/** 上游协议；`https` 时上游监听必须是 TLS。 */
export type TargetProtocol = 'http' | 'https'

/**
 * 上游证书校验方式：
 *
 * - `ca`：用 `caFile` 里的证书（或证书链）当信任锚验证上游，并校验证书里的主机名 / IP；
 * - `fingerprint`：不验证链，只比对叶子证书的 SHA-256 指纹 `fingerprintSha256`；
 * - `insecure`：不验证（只适合本机回环或自签且不打算校验的场景）。
 */
export type TargetVerifyMode = 'ca' | 'fingerprint' | 'insecure'

/** 一份 PEM 证书与它的私钥。 */
export interface TlsFiles {
  certFile: string
  keyFile: string
}

/** 宿主（本进程 DSH）实际在跑的监听；由 `ctx.webServer` 与启动参数提供。 */
export interface RuntimeInfo {
  /** `ctx.webServer.host`。 */
  host: string
  /** `ctx.webServer.port`；未绑定前退回 3080。 */
  port: number
  /** `ctx.webServer.protocol`。 */
  protocol: TargetProtocol
  /** `dsh web --tls-cert` 给出的证书；DSH 用 HTTPS 监听时才有。 */
  certFile?: string
  /** `dsh web --tls-key` 给出的私钥。 */
  keyFile?: string
}

/** `cordis.patch.yml` 里这一行的 config。全部可省略。 */
export interface ProxyConfig {
  /** 监听地址；默认 `0.0.0.0`。 */
  listenHost?: string
  /** 监听端口；默认 `8080`，`0` 表示由系统分配。 */
  listenPort?: number
  /**
   * 监听是否走 HTTPS。省略时跟随 DSH：DSH 用 `--tls-cert` 启动就复用同一张证书，
   * 否则明文监听。`false` 强制明文；给了对象则用这份证书。
   */
  listenTls?: false | { certFile?: string; keyFile?: string }
  /** 上游主机；默认跟随 DSH 的监听地址。 */
  targetHost?: string
  /** 上游端口；默认跟随 DSH 的监听端口。 */
  targetPort?: number
  /** 上游协议；默认跟随 DSH。 */
  targetProtocol?: TargetProtocol
  /**
   * 上游证书校验方式。省略时：目标是 DSH 自己的监听且能读到它的证书就用 `fingerprint`
   * 钉住那张证书，读不到就用 `insecure`；目标是别的 HTTPS 服务时必须显式给出。
   */
  targetVerify?: TargetVerifyMode
  /** `targetVerify: 'ca'` 时的信任锚文件（PEM，可含链）。 */
  caFile?: string
  /** `targetVerify: 'fingerprint'` 时的叶子证书 SHA-256 指纹（`AA:BB:…` 或裸十六进制）。 */
  fingerprintSha256?: string
}

/** 解析后的配置：主机不带方括号，目标地址已拼成 authority / origin。 */
export interface ResolvedConfig {
  listenHost: string
  listenPort: number
  /** 监听 TLS；null 表示明文监听。 */
  listenTls: TlsFiles | null
  targetHost: string
  targetPort: number
  /** `host:port`；IPv6 带方括号。 */
  targetAuthority: string
  /** `https://host:port` 或 `http://host:port`。 */
  targetOrigin: string
  targetProtocol: TargetProtocol
  targetVerify: TargetVerifyMode
  /** `targetVerify: 'ca'` 时的信任锚路径；其它模式为 null。 */
  caFile: string | null
  /**
   * 指纹校验期望的 SHA-256（大写、冒号分隔）；null 表示「启动时再算」：
   * 上游是 DSH 自己且读得到它的证书时，用那张证书的指纹钉住，见 `fingerprintFromRuntime`。
   */
  fingerprintSha256: string | null
  /** 指纹要等启动时从 DSH 的 `--tls-cert` 读取。 */
  fingerprintFromRuntime: boolean
}

/** 允许的主机写法：主机名、IPv4、IPv6（可带方括号）。 */
const HOST_PATTERN = /^[A-Za-z0-9._:[\]-]+$/

/** 十六进制指纹：允许冒号或空格分隔，大小写不敏感。 */
const FINGERPRINT_PATTERN = /^[0-9a-f]{2}(?:[:\s]?[0-9a-f]{2}){31}$/i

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

/** 校验上游协议；只接受 `http` / `https`。 */
function protocolOr(value: unknown, fallback: TargetProtocol): TargetProtocol {
  if (value === undefined || value === null) return fallback
  if (value !== 'http' && value !== 'https') {
    throw new Error(`dsh-reverse-proxy: targetProtocol 只能是 http 或 https，收到 ${JSON.stringify(value)}`)
  }
  return value
}

/** 读取一个可选文件路径字段；空串等于未配置。 */
function fileOr(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error(`dsh-reverse-proxy: ${field} 必须是字符串`)
  const path = value.trim()
  return path === '' ? null : path
}

/** 读取一份 `{ certFile, keyFile }`；两个字段要么都有，要么都没有。 */
function tlsFilesOr(value: unknown, field: string): TlsFiles | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`dsh-reverse-proxy: ${field} 必须是 { certFile, keyFile } 或 false`)
  }
  const input = value as { certFile?: unknown; keyFile?: unknown }
  const certFile = fileOr(input.certFile, `${field}.certFile`)
  const keyFile = fileOr(input.keyFile, `${field}.keyFile`)
  if (certFile === null || keyFile === null) {
    throw new Error(`dsh-reverse-proxy: ${field} 必须同时给出 certFile 与 keyFile`)
  }
  return { certFile, keyFile }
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

/** 是否回环地址：`127/8`、`::1`、`localhost`。 */
export function isLoopbackHost(host: string): boolean {
  const text = unbracket(host).toLowerCase()
  if (text === 'localhost' || text === '::1') return true
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(text)
}

/**
 * 归一化一个 SHA-256 指纹：去掉分隔符、转大写，再用冒号分隔。
 * @param value - 配置里的原样值。
 * @param field - 报错时用的字段名。
 * @returns 规范化指纹；未配置时为 null。
 * @throws 不是 64 位十六进制时。
 */
export function normalizeFingerprint(value: unknown, field = 'fingerprintSha256'): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error(`dsh-reverse-proxy: ${field} 必须是字符串`)
  const text = value.trim()
  if (text === '') return null
  if (!FINGERPRINT_PATTERN.test(text)) {
    throw new Error(`dsh-reverse-proxy: ${field} 必须是 64 位十六进制（可用冒号分隔）`)
  }
  const digits = text.replace(/[:\s]/g, '').toUpperCase()
  return digits.match(/../g)?.join(':') ?? null
}

/**
 * 上游是不是「本进程自己的 DSH 监听」。是的话默认值可以跟着 DSH 走，
 * 也能用 DSH 自己的证书钉住它。
 * @param targetHost - 上游主机。
 * @param targetPort - 上游端口。
 * @param runtime - DSH 自己的监听。
 */
export function isRuntimeTarget(targetHost: string, targetPort: number, runtime: RuntimeInfo): boolean {
  if (targetPort !== runtime.port) return false
  return unbracket(targetHost).toLowerCase() === unbracket(runtime.host).toLowerCase()
}

/**
 * 归一化 `cordis.patch.yml` 的 config。
 * @param raw - 行 config 的原样值。
 * @param runtime - DSH 自己的监听与 TLS 材料；省略时按 `127.0.0.1:3080` 明文处理。
 * @returns 可直接用于监听与转发的配置。
 * @throws 主机、端口、协议、校验方式写法非法，目标指回监听端口，或有证书无法验证的 HTTPS 上游时。
 */
export function resolveConfig(raw: unknown, runtime?: RuntimeInfo): ResolvedConfig {
  const info: RuntimeInfo = runtime ?? { host: '127.0.0.1', port: 3080, protocol: 'http' }
  const input = (typeof raw === 'object' && raw !== null ? raw : {}) as ProxyConfig

  const listenHost = hostOr(input.listenHost, '0.0.0.0', 'listenHost')
  const listenPort = portOr(input.listenPort, 8080, 'listenPort', true)
  const targetHost = hostOr(input.targetHost, info.host, 'targetHost')
  const targetPort = portOr(input.targetPort, info.port, 'targetPort', false)
  const targetProtocol = protocolOr(input.targetProtocol, info.protocol)

  // 监听 TLS：false = 明文；对象 = 指定证书；省略 = 跟随 DSH（它用 HTTPS 就复用同一张证书）。
  const listenTls = input.listenTls === false
    ? null
    : tlsFilesOr(input.listenTls, 'listenTls')
      ?? (info.certFile !== undefined && info.keyFile !== undefined
        ? { certFile: info.certFile, keyFile: info.keyFile }
        : null)

  const caFile = fileOr(input.caFile, 'caFile')
  const explicitVerify = input.targetVerify
  if (explicitVerify !== undefined && explicitVerify !== null
    && explicitVerify !== 'ca' && explicitVerify !== 'fingerprint' && explicitVerify !== 'insecure') {
    throw new Error(
      `dsh-reverse-proxy: targetVerify 只能是 ca、fingerprint 或 insecure，收到 ${JSON.stringify(explicitVerify)}`,
    )
  }
  const fingerprintSha256 = normalizeFingerprint(input.fingerprintSha256)
  if (caFile !== null && fingerprintSha256 !== null) {
    throw new Error('dsh-reverse-proxy: caFile 与 fingerprintSha256 只能给一个')
  }

  // 代理指回自己会无限套娃；只拦截能明确判定的组合。
  if (listenPort !== 0 && targetPort === listenPort
    && (isWildcardHost(listenHost) || listenHost === targetHost)) {
    throw new Error('dsh-reverse-proxy: targetHost/targetPort 指回了监听地址，代理会转发给自己')
  }

  const targetVerify = resolveVerify({
    explicitVerify: explicitVerify ?? undefined,
    targetProtocol,
    targetHost,
    targetPort,
    caFile,
    fingerprintSha256,
    runtime: info,
  })

  if (targetProtocol === 'http' && targetVerify !== 'insecure') {
    throw new Error('dsh-reverse-proxy: targetProtocol 为 http 时 targetVerify 只能是 insecure')
  }
  if (targetVerify === 'ca' && caFile === null) {
    throw new Error('dsh-reverse-proxy: targetVerify 为 ca 时必须给出 caFile')
  }
  if (targetVerify === 'fingerprint' && fingerprintSha256 === null) {
    const fromRuntime = info.certFile !== undefined
    if (!fromRuntime) {
      throw new Error(
        'dsh-reverse-proxy: targetVerify 为 fingerprint 时必须给出 fingerprintSha256，'
        + '或让上游就是 DSH 自己（DSH 用 --tls-cert 启动时可省略，插件会读它的证书）',
      )
    }
  }

  return {
    listenHost,
    listenPort,
    listenTls,
    targetHost,
    targetPort,
    targetAuthority: formatAuthority(targetHost, targetPort),
    targetOrigin: `${targetProtocol}://${formatAuthority(targetHost, targetPort)}`,
    targetProtocol,
    targetVerify,
    caFile: targetVerify === 'ca' ? caFile : null,
    fingerprintSha256: targetVerify === 'fingerprint' && fingerprintSha256 !== null ? fingerprintSha256 : null,
    fingerprintFromRuntime: targetVerify === 'fingerprint' && fingerprintSha256 === null,
  }
}

/**
 * {@link resolveConfig} 里决定上游校验方式的那一段。
 *
 * 显式配了材料（`caFile` / `fingerprintSha256`）就按材料走，材料本身就是最明确的意图；
 * 否则按 `targetVerify`；两者都没有时才跟随 DSH，而且只在「上游就是本进程的 DSH」上猜——
 * 别的 HTTPS 上游必须显式配置，否则会把一个可校验的连接静默降级成不可校验。
 */
function resolveVerify(input: {
  explicitVerify?: TargetVerifyMode
  targetProtocol: TargetProtocol
  targetHost: string
  targetPort: number
  caFile: string | null
  fingerprintSha256: string | null
  runtime: RuntimeInfo
}): TargetVerifyMode {
  // 明文上游没有证书可校验，任何显式材料都说明配置写错了协议；交给调用方报错。
  if (input.targetProtocol === 'http') {
    return input.caFile !== null || input.fingerprintSha256 !== null
      ? (input.caFile !== null ? 'ca' : 'fingerprint')
      : 'insecure'
  }
  if (input.caFile !== null) return 'ca'
  if (input.fingerprintSha256 !== null) return 'fingerprint'
  if (input.explicitVerify === 'ca' || input.explicitVerify === 'fingerprint') {
    // 缺材料由调用方报错，先把意图原样返回。
    return input.explicitVerify
  }
  if (input.explicitVerify === 'insecure') return 'insecure'

  if (isRuntimeTarget(input.targetHost, input.targetPort, input.runtime)) {
    return input.runtime.certFile === undefined ? 'insecure' : 'fingerprint'
  }
  throw new Error(
    'dsh-reverse-proxy: 上游是远程 HTTPS 服务时必须显式指定 targetVerify：'
    + '给 caFile 用本地 CA 校验，或给 fingerprintSha256 钉住证书（也可以用 insecure 明确表示不校验）',
  )
}
