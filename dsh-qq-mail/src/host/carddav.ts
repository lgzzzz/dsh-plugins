/**
 * QQ 邮箱 CardDAV 适配层：只读发现、地址簿读取与 vCard 增删改的底层实现。
 *
 * 端点固定为 `https://dav.qq.com/card/`，只用 HTTPS + Basic Auth（账号 = QQ 邮箱地址，
 * 密码 = 16 位授权码）。安全约束：
 * - 禁止跨源重定向：fetch 用 `redirect: 'manual'`，任何 3xx 都直接报错，不跟随也不转发授权头；
 * - 服务端返回的所有 href 都必须解析为同源（仅 https://dav.qq.com）且落在发现的地址簿范围内；
 *   multiget / GET / PUT / DELETE 只使用校验后的站内路径，杜绝 SSRF 与路径穿越；
 * - 超时（默认 15s）、外部取消信号与响应体上限（默认 4 MiB）；
 * - 自实现严格 XML 解析：拒绝 DTD / 实体声明 / 未知实体，限制嵌套深度与元素数量，
 *   只解码预定义实体与合法数字字符引用，防 XXE、实体膨胀与深层嵌套攻击；
 * - vCard 输入统一转义，单行字段禁止 CR/LF/控制字符（由 ContactService 校验），
 *   未知属性在更新时保留（只替换受管字段）；
 * - 错误消息只含状态/通用说明，不含授权码、联系人内容或响应体。
 *
 * 真实 QQ 探测结论（只读）：
 * - 发现链：`/card/` → current-user-principal `/card/<enc-email>` → addressbook-home-set `/card/`
 *   → Depth:1 的地址簿集合 `/card/addressbook/`（实际联系人）与 `/card/<email>`（principal 自身，空）；
 * - `addressbook-query` REPORT 返回 404；`addressbook-multiget` REPORT 可用且返回 getetag + address-data；
 * - QQ 的 `GET/HEAD` 单条联系人资源返回 404，所以单条读取以 multiget 优先、GET 仅作为标准服务器回退；
 * - 现有联系人全部是 vCard 3.0，带 `itemN.X-ABLabel` 分组标签；ETag 为不带引号的 10 位十六进制，
 *   并且 106 个联系人只共享 8 个 ETag（很粗，不能当作强版本标识）。
 */

import { randomUUID } from 'node:crypto'
import { EmailError, messageOf } from './errors.ts'
import { sanitizeErrorText } from './util.ts'

/** QQ 邮箱 CardDAV 的固定源。 */
export const QQ_CARDDAV_ORIGIN = 'https://dav.qq.com'
/** QQ 邮箱 CardDAV 的固定基础路径。 */
export const QQ_CARDDAV_BASE_PATH = '/card/'
/** 请求超时默认值（毫秒）。 */
export const CARDDAV_DEFAULT_TIMEOUT_MS = 15_000
/** 单次响应体上限（字节）。 */
export const CARDDAV_DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
/** 单张 vCard 上限（字节）。 */
export const CARDDAV_DEFAULT_MAX_VCARD_BYTES = 512 * 1024
/** XML 最大嵌套深度与元素数量上限。 */
export const CARDDAV_DEFAULT_MAX_XML_DEPTH = 48
export const CARDDAV_DEFAULT_MAX_XML_ELEMENTS = 100_000
/** ETag 最大字节数与允许的字符限制（禁止控制字符 / CRLF，避免请求头注入）。 */
export const MAX_ETAG_BYTES = 1_024

/** ETag 是否可用于 If-Match：非空、≤ 1024 字节、不含控制字符 / CRLF。 */
export function isValidEtag(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (/[\u0000-\u001f\u007f]/.test(value)) return false
  return Buffer.byteLength(value, 'utf8') <= MAX_ETAG_BYTES
}

/** 联系人业务错误辅助：CardDAV 上游不可用（502）。 */
export function contactsUnavailable(message: string): EmailError {
  return new EmailError('CONTACTS_UNAVAILABLE', message, 502)
}

/** 联系人不存在（404）。 */
export function contactNotFound(): EmailError {
  return new EmailError('CONTACT_NOT_FOUND', '找不到该联系人', 404)
}

/** 联系人版本冲突（409）。 */
export function contactConflict(message: string = '联系人已被其它地方修改，请刷新后重试'): EmailError {
  return new EmailError('CONTACT_CONFLICT', message, 409)
}

/* ------------------------------------------------------------------ XML 严格解析 */

/** XML 解析错误（内部使用；对外统一转成不含细节的 CONTACTS_UNAVAILABLE）。 */
export class XmlParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'XmlParseError'
  }
}

export interface XmlElement {
  /** 原始限定名（含前缀）。 */
  name: string
  /** 去掉前缀后的本地名（保留原始大小写）。 */
  local: string
  attrs: Record<string, string>
  children: XmlElement[]
  /** 直接文本内容（已解码实体，不含子元素文本）。 */
  text: string
}

export interface XmlParseOptions {
  maxDepth?: number
  maxElements?: number
}

function isXmlName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(name)
}

function localNameOf(name: string): string {
  const index = name.lastIndexOf(':')
  return index === -1 ? name : name.slice(index + 1)
}

