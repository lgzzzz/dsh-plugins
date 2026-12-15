/**
 * 页面级 LSP WebSocket 管理器。
 *
 * - 同一页面共享一个 `/code-intel/lsp` 连接，按标签页的 `tab.signal` 持有文档订阅，
 *   同一地址的多个标签页共享一个 open/close 引用计数。
 * - 首个订阅才建连；连接断开后指数退避 + jitter 重连，online/可见时提前重试；
 *   重连后只为仍活动的订阅重新发送 open，不重放旧请求；旧 socket 的事件按 generation 忽略。
 * - 每连接维护请求 id 与 pending 表；请求可经 AbortSignal 取消（发送 cancel）。
 * - 文档文本/版本/诊断/服务状态/文件错误按地址保存在页级快照中，隐藏标签页仍持续更新。
 */
import {
  NO_CAPABILITIES,
  type ClientMessage,
  type ClientRequest,
  type DefinitionResult,
  type DiagnosticItem,
  type DiagnosticRelated,
  type DiagnosticSeverity,
  type DocumentChangedMessage,
  type DocumentMessage,
  type ErrorInfo,
  type FileErrorMessage,
  type FileGoneMessage,
  type HostMessage,
  type HoverInfo,
  type LanguageId,
  type LanguageProfile,
  type LocationItem,
  type OutlineResult,
  type OutlineSymbol,
  type Position,
  type Range,
  type ReferencesResult,
  type RequestResult,
  type ResponseMessage,
  type ServerCapabilities,
  type ServerProgress,
  type ServerState,
  type ServerStatus,
  type ServerStatusMessage,
} from '../../shared/protocol.ts'
import { LANGUAGE_IDS, PROFILE_IDS } from '../../shared/languages.ts'
import { lspSocketUrl, normalizeErrorInfo } from './logic.ts'

/** 重连初始等待（毫秒）。 */
export const INITIAL_RECONNECT_DELAY_MS = 500
/** 重连等待上限（毫秒，抖动前）。 */
export const MAX_RECONNECT_DELAY_MS = 12_000
/** 抖动比例：等待时间在 ±25% 内浮动。 */
export const RECONNECT_JITTER_RATIO = 0.25
/** 正常关闭码。 */
export const NORMAL_CLOSE_CODE = 1000

/** WebSocket 事件的最小形状。 */
export interface WebSocketEventLike {
  readonly data?: unknown
  readonly code?: number
  readonly reason?: string
}

/** 浏览器 WebSocket 的最小可注入接口。 */
export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  addEventListener(type: 'open' | 'error' | 'close' | 'message', listener: (event: WebSocketEventLike) => void): void
  removeEventListener(type: 'open' | 'error' | 'close' | 'message', listener: (event: WebSocketEventLike) => void): void
}

/** 可注入的定时器。 */
export interface TimerHost {
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

/** 事件源（window / document）的最小接口。 */
export interface EventSourceLike {
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
}

/** 可见性事件源。 */
export interface VisibilitySourceLike extends EventSourceLike {
  readonly visibilityState?: string
}

/** 管理器构造参数；全部可注入以便纯逻辑测试。 */
export interface ManagerOptions {
  readonly createSocket?: (url: string) => WebSocketLike
  readonly timers?: TimerHost
  readonly random?: () => number
  readonly baseUrl?: () => string | undefined
  /** 注入 online 事件源；省略时浏览器使用 window。 */
  readonly onlineTarget?: EventSourceLike
  /** 注入 visibilitychange 事件源；省略时浏览器使用 document。 */
  readonly visibilityTarget?: VisibilitySourceLike
  readonly baseDelayMs?: number
  readonly maxDelayMs?: number
  readonly jitterRatio?: number
}

/** 连接阶段。 */
export type ConnectionPhase = 'idle' | 'connecting' | 'open' | 'reconnecting'

/** 连接级状态。 */
export interface ConnectionInfo {
  readonly phase: ConnectionPhase
  /** 第几次重连尝试；连接成功后归零。 */
  readonly attempt: number
  /** 上次失败的简短技术原因（不直接展示，仅调试）。 */
  readonly error?: string
}

/** 已加载文档内容。 */
export interface DocumentContent {
  readonly text: string
  readonly version: number
  readonly profile: LanguageProfile
  readonly languageId: LanguageId
}

/** 单个地址的页级状态。 */
export interface DocState {
  readonly address: string
  /** 已到达的完整文本；fileGone/fileError 时仍保留以便重建后复用元数据。 */
  readonly document: DocumentContent | null
  readonly diagnostics: readonly DiagnosticItem[]
  readonly serverStatus: ServerStatus | null
  readonly fileError: ErrorInfo | null
  readonly fileGone: boolean
}

/** 页级快照。 */
export interface ConnectionSnapshot {
  readonly connection: ConnectionInfo
  readonly docs: Readonly<Record<string, DocState>>
}

/** 请求选项。 */
export interface RequestOptions {
  readonly signal?: AbortSignal
}

/** 按请求种类返回对应的成功值。 */
export type RequestValue<R extends ClientRequest> =
  R extends { readonly kind: 'hover' } ? HoverInfo | null
    : R extends { readonly kind: 'definition' } ? DefinitionResult
      : R extends { readonly kind: 'references' } ? ReferencesResult
        : R extends { readonly kind: 'documentSymbol' } ? OutlineResult
          : never

/** 请求失败（本地或 Host 返回）；`info.code` 用于本地化。 */
export class CodeIntelRequestError extends Error {
  readonly info: ErrorInfo

