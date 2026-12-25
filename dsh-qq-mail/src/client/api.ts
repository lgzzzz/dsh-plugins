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
  ContactDeleteInput,
  ContactDeleteResponse,
  ContactDetailResponse,
  ContactInput,
  ContactListQuery,
  ContactListResult,
  ContactRecord,
  ContactResponse,
  ContactsResponse,
  ContactUpdateInput,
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
  /** 本次请求的超时时间；省略用默认超时。 */
  timeoutMs?: number
  /** 调用方可选取消信号。 */
  signal?: AbortSignal
  /** 成功信封形状校验；返回 false 时抛 BAD_RESPONSE。 */
  validate?: (payload: Record<string, unknown>) => boolean
}

/** 普通 JSON 请求默认超时。 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 20_000
/** 连接测试（宿主可能连 IMAP/SMTP）超时。 */
export const CONNECTION_TEST_TIMEOUT_MS = 45_000
/** 带附件的草稿保存超时。 */
export const DRAFT_SAVE_TIMEOUT_MS = 120_000
/** 读取草稿（可能带附件 base64）超时。 */
export const READ_DRAFT_TIMEOUT_MS = 60_000
/** 发送邮件（不打断长发送）超时。 */
export const SEND_TIMEOUT_MS = 300_000
/** 附件下载超时。 */
export const ATTACHMENT_DOWNLOAD_TIMEOUT_MS = 60_000
/** 联系人操作（CardDAV）超时。 */
export const CONTACT_REQUEST_TIMEOUT_MS = 30_000

interface RequestAbort {
  signal: AbortSignal
  timedOut: () => boolean
  abortedByCaller: () => boolean
  cleanup: () => void
}

/** 创建请求超时 + 外部取消信号。 */
function createRequestAbort(timeoutMs: number, external?: AbortSignal): RequestAbort {
  const controller = new AbortController()
  let timedOut = false
  let abortedByCaller = false
  const timer: ReturnType<typeof setTimeout> | null = timeoutMs > 0
    ? setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    : null
  const onAbort = (): void => {
    abortedByCaller = true
    controller.abort()
  }
  if (external !== undefined) {
    if (external.aborted) onAbort()
    else external.addEventListener('abort', onAbort, { once: true })
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    abortedByCaller: () => abortedByCaller,
    cleanup: () => {
      if (timer !== null) clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    },
  }
}

/** 请求中断 → ApiError（区分超时、调用方取消与网络错误）。 */
function abortFailure(abort: RequestAbort): ApiError {
  if (abort.timedOut()) return new ApiError('TIMEOUT', 0)
  if (abort.abortedByCaller()) return new ApiError('ABORTED', 0)
  return new ApiError('NETWORK', 0)
}

// ---------------------------------------------------------------------------
// 响应形状校验
// ---------------------------------------------------------------------------

type JsonRecord = Record<string, unknown>

const isString = (value: unknown): value is string => typeof value === 'string'
const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean'
const isNullableString = (value: unknown): value is string | null => value === null || typeof value === 'string'
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')

function isEmailAddressList(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => isRecord(item) && isString(item.name) && isString(item.address))
}

function isAttachmentInputList(value: unknown): boolean {
  return Array.isArray(value) && value.every(item =>
    isRecord(item) && isString(item.filename) && isString(item.dataBase64)
    && (item.contentType === undefined || isString(item.contentType)))
}

function isAccountSource(value: unknown): boolean {
  return value === 'credentials' || value === 'environment' || value === 'none'
}

function isAccountSummary(value: unknown): boolean {
  return isRecord(value)
    && isBoolean(value.configured)
    && isString(value.address)
    && isString(value.displayName)
    && isBoolean(value.authCodeSet)
    && isAccountSource(value.source)
    && isString(value.imapHost)
    && isFiniteNumber(value.imapPort)
    && isString(value.smtpHost)
    && isFiniteNumber(value.smtpPort)
}

function isConnectionTestResult(value: unknown): boolean {
  if (!isRecord(value) || !isBoolean(value.ok)) return false
  for (const key of ['imap', 'smtp'] as const) {
    const part = value[key]
    if (!isRecord(part) || !isBoolean(part.ok) || !isString(part.message)) return false
  }
  return true
}

function isFolderInfo(value: unknown): boolean {
  return isRecord(value)
    && isString(value.path)
    && isString(value.name)
    && isString(value.role)
    && isString(value.delimiter)
    && isFiniteNumber(value.unread)
    && isFiniteNumber(value.total)
}

function isMessageSummary(value: unknown): boolean {
  return isRecord(value)
    && isFiniteNumber(value.uid)
    && isString(value.folder)
    && isString(value.subject)
    && isEmailAddressList(value.from)
    && isEmailAddressList(value.to)
    && isNullableString(value.date)
    && isBoolean(value.seen)
    && isBoolean(value.flagged)
    && isBoolean(value.answered)
    && isBoolean(value.hasAttachments)
    && (value.size === null || isFiniteNumber(value.size))
}