function decodeXmlEntities(text: string): string {
  let out = ''
  let pos = 0
  while (pos < text.length) {
    const amp = text.indexOf('&', pos)
    if (amp < 0) {
      out += text.slice(pos)
      break
    }
    out += text.slice(pos, amp)
    const semicolon = text.indexOf(';', amp + 1)
    if (semicolon < 0 || semicolon - amp > 16) throw new XmlParseError('bad entity')
    const entity = text.slice(amp + 1, semicolon)
    if (entity === 'amp') out += '&'
    else if (entity === 'lt') out += '<'
    else if (entity === 'gt') out += '>'
    else if (entity === 'quot') out += '"'
    else if (entity === 'apos') out += "'"
    else if (entity.startsWith('#x') || entity.startsWith('#X')) {
      if (!/^#[xX][0-9A-Fa-f]{1,6}$/.test(entity)) throw new XmlParseError('bad char ref')
      const code = Number.parseInt(entity.slice(2), 16)
      out += xmlCodePoint(code)
    } else if (entity.startsWith('#')) {
      if (!/^#[0-9]{1,7}$/.test(entity)) throw new XmlParseError('bad char ref')
      const code = Number.parseInt(entity.slice(1), 10)
      out += xmlCodePoint(code)
    } else {
      // 不展开自定义实体，直接拒绝（防实体膨胀 / XXE）。
      throw new XmlParseError('unknown entity')
    }
    pos = semicolon + 1
  }
  return out
}

function xmlCodePoint(code: number): string {
  if (!Number.isInteger(code)) throw new XmlParseError('bad code point')
  // XML 1.0 合法字符范围（允许 CR/LF/TAB；QQ 在 address-data 里用 &#x0D;&#x0A; 表示换行）。
  const valid = code === 0x09 || code === 0x0a || code === 0x0d
    || (code >= 0x20 && code <= 0xd7ff)
    || (code >= 0xe000 && code <= 0xfffd)
    || (code >= 0x10000 && code <= 0x10ffff)
  if (!valid) throw new XmlParseError('bad code point')
  return String.fromCodePoint(code)
}

function parseOpenTag(body: string): { name: string; attrs: Record<string, string> } {
  let pos = 0
  const len = body.length
  const skipSpace = (): void => {
    while (pos < len && /\s/.test(body[pos] ?? '')) pos += 1
  }
  skipSpace()
  const nameStart = pos
  while (pos < len && !/[\s/]/.test(body[pos] ?? '')) pos += 1
  const name = body.slice(nameStart, pos)
  if (!isXmlName(name)) throw new XmlParseError('bad tag name')
  const attrs: Record<string, string> = {}
  for (;;) {
    skipSpace()
    if (pos >= len) break
    const attrStart = pos
    while (pos < len && !/[\s=/]/.test(body[pos] ?? '')) pos += 1
    const attrName = body.slice(attrStart, pos)
    if (!isXmlName(attrName)) throw new XmlParseError('bad attr name')
    skipSpace()
    if (body[pos] !== '=') throw new XmlParseError('bad attr')
    pos += 1
    skipSpace()
    const quote = body[pos]
    if (quote !== '"' && quote !== "'") throw new XmlParseError('unquoted attr')
    pos += 1
    const valueStart = pos
    while (pos < len && body[pos] !== quote) {
      if (body[pos] === '<') throw new XmlParseError('bad attr value')
      pos += 1
    }
    if (pos >= len) throw new XmlParseError('unterminated attr')
    const rawValue = body.slice(valueStart, pos)
    pos += 1
    if (Object.hasOwn(attrs, attrName)) throw new XmlParseError('duplicate attr')
    attrs[attrName] = decodeXmlEntities(rawValue)
  }
  return { name, attrs }
}

/**
 * 严格解析 XML 文本。拒绝 DTD / 实体声明 / 未知实体 / 不匹配标签 / 多根元素；
 * 限制嵌套深度与元素总数。
 */
export function parseXmlStrict(source: string, options: XmlParseOptions = {}): XmlElement {
  if (typeof source !== 'string') throw new XmlParseError('invalid xml')
  const maxDepth = options.maxDepth ?? CARDDAV_DEFAULT_MAX_XML_DEPTH
  const maxElements = options.maxElements ?? CARDDAV_DEFAULT_MAX_XML_ELEMENTS
  const len = source.length
  let pos = 0
  let elements = 0
  let root: XmlElement | null = null
  const stack: XmlElement[] = []

  const appendText = (raw: string): void => {
    if (raw === '') return
    const decoded = decodeXmlEntities(raw)
    if (stack.length > 0) {
      stack[stack.length - 1]!.text += decoded
    } else if (decoded.trim() !== '') {
      throw new XmlParseError('text outside root')
    }
  }

  while (pos < len) {
    const lt = source.indexOf('<', pos)
    if (lt < 0) {
      appendText(source.slice(pos))
      break
    }
    if (lt > pos) appendText(source.slice(pos, lt))
    pos = lt
    if (source.startsWith('<!--', pos)) {
      const end = source.indexOf('-->', pos + 4)
      if (end < 0) throw new XmlParseError('unterminated comment')
      pos = end + 3
      continue
    }
    if (source.startsWith('<![CDATA[', pos)) {
      const end = source.indexOf(']]>', pos + 9)
      if (end < 0) throw new XmlParseError('unterminated cdata')
      const raw = source.slice(pos + 9, end)
      if (stack.length > 0) stack[stack.length - 1]!.text += raw
      else if (raw.trim() !== '') throw new XmlParseError('cdata outside root')
      pos = end + 3
      continue
    }
    if (source.startsWith('<?', pos)) {
      const end = source.indexOf('?>', pos + 2)
      if (end < 0) throw new XmlParseError('unterminated pi')
      pos = end + 2
      continue
    }
    if (source.startsWith('<!', pos)) {
      // DOCTYPE / ENTITY / ELEMENT / ATTLIST / NOTATION 一律拒绝。
      throw new XmlParseError('dtd not allowed')
    }

    // 找标签结束的 '>'，跳过引号内的内容。
    let cursor = pos + 1
    let quote: string | null = null
    while (cursor < len) {
      const ch = source[cursor]!
      if (quote !== null) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      } else if (ch === '<') {
        throw new XmlParseError('bad tag')
      }
      cursor += 1
    }
    if (cursor >= len) throw new XmlParseError('unterminated tag')
    const raw = source.slice(pos + 1, cursor).trim()
    pos = cursor + 1
    if (raw === '') throw new XmlParseError('empty tag')

    if (raw.startsWith('/')) {
      const name = raw.slice(1).trim()
      if (!isXmlName(name)) throw new XmlParseError('bad closing tag')
      const open = stack.pop()
      if (open === undefined || open.name !== name) throw new XmlParseError('mismatched closing tag')
      if (stack.length === 0) {
        if (root !== null) throw new XmlParseError('multiple roots')
        root = open
      }
      continue
    }

    let body = raw
    let selfClosing = false
    if (body.endsWith('/')) {
      selfClosing = true
      body = body.slice(0, -1).trimEnd()
    }
    const parsed = parseOpenTag(body)
    elements += 1
    if (elements > maxElements) throw new XmlParseError('too many elements')
    const element: XmlElement = {
      name: parsed.name,
      local: localNameOf(parsed.name),
      attrs: parsed.attrs,
      children: [],
      text: '',
    }
    if (stack.length === 0) {
      if (root !== null) throw new XmlParseError('multiple roots')
    } else {
      stack[stack.length - 1]!.children.push(element)
    }
    if (selfClosing) {
      if (stack.length === 0) root = element
    } else {
      if (stack.length + 1 > maxDepth) throw new XmlParseError('xml too deep')
      stack.push(element)
    }
  }
  if (stack.length > 0) throw new XmlParseError('unclosed element')
  if (root === null) throw new XmlParseError('no root')
  return root
}

function childElements(element: XmlElement, local: string): XmlElement[] {
  const needle = local.toLowerCase()
  return element.children.filter(child => child.local.toLowerCase() === needle)
}

function firstChild(element: XmlElement | undefined, local: string): XmlElement | undefined {
  if (element === undefined) return undefined
  return childElements(element, local)[0]
}

/* ------------------------------------------------------------------ vCard 解析 / 序列化 */

/** 联系人的可编辑字段（不含 id / etag）。 */
export interface ContactFields {
  name: string
  firstName: string
  lastName: string
  emails: string[]
  phones: string[]
  company: string
  title: string
  note: string
  birthday: string
}

/** 部分更新补丁：`undefined` 表示不改，空串 / 空数组表示清空。 */
export interface ContactFieldPatch {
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

/** vCard 解析错误。 */
export class VCardParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'VCardParseError'
  }
}

