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

/** 关闭内联确认条的原因：只有用户显式「继续编辑」/取消才应归还焦点。 */
export type ConfirmDismissSource = 'keep-editing' | 'touch' | 'attachments' | 'save' | 'send' | 'delete'

/**
 * 内联确认条关闭后是否应把焦点归还给触发按钮。
 * 用户重新输入（touch）、附件变化、保存、发送、删除等程序性清除都不得归还，
 * 避免正在编辑的字段被抢走焦点；只有显式「继续编辑」/取消才归还。
 * @param source - 关闭确认条的原因。
 * @returns 是否应归还焦点。
 */
export function shouldRestoreConfirmFocus(source: ConfirmDismissSource): boolean {
  return source === 'keep-editing'
}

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
 * 拆分收件人输入框：支持半角/全角逗号、分号、顿号与换行，保留引号内的展示名与尖括号地址。
 * @param value - 输入框原文。
 * @returns 地址串列表（已去首尾空白、忽略空项）。
 */
export function parseRecipientTokens(value: string): string[] {
  const separators = new Set([',', ';', '，', '；', '、', '\n', '\r'])
  const tokens: string[] = []
  let current = ''
  let quoted = false
  let escaped = false
  let angle = false
  const push = (): void => {
    const token = current.trim()
    if (token !== '') tokens.push(token)
    current = ''
  }
  for (const char of value) {
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (quoted && char === '\\') {
      current += char
      escaped = true
      continue
    }
    if (char === '"') {
      quoted = !quoted
      current += char
      continue
    }
    if (!quoted) {
      if (char === '<') angle = true
      else if (char === '>') angle = false
      if (!angle && separators.has(char)) {
        push()
        continue
      }
    }
    current += char
  }
  push()
  return tokens
}

/**
 * 取一个收件人 token 里的邮箱地址部分：支持 `Name <addr>`，否则整段视为地址。
 * @param token - 拆分后的地址串。
 * @returns 纯地址文本。
 */
export function recipientAddressOf(token: string): string {
  const match = /<([^<>]*)>\s*$/.exec(token)
  return (match !== null ? match[1] : token).trim()
}

/** 收件人地址校验与宿主一致：ASCII、单个地址最长 254 字符。 */
function isRecipientEmailAddress(value: string): boolean {
  if (value.length === 0 || value.length > 254) return false
  return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(value)
}

/**
 * 收件人 token 是否包含合法邮箱地址（与宿主校验规则一致）。
 * @param token - 拆分后的地址串。
 * @returns 地址合法时为 true。
 */
export function isValidRecipientToken(token: string): boolean {
  return isRecipientEmailAddress(recipientAddressOf(token))
}

/** 发送前的收件人字段校验结果。 */
export interface ComposeRecipientValidation {
  toInvalid: boolean
  ccInvalid: boolean
  bccInvalid: boolean
  /** To / Cc / Bcc 合计至少有一个收件人。 */
  hasRecipient: boolean
  valid: boolean
}

/**
 * 发送前校验 To / Cc / Bcc：每个地址格式合法，且至少有一个收件人（与宿主一致）。
 * @param to - 收件人输入框原文。
 * @param cc - 抄送输入框原文。
 * @param bcc - 密送输入框原文。
 * @returns 各字段是否非法与整体是否可发送。
 */
export function validateComposeRecipients(to: string, cc: string, bcc: string): ComposeRecipientValidation {
  const toTokens = parseRecipientTokens(to)
  const ccTokens = parseRecipientTokens(cc)
  const bccTokens = parseRecipientTokens(bcc)
  const toInvalid = toTokens.some(token => !isValidRecipientToken(token))
  const ccInvalid = ccTokens.some(token => !isValidRecipientToken(token))
  const bccInvalid = bccTokens.some(token => !isValidRecipientToken(token))
  const hasRecipient = toTokens.length + ccTokens.length + bccTokens.length > 0
  return {
    toInvalid,
    ccInvalid,
    bccInvalid,
    hasRecipient,
    valid: !toInvalid && !ccInvalid && !bccInvalid && hasRecipient,
  }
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

/** 初始附件（草稿 / 转发带入）的预检查结果。 */
export interface InitialAttachmentsCheck {
  accepted: ComposerAttachment[]
  /** 因数量或大小上限被忽略的附件数。 */
  dropped: number
}

/**
 * 打开编辑器时预检查初始附件：超过数量 / 单个 / 总大小上限的附件会被忽略。
 * @param attachments - 初始附件。
 * @returns 保留的附件与被忽略数量。
 */
export function checkInitialAttachments(attachments: readonly ComposerAttachment[]): InitialAttachmentsCheck {
  const accepted: ComposerAttachment[] = []
  const sizes: number[] = []
  let dropped = 0
  for (const attachment of attachments) {
    if (checkAttachmentLimit(sizes, attachment.size) !== null) {
      dropped += 1
      continue
    }
    accepted.push(attachment)
    sizes.push(attachment.size)
  }
  return { accepted, dropped }
}

/**
 * 过滤草稿读取结果中属于正文内联资源的附件。
 * @param attachments - `readDraft` 返回的附件数组。
 * @param inlineIndexes - 同一条邮件 `MessageDetail.attachments` 中标记为内联的 index。
 * @returns 仅保留普通附件的数组。
 */
export function draftAttachmentsWithoutInline(
  attachments: readonly AttachmentInput[],
  inlineIndexes: Iterable<number>,
): AttachmentInput[] {
  const excluded = new Set(inlineIndexes)
  return attachments.filter((_, index) => !excluded.has(index))
}

/**
 * 把收件人字段归一成宿主地址解析器可识别的半角逗号分隔串。
 * @param value - 输入框原文。
 * @returns 归一后的地址串；空输入返回空串。
 */
export function normalizeRecipientField(value: string): string {
  return parseRecipientTokens(value).join(', ')
}

/**
 * 构造 `ComposeFields`：去掉地址与主题的首尾空白，省略空的抄送 / 密送。
 * @param form - 编辑器状态。
 * @returns 协议字段；附件即使为空也保留数组。
 */
export function buildComposeFields(form: ComposerForm): ComposeFields {
  const fields: ComposeFields = {
    to: normalizeRecipientField(form.to),
    subject: form.subject.trim(),
    text: form.text,
    attachments: form.attachments.map(composerAttachmentToInput),
    inReplyTo: form.inReplyTo,
    references: [...form.references],
  }
  const cc = normalizeRecipientField(form.cc)
  if (cc !== '') fields.cc = cc
  const bcc = normalizeRecipientField(form.bcc)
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
