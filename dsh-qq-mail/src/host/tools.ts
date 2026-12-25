/**
 * 给模型用的 12 个工具（7 个邮件工具 + 5 个联系人工具）：全部受 `email` 技能门控
 * （见 `activation.ts`）。
 *
 * 工具只做参数校验与结果整形，所有邮件操作都调用注入的 `MailOperations` 实现 ——
 * 邮件工具调用注入的 `MailOperations`，联系人工具调用注入的 `ContactOperations`；
 * 与浏览器面板经 `/email-api` 使用的是同一套服务方法，不在工具里重复实现 IMAP/SMTP
 * 或 CardDAV 逻辑。
 *
 * 权限：execute 会二次校验调用 Agent 存在且已被 `email` 技能门控解锁（模型成功
 * 加载 `email` 技能、用户显式 `/email` 或 resume/fork header 恢复）；未解锁或无 Agent
 * 的调用在触达服务前拒绝。
 * 审批：只有发送邮件（`email_send`）与删除邮件（`email_update_message` 且
 * action=delete，含批量项里的 delete）由宿主 `tools/pre-execute` 返回 `ask` 交给用户
 * 确认；其它工具 / 动作直接放行。当前 Agent 会话处于 DSH 完全权限（沙箱模式
 * danger-full-access 且生效的审批策略为 never）时，这两类操作也免审批放行；其它模式
 * 保持 ask（审批服务缺席时由 DSH fail-closed）。判定只读取调用 exec.agent 所属会话的宿主
 * 服务状态，exec.agent 缺失时一律不放行，不读取工具参数或客户端状态作为权限依据。
 *
 * 批量：除无参数的 `email_list_folders` 外，11 个带参数的工具都向后兼容地接受可选的
 * `items` 数组（每项字段与单条调用相同，最多 `MAX_BATCH_ITEMS` 项，不能与单条参数同时
 * 传）；批量时逐项校验、逐项顺序执行并返回 `{ total, succeeded, failed, results }`，
 * 单项失败带错误信息且不丢失其它项（整次调用被取消时除外）。
 *
 * schema 手写并内联、`additionalProperties: false`；`dsh-tools` 的 schema 子集不支持
 * `minimum` / `maximum` 之类的约束关键字，取值范围的校验放在 `execute` 里完成，并在
 * 参数描述里说明。支持批量的工具输出 schema 用 `oneOf` 区分单条与批量形状。
 *
 * `MailOperations` 不支持取消信号，因此 7 个邮件工具不声明 `timeoutMs`（避免虚假的
 * 超时承诺），但 execute 会检查 `exec.signal`；联系人工具保留协作式 `timeoutMs`
 * 并把 `exec.signal` 传给 `ContactOperations`。
 * 只读工具声明 `isConcurrencySafe: () => true`，写工具为 false。
 * 每个工具都声明有意义的 `output.schema`（顶层类型、属性与必填字段）。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { JsonSchemaNode, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
// 仅类型：把 ctx.sandboxPolicy / ctx.approval 的服务契约合并进 Context；运行时不加载这些包。
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-user-approval'
import {
  DEFAULT_PAGE_SIZE,
  EMAIL_TOOL_NAMES,
  INBOX_PATH,
  MAX_BATCH_ITEMS,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_PAGE_SIZE,
  MAX_TOTAL_ATTACHMENT_BYTES,
  SKILL_NAME,
  TOOL_BODY_CHAR_LIMIT,
  isRecord,
  type AttachmentInput,
  type DraftInput,
  type MessageDetail,
  type MessageListQuery,
  type ReplyMode,
  type SendInput,
  type UpdateAction,
  type UpdateMessageInput,
} from '../protocol.ts'
import { createSkillGatedTools, type SkillGatedTools } from './activation.ts'
import {
  batchItemsSchema,
  parseBatchItems,
  runBatch,
  singleOrBatchOutputSchema,
} from './batch.ts'
import {
  CONTACT_TOOL_DESCRIPTIONS,
  createContactToolDefinitions,
} from './contact-tools.ts'
import type { ContactOperations } from './contact-contract.ts'
import { EmailError } from './errors.ts'
import { decodeAttachmentBase64, sanitizeContentType } from './mime.ts'
import type { MailOperations } from './service-contract.ts'
import { emailSkill } from './skill.ts'

/** 全部工具名。 */
export type EmailToolName = (typeof EMAIL_TOOL_NAMES)[number]

/** 工具描述：测试与文档可以直接引用，保证与注册时一致。 */
const MAIL_TOOL_DESCRIPTIONS = {
  email_list_folders:
    '列出邮箱的全部文件夹（收件箱、草稿箱、已发送、已删除、垃圾邮件、归档等），含每个文件夹的未读数与总数。只读。',
  email_list_messages:
    '列出某个文件夹的一页邮件（默认最新在前、每页 25 封、最多 100 封），不含正文；'
    + '支持未读筛选与按主题/发件人/正文搜索。只读，不需要审批。'
    + `支持批量：传 items 数组（每项字段同单条查询，最多 ${MAX_BATCH_ITEMS} 项）一次查询多个文件夹/条件，`
    + '逐项返回结果与成功/失败计数。',
  email_read_message:
    '读取一封或多封邮件：发件人/收件人/抄送、主题、时间、正文与附件清单（不返回 HTML；正文超过 20000 字符会截断并带 '
    + 'textTruncated 与 bodyLength；附件只列非内联项并给出 index）。只读，不会改变已读/未读状态，不需要审批。'
    + `支持批量：items 数组（每项 { folder, uid }，最多 ${MAX_BATCH_ITEMS} 项），逐项返回结果与成功/失败计数。`,
  email_reply:
    '回复、全部回复或转发一封邮件并保存为草稿：自动生成收件人、Re:/Fwd: 主题与引用原文，把你新写的 text 放在引用之前；'
    + '转发可给 to/cc/bcc（转发需提供收件人），原非内联附件不自动带入。返回草稿 uid、收件人与主题；不会直接发送。'
    + '写操作，不需要宿主审批（调用前仍须向用户确认内容）。'
    + `支持批量：items 数组（每项同单条，最多 ${MAX_BATCH_ITEMS} 项），逐项返回结果与成功/失败计数。`,
  email_compose:
    '写一封新邮件并保存为草稿（可带 base64 附件；带 draftUid 时替换旧草稿）。'
    + '不会直接发送，需要发送请随后调用 email_send。写操作，不需要宿主审批。'
    + `支持批量：items 数组（每项同单条，最多 ${MAX_BATCH_ITEMS} 项），逐项执行并返回逐项结果与成功/失败计数。`,
  email_send:
    '发送邮件：只给 draftUid 时发送草稿箱里那封草稿（成功后删除该草稿）；'
    + '或给 to/subject/text/cc/bcc/attachments 直接发送。发信前必须先把收件人、主题和正文要点给用户确认。'
    + '写操作；发送需要宿主审批（DSH 完全权限下免审批）。'
    + `支持批量：items 数组（每项同单条，最多 ${MAX_BATCH_ITEMS} 项），逐项顺序发送，整批只需一次审批；`
    + '返回逐项结果与成功/失败计数，某项失败不回滚已成功的发送。',
  email_update_message:
    '更新一封或多封邮件的状态：标记已读/未读、星标/取消星标、删除（移入垃圾箱）或移动到 targetFolder（move 时必填）。'
    + '写操作；只有删除（action=delete）需要宿主审批（DSH 完全权限下免审批），其它动作不需要审批。'
    + `支持批量：items 数组（每项 { folder, uid, action, targetFolder? }，最多 ${MAX_BATCH_ITEMS} 项，可跨文件夹），`
    + '逐项返回结果与成功/失败计数；批量含 delete 时整批一次审批。',
} as const