function isAttachmentMeta(value: unknown): boolean {
  return isRecord(value)
    && isFiniteNumber(value.index)
    && isString(value.filename)
    && isString(value.contentType)
    && isFiniteNumber(value.size)
    && isBoolean(value.inline)
}

function isMessageDetail(value: unknown): boolean {
  return isMessageSummary(value)
    && isRecord(value)
    && isNullableString(value.messageId)
    && isNullableString(value.inReplyTo)
    && isStringArray(value.references)
    && isEmailAddressList(value.cc)
    && isEmailAddressList(value.bcc)
    && isEmailAddressList(value.replyTo)
    && isString(value.text)
    && isNullableString(value.html)
    && Array.isArray(value.attachments)
    && value.attachments.every(isAttachmentMeta)
}

function isMessageListResult(value: unknown): boolean {
  return isRecord(value)
    && isString(value.folder)
    && isFiniteNumber(value.total)
    && isFiniteNumber(value.matched)
    && isFiniteNumber(value.offset)
    && isFiniteNumber(value.limit)
    && Array.isArray(value.messages)
    && value.messages.every(isMessageSummary)
}

function isContactRecord(value: unknown): boolean {
  return isRecord(value)
    && isString(value.id)
    && isString(value.name)
    && isString(value.firstName)
    && isString(value.lastName)
    && isStringArray(value.emails)
    && isStringArray(value.phones)
    && isString(value.company)
    && isString(value.title)
    && isString(value.note)
    && isString(value.birthday)
    && isString(value.etag)
}

function isContactListResult(value: unknown): boolean {
  return isRecord(value)
    && Array.isArray(value.contacts)
    && value.contacts.every(isContactRecord)
    && isFiniteNumber(value.total)
    && isFiniteNumber(value.offset)
    && isFiniteNumber(value.limit)
    && isBoolean(value.hasMore)
}

function isDraftSaveResult(value: unknown): boolean {
  return isRecord(value)
    && isFiniteNumber(value.uid)
    && isString(value.folder)
    && (value.replacedUid === null || isFiniteNumber(value.replacedUid))
    && isStringArray(value.warnings)
}

function isSendResult(value: unknown): boolean {
  return isRecord(value)
    && isString(value.messageId)
    && isStringArray(value.accepted)
    && isStringArray(value.rejected)
    && isString(value.response)
    && isBoolean(value.savedToSent)
    && isNullableString(value.sentFolder)
    && isBoolean(value.draftDeleted)
    && isStringArray(value.warnings)
}

function isUpdateMessageResult(value: unknown): boolean {
  return isRecord(value)
    && isString(value.action)
    && isString(value.folder)
    && isFiniteNumber(value.uid)
    && isNullableString(value.movedTo)
    && isBoolean(value.deleted)
}

function isComposeFields(value: unknown): boolean {
  return isRecord(value)
    && isString(value.to)
    && isString(value.text)
    && (value.cc === undefined || isString(value.cc))
    && (value.bcc === undefined || isString(value.bcc))
    && (value.subject === undefined || isString(value.subject))
    && (value.attachments === undefined || isAttachmentInputList(value.attachments))
    && (value.inReplyTo === undefined || value.inReplyTo === null || isString(value.inReplyTo))
    && (value.references === undefined || isStringArray(value.references))
}

function isDraftContent(value: unknown): boolean {
  return isComposeFields(value)
    && isRecord(value)
    && isFiniteNumber(value.draftUid)
    && isString(value.folder)
    && (value.inReplyTo === null || isString(value.inReplyTo))
    && isStringArray(value.references)
    && isAttachmentInputList(value.attachments)
}

function isPreparedReply(value: unknown): boolean {
  return isComposeFields(value)
    && isRecord(value)
    && (value.inReplyTo === null || isString(value.inReplyTo))
    && isStringArray(value.references)
    && isRecord(value.source)
    && isString(value.source.folder)
    && isFiniteNumber(value.source.uid)
    && isNullableString(value.source.messageId)
}

function validateAccountPayload(payload: JsonRecord): boolean {
  return isAccountSummary(payload['account'])
}

function validateTestAccountPayload(payload: JsonRecord): boolean {
  return isConnectionTestResult(payload['result'])
}

function validateFoldersPayload(payload: JsonRecord): boolean {
  return Array.isArray(payload['folders']) && payload['folders'].every(isFolderInfo)
}

function validateMessagesPayload(payload: JsonRecord): boolean {
  return isMessageListResult(payload['result'])
}

function validateReadMessagePayload(payload: JsonRecord): boolean {
  return isMessageDetail(payload['message'])
}