  constructor(info: ErrorInfo) {
    super(info.message)
    this.name = 'CodeIntelRequestError'
    this.info = info
  }
}

/** 从任意失败值取出可本地化的错误信息。 */
export function errorInfoOf(error: unknown): ErrorInfo {
  if (error instanceof CodeIntelRequestError) return error.info
  if (typeof error === 'object' && error !== null && 'info' in error) {
    const info = (error as { info?: unknown }).info
    if (typeof info === 'object' && info !== null) return normalizeErrorInfo(info, 'Request failed')
  }
  return { code: 'request-failed', message: error instanceof Error ? error.message : String(error) }
}

/**
 * 计算第 n 次失败后的重连等待。
 * @param attempt - 从 1 开始的重试序号。
 * @param random - [0,1) 随机源。
 * @param baseDelayMs - 初始等待。
 * @param maxDelayMs - 上限。
 * @param jitterRatio - 抖动比例。
 * @returns 毫秒数。
 */
export function reconnectDelayMs(
  attempt: number,
  random: () => number = Math.random,
  baseDelayMs = INITIAL_RECONNECT_DELAY_MS,
  maxDelayMs = MAX_RECONNECT_DELAY_MS,
  jitterRatio = RECONNECT_JITTER_RATIO,
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt))
  const exponential = baseDelayMs * 2 ** (safeAttempt - 1)
  const capped = Math.min(maxDelayMs, exponential)
  const factor = 1 + (random() * 2 - 1) * jitterRatio
  return Math.max(0, Math.min(maxDelayMs, Math.round(capped * factor)))
}

// ---- 协议解析（防御性校验 Host 帧） ----

type UnknownRecord = Record<string, unknown>

function asRecord(value: unknown): UnknownRecord | undefined {
  return typeof value === 'object' && value !== null ? value as UnknownRecord : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function isPositionValue(value: unknown): value is Position {
  const record = asRecord(value)
  return record !== undefined
    && typeof record.line === 'number' && Number.isFinite(record.line)
    && typeof record.character === 'number' && Number.isFinite(record.character)
}

function isRangeValue(value: unknown): value is Range {
  const record = asRecord(value)
  return record !== undefined && isPositionValue(record.start) && isPositionValue(record.end)
}

const SERVER_STATES: readonly ServerState[] = ['starting', 'initializing', 'ready', 'failed', 'stopped']
const SEVERITIES: readonly DiagnosticSeverity[] = ['error', 'warning', 'info', 'hint']
const PROFILE_SET: ReadonlySet<string> = new Set(PROFILE_IDS)
const LANGUAGE_SET: ReadonlySet<string> = new Set(LANGUAGE_IDS)

function parseCapabilities(value: unknown): ServerCapabilities {
  const record = asRecord(value)
  if (record === undefined) return NO_CAPABILITIES
  return {
    hover: record.hover === true,
    definition: record.definition === true,
    references: record.references === true,
    documentSymbol: record.documentSymbol === true,
  }
}

function parseProgress(value: unknown): ServerProgress | null | undefined {
  if (value === null) return null
  if (value === undefined) return undefined
  const record = asRecord(value)
  if (record === undefined) return undefined
  const title = asString(record.title)
  if (title === undefined) return undefined
  const message = asString(record.message)
  const percentage = typeof record.percentage === 'number' && Number.isFinite(record.percentage) ? record.percentage : undefined
  return {
    title,
    ...(message === undefined ? {} : { message }),
    ...(percentage === undefined ? {} : { percentage }),
  }
}

function parseServerStatus(value: unknown): ServerStatus | null {
  const record = asRecord(value)
  if (record === undefined) return null
  const state = record.state
  if (typeof state !== 'string' || !SERVER_STATES.includes(state as ServerState)) return null
  const error = record.error === undefined ? undefined : normalizeErrorInfo(record.error, 'Language server error')
  const progress = parseProgress(record.progress)
  return {
    state: state as ServerState,
    capabilities: parseCapabilities(record.capabilities),
    ...(error === undefined ? {} : { error }),
    ...(progress === undefined ? {} : { progress }),
  }
}

function parseLocation(value: unknown): LocationItem | null {
  const record = asRecord(value)
  if (record === undefined) return null
  const address = asString(record.address)
  const path = asString(record.path)
  if (address === undefined || path === undefined) return null
  if (!isRangeValue(record.range) || !isRangeValue(record.selectionRange)) return null
  const snippet = asString(record.snippet)
  return {
    address,
    path,
    range: record.range,
    selectionRange: record.selectionRange,
    ...(snippet === undefined ? {} : { snippet }),
  }
}

function parseLocations(value: unknown): LocationItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: LocationItem[] = []
  for (const item of value) {
    const parsed = parseLocation(item)
    if (parsed !== null) items.push(parsed)
  }
  return items
}