/** 需要宿主审批（非完全权限时）的工具：仅发送邮件与删除邮件。 */
export type EmailApprovalToolName = 'email_send' | 'email_update_message'

/** 审批文案（`tools/pre-execute` 返回 `ask` 的 reason 与双语提示）。 */
export const EMAIL_APPROVAL_PROMPTS: Readonly<Record<EmailApprovalToolName, {
  readonly reason: string
  readonly displayReason: { readonly en: string; readonly zh: string }
}>> = {
  email_send: {
    reason: 'email_send sends an email through the user\'s QQ Mail account',
    displayReason: {
      en: 'Allow email_send to send this email? This cannot be unsent.',
      zh: '允许 email_send 发送这封邮件吗？发送后无法撤回。',
    },
  },
  email_update_message: {
    reason: 'email_update_message deletes a message (moves it to Trash) in QQ Mail',
    displayReason: {
      en: 'Allow email_update_message to delete this email? It will be moved to Trash.',
      zh: '允许 email_update_message 删除这封邮件吗？邮件会被移入垃圾箱。',
    },
  },
}

/** 可能触发宿主审批的工具名（仅发送邮件与删除邮件；其它工具/动作一律直接放行）。 */
export const EMAIL_APPROVAL_TOOLS: readonly EmailApprovalToolName[] =
  Object.keys(EMAIL_APPROVAL_PROMPTS) as EmailApprovalToolName[]

/** 全部 12 个工具的描述（7 个邮件 + 5 个联系人）。 */
export const EMAIL_TOOL_DESCRIPTIONS: Readonly<Record<EmailToolName, string>> = {
  ...MAIL_TOOL_DESCRIPTIONS,
  ...CONTACT_TOOL_DESCRIPTIONS,
}

const MIB = 1024 * 1024
const ATTACHMENT_LIMIT_HINT =
  `最多 ${MAX_ATTACHMENTS} 个，单个解码后不超过 ${MAX_ATTACHMENT_BYTES / MIB} MiB`
  + `、合计不超过 ${MAX_TOTAL_ATTACHMENT_BYTES / MIB} MiB`

const UPDATE_ACTIONS = ['markRead', 'markUnread', 'flag', 'unflag', 'delete', 'move'] as const
const REPLY_MODES = ['reply', 'replyAll', 'forward'] as const

const LIST_MESSAGE_PARAM_KEYS = ['folder', 'limit', 'offset', 'unreadOnly', 'query'] as const
const READ_MESSAGE_PARAM_KEYS = ['folder', 'uid'] as const
const REPLY_PARAM_KEYS = ['folder', 'uid', 'mode', 'text', 'to', 'cc', 'bcc', 'attachments', 'draftUid'] as const
const COMPOSE_PARAM_KEYS = ['to', 'cc', 'bcc', 'subject', 'text', 'attachments', 'draftUid'] as const
const SEND_PARAM_KEYS = ['draftUid', 'to', 'cc', 'bcc', 'subject', 'text', 'attachments'] as const
const UPDATE_MESSAGE_PARAM_KEYS = ['folder', 'uid', 'action', 'targetFolder'] as const

/** 统一的结果渲染：结构化 JSON，模型和人（日志）都能读。 */
function renderJson(_args: unknown, value: unknown): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** 工具输出契约：schema 只使用 dsh-tools 支持的 JSON Schema 子集。 */
function outputFor(schema: JsonSchemaNode): { schema: JsonSchemaNode; render: typeof renderJson } {
  return { schema, render: renderJson }
}

