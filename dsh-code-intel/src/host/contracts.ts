/**
 * Host 半部用到的 DSH 服务与传输的最小结构契约。
 *
 * 插件在运行时只调用这些成员；用结构类型而不是值导入宿主包，既让假实现
 * 可以直接用于单测，也避免把 DSH 内部模块图拖进运行期解析。
 */
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'
import type {
  WorkspaceFileRange,
  WorkspaceFileScope,
  WorkspaceFileStat,
  WorkspaceFileText,
  WorkspaceFileWatchFrame,
  WorkspaceFileBytes,
  WorkspaceByteReadOptions,
} from '@deepseek-ai/dsh-api-workspace-files'

/** 与 workspaceFiles.scopeOf 参数相同的品牌化 Session id 类型。 */
export type SessionIdLike = Parameters<import('@deepseek-ai/dsh-api-workspace-files').WorkspaceFiles['scopeOf']>[0]

/** 日志服务的最小形状。 */
export interface LoggerLike {
  debug?(message: string): void
  info?(message: string): void
  warn?(message: string, error?: unknown): void
}

/** `ctx.workspaceFiles` 里本插件用到的成员。 */
export interface WorkspaceFilesLike {
  scopeOf(sessionId: SessionIdLike, signal?: AbortSignal): Promise<WorkspaceFileScope | undefined>
  read(workspaceFileScope: WorkspaceFileScope, path: string, range: WorkspaceFileRange, signal: AbortSignal): Promise<WorkspaceFileText>
  stat(workspaceFileScope: WorkspaceFileScope, path: string, signal: AbortSignal): Promise<WorkspaceFileStat>
  changes(workspaceFileScope: WorkspaceFileScope, path: string, signal: AbortSignal): AsyncIterable<WorkspaceFileWatchFrame>
  readBytes?(workspaceFileScope: WorkspaceFileScope, path: string, options: WorkspaceByteReadOptions, signal: AbortSignal): Promise<WorkspaceFileBytes>
}

/** `ctx.subprocess` 里本插件用到的成员。 */
export interface SubprocessLike {
  resolveExecutable(command: string, env?: Readonly<Record<string, string>>, signal?: AbortSignal): Promise<string>
  spawn(spec: SubprocessSpawnSpec): SubprocessHandle
}

/** 已认证的 Peer；只关心是否本机 owner。 */
export interface WebPeer {
  readonly principal?: { readonly kind?: string }
}

/** `ctx.webServer.registerUpgrade` 的路由形状。 */
export interface UpgradeRouteLike {
  readonly path: string
  readonly auth?: 'anonymous' | 'required' | 'deny'
  readonly handler: (req: IncomingMessage, socket: Duplex, head: Buffer, peer?: WebPeer) => void | Promise<void>
}

/** `ctx.webServer` 里本插件用到的成员。 */
export interface WebServerLike {
  registerUpgrade(route: UpgradeRouteLike): () => void
}

/** 宿主 Context 的最小契约。 */
export interface HostContext {
  effect(callback: () => (() => void | Promise<void>) | void, label?: string): void
  logger?: LoggerLike
  webServer: WebServerLike
  workspaceFiles: WorkspaceFilesLike
  subprocess: SubprocessLike
}

/** WebSocket 就绪状态：与 `ws` 的 OPEN 常量一致。 */
export const WS_OPEN = 1

/** `ws` 包 WebSocket 的最小结构。 */
export interface WebSocketLike {
  readonly readyState: number
  readonly bufferedAmount: number
  on(event: string, listener: (...args: any[]) => void): unknown
  once(event: string, listener: (...args: any[]) => void): unknown
  send(data: string, callback?: (error?: Error | null) => void): void
  close(code?: number, reason?: string): void
  terminate(): void
  ping?(): void
}

/** `ws` 包 WebSocketServer（noServer 模式）的最小结构。 */
export interface WebSocketServerLike {
  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    callback: (socket: WebSocketLike) => void,
  ): void
  close?(callback?: () => void): void
}

/** 创建 noServer WebSocketServer 的工厂；单测可注入假实现。 */
export type WebSocketServerFactory = () => WebSocketServerLike

/** 自定义升级路由处理器；与 WebServerLike.registerUpgrade 的 handler 形状一致。 */
export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer, peer?: WebPeer) => void