interface VCardLine {
  /** 展开折行后的逻辑行原文（保留未知属性用）。 */
  raw: string
  group: string | null
  /** 大写属性名（去掉 group 前缀）。 */
  name: string
  value: string
}

export interface VCardDocument {
  version: string
  lines: VCardLine[]
  fields: ContactFields
}

/** 是否是可安全放入 id / URL 的单段联系人资源名（QQ 为 `<uuid>.vcf`）。 */
export function isSafeCardRelativePath(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > 255) return false
  if (value === '.' || value === '..') return false
  return /^[A-Za-z0-9][A-Za-z0-9._~-]*$/.test(value)
}

/** 解析 vCard 文本；支持 3.0 并兼容读取 4.0。 */
export function parseVCard(raw: string, options: { maxBytes?: number } = {}): VCardDocument {
  if (typeof raw !== 'string') throw new VCardParseError('vcard must be text')
  const maxBytes = options.maxBytes ?? CARDDAV_DEFAULT_MAX_VCARD_BYTES
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) throw new VCardParseError('vcard too large')
  if (raw.includes('\u0000')) throw new VCardParseError('vcard has nul')
  const withoutBom = raw.startsWith('\uFEFF') ? raw.slice(1) : raw
  const physical = withoutBom.split(/\r\n|\n|\r/)
  const logical: string[] = []
  for (const line of physical) {
    if (line === '') continue
    if (line.startsWith(' ') || line.startsWith('\t')) {
      if (logical.length === 0) throw new VCardParseError('orphan folded line')
      logical[logical.length - 1] += line.slice(1)
      continue
    }
    if (line.trim() === '') continue
    logical.push(line)
  }
  if (logical.length < 3) throw new VCardParseError('vcard too short')
  if (logical[0]!.toUpperCase() !== 'BEGIN:VCARD' || logical[logical.length - 1]!.toUpperCase() !== 'END:VCARD') {
    throw new VCardParseError('vcard boundary missing')
  }
  if (logical.length > 10_000) throw new VCardParseError('vcard too many lines')

  const parsedLines: VCardLine[] = []
  for (let i = 1; i < logical.length - 1; i += 1) {
    const line = logical[i]!
    const upper = line.toUpperCase()
    if (upper === 'BEGIN:VCARD' || upper === 'END:VCARD') throw new VCardParseError('nested vcard')
    const colon = findPropertyColon(line)
    if (colon < 0) throw new VCardParseError('malformed property line')
    const head = line.slice(0, colon)
    const value = line.slice(colon + 1)
    const parts = splitUnquoted(head, ';')
    const spec = parts[0] ?? ''
    let group: string | null = null
    let name = spec
    const dot = spec.indexOf('.')
    if (dot >= 0) {
      group = spec.slice(0, dot)
      name = spec.slice(dot + 1)
      if (group === '' || !/^[A-Za-z0-9-]+$/.test(group)) throw new VCardParseError('bad group')
    }
    if (!/^[A-Za-z0-9-]+$/.test(name)) throw new VCardParseError('bad property name')
    parsedLines.push({ raw: line, group, name: name.toUpperCase(), value })
  }

  const versionLine = parsedLines.find(line => line.group === null && line.name === 'VERSION')
  const version = versionLine?.value.trim() ?? ''
  if (version !== '3.0' && version !== '4.0') throw new VCardParseError('unsupported vcard version')

  let fn: string | null = null
  let nComponents: string[] | null = null
  const emails: string[] = []
  const phones: string[] = []
  let company = ''
  let title = ''
  let note = ''
  let birthday = ''
  for (const line of parsedLines) {
    switch (line.name) {
      case 'FN':
        if (fn === null) fn = unescapeVCardText(line.value).trim()
        break
      case 'N':
        if (nComponents === null) nComponents = splitStructured(line.value).map(part => unescapeVCardText(part))
        break
      case 'EMAIL': {
        const value = stripUriScheme(unescapeVCardText(line.value).trim(), 'mailto:')
        if (value !== '') emails.push(value)
        break
      }
      case 'TEL': {
        const value = stripUriScheme(unescapeVCardText(line.value).trim(), 'tel:')
        if (value !== '') phones.push(value)
        break
      }
      case 'ORG':
        if (company === '') {
          const first = splitStructured(line.value)[0] ?? ''
          company = unescapeVCardText(first).trim()
        }
        break
      case 'TITLE':
        if (title === '') title = unescapeVCardText(line.value).trim()
        break
      case 'NOTE':
        if (note === '') note = unescapeVCardText(line.value).trim()
        break
      case 'BDAY':
        if (birthday === '') birthday = unescapeVCardText(line.value).trim()
        break
      default:
        break
    }
  }
  if (fn === null && nComponents === null) throw new VCardParseError('vcard has no FN/N')
  const firstName = nComponents?.[1] ?? ''
  const lastName = nComponents?.[0] ?? ''
  const name = fn ?? [lastName, firstName].filter(part => part !== '').join(' ')
  return {
    version,
    lines: parsedLines,
    fields: { name, firstName, lastName, emails, phones, company, title, note, birthday },
  }
}

function findPropertyColon(line: string): number {
  let quote = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!
    if (ch === '"') quote = !quote
    else if (ch === ':' && !quote) return i
  }
  return -1
}

function splitUnquoted(value: string, separator: string): string[] {
  const out: string[] = []
  let buf = ''
  let quote = false
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!
    if (ch === '"') {
      quote = !quote
      buf += ch
    } else if (ch === separator && !quote) {
      out.push(buf)
      buf = ''
    } else {
      buf += ch
    }
  }
  if (quote) throw new VCardParseError('unterminated quote')
  out.push(buf)
  return out
}

function splitStructured(value: string): string[] {
  const out: string[] = []
  let buf = ''
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!
    if (ch === '\\' && i + 1 < value.length) {
      buf += ch + value[i + 1]!
      i += 1
      continue
    }
    if (ch === ';') {
      out.push(buf)
      buf = ''
      continue
    }
    buf += ch
  }
  out.push(buf)
  return out
}

function stripUriScheme(value: string, scheme: string): string {
  return value.toLowerCase().startsWith(scheme) ? value.slice(scheme.length).trim() : value
}

/** vCard 文本值反转义：`\\` `\n` `\N` `\,` `\;` `\:`。 */
export function unescapeVCardText(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!
    if (ch === '\\' && i + 1 < value.length) {
      const next = value[i + 1]!
      i += 1
      if (next === 'n' || next === 'N') out += '\n'
      else if (next === '\\' || next === ',' || next === ';' || next === ':') out += next
      else out += next
      continue
    }
    out += ch
  }
  return out
}

