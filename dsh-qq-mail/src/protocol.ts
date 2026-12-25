/**
 * dsh-qq-mail 的共享协议：宿主半部、浏览器半部、工具与测试共用的类型和常量。
 *
 * 这个文件是纯 TypeScript 类型与常量，不 import Node 或浏览器模块；客户端 bundle
 * 可以直接打包它，宿主 Type Stripping 也能直接加载它。
 *
 * 宿主 HTTP 路由（全部挂在 `API_PREFIX` 下，仅 owner 可访问）：
 * - GET    /account              → AccountResponse
 * - POST   /account              → AccountResponse（保存地址 / 授权码 / 显示名）
 * - POST   /account/test         → AccountTestResponse
 * - POST   /account/clear        → AccountResponse
 * - GET    /folders              → FoldersResponse
 * - GET    /messages             → MessagesResponse（?folder=&limit=&offset=&unreadOnly=1&query=）
 * - POST   /messages/read        → ReadMessageResponse（{ folder, uid, markSeen? }）
 * - POST   /messages/update      → UpdateMessageResponse（{ folder, uid, action, targetFolder? }）
 * - GET    /attachment           → 二进制附件（?folder=&uid=&index=）
 * - POST   /drafts               → DraftResponse（{ draftUid?, …ComposeFields }）
 * - POST   /drafts/read          → DraftReadResponse（{ folder?, uid }）
 * - POST   /reply/prepare        → ReplyPrepareResponse（{ folder, uid, mode, locale? }）
 * - POST   /send                 → SendResponse（{ draftUid?, …ComposeFields }）
 * - GET    /events               → SSE（text/event-stream；每帧 `data: InboxWatchEvent`，
 *                                   `reason: 'snapshot' | 'new'` 区分初始/重连快照与新邮件）
 * - GET    /contacts             → ContactsResponse（?query=&limit=&offset=）
 * - POST   /contacts             → ContactResponse（ContactInput）
 * - GET    /contacts/detail      → ContactDetailResponse（?id=）
 * - POST   /contacts/update      → ContactResponse（ContactUpdateInput）
 * - POST   /contacts/delete      → ContactDeleteResponse（{ id, etag? }）
 * 错误统一为 `{ ok: false, error: { code, message } }`，除附件外的成功响应都是 `{ ok: true, … }`。
 */

/** 插件 id：patch 行、客户端 bundle id 与日志前缀都用它。 */
export const PLUGIN_ID = 'dsh-qq-mail'

/** 邮箱面板的 HTTP 前缀；同源、需要登录会话。 */
export const API_PREFIX = '/email-api'

/** HTTP 路由（相对 `API_PREFIX`）。 */
export const API_ROUTES = {
  account: '/account',
  accountTest: '/account/test',
  accountClear: '/account/clear',
  folders: '/folders',
  messages: '/messages',
  messageRead: '/messages/read',
  messageUpdate: '/messages/update',
  attachment: '/attachment',
  drafts: '/drafts',
  draftRead: '/drafts/read',
  replyPrepare: '/reply/prepare',
  send: '/send',
  events: '/events',
  contacts: '/contacts',
  contactDetail: '/contacts/detail',
  contactUpdate: '/contacts/update',
  contactDelete: '/contacts/delete',
} as const

/** 模型通过 `skill` 工具成功加载或用户显式 `/email` 调用后暴露邮件与联系人工具的技能名。 */
export const SKILL_NAME = 'email'

/**
 * `email` 技能正文里的唯一宿主校验 marker。
 * 门控只在 `skill` 工具成功结果的内容或 `skill-invocation` 用户注入消息的文本里看到它时
 * 才解锁工具；同名影子技能没有这个 marker，不能解锁。
 */
export const EMAIL_SKILL_MARKER = '[dsh-email-skill:v1:9f3a7c2e]'

/** 凭据服务里的记录 key（`<owner>/<id>`）。 */
export const ACCOUNT_RECORD_KEY = 'dsh-email/qq'

/** 未在界面保存账户时可用的环境变量回退。 */
export const ENV_EMAIL_ADDRESS = 'DSH_EMAIL_ADDRESS'
export const ENV_EMAIL_AUTH_CODE = 'DSH_EMAIL_AUTH_CODE'
export const ENV_EMAIL_DISPLAY_NAME = 'DSH_EMAIL_DISPLAY_NAME'

