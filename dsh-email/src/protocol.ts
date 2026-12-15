/**
 * dsh-email 的共享协议：宿主半部、浏览器半部、工具与测试共用的类型和常量。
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
 * 错误统一为 `{ ok: false, error: { code, message } }`，除附件外的成功响应都是 `{ ok: true, … }`。
 */

/** 插件 id：patch 行、客户端 bundle id 与日志前缀都用它。 */
export const PLUGIN_ID = 'dsh-email'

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
} as const

/** 手动加载后才暴露邮件工具的技能名。 */
export const SKILL_NAME = 'email'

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
  uid: number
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

/** 错误码；界面按它区分「未配置」「输入有误」「上游失败」。 */
export type EmailErrorCode =
  | 'NOT_CONFIGURED'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'FOLDER_NOT_FOUND'
  | 'ACCOUNT_CONFLICT'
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