function parseRelated(value: unknown): DiagnosticRelated[] | undefined {
  if (!Array.isArray(value)) return undefined
  const related: DiagnosticRelated[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (record === undefined) continue
    const message = asString(record.message)
    if (message === undefined) continue
    const address = asString(record.address)
    const path = asString(record.path)
    const range = isRangeValue(record.range) ? record.range : undefined
    related.push({
      message,
      ...(address === undefined ? {} : { address }),
      ...(path === undefined ? {} : { path }),
      ...(range === undefined ? {} : { range }),
    })
  }
  return related
}

function parseDiagnostics(value: unknown): DiagnosticItem[] | undefined {
  if (!Array.isArray(value)) return undefined
  const diagnostics: DiagnosticItem[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (record === undefined || !isRangeValue(record.range)) continue
    const severity = record.severity
    if (typeof severity !== 'string' || !SEVERITIES.includes(severity as DiagnosticSeverity)) continue
    const message = asString(record.message)
    if (message === undefined) continue
    const source = asString(record.source)
    const code = asString(record.code)
    const related = parseRelated(record.related)
    diagnostics.push({
      range: record.range,
      severity: severity as DiagnosticSeverity,
      message,
      ...(source === undefined ? {} : { source }),
      ...(code === undefined ? {} : { code }),
      ...(related === undefined ? {} : { related }),
    })
  }
  return diagnostics
}

function parseOutlineSymbol(value: unknown): OutlineSymbol | null {
  const record = asRecord(value)
  if (record === undefined) return null
  const name = asString(record.name)
  const kind = asString(record.kind)
  if (name === undefined || kind === undefined) return null
  if (!isRangeValue(record.range) || !isRangeValue(record.selectionRange)) return null
  const detail = asString(record.detail)
  const children: OutlineSymbol[] = []
  if (Array.isArray(record.children)) {
    for (const child of record.children) {
      const parsed = parseOutlineSymbol(child)
      if (parsed !== null) children.push(parsed)
    }
  }
  return {
    name,
    kind: kind as OutlineSymbol['kind'],
    range: record.range,
    selectionRange: record.selectionRange,
    children,
    ...(detail === undefined ? {} : { detail }),
    ...(record.deprecated === true ? { deprecated: true } : {}),
  }
}

function parseHover(value: unknown): HoverInfo | null | undefined {
  if (value === null) return null
  const record = asRecord(value)
  if (record === undefined) return undefined
  const markdown = asString(record.markdown)
  if (markdown === undefined) return undefined
  const range = isRangeValue(record.range) ? record.range : undefined
  return { markdown, ...(range === undefined ? {} : { range }) }
}

function parseResponse(record: UnknownRecord): ResponseMessage | null {
  const id = asString(record.id)
  if (id === undefined || typeof record.ok !== 'boolean') return null
  if (!record.ok) {
    return { type: 'response', id, ok: false, error: normalizeErrorInfo(record.error, 'Request failed') }
  }
  const result = asRecord(record.result)
  if (result === undefined) return null
  const kind = asString(result.kind)
  if (kind === 'hover') {
    const value = parseHover(result.value)
    if (value === undefined) return null
    return { type: 'response', id, ok: true, result: { kind, value } }
  }
  if (kind === 'definition') {
    const value = asRecord(result.value)
    if (value === undefined || typeof value.truncated !== 'boolean') return null
    const items = parseLocations(value.items)
    if (items === undefined) return null
    return { type: 'response', id, ok: true, result: { kind, value: { items, truncated: value.truncated } } }
  }
  if (kind === 'references') {
    const value = asRecord(result.value)
    if (value === undefined || typeof value.truncated !== 'boolean' || typeof value.total !== 'number') return null
    const items = parseLocations(value.items)
    if (items === undefined) return null
    return { type: 'response', id, ok: true, result: { kind, value: { items, total: value.total, truncated: value.truncated } } }
  }
  if (kind === 'documentSymbol') {
    const value = asRecord(result.value)
    if (value === undefined || !Array.isArray(value.symbols)) return null
    const symbols: OutlineSymbol[] = []
    for (const symbol of value.symbols) {
      const parsed = parseOutlineSymbol(symbol)
      if (parsed !== null) symbols.push(parsed)
    }
    return { type: 'response', id, ok: true, result: { kind, value: { symbols } } }
  }
  return null
}

