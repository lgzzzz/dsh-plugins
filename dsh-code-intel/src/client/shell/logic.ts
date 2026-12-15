/**
 * Shell 的纯逻辑：URL 解析、导航参数换算、引用分组、光标格式化、错误词条映射与
 * Shift+F12 判定。这里不依赖 React 或 DOM，可在 Node 测试中直接导入。
 */
import type { CodeIntelKey } from '../locale.ts'
import type {
  DiagnosticItem,
  ErrorCode,
  ErrorInfo,
  LocationItem,
  Position,
  ServerState,
} from '../../shared/protocol.ts'
import { LSP_WS_PATH } from '../../shared/protocol.ts'
import type { NavigationRequest } from '../contracts.ts'

/** 交给右栏的 1 基导航参数；column 只在已知时出现。 */
export interface NavigationParams {
  readonly line: number
  readonly column?: number
}

/** 一个文件下的引用分组。 */
export interface ReferenceGroup {
  readonly address: string
  readonly path: string
  readonly items: readonly LocationItem[]
}

/** 错误码到本地化词条键的完整映射；编译期保证每个 ErrorCode 都有词条。 */
const ERROR_KEYS: Readonly<Record<ErrorCode, CodeIntelKey>> = {
  'bad-request': 'error.bad-request',
  'unsupported-language': 'error.unsupported-language',
  'not-open': 'error.not-open',
  'file-not-found': 'error.file-not-found',
  'file-too-large': 'error.file-too-large',
  'file-not-text': 'error.file-not-text',
  'file-not-regular': 'error.file-not-regular',
  'file-outside-workspace': 'error.file-outside-workspace',
  'file-read-failed': 'error.file-read-failed',
  'server-not-found': 'error.server-not-found',
  'server-start-failed': 'error.server-start-failed',
  'server-initialize-failed': 'error.server-initialize-failed',
  'server-crashed': 'error.server-crashed',
  'server-stopped': 'error.server-stopped',
  'capability-unsupported': 'error.capability-unsupported',
  'request-timeout': 'error.request-timeout',
  'request-cancelled': 'error.request-cancelled',
  'request-failed': 'error.request-failed',
  internal: 'error.internal',
}

/** 所有有效的错误码。 */
export const ERROR_CODES = Object.freeze(Object.keys(ERROR_KEYS) as ErrorCode[])

/**
 * 判断任意值是否为协议定义的错误码。
 * @param value - 待检查的值。
 * @returns 是否为已知 ErrorCode。
 */
export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_KEYS, value)
}

/**
 * 把错误码映射到本地化词条键。
 * @param code - 协议错误码。
 * @returns 本地化词条键。
 */
export function errorMessageKey(code: ErrorCode): CodeIntelKey {
  return ERROR_KEYS[code] ?? 'error.internal'
}

/**
 * 把 Host 发来的错误对象规范化为 ErrorInfo；未知码归为 internal。
 * @param value - 运行时值。
 * @param fallbackMessage - 结构不可读时的技术回退消息。
 * @returns 规范化错误。
 */
export function normalizeErrorInfo(value: unknown, fallbackMessage: string): ErrorInfo {
  if (typeof value === 'object' && value !== null) {
    const record = value as { code?: unknown; message?: unknown }
    const code = isErrorCode(record.code) ? record.code : 'internal'
    const message = typeof record.message === 'string' && record.message !== '' ? record.message : fallbackMessage
    return { code, message }
  }
  return { code: 'internal', message: fallbackMessage }
}

/**
 * 构造连接 /code-intel/lsp 的 WebSocket URL。
 *
 * 与 DSH 自己的 Remote 流一致：使用 `__DSH_TRANSPORT__.streamBaseUrl`、否则
 * `document.baseURI` 作为基址，`new URL('code-intel/lsp', base)` 保留部署前缀，
 * 再按页面协议把 http(s) 换成 ws(s)。浏览器会自动携带同源 Cookie。
 * @param base - 覆盖基址；测试或非页面环境可显式传入。
 * @returns 绝对 ws(s) URL。
 */