const stringSchema: JsonSchemaNode = { type: 'string' }
const stringArraySchema: JsonSchemaNode = { type: 'array', items: { type: 'string' } }
const nullable = (schema: JsonSchemaNode): JsonSchemaNode => ({ oneOf: [schema, { type: 'null' }] })
const addressSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    name: { type: 'string' },
    address: { type: 'string' },
  },
  required: ['name', 'address'],
}
const folderSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    name: { type: 'string' },
    role: { type: 'string', enum: ['inbox', 'drafts', 'sent', 'trash', 'junk', 'archive', 'other'] },
    delimiter: { type: 'string' },
    unread: { type: 'integer' },
    total: { type: 'integer' },
  },
  required: ['path', 'name', 'role', 'delimiter', 'unread', 'total'],
}
const messageSummarySchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    uid: { type: 'integer' },
    folder: { type: 'string' },
    subject: { type: 'string' },
    from: { type: 'array', items: addressSchema },
    to: { type: 'array', items: addressSchema },
    date: nullable(stringSchema),
    seen: { type: 'boolean' },
    flagged: { type: 'boolean' },
    answered: { type: 'boolean' },
    hasAttachments: { type: 'boolean' },
    size: nullable({ type: 'integer' }),
  },
  required: ['uid', 'folder', 'subject', 'from', 'to', 'date', 'seen', 'flagged', 'answered', 'hasAttachments', 'size'],
}
const readMessageOutputSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    uid: { type: 'integer' },
    folder: { type: 'string' },
    subject: { type: 'string' },
    from: { type: 'array', items: addressSchema },
    to: { type: 'array', items: addressSchema },
    cc: { type: 'array', items: addressSchema },
    bcc: { type: 'array', items: addressSchema },
    replyTo: { type: 'array', items: addressSchema },
    date: nullable(stringSchema),
    seen: { type: 'boolean' },
    flagged: { type: 'boolean' },
    answered: { type: 'boolean' },
    hasAttachments: { type: 'boolean' },
    size: nullable({ type: 'integer' }),
    messageId: nullable(stringSchema),
    inReplyTo: nullable(stringSchema),
    references: stringArraySchema,
    text: { type: 'string' },
    textTruncated: { type: 'boolean' },
    bodyLength: { type: 'integer' },
    attachments: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          index: { type: 'integer' },
          filename: { type: 'string' },
          contentType: { type: 'string' },
          size: { type: 'integer' },
        },
        required: ['index', 'filename', 'contentType', 'size'],
      },
    },
  },
  required: [
    'uid', 'folder', 'subject', 'from', 'to', 'cc', 'bcc', 'replyTo', 'date', 'seen', 'flagged', 'answered',
    'hasAttachments', 'size', 'messageId', 'inReplyTo', 'references', 'text', 'textTruncated', 'bodyLength', 'attachments',
  ],
}
const messageListOutputSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    folder: { type: 'string' },
    total: { type: 'integer' },
    matched: { type: 'integer' },
    offset: { type: 'integer' },
    limit: { type: 'integer' },
    messages: { type: 'array', items: messageSummarySchema },
  },
  required: ['folder', 'total', 'matched', 'offset', 'limit', 'messages'],
}
const draftSaveOutputSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    uid: { type: 'integer' },
    folder: { type: 'string' },
    replacedUid: nullable({ type: 'integer' }),
    warnings: stringArraySchema,
  },
  required: ['uid', 'folder', 'replacedUid', 'warnings'],
}
const replyOutputSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    uid: { type: 'integer' },
    folder: { type: 'string' },
    replacedUid: nullable({ type: 'integer' }),
    warnings: stringArraySchema,
    to: { type: 'string' },
    cc: { type: 'string' },
    bcc: { type: 'string' },
    subject: { type: 'string' },
    inReplyTo: nullable(stringSchema),
    references: stringArraySchema,
  },
  required: ['uid', 'folder', 'replacedUid', 'warnings', 'to', 'cc', 'bcc', 'subject', 'inReplyTo', 'references'],
}
const sendOutputSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    messageId: { type: 'string' },
    accepted: stringArraySchema,
    rejected: stringArraySchema,
    response: { type: 'string' },
    savedToSent: { type: 'boolean' },
    sentFolder: nullable(stringSchema),
    draftDeleted: { type: 'boolean' },
    warnings: stringArraySchema,
  },
  required: ['messageId', 'accepted', 'rejected', 'response', 'savedToSent', 'sentFolder', 'draftDeleted', 'warnings'],
}
const updateMessageOutputSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['markRead', 'markUnread', 'flag', 'unflag', 'delete', 'move'] },
    folder: { type: 'string' },
    uid: { type: 'integer' },
    movedTo: nullable(stringSchema),
    deleted: { type: 'boolean' },
  },
  required: ['action', 'folder', 'uid', 'movedTo', 'deleted'],
}

/** 附件数组的 JSON Schema（base64 原文，不带 data: 前缀）。 */
function attachmentsSchema(): JsonSchemaNode {
  return {
    type: 'array',
    description: `附件列表（base64 原文，不带 data: 前缀）；${ATTACHMENT_LIMIT_HINT}。`,
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['filename', 'dataBase64'],
      properties: {
        filename: { type: 'string', description: '文件名，可含中文。' },
        contentType: { type: 'string', description: 'MIME 类型（如 image/png、application/pdf）；省略按文件名推断。' },
        dataBase64: { type: 'string', description: '文件内容的 base64 原文，不带 data: 前缀。' },
      },
    },
  }
}

/* ------------------------------------------------------------ 参数校验 */

function argsRecord(args: unknown, tool: string): Record<string, unknown> {
  if (args === undefined || args === null) return {}
  if (!isRecord(args)) throw new EmailError('INVALID_INPUT', `${tool} 的参数必须是对象`)
  return args
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new EmailError('INVALID_INPUT', `参数 ${key} 必须是字符串`)
  return value
}

function requiredString(record: Record<string, unknown>, key: string, hint: string): string {
  const value = optionalString(record, key)
  if (value === undefined || value.trim() === '') {
    throw new EmailError('INVALID_INPUT', `缺少参数 ${key}（${hint}）`)
  }
  return value
}

function optionalInteger(record: Record<string, unknown>, key: string, min?: number): number | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new EmailError('INVALID_INPUT', `参数 ${key} 必须是整数`)
  }
  if (min !== undefined && value < min) {
    throw new EmailError('INVALID_INPUT', `参数 ${key} 必须 ≥ ${min}`)
  }
  return value
}

function requiredUid(record: Record<string, unknown>): number {
  const uid = optionalInteger(record, 'uid', 1)
  if (uid === undefined) throw new EmailError('INVALID_INPUT', '缺少参数 uid（邮件在该文件夹里的 UID，正整数）')
  return uid
}

function optionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') throw new EmailError('INVALID_INPUT', `参数 ${key} 必须是布尔值`)
  return value
}

/**
 * 校验并归一附件入参（结构、数量、统一 base64 校验、解码后大小、contentType 清洗）；
 * 文件名清洗与 MIME 编码仍交给 MailOperations。
 */