function validateUpdateMessagePayload(payload: JsonRecord): boolean {
  return isUpdateMessageResult(payload['result'])
}

function validateDraftSavePayload(payload: JsonRecord): boolean {
  return isDraftSaveResult(payload['result'])
}

function validateDraftReadPayload(payload: JsonRecord): boolean {
  return isDraftContent(payload['draft'])
}

function validateReplyPreparePayload(payload: JsonRecord): boolean {
  return isPreparedReply(payload['draft'])
}

function validateSendPayload(payload: JsonRecord): boolean {
  return isSendResult(payload['result'])
}

function validateContactsPayload(payload: JsonRecord): boolean {
  return isContactListResult(payload['result'])
}

function validateContactPayload(payload: JsonRecord): boolean {
  return isContactRecord(payload['contact'])
}

function validateContactDeletePayload(payload: JsonRecord): boolean {
  const result = payload['result']
  return isRecord(result) && isString(result.id)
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
  const abort = createRequestAbort(init.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, init.signal)
  let response: Response
  let text = ''
  try {
    try {
      response = await fetch(url, {
        method: init.method,
        headers: init.body === undefined ? undefined : { 'content-type': 'application/json' },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        credentials: 'same-origin',
        signal: abort.signal,
      })
    } catch {
      throw abortFailure(abort)
    }
    if (abort.timedOut() || abort.abortedByCaller()) throw abortFailure(abort)
    try {
      text = await response.text()
    } catch {
      if (abort.timedOut() || abort.abortedByCaller()) throw abortFailure(abort)
      throw new ApiError(response.ok ? 'BAD_RESPONSE' : 'HTTP_ERROR', response.status)
    }
    if (abort.timedOut() || abort.abortedByCaller()) throw abortFailure(abort)
  } finally {
    abort.cleanup()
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
  if (payload.ok !== true) throw new ApiError('BAD_RESPONSE', response.status)
  if (init.validate !== undefined && !init.validate(payload)) {
    throw new ApiError('BAD_RESPONSE', response.status)
  }
  return payload as T
}

/**
 * 读取当前账户的安全视图。
 * @returns 账户摘要（不含授权码）。
 */
export async function fetchAccount(): Promise<AccountSummary> {
  const payload = await requestJson<AccountResponse>(API_ROUTES.account, {
    method: 'GET',
    validate: validateAccountPayload,
  })
  return payload.account
}

/**
 * 保存账户设置；`authCode` 留空表示沿用已保存的授权码。
 * @param input - 地址、可选授权码与显示名。
 * @returns 保存后的账户摘要。
 */
export async function saveAccount(input: AccountInput): Promise<AccountSummary> {
  const payload = await requestJson<AccountResponse>(API_ROUTES.account, {
    method: 'POST',
    body: input,
    validate: validateAccountPayload,
  })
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
    timeoutMs: CONNECTION_TEST_TIMEOUT_MS,
    validate: validateTestAccountPayload,
  })
  return payload.result
}

/**
 * 清除凭据服务里保存的账户。
 * @returns 清除后的账户摘要（可能仍由环境变量提供）。
 */
export async function clearAccount(): Promise<AccountSummary> {
  const payload = await requestJson<AccountResponse>(API_ROUTES.accountClear, {
    method: 'POST',
    body: {},
    validate: validateAccountPayload,
  })
  return payload.account
}

/**
 * 读取文件夹列表。
 * @returns 文件夹及其计数。
 */
export async function fetchFolders(): Promise<FolderInfo[]> {
  const payload = await requestJson<FoldersResponse>(API_ROUTES.folders, {
    method: 'GET',
    validate: validateFoldersPayload,
  })
  return payload.folders
}

/**
 * 读取联系人列表（可选搜索与分页）。
 * @param query - 搜索词与分页参数。
 * @returns 联系人页与总数 / 是否还有更多。
 */
export async function fetchContacts(query: ContactListQuery = {}): Promise<ContactListResult> {
  const payload = await requestJson<ContactsResponse>(API_ROUTES.contacts, {
    method: 'GET',
    query: {
      query: query.query,
      limit: query.limit,
      offset: query.offset,
    },
    timeoutMs: CONTACT_REQUEST_TIMEOUT_MS,
    validate: validateContactsPayload,
  })
  return payload.result
}

/**
 * 读取单个联系人详情。
 * @param id - 联系人不透明 id。
 * @returns 联系人记录。
 */
export async function fetchContact(id: string): Promise<ContactRecord> {
  const payload = await requestJson<ContactDetailResponse>(API_ROUTES.contactDetail, {
    method: 'GET',
    query: { id },
    timeoutMs: CONTACT_REQUEST_TIMEOUT_MS,
    validate: validateContactPayload,
  })
  return payload.contact
}

