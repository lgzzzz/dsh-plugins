/**
 * 内存里的 root 权限提示表。
 *
 * 提示卡片只保存「要显示什么」——完整命令、目录、主机、用户、尝试次数与上次的错误摘要；
 * **不保存密码**。密码只在用户通过同源 HTTP 提交的那一刻出现在 `answer()` 的参数里，
 * 随即交给等待中的工具调用（并只进入 sudo 的标准输入）。提示内容不写入日志、会话或磁盘。
 *
 * 生命周期：工具调用 `ask()` 创建条目并等待；用户在浏览器提交、取消，或提示超时、
 * 工具调用被取消、插件卸载时，条目立即从表里移除并结束等待。一次回答只完成一次。
 */
import { randomBytes } from 'node:crypto'
import {
  MAX_PASSWORD_LENGTH,
  type PromptAction,
  type PromptKind,
  type PromptReason,
  type PromptRequester,
  type PromptView,
} from '../protocol.ts'

/** 一张待显示提示的完整输入（内部使用；公开视图由 {@link PromptStore.pending} 生成）。 */
export interface PromptRequest {
  readonly kind: PromptKind
  /** 模型给出的简短用途说明（仅供参考）。 */
  readonly description: string
  /** 将要执行的完整命令。 */
  readonly command: string
  /** 解析后的工作目录。 */
  readonly cwd: string
  /** 远程主机显示名；本机为 null。 */
  readonly hostLabel: string | null
  /** 当前登录用户。 */
  readonly user: string
  /** 第几次尝试，1 起。 */
  readonly attempt: number
  /** 最多尝试次数。 */
  readonly maxAttempts: number
  /** 上次失败时 sudo 的错误摘要。 */
  readonly lastError?: string | undefined
  /** 确认卡片的原因；密码提示省略或为 null。 */
  readonly reason?: PromptReason | null | undefined
  /** 发起本次 sudo_bash 的会话/代理；无法确定时省略或为 null。 */
  readonly requester?: PromptRequester | null | undefined
}

/** 用户在提示上的回答。 */
export type PromptAnswer =
  | { readonly action: 'submit'; readonly password: string }
  | { readonly action: 'confirm' }
  | { readonly action: 'cancel' }

/** 等待提示时可能出现的失败码。 */
export type PromptErrorCode =
  | 'PROMPT_TIMEOUT'
  | 'PROMPT_ABORTED'
  | 'PROMPT_UNAVAILABLE'

/** 等待提示失败。 */
export class PromptError extends Error {
  readonly code: PromptErrorCode

  /**
   * @param code - 失败码。
   * @param message - 内部诊断文本（不直接展示给模型）。
   */
  constructor(code: PromptErrorCode, message: string) {
    super(message)
    this.name = 'PromptError'
    this.code = code
  }
}

/** `answer()` 的结果：只描述 HTTP 层需要的失败分类，不回显密码。 */
export type AnswerOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'NOT_FOUND' | 'INVALID_ANSWER'; readonly message: string }

/** 提示表的最小接口；工具与路由都只依赖它。 */
export interface PromptStore {
  /** 创建一条提示并等待回答；超时、取消或卸载会以 {@link PromptError} 拒绝。 */
  ask(request: PromptRequest, signal: AbortSignal): Promise<PromptAnswer>
  /** 按 id 作答；`password` 只在密码提示的 `submit` 上使用。 */
  answer(id: string, action: PromptAction, password?: string): AnswerOutcome
  /** 当前所有等待中的提示，按创建顺序（最早的在前）。 */
  pending(): PromptView[]
  /** 拒绝全部等待并清空提示；之后 `ask()` 直接失败。 */
  dispose(): void
}

/** 提示表构造选项。 */
export interface PromptStoreOptions {
  /** 等待最长时间（毫秒）。 */
  readonly timeoutMs: number
  /** 当前时刻（测试可注入）。 */
  readonly now?: () => number
}

/** 一条等待中的提示。 */
interface Entry {
  readonly id: string
  readonly request: PromptRequest
  readonly createdAt: number
  readonly expiresAt: number
  readonly signal: AbortSignal
  readonly resolve: (answer: PromptAnswer) => void
  readonly reject: (error: PromptError) => void
  timer: ReturnType<typeof setTimeout> | undefined
  onAbort: (() => void) | undefined
  settled: boolean
}

/** 拒绝回答时使用的内部错误。 */
function unavailable(): PromptError {
  return new PromptError('PROMPT_UNAVAILABLE', 'root password prompt store is unavailable')
}

