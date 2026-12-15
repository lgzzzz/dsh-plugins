/**
 * `/email-api` 的浏览器侧客户端。
 *
 * 所有请求走同源 fetch（`credentials: 'same-origin'`），成功信封为 `{ ok: true, … }`，
 * 失败信封为 `{ ok: false, error: { code, message } }`；失败统一抛 {@link ApiError}，
 * 由界面层按 code / HTTP 状态转成可读文案。附件下载返回 Blob 与响应头里的文件名。
 */

import {
  API_PREFIX,
  API_ROUTES,
  isRecord,
} from '../protocol.ts'
import type {
  AccountInput,
  AccountResponse,
  AccountSummary,
  AccountTestResponse,
  ConnectionTestResult,
  DraftContent,
  DraftInput,
  DraftReadResponse,
  DraftResponse,
  DraftSaveResult,
  FoldersResponse,
  FolderInfo,
  MessageDetail,
  MessageListQuery,
  MessageListResult,
  MessagesResponse,
  ReadMessageResponse,
  ReplyInput,
  ReplyPrepareResponse,
  PreparedReply,
  SendInput,
  SendResponse,
  SendResult,
  UpdateMessageInput,
  UpdateMessageResponse,
  UpdateMessageResult,
} from '../protocol.ts'

/** 浏览器侧接口错误：保留错误码与 HTTP 状态，`message` 可能是服务端原文或空串。 */
export class ApiError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, status: number, message = '') {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

/** 查询参数表；undefined 与空串会被忽略。 */
export type QueryParams = Record<string, string | number | boolean | undefined>

/**
 * 拼接 `/email-api` 下的 URL 并编码查询参数。
 * @param route - `API_ROUTES` 里的相对路径。
 * @param query - 查询参数。
 * @returns 同源 URL。
 */
export function buildApiUrl(route: string, query?: QueryParams): string {
  const search = new URLSearchParams()
  if (query !== undefined) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === '') continue
      search.set(key, String(value))
    }
  }
  const suffix = search.toString()
  return `${API_PREFIX}${route}${suffix === '' ? '' : `?${suffix}`}`
}

interface RequestInitJson {
  method: 'GET' | 'POST'
  body?: unknown
  query?: QueryParams
}

/** 解析失败信封；不是信封时返回 null。 */
function envelopeError(payload: unknown): ApiError | null {
  if (!isRecord(payload) || payload.ok !== false || !isRecord(payload.error)) return null
  const code = typeof payload.error.code === 'string' && payload.error.code !== ''
    ? payload.error.code
    : 'INTERNAL'
  const message = typeof payload.error.message === 'string' ? payload.error.message : ''
  return new ApiError(code, 0, message)
}

/**
 * 发一次 JSON 请求并校验信封。
 * @param route - 相对路由。
 * @param init - 方法、JSON 请求体与查询参数。
 * @returns 成功信封（已解析）。
 * @throws {@link ApiError} 网络失败、非 2xx、`ok:false` 或响应不是 JSON。
 */
