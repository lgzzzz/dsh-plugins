/**
 * 单个语言服务子进程与 vscode-jsonrpc 连接。
 *
 * 只负责启动、JSON-RPC 收发、处理服务端主动请求/通知与退出收敛；进程复用、
 * 初始化排队、文档与订阅生命周期由上层管理。stdin/stdout 走原始 pipe，
 * stderr 用有界 collect 只保留尾部用于崩溃诊断。
 */
import { StreamMessageReader, StreamMessageWriter, CancellationTokenSource, RequestType, RequestType0, createMessageConnection, type CancellationToken, type MessageConnection } from 'vscode-jsonrpc/node'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import type { LanguageProfile } from '../shared/languages.ts'
import type { LoggerLike, SubprocessLike } from './contracts.ts'
import { CodeIntelError, messageOf } from './errors.ts'

/** 子进程退出事实。 */
export interface LspExitInfo {
  readonly exitCode: number | null
  readonly signal: string | null
  /** stderr 尾部文本。 */
  readonly stderr: string
  /** 启动/提供方失败时的原始异常；正常退出时不存在。 */
  readonly error?: unknown
}

/** 语言服务向 Host 送达的回调；在 listen 之前注册。 */
export interface LspProcessHooks {
  /** 回答 workspace/configuration：返回该 profile 的 initializationOptions 或 null。 */
  configuration(): unknown
  /** 回答 workspace/workspaceFolders。 */
  workspaceFolders(): readonly { readonly uri: string; readonly name: string }[]
  /** textDocument/publishDiagnostics 参数。 */
  onDiagnostics(params: unknown): void
  /** $/progress 的 token 与 value。 */
  onProgress(token: string | number, value: unknown): void
  /** 子进程退出（含启动失败）。只调用一次。 */
  onExit(info: LspExitInfo): void
  /** window/logMessage 或 window/showMessage。 */
  onLog?(message: string, type: number | undefined): void
  /** client/registerCapability 的参数；本插件不实现 watched-files，仅记录。 */
  onRegisterCapability?(params: unknown): void
  /** experimental/serverStatus（rust-analyzer）。 */
  onServerStatus?(params: unknown): void
}

/** 启动参数。 */
export interface LspProcessOptions {
  readonly profile: LanguageProfile
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly subprocess: SubprocessLike
  readonly logger?: LoggerLike
  readonly hooks: LspProcessHooks
}

/** 子进程终止宽限（TERM 到 KILL）。 */
export const SUBPROCESS_GRACE_MS = 2000
/** stderr 尾部收集上限。 */
export const STDERR_MAX_BYTES = 64 * 1024

