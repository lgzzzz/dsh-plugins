/**
 * 一条已认证 WebSocket 连接的语义协议层。
 *
 * 只接受 shared/protocol.ts 的 ClientMessage；负责 JSON 解析、消息大小与结构
 * 校验、并发/在途请求上限、取消与请求超时、心跳与连接清理。原始 LSP 永不出
 * 现在这条通道上。
 */
import type { ClientRequest, ErrorInfo, HostMessage, ResponseMessage } from '../shared/protocol.ts'
import type { ResolvedConfig } from './config.ts'
import type { LoggerLike, WebSocketLike } from './contracts.ts'
import { WS_OPEN } from './contracts.ts'
import { toErrorInfo } from './errors.ts'
import { normalizePosition } from './normalize.ts'
import type { ClientSession, CodeIntelHost } from './host.ts'

/** 单条入站消息上限（与 WebSocketServer 的 maxPayload 对齐）。 */
export const MAX_MESSAGE_BYTES = 1024 * 1024
/** 单连接同时在途请求上限。 */
export const MAX_PENDING_REQUESTS = 32
/** 地址长度上限（与地址解析一致）。 */
export const MAX_ADDRESS_LENGTH = 8192
/** 请求 id 长度上限。 */
export const MAX_REQUEST_ID_LENGTH = 128
/** 出站缓冲上限；超过即终止慢客户端，避免内存堆积。 */
export const MAX_BUFFERED_BYTES = 8 * 1024 * 1024
/** WebSocket 心跳间隔。 */
export const HEARTBEAT_INTERVAL_MS = 30_000
/** 连续未收到 pong 的容忍次数。 */
export const MAX_MISSED_PONGS = 2

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function logSafely(logger: LoggerLike | undefined, message: string, error?: unknown): void {
  try { logger?.warn?.(message, error) } catch { /* 日志故障不影响连接 */ }
}

function rawToString(data: unknown): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  return String(data)
}

function isAddress(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ADDRESS_LENGTH
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_REQUEST_ID_LENGTH
}

/**
 * 校验并归一一条 request 请求的负载。
 * @param value - 原始 `request` 字段。
 * @returns 合法 ClientRequest 或 undefined。
 */
export function parseClientRequest(value: unknown): ClientRequest | undefined {
  if (!isRecord(value) || typeof value.kind !== 'string') return undefined
  if (value.kind === 'documentSymbol') return { kind: 'documentSymbol' }
  if (value.kind === 'hover' || value.kind === 'definition') {
    const position = normalizePosition(value.position)
    if (position === undefined) return undefined
    return { kind: value.kind, position }
  }
  if (value.kind === 'references') {
    const position = normalizePosition(value.position)
    if (position === undefined || typeof value.includeDeclaration !== 'boolean') return undefined
    return { kind: 'references', position, includeDeclaration: value.includeDeclaration }
  }
  return undefined
}

interface PendingRequest {
  readonly controller: AbortController
  readonly timer: NodeJS.Timeout
}

/** 一条连接；同时作为 Host 眼中的 ClientSession。 */
export class ClientConnection implements ClientSession {
  readonly id: number
  private readonly socket: WebSocketLike
  private readonly host: CodeIntelHost
  private readonly config: ResolvedConfig
  private readonly logger: LoggerLike | undefined
  private readonly onClosed: (() => void) | undefined
  private readonly pending = new Map<string, PendingRequest>()
  private open = true
  private heartbeatTimer: NodeJS.Timeout | undefined
  private missedPongs = 0

  /**
   * @param id - 连接序号。
   * @param socket - 已升级的 WebSocket。
   * @param host - 语言服务 Host。
   * @param config - 归一配置。
   * @param logger - 可选日志。
   * @param onClosed - 连接清理完成后的回调。
   */
  constructor(
    id: number,
    socket: WebSocketLike,
    host: CodeIntelHost,
    config: ResolvedConfig,
    logger?: LoggerLike,
    onClosed?: () => void,
  ) {
    this.id = id
    this.socket = socket
    this.host = host
    this.config = config
    this.logger = logger
    this.onClosed = onClosed
    this.host.attach(this)
    socket.on('message', (data: unknown, isBinary: boolean) => {
      this.onMessage(data, isBinary === true)
    })
    socket.on('close', () => { this.finish(false) })
    socket.on('error', (error: unknown) => {
      logSafely(this.logger, `[connection ${this.id}] socket error: ${error instanceof Error ? error.message : String(error)}`)
      this.finish(true)
    })
    socket.on('pong', () => { this.missedPongs = 0 })
    this.startHeartbeat()
  }

