/**
 * `/email-api` 同源 HTTP 路由：邮箱面板的取数与动作都走这里，与模型工具共用同一个
 * `MailOperations` 实现。
 *
 * 安全约束：
 * - 路由声明为 `prefix` 且 `auth: 'required'`，要求认证（与会话 cookie 同源）；
 * - 处理函数再校验 `peer.principal.kind === 'owner'`，非 owner（例如 LiveShare 查看者）或
 *   缺少 peer 一律 403；
 * - 额外拒绝 `Sec-Fetch-Site` 存在且不是 `same-origin` / `none` 的跨站请求；
 * - 请求体上限 `MAX_API_BODY_BYTES`（30 MiB），读取超时 30 秒，解析错误 / 超限 / 超时都返回
 *   JSON 错误信封；
 * - 所有 JSON 响应带 `cache-control: no-store` 与 `x-content-type-options: nosniff`；附件
 *   下载同样如此，并用 RFC 5987 的 `filename*` 携带中文文件名；
 * - 业务错误 `EmailError` 按其 `status` 返回 `{ ok: false, error: { code, message } }`；
 *   未知错误一律 500 + 通用消息，不向客户端回显内部细节；日志里不写请求体与授权码。
 *
 * 端点与响应形状见 `src/protocol.ts` 顶部注释。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
// 仅类型：把 `ctx.webServer` / `ctx.logger` 的服务契约合并进来。
import type {} from '@deepseek-ai/dsh-host-webserver'
import {
  API_PREFIX,
  API_ROUTES,
  MAX_API_BODY_BYTES,
  MAX_PAGE_SIZE,
  isRecord,
  type AccountInput,
  type ApiErrorBody,
  type AttachmentInput,
  type ComposeFields,
  type ConnectionTestResult,
  type DraftInput,
  type MessageListQuery,
  type ReplyInput,
  type ReplyMode,
  type SendInput,
  type UpdateAction,
} from '../protocol.ts'
import type { LoggerLike, WebPeerLike, WebRouteLike, WebServerLike } from './context.ts'
import { EmailError, messageOf } from './errors.ts'
import type { AttachmentDownload, MailOperations } from './service-contract.ts'

/** 读取 JSON 请求体的默认超时（毫秒）。 */
export const BODY_READ_TIMEOUT_MS = 30_000

/** HTTP API 的可注入选项（主要供测试调小请求体上限 / 超时）。 */
export interface EmailApiOptions {
  /** 诊断出口；只记录端点与错误摘要，不记录请求体与授权码。 */
  readonly onError?: (message: string, error?: unknown) => void
  /** 请求体字节上限；默认 `MAX_API_BODY_BYTES`。 */
  readonly maxBodyBytes?: number
  /** 请求体读取超时；默认 `BODY_READ_TIMEOUT_MS`。 */
  readonly bodyReadTimeoutMs?: number
}

/* ------------------------------------------------------------ 响应辅助 */

/** 发送 JSON；统一 no-store 与 nosniff。 */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded === true || res.destroyed === true) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(payload))
}

/** 发送失败信封。 */
function sendFailure(res: ServerResponse, status: number, code: string, message: string): void {
  const payload: ApiErrorBody = { ok: false, error: { code, message } }
  sendJson(res, status, payload)
}

