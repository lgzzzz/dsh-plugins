/**
 * 给模型用的 7 个邮件工具：全部受 `email` 技能门控（见 `activation.ts`）。
 *
 * 工具只做参数校验与结果整形，所有邮件操作都调用注入的 `MailOperations` 实现 ——
 * 与浏览器面板经 `/email-api` 使用的是同一个服务实例、同一套方法，不在工具里重复实现
 * IMAP/SMTP 逻辑。同步的 `saveDraft` / `send` / `updateMessage` 等写操作一律建议先向
 * 用户确认，细节写在技能正文里。
 *
 * schema 手写并内联、`additionalProperties: false`；`dsh-tools` 的 schema 子集不支持
 * `minimum` / `maximum` 之类的约束关键字，取值范围的校验放在 `execute` 里完成，并在
 * 参数描述里说明。
 *
 * 每个工具声明协作式超时（`timeoutMs`）：读操作 30 秒，草稿 / 更新 60 秒，发送 120 秒。
 * 只读工具声明 `isConcurrencySafe: () => true`，写工具为 false。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { JsonSchemaNode, ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_PAGE_SIZE,
  EMAIL_TOOL_NAMES,
  INBOX_PATH,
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
import { EmailError } from './errors.ts'
import type { MailOperations } from './service-contract.ts'
import { emailSkill } from './skill.ts'

/** 只读工具的协作式超时（毫秒）。 */
export const TOOL_TIMEOUT_MS = 30_000
/** 保存草稿 / 更新邮件等写操作的协作式超时（毫秒）。 */
export const WRITE_TOOL_TIMEOUT_MS = 60_000
/** 发送邮件的协作式超时（毫秒）；含 SMTP 上传与已发送副本追加。 */
export const SEND_TOOL_TIMEOUT_MS = 120_000

/** 全部工具名。 */
export type EmailToolName = (typeof EMAIL_TOOL_NAMES)[number]

/** 工具描述：测试与文档可以直接引用，保证与注册时一致。 */
export const EMAIL_TOOL_DESCRIPTIONS: Readonly<Record<EmailToolName, string>> = {
  email_list_folders:
    '列出邮箱的全部文件夹（收件箱、草稿箱、已发送、已删除、垃圾邮件、归档等），含每个文件夹的未读数与总数。只读。',
  email_list_messages:
    '列出某个文件夹的一页邮件（默认最新在前、每页 25 封、最多 100 封），不含正文；'
    + '支持未读筛选与按主题/发件人/正文搜索。只读。',
  email_read_message:
    '读取一封邮件：发件人/收件人/抄送、主题、时间、正文与附件清单（不返回 HTML；正文超过 20000 字符会截断并带 '
    + 'textTruncated 与 bodyLength；附件只列非内联项并给出 index）。读取会把该邮件标记为已读。只读。',
  email_reply:
    '回复、全部回复或转发一封邮件并保存为草稿：自动生成收件人、Re:/Fwd: 主题与引用原文，把你新写的 text 放在引用之前；'
    + '返回草稿 uid、收件人与主题。不会直接发送，需要发送请随后调用 email_send。写操作。',
  email_compose:
    '写一封新邮件并保存为草稿（可带 base64 附件；带 draftUid 时替换旧草稿）。'
    + '不会直接发送，需要发送请随后调用 email_send。写操作。',
  email_send:
    '发送邮件：只给 draftUid 时发送草稿箱里那封草稿（成功后删除该草稿）；'
    + '或给 to/subject/text/cc/bcc/attachments 直接发送。发信前必须先把收件人、主题和正文要点给用户确认。写操作。',
  email_update_message:
    '更新一封邮件的状态：标记已读/未读、星标/取消星标、删除（移入垃圾箱）或移动到 targetFolder（move 时必填）。写操作。',
}

const MIB = 1024 * 1024
const ATTACHMENT_LIMIT_HINT =
  `最多 ${MAX_ATTACHMENTS} 个，单个解码后不超过 ${MAX_ATTACHMENT_BYTES / MIB} MiB`
  + `、合计不超过 ${MAX_TOTAL_ATTACHMENT_BYTES / MIB} MiB`

const UPDATE_ACTIONS = ['markRead', 'markUnread', 'flag', 'unflag', 'delete', 'move'] as const
const REPLY_MODES = ['reply', 'replyAll', 'forward'] as const

/** 统一的结果渲染：结构化 JSON，模型和人（日志）都能读。 */
function renderJson(_args: unknown, value: unknown): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

const output = { schema: {} as JsonSchemaNode, render: renderJson }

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

function normalizedBase64(value: string): string {
  return value.replace(/\s+/g, '')
}

