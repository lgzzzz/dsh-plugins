/**
 * `/code-intel/lsp` 的升级路由与 WebSocket 接受层。
 *
 * 路由交给 DSH `webServer.registerUpgrade({ path, auth: 'required' })`：Host/Origin
 * 栅栏、Sec-Fetch-Site 与会话 cookie 认证都由 DSH 的 Connection 插件在进入本
 * handler 之前完成，handler 拿到已准入的 Peer。这里再做 owner 校验，并用 `ws`
 * 的 noServer 模式完成握手；每个连接交给 ClientConnection 解析语义协议。
 */
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer } from 'ws'
import { LSP_WS_PATH } from '../shared/protocol.ts'
import type {
  UpgradeHandler,
  UpgradeRouteLike,
  WebPeer,
  WebSocketLike,
  WebSocketServerFactory,
  WebSocketServerLike,
} from './contracts.ts'
import { ClientConnection, MAX_MESSAGE_BYTES } from './connection.ts'
import type { CodeIntelHost } from './host.ts'
import type { LoggerLike } from './contracts.ts'

/** 创建 WebSocket 层时可替换的依赖。 */
export interface WebSocketLayerOptions {
  readonly host: CodeIntelHost
  readonly logger?: LoggerLike
  /** 测试可注入假的 noServer WebSocketServer。 */
  readonly createServer?: WebSocketServerFactory
}

function logSafely(logger: LoggerLike | undefined, message: string, error?: unknown): void {
  try { logger?.warn?.(message, error) } catch { /* 日志故障不影响连接 */ }
}

/** 在原始 socket 上写一个拒绝响应；socket 已销毁时静默返回。 */
function writeHttpError(socket: Duplex, status: number, reason: string): void {
  if (socket.destroyed) return
  const body = reason.toLowerCase()
  const response = `HTTP/1.1 ${status} ${reason}\r\n`
    + 'Connection: close\r\n'
    + 'Cache-Control: no-store\r\n'
    + 'Content-Type: text/plain; charset=utf-8\r\n'
    + `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
  try {
    socket.end(response)
  } catch {
    try { socket.destroy() } catch { /* 已销毁 */ }
  }
}

/** 默认 noServer WebSocketServer；限制单帧大小并关闭压缩。 */
function defaultWebSocketServer(): WebSocketServerLike {
  return new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_MESSAGE_BYTES,
  }) as unknown as WebSocketServerLike
}

/** 一条升级路由及其连接生命周期。 */
export class WebSocketLayer {
  readonly handler: UpgradeHandler
  private readonly host: CodeIntelHost
  private readonly logger: LoggerLike | undefined
  private readonly wss: WebSocketServerLike
  private readonly connections = new Set<ClientConnection>()
  private nextConnectionId = 1
  private disposed = false

  /**
   * @param options - Host、日志与可替换的 WebSocketServer 工厂。
   */
  constructor(options: WebSocketLayerOptions) {
    this.host = options.host
    this.logger = options.logger
    this.wss = (options.createServer ?? defaultWebSocketServer)()
    this.handler = (req, socket, head, peer) => { this.handleUpgrade(req, socket, head, peer) }
  }

  /** 构造注册给 DSH webServer 的路由（精确路径，默认 required）。 */
  route(): UpgradeRouteLike {
    return { path: LSP_WS_PATH, auth: 'required', handler: this.handler }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, peer?: WebPeer): void {
    if (this.disposed) {
      writeHttpError(socket, 503, 'Service Unavailable')
      return
    }
    // 路由 auth 默认 required，正常不会拿到匿名 peer；owner 校验是纵深防御。
    if (peer === undefined || peer.principal?.kind !== 'owner') {
      writeHttpError(socket, 403, 'Forbidden')
      return
    }
    if (req.method !== 'GET' || typeof req.headers.upgrade !== 'string' || req.headers.upgrade.toLowerCase() !== 'websocket') {
      writeHttpError(socket, 400, 'Bad Request')
      return
    }
    if (typeof req.headers['sec-websocket-key'] !== 'string' || req.headers['sec-websocket-key'].length === 0) {
      writeHttpError(socket, 400, 'Bad Request')
      return
    }
    try {
      this.wss.handleUpgrade(req, socket, head, (ws: WebSocketLike) => {
        if (this.disposed) {
          try { ws.close(1001, 'server shutting down') } catch { /* 已关闭 */ }
          try { ws.terminate() } catch { /* 已关闭 */ }
          return
        }
        let connection: ClientConnection | undefined
        connection = new ClientConnection(
          this.nextConnectionId++,
          ws,
          this.host,
          this.host.config,
          this.logger,
          () => { if (connection !== undefined) this.connections.delete(connection) },
        )
        this.connections.add(connection)
      })
    } catch (error) {
      logSafely(this.logger, `[dsh-code-intel] WebSocket upgrade failed: ${error instanceof Error ? error.message : String(error)}`)
      try { socket.destroy() } catch { /* 已销毁 */ }
    }
  }

  /** 插件卸载时关闭全部连接；Host 的订阅与语言服务由 host.shutdown() 清理。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const connection of [...this.connections]) connection.dispose(1001, 'dsh-code-intel unloaded')
    this.connections.clear()
    try { this.wss.close?.() } catch { /* 已关闭 */ }
  }
}