/** QQ 邮箱的固定服务地址（TLS）。 */
export const QQ_IMAP_HOST = 'imap.qq.com'
export const QQ_IMAP_PORT = 993
export const QQ_SMTP_HOST = 'smtp.qq.com'
export const QQ_SMTP_PORT = 465

/** 默认打开的文件夹与分页参数。 */
export const INBOX_PATH = 'INBOX'
export const DEFAULT_PAGE_SIZE = 25
export const MAX_PAGE_SIZE = 100
/** 工具批量调用单次最多项数：`items` 数组长度上限，超出时整次调用在校验阶段拒绝。 */
export const MAX_BATCH_ITEMS = 50
/** 新邮件监听轮询兜底间隔：默认 60 秒，可配置范围 30 秒到 10 分钟。 */
export const DEFAULT_INBOX_POLL_INTERVAL_MS = 60_000
export const MIN_INBOX_POLL_INTERVAL_MS = 30_000
export const MAX_INBOX_POLL_INTERVAL_MS = 600_000
/** 联系人列表分页：默认 100，最大 200。 */
export const DEFAULT_CONTACT_PAGE_SIZE = 100
export const MAX_CONTACT_PAGE_SIZE = 200
/** 工具返回正文时的字符上限；超出部分标记 truncated 并提示用界面查看全文。 */
export const TOOL_BODY_CHAR_LIMIT = 20_000
/** 附件数量与体积上限（解码后的原始字节；QQ SMTP 总上限通常为 50 MiB，这里留足余量）。 */
export const MAX_ATTACHMENTS = 10
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MAX_TOTAL_ATTACHMENT_BYTES = 20 * 1024 * 1024
/** JSON 请求体上限：20 MiB 附件转 base64 再加字段后的保守上界。 */
export const MAX_API_BODY_BYTES = 30 * 1024 * 1024

/** 全部受技能门控的工具名；顺序与工具注册顺序一致。 */
export const EMAIL_TOOL_NAMES = [
  'email_list_folders',
  'email_list_messages',
  'email_read_message',
  'email_reply',
  'email_compose',
  'email_send',
  'email_update_message',
  'email_list_contacts',
  'email_get_contact',
  'email_create_contact',
  'email_update_contact',
  'email_delete_contact',
] as const

/** 文件夹用途；界面按它排固定入口、挑选「已发送 / 草稿箱 / 已删除」。 */
export type FolderRole = 'inbox' | 'drafts' | 'sent' | 'trash' | 'junk' | 'archive' | 'other'

/** 一个 IMAP 文件夹及其计数。 */
export interface FolderInfo {
  /** IMAP 路径（也是所有 API 里的 folder 参数）。 */
  path: string
  /** 展示名（IMAP 文件夹名）。 */
  name: string
  role: FolderRole
  delimiter: string
  unread: number
  total: number
}

/** 邮件地址的展示形状。 */
export interface EmailAddress {
  name: string
  address: string
}

/** 列表里的一封邮件；不含正文。 */
export interface MessageSummary {
  uid: number
  folder: string
  subject: string
  from: EmailAddress[]
  to: EmailAddress[]
  /** ISO 8601；取不到时为 null。 */
  date: string | null
  seen: boolean
  flagged: boolean
  answered: boolean
  hasAttachments: boolean
  size: number | null
}

/** 附件在解析结果里的位置。`index` 用来调用 `/attachment` 下载。 */
export interface AttachmentMeta {
  index: number
  filename: string
  contentType: string
  size: number
  /** 内联资源（通常是正文里的图片）；界面附件列表可以隐藏它们。 */
  inline: boolean
}