/** vCard 文本值转义：防止 CR/LF、分号、逗号与反斜杠破坏结构或注入头部。 */
export function escapeVCardText(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!
    if (ch === '\\') out += '\\\\'
    else if (ch === '\r') {
      if (value[i + 1] === '\n') i += 1
      out += '\\n'
    } else if (ch === '\n') out += '\\n'
    else if (ch === ';') out += '\\;'
    else if (ch === ',') out += '\\,'
    else if (ch < ' ' || ch === '\u007f') {
      // 其余控制字符直接丢弃（ContactService 已在校验阶段拒绝，这里兜底防注入）。
      if (ch === '\t') out += ' '
    } else out += ch
  }
  return out
}

function foldVCardLine(line: string): string {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line
  const parts: string[] = []
  let current = ''
  let bytes = 0
  let limit = 75
  for (const ch of line) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (bytes > 0 && bytes + size > limit) {
      parts.push(current)
      current = ''
      bytes = 0
      limit = 74
    }
    current += ch
    bytes += size
  }
  if (current !== '') parts.push(current)
  return parts.map((part, index) => (index === 0 ? part : ` ${part}`)).join('\r\n')
}

function serializeVCardLines(lines: readonly string[]): string {
  return `${lines.map(foldVCardLine).join('\r\n')}\r\n`
}

function nameLines(name: string, firstName: string, lastName: string): string[] {
  return [
    `N:${escapeVCardText(lastName)};${escapeVCardText(firstName)};;;`,
    `FN:${escapeVCardText(name)}`,
  ]
}

function fieldLines(fields: ContactFields): string[] {
  const lines: string[] = []
  lines.push(...nameLines(fields.name, fields.firstName, fields.lastName))
  for (const email of fields.emails) lines.push(`EMAIL;TYPE=INTERNET:${escapeVCardText(email)}`)
  for (const phone of fields.phones) lines.push(`TEL;TYPE=CELL:${escapeVCardText(phone)}`)
  if (fields.company !== '') lines.push(`ORG:${escapeVCardText(fields.company)}`)
  if (fields.title !== '') lines.push(`TITLE:${escapeVCardText(fields.title)}`)
  if (fields.note !== '') lines.push(`NOTE:${escapeVCardText(fields.note)}`)
  if (fields.birthday !== '') lines.push(`BDAY;VALUE=text:${escapeVCardText(fields.birthday)}`)
  return lines
}

/** 生成新的 vCard 3.0 文本（QQ 兼容：N 把全名放在 given-name 段，带 UID）。 */
export function buildVCard(fields: ContactFields, uid: string): string {
  const lines = ['BEGIN:VCARD', 'VERSION:3.0', ...fieldLines(fields), `UID:${escapeVCardText(uid)}`, 'END:VCARD']
  return serializeVCardLines(lines)
}

/**
 * 在已有 vCard 上做部分更新：只替换提供的字段，保留未知属性（ADR / UID / X-ABLabel 等）
 * 与 VERSION；如果某个 `itemN` 分组因受管属性被移除而只剩 X-ABLabel，则一并移除该标签。
 */
export function updateVCard(raw: string, patch: ContactFieldPatch): string {
  const doc = parseVCard(raw)
  const current = doc.fields
  const touched = new Set<string>()
  if (patch.name !== undefined || patch.firstName !== undefined || patch.lastName !== undefined) {
    touched.add('FN')
    touched.add('N')
  }
  if (patch.emails !== undefined) touched.add('EMAIL')
  if (patch.phones !== undefined) touched.add('TEL')
  if (patch.company !== undefined) touched.add('ORG')
  if (patch.title !== undefined) touched.add('TITLE')
  if (patch.note !== undefined) touched.add('NOTE')
  if (patch.birthday !== undefined) touched.add('BDAY')

  const kept: VCardLine[] = []
  const removedGroups = new Set<string>()
  for (const line of doc.lines) {
    if (touched.has(line.name)) {
      if (line.group !== null) removedGroups.add(line.group)
      continue
    }
    kept.push(line)
  }
  const usedGroups = new Set<string>()
  for (const line of kept) {
    if (line.group !== null && line.name !== 'X-ABLABEL') usedGroups.add(line.group)
  }
  const finalKept = kept.filter(line => {
    if (line.name === 'X-ABLABEL' && line.group !== null && removedGroups.has(line.group) && !usedGroups.has(line.group)) {
      return false
    }
    return true
  })

  const next: ContactFields = {
    name: patch.name ?? current.name,
    firstName: patch.firstName ?? current.firstName,
    lastName: patch.lastName ?? current.lastName,
    emails: patch.emails ?? current.emails,
    phones: patch.phones ?? current.phones,
    company: patch.company ?? current.company,
    title: patch.title ?? current.title,
    note: patch.note ?? current.note,
    birthday: patch.birthday ?? current.birthday,
  }
  const additions: string[] = []
  if (touched.has('FN')) additions.push(...nameLines(next.name, next.firstName, next.lastName))
  if (touched.has('EMAIL')) for (const email of next.emails) additions.push(`EMAIL;TYPE=INTERNET:${escapeVCardText(email)}`)
  if (touched.has('TEL')) for (const phone of next.phones) additions.push(`TEL;TYPE=CELL:${escapeVCardText(phone)}`)
  if (touched.has('ORG') && next.company !== '') additions.push(`ORG:${escapeVCardText(next.company)}`)
  if (touched.has('TITLE') && next.title !== '') additions.push(`TITLE:${escapeVCardText(next.title)}`)
  if (touched.has('NOTE') && next.note !== '') additions.push(`NOTE:${escapeVCardText(next.note)}`)
  if (touched.has('BDAY') && next.birthday !== '') additions.push(`BDAY;VALUE=text:${escapeVCardText(next.birthday)}`)

  const lines = ['BEGIN:VCARD', ...finalKept.map(line => line.raw), ...additions, 'END:VCARD']
  return serializeVCardLines(lines)
}

/* ------------------------------------------------------------------ CardDAV 客户端 */

export type CardDavFetch = (url: string, init: RequestInit) => Promise<Response>

export interface CardDavClientOptions {
  readonly address: string
  readonly authCode: string
  /** 测试缝：替换 fetch（默认为全局 fetch）。URL 始终是固定的 https://dav.qq.com/card/… */
  readonly fetchImpl?: CardDavFetch
  readonly timeoutMs?: number
  readonly maxResponseBytes?: number
  readonly maxVCardBytes?: number
  readonly maxXmlDepth?: number
  readonly maxXmlElements?: number
  readonly userAgent?: string
}

export interface CardDavRequestOptions {
  readonly signal?: AbortSignal | undefined
}

export interface CardDavLocation {
  principalHref: string
  homeHref: string
  addressbookHref: string
}

