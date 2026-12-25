/**
 * `/root-password-api`：浏览器读取待处理提示、提交密码 / 确认 / 取消的同源 HTTP 路由。
 *
 * 安全约束：
 * - 依赖 DSH Web 服务的会话认证与同源检查；处理函数再校验 `peer.principal.kind === 'owner'`，
 *   非 owner（例如 LiveShare 查看者）一律 403；
 * - 额外拒绝 `Sec-Fetch-Site` 存在且不是 `same-origin` / `none` 的请求；
 * - 只接受 GET `/pending` 与 POST `/answer`；答案请求体上限 16 KiB，读取超时 10 秒；
 * - 响应一律 `cache-control: no-store` 与 `x-content-type-options: nosniff`，永不回显密码；
 * - 提示的密码不会写日志；服务端错误只记录通用消息。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ANSWER_PATH,
  MAX_ANSWER_BODY_BYTES,
  PENDING_PATH,
  type AnswerRequest,
  type ApiFailure,
} from '../protocol.ts'
import type { PromptStore } from './prompts.ts'
import type { WebPeer, WebServerSurface } from './context.ts'

/** 读取请求体的超时。 */
export const BODY_READ_TIMEOUT_MS = 10_000

/** 请求体错误。 */
class BodyError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'BodyError'
    this.status = status
    this.code = code
  }
}

/** 发送 JSON；统一 no-store 与 nosniff。 */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(payload))
}

/** 发送失败信封。 */
function sendFailure(res: ServerResponse, status: number, code: string, message: string): void {
  const payload: ApiFailure = { ok: false, error: { code, message } }
  sendJson(res, status, payload)
}

/** 读取 JSON 请求体；超过上限、非 JSON 或超时都抛出带状态码的错误。 */
function readJsonBody(req: IncomingMessage, maxBytes: number, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      req.removeListener('close', onClose)
    }

    const fail = (status: number, code: string, message: string): void => {
      if (settled) return
      settled = true
      cleanup()
      chunks.length = 0
      req.resume()
      reject(new BodyError(status, code, message))
    }

    const succeed = (value: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }

    const onData = (chunk: Buffer): void => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        fail(413, 'PAYLOAD_TOO_LARGE', `request body exceeds ${maxBytes} bytes`)
        return
      }
      chunks.push(chunk)
    }

    const onEnd = (): void => {
      if (settled) return
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        succeed({})
        return
      }
      try {
        succeed(JSON.parse(text))
      } catch {
        fail(400, 'INVALID_JSON', 'request body is not valid JSON')
      }
    }

    const onError = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const onClose = (): void => {
      fail(408, 'REQUEST_ABORTED', 'connection closed before the request body was read')
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('close', onClose)
    timer = setTimeout(() => fail(408, 'REQUEST_TIMEOUT', 'reading the request body timed out'), timeoutMs)
    timer.unref?.()
  })
}

/** 跨站请求：`Sec-Fetch-Site` 存在且不是同源 / 直接访问时拒绝。 */
function isCrossSite(req: IncomingMessage): boolean {
  const raw = req.headers['sec-fetch-site']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (value === undefined) return false
  return value !== 'same-origin' && value !== 'none'
}

/** 只允许 owner。 */
function isOwner(peer: WebPeer | undefined): boolean {
  return peer?.principal.kind === 'owner'
}

/** 解析答案请求体。 */
function parseAnswer(value: unknown): AnswerRequest | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const id = record.id
  const action = record.action
  if (typeof id !== 'string' || id.length === 0 || id.length > 128) return undefined
  if (action !== 'submit' && action !== 'confirm' && action !== 'cancel') return undefined
  const password = record.password
  if (password !== undefined && typeof password !== 'string') return undefined
  return password === undefined ? { id, action } : { id, action, password }
}

/** 注册路由的选项。 */
export interface RegisterApiOptions {
  /** 只记录不含请求内容的诊断信息。 */
  readonly onError?: (message: string, error?: unknown) => void
}

/**
 * 注册两个精确路由。
 * @param webServer - 宿主 Web 服务。
 * @param store - 提示表。
 * @param options - 诊断出口。
 * @returns 同时撤销两条路由的清理函数。
 */
export function registerApi(
  webServer: WebServerSurface,
  store: PromptStore,
  options: RegisterApiOptions = {},
): () => void {
  const report = (message: string, error?: unknown): void => {
    options.onError?.(message, error)
  }

  const pendingHandler = (req: IncomingMessage, res: ServerResponse, peer?: WebPeer): void => {
    try {
      if (!isOwner(peer)) {
        sendFailure(res, 403, 'FORBIDDEN', 'owner access required')
        return
      }
      if (isCrossSite(req)) {
        sendFailure(res, 403, 'FORBIDDEN', 'cross-site request refused')
        return
      }
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET')
        sendFailure(res, 405, 'METHOD_NOT_ALLOWED', 'use GET')
        return
      }
      sendJson(res, 200, { prompts: store.pending() })
    } catch (error) {
      report('failed to list pending root password prompts', error)
      sendFailure(res, 500, 'INTERNAL', 'could not list pending prompts')
    }
  }

  const answerHandler = async (req: IncomingMessage, res: ServerResponse, peer?: WebPeer): Promise<void> => {
    try {
      if (!isOwner(peer)) {
        sendFailure(res, 403, 'FORBIDDEN', 'owner access required')
        return
      }
      if (isCrossSite(req)) {
        sendFailure(res, 403, 'FORBIDDEN', 'cross-site request refused')
        return
      }
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST')
        sendFailure(res, 405, 'METHOD_NOT_ALLOWED', 'use POST')
        return
      }
      let body: unknown
      try {
        body = await readJsonBody(req, MAX_ANSWER_BODY_BYTES, BODY_READ_TIMEOUT_MS)
      } catch (error) {
        if (error instanceof BodyError) {
          sendFailure(res, error.status, error.code, error.message)
        } else {
          sendFailure(res, 400, 'INVALID_REQUEST', 'could not read the request body')
        }
        return
      }
      const answer = parseAnswer(body)
      if (answer === undefined) {
        sendFailure(res, 400, 'INVALID_REQUEST', 'expected { id, action, password? }')
        return
      }
      const outcome = store.answer(answer.id, answer.action, answer.password)
      if (outcome.ok) {
        sendJson(res, 200, { ok: true })
        return
      }
      sendFailure(res, outcome.code === 'NOT_FOUND' ? 404 : 400, outcome.code, outcome.message)
    } catch (error) {
      report('failed to answer a root password prompt', error)
      sendFailure(res, 500, 'INTERNAL', 'could not process the answer')
    }
  }

  const disposePending = webServer.register({
    kind: 'exact',
    path: PENDING_PATH,
    auth: 'required',
    handler: pendingHandler,
  })
  const disposeAnswer = webServer.register({
    kind: 'exact',
    path: ANSWER_PATH,
    auth: 'required',
    handler: answerHandler,
  })
  return () => {
    disposeAnswer()
    disposePending()
  }
}