/** 一封邮件的完整内容。`html` 已经在宿主半部消毒，客户端仍需放进无脚本的隔离文档渲染。 */
export interface MessageDetail extends MessageSummary {
  messageId: string | null
  inReplyTo: string | null
  references: string[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  replyTo: EmailAddress[]
  text: string
  html: string | null
  attachments: AttachmentMeta[]
}

/** 列表查询参数。`query` 非空时在服务端按主题 / 发件人 / 正文搜索。 */
export interface MessageListQuery {
  folder?: string
  limit?: number
  offset?: number
  unreadOnly?: boolean
  query?: string
}

/** 列表结果；`total` 是文件夹内总数，`matched` 是筛选后的总数。 */
export interface MessageListResult {
  folder: string
  total: number
  matched: number
  offset: number
  limit: number
  messages: MessageSummary[]
}

/** 上传的附件：base64 原文（不带 data: 前缀）。 */
export interface AttachmentInput {
  filename: string
  contentType?: string
  dataBase64: string
}

/** 写邮件 / 回复草稿共用的字段。`to` / `cc` / `bcc` 是逗号或分号分隔的地址串。 */
export interface ComposeFields {
  to: string
  cc?: string
  bcc?: string
  subject?: string
  text: string
  attachments?: AttachmentInput[]
  /** 回复时写入 In-Reply-To / References，便于对方客户端串成会话。 */
  inReplyTo?: string | null
  references?: string[]
}

/** 保存草稿的入参：带 `draftUid` 表示更新已有草稿（旧草稿会被新副本替换）。 */
export interface DraftInput extends ComposeFields {
  draftUid?: number
}

/** 发送入参：带 `draftUid` 时发送后删除该草稿；`saveToSent` 默认 true。 */
export interface SendInput extends DraftInput {
  saveToSent?: boolean
}

/** 回复模式。 */
export type ReplyMode = 'reply' | 'replyAll' | 'forward'

/** 生成回复 / 转发草稿的入参。`text` 是用户新写的内容，会自动拼在引用原文之前。 */
export interface ReplyInput {
  folder: string
  uid: number
  mode: ReplyMode
  text?: string
  attachments?: AttachmentInput[]
  /** 更新已有回复草稿时传它。 */
  draftUid?: number
  /** 引用头的语言；省略按中文。 */
  locale?: 'zh' | 'en'
}

/** 回复 / 转发的预填内容（尚未保存）。`text` 已含引用原文。 */
export interface PreparedReply extends ComposeFields {
  inReplyTo: string | null
  references: string[]
  source: { folder: string; uid: number; messageId: string | null }
}

/** 读取草稿得到的可编辑内容；附件带完整 base64，保存 / 发送时原样带回。 */
export interface DraftContent extends ComposeFields {
  draftUid: number
  folder: string
  inReplyTo: string | null
  references: string[]
  attachments: AttachmentInput[]
}

/** 保存草稿的结果。 */
export interface DraftSaveResult {
  uid: number
  folder: string
  /** 被替换掉的旧草稿 uid；新建草稿时为 null。 */
  replacedUid: number | null
  warnings: string[]
}

/** 发送结果；`messageId` 是本次生成的 Message-ID。 */
export interface SendResult {
  messageId: string
  accepted: string[]
  rejected: string[]
  response: string
  savedToSent: boolean
  sentFolder: string | null
  draftDeleted: boolean
  warnings: string[]
}

/** 文件夹操作。`delete` 优先移入垃圾箱；`move` 需要 `targetFolder`。 */
export type UpdateAction = 'markRead' | 'markUnread' | 'flag' | 'unflag' | 'delete' | 'move'

/** 更新邮件的入参。 */
export interface UpdateMessageInput {
  folder: string
  uid: number
  action: UpdateAction
  targetFolder?: string
}

/** 更新邮件的结果。移动 / 删除后 `folder` 是新的位置。 */
export interface UpdateMessageResult {
  action: UpdateAction
  folder: string
  /**
   * 结果邮件在新位置的 UID：普通更新为原 UID；`move` 时为服务器通过 COPYUID 返回的新 UID。
   * 若服务器未返回 COPYUID / 新 UID（例如真实库不支持或返回未知），此处为 0（未知），
   * 不代表旧 UID，调用方不应把它当作有效邮件 UID 使用。
   */
  uid: number
  /** `move` 后所在的目标文件夹 path；未移动时为 null（注意不是 UID 字段）。 */
  movedTo: string | null
  deleted: boolean
}

/** 账户设置入参；`authCode` 省略或留空表示沿用已保存的授权码。 */
export interface AccountInput {
  address: string
  authCode?: string
  displayName?: string
}

/** 账户设置的安全视图：永不包含授权码。 */
export interface AccountSummary {
  configured: boolean
  address: string
  displayName: string
  authCodeSet: boolean
  source: 'credentials' | 'environment' | 'none'
  imapHost: string
  imapPort: number
  smtpHost: string
  smtpPort: number
}

/** 连接测试结果；IMAP 与 SMTP 分别报告。 */
export interface ConnectionTestResult {
  ok: boolean
  imap: { ok: boolean; message: string }
  smtp: { ok: boolean; message: string }
}

/**
 * 新邮件监听事件：SSE `data:` 帧里的 JSON 载荷，也是 `MailService.watchInbox` 回调的参数。
 * 只报告 INBOX 的当前邮件总数，不包含任何邮件内容；`at` 是 ISO 8601 时间戳。
 * `reason` 区分事件含义：`'snapshot'` 是首次连接或重连成功后的当前计数快照（不是新邮件），
 * `'new'` 是运行期间由 EXISTS 事件或轮询 NOOP 检测到计数增加的新邮件到达。
 */
export interface InboxWatchEvent {
  type: 'inbox'
  folder: string
  count: number
  at: string
  reason: 'snapshot' | 'new'
}

/** 错误码；界面按它区分「未配置」「输入有误」「上游失败」。 */
export type EmailErrorCode =
  | 'NOT_CONFIGURED'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'FOLDER_NOT_FOUND'
  | 'CONTACTS_UNAVAILABLE'
  | 'CONTACT_NOT_FOUND'
  | 'CONTACT_CONFLICT'
  | 'IMAP_ERROR'
  | 'SMTP_ERROR'
  | 'STORAGE_ERROR'
  | 'INTERNAL'

/** 失败信封。 */
export interface ApiErrorBody {
  ok: false
  error: { code: EmailErrorCode | string; message: string }
}

/** 成功信封的公共部分。 */
export interface ApiOk {
  ok: true
}

export interface AccountResponse extends ApiOk {
  account: AccountSummary
}

export interface AccountTestResponse extends ApiOk {
  result: ConnectionTestResult
}

export interface FoldersResponse extends ApiOk {
  folders: FolderInfo[]
}

export interface MessagesResponse extends ApiOk {
  result: MessageListResult
}

export interface ReadMessageResponse extends ApiOk {
  message: MessageDetail
}

export interface UpdateMessageResponse extends ApiOk {
  result: UpdateMessageResult
}

export interface DraftResponse extends ApiOk {
  result: DraftSaveResult
}

export interface DraftReadResponse extends ApiOk {
  draft: DraftContent
}

export interface ReplyPrepareResponse extends ApiOk {
  draft: PreparedReply
}

export interface SendResponse extends ApiOk {
  result: SendResult
}

/** 一个联系人；字段全部必填，缺省用空串 / 空数组。`id` 不透明且 URL-safe，`etag` 原样来自 CardDAV。 */
export interface ContactRecord {
  id: string
  name: string
  firstName: string
  lastName: string
  emails: string[]
  phones: string[]
  company: string
  title: string
  note: string
  birthday: string
  etag: string
}

/** 新建联系人的入参；`name` 必填且不能为空白。 */
export interface ContactInput {
  name: string
  firstName?: string
  lastName?: string
  emails?: string[]
  phones?: string[]
  company?: string
  title?: string
  note?: string
  birthday?: string
}

/**
 * 更新联系人的入参（部分更新）：省略或 undefined 表示不改；空串 / 空数组表示清空；
 * `name` 如果提供必须非空字符串。`etag` 可选，提供时用于乐观并发校验。
 */
export interface ContactUpdateInput {
  id: string
  etag?: string
  name?: string
  firstName?: string
  lastName?: string
  emails?: string[]
  phones?: string[]
  company?: string
  title?: string
  note?: string
  birthday?: string
}

/** 删除联系人的入参；`etag` 可选，提供时作为 If-Match 条件。 */
export interface ContactDeleteInput {
  id: string
  etag?: string
}

/** 删除联系人的结果。 */
export interface ContactDeleteResult {
  id: string
}

/** 联系人列表 / 搜索查询。`query` 大小写不敏感匹配姓名、邮箱、电话、公司、职位、备注。 */
export interface ContactListQuery {
  query?: string
  limit?: number
  offset?: number
}

/** 联系人列表结果；`total` 是过滤后的总数，`hasMore` 表示后面还有。 */
export interface ContactListResult {
  contacts: ContactRecord[]
  total: number
  offset: number
  limit: number
  hasMore: boolean
}

export interface ContactsResponse extends ApiOk {
  result: ContactListResult
}

export interface ContactDetailResponse extends ApiOk {
  contact: ContactRecord
}

/** 新建 / 更新联系人的响应。 */
export interface ContactResponse extends ApiOk {
  contact: ContactRecord
}

export interface ContactDeleteResponse extends ApiOk {
  result: ContactDeleteResult
}

/** 任一 JSON 端点的响应联合。 */
export type ApiResponse<T extends ApiOk = ApiOk> = T | ApiErrorBody

/** 判断一个未知值是否像对象（宿主和客户端共用的小工具）。 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 把文本里连续空白折成单个空格（列表与引用头使用）。 */
export function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}