function parseAttachments(value: unknown): AttachmentInput[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new EmailError('INVALID_INPUT', '参数 attachments 必须是数组')
  if (value.length > MAX_ATTACHMENTS) {
    throw new EmailError('INVALID_INPUT', `附件最多 ${MAX_ATTACHMENTS} 个`)
  }
  const attachments: AttachmentInput[] = []
  let total = 0
  for (let index = 0; index < value.length; index++) {
    const item: unknown = value[index]
    if (!isRecord(item)) {
      throw new EmailError('INVALID_INPUT', `附件[${index}] 必须是 { filename, contentType?, dataBase64 } 对象`)
    }
    const filename = item['filename']
    if (typeof filename !== 'string' || filename.trim() === '') {
      throw new EmailError('INVALID_INPUT', `附件[${index}] 缺少 filename`)
    }
    const contentType = item['contentType']
    if (contentType !== undefined && typeof contentType !== 'string') {
      throw new EmailError('INVALID_INPUT', `附件[${index}].contentType 必须是字符串`)
    }
    // 复用 mime 的统一 contentType 清洗：合法值原样通过（去首尾空白），非法/控制字符值
    // 与 MailOperations.normalizeAttachments 一样省略该字段，而不是把畸形值写进 MIME 头。
    const sanitizedContentType = contentType === undefined ? undefined : sanitizeContentType(contentType)
    const raw = item['dataBase64']
    if (typeof raw !== 'string') {
      throw new EmailError('INVALID_INPUT', `附件[${index}] 缺少 dataBase64（base64 原文，不带 data: 前缀）`)
    }
    let content: Buffer
    try {
      // 统一校验器：拒绝 data: 前缀、非 4 倍数、非法字符与错误填充；
      // 外面保留原有的按附件序号报错文案，便于定位到具体附件。
      content = decodeAttachmentBase64(raw, filename)
    } catch (error) {
      if (!(error instanceof EmailError)) throw error
      if (raw.trimStart().startsWith('data:')) {
        throw new EmailError('INVALID_INPUT', `附件[${index}].dataBase64 不能带 data: 前缀，只给 base64 原文`)
      }
      throw new EmailError('INVALID_INPUT', `附件[${index}].dataBase64 不是合法的 base64`)
    }
    const dataBase64 = raw.replace(/\s+/g, '')
    const bytes = content.length
    if (bytes > MAX_ATTACHMENT_BYTES) {
      throw new EmailError(
        'INVALID_INPUT',
        `附件[${index}]（${filename}）超过单个附件上限 ${MAX_ATTACHMENT_BYTES / MIB} MiB`,
      )
    }
    total += bytes
    if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new EmailError('INVALID_INPUT', `附件总大小超过上限 ${MAX_TOTAL_ATTACHMENT_BYTES / MIB} MiB`)
    }
    attachments.push({
      filename,
      ...(sanitizedContentType === undefined ? {} : { contentType: sanitizedContentType }),
      dataBase64,
    })
  }
  return attachments
}

/* ------------------------------------------------------------ 结果整形 */

/** 读邮件的工具输出：正文截断、不返回 HTML、附件过滤内联资源。 */
function toToolMessage(detail: MessageDetail): Record<string, unknown> {
  const bodyLength = detail.text.length
  const textTruncated = bodyLength > TOOL_BODY_CHAR_LIMIT
  return {
    uid: detail.uid,
    folder: detail.folder,
    subject: detail.subject,
    from: detail.from,
    to: detail.to,
    cc: detail.cc,
    bcc: detail.bcc,
    replyTo: detail.replyTo,
    date: detail.date,
    seen: detail.seen,
    flagged: detail.flagged,
    answered: detail.answered,
    hasAttachments: detail.hasAttachments,
    size: detail.size,
    messageId: detail.messageId,
    inReplyTo: detail.inReplyTo,
    references: detail.references,
    text: textTruncated ? detail.text.slice(0, TOOL_BODY_CHAR_LIMIT) : detail.text,
    textTruncated,
    bodyLength,
    attachments: detail.attachments
      .filter(attachment => !attachment.inline)
      .map(attachment => ({
        index: attachment.index,
        filename: attachment.filename,
        contentType: attachment.contentType,
        size: attachment.size,
      })),
  }
}

/* ------------------------------------------------------------ 工具定义 */