/** RFC 5987 / 6266 的 attachment 头：ASCII 回退 + UTF-8 `filename*`。 */
function contentDisposition(filename: string): string {
  // 去掉会破坏头部的换行与引号，避免响应头注入。
  const cleaned = filename.replace(/[\r\n"]/g, '_').trim()
  const name = cleaned === '' ? 'attachment' : cleaned
  const ascii = name.replace(/\\/g, '_').replace(/[^\x20-\x7e]/g, '_')
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

/** 发送附件二进制；同样 no-store / nosniff。 */
function sendAttachment(res: ServerResponse, download: AttachmentDownload): void {
  if (res.writableEnded === true || res.destroyed === true) return
  const content = Buffer.isBuffer(download.content) ? download.content : Buffer.from(download.content)
  const contentType = typeof download.contentType === 'string' && download.contentType.trim() !== ''
    ? download.contentType.trim()
    : 'application/octet-stream'
  res.statusCode = 200
  res.setHeader('content-type', contentType)
  res.setHeader('content-disposition', contentDisposition(download.filename))
  res.setHeader('content-length', String(content.length))
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(content)
}

/* ------------------------------------------------------------ 请求体读取 */

/** 请求体读取错误（带 HTTP 状态码与错误码）。 */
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

/** 读取 JSON 请求体；空体当 `{}`；超过上限、非 JSON 或超时都抛出 `BodyError`。 */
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
      if (typeof req.resume === 'function') req.resume()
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
        fail(413, 'PAYLOAD_TOO_LARGE', `请求体超过 ${maxBytes} 字节上限`)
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
        fail(400, 'INVALID_JSON', '请求体不是合法 JSON')
      }
    }

    const onError = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const onClose = (): void => {
      fail(408, 'REQUEST_ABORTED', '读取请求体之前连接已关闭')
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('close', onClose)
    timer = setTimeout(
      () => fail(408, 'REQUEST_TIMEOUT', `读取请求体超时（${timeoutMs} 毫秒）`),
      timeoutMs,
    )
    timer.unref?.()
  })
}

/* ------------------------------------------------------------ 安全判定 */

/** 跨站请求：`Sec-Fetch-Site` 存在且不是同源 / 直接访问时拒绝。 */
function isCrossSite(req: IncomingMessage): boolean {
  const raw = req.headers['sec-fetch-site']
  const value = Array.isArray(raw) ? raw[0] : raw
  if (value === undefined) return false
  return value !== 'same-origin' && value !== 'none'
}

/** 只允许 owner；没有 peer（未认证）同样拒绝。 */
function isOwner(peer: WebPeerLike | undefined): boolean {
  return peer?.principal?.kind === 'owner'
}

/* ------------------------------------------------------------ 字段校验 */

function requireField(record: Record<string, unknown>, key: string, hint: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new EmailError('INVALID_INPUT', `参数 ${key}（${hint}）必须是非空字符串`)
  }
  return value
}

function optionalStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw new EmailError('INVALID_INPUT', `参数 ${key} 必须是字符串`)
  return value
}

function optionalNullableStringField(record: Record<string, unknown>, key: string): string | null | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'string') throw new EmailError('INVALID_INPUT', `参数 ${key} 必须是字符串或 null`)
  return value
}

function optionalBooleanField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') throw new EmailError('INVALID_INPUT', `参数 ${key} 必须是布尔值`)
  return value
}

function requireUidField(record: Record<string, unknown>, key = 'uid'): number {
  const value = record[key]
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new EmailError('INVALID_INPUT', `参数 ${key} 必须是正整数`)
  }
  return value
}

function optionalPositiveIntField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new EmailError('INVALID_INPUT', `参数 ${key} 必须是正整数`)
  }
  return value
}

function optionalStringArrayField(record: Record<string, unknown>, key: string): string[] | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) {
    throw new EmailError('INVALID_INPUT', `参数 ${key} 必须是字符串数组`)
  }
  return value as string[]
}

/** 校验附件入参的结构（数量与体积上限由 MailOperations 统一校验）。 */
function parseAttachmentInputs(value: unknown): AttachmentInput[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new EmailError('INVALID_INPUT', '参数 attachments 必须是数组')
  return value.map((item, index) => {
    if (!isRecord(item)) {
      throw new EmailError('INVALID_INPUT', `附件[${index}] 必须是 { filename, contentType?, dataBase64 } 对象`)
    }
    const filename = item['filename']
    if (typeof filename !== 'string' || filename.trim() === '') {
      throw new EmailError('INVALID_INPUT', `附件[${index}] 缺少 filename`)
    }
    const dataBase64 = item['dataBase64']
    if (typeof dataBase64 !== 'string') {
      throw new EmailError('INVALID_INPUT', `附件[${index}] 缺少 dataBase64（base64 原文，不带 data: 前缀）`)
    }
    if (dataBase64.trimStart().startsWith('data:')) {
      throw new EmailError('INVALID_INPUT', `附件[${index}].dataBase64 不能带 data: 前缀，只给 base64 原文`)
    }
    const contentType = item['contentType']
    if (contentType !== undefined && typeof contentType !== 'string') {
      throw new EmailError('INVALID_INPUT', `附件[${index}].contentType 必须是字符串`)
    }
    return {
      filename,
      ...(contentType === undefined ? {} : { contentType }),
      dataBase64,
    }
  })
}

