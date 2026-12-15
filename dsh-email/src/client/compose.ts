/**
 * 写邮件 / 草稿的纯逻辑：附件限制、base64 大小、收件人拆分与请求体构造。
 *
 * 前后端共用 `protocol.ts` 里的附件上限；这里的前端检查只为尽早给出可读提示，
 * 服务端仍会再次校验。
 */

import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from '../protocol.ts'
import type { AttachmentInput, ComposeFields, DraftInput, SendInput } from '../protocol.ts'

/** 编辑中的附件：带解码后的字节数，便于展示与本地限额检查。 */
export interface ComposerAttachment {
  filename: string
  contentType: string
  dataBase64: string
  size: number
}

/** 编辑器的初始内容。 */
export interface ComposerInitial {
  to: string
  cc: string
  bcc: string
  subject: string
  text: string
  attachments: ComposerAttachment[]
  inReplyTo: string | null
  references: string[]
  draftUid?: number
  /** 草稿所在的文件夹路径；从草稿箱打开或保存后才有。 */
  draftFolder?: string
}

/** 编辑器表单状态（与 {@link ComposerInitial} 同形，草稿 uid 在编辑中会变化）。 */
export interface ComposerForm {
  to: string
  cc: string
  bcc: string
  subject: string
  text: string
  attachments: ComposerAttachment[]
  inReplyTo: string | null
  references: string[]
  draftUid?: number
}

/** 编辑器的打开方式，决定标题与提示。 */
export type ComposerKind = 'new' | 'reply' | 'replyAll' | 'forward' | 'draft'

/**
 * 一封新邮件的空白初始值。
 * @returns 空白表单初值。
 */
export function emptyComposerInitial(): ComposerInitial {
  return {
    to: '',
    cc: '',
    bcc: '',
    subject: '',
    text: '',
    attachments: [],
    inReplyTo: null,
    references: [],
  }
}

/**
 * base64 文本解码后的字节数（忽略空白字符）。
 * @param dataBase64 - 不含 `data:` 前缀的 base64 文本。
 * @returns 原始字节数。
 */
export function base64ByteLength(dataBase64: string): number {
  const clean = dataBase64.replace(/\s+/g, '')
  if (clean === '') return 0
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding)
}

/**
 * 去掉 FileReader 的 data URL 前缀，只留 base64 正文。
 * @param value - data URL 或已经是纯 base64 的字符串。
 * @returns 纯 base64 文本。
 */
export function stripDataUrlPrefix(value: string): string {
  if (!value.startsWith('data:')) return value
  const comma = value.indexOf(',')
  return comma === -1 ? '' : value.slice(comma + 1)
}

/**
 * 把读草稿得到的附件转成编辑器附件（补上字节数）。
 * @param input - 接口返回的附件。
 * @returns 编辑器附件。
 */
export function attachmentInputToComposer(input: AttachmentInput): ComposerAttachment {
  return {
    filename: input.filename,
    contentType: input.contentType ?? 'application/octet-stream',
    dataBase64: input.dataBase64,
    size: base64ByteLength(input.dataBase64),
  }
}

/**
 * 把编辑器附件转回接口入参，不发送多余的 `size` 字段。
 * @param attachment - 编辑器附件。
 * @returns 接口附件。
 */
export function composerAttachmentToInput(attachment: ComposerAttachment): AttachmentInput {
  return {
    filename: attachment.filename,
    contentType: attachment.contentType,
    dataBase64: attachment.dataBase64,
  }
}

/**
 * 拆分收件人输入框：逗号或分号分隔，去掉空项。
 * @param value - 输入框原文。
 * @returns 地址串列表。
 */
export function parseRecipientTokens(value: string): string[] {
  return value.split(/[,;]/).map(token => token.trim()).filter(token => token !== '')
}

/** 本地附件限制的失败原因。 */
export type AttachmentLimitReason = 'count' | 'single' | 'total'

/** 一次本地附件限制检查失败时的信息。 */
export interface AttachmentLimitFailure {
  reason: AttachmentLimitReason
  /** 触发的上限值（数量或字节数）。 */
  limit: number
}

/**
 * 检查再添加一个附件是否超限。
 * @param existingSizes - 已添加附件的字节数。
 * @param incomingSize - 新附件的字节数。
 * @returns 超限时的原因与上限；允许时返回 null。
 */
export function checkAttachmentLimit(
  existingSizes: readonly number[],
  incomingSize: number,
): AttachmentLimitFailure | null {
  if (existingSizes.length + 1 > MAX_ATTACHMENTS) {
    return { reason: 'count', limit: MAX_ATTACHMENTS }
  }
  if (incomingSize > MAX_ATTACHMENT_BYTES) {
    return { reason: 'single', limit: MAX_ATTACHMENT_BYTES }
  }
  const total = existingSizes.reduce((sum, size) => sum + size, 0) + incomingSize
  if (total > MAX_TOTAL_ATTACHMENT_BYTES) {
    return { reason: 'total', limit: MAX_TOTAL_ATTACHMENT_BYTES }
  }
  return null
}

/**
 * 构造 `ComposeFields`：去掉地址与主题的首尾空白，省略空的抄送 / 密送。
 * @param form - 编辑器状态。
 * @returns 协议字段；附件即使为空也保留数组。
 */
export function buildComposeFields(form: ComposerForm): ComposeFields {
  const fields: ComposeFields = {
    to: form.to.trim(),
    subject: form.subject.trim(),
    text: form.text,
    attachments: form.attachments.map(composerAttachmentToInput),
    inReplyTo: form.inReplyTo,
    references: [...form.references],
  }
  const cc = form.cc.trim()
  if (cc !== '') fields.cc = cc
  const bcc = form.bcc.trim()
  if (bcc !== '') fields.bcc = bcc
  return fields
}

/**
 * 构造保存草稿的入参；带草稿 uid 时更新已有草稿。
 * @param form - 编辑器状态。
 * @returns 草稿入参。
 */
export function buildDraftInput(form: ComposerForm): DraftInput {
  const base = buildComposeFields(form)
  return form.draftUid === undefined ? base : { ...base, draftUid: form.draftUid }
}

/**
 * 构造发送入参；默认把副本保存到已发送。
 * @param form - 编辑器状态。
 * @param saveToSent - 是否保存到已发送，默认 true。
 * @returns 发送入参。
 */
export function buildSendInput(form: ComposerForm, saveToSent = true): SendInput {
  return { ...buildDraftInput(form), saveToSent }
}