function createToolDefinitions(service: MailOperations, contacts: ContactOperations): ToolDefinition[] {
  const folderParam = (optional: boolean): JsonSchemaNode => ({
    type: 'string',
    description: optional
      ? '文件夹路径（email_list_folders 返回的 path）；省略默认 INBOX（收件箱）。'
      : '文件夹路径（用 email_list_folders 获取；收件箱通常是 INBOX）。',
  })
  const uidParam: JsonSchemaNode = {
    type: 'integer',
    description: '邮件在该文件夹里的 UID（email_list_messages 返回的 uid）。',
  }
  const listMessageProperties: Record<string, JsonSchemaNode> = {
    folder: folderParam(true),
    limit: { type: 'integer', description: `每页数量 1–${MAX_PAGE_SIZE}，默认 ${DEFAULT_PAGE_SIZE}。` },
    offset: { type: 'integer', description: '跳过的邮件数（从 0 开始），默认 0。' },
    unreadOnly: { type: 'boolean', description: 'true 只列未读邮件。' },
    query: { type: 'string', description: '搜索关键字：按主题、发件人、正文匹配。' },
  }

  /** 校验并归一一条列表查询（单条与批量项共用）。 */
  const parseListMessageQuery = (record: Record<string, unknown>): MessageListQuery => {
    const folderRaw = optionalString(record, 'folder')
    const folder = folderRaw === undefined || folderRaw.trim() === '' ? INBOX_PATH : folderRaw
    const limitRaw = optionalInteger(record, 'limit', 1)
    if (limitRaw !== undefined && limitRaw > MAX_PAGE_SIZE) {
      throw new EmailError('INVALID_INPUT', `参数 limit 不能超过 ${MAX_PAGE_SIZE}`)
    }
    const limit = limitRaw ?? DEFAULT_PAGE_SIZE
    const offset = optionalInteger(record, 'offset', 0) ?? 0
    const unreadOnly = optionalBoolean(record, 'unreadOnly') ?? false
    const queryRaw = optionalString(record, 'query')
    const query = queryRaw === undefined || queryRaw.trim() === '' ? undefined : queryRaw.trim()
    return {
      folder,
      limit,
      offset,
      unreadOnly,
      ...(query === undefined ? {} : { query }),
    }
  }

  const listFolders: ToolDefinition = {
    name: 'email_list_folders',
    description: EMAIL_TOOL_DESCRIPTIONS.email_list_folders,
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: outputFor({ type: 'array', items: folderSchema }),
    isConcurrencySafe: () => true,
    async execute(args) {
      argsRecord(args, 'email_list_folders')
      return service.listFolders()
    },
  }

  const listMessages: ToolDefinition = {
    name: 'email_list_messages',
    description: EMAIL_TOOL_DESCRIPTIONS.email_list_messages,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...listMessageProperties,
        items: batchItemsSchema(
          listMessageProperties,
          undefined,
          `批量查询项数组（最多 ${MAX_BATCH_ITEMS} 项；每项字段同单条查询 folder/limit/offset/unreadOnly/query）；与单条参数互斥。`,
        ),
      },
    },
    output: outputFor(singleOrBatchOutputSchema(messageListOutputSchema)),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const record = argsRecord(args, 'email_list_messages')
      const items = parseBatchItems(record, 'email_list_messages', LIST_MESSAGE_PARAM_KEYS)
      if (items !== undefined) {
        return runBatch(items, exec.signal, item => service.listMessages(parseListMessageQuery(item)))
      }
      return service.listMessages(parseListMessageQuery(record))
    },
  }

  const readMessage: ToolDefinition = {
    name: 'email_read_message',
    description: EMAIL_TOOL_DESCRIPTIONS.email_read_message,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        folder: folderParam(false),
        uid: uidParam,
        items: batchItemsSchema(
          { folder: folderParam(false), uid: uidParam },
          READ_MESSAGE_PARAM_KEYS,
          `批量读取项数组（最多 ${MAX_BATCH_ITEMS} 项；每项 { folder, uid }）；与单条参数互斥。`,
        ),
      },
    },
    output: outputFor(singleOrBatchOutputSchema(readMessageOutputSchema)),
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const record = argsRecord(args, 'email_read_message')
      const readOne = async (item: Record<string, unknown>) => {
        const folder = requiredString(item, 'folder', '文件夹路径')
        const uid = requiredUid(item)
        // 工具读取必须真正只读：不改变已读/未读状态（HTTP 面板仍保持自身语义）。
        const detail = await service.readMessage(folder, uid, { markSeen: false })
        return toToolMessage(detail)
      }
      const items = parseBatchItems(record, 'email_read_message', READ_MESSAGE_PARAM_KEYS)
      if (items !== undefined) return runBatch(items, exec.signal, readOne)
      return readOne(record)
    },
  }

  const replyProperties: Record<string, JsonSchemaNode> = {
    folder: folderParam(false),
    uid: uidParam,
    mode: {
      type: 'string',
      enum: [...REPLY_MODES],
      description: 'reply 回复发件人；replyAll 回复发件人及全部收件人；forward 转发。',
    },
    text: {
      type: 'string',
      description: '你新写的内容（不要包含引用原文）；仅转发时可以省略。引用原文由工具自动拼在后面。',
    },
    to: {
      type: 'string',
      description: '覆盖草稿的收件人地址（多个用逗号或分号分隔）；forward 时需要提供收件人，确保随后 email_send 能发送。',
    },
    cc: { type: 'string', description: '覆盖草稿的抄送地址，多个用逗号或分号分隔。' },
    bcc: { type: 'string', description: '覆盖草稿的密送地址，多个用逗号或分号分隔。' },
    attachments: attachmentsSchema(),
    draftUid: {
      type: 'integer',
      description: '要更新的已有回复草稿 uid（草稿箱里的 UID）；省略则新建草稿。',
    },
  }

  const reply: ToolDefinition = {
    name: 'email_reply',
    description: EMAIL_TOOL_DESCRIPTIONS.email_reply,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...replyProperties,
        items: batchItemsSchema(
          replyProperties,
          ['folder', 'uid', 'mode'],
          `批量回复/转发项数组（最多 ${MAX_BATCH_ITEMS} 项；每项字段同单条调用）；与单条参数互斥。`,
        ),
      },
    },
    output: outputFor(singleOrBatchOutputSchema(replyOutputSchema)),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const record = argsRecord(args, 'email_reply')
      const replyOne = async (item: Record<string, unknown>) => {
        const folder = requiredString(item, 'folder', '文件夹路径')
        const uid = requiredUid(item)
        const modeRaw = optionalString(item, 'mode')
        if (modeRaw === undefined || !(REPLY_MODES as readonly string[]).includes(modeRaw)) {
          throw new EmailError('INVALID_INPUT', '参数 mode 必填，只能是 reply / replyAll / forward')
        }
        const mode = modeRaw as ReplyMode
        const text = optionalString(item, 'text') ?? ''
        const toOverride = optionalString(item, 'to')
        const ccOverride = optionalString(item, 'cc')
        const bccOverride = optionalString(item, 'bcc')
        const attachments = parseAttachments(item['attachments'])
        const draftUid = optionalInteger(item, 'draftUid', 1)

        // 两步流程：先取预填的收件人 / 主题 / 引用原文（不传 text，避免与邮件服务的拼接语义重叠），
        // 再把用户新写的内容拼在引用原文之前保存为草稿。
        const prepared = await service.prepareReply({ folder, uid, mode })
        const bodyText = text.trim() === '' ? prepared.text : `${text.trimEnd()}\n\n${prepared.text}`
        const finalTo = toOverride === undefined ? prepared.to : toOverride
        const finalCc = ccOverride === undefined ? prepared.cc : ccOverride
        const finalBcc = bccOverride === undefined ? prepared.bcc : bccOverride
        const input: DraftInput = {
          to: finalTo,
          ...(finalCc === undefined ? {} : { cc: finalCc }),
          ...(finalBcc === undefined ? {} : { bcc: finalBcc }),
          subject: prepared.subject ?? '',
          text: bodyText,
          ...(attachments === undefined ? {} : { attachments }),
          inReplyTo: prepared.inReplyTo,
          references: prepared.references,
          ...(draftUid === undefined ? {} : { draftUid }),
        }
        const saved = await service.saveDraft(input)
        return {
          uid: saved.uid,
          folder: saved.folder,
          replacedUid: saved.replacedUid,
          warnings: saved.warnings,
          to: finalTo,
          cc: finalCc ?? '',
          bcc: finalBcc ?? '',
          subject: prepared.subject ?? '',
          inReplyTo: prepared.inReplyTo,
          references: prepared.references,
        }
      }
      const items = parseBatchItems(record, 'email_reply', REPLY_PARAM_KEYS)
      if (items !== undefined) return runBatch(items, exec.signal, replyOne)
      return replyOne(record)
    },
  }

  const composeProperties: Record<string, JsonSchemaNode> = {
    to: { type: 'string', description: '收件人地址，多个用逗号或分号分隔；必填。' },
    cc: { type: 'string', description: '抄送地址，多个用逗号或分号分隔。' },
    bcc: { type: 'string', description: '密送地址，多个用逗号或分号分隔。' },
    subject: { type: 'string', description: '邮件主题；省略或留空表示无主题。' },
    text: { type: 'string', description: '正文纯文本；省略为空。' },
    attachments: attachmentsSchema(),
    draftUid: {
      type: 'integer',
      description: '要更新的已有草稿 uid（草稿箱里的 UID）；省略则新建草稿。',
    },
  }

  const compose: ToolDefinition = {
    name: 'email_compose',
    description: EMAIL_TOOL_DESCRIPTIONS.email_compose,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...composeProperties,
        items: batchItemsSchema(
          composeProperties,
          ['to'],
          `批量草稿项数组（最多 ${MAX_BATCH_ITEMS} 项；每项字段同单条调用）；与单条参数互斥。`,
        ),
      },
    },
    output: outputFor(singleOrBatchOutputSchema(draftSaveOutputSchema)),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const record = argsRecord(args, 'email_compose')
      const composeOne = (item: Record<string, unknown>) => {
        const to = requiredString(item, 'to', '收件人地址')
        const cc = optionalString(item, 'cc')
        const bcc = optionalString(item, 'bcc')
        const subject = optionalString(item, 'subject')
        const text = optionalString(item, 'text') ?? ''
        const attachments = parseAttachments(item['attachments'])
        const draftUid = optionalInteger(item, 'draftUid', 1)
        const input: DraftInput = {
          to,
          text,
          ...(cc === undefined ? {} : { cc }),
          ...(bcc === undefined ? {} : { bcc }),
          ...(subject === undefined ? {} : { subject }),
          ...(attachments === undefined ? {} : { attachments }),
          ...(draftUid === undefined ? {} : { draftUid }),
        }
        return service.saveDraft(input)
      }
      const items = parseBatchItems(record, 'email_compose', COMPOSE_PARAM_KEYS)
      if (items !== undefined) return runBatch(items, exec.signal, composeOne)
      return composeOne(record)
    },
  }

  const sendProperties: Record<string, JsonSchemaNode> = {
    draftUid: {
      type: 'integer',
      description: '要发送的草稿 uid：只给 draftUid 时读取草稿箱里那封草稿并发送，成功后删除草稿；与 to/text 一起给时用传入字段发送并删除旧草稿。',
    },
    to: { type: 'string', description: '收件人地址，多个用逗号或分号分隔；直接发送时必填。' },
    cc: { type: 'string', description: '抄送地址，多个用逗号或分号分隔。' },
    bcc: { type: 'string', description: '密送地址，多个用逗号或分号分隔。' },
    subject: { type: 'string', description: '邮件主题；省略或留空表示无主题。' },
    text: { type: 'string', description: '正文纯文本；直接发送时必填。' },
    attachments: attachmentsSchema(),
  }

  const send: ToolDefinition = {
    name: 'email_send',
    description: EMAIL_TOOL_DESCRIPTIONS.email_send,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...sendProperties,
        items: batchItemsSchema(
          sendProperties,
          undefined,
          `批量发送项数组（最多 ${MAX_BATCH_ITEMS} 项；每项字段同单条调用，逐项按草稿或直接发送路径校验）；与单条参数互斥。`,
        ),
      },
    },
    output: outputFor(singleOrBatchOutputSchema(sendOutputSchema)),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const record = argsRecord(args, 'email_send')
      const sendOne = async (item: Record<string, unknown>) => {
        const draftUid = optionalInteger(item, 'draftUid', 1)
        const toRaw = optionalString(item, 'to')
        const textRaw = optionalString(item, 'text')
        const cc = optionalString(item, 'cc')
        const bcc = optionalString(item, 'bcc')
        const subject = optionalString(item, 'subject')
        const attachments = parseAttachments(item['attachments'])

        let input: SendInput
        if (draftUid !== undefined && toRaw === undefined && textRaw === undefined) {
          // 只给 draftUid：读取草稿箱里那封草稿的全量字段再发送；草稿不存在时 readDraft 抛 NOT_FOUND。
          const folders = await service.listFolders()
          const draftsFolder = folders.find(folder => folder.role === 'drafts')
          if (draftsFolder === undefined) {
            throw new EmailError('FOLDER_NOT_FOUND', '找不到草稿箱，无法读取并发送该草稿')
          }
          const draft = await service.readDraft(draftsFolder.path, draftUid)
          const hasRecipient = draft.to.trim() !== ''
            || (draft.cc ?? '').trim() !== ''
            || (draft.bcc ?? '').trim() !== ''
          if (!hasRecipient) {
            throw new EmailError('INVALID_INPUT', '这封草稿没有收件人（收件人 / 抄送 / 密送都为空），无法发送')
          }
          const fromDraft: SendInput = {
            to: draft.to,
            text: draft.text,
            ...(draft.cc === undefined ? {} : { cc: draft.cc }),
            ...(draft.bcc === undefined ? {} : { bcc: draft.bcc }),
            ...(draft.subject === undefined ? {} : { subject: draft.subject }),
            ...(draft.attachments.length > 0 ? { attachments: draft.attachments } : {}),
            inReplyTo: draft.inReplyTo,
            references: draft.references,
            draftUid,
          }
          input = {
            ...fromDraft,
            ...(cc === undefined ? {} : { cc }),
            ...(bcc === undefined ? {} : { bcc }),
            ...(subject === undefined ? {} : { subject }),
            ...(attachments === undefined ? {} : { attachments }),
          }
        } else {
          if (toRaw === undefined || toRaw.trim() === '') {
            throw new EmailError('INVALID_INPUT', '缺少收件人 to；如果发送已有草稿，只传 draftUid 即可')
          }
          if (textRaw === undefined) {
            throw new EmailError('INVALID_INPUT', '缺少正文 text；如果发送已有草稿，只传 draftUid 即可')
          }
          input = {
            to: toRaw,
            text: textRaw,
            ...(cc === undefined ? {} : { cc }),
            ...(bcc === undefined ? {} : { bcc }),
            ...(subject === undefined ? {} : { subject }),
            ...(attachments === undefined ? {} : { attachments }),
            ...(draftUid === undefined ? {} : { draftUid }),
          }
        }
        return service.send(input)
      }
      const items = parseBatchItems(record, 'email_send', SEND_PARAM_KEYS)
      if (items !== undefined) return runBatch(items, exec.signal, sendOne)
      return sendOne(record)
    },
  }

  const updateMessageProperties: Record<string, JsonSchemaNode> = {
    folder: folderParam(false),
    uid: uidParam,
    action: {
      type: 'string',
      enum: [...UPDATE_ACTIONS],
      description: 'markRead 标记已读；markUnread 标记未读；flag 加星标；unflag 取消星标；delete 删除（移入垃圾箱）；move 移动到 targetFolder。',
    },
    targetFolder: {
      type: 'string',
      description: 'action=move 时必填：目标文件夹路径（email_list_folders 返回的 path）。',
    },
  }

  const updateMessage: ToolDefinition = {
    name: 'email_update_message',
    description: EMAIL_TOOL_DESCRIPTIONS.email_update_message,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...updateMessageProperties,
        items: batchItemsSchema(
          updateMessageProperties,
          ['folder', 'uid', 'action'],
          `批量更新项数组（最多 ${MAX_BATCH_ITEMS} 项；每项 { folder, uid, action, targetFolder? }，可跨文件夹）；与单条参数互斥。`,
        ),
      },
    },
    output: outputFor(singleOrBatchOutputSchema(updateMessageOutputSchema)),
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const record = argsRecord(args, 'email_update_message')
      const updateOne = (item: Record<string, unknown>) => {
        const folder = requiredString(item, 'folder', '文件夹路径')
        const uid = requiredUid(item)
        const actionRaw = optionalString(item, 'action')
        if (actionRaw === undefined || !(UPDATE_ACTIONS as readonly string[]).includes(actionRaw)) {
          throw new EmailError('INVALID_INPUT', `参数 action 必填，只能是 ${UPDATE_ACTIONS.join(' / ')}`)
        }
        const action = actionRaw as UpdateAction
        const targetFolder = optionalString(item, 'targetFolder')
        if (action === 'move' && (targetFolder === undefined || targetFolder.trim() === '')) {
          throw new EmailError('INVALID_INPUT', 'action=move 时必须提供 targetFolder（目标文件夹路径）')
        }
        const input: UpdateMessageInput = {
          folder,
          uid,
          action,
          ...(action === 'move' && targetFolder !== undefined ? { targetFolder } : {}),
        }
        return service.updateMessage(input)
      }
      const items = parseBatchItems(record, 'email_update_message', UPDATE_MESSAGE_PARAM_KEYS)
      if (items !== undefined) return runBatch(items, exec.signal, updateOne)
      return updateOne(record)
    },
  }

  return [
    listFolders,
    listMessages,
    readMessage,
    reply,
    compose,
    send,
    updateMessage,
    ...createContactToolDefinitions(contacts),
  ]
}