/**
 * 创建提示表。
 * @param options - 等待超时与时钟。
 * @returns 提示表。
 */
export function createPromptStore(options: PromptStoreOptions): PromptStore {
  const now = options.now ?? Date.now
  const entries = new Map<string, Entry>()
  let disposed = false

  /** 结束一条等待并从表里移除；重复调用无副作用。 */
  const settle = (entry: Entry, outcome: { answer: PromptAnswer } | { error: PromptError }): void => {
    if (entry.settled) return
    entry.settled = true
    entries.delete(entry.id)
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer)
      entry.timer = undefined
    }
    if (entry.onAbort !== undefined) {
      entry.signal.removeEventListener('abort', entry.onAbort)
      entry.onAbort = undefined
    }
    if ('answer' in outcome) entry.resolve(outcome.answer)
    else entry.reject(outcome.error)
  }

  const ask = (request: PromptRequest, signal: AbortSignal): Promise<PromptAnswer> => {
    if (disposed) return Promise.reject(unavailable())
    if (signal.aborted) return Promise.reject(new PromptError('PROMPT_ABORTED', 'the tool call was aborted'))
    const id = randomBytes(16).toString('hex')
    const createdAt = now()
    const expiresAt = createdAt + options.timeoutMs
    return new Promise<PromptAnswer>((resolve, reject) => {
      const onAbort = (): void => {
        settle(entry, { error: new PromptError('PROMPT_ABORTED', 'the tool call was aborted') })
      }
      const entry: Entry = {
        id,
        request,
        createdAt,
        expiresAt,
        signal,
        resolve,
        reject,
        timer: undefined,
        onAbort,
        settled: false,
      }
      entry.timer = setTimeout(() => {
        settle(entry, {
          error: new PromptError('PROMPT_TIMEOUT', `no answer within ${options.timeoutMs}ms`),
        })
      }, options.timeoutMs)
      // 提示定时器不应单独拖住进程退出；真正等待它的是工具调用本身。
      entry.timer.unref?.()
      entries.set(id, entry)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  const answer = (id: string, action: PromptAction, password?: string): AnswerOutcome => {
    const entry = entries.get(id)
    if (entry === undefined || entry.settled) {
      return { ok: false, code: 'NOT_FOUND', message: 'this prompt is no longer waiting for an answer' }
    }
    let reply: PromptAnswer
    if (action === 'cancel') {
      reply = { action: 'cancel' }
    } else if (entry.request.kind === 'confirm') {
      if (action !== 'confirm') {
        return { ok: false, code: 'INVALID_ANSWER', message: 'this prompt accepts only confirmation or cancellation' }
      }
      reply = { action: 'confirm' }
    } else {
      if (action !== 'submit') {
        return { ok: false, code: 'INVALID_ANSWER', message: 'this prompt accepts the sudo password or cancellation' }
      }
      if (typeof password !== 'string' || password.length === 0) {
        return { ok: false, code: 'INVALID_ANSWER', message: 'a non-empty password is required' }
      }
      if (password.length > MAX_PASSWORD_LENGTH) {
        return { ok: false, code: 'INVALID_ANSWER', message: `the password exceeds ${MAX_PASSWORD_LENGTH} characters` }
      }
      if (/[\r\n\0]/.test(password)) {
        return { ok: false, code: 'INVALID_ANSWER', message: 'the password must be a single line without control characters' }
      }
      reply = { action: 'submit', password }
    }
    settle(entry, { answer: reply })
    return { ok: true }
  }

  const pending = (): PromptView[] => {
    const current = now()
    return [...entries.values()]
      .map(entry => ({
        id: entry.id,
        kind: entry.request.kind,
        description: entry.request.description,
        command: entry.request.command,
        cwd: entry.request.cwd,
        hostLabel: entry.request.hostLabel,
        user: entry.request.user,
        attempt: entry.request.attempt,
        maxAttempts: entry.request.maxAttempts,
        lastError: entry.request.lastError ?? null,
        reason: entry.request.reason ?? null,
        requester: entry.request.requester ?? null,
        createdAt: entry.createdAt,
        remainingMs: Math.max(0, entry.expiresAt - current),
      }))
      .sort((left, right) => left.createdAt - right.createdAt)
  }

  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const entry of [...entries.values()]) settle(entry, { error: unavailable() })
    entries.clear()
  }

  return { ask, answer, pending, dispose }
}