export interface CardDavCard {
  /** 已校验的站内路径（同源、地址簿范围内）。 */
  href: string
  /** 地址簿内的相对资源名（单段安全路径，用于编码 id）。 */
  relativePath: string
  etag: string
  vcard: string
}

interface DavResponse {
  status: number
  headers: Headers
  text: string
}

interface Propstat {
  status: number | null
  prop: XmlElement | null
}

interface MsResponse {
  href: string
  status: number | null
  propstats: Propstat[]
}

const XML_DECL = '<?xml version="1.0" encoding="utf-8"?>'

function parseHttpStatus(text: string): number | null {
  const match = /HTTP\/\d(?:\.\d)?\s+(\d{3})/i.exec(text.trim())
  if (match === null) return null
  const code = Number(match[1])
  return Number.isInteger(code) ? code : null
}

function parseMultistatus(root: XmlElement): MsResponse[] {
  if (root.local.toLowerCase() !== 'multistatus') throw new XmlParseError('not multistatus')
  const responses: MsResponse[] = []
  for (const response of childElements(root, 'response')) {
    const hrefEl = firstChild(response, 'href')
    const statusEl = firstChild(response, 'status')
    const propstats: Propstat[] = []
    for (const ps of childElements(response, 'propstat')) {
      const psStatusEl = firstChild(ps, 'status')
      const prop = firstChild(ps, 'prop')
      propstats.push({
        status: psStatusEl === undefined ? null : parseHttpStatus(psStatusEl.text),
        prop: prop ?? null,
      })
    }
    responses.push({
      href: hrefEl?.text.trim() ?? '',
      status: statusEl === undefined ? null : parseHttpStatus(statusEl.text),
      propstats,
    })
  }
  return responses
}

function propElement(response: MsResponse, local: string): XmlElement | undefined {
  const needle = local.toLowerCase()
  const ordered = [...response.propstats].sort((a, b) => {
    const rank = (status: number | null): number => (status === 200 ? 0 : status === null ? 1 : 2)
    return rank(a.status) - rank(b.status)
  })
  for (const ps of ordered) {
    if (ps.prop === null) continue
    const found = firstChild(ps.prop, needle)
    if (found !== undefined) return found
  }
  return undefined
}

function propText(response: MsResponse, local: string): string {
  return propElement(response, local)?.text.trim() ?? ''
}

function propTextRaw(response: MsResponse, local: string): string | null {
  const el = propElement(response, local)
  return el === undefined ? null : el.text
}

/** 把 CardDAV 内部错误统一成对外可展示的 `EmailError`（脱敏、不带响应体）。 */
function normalizeDavError(error: unknown, secret: string | undefined): EmailError {
  if (error instanceof EmailError) return error
  if (error instanceof XmlParseError) return contactsUnavailable('通讯录服务返回的数据无法解析')
  if (error instanceof VCardParseError) return contactsUnavailable('通讯录服务返回的联系人数据无法解析')
  const message = sanitizeErrorText(messageOf(error), secret)
  return contactsUnavailable(message === '' || message === '未知错误' ? '通讯录服务暂时不可用，请稍后重试' : `通讯录服务暂时不可用：${message}`)
}

export class CardDavClient {
  private readonly address: string
  private readonly authCode: string
  private readonly fetchImpl: CardDavFetch
  private readonly timeoutMs: number
  private readonly maxResponseBytes: number
  private readonly maxVCardBytes: number
  private readonly maxXmlDepth: number
  private readonly maxXmlElements: number
  private readonly userAgent: string

  constructor(options: CardDavClientOptions) {
    this.address = options.address
    this.authCode = options.authCode
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : CARDDAV_DEFAULT_TIMEOUT_MS
    this.maxResponseBytes = typeof options.maxResponseBytes === 'number' && options.maxResponseBytes > 0
      ? Math.floor(options.maxResponseBytes)
      : CARDDAV_DEFAULT_MAX_RESPONSE_BYTES
    this.maxVCardBytes = typeof options.maxVCardBytes === 'number' && options.maxVCardBytes > 0
      ? Math.floor(options.maxVCardBytes)
      : CARDDAV_DEFAULT_MAX_VCARD_BYTES
    this.maxXmlDepth = options.maxXmlDepth ?? CARDDAV_DEFAULT_MAX_XML_DEPTH
    this.maxXmlElements = options.maxXmlElements ?? CARDDAV_DEFAULT_MAX_XML_ELEMENTS
    this.userAgent = options.userAgent ?? 'dsh-qq-mail/0.1.0'
  }

  /**
   * 发现当前用户的地址簿：/card/ → current-user-principal → addressbook-home-set → home Depth:1。
   * 排除 home 自身与 principal（QQ 会把 principal 也标成 addressbook 且为空），选出实际集合。
   */
  async discover(options: CardDavRequestOptions = {}): Promise<CardDavLocation> {
    try {
      const root = await this.davRequest('PROPFIND', QQ_CARDDAV_BASE_PATH, {
        depth: '0',
        body: `${XML_DECL}<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>`,
        signal: options.signal,
      })
      this.assertDiscoveryStatus(root)
      const rootMs = parseMultistatus(parseXmlStrict(root.text, { maxDepth: this.maxXmlDepth, maxElements: this.maxXmlElements }))
      let principalHref = ''
      for (const response of rootMs) {
        const principal = propElement(response, 'current-user-principal')
        const href = firstChild(principal, 'href')?.text.trim() ?? ''
        if (href !== '') {
          principalHref = this.validateDavPath(href, QQ_CARDDAV_BASE_PATH)
          break
        }
      }
      if (principalHref === '') throw contactsUnavailable('通讯录服务未返回当前用户信息')

      const principal = await this.davRequest('PROPFIND', principalHref, {
        depth: '0',
        body: `${XML_DECL}<d:propfind xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><card:addressbook-home-set/></d:prop></d:propfind>`,
        signal: options.signal,
      })
      this.assertDiscoveryStatus(principal)
      const principalMs = parseMultistatus(parseXmlStrict(principal.text, { maxDepth: this.maxXmlDepth, maxElements: this.maxXmlElements }))
      let rawHome = ''
      for (const response of principalMs) {
        const homeSet = propElement(response, 'addressbook-home-set')
        const href = firstChild(homeSet, 'href')?.text.trim() ?? ''
        if (href !== '') {
          rawHome = href
          break
        }
      }
      if (rawHome === '') throw contactsUnavailable('通讯录服务未返回地址簿目录')
      const homeHref = ensureTrailingSlash(this.validateDavPath(rawHome, QQ_CARDDAV_BASE_PATH))

      const home = await this.davRequest('PROPFIND', homeHref, {
        depth: '1',
        body: `${XML_DECL}<d:propfind xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:resourcetype/><d:displayname/></d:prop></d:propfind>`,
        signal: options.signal,
      })
      this.assertDiscoveryStatus(home)
      const homeMs = parseMultistatus(parseXmlStrict(home.text, { maxDepth: this.maxXmlDepth, maxElements: this.maxXmlElements }))
      const candidates: string[] = []
      for (const response of homeMs) {
        if (response.href === '') continue
        const path = ensureTrailingSlash(this.validateDavPath(response.href, QQ_CARDDAV_BASE_PATH))
        const resourcetype = propElement(response, 'resourcetype')
        const isAddressbook = resourcetype !== undefined && childElements(resourcetype, 'addressbook').length > 0
        if (!isAddressbook) continue
        // 排除 home 自身与 principal（QQ 把 principal 也标成 addressbook，但它是空集合）。
        if (sameDavPath(path, homeHref) || sameDavPath(path, ensureTrailingSlash(principalHref))) continue
        if (!candidates.includes(path)) candidates.push(path)
      }
      if (candidates.length === 0) throw contactsUnavailable('未找到可用的通讯录地址簿')
      return {
        principalHref,
        homeHref,
        addressbookHref: candidates[0]!,
      }
    } catch (error) {
      throw normalizeDavError(error, this.authCode)
    }
  }