/**
 * 解析并校验一条 Host 文本帧；未知或结构不合法的帧返回 null。
 * @param raw - JSON.parse 后的值。
 * @returns 合法的 HostMessage 或 null。
 */
export function parseHostMessage(raw: unknown): HostMessage | null {
  const record = asRecord(raw)
  if (record === undefined) return null
  const type = asString(record.type)
  if (type === undefined) return null
  if (type === 'response') return parseResponse(record)
  const address = asString(record.address)
  if (address === undefined) return null
  switch (type) {
    case 'document': {
      const profile = asString(record.profile)
      const languageId = asString(record.languageId)
      const text = asString(record.text)
      const version = record.version
      if (profile === undefined || !PROFILE_SET.has(profile)) return null
      if (languageId === undefined || !LANGUAGE_SET.has(languageId)) return null
      if (text === undefined || typeof version !== 'number') return null
      const message: DocumentMessage = {
        type, address, profile: profile as LanguageProfile, languageId: languageId as LanguageId, version, text,
      }
      return message
    }
    case 'documentChanged': {
      const text = asString(record.text)
      const version = record.version
      if (text === undefined || typeof version !== 'number') return null
      const message: DocumentChangedMessage = { type, address, version, text }
      return message
    }
    case 'fileGone': {
      const message: FileGoneMessage = { type, address }
      return message
    }
    case 'fileError': {
      const message: FileErrorMessage = { type, address, error: normalizeErrorInfo(record.error, 'File error') }
      return message
    }
    case 'serverStatus': {
      const profile = asString(record.profile)
      const status = parseServerStatus(record.status)
      if (profile === undefined || !PROFILE_SET.has(profile) || status === null) return null
      const message: ServerStatusMessage = { type, address, profile: profile as LanguageProfile, status }
      return message
    }
    case 'diagnostics': {
      const diagnostics = parseDiagnostics(record.diagnostics)
      if (diagnostics === undefined) return null
      return { type, address, diagnostics }
    }
    default:
      return null
  }
}

// ---- 管理器内部类型 ----

interface TabRecord {
  readonly tabId: string
  readonly address: string
  signal: AbortSignal
  onAbort: () => void
}

interface PendingRequest {
  readonly id: string
  readonly address: string
  readonly kind: ClientRequest['kind']
  resolve(value: RequestResult['value']): void
  reject(error: CodeIntelRequestError): void
}

interface ConnectionAttempt {
  readonly generation: number
  readonly socket: WebSocketLike
  opened: boolean
  nextId: number
  readonly pending: Map<string, PendingRequest>
}

const DEFAULT_TIMERS: TimerHost = {
  setTimeout(callback, delayMs) { return globalThis.setTimeout(callback, delayMs) },
  clearTimeout(handle) { globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>) },
}

const DEFAULT_SOCKET_FACTORY = (url: string): WebSocketLike => new WebSocket(url) as unknown as WebSocketLike

const IDLE_CONNECTION: ConnectionInfo = Object.freeze({ phase: 'idle', attempt: 0 })

/** 没有服务状态时的启动中状态（清空旧能力，避免服务重启期间发出无效请求）。 */
function startingStatus(): ServerStatus {
  return { state: 'starting', capabilities: NO_CAPABILITIES, progress: null }
}

function emptyDoc(address: string): DocState {
  return {
    address,
    document: null,
    diagnostics: [],
    serverStatus: null,
    fileError: null,
    fileGone: false,
  }
}

function requestError(code: ErrorInfo['code'], message: string): CodeIntelRequestError {
  return new CodeIntelRequestError({ code, message })
}