/**
 * 解析写邮件 / 发送共用的字段。
 *
 * `options.requireRecipient`：`/send` 要求 `to` 非空；`/drafts` 允许保存未写完的草稿——
 * `to` 可以省略或为空串（省略时按 `''` 传给服务），但类型仍必须是字符串。`text` 在两条
 * 路径都必须是字符串（可以为空串）。
 */
function parseComposeFields(
  record: Record<string, unknown>,
  options: { readonly requireRecipient: boolean },
): ComposeFields {
  const to = options.requireRecipient
    ? requireField(record, 'to', '收件人地址')
    : (optionalStringField(record, 'to') ?? '')
  const text = record['text']
  if (typeof text !== 'string') {
    throw new EmailError('INVALID_INPUT', '参数 text（正文）必须是字符串，可以为空字符串')
  }
  const cc = optionalStringField(record, 'cc')
  const bcc = optionalStringField(record, 'bcc')
  const subject = optionalStringField(record, 'subject')
  const attachments = parseAttachmentInputs(record['attachments'])
  const inReplyTo = optionalNullableStringField(record, 'inReplyTo')
  const references = optionalStringArrayField(record, 'references')
  return {
    to,
    text,
    ...(cc === undefined ? {} : { cc }),
    ...(bcc === undefined ? {} : { bcc }),
    ...(subject === undefined ? {} : { subject }),
    ...(attachments === undefined ? {} : { attachments }),
    ...(inReplyTo === undefined ? {} : { inReplyTo }),
    ...(references === undefined ? {} : { references }),
  }
}

function parseIntegerText(raw: string, name: string, min: number): number {
  if (!/^\d+$/.test(raw)) throw new EmailError('INVALID_INPUT', `查询参数 ${name} 必须是非负整数`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min) {
    throw new EmailError('INVALID_INPUT', `查询参数 ${name} 必须 ≥ ${min}`)
  }
  return value
}

function integerQueryParam(raw: string | null, name: string, min: number): number {
  if (raw === null || raw.trim() === '') throw new EmailError('INVALID_INPUT', `缺少查询参数 ${name}`)
  return parseIntegerText(raw.trim(), name, min)
}

/** 解析 `/messages` 的查询参数并校验取值。 */
function parseMessageListQuery(params: URLSearchParams): MessageListQuery {
  const query: MessageListQuery = {}
  const folder = params.get('folder')
  if (folder !== null && folder.trim() !== '') query.folder = folder
  const limit = params.get('limit')
  if (limit !== null && limit.trim() !== '') {
    const value = parseIntegerText(limit.trim(), 'limit', 1)
    if (value > MAX_PAGE_SIZE) {
      throw new EmailError('INVALID_INPUT', `查询参数 limit 不能超过 ${MAX_PAGE_SIZE}`)
    }
    query.limit = value
  }
  const offset = params.get('offset')
  if (offset !== null && offset.trim() !== '') {
    query.offset = parseIntegerText(offset.trim(), 'offset', 0)
  }
  const unreadOnly = params.get('unreadOnly')
  if (unreadOnly !== null && unreadOnly.trim() !== '') {
    const value = unreadOnly.trim().toLowerCase()
    if (value === '1' || value === 'true') query.unreadOnly = true
    else if (value === '0' || value === 'false') query.unreadOnly = false
    else throw new EmailError('INVALID_INPUT', '查询参数 unreadOnly 只能是 1 / 0 / true / false')
  }
  const search = params.get('query')
  if (search !== null && search.trim() !== '') query.query = search.trim()
  return query
}

/* ------------------------------------------------------------ 路由处理 */

interface RequestContext {
  readonly req: IncomingMessage
  readonly res: ServerResponse
  readonly url: URL
  readonly service: MailOperations
  readonly maxBodyBytes: number
  readonly bodyReadTimeoutMs: number
}