  /** ClientSession：连接是否还可以发送消息。 */
  isOpen(): boolean {
    return this.open && this.socket.readyState === WS_OPEN
  }

  /** ClientSession：发送一条 HostMessage。 */
  send(message: HostMessage): void {
    if (!this.isOpen()) return
    const buffered = this.socket.bufferedAmount
    if (typeof buffered === 'number' && buffered > MAX_BUFFERED_BYTES) {
      logSafely(this.logger, `[connection ${this.id}] outbound buffer exceeded, terminating slow client`)
      this.terminate()
      return
    }
    let text: string
    try {
      text = JSON.stringify(message)
    } catch (error) {
      logSafely(this.logger, `[connection ${this.id}] failed to serialize message: ${String(error)}`)
      return
    }
    try {
      this.socket.send(text, (error?: Error | null) => {
        // `ws` 成功后以 null 调用回调，只有真正的 Error 才算失败。
        if (error != null) logSafely(this.logger, `[connection ${this.id}] send failed: ${error.message}`)
      })
    } catch (error) {
      logSafely(this.logger, `[connection ${this.id}] send threw: ${String(error)}`)
      this.terminate()
    }
  }

  /** 启动心跳；连接关闭时清理。 */
  private startHeartbeat(): void {
    if (typeof this.socket.ping !== 'function') return
    this.heartbeatTimer = setInterval(() => {
      if (!this.open) return
      if (this.missedPongs >= MAX_MISSED_PONGS) {
        logSafely(this.logger, `[connection ${this.id}] heartbeat timeout`)
        this.terminate()
        return
      }
      this.missedPongs += 1
      try { this.socket.ping?.() } catch { /* 下一轮 terminate */ }
    }, HEARTBEAT_INTERVAL_MS)
    this.heartbeatTimer.unref?.()
  }

  private onMessage(data: unknown, isBinary: boolean): void {
    if (!this.open) return
    this.missedPongs = 0
    if (isBinary) {
      this.protocolError(1003, 'text messages required')
      return
    }
    let raw: string
    try {
      raw = rawToString(data)
    } catch {
      this.protocolError(1008, 'invalid message')
      return
    }
    if (Buffer.byteLength(raw, 'utf8') > MAX_MESSAGE_BYTES) {
      this.protocolError(1009, 'message too large')
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.protocolError(1008, 'invalid json')
      return
    }
    if (!isRecord(parsed) || typeof parsed.type !== 'string') {
      this.protocolError(1008, 'invalid message')
      return
    }
    try {
      this.dispatch(parsed)
    } catch (error) {
      logSafely(this.logger, `[connection ${this.id}] dispatch failed: ${error instanceof Error ? error.message : String(error)}`)
      this.protocolError(1011, 'internal error')
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    switch (message.type) {
      case 'open': {
        const address = message.address
        if (typeof address !== 'string' || address.length === 0 || address.length > MAX_ADDRESS_LENGTH) {
          this.protocolError(1008, 'invalid open message')
          return
        }
        this.host.open(this, address)
        return
      }
      case 'close': {
        if (!isAddress(message.address)) {
          this.protocolError(1008, 'invalid close message')
          return
        }
        this.host.close(this, message.address)
        return
      }
      case 'reload': {
        if (!isAddress(message.address)) {
          this.protocolError(1008, 'invalid reload message')
          return
        }
        this.host.reload(this, message.address)
        return
      }
      case 'restart': {
        if (!isAddress(message.address)) {
          this.protocolError(1008, 'invalid restart message')
          return
        }
        this.host.restart(this, message.address)
        return
      }
      case 'cancel': {
        if (!isId(message.id)) {
          this.protocolError(1008, 'invalid cancel message')
          return
        }
        this.cancelPending(message.id)
        return
      }
      case 'request': {
        this.handleRequest(message)
        return
      }
      default:
        this.protocolError(1008, 'unknown message type')
    }
  }

  private handleRequest(message: Record<string, unknown>): void {
    const id = message.id
    if (!isId(id)) {
      this.protocolError(1008, 'invalid request id')
      return
    }
    if (this.pending.has(id)) {
      this.sendResponseError(id, { code: 'bad-request', message: 'duplicate pending request id' })
      return
    }
    if (this.pending.size >= MAX_PENDING_REQUESTS) {
      this.sendResponseError(id, { code: 'bad-request', message: 'too many pending requests' })
      return
    }
    if (!isAddress(message.address)) {
      this.sendResponseError(id, { code: 'bad-request', message: 'invalid address' })
      return
    }
    const request = parseClientRequest(message.request)
    if (request === undefined) {
      this.sendResponseError(id, { code: 'bad-request', message: 'invalid request payload' })
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const entry = this.pending.get(id)
      if (entry === undefined) return
      this.pending.delete(id)
      entry.controller.abort()
      this.sendResponseError(id, { code: 'request-timeout', message: `request timed out after ${this.config.requestTimeoutMs}ms` })
    }, this.config.requestTimeoutMs)
    timer.unref?.()
    this.pending.set(id, { controller, timer })
    const address = message.address
    let promise: Promise<import('../shared/protocol.ts').RequestResult>
    try {
      promise = this.host.request(this, address, request, controller.signal)
    } catch (error) {
      this.pending.delete(id)
      clearTimeout(timer)
      this.sendResponseError(id, toErrorInfo(error, 'internal'))
      return
    }
    promise.then(
      (result) => {
        const entry = this.pending.get(id)
        if (entry === undefined) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        this.send({ type: 'response', id, ok: true, result } satisfies ResponseMessage)
      },
      (error: unknown) => {
        const entry = this.pending.get(id)
        if (entry === undefined) return
        this.pending.delete(id)
        clearTimeout(entry.timer)
        this.sendResponseError(id, toErrorInfo(error, 'request-failed'))
      },
    )
  }

