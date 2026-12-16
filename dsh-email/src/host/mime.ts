/**
 * MIME 构造、解析、HTML 消毒与回复内容生成。
 *
 * - 构造：nodemailer 的 MailComposer 生成 RFC 822 原文；Bcc 只进信封、不进邮件头
 *   （草稿例外：草稿留在服务器上，需要保留 Bcc 以便再次编辑）。
 * - 解析：mailparser 解析原始 MIME；HTML 经过 sanitize-html 消毒后再交给界面放进
 *   无脚本的 sandbox iframe。cid: 内联图片转成 data: URL，外链图片保留由界面控制加载。
 * - 回复：生成 reply / replyAll / forward 的收件人、去重后的 Re:/Fwd: 主题、带原始
 *   邮件头的引用正文与 In-Reply-To / References。
 * - 附件：base64 解码、数量与体积校验、文件名清洗。
 */

import { randomUUID } from 'node:crypto'
import { simpleParser } from 'mailparser'
import type { AddressObject, Attachment, EmailAddress as ParsedEmailAddress, ParsedMail } from 'mailparser'
import MailComposer from 'nodemailer/lib/mail-composer'
import type { MailComposerOptions } from 'nodemailer/lib/mail-composer'
import addressparser from 'nodemailer/lib/addressparser'
import sanitizeHtml from 'sanitize-html'
import type {
  EmailAddress,
  MessageDetail,
  PreparedReply,
  ReplyMode,
} from '../protocol.ts'
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
  collapseWhitespace,
  isRecord,
} from '../protocol.ts'
import { EmailError } from './errors.ts'
import { formatMiB, isValidEmailAddress } from './util.ts'

// ---------------------------------------------------------------------------
// 附件
// ---------------------------------------------------------------------------

export interface NormalizedAttachment {
  filename: string
  contentType: string | undefined
  content: Buffer
}

const MIME_TOKEN = "[A-Za-z0-9!#$%&'*+.^_`|~-]+"
const MIME_CONTENT_TYPE_PATTERN = new RegExp(
  `^${MIME_TOKEN}/${MIME_TOKEN}(?:\\s*;\\s*${MIME_TOKEN}=(?:${MIME_TOKEN}|"(?:[^"\\\\]|\\\\.)*"))*$`,
)

/**
 * 清洗附件 contentType：只接受合法的 `type/subtype`（可带安全参数），
 * 含控制字符、换行或非法语法时返回 undefined，由调用方回退按文件名推断。
 */
export function sanitizeContentType(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (value === '' || value.length > 255) return undefined
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined
  return MIME_CONTENT_TYPE_PATTERN.test(value) ? value : undefined
}