/** 页面级 LSP 连接与文档订阅管理器。 */
export class LspConnectionManager {
  private readonly createSocket: (url: string) => WebSocketLike
  private readonly timers: TimerHost
  private readonly random: () => number
  private readonly baseUrl: (() => string | undefined) | undefined
  private readonly baseDelayMs: number
  private readonly maxDelayMs: number
  private readonly jitterRatio: number
  private readonly onlineTarget: EventSourceLike | undefined
  private readonly visibilityTarget: VisibilitySourceLike | undefined

  private readonly tabs = new Map<string, TabRecord>()
  private readonly tabAddresses = new Map<string, Set<string>>()
  private readonly documents = new Map<string, DocState>()
  private readonly listeners = new Set<() => void>()

  private snapshot: ConnectionSnapshot = { connection: IDLE_CONNECTION, docs: {} }
  private attempt: ConnectionAttempt | undefined
  private generation = 0
  private reconnectAttempt = 0
  private reconnectTimer: unknown
  private reconnectTimerSet = false
  private disposed = false

  private readonly onOnline = (): void => { this.handleOnline() }
  private readonly onVisibility = (): void => { this.handleVisibilityChange() }

  constructor(options: ManagerOptions = {}) {
    this.createSocket = options.createSocket ?? DEFAULT_SOCKET_FACTORY
    this.timers = options.timers ?? DEFAULT_TIMERS
    this.random = options.random ?? Math.random
    this.baseUrl = options.baseUrl
    this.baseDelayMs = options.baseDelayMs ?? INITIAL_RECONNECT_DELAY_MS
    this.maxDelayMs = options.maxDelayMs ?? MAX_RECONNECT_DELAY_MS
    this.jitterRatio = options.jitterRatio ?? RECONNECT_JITTER_RATIO

    if (options.onlineTarget !== undefined) this.onlineTarget = options.onlineTarget
    else if (typeof window !== 'undefined') this.onlineTarget = window
    if (options.visibilityTarget !== undefined) this.visibilityTarget = options.visibilityTarget
    else if (typeof document !== 'undefined') this.visibilityTarget = document

    this.onlineTarget?.addEventListener('online', this.onOnline)
    this.visibilityTarget?.addEventListener('visibilitychange', this.onVisibility)
  }

  /** 订阅页级快照变化。 */
  readonly subscribe = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** 当前页级快照。 */
  readonly getSnapshot = (): ConnectionSnapshot => this.snapshot

  /**
   * 为打开的标签页取得文档订阅。同一标签页重复调用是幂等的；释放由 `signal` 中止驱动，
   * 组件卸载不会释放订阅（隐藏标签页继续接收文档与诊断更新）。
   * @param tabId - 标签页 id。
   * @param address - 文件资源地址。
   * @param signal - 标签页生命周期信号（关闭/插件卸载时触发）。
   */
  acquire(tabId: string, address: string, signal: AbortSignal): void {
    if (this.disposed || signal.aborted) return
    const existing = this.tabs.get(tabId)
    if (existing !== undefined) {
      if (existing.address === address && existing.signal === signal) return
      this.release(tabId)
    }
    const record: TabRecord = {
      tabId,
      address,
      signal,
      onAbort: () => { this.release(tabId) },
    }
    this.tabs.set(tabId, record)
    signal.addEventListener('abort', record.onAbort, { once: true })

    let tabs = this.tabAddresses.get(address)
    const first = tabs === undefined
    if (tabs === undefined) {
      tabs = new Set()
      this.tabAddresses.set(address, tabs)
    }
    tabs.add(tabId)

    if (first) {
      const doc = emptyDoc(address)
      this.documents.set(address, doc)
      this.publish({ ...this.snapshot, docs: { ...this.snapshot.docs, [address]: doc } })
      if (this.attempt !== undefined && this.attempt.opened) {
        this.sendOn(this.attempt, { type: 'open', address })
      } else {
        this.connect()
      }
    } else if (this.attempt === undefined) {
      this.connect()
    }
  }

  /**
   * 释放一个标签页的订阅；通常由 `tab.signal` 中止触发。
   * @param tabId - 标签页 id。
   */
  release(tabId: string): void {
    const record = this.tabs.get(tabId)
    if (record === undefined) return
    this.tabs.delete(tabId)
    record.signal.removeEventListener('abort', record.onAbort)
    const tabs = this.tabAddresses.get(record.address)
    if (tabs === undefined) return
    tabs.delete(tabId)
    if (tabs.size > 0) return
    this.tabAddresses.delete(record.address)
    this.closeAddress(record.address)
  }