type RouteHandler = (context: RequestContext) => Promise<void> | void

async function readObject(context: RequestContext): Promise<Record<string, unknown>> {
  const body = await readJsonBody(context.req, context.maxBodyBytes, context.bodyReadTimeoutMs)
  if (!isRecord(body)) throw new EmailError('INVALID_INPUT', '请求体必须是 JSON 对象')
  return body
}

const GET_ROUTES: Readonly<Record<string, RouteHandler>> = {
  [API_ROUTES.account]: async ({ service, res }) => {
    const account = await service.accountSummary()
    sendJson(res, 200, { ok: true, account })
  },
  [API_ROUTES.folders]: async ({ service, res }) => {
    const folders = await service.listFolders()
    sendJson(res, 200, { ok: true, folders })
  },
  [API_ROUTES.messages]: async ({ service, res, url }) => {
    const query = parseMessageListQuery(url.searchParams)
    const result = await service.listMessages(query)
    sendJson(res, 200, { ok: true, result })
  },
  [API_ROUTES.attachment]: async ({ service, res, url }) => {
    const params = url.searchParams
    const folder = params.get('folder') ?? ''
    if (folder.trim() === '') throw new EmailError('INVALID_INPUT', '缺少查询参数 folder')
    const uid = integerQueryParam(params.get('uid'), 'uid', 1)
    const index = integerQueryParam(params.get('index'), 'index', 0)
    const download = await service.readAttachment(folder, uid, index)
    sendAttachment(res, download)
  },
}

