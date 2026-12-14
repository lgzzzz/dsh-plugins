/**
 * 上游连接：把 {@link ResolvedConfig} 里的协议与校验方式翻成 Node 的连接选项。
 *
 * 三种校验模式（`ca` / `fingerprint` / `insecure`）的语义见 `config.ts` 的 `TargetVerifyMode`，这里只落实
 * 握手阶段：`ca` 把信任锚交给 `node:tls`，链与主机名都由它验证；`fingerprint` 不做 PKI 验证
 * （自签证书本来就链不到公共根），握手后把叶子证书的 SHA-256 与期望值比对，不一致就销毁连接；
 * `insecure` 不校验。
 *
 * 普通请求与 WebSocket Upgrade 共用同一段握手代码：HTTP 走 {@link createUpstreamAgent}，
 * Upgrade 走 {@link connectUpstream}，两条路都在拿到 socket 之前就完成校验。
 */

import { createHash, X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import type { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from 'node:tls'
import type { ResolvedConfig } from './config.ts'

/** 已加载好的上游 TLS 材料；插件启动时算一次，之后每次连接复用。 */
export interface TargetTls {
  /** `targetVerify: 'ca'` 时的信任锚（PEM）。 */
  ca?: Buffer
  /** `targetVerify: 'fingerprint'` 时期望的叶子证书指纹（大写、冒号分隔）。 */
  fingerprint?: string
}

/** 建立一条上游连接需要的全部参数。 */
export interface UpstreamTarget {
  /** 上游主机名或 IP。 */
  host: string
  /** 上游端口。 */
  port: number
  /** 上游协议；`http` 时忽略 `tls`。 */
  protocol: 'http' | 'https'
  /** 已加载的 TLS 材料。 */
  tls: TargetTls
}

/** 连接失败：带上「握手 / 校验证书」的上下文，便于面板直接显示原因。 */
export class UpstreamTlsError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'UpstreamTlsError'
  }
}

/** 把任意异常折成一句话。 */
function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 读一份证书文件的叶子指纹，供面板显示与填写 `fingerprintSha256` 时使用。
 * @param path - PEM 文件路径（相对路径按进程工作目录解析）。
 * @returns 大写、冒号分隔的 SHA-256 指纹。
 * @throws 文件不可读或不是可解析的 X.509 证书时。
 */
export async function fingerprintOf(path: string): Promise<string> {
  let pem: string
  try {
    pem = await readFile(path, 'utf8')
  } catch (error) {
    throw new UpstreamTlsError(`读不到证书文件 ${path}：${reasonOf(error)}`)
  }
  try {
    return new X509Certificate(pem).fingerprint256
  } catch (error) {
    throw new UpstreamTlsError(`${path} 不是可解析的 PEM 证书：${reasonOf(error)}`)
  }
}

/**
 * 准备上游 TLS 材料。插件启动时调用一次：在这里把可读性、指纹算清楚，
 * 之后每次连接都只是复用，不再成为每次请求都可能失败的环节。
 * @param config - 解析后的插件配置。
 * @param runtimeCertFile - DSH 自己的证书；`fingerprintFromRuntime` 时从这里取指纹。
 * @returns 供 {@link UpstreamTarget} 使用的材料。
 * @throws {@link UpstreamTlsError} 证书不可读或无法解析时。
 */
export async function loadTargetTls(
  config: ResolvedConfig,
  runtimeCertFile?: string,
): Promise<TargetTls> {
  if (config.targetVerify === 'ca') {
    if (config.caFile === null) throw new UpstreamTlsError('targetVerify 为 ca 时必须给出 caFile')
    try {
      return { ca: await readFile(config.caFile) }
    } catch (error) {
      throw new UpstreamTlsError(`读不到 caFile ${config.caFile}：${reasonOf(error)}`)
    }
  }
  if (config.targetVerify === 'fingerprint') {
    if (config.fingerprintSha256 !== null) return { fingerprint: config.fingerprintSha256 }
    if (config.fingerprintFromRuntime) {
      if (runtimeCertFile === undefined) {
        throw new UpstreamTlsError('无法钉住上游证书：DSH 没有用 --tls-cert 启动，读不到它的证书')
      }
      return { fingerprint: await fingerprintOf(runtimeCertFile) }
    }
    throw new UpstreamTlsError('targetVerify 为 fingerprint 时必须给出 fingerprintSha256')
  }
  return {}
}

/**
 * 用一份已建立的 TLS socket 校验对端叶子证书。
 * @param socket - 已 `secureConnect` 的 socket。
 * @param expected - 期望的指纹（大写、冒号分隔）。
 * @throws {@link UpstreamTlsError} 上游没有证书或指纹不一致时。
 */
function assertFingerprint(socket: TLSSocket, expected: string): void {
  const peer = socket.getPeerCertificate()
  const actual = peer?.fingerprint256
  if (actual === undefined) throw new UpstreamTlsError('上游没有给出可校验的证书')
  if (actual.toUpperCase() !== expected.toUpperCase()) {
    throw new UpstreamTlsError(`上游证书指纹不匹配：期望 ${expected}，实际 ${actual}`)
  }
}

