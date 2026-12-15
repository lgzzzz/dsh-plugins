/**
 * Host 语言服务管理核心。
 *
 * 共享模型：
 * - 语言服务按 (profile, workspaceRoot) 复用；每个服务持有若干共享文档
 *   （按规范化绝对路径），文档通过订阅引用计数在连接/标签之间共享。
 * - 同一文件只对所有订阅广播一次内容变化；每页连接（ClientSession）各自维护
 *   订阅版本号与在途请求。
 * - 初始化合并在服务级 ready promise 上；失败或崩溃置 failed 并保持到显式
 *   restart；最后一个文档关闭后空闲 serverIdleMs 回收。
 * - 文件监听按订阅建立，读取统一走 workspaceFiles；工作区外文件只发送文本
 *   与 failed 状态，不启动语言服务。
 */
import { basename, resolve } from 'node:path'
import { CancellationTokenSource, type CancellationToken } from 'vscode-jsonrpc/node'
import { setTimeout as delay } from 'node:timers/promises'
import {
  CODE_INTEL_ID,
  NO_CAPABILITIES,
  type ClientRequest,
  type DiagnosticItem,
  type DocumentChangedMessage,
  type DocumentMessage,
  type ErrorInfo,
  type HostMessage,
  type LanguageId,
  type LanguageProfile,
  type LocationItem,
  type RequestResult,
  type ServerCapabilities,
  type ServerProgress,
  type ServerState,
  type ServerStatus,
  type ServerStatusMessage,
} from '../shared/protocol.ts'
import { languageForPath, type LanguageInfo } from '../shared/languages.ts'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type { ResolvedConfig, ServerOverrideConfig } from './config.ts'
import type { LoggerLike, SessionIdLike, SubprocessLike, WorkspaceFilesLike } from './contracts.ts'
import {
  CodeIntelError,
  isAbortError,
  looksLikeMissingExecutable,
  mapLspError,
  mapWorkspaceError,
  messageOf,
  toErrorInfo,
} from './errors.ts'
import {
  LspProcess,
  type LspExitInfo,
  type LspProcessHooks,
  SUBPROCESS_GRACE_MS,
} from './lsp-process.ts'
import {
  normalizeDefinition,
  normalizeDiagnostics,
  normalizeDocumentSymbols,
  normalizeHover,
  normalizePosition,
  normalizeReferences,
  type FileContext,
} from './normalize.ts'
import {
  defaultLaunchRuntime,
  resolveProfileLaunch,
  type ProfileLaunch,
  type ProfileLaunchRuntime,
} from './profiles.ts'
import {
  filePathFromUri,
  isPathInside,
  parseSessionFileAddress,
  pathToFileUri,
  readFilePaged,
  readSnippet,
  relativePathUnder,
  resolveSessionTarget,
  type ParsedSessionAddress,
} from './workspace.ts'

/** 连接向 Host 暴露的最小面。 */
export interface ClientSession {
  readonly id: number
  send(message: HostMessage): void
  isOpen(): boolean
}

/** Host 构造选项。 */
export interface CodeIntelHostOptions {
  readonly subprocess: SubprocessLike
  readonly workspaceFiles: WorkspaceFilesLike
  readonly config: ResolvedConfig
  readonly logger?: LoggerLike
  /** 覆盖 profile 启动解析环境（测试或适配）。 */
  readonly launchRuntime?: Partial<ProfileLaunchRuntime>
  /** 显式停止/重启时等待的语言服务退出/关闭上界。 */
  readonly shutdownTimeoutMs?: number
  /** 监听不可用时的轮询间隔。 */
  readonly watchPollMs?: number
}

/** 每个连接最多订阅的地址数。 */
export const MAX_SUBSCRIPTIONS_PER_CONNECTION = 128
/** 语言服务初始化请求的默认上界（未单独配置时取 requestTimeoutMs）。 */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1500
/** 监听降级轮询间隔。 */
export const DEFAULT_WATCH_POLL_MS = 2000

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
  readonly settled: boolean
}