/**
 * 把 12 个工具（7 个邮件 + 5 个联系人）注册进门控的私有注册表。
 *
 * `gate` 必填：所有工具都必须经过 `email` 技能门控，这里不提供直接挂到 `ctx.tools`
 * 的常驻路径。调用方随后必须调用 `gate.start()` 才会挂载和监听解锁。
 * @param ctx - 宿主 Context（保留统一签名；工具不直接注册进 `ctx.tools`）。
 * @param service - 邮件应用逻辑（与 HTTP API 共用同一实现）。
 * @param contacts - 联系人应用逻辑（与 HTTP API 共用同一实现）。
 * @param gate - `createSkillGatedTools()` 返回的门控句柄，其 `names` 必须覆盖全部 12 个工具。
 * @returns 注销 12 个工具定义的 disposer。
 */
export function registerEmailTools(
  ctx: Context,
  service: MailOperations,
  contacts: ContactOperations,
  gate: SkillGatedTools,
): () => void {
  void ctx
  const gated = new Set<string>(gate.names)
  const missing = EMAIL_TOOL_NAMES.filter(name => !gated.has(name))
  if (missing.length > 0) {
    throw new Error(`门控名单缺少工具：${missing.join(', ')}`)
  }
  const definitions = createToolDefinitions(service, contacts)
  const names = definitions.map(definition => definition.name)
  if (names.length !== EMAIL_TOOL_NAMES.length || names.some((name, index) => name !== EMAIL_TOOL_NAMES[index])) {
    throw new Error(`工具顺序必须与 EMAIL_TOOL_NAMES 一致：${names.join(', ')}`)
  }
  // execute 二次校验：每个工具都必须有调用 Agent 且该 Agent 已被门控解锁；
  // 同时检查协作式取消信号（邮件服务不支持 signal，因此这里在调用前后各查一次）。
  const guarded = definitions.map((definition): ToolDefinition => ({
    ...definition,
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) {
        throw new Error('email 工具未解锁：调用必须来自已加载 email 技能（调用 skill 工具或用户输入 /email）的 Agent')
      }
      if (!gate.isUnlocked(agent)) {
        throw new Error('email 工具尚未解锁：请先加载 email 技能（调用 skill 工具，或请用户输入 /email）')
      }
      exec.signal.throwIfAborted()
      const result = await definition.execute(args, exec)
      exec.signal.throwIfAborted()
      return result
    },
  }))
  const disposers: (() => void)[] = []
  try {
    for (const definition of guarded) disposers.push(gate.registry.register(definition))
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose()
    throw error
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

type EmailApprovalNotice = {
  readonly reason: string
  readonly displayReason: { readonly en: string; readonly zh: string }
}

/** 批量 `items` 数组的长度（不是数组或未提供时返回 undefined）。 */
function batchItemCount(args: unknown): number | undefined {
  if (!isRecord(args)) return undefined
  const items = args['items']
  return Array.isArray(items) ? items.length : undefined
}

/**
 * 一次 `email_update_message` 调用是否包含删除动作，以及批量时的数量信息。
 * 兼容单条 `{ action: 'delete' }` 与批量 `{ items: [{ action: 'delete', ... }] }`；
 * 参数畸形时按「可能删除」处理，宁可多问一次也不漏掉删除审批。
 */
function deleteRequestSummary(args: unknown): { deleteCount: number; batchSize?: number } | undefined {
  if (!isRecord(args)) return undefined
  const items = args['items']
  if (Array.isArray(items)) {
    const deleteCount = items.filter(item => isRecord(item) && item['action'] === 'delete').length
    if (deleteCount > 0) return { deleteCount, batchSize: items.length }
    return args['action'] === 'delete' ? { deleteCount: 1, batchSize: items.length } : undefined
  }
  return args['action'] === 'delete' ? { deleteCount: 1 } : undefined
}

/**
 * 该次工具调用是否需要用户审批：只有 `email_send`（发送邮件）与
 * `email_update_message` 的 delete 动作（含批量项里的 delete）需要；
 * 其它工具与动作返回 undefined 直接放行。审批 reason 会说明批量数量与影响范围。
 */
function emailApprovalNotice(name: string, args: unknown): EmailApprovalNotice | undefined {
  if (name === 'email_send') {
    const prompt = EMAIL_APPROVAL_PROMPTS.email_send
    const batchSize = batchItemCount(args)
    if (batchSize !== undefined && batchSize > 0) {
      return {
        reason: `${prompt.reason} (batch request: ${batchSize} item(s) in one approval, sent sequentially)`,
        displayReason: {
          en: `${prompt.displayReason.en} This batch has ${batchSize} item(s); one approval covers the whole batch.`,
          zh: `${prompt.displayReason.zh} 本次批量发送共 ${batchSize} 项，一次确认覆盖整批并逐项顺序发送。`,
        },
      }
    }
    return prompt
  }
  if (name === 'email_update_message') {
    const summary = deleteRequestSummary(args)
    if (summary === undefined) return undefined
    const prompt = EMAIL_APPROVAL_PROMPTS.email_update_message
    if (summary.batchSize === undefined) return prompt
    const { deleteCount, batchSize } = summary
    return {
      reason: `${prompt.reason} (batch request: ${deleteCount} delete action(s) among ${batchSize} item(s) in one approval)`,
      displayReason: {
        en: `${prompt.displayReason.en} This batch deletes ${deleteCount} email(s) among ${batchSize} item(s); one approval covers the whole batch.`,
        zh: `${prompt.displayReason.zh} 本次批量调用共 ${batchSize} 项，其中 ${deleteCount} 项为删除邮件；一次确认覆盖整批。`,
      },
    }
  }
  return undefined
}

/**
 * 判断调用所属 Agent 的会话当前是否处于 DSH 完全权限：
 * 生效沙箱模式解析为 `danger-full-access` 且生效审批策略为 `never`
 * （与 `@deepseek-ai/dsh-permission-presets` 的 danger-full-access 预设一致）。
 * 只读取该 Agent 的 session 在宿主服务里的生效值；缺少 Agent、缺少任一服务、
 * 服务抛错或值缺失一律按「非完全权限」fail-closed 处理。
 */
function isFullPermissionSession(ctx: Context, agent: ToolExecution['agent']): boolean {
  if (agent === undefined) return false
  try {
    const session = agent.session
    if (session === undefined || session === null) return false
    const sandboxPolicy = ctx.get('sandboxPolicy')
    if (sandboxPolicy === undefined || sandboxPolicy === null || typeof sandboxPolicy.resolve !== 'function') {
      return false
    }
    if (sandboxPolicy.resolve({ session }).mode !== 'danger-full-access') return false
    const approval = ctx.get('approval')
    if (approval === undefined || approval === null || typeof approval.overrideOf !== 'function') return false
    const policy = approval.overrideOf(session) ?? approval.config?.policy ?? 'ask'
    return policy === 'never'
  } catch {
    return false
  }
}

/**
 * 注册宿主级 `tools/pre-execute` 审批监听：
 * - 只有 `email_send` 与 `email_update_message` 的 delete 动作（含批量含 delete）
 *   在非完全权限会话返回 `{ kind: 'ask', reason, displayReason }`；
 * - 所属 Agent 会话处于 DSH 完全权限（sandbox danger-full-access + approval never）时，
 *   上述操作也直接交还 `next()` 放行；
 * - 其它工具 / 动作（草稿、回复、非 delete 更新、联系人读写等）以及无 Agent 的
 *   非审批调用一律原样 `next()`；无 Agent 的发送 / 删除调用仍返回 ask（由 DSH fail-closed）。
 */
function registerEmailApproval(ctx: Context): () => void {
  return ctx.on('tools/pre-execute', async (exec, next) => {
    const notice = emailApprovalNotice(exec.name, exec.arguments)
    if (notice === undefined) return await next()
    if (isFullPermissionSession(ctx, exec.agent)) return await next()
    return { kind: 'ask' as const, reason: notice.reason, displayReason: notice.displayReason }
  })
}

/**
 * 统一装配入口：注册 `email` 技能、建立门控、注册 12 个工具并开始监听解锁事件。
 *
 * 顺序很重要：技能必须先注册，解锁监听才能按名字 `email` 生效；工具必须先注册进
 * `gate.registry`，`gate.start()` 才能把它们挂进 `ctx.tools`。
 * @param ctx - 宿主 Context（需要 `tools`、`skills` 服务；`agents` 可选）。
 * @param service - 邮件应用逻辑。
 * @param contacts - 联系人应用逻辑。
 * @returns 撤销全部注册的 disposer（门控监听 / include、工具、pre-execute 审批监听、技能）。
 */
export function installEmailTools(ctx: Context, service: MailOperations, contacts: ContactOperations): () => void {
  // 1. 技能先注册：`email` 是 12 个工具的解锁条件。
  const disposeSkill = ctx.skills.register(emailSkill)
  let disposeApproval: (() => void) | undefined
  let disposeTools: (() => void) | undefined
  let disposeGate: (() => void) | undefined
  try {
    // 2. 宿主审批监听：随本插件 disposer 一起拆除。
    disposeApproval = registerEmailApproval(ctx)
    // 3. 建立按 Agent 的门控（没有 'always' 旁路，12 个工具全部受控）。
    const gate = createSkillGatedTools(ctx, { skill: SKILL_NAME, tools: EMAIL_TOOL_NAMES })
    // 4. 先把受控工具注册进私有注册表，再挂到 ctx.tools（include 与解锁监听都在 start 里）。
    disposeTools = registerEmailTools(ctx, service, contacts, gate)
    disposeGate = gate.start()
  } catch (error) {
    disposeGate?.()
    disposeTools?.()
    disposeApproval?.()
    disposeSkill()
    throw error
  }
  return () => {
    disposeGate?.()
    disposeTools?.()
    disposeApproval?.()
    disposeSkill()
  }
}