  /** 列出地址簿里的所有联系人（PROPFIND Depth:1 取 href/etag，再分批 addressbook-multiget 取 vCard）。 */
  async listCards(location: CardDavLocation, options: CardDavRequestOptions = {}): Promise<CardDavCard[]> {
    try {
      const propfind = await this.davRequest('PROPFIND', location.addressbookHref, {
        depth: '1',
        body: `${XML_DECL}<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:getcontenttype/><d:resourcetype/></d:prop></d:propfind>`,
        signal: options.signal,
      })
      this.assertMultistatusStatus(propfind)
      const entries = this.parseListEntries(parseMultistatus(parseXmlStrict(propfind.text, { maxDepth: this.maxXmlDepth, maxElements: this.maxXmlElements })), location)
      if (entries.length === 0) return []
      const cards: CardDavCard[] = []
      for (let i = 0; i < entries.length; i += 40) {
        const chunk = entries.slice(i, i + 40)
        const fetched = await this.multigetCards(location, chunk, options)
        cards.push(...fetched)
      }
      return cards
    } catch (error) {
      throw normalizeDavError(error, this.authCode)
    }
  }

  /** 读取单个联系人；multiget 优先（真实 QQ 支持且 GET 会 404），multiget 不可用时回退 GET。 */
  async getCard(location: CardDavLocation, relativePath: string, options: CardDavRequestOptions = {}): Promise<CardDavCard | null> {
    if (!isSafeCardRelativePath(relativePath)) throw new EmailError('INVALID_INPUT', '无效的联系人 id')
    const href = location.addressbookHref + relativePath
    try {
      const fetched = await this.multigetCards(location, [{ href, etag: '' }], options, true)
      const card = fetched[0]
      if (card !== undefined) return card
      const fallback = await this.getCardViaGet(location, relativePath, href, options)
      return fallback
    } catch (error) {
      throw normalizeDavError(error, this.authCode)
    }
  }

  /** 新建联系人：PUT 新资源（If-None-Match:*），成功后回读；412/409 映射冲突。 */
  async createCard(location: CardDavLocation, vcard: string, options: CardDavRequestOptions = {}): Promise<CardDavCard> {
    try {
      const relativePath = `${randomUUID().toLowerCase()}.vcf`
      if (!isSafeCardRelativePath(relativePath)) throw contactsUnavailable('无法生成联系人资源名')
      const href = location.addressbookHref + relativePath
      const response = await this.send('PUT', href, {
        headers: {
          'content-type': 'text/vcard; charset=utf-8',
          'if-none-match': '*',
        },
        body: vcard,
        signal: options.signal,
      })
      if (response.status === 412 || response.status === 409) throw contactConflict()
      if (response.status !== 201 && response.status !== 200 && response.status !== 204) {
        this.failForStatus(response.status)
      }
      const readBack = await this.getCard(location, relativePath, options)
      if (readBack !== null) return readBack
      const etag = response.headers.get('etag') ?? await this.propfindEtag(href, options)
      return { href, relativePath, etag, vcard }
    } catch (error) {
      throw normalizeDavError(error, this.authCode)
    }
  }

  /** 更新联系人：PUT 已有资源（必须带有效 If-Match），409/412 映射冲突；成功后回读。 */
  async updateCard(
    location: CardDavLocation,
    relativePath: string,
    vcard: string,
    etag: string | undefined,
    options: CardDavRequestOptions = {},
  ): Promise<CardDavCard> {
    if (!isSafeCardRelativePath(relativePath)) throw new EmailError('INVALID_INPUT', '无效的联系人 id')
    const href = location.addressbookHref + relativePath
    try {
      const ifMatch = this.requireWriteEtag(etag)
      const headers: Record<string, string> = { 'content-type': 'text/vcard; charset=utf-8', 'if-match': ifMatch }
      const response = await this.send('PUT', href, { headers, body: vcard, signal: options.signal })
      if (response.status === 412 || response.status === 409) throw contactConflict()
      if (response.status === 404 || response.status === 410) throw contactNotFound()
      if (response.status !== 200 && response.status !== 204 && response.status !== 201) {
        this.failForStatus(response.status)
      }
      const readBack = await this.getCard(location, relativePath, options)
      if (readBack !== null) return readBack
      const nextEtag = response.headers.get('etag') ?? await this.propfindEtag(href, options)
      return { href, relativePath, etag: nextEtag, vcard }
    } catch (error) {
      throw normalizeDavError(error, this.authCode)
    }
  }

  /** 删除联系人：DELETE 资源（必须带有效 If-Match）；409/412 冲突、404/410 不存在。 */
  async deleteCard(location: CardDavLocation, relativePath: string, etag?: string, options: CardDavRequestOptions = {}): Promise<void> {
    if (!isSafeCardRelativePath(relativePath)) throw new EmailError('INVALID_INPUT', '无效的联系人 id')
    const href = location.addressbookHref + relativePath
    try {
      const ifMatch = this.requireWriteEtag(etag)
      const headers: Record<string, string> = { 'if-match': ifMatch }
      const response = await this.send('DELETE', href, { headers, signal: options.signal })
      if (response.status === 412 || response.status === 409) throw contactConflict()
      if (response.status === 404 || response.status === 410) throw contactNotFound()
      if (response.status !== 200 && response.status !== 204 && response.status !== 207) {
        this.failForStatus(response.status)
      }
    } catch (error) {
      throw normalizeDavError(error, this.authCode)
    }
  }

  // -------------------------------------------------------------------------
  // 内部：发现 / 列表 / 读取
  // -------------------------------------------------------------------------