/**
 * 新建联系人。
 * @param input - 姓名必填的联系人字段。
 * @returns 服务端返回的联系人记录（含 id 与 etag）。
 */
export async function createContact(input: ContactInput): Promise<ContactRecord> {
  const payload = await requestJson<ContactResponse>(API_ROUTES.contacts, {
    method: 'POST',
    body: input,
    timeoutMs: CONTACT_REQUEST_TIMEOUT_MS,
    validate: validateContactPayload,
  })
  return payload.contact
}

/**
 * 更新联系人（部分更新；带 etag 时由服务端做乐观并发校验）。
 * @param input - 联系人 id、可选 etag 与要更新的字段。
 * @returns 更新后的联系人记录。
 */
export async function updateContact(input: ContactUpdateInput): Promise<ContactRecord> {
  const payload = await requestJson<ContactResponse>(API_ROUTES.contactUpdate, {
    method: 'POST',
    body: input,
    timeoutMs: CONTACT_REQUEST_TIMEOUT_MS,
    validate: validateContactPayload,
  })
  return payload.contact
}

/**
 * 删除联系人。
 * @param input - 联系人 id 与可选 etag。
 * @returns 被删除联系人的 id。
 */
export async function deleteContact(input: ContactDeleteInput): Promise<{ id: string }> {
  const payload = await requestJson<ContactDeleteResponse>(API_ROUTES.contactDelete, {
    method: 'POST',
    body: input,
    timeoutMs: CONTACT_REQUEST_TIMEOUT_MS,
    validate: validateContactDeletePayload,
  })
  return payload.result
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
    validate: validateMessagesPayload,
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
    validate: validateReadMessagePayload,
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
    validate: validateUpdateMessagePayload,
  })
  return payload.result
}

/**
 * 保存草稿（新建或替换已有草稿）。
 * @param input - 草稿字段与可选 `draftUid`。
 * @returns 新草稿 uid、被替换的旧 uid 与警告。
 */
export async function saveDraft(input: DraftInput): Promise<DraftSaveResult> {
  const payload = await requestJson<DraftResponse>(API_ROUTES.drafts, {
    method: 'POST',
    body: input,
    timeoutMs: DRAFT_SAVE_TIMEOUT_MS,
    validate: validateDraftSavePayload,
  })
  return payload.result
}

/**
 * 读取草稿箱里的一封草稿，附件带完整 base64。
 * @param input - 草稿所在文件夹与 uid。
 * @returns 草稿内容。
 */
export async function readDraft(input: { folder?: string; uid: number }): Promise<DraftContent> {
  const payload = await requestJson<DraftReadResponse>(API_ROUTES.draftRead, {
    method: 'POST',
    body: input,
    timeoutMs: READ_DRAFT_TIMEOUT_MS,
    validate: validateDraftReadPayload,
  })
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
    validate: validateReplyPreparePayload,
  })
  return payload.draft
}

/**
 * 发送邮件。
 * @param input - 发送字段与可选 `draftUid`。
 * @returns 发送结果（含收件人、已发送副本与警告）。
 */
export async function send(input: SendInput): Promise<SendResult> {
  const payload = await requestJson<SendResponse>(API_ROUTES.send, {
    method: 'POST',
    body: input,
    timeoutMs: SEND_TIMEOUT_MS,
    validate: validateSendPayload,
  })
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
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<AttachmentDownloadResult> {
  const url = buildApiUrl(API_ROUTES.attachment, {
    folder: input.folder,
    uid: input.uid,
    index: input.index,
  })
  const abort = createRequestAbort(
    options.timeoutMs ?? ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
    options.signal,
  )
  try {
    let response: Response
    try {
      response = await fetch(url, {
        method: 'GET',
        credentials: 'same-origin',
        signal: abort.signal,
      })
    } catch {
      throw abortFailure(abort)
    }
    if (abort.timedOut() || abort.abortedByCaller()) throw abortFailure(abort)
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
        if (abort.timedOut() || abort.abortedByCaller()) throw abortFailure(abort)
        // 非 JSON 错误体按 HTTP 状态处理。
      }
      throw new ApiError(code, response.status, message)
    }
    let blob: Blob
    try {
      blob = await response.blob()
    } catch {
      if (abort.timedOut() || abort.abortedByCaller()) throw abortFailure(abort)
      throw new ApiError('BAD_RESPONSE', response.status)
    }
    if (abort.timedOut() || abort.abortedByCaller()) throw abortFailure(abort)
    const fallback = typeof fallbackFilename === 'string' && fallbackFilename.trim() !== ''
      ? fallbackFilename.trim()
      : 'attachment'
    const parsed = parseContentDispositionFilename(response.headers.get('content-disposition') ?? '')
    const filename = parsed !== null && parsed.trim() !== '' ? parsed : fallback
    return { blob, filename }
  } finally {
    abort.cleanup()
  }
}