/**
 * 把上游 TLS 材料翻成 `node:tls` 的连接选项。
 *
 * 指纹模式显式关掉链验证：证书本身链不到公共根，能证明它没被替换的只有指纹，
 * 让 `node:tls` 先尝试 PKI 验证只会得到一个与配置无关的报错。
 */
export function tlsConnectionOptions(target: UpstreamTarget): ConnectionOptions {
  const fingerprint = target.tls.fingerprint
  return {
    host: target.host,
    port: target.port,
    ...(fingerprint === undefined ? {} : { rejectUnauthorized: false }),
    ...(target.tls.ca === undefined ? {} : { ca: target.tls.ca }),
  }
}

/**
 * 建立一条到上游的 TCP / TLS 连接，并在这里完成全部校验。
 *
 * WebSocket 与其它 Upgrade 协议用这个函数：拿到 socket 就能直接写握手请求，
 * 不会出现「握手已经发出去才发现证书不对」的中间态。
 * @param target - 上游地址、协议与 TLS 材料。
 * @returns 已连接、HTTPS 时也已校验过的 socket。
 * @throws {@link UpstreamTlsError} 握手、证书验证或指纹比对失败时。
 */
export async function connectUpstream(target: UpstreamTarget): Promise<Socket> {
  if (target.protocol === 'http') {
    const { connect } = await import('node:net')
    return await new Promise<Socket>((resolve, reject) => {
      const socket = connect({ host: target.host, port: target.port })
      socket.once('connect', () => {
        socket.removeListener('error', reject)
        resolve(socket)
      })
      socket.once('error', reject)
    })
  }

  return await new Promise<TLSSocket>((resolve, reject) => {
    const socket = tlsConnect(tlsConnectionOptions(target))
    let settled = false
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      socket.destroy()
      reject(new UpstreamTlsError(`无法与上游建立 HTTPS 连接：${reasonOf(error)}`, { cause: error }))
    }

    socket.once('error', fail)
    socket.once('secureConnect', () => {
      if (settled) return
      try {
        if (target.tls.fingerprint !== undefined) assertFingerprint(socket, target.tls.fingerprint)
      } catch (error) {
        fail(error)
        return
      }
      settled = true
      socket.removeListener('error', fail)
      resolve(socket)
    })
  })
}

/** `http.request` 需要的 Agent 形态。 */
export type UpstreamAgent = HttpAgent

/**
 * 为普通 HTTP 转发建立 Agent。
 *
 * HTTPS 上游返回一个覆写了 `createConnection` 的 `https.Agent`：它在握手完成、
 * 指纹比对通过后才把 socket 交回给请求层。明文上游直接用 `http.Agent`。
 * @param target - 上游地址、协议与 TLS 材料。
 * @param options.keepAlive - 是否复用连接；DSH 的实时连接长期占用，默认复用。
 * @returns 带 `destroy()` 的 Agent 实例。
 */
export function createUpstreamAgent(target: UpstreamTarget, options?: { keepAlive?: boolean }): UpstreamAgent {
  const keepAlive = options?.keepAlive ?? true
  if (target.protocol === 'http') return new HttpAgent({ keepAlive })

  const fingerprint = target.tls.fingerprint
  const ca = target.tls.ca
  class VerifiedAgent extends HttpsAgent {
    override createConnection(
      options: Parameters<HttpsAgent['createConnection']>[0],
      callback?: Parameters<HttpsAgent['createConnection']>[1],
    ): TLSSocket {
      const socket = tlsConnect({
        host: options.host ?? target.host,
        port: Number(options.port ?? target.port),
        ...(fingerprint === undefined ? {} : { rejectUnauthorized: false }),
        ...(ca === undefined ? {} : { ca }),
      })
      let settled = false
      socket.once('secureConnect', () => {
        if (settled) return
        settled = true
        // 先把 socket 交给请求层，下一个 tick 再校验：`http` 的内部在
        // `createConnection` 回调里拿到错误时只会统一报 ECONNRESET，真正的
        // 失败原因会丢掉。手持式错误（`destroy(error)`）才会原样冒到 `error` 事件上。
        callback?.(null, socket as Duplex)
        if (fingerprint === undefined) return
        setImmediate(() => {
          if (socket.destroyed) return
          try {
            assertFingerprint(socket, fingerprint)
          } catch (error) {
            socket.destroy(error instanceof Error ? error : new UpstreamTlsError(reasonOf(error)))
          }
        })
      })
      socket.once('error', (error) => {
        if (settled) return
        settled = true
        callback?.(error, undefined as never)
      })
      return socket
    }
  }

  return new VerifiedAgent({ keepAlive })
}

/**
 * 计算一份 DER / PEM 证书的指纹。
 * @param certificate - PEM 文本或 DER 字节。
 * @returns 大写、冒号分隔的 SHA-256 指纹。
 */
export function sha256Fingerprint(certificate: Buffer | string): string {
  const der = typeof certificate === 'string'
    ? Buffer.from(certificate.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64')
    : certificate
  return createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g)?.join(':') ?? ''
}
