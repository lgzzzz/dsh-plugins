/**
 * 反向代理本体：一个独立的 `node:http` 监听器，把请求（含 WebSocket 升级）转发到上游。
 *
 * 生命周期由插件 `ctx.effect` 持有；面板通过 {@link ReverseProxy.status} 读取运行状态。
 * HTTP 与 WebSocket 都改写 Host / 同源 Origin，让 DSH 的浏览器信任检查把请求当作本机请求。
 */

import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { connect as netConnect, type Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { formatAuthority, type ResolvedConfig } from './config.ts'
import {
  buildUpgradeRequest,
  requestHeaders,
  requestTarget,
  responseHeaders,
  type ForwardContext,
} from './headers.ts'
import { accessUrls, errorMessage } from './net.ts'

/** 插件日志面：只用到 info / warn，便于测试注入静默实现。 */
export interface ProxyLogger {
  info(message: string): void
  warn(message: string): void
}

/** 运行阶段。 */
export type ProxyPhase = 'stopped' | 'starting' | 'running' | 'error'

/** 自上次成功启动以来的累计计数。 */
export interface ProxyCounters {
  /** 普通 HTTP 请求数。 */
  requests: number
  /** 仍在处理中的普通请求数。 */
  activeRequests: number
  /** WebSocket / 其它 upgrade 连接数。 */
  upgrades: number
  /** 仍在转发的 upgrade 连接数。 */
  activeUpgrades: number
}

/** `/reverse-proxy-api` 返回的完整快照。 */
export interface ProxyStatus {
  phase: ProxyPhase
  listen: {
    host: string
    port: number
    /** `host:port`；IPv6 带方括号。 */
    authority: string
  }
  target: {
    host: string
    port: number
    authority: string
    /** `http://host:port`。 */
    origin: string
  }
  /** 当前可用的访问 URL；未运行时为空。 */
  addresses: string[]
  /** 启动时刻（毫秒时间戳）；未运行时为 null。 */
  startedAt: number | null
  /** 已运行毫秒数；未运行时为 0。 */
  uptimeMs: number
  /** 最近一条请求 / 升级的时刻。 */
  lastRequestAt: number | null
  counters: ProxyCounters
  /** 最近一次启动失败或转发错误。 */
  lastError: string | null
}

/** 空计数器。 */
function emptyCounters(): ProxyCounters {
  return { requests: 0, activeRequests: 0, upgrades: 0, activeUpgrades: 0 }
}

/** 反向代理监听器。 */
export class ReverseProxy {
  private readonly config: ResolvedConfig
  private readonly logger: ProxyLogger | undefined
  private server: Server | null = null
  private phase: ProxyPhase = 'stopped'
  private startPromise: Promise<void> | null = null
  private startedAt: number | null = null
  private listeningPort: number | null = null
  private lastRequestAt: number | null = null
  private lastError: string | null = null
  private counters: ProxyCounters = emptyCounters()
  private readonly sockets = new Set<Socket>()

  /**
   * @param config - 已归一化的监听与目标配置。
   * @param logger - 可选日志面；测试可省略。
   */
  constructor(config: ResolvedConfig, logger?: ProxyLogger) {
    this.config = config
    this.logger = logger
  }

  /** 当前运行状态快照。 */
  status(): ProxyStatus {
    const running = this.phase === 'running'
    const port = this.listeningPort ?? this.config.listenPort
    return {
      phase: this.phase,
      listen: {
        host: this.config.listenHost,
        port,
        authority: formatAuthority(this.config.listenHost, port),
      },
      target: {
        host: this.config.targetHost,
        port: this.config.targetPort,
        authority: this.config.targetAuthority,
        origin: this.config.targetOrigin,
      },
      addresses: running ? accessUrls(this.config, port) : [],
      startedAt: this.startedAt,
      uptimeMs: running && this.startedAt !== null ? Date.now() - this.startedAt : 0,
      lastRequestAt: this.lastRequestAt,
      counters: { ...this.counters },
      lastError: this.lastError,
    }
  }

  /**
   * 开始监听。已在运行时直接返回；失败时进入 `error` 状态并抛出，插件本身不因此卸载。
   * @throws 端口占用、地址不可用等监听错误。
   */
  async start(): Promise<void> {
    if (this.phase === 'running') return
    if (this.phase === 'starting' && this.startPromise !== null) {
      await this.startPromise
      return
    }
    if (this.server !== null) await this.stop()

    this.phase = 'starting'
    this.lastError = null
    this.counters = emptyCounters()
    this.startedAt = null
    this.listeningPort = null

    const server = createServer((request, response) => {
      this.handleRequest(request, response)
    })
    server.requestTimeout = 0
    server.timeout = 0
    server.headersTimeout = 60_000
    server.on('upgrade', (request, socket, head) => {
      this.handleUpgrade(request, socket, head)
    })
    server.on('connection', (socket) => {
      this.sockets.add(socket)
      socket.once('close', () => {
        this.sockets.delete(socket)
      })
    })
    server.on('clientError', (error, socket) => {
      this.logger?.warn(`[dsh-reverse-proxy] 客户端请求格式错误：${error.message}`)
      if (socket.writable) {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      } else {
        socket.destroy()
      }
    })
    this.server = server

    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (): boolean => {
        if (settled) return false
        settled = true
        server.off('error', onError)
        server.off('listening', onListening)
        return true
      }
      const onError = (error: Error): void => {
        if (!finish()) return
        this.phase = 'error'
        this.startedAt = null
        this.lastError = errorMessage(error)
        reject(error)
      }
      const onListening = (): void => {
        if (!finish()) return
        const address = server.address()
        this.listeningPort = address !== null && typeof address === 'object'
          ? address.port
          : this.config.listenPort
        this.phase = 'running'
        this.startedAt = Date.now()
        server.on('error', (error) => {
          this.lastError = errorMessage(error)
          if (!server.listening) this.phase = 'error'
          this.logger?.warn(`[dsh-reverse-proxy] 监听错误：${this.lastError}`)
        })
        this.logger?.info(
          `[dsh-reverse-proxy] 监听 ${formatAuthority(this.config.listenHost, this.listeningPort ?? this.config.listenPort)}`
          + ` → ${this.config.targetOrigin}`,
        )
        resolve()
      }
      server.once('error', onError)
      server.once('listening', onListening)
      try {
        server.listen(this.config.listenPort, this.config.listenHost)
      } catch (error) {
        onError(error as Error)
      }
    })

    try {
      await this.startPromise
    } catch (error) {
      this.logger?.warn(`[dsh-reverse-proxy] 启动失败：${errorMessage(error)}`)
      throw error
    } finally {
      this.startPromise = null
    }
  }

  /** 停止监听并断开所有现有连接（含 WebSocket）。可重复调用。 */
  async stop(): Promise<void> {
    const pending = this.startPromise
    if (pending !== null) {
      try {
        await pending
      } catch {
        // 启动失败时也继续关闭残留的 server。
      }
    }

    const server = this.server
    this.server = null
    this.phase = 'stopped'
    this.startedAt = null
    this.listeningPort = null
    this.counters.activeRequests = 0
    this.counters.activeUpgrades = 0
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()

    if (server === null || !server.listening) return
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
      server.closeAllConnections()
    })
    this.logger?.info('[dsh-reverse-proxy] 已停止监听')
  }

  /** 先停再起；面板的「重试」走这里。 */
  async restart(): Promise<void> {
    await this.stop()
    await this.start()
  }

  /** 普通 HTTP 请求的转发。 */
  private handleRequest(request: IncomingMessage, response: ServerResponse): void {
    if (this.phase !== 'running') {
      this.writePlainResponse(response, 503, 'dsh-reverse-proxy is not running\n')
      return
    }

    const settle = this.beginRequest()
    response.once('close', settle)
    const context = this.forwardContext(request)
    let clientGone = false

    let targetRequest: ClientRequest
    try {
      targetRequest = httpRequest({
        host: this.config.targetHost,
        port: this.config.targetPort,
        method: request.method,
        path: requestTarget(request.url),
        headers: requestHeaders(request.headers, context),
      })
    } catch (error) {
      this.recordError(error)
      this.writePlainResponse(response, 502, 'dsh-reverse-proxy could not build the upstream request\n')
      return
    }

    targetRequest.on('response', (upstream) => {
      // 上游可达并给出了响应：上一次转发错误不再代表当前状态。
      this.lastError = null
      try {
        response.writeHead(upstream.statusCode ?? 502, responseHeaders(upstream.headers, context))
      } catch (error) {
        this.recordError(error)
        upstream.resume()
        response.destroy()
        return
      }
      upstream.pipe(response)
      upstream.on('error', (error) => {
        if (clientGone) return
        this.recordError(error)
        response.destroy()
      })
      response.on('close', () => {
        if (!upstream.complete) upstream.destroy()
      })
    })

    targetRequest.on('error', (error) => {
      // 客户端主动 disconnect 时，销毁上游请求也会触发 ECONNRESET；这不是代理故障。
      if (clientGone) return
      this.recordError(error)
      if (response.headersSent) response.destroy()
      else this.writePlainResponse(response, 502, 'dsh-reverse-proxy could not reach the upstream\n')
    })

    request.on('error', () => {
      clientGone = true
      targetRequest.destroy()
    })
    request.on('close', () => {
      if (request.complete) return
      clientGone = true
      targetRequest.destroy()
    })
    response.on('close', () => {
      if (response.writableEnded) return
      clientGone = true
      targetRequest.destroy()
    })
    request.pipe(targetRequest)
  }

  /** WebSocket / 其它 Upgrade 的原始 TCP 转发。 */
  private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.phase !== 'running') {
      this.rejectUpgrade(socket, 503)
      return
    }

    const settle = this.beginUpgrade()
    const context = this.forwardContext(request)
    socket.pause()
    const upstream = netConnect({ host: this.config.targetHost, port: this.config.targetPort })
    upstream.setNoDelay(true)
    let connected = false
    let clientGone = false

    const fail = (error: unknown): void => {
      // 建连失败才算故障；101 之后的断开是连接生命周期，不写进面板的「最近错误」。
      if (!connected && !clientGone) this.recordError(error)
      if (!connected) this.rejectUpgrade(socket, 502)
      else socket.destroy()
      upstream.destroy()
      settle()
    }

    upstream.once('connect', () => {
      connected = true
      this.lastError = null
      try {
        upstream.write(buildUpgradeRequest(request, context))
        if (head.length > 0) upstream.write(head)
      } catch (error) {
        fail(error)
        return
      }
      upstream.pipe(socket)
      socket.pipe(upstream)
      socket.resume()
    })
    upstream.on('error', fail)
    upstream.on('close', () => {
      if (!socket.destroyed) socket.end()
      settle()
    })
    socket.on('error', () => {
      clientGone = true
      upstream.destroy()
      settle()
    })
    socket.on('close', () => {
      clientGone = true
      upstream.destroy()
      settle()
    })
  }

  /** 组装转发上下文：Host 缺省时退回上游 authority，避免空 Host 打崩 URL 解析。 */
  private forwardContext(request: IncomingMessage): ForwardContext {
    const incomingHost = request.headers.host ?? this.config.targetAuthority
    const remoteAddress = request.socket.remoteAddress
    return {
      targetAuthority: this.config.targetAuthority,
      targetOrigin: this.config.targetOrigin,
      incomingHost,
      ...(remoteAddress === undefined ? {} : { remoteAddress }),
    }
  }

  /** 开始一条 HTTP 请求的计数；返回只生效一次的结束函数。 */
  private beginRequest(): () => void {
    this.counters.requests += 1
    this.counters.activeRequests += 1
    this.lastRequestAt = Date.now()
    let settled = false
    return () => {
      if (settled) return
      settled = true
      this.counters.activeRequests = Math.max(0, this.counters.activeRequests - 1)
    }
  }

  /** 开始一条 Upgrade 连接的计数；返回只生效一次的结束函数。 */
  private beginUpgrade(): () => void {
    this.counters.upgrades += 1
    this.counters.activeUpgrades += 1
    this.lastRequestAt = Date.now()
    let settled = false
    return () => {
      if (settled) return
      settled = true
      this.counters.activeUpgrades = Math.max(0, this.counters.activeUpgrades - 1)
    }
  }

  /** 记录最近一次错误；同一文本只写一条日志，避免上游宕机时刷屏。 */
  private recordError(error: unknown): void {
    const text = errorMessage(error)
    if (this.lastError !== text) this.logger?.warn(`[dsh-reverse-proxy] ${text}`)
    this.lastError = text
  }

  /** 向普通 HTTP 响应写一段纯文本错误。 */
  private writePlainResponse(response: ServerResponse, status: number, message: string): void {
    if (response.headersSent) {
      response.destroy()
      return
    }
    response.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'content-length': String(Buffer.byteLength(message)),
      'cache-control': 'no-store',
      connection: 'close',
    })
    response.end(message)
  }

  /** 在 Upgrade 握手阶段直接回一个纯文本错误并关闭连接。 */
  private rejectUpgrade(socket: Duplex, status: 502 | 503): void {
    if (!socket.writable) {
      socket.destroy()
      return
    }
    const message = status === 502
      ? 'dsh-reverse-proxy could not reach the upstream\n'
      : 'dsh-reverse-proxy is not running\n'
    socket.end(
      `HTTP/1.1 ${status} ${status === 502 ? 'Bad Gateway' : 'Service Unavailable'}\r\n`
      + 'Content-Type: text/plain; charset=utf-8\r\n'
      + `Content-Length: ${Buffer.byteLength(message)}\r\n`
      + 'Cache-Control: no-store\r\n'
      + 'Connection: close\r\n\r\n'
      + message,
    )
  }
}