const WORKSPACE_REFRESH_METHODS = [
  'workspace/codeLens/refresh',
  'workspace/semanticTokens/refresh',
  'workspace/inlayHint/refresh',
  'workspace/diagnostic/refresh',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 安全调用日志。 */
function logSafely(logger: LoggerLike | undefined, level: 'warn' | 'debug' | 'info', message: string, error?: unknown): void {
  try {
    if (level === 'warn') logger?.warn?.(message, error)
    else if (level === 'info') logger?.info?.(message)
    else logger?.debug?.(message)
  } catch {
    // 日志故障不能打断语言服务生命周期。
  }
}

/** 读取 collect 模式 stderr 的尾部文本。 */
function stderrTail(handle: SubprocessHandle): string {
  try {
    return handle.collected.stderr?.readFrom(0).text ?? ''
  } catch {
    return ''
  }
}

/** 单个语言服务进程与连接。 */
export class LspProcess {
  readonly profile: LanguageProfile
  readonly handle: SubprocessHandle
  readonly connection: MessageConnection
  readonly exited: Promise<LspExitInfo>
  private readonly hooks: LspProcessHooks
  private readonly logger: LoggerLike | undefined
  private readonly pending = new Set<{ reject(error: unknown): void }>()
  private alive = true
  private stopping = false
  private exitInfo: LspExitInfo | undefined
  private resolveExit: ((info: LspExitInfo) => void) | undefined

  /**
   * 启动一个子进程并建立 JSON-RPC 连接；spawn 失败会同步抛出，由调用方分类。
   * @param options - 进程、流与回调配置。
   */
  constructor(options: LspProcessOptions) {
    this.profile = options.profile
    this.hooks = options.hooks
    this.logger = options.logger
    const handle = options.subprocess.spawn({
      argv: [...options.argv],
      cwd: options.cwd,
      stdio: {
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: { maxBytes: STDERR_MAX_BYTES },
      },
      graceMs: SUBPROCESS_GRACE_MS,
      ...(options.env === undefined ? {} : { env: { ...options.env } }),
    })
    this.handle = handle
    // 构造期间即使因缺流或协议失败提前抛错，也不能让 done 的拒绝变成未处理拒绝。
    void handle.done.catch(() => {})
    if (handle.stdin === undefined || handle.stdout === undefined) {
      try { handle.terminate() } catch { /* 启动失败时进程可能已退出 */ }
      throw new CodeIntelError('server-start-failed', '语言服务没有可用的 stdin/stdout 管道')
    }
    // 避免子进程退出后写管道产生未处理的流错误。
    handle.stdin.on('error', (error: unknown) => logSafely(this.logger, 'debug', `[${this.profile}] stdin error: ${messageOf(error)}`))
    handle.stdout.on('error', (error: unknown) => logSafely(this.logger, 'debug', `[${this.profile}] stdout error: ${messageOf(error)}`))

    const logger = {
      error: (message: string): void => logSafely(this.logger, 'warn', `[${this.profile}] jsonrpc: ${message}`),
      warn: (message: string): void => logSafely(this.logger, 'warn', `[${this.profile}] jsonrpc: ${message}`),
      info: (message: string): void => logSafely(this.logger, 'debug', `[${this.profile}] jsonrpc: ${message}`),
      log: (message: string): void => logSafely(this.logger, 'debug', `[${this.profile}] jsonrpc: ${message}`),
    }
    this.connection = createMessageConnection(
      new StreamMessageReader(handle.stdout),
      new StreamMessageWriter(handle.stdin),
      logger,
    )
    this.registerHandlers()
    this.connection.listen()

    this.exited = new Promise<LspExitInfo>((resolve) => { this.resolveExit = resolve })
    void handle.done.then(
      outcome => ({ exitCode: outcome.exitCode, signal: outcome.signal, error: undefined as unknown }),
      error => ({ exitCode: null, signal: null, error }),
    ).then(({ exitCode, signal, error }) => {
      this.alive = false
      const info: LspExitInfo = {
        exitCode,
        signal,
        stderr: stderrTail(handle),
        ...(error === undefined ? {} : { error }),
      }
      this.exitInfo = info
      const message = error === undefined
        ? `language server exited (code ${String(exitCode)}, signal ${String(signal)})${info.stderr.trim().length > 0 ? `: ${info.stderr.trim().slice(0, 400)}` : ''}`
        : `language server failed: ${messageOf(error)}${info.stderr.trim().length > 0 ? `: ${info.stderr.trim().slice(0, 400)}` : ''}`
      this.failPending(new CodeIntelError(this.stopping ? 'server-stopped' : 'server-crashed', message))
      try { this.connection.dispose() } catch { /* 连接已关闭 */ }
      this.resolveExit?.(info)
      try {
        this.hooks.onExit(info)
      } catch (hookError) {
        logSafely(this.logger, 'warn', `[${this.profile}] onExit hook failed: ${messageOf(hookError)}`)
      }
    })
  }

  /** 注册服务端主动请求与通知。 */
  private registerHandlers(): void {
    const plan = (): unknown => {
      try { return this.hooks.configuration() } catch { return null }
    }
    this.connection.onRequest('workspace/configuration', (params: unknown) => {
      const items = isRecord(params) && Array.isArray(params.items) ? params.items : []
      const configured = plan()
      return items.map(() => configured === undefined ? null : configured)
    })
    this.connection.onRequest('window/workDoneProgress/create', () => null)
    this.connection.onRequest('client/registerCapability', (params: unknown) => {
      try { this.hooks.onRegisterCapability?.(params) } catch { /* 记录失败不影响回答 */ }
      return null
    })
    this.connection.onRequest('client/unregisterCapability', () => null)
    this.connection.onRequest('workspace/workspaceFolders', () => {
      try { return this.hooks.workspaceFolders() } catch { return null }
    })
    // 只读插件：任何编辑请求都明确拒绝，不落盘。
    this.connection.onRequest('workspace/applyEdit', () => ({ applied: false }))
    this.connection.onRequest('window/showMessageRequest', () => null)
    for (const method of WORKSPACE_REFRESH_METHODS) this.connection.onRequest(method, () => null)

    this.connection.onNotification('textDocument/publishDiagnostics', (params: unknown) => {
      try { this.hooks.onDiagnostics(params) } catch (error) {
        logSafely(this.logger, 'warn', `[${this.profile}] diagnostics hook failed: ${messageOf(error)}`)
      }
    })
    this.connection.onNotification('$/progress', (params: unknown) => {
      if (!isRecord(params)) return
      const token = params.token
      if (typeof token !== 'string' && typeof token !== 'number') return
      try { this.hooks.onProgress(token, params.value) } catch (error) {
        logSafely(this.logger, 'warn', `[${this.profile}] progress hook failed: ${messageOf(error)}`)
      }
    })
    this.connection.onNotification('window/logMessage', (params: unknown) => {
      if (isRecord(params) && typeof params.message === 'string') {
        try { this.hooks.onLog?.(params.message, typeof params.type === 'number' ? params.type : undefined) } catch { /* 忽略日志回调失败 */ }
      }
    })
    this.connection.onNotification('window/showMessage', (params: unknown) => {
      if (isRecord(params) && typeof params.message === 'string') {
        try { this.hooks.onLog?.(params.message, typeof params.type === 'number' ? params.type : undefined) } catch { /* 忽略 */ }
      }
    })
    this.connection.onNotification('experimental/serverStatus', (params: unknown) => {
      try { this.hooks.onServerStatus?.(params) } catch { /* 忽略 */ }
    })
    this.connection.onError(([error]) => {
      logSafely(this.logger, 'warn', `[${this.profile}] jsonrpc error: ${messageOf(error)}`)
    })
  }

  /** 当前进程是否仍在运行。 */
  isAlive(): boolean {
    return this.alive
  }

  /** 最近一次退出事实（退出后可用）。 */
  getExitInfo(): LspExitInfo | undefined {
    return this.exitInfo
  }

  /** 标记为主动停止；之后退出不再按崩溃分类。 */
  markStopping(): void {
    this.stopping = true
  }

  /** 当前失败时使用的错误。 */
  deadError(): CodeIntelError {
    return new CodeIntelError(this.stopping ? 'server-stopped' : 'server-crashed', 'language server is not running')
  }

  /** 令所有在途请求失败（进程退出/重启时调用）。 */
  failPending(error: Error): void {
    const entries = [...this.pending]
    this.pending.clear()
    for (const entry of entries) {
      try { entry.reject(error) } catch { /* 调用方已拒绝 */ }
    }
  }

  /**
   * 向服务发请求。
   * @param method - LSP 方法名。
   * @param params - 参数；undefined 表示无参数请求（如 shutdown）。
   * @param token - 取消令牌；触发时由 vscode-jsonrpc 发送 $/cancelRequest。
   * @returns 服务响应；进程退出/停止时以 CodeIntelError 拒绝。
   */
  request<R = unknown>(method: string, params: unknown, token?: CancellationToken): Promise<R> {
    if (!this.alive) return Promise.reject(this.deadError())
    let wire: Promise<R>
    try {
      wire = params === undefined
        ? this.connection.sendRequest<R, unknown>(new RequestType0<R, unknown>(method), token)
        : this.connection.sendRequest<unknown, R, unknown>(new RequestType<unknown, R, unknown>(method), params, token)
    } catch (error) {
      return Promise.reject(error)
    }
    return new Promise<R>((resolve, reject) => {
      const entry = { reject }
      this.pending.add(entry)
      wire.then(
        (value) => {
          this.pending.delete(entry)
          resolve(value)
        },
        (error) => {
          this.pending.delete(entry)
          reject(error)
        },
      )
    })
  }

  /**
   * 发送通知；进程已退出时静默忽略并记录。
   * @param method - LSP 通知方法。
   * @param params - 通知参数；undefined 表示不带参数。
   */
  notify(method: string, params?: unknown): void {
    if (!this.alive) return
    try {
      const pending = params === undefined
        ? this.connection.sendNotification(method)
        : this.connection.sendNotification(method, params)
      void pending.catch((error: unknown) => {
        logSafely(this.logger, 'warn', `[${this.profile}] notification ${method} failed: ${messageOf(error)}`)
      })
    } catch (error) {
      logSafely(this.logger, 'warn', `[${this.profile}] notification ${method} failed: ${messageOf(error)}`)
    }
  }

  /** 请求子进程组终止（TERM 后由 subprocess provider 在 grace 后 KILL）。 */
  terminate(): void {
    try { this.handle.terminate() } catch { /* 已退出 */ }
  }

  /** 等待子进程组清空；带取消上界时返回 false 而非抛错。 */
  async waitForExit(signal?: AbortSignal): Promise<boolean> {
    try {
      return await this.handle.waitForExit(signal)
    } catch {
      return false
    }
  }
}

/**
 * 构造一个仅用于测试/适配的取消令牌源。
 * @returns 新的 CancellationTokenSource。
 */
export function createCancelSource(): CancellationTokenSource {
  return new CancellationTokenSource()
}