  /**
   * 发起一条语义请求。连接未就绪、地址未订阅或已取消时 reject。
   * @param address - 文件资源地址。
   * @param request - 语义请求。
   * @param options - 取消信号。
   * @returns 对应请求种类的成功值。
   */
  request<R extends ClientRequest>(address: string, request: R, options: RequestOptions = {}): Promise<RequestValue<R>> {
    const attempt = this.attempt
    if (this.disposed || attempt === undefined || !attempt.opened) {
      return Promise.reject(requestError('server-stopped', 'Language server is not connected'))
    }
    if (!this.documents.has(address)) {
      return Promise.reject(requestError('not-open', 'The file is not open'))
    }
    const signal = options.signal
    if (signal?.aborted === true) {
      return Promise.reject(requestError('request-cancelled', 'Request cancelled'))
    }
    const id = String(attempt.nextId++)
    return new Promise<RequestValue<R>>((resolve, reject) => {
      let settled = false
      const finish = (settle: () => void): void => {
        if (settled) return
        settled = true
        if (signal !== undefined) signal.removeEventListener('abort', onAbort)
        settle()
      }
      const onAbort = (): void => {
        if (!attempt.pending.delete(id)) return
        if (this.attempt === attempt && attempt.opened) {
          this.sendOn(attempt, { type: 'cancel', id })
        }
        finish(() => { reject(requestError('request-cancelled', 'Request cancelled')) })
      }
      const pending: PendingRequest = {
        id,
        address,
        kind: request.kind,
        resolve: (value) => {
          attempt.pending.delete(id)
          finish(() => { resolve(value as RequestValue<R>) })
        },
        reject: (error) => {
          attempt.pending.delete(id)
          finish(() => { reject(error) })
        },
      }
      attempt.pending.set(id, pending)
      if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
      const sent = this.sendOn(attempt, { type: 'request', id, address, request })
      if (!sent) {
        attempt.pending.delete(id)
        finish(() => { reject(requestError('request-failed', 'Could not send the request')) })
      }
    })
  }

  /**
   * 请求 Host 重新读取文件内容（保留旧正文直到新文本到达）。
   * @param address - 文件地址。
   * @returns 是否已发送。
   */
  reload(address: string): boolean {
    if (!this.documents.has(address)) return false
    return this.sendOn(this.attempt, { type: 'reload', address })
  }

  /**
   * 请求 Host 重启该文件所用的语言服务；本地取消仍挂起的旧请求并标记启动中。
   * @param address - 文件地址。
   * @returns 是否已发送。
   */
  restart(address: string): boolean {
    const doc = this.documents.get(address)
    if (doc === undefined) return false
    this.cancelPendingForAddress(address, requestError('request-cancelled', 'Language server restarting'))
    const sent = this.sendOn(this.attempt, { type: 'restart', address })
    if (!sent) return false
    this.updateDoc(address, current => ({ ...current, serverStatus: startingStatus(), diagnostics: [] }))
    return true
  }

  /** 立即重试当前退避中的连接（不重置退避次数，成功后归零）。 */
  retryNow(): void {
    if (this.disposed || this.documents.size === 0) return
    if (this.attempt !== undefined) return
    this.clearReconnectTimer()
    this.connect()
  }

  /** 浏览器 online 事件：有活动订阅且当前没有连接尝试时立刻重试。 */
  handleOnline(): void {
    this.retryNow()
  }

  /** 浏览器 visibilitychange：回到可见时提前重试。 */
  handleVisibilityChange(): void {
    if (this.visibilityTarget?.visibilityState !== undefined && this.visibilityTarget.visibilityState !== 'visible') return
    this.retryNow()
  }

  /** 当前有活动订阅的地址列表。 */
  activeAddresses(): readonly string[] {
    return [...this.documents.keys()]
  }

  /** 当前有活动订阅的标签页 id 列表。 */
  activeTabs(): readonly string[] {
    return [...this.tabs.keys()]
  }