  private assertDiscoveryStatus(response: DavResponse): void {
    if (response.status === 207 || response.status === 200) return
    this.failForStatus(response.status)
  }

  private assertMultistatusStatus(response: DavResponse): void {
    if (response.status === 207 || response.status === 200) return
    this.failForStatus(response.status)
  }

  private failForStatus(status: number): never {
    if (status === 401) throw contactsUnavailable('通讯录服务登录失败，请检查邮箱地址与授权码（授权码不是 QQ 密码）')
    if (status === 403) throw contactsUnavailable('通讯录服务拒绝访问，当前账户可能没有通讯录权限')
    if (status === 429) throw contactsUnavailable('通讯录服务请求过于频繁，请稍后重试')
    if (status >= 500) throw contactsUnavailable(`通讯录服务暂时不可用（HTTP ${status}）`)
    throw contactsUnavailable(`通讯录服务返回了意外响应（HTTP ${status}）`)
  }

  /** 校验并归一 PROPFIND Depth:1 列表条目：跳过地址簿自身；其他条目必须是合法联系人资源。 */
  private parseListEntries(responses: readonly MsResponse[], location: CardDavLocation): Array<{ href: string; etag: string }> {
    const entries: Array<{ href: string; etag: string }> = []
    const seen = new Set<string>()
    for (const response of responses) {
      if (response.href === '') continue
      const path = this.validateDavPath(response.href, location.addressbookHref)
      if (sameDavPath(path, location.addressbookHref)) continue
      const card = this.validateCardHref(path, location)
      if (seen.has(card.href)) continue
      seen.add(card.href)
      entries.push({ href: card.href, etag: propText(response, 'getetag') })
    }
    return entries
  }