const POST_ROUTES: Readonly<Record<string, RouteHandler>> = {
  [API_ROUTES.account]: async context => {
    const body = await readObject(context)
    const address = requireField(body, 'address', '邮箱地址')
    const authCode = optionalStringField(body, 'authCode')
    const displayName = optionalStringField(body, 'displayName')
    const input: AccountInput = {
      address,
      ...(authCode === undefined ? {} : { authCode }),
      ...(displayName === undefined ? {} : { displayName }),
    }
    const account = await context.service.saveAccount(input)
    sendJson(context.res, 200, { ok: true, account })
  },
  [API_ROUTES.accountTest]: async context => {
    const body = await readObject(context)
    const address = optionalStringField(body, 'address')
    const authCode = optionalStringField(body, 'authCode')
    const displayName = optionalStringField(body, 'displayName')
    let result: ConnectionTestResult
    if (address === undefined || address.trim() === '') {
      // 省略 address / 只给 authCode 或 displayName：测试当前已保存 / 环境变量里的账户。
      result = await context.service.testConnection()
    } else {
      result = await context.service.testConnection({
        address,
        ...(authCode === undefined ? {} : { authCode }),
        ...(displayName === undefined ? {} : { displayName }),
      })
    }
    // 连接测试失败也属于 200 的结果（IMAP / SMTP 分别报告）；参数校验失败才走错误信封。
    sendJson(context.res, 200, { ok: true, result })
  },
  [API_ROUTES.accountClear]: async context => {
    await readObject(context)
    const account = await context.service.clearAccount()
    sendJson(context.res, 200, { ok: true, account })
  },
  [API_ROUTES.messageRead]: async context => {
    const body = await readObject(context)
    const folder = requireField(body, 'folder', '文件夹路径')
    const uid = requireUidField(body)
    const markSeen = optionalBooleanField(body, 'markSeen')
    const message = markSeen === undefined
      ? await context.service.readMessage(folder, uid)
      : await context.service.readMessage(folder, uid, { markSeen })
    sendJson(context.res, 200, { ok: true, message })
  },
  [API_ROUTES.messageUpdate]: async context => {
    const body = await readObject(context)
    const folder = requireField(body, 'folder', '文件夹路径')
    const uid = requireUidField(body)
    const actionRaw = requireField(body, 'action', '操作')
    const actions: readonly UpdateAction[] = ['markRead', 'markUnread', 'flag', 'unflag', 'delete', 'move']
    if (!(actions as readonly string[]).includes(actionRaw)) {
      throw new EmailError('INVALID_INPUT', '参数 action 只能是 markRead / markUnread / flag / unflag / delete / move')
    }
    const action = actionRaw as UpdateAction
    const targetFolder = optionalStringField(body, 'targetFolder')
    if (action === 'move' && (targetFolder === undefined || targetFolder.trim() === '')) {
      throw new EmailError('INVALID_INPUT', 'action=move 时必须提供 targetFolder')
    }
    const input = {
      folder,
      uid,
      action,
      ...(action === 'move' && targetFolder !== undefined ? { targetFolder } : {}),
    }
    const result = await context.service.updateMessage(input)
    sendJson(context.res, 200, { ok: true, result })
  },
  [API_ROUTES.drafts]: async context => {
    const body = await readObject(context)
    const fields = parseComposeFields(body, { requireRecipient: false })
    const draftUid = optionalPositiveIntField(body, 'draftUid')
    const input: DraftInput = { ...fields, ...(draftUid === undefined ? {} : { draftUid }) }
    const result = await context.service.saveDraft(input)
    sendJson(context.res, 200, { ok: true, result })
  },
  [API_ROUTES.draftRead]: async context => {
    const body = await readObject(context)
    const uid = requireUidField(body)
    const folderRaw = optionalStringField(body, 'folder')
    let folder: string
    if (folderRaw === undefined || folderRaw.trim() === '') {
      const folders = await context.service.listFolders()
      const drafts = folders.find(entry => entry.role === 'drafts')
      if (drafts === undefined) throw new EmailError('FOLDER_NOT_FOUND', '找不到草稿箱')
      folder = drafts.path
    } else {
      folder = folderRaw
    }
    const draft = await context.service.readDraft(folder, uid)
    sendJson(context.res, 200, { ok: true, draft })
  },
  [API_ROUTES.replyPrepare]: async context => {
    const body = await readObject(context)
    const folder = requireField(body, 'folder', '文件夹路径')
    const uid = requireUidField(body)
    const modeRaw = requireField(body, 'mode', '回复方式')
    if (modeRaw !== 'reply' && modeRaw !== 'replyAll' && modeRaw !== 'forward') {
      throw new EmailError('INVALID_INPUT', '参数 mode 只能是 reply / replyAll / forward')
    }
    const localeRaw = optionalStringField(body, 'locale')
    if (localeRaw !== undefined && localeRaw !== '' && localeRaw !== 'zh' && localeRaw !== 'en') {
      throw new EmailError('INVALID_INPUT', '参数 locale 只能是 zh 或 en')
    }
    const input: ReplyInput = {
      folder,
      uid,
      mode: modeRaw as ReplyMode,
      ...(localeRaw === 'zh' || localeRaw === 'en' ? { locale: localeRaw } : {}),
    }
    const draft = await context.service.prepareReply(input)
    sendJson(context.res, 200, { ok: true, draft })
  },
  [API_ROUTES.send]: async context => {
    const body = await readObject(context)
    const fields = parseComposeFields(body, { requireRecipient: true })
    const draftUid = optionalPositiveIntField(body, 'draftUid')
    const saveToSent = optionalBooleanField(body, 'saveToSent')
    const input: SendInput = {
      ...fields,
      ...(draftUid === undefined ? {} : { draftUid }),
      ...(saveToSent === undefined ? {} : { saveToSent }),
    }
    const result = await context.service.send(input)
    sendJson(context.res, 200, { ok: true, result })
  },
}

/** 把 URL 路径归一成 `API_ROUTES` 里的相对路由（`/email-api/messages` → `/messages`）。 */
function routeOf(pathname: string): string {
  let route: string
  if (pathname === API_PREFIX || pathname === `${API_PREFIX}/`) {
    route = '/'
  } else if (pathname.startsWith(`${API_PREFIX}/`)) {
    route = pathname.slice(API_PREFIX.length)
  } else {
    route = pathname
  }
  if (route.length > 1 && route.endsWith('/')) {
    route = route.replace(/\/+$/, '') || '/'
  }
  return route
}