  private sendResponseError(id: string, error: ErrorInfo): void {
    const message: ResponseMessage = { type: 'response', id, ok: false, error }
    this.send(message)
  }

  private cancelPending(id: string): void {
    const entry = this.pending.get(id)
    if (entry === undefined) return
    this.pending.delete(id)
    clearTimeout(entry.timer)
    entry.controller.abort()
    this.sendResponseError(id, { code: 'request-cancelled', message: 'request cancelled by client' })
  }

  private protocolError(code: number, reason: string): void {
    logSafely(this.logger, `[connection ${this.id}] protocol error ${code}: ${reason}`)
    this.finish(false)
    try { this.socket.close(code, reason) } catch { /* 已关闭 */ }
    const timer = setTimeout(() => {
      try { this.socket.terminate() } catch { /* 已关闭 */ }
    }, 1000)
    timer.unref?.()
  }

  /** 主动终止连接（清理完成后）。 */
  terminate(): void {
    if (!this.open && this.heartbeatTimer === undefined && this.pending.size === 0) {
      try { this.socket.terminate() } catch { /* 已关闭 */ }
      return
    }
    this.finish(true)
    try { this.socket.terminate() } catch { /* 已关闭 */ }
  }

  /**
   * 卸载时从 Host 侧关闭连接：立即清理订阅与在途请求，发送 1001 关闭帧，
   * 随后强制终止未完成握手的 socket。
   * @param code - 关闭码。
   * @param reason - 关闭原因。
   */
  dispose(code = 1001, reason = 'server shutting down'): void {
    this.finish(false)
    try { this.socket.close(code, reason) } catch { /* 已关闭 */ }
    const timer = setTimeout(() => {
      try { this.socket.terminate() } catch { /* 已关闭 */ }
    }, 250)
    timer.unref?.()
  }

  /** 幂等清理：清心跳、清 pending、通知 Host 解除订阅。 */
  private finish(terminateSocket: boolean): void {
    const wasOpen = this.open
    this.open = false
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = undefined
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.controller.abort()
    }
    this.pending.clear()
    if (wasOpen) {
      this.host.detach(this)
      this.onClosed?.()
    }
    if (terminateSocket) {
      try { this.socket.terminate() } catch { /* 已关闭 */ }
    }
  }
}
