/**
 * Host 内部错误与 shared 协议 ErrorCode 的归一。
 *
 * 所有对外失败都收敛成 `ErrorInfo`；内部流程用 `CodeIntelError` 抛错并携带
 * `ErrorCode`，这样 WebSocket 层只需按 code 回结构化响应，不需要知道错误来自
 * 文件读取、子进程还是 JSON-RPC。
 */
import type { ErrorCode, ErrorInfo } from '../shared/protocol.ts'

/** 全部协议错误码，用于识别跨模块传入的普通错误对象。 */
const ERROR_CODES: ReadonlySet<string> = new Set<ErrorCode>([
  'bad-request',
  'unsupported-language',
  'not-open',
  'file-not-found',
  'file-too-large',
  'file-not-text',
  'file-not-regular',
  'file-outside-workspace',
  'file-read-failed',
  'server-not-found',
  'server-start-failed',
  'server-initialize-failed',
  'server-crashed',
  'server-stopped',
  'capability-unsupported',
  'request-timeout',
  'request-cancelled',
  'request-failed',
  'internal',
])

/** 带协议错误码的内部异常。 */
export class CodeIntelError extends Error {
  readonly code: ErrorCode

  /**
   * @param code - shared 协议里的稳定错误分类。
   * @param message - 供诊断与回退显示的技术信息。
   */
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'CodeIntelError'
    this.code = code
  }
}

/**
 * 是否为 ErrorCode 字符串。
 * @param value - 待检查值。
 * @returns 是否属于 shared 协议的 ErrorCode。
 */
export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && ERROR_CODES.has(value)
}

/**
 * 提取可读消息，保证非字符串/空消息也有稳定文本。
 * @param error - 任意抛出的值。
 * @returns 截断后的消息。
 */
export function messageOf(error: unknown): string {
  let message: string
  if (typeof error === 'string') message = error
  else if (error instanceof Error) message = error.message
  else if (typeof error === 'object' && error !== null && 'message' in error && typeof (error as { message?: unknown }).message === 'string') {
    message = (error as { message: string }).message
  } else {
    try {
      message = JSON.stringify(error)
    } catch {
      message = String(error)
    }
  }
  if (typeof message !== 'string' || message.length === 0) message = 'unknown error'
  return message.length > 2000 ? `${message.slice(0, 2000)}…` : message
}

/**
 * 把任意失败转成 shared 协议的 ErrorInfo。
 * @param error - 捕获到的失败。
 * @param fallback - 无法分类时使用的错误码。
 * @returns 归一后的 ErrorInfo。
 */
export function toErrorInfo(error: unknown, fallback: ErrorCode): ErrorInfo {
  if (error instanceof CodeIntelError) return { code: error.code, message: messageOf(error) }
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (isErrorCode(code)) return { code, message: messageOf(error) }
  }
  return { code: fallback, message: messageOf(error) }
}

/** workspaceFiles 抛出的 RemoteError code 到协议 ErrorCode 的映射。 */
const WORKSPACE_CODES: Readonly<Record<string, ErrorCode>> = {
  'workspace-file/not-found': 'file-not-found',
  'workspace-file/too-large': 'file-too-large',
  'workspace-file/not-text': 'file-not-text',
  'workspace-file/not-regular-file': 'file-not-regular',
  'workspace-file/outside-workspace': 'file-outside-workspace',
  'workspace-file/watch-unsupported': 'file-read-failed',
  'workspace-file/search-failed': 'file-read-failed',
  'gateway/bad-request': 'bad-request',
}

/**
 * 把 workspaceFiles 的失败映射成协议错误码。
 * @param error - workspaceFiles 调用抛出的值。
 * @returns 携带稳定错误码的 CodeIntelError。
 */
export function mapWorkspaceError(error: unknown): CodeIntelError {
  if (error instanceof CodeIntelError) return error
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && WORKSPACE_CODES[code] !== undefined) {
      return new CodeIntelError(WORKSPACE_CODES[code], messageOf(error))
    }
    if (isErrorCode(code)) return new CodeIntelError(code, messageOf(error))
  }
  return new CodeIntelError('file-read-failed', messageOf(error))
}

/**
 * 把 vscode-jsonrpc 的 ResponseError 映射成协议错误码。
 * @param error - JSON-RPC 调用失败。
 * @returns 携带稳定错误码的 CodeIntelError。
 */
export function mapLspError(error: unknown): CodeIntelError {
  if (error instanceof CodeIntelError) return error
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code
    if (isErrorCode(code)) return new CodeIntelError(code, messageOf(error))
    if (typeof code === 'number') {
      if (code === -32601) return new CodeIntelError('capability-unsupported', messageOf(error))
      if (code === -32800 || code === -32802) return new CodeIntelError('request-cancelled', messageOf(error))
      return new CodeIntelError('request-failed', messageOf(error))
    }
  }
  return new CodeIntelError('request-failed', messageOf(error))
}

/**
 * 是否为取消信号导致的异常。
 * @param error - 捕获到的失败。
 * @returns 是否为 AbortError。
 */
export function isAbortError(error: unknown): boolean {
  if (error === undefined || error === null) return false
  if (typeof error === 'object') {
    const record = error as { name?: unknown; code?: unknown }
    return record.name === 'AbortError' || record.code === 'ABORT_ERR'
  }
  return false
}

/**
 * 子进程在初始化前退出时，根据 stderr 判断是否属于可执行文件缺失
 * （例如 rustup shim 缺少 rust-analyzer 组件）。
 * @param stderr - 服务 stderr 尾部。
 * @returns 是否看似缺少可执行文件/组件。
 */
export function looksLikeMissingExecutable(stderr: string): boolean {
  return /Unknown binary|ENOENT|No such file or directory|command not found|executable file not found|is not an executable/i.test(stderr)
}