/** 校验并归一附件入参（结构、数量、解码后大小）；文件名清洗与编码交给 MailOperations。 */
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
    if (contentType !== undefined && contentType !== null && typeof contentType !== 'string') {
      throw new EmailError('INVALID_INPUT', `附件[${index}].contentType 必须是字符串`)
    }
    const raw = item['dataBase64']
    if (typeof raw !== 'string') {
      throw new EmailError('INVALID_INPUT', `附件[${index}] 缺少 dataBase64（base64 原文，不带 data: 前缀）`)
    }
    if (raw.trimStart().startsWith('data:')) {
      throw new EmailError('INVALID_INPUT', `附件[${index}].dataBase64 不能带 data: 前缀，只给 base64 原文`)
    }
    const dataBase64 = normalizedBase64(raw)
    // 不用分组的嵌套重复（对 27 MB 的 base64 会栈溢出）；线性字符类 + 长度 4 的倍数即可判定。
    if (dataBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64)) {
      throw new EmailError('INVALID_INPUT', `附件[${index}].dataBase64 不是合法的 base64`)
    }
    const bytes = Buffer.byteLength(dataBase64, 'base64')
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
      ...(contentType === undefined || contentType === null ? {} : { contentType }),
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

function createToolDefinitions(service: MailOperations): ToolDefinition[] {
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

  const listFolders: ToolDefinition = {
    name: 'email_list_folders',
    description: EMAIL_TOOL_DESCRIPTIONS.email_list_folders,
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output,
    timeoutMs: TOOL_TIMEOUT_MS,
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
        folder: folderParam(true),
        limit: { type: 'integer', description: `每页数量 1–${MAX_PAGE_SIZE}，默认 ${DEFAULT_PAGE_SIZE}。` },
        offset: { type: 'integer', description: '跳过的邮件数（从 0 开始），默认 0。' },
        unreadOnly: { type: 'boolean', description: 'true 只列未读邮件。' },
        query: { type: 'string', description: '搜索关键字：按主题、发件人、正文匹配。' },
      },
    },
    output,
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      const record = argsRecord(args, 'email_list_messages')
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
      const input: MessageListQuery = {
        folder,
        limit,
        offset,
        unreadOnly,
        ...(query === undefined ? {} : { query }),
      }
      return service.listMessages(input)
    },
  }

  const readMessage: ToolDefinition = {
    name: 'email_read_message',
    description: EMAIL_TOOL_DESCRIPTIONS.email_read_message,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['folder', 'uid'],
      properties: { folder: folderParam(false), uid: uidParam },
    },
    output,
    timeoutMs: TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args) {
      const record = argsRecord(args, 'email_read_message')
      const folder = requiredString(record, 'folder', '文件夹路径')
      const uid = requiredUid(record)
      const detail = await service.readMessage(folder, uid)
      return toToolMessage(detail)
    },
  }

  const reply: ToolDefinition = {
    name: 'email_reply',
    description: EMAIL_TOOL_DESCRIPTIONS.email_reply,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['folder', 'uid', 'mode'],
      properties: {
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
        attachments: attachmentsSchema(),
        draftUid: {
          type: 'integer',
          description: '要更新的已有回复草稿 uid（草稿箱里的 UID）；省略则新建草稿。',
        },
      },
    },
    output,
    timeoutMs: WRITE_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      const record = argsRecord(args, 'email_reply')
      const folder = requiredString(record, 'folder', '文件夹路径')
      const uid = requiredUid(record)
      const modeRaw = optionalString(record, 'mode')
      if (modeRaw === undefined || !(REPLY_MODES as readonly string[]).includes(modeRaw)) {
        throw new EmailError('INVALID_INPUT', '参数 mode 必填，只能是 reply / replyAll / forward')
      }
      const mode = modeRaw as ReplyMode
      const text = optionalString(record, 'text') ?? ''
      const attachments = parseAttachments(record['attachments'])
      const draftUid = optionalInteger(record, 'draftUid', 1)

      // 两步流程：先取预填的收件人 / 主题 / 引用原文（不传 text，避免与邮件服务的拼接语义重叠），
      // 再把用户新写的内容拼在引用原文之前保存为草稿。
      const prepared = await service.prepareReply({ folder, uid, mode })
      const bodyText = text.trim() === '' ? prepared.text : `${text.trimEnd()}\n\n${prepared.text}`
      const input: DraftInput = {
        to: prepared.to,
        ...(prepared.cc === undefined ? {} : { cc: prepared.cc }),
        ...(prepared.bcc === undefined ? {} : { bcc: prepared.bcc }),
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
        to: prepared.to,
        cc: prepared.cc ?? '',
        bcc: prepared.bcc ?? '',
        subject: prepared.subject ?? '',
        inReplyTo: prepared.inReplyTo,
        references: prepared.references,
      }
    },
  }

  const compose: ToolDefinition = {
    name: 'email_compose',
    description: EMAIL_TOOL_DESCRIPTIONS.email_compose,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['to'],
      properties: {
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
      },
    },
    output,
    timeoutMs: WRITE_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      const record = argsRecord(args, 'email_compose')
      const to = requiredString(record, 'to', '收件人地址')
      const cc = optionalString(record, 'cc')
      const bcc = optionalString(record, 'bcc')
      const subject = optionalString(record, 'subject')
      const text = optionalString(record, 'text') ?? ''
      const attachments = parseAttachments(record['attachments'])
      const draftUid = optionalInteger(record, 'draftUid', 1)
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
    },
  }

  const send: ToolDefinition = {
    name: 'email_send',
    description: EMAIL_TOOL_DESCRIPTIONS.email_send,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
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
      },
    },
    output,
    timeoutMs: SEND_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      const record = argsRecord(args, 'email_send')
      const draftUid = optionalInteger(record, 'draftUid', 1)
      const toRaw = optionalString(record, 'to')
      const textRaw = optionalString(record, 'text')
      const cc = optionalString(record, 'cc')
      const bcc = optionalString(record, 'bcc')
      const subject = optionalString(record, 'subject')
      const attachments = parseAttachments(record['attachments'])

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
    },
  }

  const updateMessage: ToolDefinition = {
    name: 'email_update_message',
    description: EMAIL_TOOL_DESCRIPTIONS.email_update_message,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['folder', 'uid', 'action'],
      properties: {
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
      },
    },
    output,
    timeoutMs: WRITE_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args) {
      const record = argsRecord(args, 'email_update_message')
      const folder = requiredString(record, 'folder', '文件夹路径')
      const uid = requiredUid(record)
      const actionRaw = optionalString(record, 'action')
      if (actionRaw === undefined || !(UPDATE_ACTIONS as readonly string[]).includes(actionRaw)) {
        throw new EmailError('INVALID_INPUT', `参数 action 必填，只能是 ${UPDATE_ACTIONS.join(' / ')}`)
      }
      const action = actionRaw as UpdateAction
      const targetFolder = optionalString(record, 'targetFolder')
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
    },
  }

  return [listFolders, listMessages, readMessage, reply, compose, send, updateMessage]
}