  /** 插件卸载：阻止后续连接、关闭 socket、拒绝挂起请求、移除信号监听。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.onlineTarget?.removeEventListener('online', this.onOnline)
    this.visibilityTarget?.removeEventListener('visibilitychange', this.onVisibility)
    this.clearReconnectTimer()
    for (const record of this.tabs.values()) {
      record.signal.removeEventListener('abort', record.onAbort)
    }
    this.tabs.clear()
    this.tabAddresses.clear()
    const attempt = this.attempt
    this.attempt = undefined
    if (attempt !== undefined) {
      attempt.opened = false
      this.rejectPending(attempt, requestError('request-cancelled', 'Language server connection closed'))
      try { attempt.socket.close(NORMAL_CLOSE_CODE, 'plugin unloaded') } catch { /* socket already closed */ }
    }
    this.documents.clear()
    this.listeners.clear()
    this.snapshot = { connection: IDLE_CONNECTION, docs: {} }
  }

  private publish(next: ConnectionSnapshot): void {
    this.snapshot = next
    for (const listener of [...this.listeners]) {
      try { listener() } catch { /* a listener must not break connection processing */ }
    }
  }

  private setConnection(connection: ConnectionInfo, docs?: Readonly<Record<string, DocState>>): void {
    const nextDocs = docs ?? this.snapshot.docs
    const same = this.snapshot.connection.phase === connection.phase
      && this.snapshot.connection.attempt === connection.attempt
      && this.snapshot.connection.error === connection.error
      && nextDocs === this.snapshot.docs
    if (same) return
    this.publish({ connection, docs: nextDocs })
  }

  private updateDoc(address: string, update: (doc: DocState) => DocState): void {
    const current = this.documents.get(address)
    if (current === undefined) return
    const next = update(current)
    if (next === current) return
    this.documents.set(address, next)
    this.publish({ ...this.snapshot, docs: { ...this.snapshot.docs, [address]: next } })
  }

  private closeAddress(address: string): void {
    const attempt = this.attempt
    if (attempt !== undefined) {
      for (const pending of [...attempt.pending.values()]) {
        if (pending.address !== address) continue
        if (attempt.opened) this.sendOn(attempt, { type: 'cancel', id: pending.id })
        pending.reject(requestError('request-cancelled', 'The file was closed'))
      }
      if (attempt.opened) this.sendOn(attempt, { type: 'close', address })
    }
    this.documents.delete(address)
    const { [address]: _removed, ...rest } = this.snapshot.docs
    this.publish({ ...this.snapshot, docs: rest })

    if (this.documents.size === 0) {
      this.teardownConnection()
    }
  }

  private teardownConnection(): void {
    this.clearReconnectTimer()
    this.reconnectAttempt = 0
    const attempt = this.attempt
    this.attempt = undefined
    if (attempt !== undefined) {
      attempt.opened = false
      this.rejectPending(attempt, requestError('request-cancelled', 'Language server connection closed'))
      try { attempt.socket.close(NORMAL_CLOSE_CODE, 'no subscriptions') } catch { /* socket already closed */ }
    }
    this.setConnection(IDLE_CONNECTION)
  }

  private rejectPending(attempt: ConnectionAttempt, error: CodeIntelRequestError): void {
    for (const pending of [...attempt.pending.values()]) pending.reject(error)
  }

  private cancelPendingForAddress(address: string, error: CodeIntelRequestError): void {
    const attempt = this.attempt
    if (attempt === undefined) return
    for (const pending of [...attempt.pending.values()]) {
      if (pending.address !== address) continue
      if (attempt.opened) this.sendOn(attempt, { type: 'cancel', id: pending.id })
      pending.reject(error)
    }
  }

  private clearReconnectTimer(): void {
    if (!this.reconnectTimerSet) return
    this.reconnectTimerSet = false
    const handle = this.reconnectTimer
    this.reconnectTimer = undefined
    this.timers.clearTimeout(handle)
  }

  private connect(): void {
    if (this.disposed || this.documents.size === 0 || this.attempt !== undefined) return
    this.clearReconnectTimer()
    let url: string
    try {
      url = lspSocketUrl(this.baseUrl?.())
    } catch (error) {
      this.scheduleReconnect(error instanceof Error ? error.message : String(error))
      return
    }
    let socket: WebSocketLike
    try {
      socket = this.createSocket(url)
    } catch (error) {
      this.scheduleReconnect(error instanceof Error ? error.message : String(error))
      return
    }
    const attempt: ConnectionAttempt = {
      generation: ++this.generation,
      socket,
      opened: false,
      nextId: 1,
      pending: new Map(),
    }
    this.attempt = attempt
    this.setConnection({
      phase: 'connecting',
      attempt: this.reconnectAttempt,
      ...(this.reconnectAttempt > 0 ? { error: this.snapshot.connection.error } : {}),
    })
    socket.addEventListener('open', () => { this.handleOpen(attempt) })
    socket.addEventListener('message', (event) => { this.handleMessageEvent(attempt, event) })
    socket.addEventListener('error', () => {
      // 浏览器的 error 之后必有 close；重连与错误清理统一在 close 中处理。
    })
    socket.addEventListener('close', (event) => { this.handleClose(attempt, event) })
  }

  private handleOpen(attempt: ConnectionAttempt): void {
    if (this.disposed || this.attempt !== attempt) return
    attempt.opened = true
    this.reconnectAttempt = 0
    this.clearReconnectTimer()
    // 新连接上的服务状态未知；清空旧能力直到 Host 重新报告，避免点击尚未恢复的操作。
    const docs: Record<string, DocState> = {}
    for (const [address, doc] of this.documents) {
      const next = { ...doc, serverStatus: startingStatus(), diagnostics: [] }
      this.documents.set(address, next)
      docs[address] = next
    }
    this.publish({ connection: { phase: 'open', attempt: 0 }, docs })
    for (const address of this.documents.keys()) {
      this.sendOn(attempt, { type: 'open', address })
    }
  }

  private handleMessageEvent(attempt: ConnectionAttempt, event: WebSocketEventLike): void {
    if (this.disposed || this.attempt !== attempt) return
    if (typeof event.data !== 'string') return
    let raw: unknown
    try {
      raw = JSON.parse(event.data) as unknown
    } catch {
      return
    }
    const message = parseHostMessage(raw)
    if (message !== null) this.handleHostMessage(attempt, message)
  }

  private handleClose(attempt: ConnectionAttempt, event: WebSocketEventLike): void {
    if (this.attempt !== attempt) return
    this.attempt = undefined
    attempt.opened = false
    const reason = typeof event.reason === 'string' && event.reason !== ''
      ? event.reason
      : typeof event.code === 'number' ? `close ${String(event.code)}` : 'connection closed'
    this.rejectPending(attempt, requestError('request-failed', 'Connection closed before response'))
    if (this.disposed || this.documents.size === 0) {
      this.setConnection(IDLE_CONNECTION)
      return
    }
    this.scheduleReconnect(reason)
  }

  private scheduleReconnect(error: string): void {
    if (this.disposed || this.documents.size === 0) {
      this.setConnection(IDLE_CONNECTION)
      return
    }
    this.reconnectAttempt += 1
    const attempt = this.reconnectAttempt
    const delay = reconnectDelayMs(
      attempt, this.random, this.baseDelayMs, this.maxDelayMs, this.jitterRatio,
    )
    this.setConnection({ phase: 'reconnecting', attempt, error })
    this.clearReconnectTimer()
    this.reconnectTimerSet = true
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimerSet = false
      this.reconnectTimer = undefined
      this.connect()
    }, delay)
  }

  private sendOn(attempt: ConnectionAttempt | undefined, message: ClientMessage): boolean {
    if (this.disposed || attempt === undefined || this.attempt !== attempt || !attempt.opened) return false
    try {
      attempt.socket.send(JSON.stringify(message))
      return true
    } catch {
      return false
    }
  }

  private handleHostMessage(attempt: ConnectionAttempt, message: HostMessage): void {
    if (message.type === 'response') {
      const pending = attempt.pending.get(message.id)
      if (pending === undefined) return
      if (!message.ok) {
        pending.reject(new CodeIntelRequestError(message.error))
        return
      }
      if (message.result.kind !== pending.kind) {
        pending.reject(requestError('internal', 'Response kind does not match request kind'))
        return
      }
      pending.resolve(message.result.value)
      return
    }
    const address = message.address
    const doc = this.documents.get(address)
    if (doc === undefined) return
    switch (message.type) {
      case 'document':
        this.updateDoc(address, current => ({
          ...current,
          document: {
            text: message.text,
            version: message.version,
            profile: message.profile,
            languageId: message.languageId,
          },
          diagnostics: [],
          fileError: null,
          fileGone: false,
        }))
        return
      case 'documentChanged':
        this.updateDoc(address, current => {
          if (current.document === null) return current
          const unchanged = current.document.text === message.text
          return {
            ...current,
            document: { ...current.document, text: message.text, version: message.version },
            // Host 重读未变更的文件仍会回 documentChanged 确认刷新；语言服务没有收到
            // didChange 时不会重推诊断，因此文本相同时保留原诊断。
            diagnostics: unchanged ? current.diagnostics : [],
            fileError: null,
            fileGone: false,
          }
        })
        return
      case 'fileGone':
        this.updateDoc(address, current => ({
          ...current,
          diagnostics: [],
          fileError: null,
          fileGone: true,
        }))
        return
      case 'fileError':
        this.updateDoc(address, current => ({
          ...current,
          diagnostics: [],
          fileError: message.error,
          fileGone: false,
        }))
        return
      case 'serverStatus':
        this.updateDoc(address, current => ({
          ...current,
          serverStatus: message.status,
          // 重启/重连开始后旧诊断的位置不再可信；Host 随后会补发当前诊断（空数组也发）。
          ...(message.status.state === 'starting' ? { diagnostics: [] } : {}),
        }))
        return
      case 'diagnostics':
        this.updateDoc(address, current => ({ ...current, diagnostics: message.diagnostics }))
        return
    }
  }
}