  private async multigetCards(
    location: CardDavLocation,
    entries: ReadonlyArray<{ href: string; etag: string }>,
    options: CardDavRequestOptions,
    single: boolean = false,
  ): Promise<CardDavCard[]> {
    if (entries.length === 0) return []
    const hrefsXml = entries
      .map(entry => `<d:href>${escapeXmlText(entry.href)}</d:href>`)
      .join('')
    const body = `${XML_DECL}<card:addressbook-multiget xmlns:d="DAV:" xmlns:card="urn:ietf:params:xml:ns:carddav"><d:prop><d:getetag/><card:address-data/></d:prop>${hrefsXml}</card:addressbook-multiget>`
    const response = await this.send('REPORT', location.addressbookHref, {
      headers: {
        depth: '1',
        'content-type': 'application/xml; charset=utf-8',
      },
      body,
      signal: options.signal,
    })
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      if (single) return []
      return this.getCardsViaGet(location, entries, options)
    }
    if (response.status !== 207 && response.status !== 200) this.failForStatus(response.status)
    const ms = parseMultistatus(parseXmlStrict(response.text, { maxDepth: this.maxXmlDepth, maxElements: this.maxXmlElements }))
    const byHref = new Map(entries.map(entry => [entry.href, entry]))
    const cards: CardDavCard[] = []
    const seen = new Set<string>()
    for (const item of ms) {
      if (item.href === '') continue
      const path = this.validateDavPath(item.href, location.addressbookHref)
      if (sameDavPath(path, location.addressbookHref)) continue
      const cardRef = this.validateCardHref(path, location)
      if (!byHref.has(cardRef.href)) {
        throw contactsUnavailable('通讯录服务返回了未请求的联系人')
      }
      if (item.status === 404 || item.status === 410) continue
      const propstat404 = item.propstats.some(ps => ps.status === 404 || ps.status === 410)
      const data = propTextRaw(item, 'address-data')
      if (data === null) {
        if (propstat404) continue
        throw contactsUnavailable('通讯录服务返回的联系人数据不完整')
      }
      const etag = propText(item, 'getetag') || byHref.get(cardRef.href)?.etag || ''
      if (seen.has(cardRef.href)) continue
      seen.add(cardRef.href)
      cards.push({ href: cardRef.href, relativePath: cardRef.relativePath, etag, vcard: data })
    }
    return cards
  }

  private async getCardsViaGet(
    location: CardDavLocation,
    entries: ReadonlyArray<{ href: string; etag: string }>,
    options: CardDavRequestOptions,
  ): Promise<CardDavCard[]> {
    const cards: CardDavCard[] = []
    for (const entry of entries) {
      const card = this.validateCardHref(entry.href, location)
      const fetched = await this.getCardViaGet(location, card.relativePath, card.href, options, false)
      if (fetched !== null) cards.push(fetched)
    }
    return cards
  }

  private async getCardViaGet(
    location: CardDavLocation,
    relativePath: string,
    href: string,
    options: CardDavRequestOptions,
    throwOnUnexpected: boolean = true,
  ): Promise<CardDavCard | null> {
    const response = await this.send('GET', href, {
      headers: { accept: 'text/vcard, text/x-vcard, text/plain, */*' },
      signal: options.signal,
    })
    if (response.status === 404 || response.status === 410) return null
    if (response.status !== 200) {
      if (!throwOnUnexpected) return null
      this.failForStatus(response.status)
    }
    const etag = response.headers.get('etag') ?? await this.propfindEtag(href, options)
    return { href, relativePath, etag, vcard: response.text }
  }

  private async propfindEtag(href: string, options: CardDavRequestOptions): Promise<string> {
    const response = await this.send('PROPFIND', href, {
      headers: {
        depth: '0',
        'content-type': 'application/xml; charset=utf-8',
      },
      body: `${XML_DECL}<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>`,
      signal: options.signal,
    })
    if (response.status !== 207 && response.status !== 200) this.failForStatus(response.status)
    const ms = parseMultistatus(parseXmlStrict(response.text, { maxDepth: this.maxXmlDepth, maxElements: this.maxXmlElements }))
    for (const item of ms) {
      const etag = propText(item, 'getetag')
      if (etag !== '') return etag
    }
    return ''
  }

  /** 写入联系人前的最后一道防线：禁止无 If-Match 的 PUT / DELETE，也拒绝畸形 ETag。 */
  private requireWriteEtag(etag: string | undefined): string {
    const raw = typeof etag === 'string' ? etag : ''
    const value = raw.trim()
    if (/[\u0000-\u001f\u007f]/.test(raw) || Buffer.byteLength(raw, 'utf8') > MAX_ETAG_BYTES || !isValidEtag(value)) {
      throw new EmailError('INVALID_INPUT', '写入联系人需要有效的 ETag（If-Match）', 400)
    }
    return value
  }

  // -------------------------------------------------------------------------
  // 内部：href / path 校验
  // -------------------------------------------------------------------------

  /** 解析并校验服务端返回的 href：同源、HTTPS、无查询/片段、位于 scopePrefix 下、无路径穿越。 */
  private validateDavPath(rawHref: string, scopePrefix: string): string {
    if (typeof rawHref !== 'string') throw contactsUnavailable('通讯录服务返回了无效的地址')
    const href = rawHref.trim()
    if (href === '' || /[\u0000-\u001f\u007f\\]/.test(href)) throw contactsUnavailable('通讯录服务返回了无效的地址')
    let url: URL
    try {
      url = new URL(href, QQ_CARDDAV_ORIGIN)
    } catch {
      throw contactsUnavailable('通讯录服务返回了无效的地址')
    }
    if (url.origin !== QQ_CARDDAV_ORIGIN || url.protocol !== 'https:') {
      throw contactsUnavailable('通讯录服务返回了跨源地址，已拒绝')
    }
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
      throw contactsUnavailable('通讯录服务返回了无效的地址')
    }
    const path = url.pathname
    if (!path.startsWith(QQ_CARDDAV_BASE_PATH)) throw contactsUnavailable('通讯录服务返回了越界的地址')
    this.assertSafePathSegments(path)
    if (!path.startsWith(scopePrefix)) throw contactsUnavailable('通讯录服务返回了越界的地址')
    return path
  }

  private assertSafePathSegments(path: string): void {
    if (!path.startsWith('/')) throw contactsUnavailable('通讯录服务返回了无效的地址')
    const segments = path.split('/').slice(1)
    for (let i = 0; i < segments.length; i += 1) {
      const segment = segments[i]!
      if (segment === '') {
        if (i === segments.length - 1) continue
        throw contactsUnavailable('通讯录服务返回了无效的地址')
      }
      let decoded: string
      try {
        decoded = decodeURIComponent(segment)
      } catch {
        throw contactsUnavailable('通讯录服务返回了无效的地址')
      }
      if (decoded === '' || decoded === '.' || decoded === '..') throw contactsUnavailable('通讯录服务返回了无效的地址')
      if (/[\/\\\u0000-\u001f\u007f]/.test(decoded)) throw contactsUnavailable('通讯录服务返回了无效的地址')
    }
  }

  private validateCardHref(path: string, location: CardDavLocation): { href: string; relativePath: string } {
    if (!path.startsWith(location.addressbookHref)) {
      throw contactsUnavailable('通讯录服务返回了越界的联系人地址')
    }
    const relativePath = path.slice(location.addressbookHref.length)
    if (!isSafeCardRelativePath(relativePath)) {
      throw contactsUnavailable('通讯录服务返回了无效的联系人地址')
    }
    return { href: location.addressbookHref + relativePath, relativePath }
  }

  // -------------------------------------------------------------------------
  // 内部：HTTP 请求
  // -------------------------------------------------------------------------

  private async davRequest(
    method: 'PROPFIND' | 'REPORT',
    path: string,
    init: { depth: string; body: string; signal?: AbortSignal | undefined },
  ): Promise<DavResponse> {
    if (!path.startsWith(QQ_CARDDAV_BASE_PATH)) throw contactsUnavailable('通讯录请求地址越界')
    this.assertSafePathSegments(path)
    return await this.send(method, path, {
      headers: {
        depth: init.depth,
        'content-type': 'application/xml; charset=utf-8',
        accept: 'application/xml, text/xml, */*',
      },
      body: init.body,
      signal: init.signal,
    })
  }

  private async send(
    method: string,
    path: string,
    init: { headers?: Record<string, string>; body?: string; signal?: AbortSignal | undefined },
  ): Promise<DavResponse> {
    if (!path.startsWith(QQ_CARDDAV_BASE_PATH)) throw contactsUnavailable('通讯录请求地址越界')
    this.assertSafePathSegments(path)
    if (/[\u0000-\u001f\u007f\\?#]/.test(path)) throw contactsUnavailable('通讯录请求地址越界')
    const url = `${QQ_CARDDAV_ORIGIN}${path}`
    const controller = new AbortController()
    let timedOut = false
    let cancelled = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const external = init.signal
    const onExternalAbort = (): void => {
      cancelled = true
      controller.abort()
    }
    if (external !== undefined) {
      if (external.aborted) {
        cancelled = true
        controller.abort()
      } else {
        external.addEventListener('abort', onExternalAbort, { once: true })
      }
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onExternalAbort)
    }

    const authorization = `Basic ${Buffer.from(`${this.address}:${this.authCode}`, 'utf8').toString('base64')}`
    const headers: Record<string, string> = {
      authorization,
      'user-agent': this.userAgent,
      ...(init.headers ?? {}),
    }
    try {
      const response = await this.fetchImpl(url, {
        method,
        headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        redirect: 'manual',
        signal: controller.signal,
      })
      if (response.status >= 300 && response.status < 400) {
        // 不跟随任何重定向，避免把 Basic 头带到别处或绕过同源限制。
        try {
          await response.body?.cancel()
        } catch {
          // ignore
        }
        throw contactsUnavailable('通讯录服务返回了重定向，已拒绝请求')
      }
      const text = await this.readBody(response)
      return { status: response.status, headers: response.headers, text }
    } catch (error) {
      if (error instanceof EmailError) throw error
      if (cancelled) throw contactsUnavailable('通讯录请求已取消')
      if (timedOut) throw contactsUnavailable('通讯录服务请求超时，请稍后重试')
      const detail = sanitizeErrorText(messageOf(error), this.authCode)
      throw contactsUnavailable(detail === '' || detail === '未知错误' ? '通讯录服务暂时不可用，请稍后重试' : `通讯录服务暂时不可用：${detail}`)
    } finally {
      cleanup()
    }
  }

  private async readBody(response: Response): Promise<string> {
    const lengthHeader = response.headers.get('content-length')
    if (lengthHeader !== null && /^\d+$/.test(lengthHeader.trim())) {
      const declared = Number(lengthHeader.trim())
      if (declared > this.maxResponseBytes) {
        try {
          await response.body?.cancel()
        } catch {
          // ignore
        }
        throw contactsUnavailable('通讯录服务响应过大')
      }
    }
    if (response.body === null || response.body === undefined) return ''
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value !== undefined) {
        total += value.byteLength
        if (total > this.maxResponseBytes) {
          try {
            await reader.cancel()
          } catch {
            // ignore
          }
          throw contactsUnavailable('通讯录服务响应过大')
        }
        chunks.push(value)
      }
    }
    return Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8')
  }
}

function ensureTrailingSlash(path: string): string {
  return path.endsWith('/') ? path : `${path}/`
}

function sameDavPath(a: string, b: string): boolean {
  const normalize = (value: string): string => {
    let decoded = value
    try {
      decoded = decodeURIComponent(value)
    } catch {
      // 保留原值
    }
    return decoded.replace(/\/+$/, '')
  }
  return normalize(a) === normalize(b)
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** 创建 CardDAV 客户端（测试可注入 fetchImpl / 超时 / 上限）。 */
export function createCardDavClient(options: CardDavClientOptions): CardDavClient {
  return new CardDavClient(options)
}