export async function requestJson<T extends object>(route: string, init: RequestInitJson): Promise<T> {
  const url = buildApiUrl(route, init.query)
  let response: Response
  try {
    response = await fetch(url, {
      method: init.method,
      headers: init.body === undefined ? undefined : { 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      credentials: 'same-origin',
    })
  } catch {
    throw new ApiError('NETWORK', 0)
  }
  let text = ''
  try {
    text = await response.text()
  } catch {
    throw new ApiError(response.ok ? 'BAD_RESPONSE' : 'HTTP_ERROR', response.status)
  }
  let payload: unknown = null
  if (text !== '') {
    try {
      payload = JSON.parse(text)
    } catch {
      throw new ApiError(response.ok ? 'BAD_RESPONSE' : 'HTTP_ERROR', response.status)
    }
  }
  const failure = envelopeError(payload)
  if (failure !== null) {
    // 信封优先于 HTTP 状态：宿主对业务错误可能返回 200，也可能返回 4xx/5xx。
    throw new ApiError(failure.code, response.status, failure.message)
  }
  if (!response.ok) throw new ApiError('HTTP_ERROR', response.status)
  if (!isRecord(payload)) throw new ApiError('BAD_RESPONSE', response.status)
  return payload as T
}

/**
 * 读取当前账户的安全视图。
 * @returns 账户摘要（不含授权码）。
 */
export async function fetchAccount(): Promise<AccountSummary> {
  const payload = await requestJson<AccountResponse>(API_ROUTES.account, { method: 'GET' })
  return payload.account
}

/**
 * 保存账户设置；`authCode` 留空表示沿用已保存的授权码。
 * @param input - 地址、可选授权码与显示名。
 * @returns 保存后的账户摘要。
 */
export async function saveAccount(input: AccountInput): Promise<AccountSummary> {
  const payload = await requestJson<AccountResponse>(API_ROUTES.account, { method: 'POST', body: input })
  return payload.account
}

/**
 * 测试连接；不传 `input` 时发送 `{}`，宿主按已保存 / 环境变量账户测试。
 * @param input - 可选的表单值。
 * @returns IMAP 与 SMTP 的分别结果。
 */
export async function testAccount(input?: AccountInput): Promise<ConnectionTestResult> {
  const payload = await requestJson<AccountTestResponse>(API_ROUTES.accountTest, {
    method: 'POST',
    body: input ?? {},
  })
  return payload.result
}

/**
 * 清除凭据服务里保存的账户。
 * @returns 清除后的账户摘要（可能仍由环境变量提供）。
 */
export async function clearAccount(): Promise<AccountSummary> {
  const payload = await requestJson<AccountResponse>(API_ROUTES.accountClear, { method: 'POST', body: {} })
  return payload.account
}

/**
 * 读取文件夹列表。
 * @returns 文件夹及其计数。
 */
export async function fetchFolders(): Promise<FolderInfo[]> {
  const payload = await requestJson<FoldersResponse>(API_ROUTES.folders, { method: 'GET' })
  return payload.folders
}

/**
 * 读取一页邮件。
 * @param query - 文件夹、分页、未读筛选与搜索词。
 * @returns 列表结果。
 */
export async function fetchMessages(query: MessageListQuery): Promise<MessageListResult> {
  const payload = await requestJson<MessagesResponse>(API_ROUTES.messages, {
    method: 'GET',
    query: {
      folder: query.folder,
      limit: query.limit,
      offset: query.offset,
      unreadOnly: query.unreadOnly === true ? '1' : undefined,
      query: query.query === undefined || query.query === '' ? undefined : query.query,
    },
  })
  return payload.result
}

/**
 * 读取一封邮件；默认由宿主把未读标为已读。
 * @param input - 文件夹、uid 与可选 markSeen。
 * @returns 邮件详情。
 */
export async function readMessage(input: { folder: string; uid: number; markSeen?: boolean }): Promise<MessageDetail> {
  const payload = await requestJson<ReadMessageResponse>(API_ROUTES.messageRead, {
    method: 'POST',
    body: input,
  })
  return payload.message
}

/**
 * 标记已读 / 未读、星标、删除或移动邮件。
 * @param input - 文件夹、uid、动作与可选目标文件夹。
 * @returns 更新结果。
 */
export async function updateMessage(input: UpdateMessageInput): Promise<UpdateMessageResult> {
  const payload = await requestJson<UpdateMessageResponse>(API_ROUTES.messageUpdate, {
    method: 'POST',
    body: input,
  })
  return payload.result
}

/**
 * 保存草稿（新建或替换已有草稿）。
 * @param input - 草稿字段与可选 `draftUid`。
 * @returns 新草稿 uid、被替换的旧 uid 与警告。
 */
export async function saveDraft(input: DraftInput): Promise<DraftSaveResult> {
  const payload = await requestJson<DraftResponse>(API_ROUTES.drafts, { method: 'POST', body: input })
  return payload.result
}

/**
 * 读取草稿箱里的一封草稿，附件带完整 base64。
 * @param input - 草稿所在文件夹与 uid。
 * @returns 草稿内容。
 */
export async function readDraft(input: { folder?: string; uid: number }): Promise<DraftContent> {
  const payload = await requestJson<DraftReadResponse>(API_ROUTES.draftRead, { method: 'POST', body: input })
  return payload.draft
}

/**
 * 预填回复 / 全部回复 / 转发内容（不保存）。
 * @param input - 来源邮件与回复模式。
 * @returns 含引用原文的预填字段。
 */
export async function prepareReply(input: ReplyInput): Promise<PreparedReply> {
  const payload = await requestJson<ReplyPrepareResponse>(API_ROUTES.replyPrepare, {
    method: 'POST',
    body: input,
  })
  return payload.draft
}

/**
 * 发送邮件。
 * @param input - 发送字段与可选 `draftUid`。
 * @returns 发送结果（含收件人、已发送副本与警告）。
 */
export async function send(input: SendInput): Promise<SendResult> {
  const payload = await requestJson<SendResponse>(API_ROUTES.send, { method: 'POST', body: input })
  return payload.result
}

/**
 * 从 Content-Disposition 头解析文件名：优先 RFC 5987 的 `filename*`，再退回 `filename`。
 * @param header - 响应头原文。
 * @returns 解码后的文件名；没有时返回 null。
 */
export function parseContentDispositionFilename(header: string): string | null {
  if (header === '') return null
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(header)
  if (star !== null) {
    const encoded = star[1].trim().replace(/^"|"$/g, '')
    try {
      const decoded = decodeURIComponent(encoded)
      if (decoded !== '') return decoded
    } catch {
      // 编码不合法时退回普通 filename。
    }
  }
  const plain = /filename\s*=\s*"((?:\\.|[^"\\])*)"/.exec(header) ?? /filename\s*=\s*([^;]+)/.exec(header)
  if (plain !== null) {
    const raw = plain[1].trim().replace(/^"|"$/g, '').replace(/\\(["\\])/g, '$1')
    if (raw !== '') return raw
  }
  return null
}

/** 附件下载结果。 */
export interface AttachmentDownloadResult {
  blob: Blob
  filename: string
}

/**
 * 下载附件：同源 fetch 取 Blob，文件名取响应头，缺失时用调用方给的兜底名。
 * @param input - 文件夹、邮件 uid 与附件 index。
 * @param fallbackFilename - 响应头没有文件名时使用的名字。
 * @returns Blob 与文件名。
 * @throws {@link ApiError} 网络失败或非 2xx。
 */
export async function downloadAttachment(
  input: { folder: string; uid: number; index: number },
  fallbackFilename?: string,
): Promise<AttachmentDownloadResult> {
  const url = buildApiUrl(API_ROUTES.attachment, {
    folder: input.folder,
    uid: input.uid,
    index: input.index,
  })
  let response: Response
  try {
    response = await fetch(url, { method: 'GET', credentials: 'same-origin' })
  } catch {
    throw new ApiError('NETWORK', 0)
  }
  if (!response.ok) {
    let code = 'HTTP_ERROR'
    let message = ''
    try {
      const text = await response.text()
      if (text !== '') {
        const payload: unknown = JSON.parse(text)
        if (isRecord(payload) && isRecord(payload.error)) {
          if (typeof payload.error.code === 'string') code = payload.error.code
          if (typeof payload.error.message === 'string') message = payload.error.message
        }
      }
    } catch {
      // 非 JSON 错误体按 HTTP 状态处理。
    }
    throw new ApiError(code, response.status, message)
  }
  let blob: Blob
  try {
    blob = await response.blob()
  } catch {
    throw new ApiError('BAD_RESPONSE', response.status)
  }
  const filename = parseContentDispositionFilename(response.headers.get('content-disposition') ?? '')
    ?? fallbackFilename
    ?? 'attachment'
  return { blob, filename }
}