function createDeferred<T>(): Deferred<T> {
  let resolveFn!: (value: T) => void
  let rejectFn!: (error: unknown) => void
  let settled = false
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolveFn = resolvePromise
    rejectFn = rejectPromise
  })
  // 没有等待者时也不能因为失败产生未处理拒绝。
  promise.catch(() => {})
  return {
    promise,
    get settled() { return settled },
    resolve(value: T) {
      if (settled) return
      settled = true
      resolveFn(value)
    },
    reject(error: unknown) {
      if (settled) return
      settled = true
      rejectFn(error)
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function docKey(path: string): string {
  return resolve(path)
}

function fullDocumentRange(text: string): { start: { line: number; character: number }; end: { line: number; character: number } } {
  const lines = text.split('\n')
  const lastLine = lines[lines.length - 1] ?? ''
  return {
    start: { line: 0, character: 0 },
    end: { line: lines.length - 1, character: lastLine.length },
  }
}

function logSafely(logger: LoggerLike | undefined, level: 'warn' | 'info' | 'debug', message: string, error?: unknown): void {
  try {
    if (level === 'warn') logger?.warn?.(message, error)
    else if (level === 'info') logger?.info?.(message)
    else logger?.debug?.(message)
  } catch {
    // 日志故障不能影响请求。
  }
}

/** 订阅状态。 */
type SubscriptionState = 'pending' | 'document' | 'gone' | 'error'

/** 一条连接对某个文件地址的订阅。 */
class Subscription {
  readonly address: string
  readonly session: ClientSession
  readonly parsed: ParsedSessionAddress
  readonly abort = new AbortController()
  /** 订阅初始读取/挂载完成后 resolve，供 early request 排队。 */
  readonly ready: Deferred<void>
  language: LanguageInfo | undefined
  scope: WorkspaceFileScope | undefined
  workspaceRoot: string | undefined
  context: FileContext | undefined
  lexicalPath: string | undefined
  lexicalInside = false
  absPath: string | undefined
  outside = false
  profile: LanguageProfile | undefined
  languageId: LanguageId | undefined
  state: SubscriptionState = 'pending'
  version = 0
  text: string | undefined
  fileVersion: string | undefined
  /** 最近一次 watcher/stat 观察到的文件版本，用于过滤重复通知与轮询空转。 */
  observedVersion: string | undefined
  error: ErrorInfo | undefined
  shared: SharedDocument | undefined
  server: ManagedServer | undefined
  closed = false
  watchStarted = false
  reloadChain: Promise<void> = Promise.resolve()

  constructor(address: string, session: ClientSession, parsed: ParsedSessionAddress) {
    this.address = address
    this.session = session
    this.parsed = parsed
    this.ready = createDeferred<void>()
  }
}

/** 语言服务内按文件共享的文档状态。 */
class SharedDocument {
  readonly server: ManagedServer
  readonly key: string
  readonly path: string
  readonly profile: LanguageProfile
  readonly languageId: LanguageId
  readonly subscriptions = new Set<Subscription>()
  text: string
  fileVersion: string
  lspVersion = 1
  lspOpen = false
  state: 'document' | 'gone' | 'error' = 'document'
  error: ErrorInfo | undefined
  lastDiagnosticsRaw: unknown[] | undefined
  chain: Promise<void> = Promise.resolve()

  constructor(server: ManagedServer, path: string, profile: LanguageProfile, languageId: LanguageId, text: string, fileVersion: string) {
    this.server = server
    this.key = docKey(path)
    this.path = path
    this.profile = profile
    this.languageId = languageId
    this.text = text
    this.fileVersion = fileVersion
  }

  /** 串行化共享文档的状态变更。 */
  enqueue(task: () => Promise<void> | void): Promise<void> {
    const run = this.chain.then(task, task)
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }

  uri(): string {
    return pathToFileUri(this.path)
  }
}

/** 一个语言服务实例及其共享文档。 */
class ManagedServer {
  readonly host: CodeIntelHost
  readonly key: string
  readonly profile: LanguageProfile
  readonly workspaceRoot: string
  readonly override: ServerOverrideConfig
  state: ServerState = 'starting'
  error: ErrorInfo | undefined
  capabilities: ServerCapabilities = NO_CAPABILITIES
  progress: ServerProgress | null = null
  readonly progressTokens = new Map<string, ServerProgress>()
  readonly docs = new Map<string, SharedDocument>()
  lsp: LspProcess | undefined
  initializationOptions: unknown
  syncKind = 0
  generation = 0
  activeRequests = 0
  idleTimer: NodeJS.Timeout | undefined
  deferred: Deferred<void> | undefined
  retired = false
  diagnosticsRefreshPending = false

  constructor(host: CodeIntelHost, profile: LanguageProfile, workspaceRoot: string, override: ServerOverrideConfig) {
    this.host = host
    this.key = `${profile}\u0000${workspaceRoot}`
    this.profile = profile
    this.workspaceRoot = workspaceRoot
    this.override = override
  }

  statusSnapshot(): ServerStatus {
    return {
      state: this.state,
      capabilities: this.state === 'ready' ? this.capabilities : NO_CAPABILITIES,
      ...(this.error === undefined ? {} : { error: this.error }),
      progress: this.progress,
    }
  }

  /** 当前服务是否已 ready（方法读取避免 await 后状态窄化）。 */
  isReady(): boolean {
    return this.state === 'ready'
  }

  forEachSubscription(callback: (subscription: Subscription) => void): void {
    for (const shared of this.docs.values()) {
      for (const subscription of shared.subscriptions) {
        if (!subscription.closed) callback(subscription)
      }
    }
  }

  broadcastStatus(): void {
    if (this.docs.size === 0) return
    const snapshot = this.statusSnapshot()
    this.forEachSubscription((subscription) => {
      if (!subscription.session.isOpen()) return
      const message: ServerStatusMessage = {
        type: 'serverStatus',
        address: subscription.address,
        profile: this.profile,
        status: snapshot,
      }
      subscription.session.send(message)
    })
  }

  clearStatus(): void {
    this.error = undefined
    this.progress = null
    this.progressTokens.clear()
    this.capabilities = NO_CAPABILITIES
    this.syncKind = 0
  }

  clearIdle(): void {
    if (this.idleTimer !== undefined) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }
  }

  scheduleIdle(): void {
    this.clearIdle()
    if (this.retired || this.host.isClosed()) return
    const delayMs = this.host.config.serverIdleMs
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      this.host.onServerIdle(this)
    }, delayMs)
    this.idleTimer.unref?.()
  }

  /** 启动一个新 generation；旧 generation 的回调与进程被忽略/清理。 */
  launch(): void {
    this.clearIdle()
    const generation = ++this.generation
    const oldDeferred = this.deferred
    if (oldDeferred !== undefined && !oldDeferred.settled) {
      oldDeferred.reject(new CodeIntelError('server-stopped', 'language server restarted'))
    }
    const old = this.lsp
    this.lsp = undefined
    if (old !== undefined) {
      old.markStopping()
      old.failPending(new CodeIntelError('server-stopped', 'language server restarted'))
      void this.host.stopLspProcess(old)
    }
    this.state = 'starting'
    this.clearStatus()
    this.syncKind = 0
    this.deferred = createDeferred<void>()
    this.broadcastStatus()
    void this.runStart(generation, this.deferred)
  }

  /** 停止并重启；所有活动文档在新服务 ready 后重新 didOpen。 */
  restart(): void {
    if (this.host.isClosed()) return
    for (const doc of this.docs.values()) {
      doc.lspOpen = false
      doc.lastDiagnosticsRaw = undefined
    }
    this.host.broadcastDiagnosticsCleared(this)
    this.diagnosticsRefreshPending = true
    this.launch()
  }

  private async runStart(generation: number, deferred: Deferred<void>): Promise<void> {
    let lsp: LspProcess | undefined
    try {
      const launch: ProfileLaunch = await resolveProfileLaunch(
        this.profile,
        this.override,
        this.host.launchRuntime,
      )
      if (this.generation !== generation) return
      this.initializationOptions = launch.initializationOptions
      this.state = 'initializing'
      this.broadcastStatus()
      const hooks = this.createHooks(generation)
      try {
        lsp = new LspProcess({
          profile: this.profile,
          argv: launch.argv,
          cwd: this.workspaceRoot,
          ...(launch.env === undefined ? {} : { env: launch.env }),
          subprocess: this.host.subprocess,
          ...(this.host.logger === undefined ? {} : { logger: this.host.logger }),
          hooks,
        })
      } catch (error) {
        if (this.generation !== generation) return
        const info: ErrorInfo = error instanceof CodeIntelError
          && (error.code === 'server-not-found' || error.code === 'server-start-failed')
          ? { code: error.code, message: error.message }
          : { code: 'server-start-failed', message: messageOf(error) }
        this.failStart(generation, info, undefined, deferred)
        return
      }
      if (this.generation !== generation) {
        lsp.markStopping()
        lsp.terminate()
        void this.host.stopLspProcess(lsp)
        return
      }
      this.lsp = lsp
      const params = buildInitializeParams(this.workspaceRoot, launch.initializationOptions)
      const timeoutMs = this.host.config.requestTimeoutMs
      const cts = new CancellationTokenSource()
      let timer: NodeJS.Timeout | undefined
      let timedOut = false
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          cts.cancel()
          reject(new CodeIntelError('server-initialize-failed', `language server initialize timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        timer.unref?.()
      })
      let raw: unknown
      try {
        raw = await Promise.race([lsp.request<unknown>('initialize', params, cts.token), timeout])
      } catch (error) {
        if (timer !== undefined) clearTimeout(timer)
        cts.dispose()
        if (this.generation !== generation) return
        this.failStart(generation, this.classifyStartFailure(error, lsp, timedOut), lsp, deferred)
        return
      }
      if (timer !== undefined) clearTimeout(timer)
      cts.dispose()
      if (this.generation !== generation) return
      const parsed = parseInitializeResult(raw)
      this.capabilities = parsed.capabilities
      this.syncKind = parsed.syncKind
      lsp.notify('initialized', {})
      this.state = 'ready'
      this.error = undefined
      this.progress = null
      this.progressTokens.clear()
      deferred.resolve()
      for (const doc of this.docs.values()) this.openDocument(doc)
      this.broadcastStatus()
      if (this.diagnosticsRefreshPending) {
        this.diagnosticsRefreshPending = false
        this.host.sendDiagnosticsForServer(this)
      }
    } catch (error) {
      if (this.generation !== generation) return
      const info = this.classifyStartFailure(error, lsp, false)
      this.failStart(generation, info, lsp, deferred)
    }
  }

  private classifyStartFailure(error: unknown, lsp: LspProcess | undefined, timedOut: boolean): ErrorInfo {
    if (timedOut) return { code: 'server-initialize-failed', message: messageOf(error) }
    if (error instanceof CodeIntelError && error.code === 'server-not-found') {
      return { code: 'server-not-found', message: error.message }
    }
    const exitInfo = lsp?.getExitInfo()
    if (exitInfo !== undefined || (lsp !== undefined && !lsp.isAlive())) {
      const stderr = exitInfo?.stderr ?? ''
      if (looksLikeMissingExecutable(stderr)) {
        const detail = stderr.trim().split('\n').slice(0, 3).join(' ').slice(0, 400)
        return { code: 'server-not-found', message: detail.length > 0 ? detail : 'language server executable is unavailable' }
      }
      const detail = exitInfo?.error !== undefined
        ? messageOf(exitInfo.error)
        : `exit code ${String(exitInfo?.exitCode ?? '?')}${exitInfo?.signal ? `, signal ${exitInfo.signal}` : ''}${stderr.trim().length > 0 ? `: ${stderr.trim().slice(0, 300)}` : ''}`
      return { code: 'server-start-failed', message: `language server exited before initialization: ${detail}` }
    }
    if (error instanceof CodeIntelError) {
      if (error.code === 'server-initialize-failed') return { code: error.code, message: error.message }
      if (error.code === 'server-start-failed') return { code: error.code, message: error.message }
    }
    return { code: 'server-initialize-failed', message: messageOf(error) }
  }

  private failStart(generation: number, info: ErrorInfo, lsp: LspProcess | undefined, deferred: Deferred<void>): void {
    if (this.generation !== generation) return
    if (this.state === 'failed' || this.state === 'stopped' || this.state === 'ready') return
    this.state = 'failed'
    this.error = info
    this.capabilities = NO_CAPABILITIES
    this.progress = null
    this.progressTokens.clear()
    this.syncKind = 0
    const proc = this.lsp ?? lsp
    this.lsp = undefined
    if (proc !== undefined) {
      proc.markStopping()
      proc.failPending(new CodeIntelError(info.code, info.message))
      proc.terminate()
      void this.host.stopLspProcess(proc)
    }
    deferred.reject(new CodeIntelError(info.code, info.message))
    this.broadcastStatus()
  }

  private createHooks(generation: number): LspProcessHooks {
    return {
      configuration: () => this.initializationOptions === undefined ? null : this.initializationOptions,
      workspaceFolders: () => [{
        uri: pathToFileUri(this.workspaceRoot),
        name: basename(this.workspaceRoot) || this.workspaceRoot,
      }],
      onDiagnostics: (params: unknown) => {
        if (this.generation !== generation) return
        this.host.handleServerDiagnostics(this, params)
      },
      onProgress: (token: string | number, value: unknown) => {
        if (this.generation !== generation) return
        this.handleProgress(token, value)
      },
      onExit: (info: LspExitInfo) => {
        if (this.generation !== generation) return
        this.handleExit(info, generation)
      },
      onLog: (message: string) => {
        logSafely(this.host.logger, 'debug', `[${CODE_INTEL_ID}:${this.profile}] ${message}`)
      },
      onRegisterCapability: (params: unknown) => {
        logSafely(this.host.logger, 'debug', `[${CODE_INTEL_ID}:${this.profile}] client/registerCapability ignored: ${JSON.stringify(params).slice(0, 200)}`)
      },
      onServerStatus: (params: unknown) => {
        logSafely(this.host.logger, 'debug', `[${CODE_INTEL_ID}:${this.profile}] serverStatus: ${JSON.stringify(params).slice(0, 200)}`)
      },
    }
  }

  private handleProgress(token: string | number, value: unknown): void {
    if (!isRecord(value)) return
    const key = `${typeof token}:${String(token)}`
    const kind = value.kind
    const clampPercentage = (input: unknown): number | undefined => {
      if (typeof input !== 'number' || !Number.isFinite(input)) return undefined
      return Math.min(100, Math.max(0, input))
    }
    if (kind === 'begin') {
      const title = typeof value.title === 'string' && value.title.length > 0 ? value.title.slice(0, 200) : 'Language server'
      const message = typeof value.message === 'string' && value.message.length > 0 ? value.message.slice(0, 500) : undefined
      const percentage = clampPercentage(value.percentage)
      this.progressTokens.set(key, {
        title,
        ...(message === undefined ? {} : { message }),
        ...(percentage === undefined ? {} : { percentage }),
      })
    } else if (kind === 'report') {
      const previous = this.progressTokens.get(key) ?? { title: 'Language server' }
      const message = typeof value.message === 'string' ? value.message.slice(0, 500) : previous.message
      const percentage = value.percentage === null
        ? undefined
        : clampPercentage(value.percentage) ?? previous.percentage
      this.progressTokens.set(key, {
        title: previous.title,
        ...(message === undefined || message.length === 0 ? {} : { message }),
        ...(percentage === undefined ? {} : { percentage }),
      })
    } else if (kind === 'end') {
      if (!this.progressTokens.delete(key)) return
    } else {
      return
    }
    const active = [...this.progressTokens.values()]
    this.progress = active.length === 0 ? null : active[active.length - 1] ?? null
    this.broadcastStatus()
  }

  private handleExit(info: LspExitInfo, generation: number): void {
    if (this.generation !== generation) return
    if (this.state === 'stopped' || this.state === 'failed' || this.retired) return
    if (this.state === 'starting' || this.state === 'initializing') {
      const stderr = info.stderr.trim()
      const errorInfo: ErrorInfo = looksLikeMissingExecutable(stderr)
        ? { code: 'server-not-found', message: stderr.split('\n').slice(0, 3).join(' ').slice(0, 400) || 'language server executable is unavailable' }
        : {
            code: 'server-start-failed',
            message: `language server exited before initialization: ${info.error !== undefined ? messageOf(info.error) : `exit code ${String(info.exitCode)}${info.signal ? `, signal ${info.signal}` : ''}`}${stderr.length > 0 ? `: ${stderr.slice(0, 300)}` : ''}`,
          }
      // 延迟到微任务让 runStart 的 catch 也能看到相同 generation，并用 failStart 统一收敛。
      const deferred = this.deferred
      if (deferred !== undefined) this.failStart(generation, errorInfo, undefined, deferred)
      else this.failStart(generation, errorInfo, this.lsp, createDeferred<void>())
      return
    }
    // ready 之后的意外退出：置 failed，保持到显式 restart，不自动重启。
    this.state = 'failed'
    this.error = {
      code: 'server-crashed',
      message: info.error !== undefined
        ? `language server crashed: ${messageOf(info.error)}`
        : `language server exited unexpectedly (code ${String(info.exitCode)}, signal ${String(info.signal)})${info.stderr.trim().length > 0 ? `: ${info.stderr.trim().slice(0, 300)}` : ''}`,
    }
    const proc = this.lsp
    this.lsp = undefined
    if (proc !== undefined) {
      proc.markStopping()
      proc.failPending(new CodeIntelError('server-crashed', this.error.message))
    }
    this.capabilities = NO_CAPABILITIES
    this.progress = null
    this.progressTokens.clear()
    this.syncKind = 0
    for (const doc of this.docs.values()) {
      doc.lspOpen = false
      doc.lastDiagnosticsRaw = undefined
    }
    this.host.broadcastDiagnosticsCleared(this)
    this.broadcastStatus()
    this.host.onServerFailed(this)
  }

  openDocument(doc: SharedDocument): void {
    if (doc.lspOpen) return
    if (doc.state !== 'document') return
    if (this.state !== 'ready' || this.lsp === undefined || !this.lsp.isAlive()) return
    doc.lspOpen = true
    this.lsp.notify('textDocument/didOpen', {
      textDocument: {
        uri: doc.uri(),
        languageId: doc.languageId,
        version: doc.lspVersion,
        text: doc.text,
      },
    })
  }

  closeDocument(doc: SharedDocument): void {
    if (!doc.lspOpen) return
    doc.lspOpen = false
    if (this.lsp !== undefined && this.lsp.isAlive()) {
      this.lsp.notify('textDocument/didClose', { textDocument: { uri: doc.uri() } })
    }
  }

  changeDocument(doc: SharedDocument, oldText: string, newText: string, newVersion: number): void {
    doc.lspVersion = newVersion
    if (!doc.lspOpen || this.lsp === undefined || !this.lsp.isAlive() || this.state !== 'ready') return
    const change = this.syncKind === 1
      ? { text: newText }
      : { range: fullDocumentRange(oldText), text: newText }
    this.lsp.notify('textDocument/didChange', {
      textDocument: { uri: doc.uri(), version: newVersion },
      contentChanges: [change],
    })
  }

  /** 优雅停止当前进程；不再广播状态（调用方决定是否移除）。 */
  async shutdown(): Promise<void> {
    this.retired = true
    this.clearIdle()
    this.generation += 1
    const deferred = this.deferred
    this.deferred = undefined
    if (deferred !== undefined) deferred.reject(new CodeIntelError('server-stopped', 'language server stopped'))
    const proc = this.lsp
    this.lsp = undefined
    for (const doc of this.docs.values()) doc.lspOpen = false
    this.state = 'stopped'
    this.clearStatus()
    if (proc !== undefined) {
      proc.markStopping()
      proc.failPending(new CodeIntelError('server-stopped', 'language server stopped'))
      await this.host.stopLspProcess(proc)
    }
  }
}

function parseInitializeResult(raw: unknown): { capabilities: ServerCapabilities; syncKind: number } {
  if (!isRecord(raw) || !isRecord(raw.capabilities)) {
    throw new CodeIntelError('server-initialize-failed', 'initialize 返回缺少 capabilities')
  }
  const caps = raw.capabilities
  if (typeof caps.positionEncoding === 'string' && caps.positionEncoding !== 'utf-16') {
    throw new CodeIntelError('server-initialize-failed', `language server 选择了不支持的 positionEncoding: ${caps.positionEncoding}`)
  }
  const syncRaw = caps.textDocumentSync
  let syncKind = 0
  if (typeof syncRaw === 'number') syncKind = syncRaw === 1 || syncRaw === 2 ? syncRaw : 0
  else if (isRecord(syncRaw) && typeof syncRaw.change === 'number') syncKind = syncRaw.change === 1 || syncRaw.change === 2 ? syncRaw.change : 0
  const enabled = (value: unknown): boolean => value !== undefined && value !== null && value !== false
  return {
    syncKind,
    capabilities: {
      hover: enabled(caps.hoverProvider),
      definition: enabled(caps.definitionProvider),
      references: enabled(caps.referencesProvider),
      documentSymbol: enabled(caps.documentSymbolProvider),
    },
  }
}

function buildInitializeParams(workspaceRoot: string, initializationOptions: unknown): Record<string, unknown> {
  const rootUri = pathToFileUri(workspaceRoot)
  const symbolKinds = Array.from({ length: 26 }, (_, index) => index + 1)
  return {
    processId: process.pid,
    clientInfo: { name: CODE_INTEL_ID, version: '0.1.0' },
    rootPath: workspaceRoot,
    rootUri,
    workspaceFolders: [{ uri: rootUri, name: basename(workspaceRoot) || workspaceRoot }],
    ...(initializationOptions === undefined ? {} : { initializationOptions }),
    capabilities: {
      general: { positionEncodings: ['utf-16'] },
      workspace: {
        configuration: true,
        workspaceFolders: true,
        didChangeConfiguration: { dynamicRegistration: false },
      },
      textDocument: {
        synchronization: { dynamicRegistration: false, willSave: false, didSave: false },
        publishDiagnostics: {
          relatedInformation: true,
          versionSupport: true,
          tagSupport: { valueSet: [1, 2] },
        },
        hover: { dynamicRegistration: false, contentFormat: ['markdown', 'plaintext'] },
        definition: { dynamicRegistration: false, linkSupport: true },
        references: { dynamicRegistration: false },
        documentSymbol: {
          dynamicRegistration: false,
          hierarchicalDocumentSymbolSupport: true,
          symbolKind: { valueSet: symbolKinds },
          tagSupport: { valueSet: [1] },
        },
      },
      window: { workDoneProgress: true },
    },
  }
}

/** 语言服务 Host 管理器。 */
export class CodeIntelHost {
  readonly subprocess: SubprocessLike
  readonly workspaceFiles: WorkspaceFilesLike
  readonly config: ResolvedConfig
  readonly logger: LoggerLike | undefined
  readonly launchRuntime: ProfileLaunchRuntime
  private readonly servers = new Map<string, ManagedServer>()
  private readonly sessions = new Map<ClientSession, Map<string, Subscription>>()
  private readonly shutdownTimeoutMs: number
  private readonly watchPollMs: number
  private closed = false

  /**
   * @param options - 服务句柄、配置与测试可替换的启动环境。
   */
  constructor(options: CodeIntelHostOptions) {
    this.subprocess = options.subprocess
    this.workspaceFiles = options.workspaceFiles
    this.config = options.config
    this.logger = options.logger
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
    this.watchPollMs = options.watchPollMs ?? DEFAULT_WATCH_POLL_MS
    const baseRuntime = defaultLaunchRuntime((command, env, signal) => this.subprocess.resolveExecutable(command, env, signal))
    this.launchRuntime = {
      ...baseRuntime,
      ...options.launchRuntime,
      resolveExecutable: options.launchRuntime?.resolveExecutable ?? baseRuntime.resolveExecutable,
      resolveModule: options.launchRuntime?.resolveModule ?? baseRuntime.resolveModule,
    }
  }

  isClosed(): boolean {
    return this.closed
  }

  /** 记录一条新连接。 */
  attach(session: ClientSession): void {
    if (!this.sessions.has(session)) this.sessions.set(session, new Map())
  }

  /** 清理某连接的全部订阅（连接关闭时调用）。 */
  detach(session: ClientSession): void {
    const subscriptions = this.sessions.get(session)
    this.sessions.delete(session)
    if (subscriptions === undefined) return
    for (const sub of [...subscriptions.values()]) this.closeSubscription(sub)
  }

  /** 处理 open。 */
  open(session: ClientSession, address: string): void {
    if (this.closed) return
    this.attach(session)
    const subscriptions = this.sessions.get(session)
    if (subscriptions === undefined) return
    const existing = subscriptions.get(address)
    if (existing !== undefined) {
      this.resendState(existing)
      return
    }
    if (subscriptions.size >= MAX_SUBSCRIPTIONS_PER_CONNECTION) {
      this.sendFileError(session, address, { code: 'bad-request', message: 'too many open files on one connection' })
      return
    }
    const parsed = parseSessionFileAddress(address)
    if (parsed === undefined) {
      this.sendFileError(session, address, { code: 'bad-request', message: '仅支持 dsh-resource://file/session/<sessionId>/<path> 地址' })
      return
    }
    const sub = new Subscription(address, session, parsed)
    subscriptions.set(address, sub)
    void this.initializeSubscription(sub).then(
      () => { sub.ready.resolve() },
      (error: unknown) => {
        if (!sub.closed) {
          const info = toErrorInfo(error, 'internal')
          sub.state = 'error'
          sub.error = info
          this.sendFileError(session, address, info)
        }
        sub.ready.resolve()
      },
    )
  }

  /** 处理 close。 */
  close(session: ClientSession, address: string): void {
    const sub = this.sessions.get(session)?.get(address)
    if (sub !== undefined) this.closeSubscription(sub)
  }

  /** 处理 reload：重读并向订阅者确认，内容变化时同步 LSP。 */
  reload(session: ClientSession, address: string): void {
    if (this.closed) return
    const sub = this.sessions.get(session)?.get(address)
    if (sub === undefined) {
      this.open(session, address)
      return
    }
    this.enqueueReload(sub, 'reload')
  }

  /** 处理 restart：停止并重启该订阅所属的共享语言服务。 */
  restart(session: ClientSession, address: string): void {
    if (this.closed) return
    const sub = this.sessions.get(session)?.get(address)
    if (sub === undefined) {
      this.open(session, address)
      return
    }
    if (sub.server !== undefined) {
      sub.server.restart()
      return
    }
    if (sub.language === undefined) {
      this.sendFileError(session, address, sub.error ?? { code: 'unsupported-language', message: 'unsupported language' })
      return
    }
    if (sub.state === 'error' || sub.state === 'gone' || sub.state === 'pending') {
      this.enqueueReload(sub, 'reload')
      return
    }
    if (sub.outside) {
      this.sendOutsideStatus(sub)
    }
  }

  /**
   * 处理一次语义请求。
   * @param session - 发起连接。
   * @param address - 已打开文件地址。
   * @param request - 语义请求（已由连接层校验形状）。
   * @param signal - 连接层持有的取消/超时信号。
   * @returns 规范化结果。
   */
  async request(session: ClientSession, address: string, request: ClientRequest, signal: AbortSignal): Promise<RequestResult> {
    const sub = this.sessions.get(session)?.get(address)
    if (sub === undefined || sub.closed) throw new CodeIntelError('not-open', '文件未打开')
    if (sub.state === 'pending') {
      await this.raceAbort(sub.ready.promise, signal)
      if (sub.closed) throw new CodeIntelError('not-open', '文件未打开')
    }
    if (sub.state === 'error' && sub.error !== undefined) throw new CodeIntelError(sub.error.code, sub.error.message)
    if (sub.state === 'gone') throw new CodeIntelError('file-not-found', '文件已被删除')
    if (sub.state !== 'document') throw new CodeIntelError('not-open', '文件尚未打开')
    if (sub.outside) throw new CodeIntelError('file-outside-workspace', '文件位于工作区外，语言服务不可用')
    const shared = sub.shared
    const server = sub.server
    if (shared === undefined || server === undefined) throw new CodeIntelError('not-open', '文件未关联语言服务')
    if (sub.profile === undefined) throw new CodeIntelError('unsupported-language', '不支持的语言')

    // 校验位置参数（连接层已做，Host 再守一次）。
    let position: { line: number; character: number } | undefined
    if (request.kind !== 'documentSymbol') {
      position = normalizePosition(request.position)
      if (position === undefined) throw new CodeIntelError('bad-request', '位置无效')
    }

    server.activeRequests += 1
    server.clearIdle()
    try {
      if (signal.aborted) throw new CodeIntelError('request-cancelled', '请求已取消')
      await this.waitReady(server, signal)
      if (signal.aborted) throw new CodeIntelError('request-cancelled', '请求已取消')
      if (shared.server !== server || shared.state !== 'document' || !sub.shared) {
        throw new CodeIntelError('not-open', '文件已不再打开')
      }
      const capability = request.kind
      if (!server.capabilities[capability]) {
        throw new CodeIntelError('capability-unsupported', `language server 不支持 ${request.kind}`)
      }
      if (shared.lspOpen === false) server.openDocument(shared)
      const lsp = server.lsp
      if (lsp === undefined || !lsp.isAlive()) throw new CodeIntelError('server-stopped', '语言服务不可用')
      const uri = pathToFileUri(shared.path)
      let method: string
      let params: Record<string, unknown>
      if (request.kind === 'hover') {
        method = 'textDocument/hover'
        params = { textDocument: { uri }, position }
      } else if (request.kind === 'definition') {
        method = 'textDocument/definition'
        params = { textDocument: { uri }, position }
      } else if (request.kind === 'references') {
        method = 'textDocument/references'
        params = { textDocument: { uri }, position, context: { includeDeclaration: request.includeDeclaration } }
      } else {
        method = 'textDocument/documentSymbol'
        params = { textDocument: { uri } }
      }

      const cts = new CancellationTokenSource()
      const onAbort = (): void => { cts.cancel() }
      if (signal.aborted) cts.cancel()
      else signal.addEventListener('abort', onAbort, { once: true })
      try {
        const raw = await this.raceAbort(lsp.request<unknown>(method, params, cts.token), signal)
        const context: FileContext = { sessionId: sub.parsed.sessionId, workspaceRoot: server.workspaceRoot }
        if (request.kind === 'hover') {
          return { kind: 'hover', value: normalizeHover(raw) }
        }
        if (request.kind === 'definition') {
          const result = normalizeDefinition(raw, context)
          return { kind: 'definition', value: { ...result, items: await this.enrichSnippets(result.items, sub, signal) } }
        }
        if (request.kind === 'references') {
          const result = normalizeReferences(raw, context)
          return { kind: 'references', value: { ...result, items: await this.enrichSnippets(result.items, sub, signal) } }
        }
        return { kind: 'documentSymbol', value: normalizeDocumentSymbols(raw) }
      } catch (error) {
        if (signal.aborted) throw new CodeIntelError('request-cancelled', '请求已取消')
        throw mapLspError(error)
      } finally {
        signal.removeEventListener('abort', onAbort)
        cts.dispose()
      }
    } finally {
      server.activeRequests = Math.max(0, server.activeRequests - 1)
      this.maybeScheduleIdle(server)
    }
  }

  private async waitReady(server: ManagedServer, signal: AbortSignal): Promise<void> {
    if (server.state === 'ready') return
    if (server.state === 'failed') {
      throw new CodeIntelError(server.error?.code ?? 'server-start-failed', server.error?.message ?? 'language server failed')
    }
    if (server.state === 'stopped') throw new CodeIntelError('server-stopped', 'language server stopped')
    const ready = server.deferred?.promise
    if (ready === undefined) throw new CodeIntelError('server-stopped', 'language server is not starting')
    try {
      await this.raceAbort(ready, signal)
    } catch (error) {
      if (signal.aborted) throw new CodeIntelError('request-cancelled', '请求已取消')
      throw error
    }
    if (!server.isReady()) {
      throw new CodeIntelError(server.error?.code ?? 'server-stopped', server.error?.message ?? 'language server is not ready')
    }
  }

  private raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(new CodeIntelError('request-cancelled', '请求已取消'))
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const onAbort = (): void => { rejectPromise(new CodeIntelError('request-cancelled', '请求已取消')) }
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolvePromise(value)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          rejectPromise(error)
        },
      )
    })
  }

  private async enrichSnippets(items: readonly LocationItem[], sub: Subscription, signal: AbortSignal): Promise<LocationItem[]> {
    if (items.length === 0 || sub.scope === undefined) return [...items]
    const output: LocationItem[] = []
    for (const item of items) {
      if (signal.aborted) return [...items]
      const parsed = parseSessionFileAddress(item.address)
      let snippet: string | undefined
      if (parsed !== undefined) {
        const line = item.selectionRange.start.line
        snippet = await readSnippet(this.workspaceFiles, sub.scope, parsed.path, line, signal)
      }
      output.push(snippet === undefined ? item : { ...item, snippet })
    }
    return output
  }

  private getOrCreateServer(profile: LanguageProfile, workspaceRoot: string): ManagedServer {
    const key = `${profile}\u0000${workspaceRoot}`
    const existing = this.servers.get(key)
    if (existing !== undefined) return existing
    const server = new ManagedServer(this, profile, workspaceRoot, this.config.servers[profile])
    this.servers.set(key, server)
    server.launch()
    return server
  }

  private async initializeSubscription(sub: Subscription): Promise<void> {
    if (sub.closed) return
    let scope: WorkspaceFileScope | undefined
    try {
      scope = await this.workspaceFiles.scopeOf(sub.parsed.sessionId as SessionIdLike, sub.abort.signal)
    } catch (error) {
      if (sub.closed || sub.abort.signal.aborted) return
      const info = toErrorInfo(mapWorkspaceError(error), 'file-read-failed')
      this.failSubscription(sub, info)
      return
    }
    if (sub.closed) return
    if (scope === undefined) {
      this.failSubscription(sub, { code: 'file-not-found', message: '找不到会话对应的工作区' })
      return
    }
    const workspaceRoot = resolve(scope.workspaceRoot)
    sub.scope = scope
    sub.workspaceRoot = workspaceRoot
    sub.context = { sessionId: sub.parsed.sessionId, workspaceRoot }
    const language = languageForPath(sub.parsed.path)
    sub.language = language
    if (language === undefined) {
      this.failSubscription(sub, { code: 'unsupported-language', message: `不支持的文件类型：${sub.parsed.path}` })
      return
    }
    sub.profile = language.profile
    sub.languageId = language.languageId
    const resolvedTarget = resolveSessionTarget(workspaceRoot, sub.parsed.path)
    sub.lexicalPath = resolvedTarget.target
    sub.lexicalInside = resolvedTarget.relativePath !== undefined

    let result
    try {
      result = await readFilePaged(this.workspaceFiles, scope, resolvedTarget.target, this.config, sub.abort.signal)
    } catch (error) {
      if (sub.closed || sub.abort.signal.aborted) return
      if (isAbortError(error)) return
      const mapped = mapWorkspaceError(error)
      const info: ErrorInfo = { code: mapped.code, message: mapped.message }
      sub.state = 'error'
      sub.error = info
      this.sendFileError(sub.session, sub.address, info)
      this.startWatch(sub, resolvedTarget.target)
      return
    }
    if (sub.closed) return

    const absolutePath = resolve(result.absolutePath)
    const resolvedInside = relativePathUnder(workspaceRoot, absolutePath) !== undefined
    const outside = !sub.lexicalInside || !resolvedInside
    sub.absPath = absolutePath
    sub.outside = outside
    sub.error = undefined

    if (outside) {
      sub.text = result.text
      sub.fileVersion = result.version
      sub.observedVersion = result.version
      sub.state = 'document'
      sub.version = 1
      this.sendDocument(sub, 1, result.text)
      this.sendOutsideStatus(sub)
      this.send({ type: 'diagnostics', address: sub.address, diagnostics: [] }, sub)
      this.startWatch(sub, absolutePath)
      return
    }

    const server = this.getOrCreateServer(language.profile, workspaceRoot)
    sub.server = server
    let shared = server.docs.get(docKey(absolutePath))
    if (shared === undefined) {
      shared = new SharedDocument(server, absolutePath, language.profile, language.languageId, result.text, result.version)
      server.docs.set(shared.key, shared)
      if (server.state === 'ready') server.openDocument(shared)
    } else {
      const current = shared
      if (current.state !== 'document') {
        await current.enqueue(() => { this.restoreShared(current, result.text, result.version) })
      } else if (current.text !== result.text || current.fileVersion !== result.version) {
        await current.enqueue(() => { this.changeShared(current, result.text, result.version) })
      }
      shared = current
    }
    if (sub.closed) return
    this.attachToShared(sub, shared)
  }

  private failSubscription(sub: Subscription, info: ErrorInfo): void {
    sub.state = 'error'
    sub.error = info
    if (!sub.closed) this.sendFileError(sub.session, sub.address, info)
  }

  private attachToShared(sub: Subscription, shared: SharedDocument): void {
    shared.subscriptions.add(sub)
    sub.shared = shared
    sub.server = shared.server
    sub.profile = shared.profile
    sub.languageId = shared.languageId
    sub.absPath = shared.path
    sub.outside = false
    sub.state = shared.state === 'document' ? 'document' : shared.state
    sub.text = shared.text
    sub.fileVersion = shared.fileVersion
    sub.observedVersion = shared.fileVersion
    sub.error = shared.error
    sub.version = 1
    if (shared.state === 'document') {
      this.sendDocument(sub, 1, shared.text)
      this.sendServerStatus(sub)
      this.sendDiagnosticsSnapshot(sub, shared)
    } else if (shared.state === 'gone') {
      this.send({ type: 'fileGone', address: sub.address }, sub)
      this.sendServerStatus(sub)
    } else {
      this.sendFileError(sub.session, sub.address, shared.error ?? { code: 'file-read-failed', message: '文件不可读' })
      this.sendServerStatus(sub)
    }
    this.startWatch(sub, shared.path)
  }

  private restoreShared(shared: SharedDocument, text: string, fileVersion: string): void {
    const server = shared.server
    shared.text = text
    shared.fileVersion = fileVersion
    shared.state = 'document'
    shared.error = undefined
    shared.lspVersion += 1
    shared.lastDiagnosticsRaw = undefined
    server.openDocument(shared)
    for (const sub of shared.subscriptions) {
      if (sub.closed) continue
      sub.state = 'document'
      sub.error = undefined
      sub.text = text
      sub.fileVersion = fileVersion
      sub.observedVersion = fileVersion
      sub.version = sub.version <= 0 ? 1 : sub.version + 1
      this.sendDocument(sub, sub.version, text)
    }
    for (const sub of shared.subscriptions) this.sendDiagnosticsSnapshot(sub, shared)
    void server
  }

  private changeShared(shared: SharedDocument, text: string, fileVersion: string): void {
    if (shared.state !== 'document') return
    if (shared.text === text) {
      shared.fileVersion = fileVersion
      for (const sub of shared.subscriptions) sub.observedVersion = fileVersion
      return
    }
    const oldText = shared.text
    shared.text = text
    shared.fileVersion = fileVersion
    const nextVersion = shared.lspVersion + 1
    shared.server.changeDocument(shared, oldText, text, nextVersion)
    shared.lastDiagnosticsRaw = undefined
    for (const sub of shared.subscriptions) {
      if (sub.closed) continue
      sub.text = text
      sub.fileVersion = fileVersion
      sub.observedVersion = fileVersion
      sub.version += 1
      const message: DocumentChangedMessage = {
        type: 'documentChanged',
        address: sub.address,
        version: sub.version,
        text,
      }
      this.send(message, sub)
    }
  }

  private handleSharedGone(shared: SharedDocument): void {
    if (shared.state === 'gone') return
    const hadDiagnostics = shared.lastDiagnosticsRaw !== undefined
    shared.state = 'gone'
    shared.error = undefined
    shared.lastDiagnosticsRaw = undefined
    shared.server.closeDocument(shared)
    for (const sub of shared.subscriptions) {
      if (sub.closed) continue
      sub.state = 'gone'
      sub.error = undefined
      sub.observedVersion = undefined
      this.send({ type: 'fileGone', address: sub.address }, sub)
    }
    if (hadDiagnostics) this.sendEmptyDiagnostics(shared)
  }

  private handleSharedError(shared: SharedDocument, error: ErrorInfo): void {
    const hadDiagnostics = shared.lastDiagnosticsRaw !== undefined
    shared.state = 'error'
    shared.error = error
    shared.lastDiagnosticsRaw = undefined
    shared.server.closeDocument(shared)
    for (const sub of shared.subscriptions) {
      if (sub.closed) continue
      sub.state = 'error'
      sub.error = error
      this.sendFileError(sub.session, sub.address, error)
    }
    if (hadDiagnostics) this.sendEmptyDiagnostics(shared)
  }

  private sendEmptyDiagnostics(shared: SharedDocument): void {
    for (const sub of shared.subscriptions) {
      if (sub.closed) continue
      this.send({ type: 'diagnostics', address: sub.address, diagnostics: [] }, sub)
    }
  }

  /** 服务器崩溃/初始化失败时清空共享诊断。 */
  broadcastDiagnosticsCleared(server: ManagedServer): void {
    for (const shared of server.docs.values()) {
      if (shared.lastDiagnosticsRaw !== undefined) {
        shared.lastDiagnosticsRaw = undefined
        for (const sub of shared.subscriptions) {
          if (!sub.closed) this.send({ type: 'diagnostics', address: sub.address, diagnostics: [] }, sub)
        }
      }
    }
  }

  private sendDocument(sub: Subscription, version: number, text: string): void {
    if (sub.profile === undefined || sub.languageId === undefined) return
    const message: DocumentMessage = {
      type: 'document',
      address: sub.address,
      profile: sub.profile,
      languageId: sub.languageId,
      version,
      text,
    }
    this.send(message, sub)
  }

  private sendServerStatus(sub: Subscription): void {
    if (sub.profile === undefined) return
    if (sub.server !== undefined) {
      const message: ServerStatusMessage = {
        type: 'serverStatus',
        address: sub.address,
        profile: sub.profile,
        status: sub.server.statusSnapshot(),
      }
      this.send(message, sub)
    } else if (sub.outside) {
      this.sendOutsideStatus(sub)
    }
  }

  private sendOutsideStatus(sub: Subscription): void {
    if (sub.profile === undefined) return
    const message: ServerStatusMessage = {
      type: 'serverStatus',
      address: sub.address,
      profile: sub.profile,
      status: {
        state: 'failed',
        capabilities: NO_CAPABILITIES,
        error: { code: 'file-outside-workspace', message: '文件位于会话工作区之外，不启动语言服务' },
        progress: null,
      },
    }
    this.send(message, sub)
  }

  /** 向订阅发送当前诊断快照；没有诊断时发空数组。 */
  private sendDiagnosticsSnapshot(sub: Subscription, shared: SharedDocument): void {
    if (sub.closed) return
    const items = shared.lastDiagnosticsRaw === undefined ? [] : normalizeDiagnostics(shared.lastDiagnosticsRaw, {
      sessionId: sub.parsed.sessionId,
      workspaceRoot: shared.server.workspaceRoot,
    })
    this.send({ type: 'diagnostics', address: sub.address, diagnostics: items }, sub)
  }

  /** restart 后向该服务的所有订阅补发当前诊断（没有则空数组）。 */
  sendDiagnosticsForServer(server: ManagedServer): void {
    for (const shared of server.docs.values()) {
      if (shared.state !== 'document') continue
      for (const sub of shared.subscriptions) this.sendDiagnosticsSnapshot(sub, shared)
    }
  }

  private send(message: HostMessage, sub: Subscription): void {
    if (sub.closed || !sub.session.isOpen()) return
    sub.session.send(message)
  }

  private sendFileError(session: ClientSession, address: string, error: ErrorInfo): void {
    if (!session.isOpen()) return
    session.send({ type: 'fileError', address, error })
  }

  private resendState(sub: Subscription): void {
    if (sub.closed) return
    if (sub.state === 'pending') return
    if (sub.state === 'error') {
      this.sendFileError(sub.session, sub.address, sub.error ?? { code: 'file-read-failed', message: '文件不可读' })
      if (sub.outside) this.sendOutsideStatus(sub)
      return
    }
    if (sub.state === 'gone') {
      this.send({ type: 'fileGone', address: sub.address }, sub)
      this.sendServerStatus(sub)
      return
    }
    if (sub.text !== undefined) {
      this.sendDocument(sub, sub.version, sub.text)
      if (sub.shared !== undefined && sub.shared.state === 'document') this.sendDiagnosticsSnapshot(sub, sub.shared)
      this.sendServerStatus(sub)
    }
  }

  /** 文件监听：先走 workspaceFiles.changes，失败/结束时降级为 stat 轮询。 */
  private startWatch(sub: Subscription, watchPath: string): void {
    if (sub.watchStarted || sub.closed || sub.scope === undefined || this.closed) return
    sub.watchStarted = true
    const scope = sub.scope
    const signal = sub.abort.signal
    void this.watchLoop(sub, scope, watchPath, signal)
  }

  private async watchLoop(sub: Subscription, scope: WorkspaceFileScope, watchPath: string, signal: AbortSignal): Promise<void> {
    try {
      for await (const frame of this.workspaceFiles.changes(scope, watchPath, signal)) {
        if (signal.aborted || sub.closed) return
        if (frame.kind === 'ready') continue
        if (frame.kind !== 'change') continue
        const change = frame.change
        if ('absent' in change) {
          sub.observedVersion = undefined
          this.enqueueReload(sub, 'watch')
          continue
        }
        if (sub.observedVersion === change.version) continue
        sub.observedVersion = change.version
        this.enqueueReload(sub, 'watch')
      }
    } catch (error) {
      if (signal.aborted || sub.closed) return
      logSafely(this.logger, 'warn', `[${CODE_INTEL_ID}] file watch unavailable, falling back to polling: ${messageOf(error)}`)
    }
    if (signal.aborted || sub.closed) return
    await this.pollLoop(sub, scope, watchPath, signal)
  }

  private async pollLoop(sub: Subscription, scope: WorkspaceFileScope, watchPath: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !sub.closed && !this.closed) {
      try {
        await delay(this.watchPollMs, undefined, { signal, ref: false })
      } catch {
        return
      }
      if (signal.aborted || sub.closed) return
      try {
        const stat = await this.workspaceFiles.stat(scope, watchPath, signal)
        if (sub.observedVersion === stat.version) continue
        sub.observedVersion = stat.version
        this.enqueueReload(sub, 'watch')
      } catch (error) {
        if (signal.aborted || sub.closed) return
        const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
        if (code === 'workspace-file/not-found') {
          if (sub.state === 'document') {
            sub.observedVersion = undefined
            this.enqueueReload(sub, 'watch')
          }
        }
        // 其它瞬时错误留给下一次轮询。
      }
    }
  }

  private enqueueReload(sub: Subscription, source: 'reload' | 'watch'): void {
    if (sub.closed) return
    sub.reloadChain = sub.reloadChain.then(async () => {
      if (sub.closed) return
      await this.reloadSubscription(sub, source)
    }).catch((error: unknown) => {
      logSafely(this.logger, 'warn', `[${CODE_INTEL_ID}] reload failed: ${messageOf(error)}`)
    })
  }

  private async reloadSubscription(sub: Subscription, source: 'reload' | 'watch'): Promise<void> {
    if (sub.closed || sub.abort.signal.aborted) return
    if (sub.state === 'pending') return
    if (sub.language === undefined) {
      if (source === 'reload') {
        this.sendFileError(sub.session, sub.address, sub.error ?? { code: 'unsupported-language', message: '不支持的文件类型' })
      }
      return
    }
    if (sub.scope === undefined || sub.workspaceRoot === undefined || sub.lexicalPath === undefined) {
      if (source === 'reload') {
        this.sendFileError(sub.session, sub.address, sub.error ?? { code: 'file-read-failed', message: '文件不可读' })
      }
      return
    }
    let result
    try {
      result = await readFilePaged(this.workspaceFiles, sub.scope, sub.lexicalPath, this.config, sub.abort.signal)
    } catch (error) {
      if (sub.closed || sub.abort.signal.aborted || isAbortError(error)) return
      const mapped = mapWorkspaceError(error)
      const info: ErrorInfo = { code: mapped.code, message: mapped.message }
      if (mapped.code === 'file-not-found') {
        if (sub.shared !== undefined) {
          const shared = sub.shared
          await shared.enqueue(() => { this.handleSharedGone(shared) })
        } else {
          sub.state = 'gone'
          sub.error = undefined
          sub.observedVersion = undefined
          this.send({ type: 'fileGone', address: sub.address }, sub)
        }
      } else if (sub.shared !== undefined) {
        const shared = sub.shared
        await shared.enqueue(() => { this.handleSharedError(shared, info) })
      } else {
        sub.state = 'error'
        sub.error = info
        this.sendFileError(sub.session, sub.address, info)
      }
      return
    }
    if (sub.closed) return
    const absolutePath = resolve(result.absolutePath)
    const resolvedInside = relativePathUnder(sub.workspaceRoot, absolutePath) !== undefined
    const outside = !sub.lexicalInside || !resolvedInside
    if (outside) {
      if (sub.shared !== undefined) {
        const shared = sub.shared
        await shared.enqueue(() => {
          // 文件解析到工作区外：关闭 LSP 文档并把这个订阅从共享文档移出。
          shared.subscriptions.delete(sub)
          shared.server.closeDocument(shared)
          if (shared.subscriptions.size === 0) {
            shared.server.docs.delete(shared.key)
            this.maybeScheduleIdle(shared.server)
          }
        })
        sub.shared = undefined
        sub.server = undefined
      }
      const wasDocument = sub.state === 'document'
      sub.outside = true
      sub.absPath = absolutePath
      sub.text = result.text
      sub.fileVersion = result.version
      sub.observedVersion = result.version
      sub.state = 'document'
      sub.error = undefined
      sub.version = sub.version <= 0 ? 1 : sub.version + 1
      if (wasDocument) {
        this.send({ type: 'documentChanged', address: sub.address, version: sub.version, text: result.text }, sub)
      } else {
        this.sendDocument(sub, sub.version, result.text)
      }
      this.sendOutsideStatus(sub)
      return
    }

    if (sub.shared !== undefined) {
      const shared = sub.shared
      let textChanged = false
      if (shared.state !== 'document') {
        await shared.enqueue(() => { this.restoreShared(shared, result.text, result.version) })
        return
      }
      if (shared.text !== result.text || shared.fileVersion !== result.version) {
        if (shared.text !== result.text) textChanged = true
        await shared.enqueue(() => { this.changeShared(shared, result.text, result.version) })
        if (textChanged) return
      }
      if (source === 'reload') {
        sub.text = shared.text
        sub.fileVersion = shared.fileVersion
        sub.observedVersion = shared.fileVersion
        sub.version += 1
        const message: DocumentChangedMessage = {
          type: 'documentChanged',
          address: sub.address,
          version: sub.version,
          text: shared.text,
        }
        this.send(message, sub)
      }
      return
    }

    // 没有共享文档（此前工作区外）：挂到服务并把内容交给它。
    const server = this.getOrCreateServer(sub.language.profile, sub.workspaceRoot)
    const shared = new SharedDocument(server, absolutePath, sub.language.profile, sub.language.languageId, result.text, result.version)
    server.docs.set(shared.key, shared)
    if (server.state === 'ready') server.openDocument(shared)
    const wasDocument = sub.state === 'document'
    sub.outside = false
    sub.absPath = absolutePath
    sub.text = result.text
    sub.fileVersion = result.version
    sub.observedVersion = result.version
    sub.error = undefined
    sub.state = 'document'
    sub.version = sub.version <= 0 ? 1 : sub.version + 1
    shared.subscriptions.add(sub)
    sub.shared = shared
    sub.server = server
    if (wasDocument) {
      this.send({ type: 'documentChanged', address: sub.address, version: sub.version, text: result.text }, sub)
    } else {
      this.sendDocument(sub, sub.version, result.text)
    }
    this.sendServerStatus(sub)
    this.sendDiagnosticsSnapshot(sub, shared)
  }

  /** 语言服务向 Host 发布的诊断。 */
  handleServerDiagnostics(server: ManagedServer, params: unknown): void {
    if (!isRecord(params) || typeof params.uri !== 'string' || !Array.isArray(params.diagnostics)) return
    const absolutePath = filePathFromUri(params.uri)
    if (absolutePath === undefined) return
    const shared = server.docs.get(docKey(absolutePath))
    if (shared === undefined || shared.state !== 'document') return
    if (typeof params.version === 'number' && params.version < shared.lspVersion) return
    shared.lastDiagnosticsRaw = params.diagnostics
    for (const sub of shared.subscriptions) {
      if (sub.closed) continue
      const items: DiagnosticItem[] = normalizeDiagnostics(params.diagnostics, {
        sessionId: sub.parsed.sessionId,
        workspaceRoot: server.workspaceRoot,
      })
      this.send({ type: 'diagnostics', address: sub.address, diagnostics: items }, sub)
    }
  }

  /** 服务器因崩溃或初始化失败进入 failed 后的回调。 */
  onServerFailed(server: ManagedServer): void {
    this.maybeScheduleIdle(server)
  }

  /** 空闲计时器触发。 */
  onServerIdle(server: ManagedServer): void {
    if (this.servers.get(server.key) !== server) return
    if (server.docs.size > 0 || server.activeRequests > 0) return
    this.servers.delete(server.key)
    void server.shutdown()
  }

  private maybeScheduleIdle(server: ManagedServer): void {
    if (server.retired || this.closed) return
    if (server.docs.size > 0) {
      server.clearIdle()
      return
    }
    if (server.activeRequests > 0) return
    if (server.state === 'failed' || server.state === 'stopped') {
      if (this.servers.get(server.key) === server) this.servers.delete(server.key)
      void server.shutdown()
      return
    }
    server.scheduleIdle()
  }

  private closeSubscription(sub: Subscription): void {
    if (sub.closed) return
    sub.closed = true
    sub.abort.abort()
    sub.ready.resolve()
    this.sessions.get(sub.session)?.delete(sub.address)
    const shared = sub.shared
    const server = sub.server
    sub.shared = undefined
    sub.server = undefined
    if (shared !== undefined) {
      shared.subscriptions.delete(sub)
      if (shared.subscriptions.size === 0) {
        shared.server.closeDocument(shared)
        shared.server.docs.delete(shared.key)
        this.maybeScheduleIdle(shared.server)
      }
    } else if (server !== undefined) {
      this.maybeScheduleIdle(server)
    }
  }

  /**
   * 优雅停止语言服务进程：shutdown 请求 → exit 通知 → 等待退出 → terminate。
   * @param lsp - 已标记 stopping 的进程。
   */
  async stopLspProcess(lsp: LspProcess): Promise<void> {
    const budget = this.shutdownTimeoutMs
    lsp.markStopping()
    try {
      const cts = new CancellationTokenSource()
      const timer = setTimeout(() => { cts.cancel() }, Math.min(budget, 1000))
      timer.unref?.()
      try {
        await Promise.race([
          lsp.request('shutdown', undefined, cts.token),
          delay(Math.min(budget, 1000), undefined, { ref: false }).then(() => { throw new CodeIntelError('request-timeout', 'shutdown timeout') }),
        ])
      } catch {
        // 服务可能已经退出或拒绝 shutdown；继续 exit/terminate。
      } finally {
        clearTimeout(timer)
        cts.dispose()
      }
      lsp.notify('exit')
      const exited = await Promise.race([
        lsp.exited.then(() => true),
        delay(Math.min(budget, 1000), undefined, { ref: false }).then(() => false),
      ])
      if (!exited && lsp.isAlive()) {
        lsp.terminate()
        await Promise.race([
          lsp.waitForExit(AbortSignal.timeout(Math.max(100, SUBPROCESS_GRACE_MS))),
          delay(budget + SUBPROCESS_GRACE_MS, undefined, { ref: false }).then(() => false),
        ])
      }
    } catch {
      try { lsp.terminate() } catch { /* 已退出 */ }
    }
  }

  /** 停止全部连接订阅与语言服务；幂等。 */
  async shutdown(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const session of [...this.sessions.keys()]) this.detach(session)
    const servers = [...this.servers.values()]
    this.servers.clear()
    for (const server of servers) server.clearIdle()
    await Promise.allSettled(servers.map(server => server.shutdown()))
  }
}