/** 清洗附件文件名：去路径、控制字符与 Windows 非法字符，保留中文。 */
export function sanitizeAttachmentFilename(raw: unknown, index = 0): string {
  let name = typeof raw === 'string' ? raw : ''
  name = name.replace(/[\u0000-\u001f\u007f]/g, '')
  name = name.split(/[\\/]/).pop() ?? ''
  name = name.replace(/[<>:"|?*]/g, '_').trim()
  name = name.replace(/^\.+/, '').replace(/[. ]+$/, '')
  if (name.length > 180) {
    const dot = name.lastIndexOf('.')
    const extension = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : ''
    name = `${name.slice(0, 180 - extension.length)}${extension}`
  }
  return name || `attachment-${index + 1}`
}

/**
 * 统一的附件 base64 校验与解码：只接受标准 base64 原文（允许空白分隔），
 * 拒绝 data: 前缀、非 4 倍数长度、非法字符与错误填充。
 * tools / http 层后续可复用本函数，避免三处校验规则漂移。
 */
export function decodeAttachmentBase64(raw: unknown, filename = '附件'): Buffer {
  if (typeof raw !== 'string') throw new EmailError('INVALID_INPUT', `附件“${filename}”缺少 base64 数据`)
  if (raw.trimStart().startsWith('data:')) {
    throw new EmailError('INVALID_INPUT', `附件“${filename}”的 base64 不能带 data: 前缀`)
  }
  const data = raw.replace(/\s+/g, '')
  if (data.length === 0) return Buffer.alloc(0)
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) {
    throw new EmailError('INVALID_INPUT', `附件“${filename}”不是有效的 base64 数据`)
  }
  return Buffer.from(data, 'base64')
}

/** 校验并解码附件数组（数量、单个大小、总大小、文件名清洗）。 */
export function normalizeAttachments(input: unknown): NormalizedAttachment[] {
  if (input === undefined || input === null) return []
  if (!Array.isArray(input)) throw new EmailError('INVALID_INPUT', '附件格式不正确')
  if (input.length > MAX_ATTACHMENTS) {
    throw new EmailError('INVALID_INPUT', `附件数量不能超过 ${MAX_ATTACHMENTS} 个`)
  }
  const out: NormalizedAttachment[] = []
  let totalBytes = 0
  for (let index = 0; index < input.length; index += 1) {
    const item: unknown = input[index]
    if (!isRecord(item)) throw new EmailError('INVALID_INPUT', `第 ${index + 1} 个附件格式不正确`)
    const filename = sanitizeAttachmentFilename(item.filename, index)
    const content = decodeAttachmentBase64(item.dataBase64, filename)
    if (content.length > MAX_ATTACHMENT_BYTES) {
      throw new EmailError('INVALID_INPUT', `附件“${filename}”超过单个附件大小上限（${formatMiB(MAX_ATTACHMENT_BYTES)}）`)
    }
    totalBytes += content.length
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new EmailError('INVALID_INPUT', `附件总大小超过上限（${formatMiB(MAX_TOTAL_ATTACHMENT_BYTES)}）`)
    }
    const contentType = sanitizeContentType(item.contentType)
    out.push({ filename, contentType, content })
  }
  return out
}