/**
 * 把 7 个邮件工具注册进门控的私有注册表。
 *
 * `gate` 必填：所有工具都必须经过 `email` 技能门控，这里不提供直接挂到 `ctx.tools`
 * 的常驻路径。调用方随后必须调用 `gate.start()` 才会挂载和监听解锁。
 * @param ctx - 宿主 Context（保留统一签名；工具不直接注册进 `ctx.tools`）。
 * @param service - 邮件应用逻辑（与 HTTP API 共用同一实现）。
 * @param gate - `createSkillGatedTools()` 返回的门控句柄，其 `names` 必须覆盖全部 7 个工具。
 * @returns 注销 7 个工具定义的 disposer。
 */
export function registerEmailTools(ctx: Context, service: MailOperations, gate: SkillGatedTools): () => void {
  void ctx
  const gated = new Set<string>(gate.names)
  const missing = EMAIL_TOOL_NAMES.filter(name => !gated.has(name))
  if (missing.length > 0) {
    throw new Error(`门控名单缺少邮件工具：${missing.join(', ')}`)
  }
  const definitions = createToolDefinitions(service)
  const names = definitions.map(definition => definition.name)
  if (names.length !== EMAIL_TOOL_NAMES.length || names.some((name, index) => name !== EMAIL_TOOL_NAMES[index])) {
    throw new Error(`邮件工具顺序必须与 EMAIL_TOOL_NAMES 一致：${names.join(', ')}`)
  }
  const disposers: (() => void)[] = []
  try {
    for (const definition of definitions) disposers.push(gate.registry.register(definition))
  } catch (error) {
    for (const dispose of disposers.reverse()) dispose()
    throw error
  }
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

/**
 * 统一装配入口：注册 `email` 技能、建立门控、注册 7 个工具并开始监听解锁事件。
 *
 * 顺序很重要：技能必须先注册，解锁监听才能按名字 `email` 生效；工具必须先注册进
 * `gate.registry`，`gate.start()` 才能把它们挂进 `ctx.tools`。
 * @param ctx - 宿主 Context（需要 `tools`、`skills` 服务；`agents` 可选）。
 * @param service - 邮件应用逻辑。
 * @returns 逆序撤销全部注册的 disposer（监听 / include → 工具 → 技能）。
 */
export function installEmailTools(ctx: Context, service: MailOperations): () => void {
  // 1. 技能先注册：`email` 是 7 个工具的解锁条件。
  const disposeSkill = ctx.skills.register(emailSkill)
  let disposeTools: (() => void) | undefined
  let disposeGate: (() => void) | undefined
  try {
    // 2. 建立按 Agent 的门控（没有 'always' 旁路，7 个工具全部受控）。
    const gate = createSkillGatedTools(ctx, { skill: SKILL_NAME, tools: EMAIL_TOOL_NAMES })
    // 3. 先把受控工具注册进私有注册表，再挂到 ctx.tools（include 与解锁监听都在 start 里）。
    disposeTools = registerEmailTools(ctx, service, gate)
    disposeGate = gate.start()
  } catch (error) {
    disposeGate?.()
    disposeTools?.()
    disposeSkill()
    throw error
  }
  return () => {
    disposeGate?.()
    disposeTools?.()
    disposeSkill()
  }
}