export function lspSocketUrl(base?: string): string {
  const transport = (globalThis as {
    readonly __DSH_TRANSPORT__?: { readonly streamBaseUrl?: string }
  }).__DSH_TRANSPORT__
  const documentBase = typeof document === 'undefined' ? undefined : document.baseURI
  const resolved = base ?? transport?.streamBaseUrl ?? documentBase
  if (resolved === undefined) throw new Error('code-intel: no base URL available for the LSP socket')
  // 与 DSH 的 Remote 流一致：去掉前导 `/`，相对 document base 解析以保留部署前缀。
  const url = new URL(LSP_WS_PATH.replace(/^\//u, ''), resolved)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return url.href
}

/**
 * 把 0 基 LSP 位置换算为 1 基行号与列号。
 * @param position - 0 基 LSP 位置。
 * @returns 1 基行号与列号。
 */
export function navigationParamsForPosition(position: Position): NavigationParams {
  return { line: position.line + 1, column: position.character + 1 }
}

/**
 * 将 0 基位置直接换算为编辑器导航请求的 1 基行列（不含 revision）。
 * @param position - 0 基 LSP 位置。
 * @returns 1 基行列。
 */
export function navigationPositionOf(position: Position): { readonly line: number; readonly column: number } {
  return { line: position.line + 1, column: position.character + 1 }
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : undefined
}

/**
 * 从标签页 params 里取出 1 基行/列，构造编辑器导航请求。
 * params 是运行时数据，只接受正整数；line 缺失或非法时返回 null。
 * @param params - `tab.navigation.params`。
 * @param revision - 标签页导航修订号。
 * @returns 编辑器导航请求或 null。
 */
export function navigationRequestFromTab(params: unknown, revision: number): NavigationRequest | null {
  if (typeof params !== 'object' || params === null) return null
  const record = params as { readonly line?: unknown; readonly column?: unknown }
  const line = positiveInteger(record.line)
  if (line === undefined) return null
  const column = positiveInteger(record.column)
  return column === undefined
    ? { line, revision }
    : { line, column, revision }
}

/**
 * 按文件地址分组引用，保留首次出现顺序与组内顺序。
 * @param items - Host 返回的引用位置。
 * @returns 按文件分组的引用。
 */
export function groupReferencesByFile(items: readonly LocationItem[]): readonly ReferenceGroup[] {
  const groups = new Map<string, { address: string; path: string; items: LocationItem[] }>()
  for (const item of items) {
    let group = groups.get(item.address)
    if (group === undefined) {
      group = { address: item.address, path: item.path, items: [] }
      groups.set(item.address, group)
    }
    group.items.push(item)
  }
  return [...groups.values()]
}

/**
 * 统计错误与警告诊断数量。
 * @param diagnostics - 当前文件诊断。
 * @returns 错误与警告计数。
 */
export function countDiagnostics(diagnostics: readonly DiagnosticItem[]): { readonly errors: number; readonly warnings: number } {
  let errors = 0
  let warnings = 0
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity === 'error') errors += 1
    else if (diagnostic.severity === 'warning') warnings += 1
  }
  return { errors, warnings }
}

/**
 * 把 0 基光标位置换算成状态栏使用的 1 基行列。
 * @param position - 0 基光标位置或 null。
 * @returns 1 基行列或 null。
 */
export function formatCursorPosition(position: Position | null): { readonly line: number; readonly column: number } | null {
  if (position === null) return null
  return { line: position.line + 1, column: position.character + 1 }
}

/**
 * 将 `/` 或 `\` 分隔的路径拆成目录前缀与文件名。
 * @param path - 显示路径。
 * @returns 目录前缀（含末尾分隔符，可能为空）与文件名。
 */
export function splitPath(path: string): { readonly directory: string; readonly name: string } {
  const trimmed = path.replace(/[/\\]+$/u, '')
  if (trimmed === '') return { directory: '', name: path }
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\')) + 1
  return { directory: trimmed.slice(0, cut), name: trimmed.slice(cut) }
}

/** 判断键盘事件是否应触发引用（Shift+F12，且不带其它修饰键、不在输入法组合中）。 */
export function isReferencesShortcut(event: {
  readonly key?: string
  readonly shiftKey?: boolean
  readonly ctrlKey?: boolean
  readonly metaKey?: boolean
  readonly altKey?: boolean
  readonly isComposing?: boolean
  readonly defaultPrevented?: boolean
}): boolean {
  if (event.defaultPrevented === true || event.isComposing === true) return false
  return event.key === 'F12' && event.shiftKey === true
    && event.ctrlKey !== true && event.metaKey !== true && event.altKey !== true
}

/**
 * 菜单 / 标签栏的方向键焦点移动。
 * @param key - 键盘事件的 key。
 * @param current - 当前焦点索引；-1 表示焦点不在条目上。
 * @param count - 可用条目数。
 * @param orientation - `vertical` 用上下键，`horizontal` 用左右键。
 * @returns 下一焦点索引，或 null 表示不处理该按键。
 */
export function nextRovingIndex(
  key: string,
  current: number,
  count: number,
  orientation: 'vertical' | 'horizontal',
): number | null {
  if (count <= 0) return null
  const nextKey = orientation === 'vertical' ? 'ArrowDown' : 'ArrowRight'
  const previousKey = orientation === 'vertical' ? 'ArrowUp' : 'ArrowLeft'
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  if (key === nextKey) return current < 0 ? 0 : (current + 1) % count
  if (key === previousKey) return current < 0 ? count - 1 : (current - 1 + count) % count
  return null
}

/**
 * 服务端状态对应的本地化词条键；未收到状态时按启动中处理。
 * @param state - 服务端状态。
 * @returns 词条键。
 */
export function serverStateKey(state: ServerState | undefined): CodeIntelKey {
  switch (state) {
    case 'starting': return 'status.server.starting'
    case 'initializing': return 'status.server.initializing'
    case 'ready': return 'status.server.ready'
    case 'failed': return 'status.server.failed'
    case 'stopped': return 'status.server.stopped'
    default: return 'status.server.starting'
  }
}

/**
 * 构造引用项的本地化跳转标签参数。
 * @param path - 显示路径。
 * @param position - 0 基位置。
 * @returns 词条参数。
 */
export function jumpLabelParams(path: string, position: Position): Record<string, string> {
  return { path, line: String(position.line + 1), column: String(position.character + 1) }
}