export interface NormalizedComposeFields {
  to: EmailAddress[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  subject: string
  text: string
  attachments: NormalizedAttachment[]
  inReplyTo: string | null
  references: string[]
}

// ---------------------------------------------------------------------------
// 地址
// ---------------------------------------------------------------------------

function cleanDisplayName(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim() : ''
}

/** 解析写邮件 / 回复表单里的收件人字符串（逗号或分号分隔）。 */
export function parseAddressInput(value: unknown, fieldLabel: string): EmailAddress[] {
  if (value === undefined || value === null) return []
  if (typeof value !== 'string') throw new EmailError('INVALID_INPUT', `${fieldLabel}格式不正确`)
  if (/[\r\n\0]/.test(value)) {
    throw new EmailError('INVALID_INPUT', `${fieldLabel}不能包含换行或控制字符`)
  }
  const trimmed = value.trim()
  if (trimmed === '') return []
  let parsed: ReturnType<typeof addressparser>
  try {
    parsed = addressparser(trimmed, { flatten: true })
  } catch {
    throw new EmailError('INVALID_INPUT', `${fieldLabel}包含无法解析的地址`)
  }
  const out: EmailAddress[] = []
  for (const entry of parsed) {
    const address = cleanDisplayName(entry.address)
    if (!address) throw new EmailError('INVALID_INPUT', `${fieldLabel}包含无效地址`)
    if (!isValidEmailAddress(address)) {
      throw new EmailError('INVALID_INPUT', `${fieldLabel}包含无效的邮箱地址：${address}`)
    }
    out.push({ name: cleanDisplayName(entry.name), address })
  }
  if (parsed.length === 0) throw new EmailError('INVALID_INPUT', `${fieldLabel}包含无法解析的地址`)
  return out
}

/** mailparser 的地址对象转协议里的扁平地址数组（展开组）。 */
export function fromParsedAddresses(value: AddressObject | AddressObject[] | undefined): EmailAddress[] {
  const objects = value === undefined ? [] : Array.isArray(value) ? value : [value]
  const out: EmailAddress[] = []
  const walk = (list: ParsedEmailAddress[] | undefined, depth: number): void => {
    if (!list || depth > 4) return
    for (const item of list) {
      if (item.address) {
        const address = item.address.trim()
        if (address !== '') out.push({ name: cleanDisplayName(item.name), address })
      }
      if (item.group) walk(item.group, depth + 1)
    }
  }
  for (const object of objects) walk(object?.value, 0)
  return out
}

/** 格式化单个地址为 `Name <addr>`（需要时给显示名加引号）。 */
export function formatAddress(address: EmailAddress): string {
  const name = cleanDisplayName(address.name)
  if (!name) return address.address
  if (/[()<>@,;:\\".[\]]/.test(name)) {
    return `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" <${address.address}>`
  }
  return `${name} <${address.address}>`
}

export function formatAddressList(addresses: readonly EmailAddress[]): string {
  return addresses.map(formatAddress).join(', ')
}

// ---------------------------------------------------------------------------
// Message-ID / References
// ---------------------------------------------------------------------------

/** 从字符串、数组或头部值里提取规范化的 Message-ID 列表（带尖括号、去重保序）。 */
export function extractMessageIds(value: unknown): string[] {
  const chunks: string[] = []
  const push = (item: unknown, depth: number): void => {
    if (depth > 4) return
    if (typeof item === 'string') chunks.push(item)
    else if (Array.isArray(item)) {
      for (const entry of item) push(entry, depth + 1)
    }
  }
  push(value, 0)
  const joined = chunks.join(' ').trim()
  if (joined === '') return []
  const out: string[] = []
  const seen = new Set<string>()
  const add = (raw: string): void => {
    const text = raw.trim()
    if (text === '') return
    const id = text.startsWith('<') && text.endsWith('>') ? text : `<${text}>`
    if (!seen.has(id)) {
      seen.add(id)
      out.push(id)
    }
  }
  const angle = joined.match(/<[^<>\s]+>/g)
  if (angle && angle.length > 0) {
    for (const entry of angle) add(entry)
    return out
  }
  for (const token of joined.split(/[\s,]+/)) {
    if (token.includes('@')) add(token)
  }
  return out
}

/** 提取第一个 Message-ID；没有则返回 null。 */
export function normalizeMessageId(value: unknown): string | null {
  return extractMessageIds(value)[0] ?? null
}

// ---------------------------------------------------------------------------
// HTML 消毒与纯文本提取
// ---------------------------------------------------------------------------

/**
 * 内联样式值的字符白名单与危险函数黑名单。
 * - 不允许 `\`（CSS 转义）与 `:`，避免转义/协议注入；
 * - `url()` 之外，CSS 的 image-set() / cross-fade() / element() 等函数也能引用图片或元素，
 *   即使这些属性本身不常与 url() 搭配，也一并拒绝，确保样式层不新增外部资源请求面；
 * - 位置类属性（position / top / left / z-index 等）不在 STYLE_PROPERTIES 中，避免元素互相覆盖。
 */
const SAFE_STYLE_VALUE = /^(?![\s\S]*(?:\/\*|url\s*\(|expression\s*\(|@import|javascript:|behavior\s*:|-moz-binding|(?:-webkit-|-moz-|-ms-)?(?:image-set|cross-fade|element|image|image-rect|canvas|paint|src)\s*\())[A-Za-z0-9#%(),.\s'"+\-*/_!]{1,180}$/i

const STYLE_PROPERTIES = [
  'color',
  'background-color',
  'font-family',
  'font-size',
  'font-style',
  'font-weight',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-decoration',
  'text-transform',
  'text-indent',
  'white-space',
  'word-break',
  'word-wrap',
  'overflow-wrap',
  'vertical-align',
  'display',
  // Flex 布局：Projex / 云效通知邮件的标题栏、事件说明与表格都依赖 flex 排布。
  'flex',
  'flex-basis',
  'flex-direction',
  'flex-flow',
  'flex-grow',
  'flex-shrink',
  'flex-wrap',
  'order',
  'align-content',
  'align-items',
  'align-self',
  'justify-content',
  'justify-items',
  'justify-self',
  'gap',
  'row-gap',
  'column-gap',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-color',
  'border-style',
  'border-width',
  'border-radius',
  'border-top-left-radius',
  'border-top-right-radius',
  'border-bottom-left-radius',
  'border-bottom-right-radius',
  'border-collapse',
  'border-spacing',
  'width',
  'min-width',
  'max-width',
  'height',
  'min-height',
  'max-height',
  'float',
  'clear',
  'table-layout',
  'list-style-type',
  'direction',
  'overflow',
  'overflow-x',
  'overflow-y',
  'text-overflow',
  'box-sizing',
  // 背景简写只保留颜色/位置/渐变等无外部引用的值（url() 等已被 SAFE_STYLE_VALUE 拒绝）。
  'background',
]

const ALLOWED_STYLES: Record<string, Record<string, RegExp[]>> = (() => {
  const map: Record<string, RegExp[]> = {}
  for (const property of STYLE_PROPERTIES) map[property] = [SAFE_STYLE_VALUE]
  return { '*': map }
})()

const ALLOWED_TAGS = [
  'a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br', 'caption', 'center',
  'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure',
  'font', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main',
  'mark', 'nav', 'ol', 'p', 'pre', 'q', 's', 'section', 'small', 'span', 'strike', 'strong', 'sub', 'summary',
  'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul', 'wbr',
]

const ALLOWED_ATTRIBUTES: sanitizeHtml.IOptions['allowedAttributes'] = {
  '*': ['style', 'class', 'dir', 'lang', 'title', 'align', 'valign', 'width', 'height', 'bgcolor', 'color', 'face', 'size', 'border', 'cellpadding', 'cellspacing', 'colspan', 'rowspan', 'nowrap'],
  a: ['href', 'name', 'target', 'rel', 'title', 'style'],
  img: ['src', 'alt', 'width', 'height', 'title', 'style', 'border'],
  table: ['width', 'height', 'border', 'cellpadding', 'cellspacing', 'bgcolor', 'align', 'summary'],
  td: ['width', 'height', 'colspan', 'rowspan', 'align', 'valign', 'bgcolor', 'nowrap'],
  th: ['width', 'height', 'colspan', 'rowspan', 'align', 'valign', 'bgcolor', 'nowrap'],
  font: ['color', 'face', 'size'],
}

const NON_TEXT_TAGS = ['script', 'style', 'textarea', 'option', 'noscript', 'iframe', 'object', 'embed', 'template', 'svg', 'math', 'head', 'title', 'meta', 'link', 'base', 'form', 'input', 'button', 'select']

/** 把 `<img src="cid:...">` 指向的内联图片换成 data: URL。 */
function inlineCidImages(html: string, attachments: readonly ParsedAttachment[]): string {
  const map = new Map<string, string>()
  for (const attachment of attachments) {
    if (!attachment.cid) continue
    if (!/^image\//i.test(attachment.contentType)) continue
    const key = attachment.cid.replace(/^<+/, '').replace(/>+$/, '')
    const dataUrl = `data:${attachment.contentType};base64,${attachment.content.toString('base64')}`
    map.set(key, dataUrl)
    try {
      map.set(decodeURIComponent(key), dataUrl)
    } catch {
      // 不是合法的百分号编码就忽略，按原样匹配。
    }
  }
  if (map.size === 0) return html
  let out = html.replace(
    /(<img\b[^>]*?\bsrc\s*=\s*)(["'])cid:([^"']+)\2/gi,
    (match, prefix: string, quote: string, cid: string) => {
      const raw = cid.trim()
      let decoded = raw
      try {
        decoded = decodeURIComponent(raw)
      } catch {
        // 保持原样。
      }
      const dataUrl = map.get(raw) ?? map.get(decoded)
      return dataUrl ? `${prefix}${quote}${dataUrl}${quote}` : match
    },
  )
  out = out.replace(/(<img\b[^>]*?\bsrc\s*=\s*)(cid:[^\s>]+)/gi, (match, prefix: string, cid: string) => {
    const raw = cid.slice(4).trim()
    const dataUrl = map.get(raw)
    return dataUrl ? `${prefix}${dataUrl}` : match
  })
  return out
}

/**
 * 消毒邮件 HTML：
 * - 去掉 script / style / iframe 等标签与全部事件属性；
 * - 只允许 http / https / mailto / tel 链接；图片额外允许 data:（cid 内联图）；
 * - `<a>` 统一加上 `target="_blank" rel="noopener noreferrer"`；
 * - 内联 style 只保留安全的排版属性，禁止 url() / expression()。
 */
export function sanitizeMailHtml(html: string, attachments: readonly ParsedAttachment[] = []): string {
  if (typeof html !== 'string' || html === '') return ''
  const withInline = inlineCidImages(html, attachments)
  return sanitizeHtml(withInline, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: ALLOWED_ATTRIBUTES,
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    allowedSchemesByTag: { img: ['http', 'https', 'data'] },
    allowedSchemesAppliedToAttributes: ['href', 'src', 'cite'],
    allowProtocolRelative: false,
    allowedStyles: ALLOWED_STYLES,
    nonTextTags: NON_TEXT_TAGS,
    disallowedTagsMode: 'discard',
    transformTags: {
      a: (_tagName, attribs) => {
        const next: Record<string, string> = { ...attribs }
        const href = typeof attribs.href === 'string' ? attribs.href.trim() : ''
        const safe = /^(?:https?:\/\/|mailto:|tel:)/i.test(href)
        if (safe) next.href = href
        else delete next.href
        next.target = '_blank'
        next.rel = 'noopener noreferrer'
        return { tagName: 'a', attribs: next }
      },
      img: (_tagName, attribs) => {
        const next: Record<string, string> = { ...attribs }
        const src = typeof attribs.src === 'string' ? attribs.src.trim() : ''
        if (!/^(?:https?:\/\/|data:image\/)/i.test(src)) delete next.src
        else next.src = src
        return { tagName: 'img', attribs: next }
      },
    },
  })
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  copy: '©',
  reg: '®',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  middot: '·',
  times: '×',
  laquo: '«',
  raquo: '»',
  yen: '¥',
  euro: '€',
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match
    }
    const named = NAMED_ENTITIES[entity.toLowerCase()]
    return named ?? match
  })
}

/** 从 HTML 提取可读纯文本（正文 text 缺失时使用，也用于无正文搜索的降级路径）。 */
export function htmlToPlainText(html: string): string {
  if (typeof html !== 'string' || html === '') return ''
  const safe = sanitizeHtml(html, {
    allowedTags: ['br', 'p', 'div', 'li', 'ul', 'ol', 'tr', 'td', 'th', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'hr', 'a'],
    allowedAttributes: { a: ['href'] },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    allowProtocolRelative: false,
    nonTextTags: NON_TEXT_TAGS,
    disallowedTagsMode: 'discard',
  })
  let text = safe
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre|table|ul|ol|section|article|header|footer)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<hr[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
  text = decodeHtmlEntities(text)
  return text
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ---------------------------------------------------------------------------
// 解析
// ---------------------------------------------------------------------------

export interface ParsedAttachment {
  index: number
  filename: string
  contentType: string
  size: number
  inline: boolean
  content: Buffer
  cid: string | null
}

export interface ParsedMailContent {
  subject: string
  from: EmailAddress[]
  to: EmailAddress[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  replyTo: EmailAddress[]
  date: string | null
  messageId: string | null
  inReplyTo: string | null
  references: string[]
  text: string
  html: string | null
  attachments: ParsedAttachment[]
}

function attachmentIsInline(
  attachment: Attachment,
  cid: string | null,
  referencedCids: ReadonlySet<string>,
): boolean {
  const disposition = typeof attachment.contentDisposition === 'string' ? attachment.contentDisposition.toLowerCase() : ''
  if (disposition === 'inline') return true
  if (attachment.related === true) return true
  if (cid !== null && cid !== '') {
    if (referencedCids.has(cid)) return true
    try {
      if (referencedCids.has(decodeURIComponent(cid))) return true
    } catch {
      // cid 不是合法百分号编码时按原样比较。
    }
  }
  return false
}

function toParsedAttachments(
  attachments: readonly Attachment[],
  referencedCids: ReadonlySet<string>,
): ParsedAttachment[] {
  return attachments.map((attachment, index) => {
    const content = Buffer.isBuffer(attachment.content) ? attachment.content : Buffer.from(attachment.content ?? '')
    const rawCid = attachment.cid ?? attachment.contentId
    const cid = typeof rawCid === 'string' ? rawCid.replace(/^<+/, '').replace(/>+$/, '') : null
    return {
      index,
      filename: sanitizeAttachmentFilename(attachment.filename, index),
      contentType: sanitizeContentType(attachment.contentType) ?? 'application/octet-stream',
      size: typeof attachment.size === 'number' ? attachment.size : content.length,
      inline: attachmentIsInline(attachment, cid, referencedCids),
      content,
      cid: cid && cid !== '' ? cid : null,
    }
  })
}

/** 收集 HTML 里 `cid:` 引用的内联资源 ID（原样与百分号解码两种形式）。 */
function collectCidReferences(html: string): Set<string> {
  const refs = new Set<string>()
  if (typeof html !== 'string' || html === '') return refs
  const pattern = /\bcid:([^"'\s<>)]+)/gi
  let match: RegExpExecArray | null
  while ((match = pattern.exec(html)) !== null) {
    const raw = match[1].trim()
    if (raw === '') continue
    refs.add(raw)
    try {
      refs.add(decodeURIComponent(raw))
    } catch {
      // 保持原样。
    }
  }
  return refs
}

/** 把 mailparser 的解析结果转成宿主内部结构（HTML 消毒、cid 内联、正文回退）。 */
export function parsedMailToContent(parsed: ParsedMail): ParsedMailContent {
  const rawHtml = typeof parsed.html === 'string' ? parsed.html : ''
  const attachments = toParsedAttachments(parsed.attachments ?? [], collectCidReferences(rawHtml))
  const html = rawHtml !== '' ? sanitizeMailHtml(rawHtml, attachments) : null
  let text = typeof parsed.text === 'string' ? parsed.text.replace(/\r\n?/g, '\n') : ''
  if (text.trim() === '' && rawHtml !== '') text = htmlToPlainText(rawHtml)
  let date: string | null = null
  if (parsed.date instanceof Date && !Number.isNaN(parsed.date.getTime())) {
    // mailparser 在没有 Date 头时也可能给出当前时间的 Date；只在头部确实存在时采用。
    if (parsed.headers.has('date')) date = parsed.date.toISOString()
  }
  return {
    subject: typeof parsed.subject === 'string' ? parsed.subject : '',
    from: fromParsedAddresses(parsed.from),
    to: fromParsedAddresses(parsed.to),
    cc: fromParsedAddresses(parsed.cc),
    bcc: fromParsedAddresses(parsed.bcc),
    replyTo: fromParsedAddresses(parsed.replyTo),
    date,
    messageId: normalizeMessageId(parsed.messageId),
    inReplyTo: normalizeMessageId(parsed.inReplyTo),
    references: extractMessageIds(parsed.references),
    text,
    html,
    attachments,
  }
}

/** 解析原始 MIME；`keepCidLinks` 让 cid 内联由我们自己的消毒函数处理，便于控制。 */
export async function parseRawMail(raw: Buffer | string): Promise<ParsedMailContent> {
  const parsed = await simpleParser(raw, { keepCidLinks: true })
  return parsedMailToContent(parsed)
}

// ---------------------------------------------------------------------------
// 构造
// ---------------------------------------------------------------------------

export interface BuildMimeInput {
  account: { address: string; displayName: string }
  to: EmailAddress[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  subject: string
  text: string
  attachments: NormalizedAttachment[]
  inReplyTo?: string | null
  references?: string[]
  messageId?: string
  date?: Date
  /** 草稿保存时保留 Bcc 邮件头；发送时保持 false，让 Bcc 只出现在 SMTP 信封里。 */
  keepBcc?: boolean
}

export interface BuiltMime {
  raw: Buffer
  messageId: string
  envelope: { from: string; to: string[] }
}

function generateMessageId(address: string): string {
  const at = address.lastIndexOf('@')
  const domain = (at >= 0 ? address.slice(at + 1) : 'dsh-email.local').toLowerCase().replace(/[^a-z0-9.-]/g, '') || 'dsh-email.local'
  return `<${randomUUID()}@${domain}>`
}

function addressObjects(addresses: readonly EmailAddress[]): Array<{ name: string; address: string }> {
  return addresses.map(address => ({ name: address.name, address: address.address }))
}

/** 生成 RFC 822 原文与 SMTP 信封。 */
export async function buildMimeMessage(input: BuildMimeInput): Promise<BuiltMime> {
  const messageId = normalizeMessageId(input.messageId) ?? generateMessageId(input.account.address)
  const mail: MailComposerOptions = {
    from: input.account.displayName
      ? { name: input.account.displayName, address: input.account.address }
      : input.account.address,
    subject: input.subject,
    text: input.text,
    date: input.date ?? new Date(),
    messageId,
    newline: '\r\n',
  }
  if (input.to.length > 0) mail.to = addressObjects(input.to)
  if (input.cc.length > 0) mail.cc = addressObjects(input.cc)
  if (input.bcc.length > 0) mail.bcc = addressObjects(input.bcc)
  if (input.attachments.length > 0) {
    mail.attachments = input.attachments.map(attachment => {
      const contentType = sanitizeContentType(attachment.contentType)
      return {
        filename: attachment.filename,
        content: attachment.content,
        ...(contentType ? { contentType } : {}),
      }
    })
  }
  const inReplyTo = normalizeMessageId(input.inReplyTo)
  if (inReplyTo) mail.inReplyTo = inReplyTo
  const references = extractMessageIds(input.references)
  if (references.length > 0) mail.references = references

  const composer = new MailComposer(mail)
  const node = composer.compile()
  if (input.keepBcc === true) node.keepBcc = true
  const rawEnvelope = node.getEnvelope()
  const raw = await node.build()
  const from = typeof rawEnvelope.from === 'string' && rawEnvelope.from !== '' ? rawEnvelope.from : input.account.address
  const to = Array.isArray(rawEnvelope.to) ? rawEnvelope.to.filter((value): value is string => typeof value === 'string' && value !== '') : []
  return { raw, messageId, envelope: { from, to } }
}

// ---------------------------------------------------------------------------
// 回复 / 转发
// ---------------------------------------------------------------------------

function formatQuoteDate(iso: string | null, english: boolean): string {
  if (!iso) return english ? 'Unknown time' : '未知时间'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return english ? 'Unknown time' : '未知时间'
  // 统一按北京时间展示，避免文案随运行环境时区漂移。
  const shifted = new Date(date.getTime() + 8 * 60 * 60 * 1000)
  return shifted.toISOString().slice(0, 16).replace('T', ' ')
}

function quoteBodyLines(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  if (normalized.trim() === '') return '>'
  return normalized
    .split('\n')
    .map(line => (line === '' ? '>' : `> ${line}`))
    .join('\n')
}

function buildQuote(message: MessageDetail, mode: ReplyMode, locale: 'zh' | 'en'): string {
  const english = locale === 'en'
  const from = formatAddressList(message.from) || (english ? '(unknown sender)' : '（未知发件人）')
  const to = formatAddressList(message.to)
  const cc = formatAddressList(message.cc)
  const date = formatQuoteDate(message.date, english)
  const subject = collapseWhitespace(message.subject) || (english ? '(no subject)' : '（无主题）')
  const title = mode === 'forward'
    ? (english ? '---------- Forwarded message ----------' : '------------------ 转发邮件 ------------------')
    : (english ? '-----Original Message-----' : '------------------ 原始邮件 ------------------')
  const lines: string[] = [title]
  if (english) {
    lines.push(`From: ${from}`, `Date: ${date}`, `To: ${to}`)
    if (cc) lines.push(`Cc: ${cc}`)
    lines.push(`Subject: ${subject}`)
  } else {
    lines.push(`发件人: ${from}`, `发送时间: ${date}`, `收件人: ${to}`)
    if (cc) lines.push(`抄送: ${cc}`)
    lines.push(`主题: ${subject}`)
  }
  lines.push('', quoteBodyLines(message.text))
  return lines.join('\n')
}

function replySubject(subject: string, mode: ReplyMode): string {
  const base = collapseWhitespace(subject)
  if (mode === 'forward') {
    if (/^(fwd?|转发)\s*[:：]/i.test(base)) return base
    return base === '' ? 'Fwd:' : `Fwd: ${base}`
  }
  if (/^(re|回复)\s*[:：]/i.test(base)) return base
  return base === '' ? 'Re:' : `Re: ${base}`
}

function uniqueAddresses(addresses: readonly EmailAddress[], excluded: ReadonlySet<string>): EmailAddress[] {
  const seen = new Set(excluded)
  const out: EmailAddress[] = []
  for (const address of addresses) {
    const key = address.address.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(address)
  }
  return out
}

export interface BuildReplyInput {
  message: MessageDetail
  mode: ReplyMode
  locale?: 'zh' | 'en' | undefined
  accountAddress?: string | undefined
  userText?: string | undefined
}

/** 根据原邮件生成回复 / 全部回复 / 转发的预填内容（`text` 已含引用原文）。 */
export function buildPreparedReply(input: BuildReplyInput): PreparedReply {
  const { message, mode } = input
  const locale: 'zh' | 'en' = input.locale === 'en' ? 'en' : 'zh'
  const self = (input.accountAddress ?? '').trim().toLowerCase()
  const isForward = mode === 'forward'
  let to: EmailAddress[] = []
  let cc: EmailAddress[] = []
  if (!isForward) {
    const primary = message.replyTo[0] ?? message.from[0] ?? null
    if (primary) to = [primary]
    if (mode === 'replyAll') {
      const excluded = new Set<string>()
      if (primary) excluded.add(primary.address.toLowerCase())
      if (self) excluded.add(self)
      cc = uniqueAddresses([...message.replyTo, ...message.from, ...message.to, ...message.cc], excluded)
    }
  }
  const subject = replySubject(message.subject, mode)
  const inReplyTo = isForward ? null : message.messageId
  const references = isForward
    ? []
    : extractMessageIds([...message.references, ...(message.messageId ? [message.messageId] : [])])
  const quote = buildQuote(message, mode, locale)
  const userText = typeof input.userText === 'string' ? input.userText.replace(/\r\n?/g, '\n') : ''
  const text = userText.trim() !== '' ? `${userText.replace(/\s+$/, '')}\n\n${quote}` : quote
  return {
    to: formatAddressList(to),
    cc: formatAddressList(cc),
    bcc: '',
    subject,
    text,
    attachments: [],
    inReplyTo,
    references,
    source: { folder: message.folder, uid: message.uid, messageId: message.messageId },
  }
}

/**
 * 整理写邮件字段：解析地址、校验附件、规范化引用头。
 * 草稿允许没有收件人，发送时由调用方另行要求至少一个收件人。
 */
export function normalizeComposeFields(input: {
  to?: unknown
  cc?: unknown
  bcc?: unknown
  subject?: unknown
  text?: unknown
  attachments?: unknown
  inReplyTo?: unknown
  references?: unknown
}): NormalizedComposeFields {
  const to = parseAddressInput(input.to, '收件人')
  const cc = parseAddressInput(input.cc, '抄送')
  const bcc = parseAddressInput(input.bcc, '密送')
  const attachments = normalizeAttachments(input.attachments)
  const subject = typeof input.subject === 'string' ? input.subject.trim() : ''
  const text = typeof input.text === 'string' ? input.text : ''
  const inReplyTo = normalizeMessageId(input.inReplyTo)
  const references = extractMessageIds(input.references)
  return { to, cc, bcc, subject, text, attachments, inReplyTo, references }
}