/** 某个路由允许的方法（GET / POST）；没有注册时返回空数组。 */
function allowedMethods(route: string): string[] {
  const methods: string[] = []
  if (Object.hasOwn(GET_ROUTES, route)) methods.push('GET')
  if (Object.hasOwn(POST_ROUTES, route)) methods.push('POST')
  return methods
}

/* ------------------------------------------------------------ 注册入口 */

/**
 * 注册 `/email-api` 前缀路由（只需一个假 `webServer` 就能单测）。
 * @param webServer - 宿主 Web 服务（或测试替身）。
 * @param service - 邮件应用逻辑，与模型工具共用同一实现。
 * @param options - 诊断出口与测试用的请求体上限 / 超时。
 * @returns 注销路由的 disposer。
 */
export function registerApi(
  webServer: WebServerLike,
  service: MailOperations,
  options: EmailApiOptions = {},
): () => void {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_API_BODY_BYTES
  const bodyReadTimeoutMs = options.bodyReadTimeoutMs ?? BODY_READ_TIMEOUT_MS
  const report = options.onError ?? ((): void => {})

  const handler = async (req: IncomingMessage, res: ServerResponse, peer?: WebPeerLike): Promise<void> => {
    let route = ''
    let method = 'GET'
    try {
      if (!isOwner(peer)) {
        sendFailure(res, 403, 'FORBIDDEN', '需要邮箱所有者权限')
        return
      }
      if (isCrossSite(req)) {
        sendFailure(res, 403, 'FORBIDDEN', '拒绝跨站请求')
        return
      }
      method = (req.method ?? 'GET').toUpperCase()
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      route = routeOf(url.pathname)
      const methods = allowedMethods(route)
      if (methods.length === 0) {
        sendFailure(res, 404, 'NOT_FOUND', `没有这个端点：${route}`)
        return
      }
      const table = method === 'GET' ? GET_ROUTES : method === 'POST' ? POST_ROUTES : undefined
      if (table === undefined || !Object.hasOwn(table, route)) {
        res.setHeader('allow', methods.join(', '))
        sendFailure(res, 405, 'METHOD_NOT_ALLOWED', `不支持 ${method} ${route}`)
        return
      }
      const routeHandler = table[route]
      if (routeHandler === undefined) {
        sendFailure(res, 404, 'NOT_FOUND', `没有这个端点：${route}`)
        return
      }
      await routeHandler({ req, res, url, service, maxBodyBytes, bodyReadTimeoutMs })
    } catch (error) {
      if (res.headersSent === true || res.writableEnded === true) {
        if (res.writableEnded !== true) res.end()
        return
      }
      if (error instanceof BodyError) {
        sendFailure(res, error.status, error.code, error.message)
        return
      }
      if (error instanceof EmailError) {
        sendFailure(res, error.status, error.code, error.message)
        return
      }
      // 未知错误：只把摘要写进宿主日志，响应里不给内部细节。
      report(`处理 ${method} ${route} 失败`, error)
      sendFailure(res, 500, 'INTERNAL', '邮箱服务内部错误，请稍后重试')
    }
  }

  const route: WebRouteLike = {
    kind: 'prefix',
    path: API_PREFIX,
    auth: 'required',
    handler,
  }
  return webServer.register(route)
}

/**
 * 在宿主 Context 上注册 `/email-api`；未提供 `onError` 时把错误摘要写进宿主日志。
 * @param ctx - 宿主 Context（需要 `webServer` 服务）。
 * @param service - 邮件应用逻辑。
 * @param options - 诊断出口与测试用的请求体上限 / 超时。
 * @returns 注销路由的 disposer。
 */
export function registerEmailApi(
  ctx: Context,
  service: MailOperations,
  options: EmailApiOptions = {},
): () => void {
  const onError = options.onError ?? ((message: string, error?: unknown): void => {
    try {
      const detail = error === undefined ? '' : `：${messageOf(error)}`
      const logger = ctx.logger as unknown as LoggerLike | undefined
      logger?.warn?.(`[dsh-email] ${message}${detail}`)
    } catch {
      // 日志服务不可用时不影响 HTTP 响应。
    }
  })
  return registerApi(ctx.webServer, service, { ...options, onError })
}
