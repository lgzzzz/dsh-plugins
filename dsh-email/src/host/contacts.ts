/**
 * 联系人服务：复用 `AccountStore` 解析当前 QQ 邮箱账户，通过 CardDAV 读写通讯录。
 *
 * 行为要点：
 * - 不做联系人缓存：每次 list/get/create/update/delete 都重新发现地址簿并读取最新数据，
 *   这样面板刷新 / 其它设备修改后不会读到陈旧结果（`getctag` / `sync-token` 不被用作缓存键）。
 * - `id` 是不透明 URL-safe 字符串：当前实现为地址簿内单段资源名（如 `<uuid>.vcf`）的
 *   base64url；解码后严格校验，只能落在发现的地址簿内。
 * - 输入统一校验并拒绝 CR/LF 与控制字符（`note` 允许换行、序列化时转义为 `\n`），
 *   防止 vCard / 头部注入；输出错误消息不包含授权码或联系人字段值。
 * - `update` / `delete` 都先读取当前卡并校验服务端 etag：当前 etag 缺失或畸形时
 *   直接 `CONTACT_CONFLICT`，绝不降级为无条件 PUT/DELETE；客户端提供 `etag` 时先与
 *   当前 etag 比较（不一致直接 `CONTACT_CONFLICT`），再把当前服务端 etag 作为
 *   If-Match。CardDAV 409/412 同样映射 `CONTACT_CONFLICT`。
 * - 客户端 `etag` 与服务端当前 etag 都限制为 ≤ 1024 字节且不含控制字符 / CRLF。
 */

import { randomUUID } from 'node:crypto'
import type {
  ContactDeleteInput,
  ContactDeleteResult,
  ContactInput,
  ContactListQuery,
  ContactListResult,
  ContactRecord,
  ContactUpdateInput,
} from '../protocol.ts'
import {
  DEFAULT_CONTACT_PAGE_SIZE,
  MAX_CONTACT_PAGE_SIZE,
  isRecord,
} from '../protocol.ts'
import { createAccountStore } from './account.ts'
import type { CredentialStore } from './account.ts'
import {
  CardDavClient,
  VCardParseError,
  buildVCard,
  contactConflict,
  contactNotFound,
  contactsUnavailable,
  isValidEtag,
  isSafeCardRelativePath,
  MAX_ETAG_BYTES,
  parseVCard,
  updateVCard,
} from './carddav.ts'
import type {
  CardDavCard,
  CardDavFetch,
  CardDavLocation,
  ContactFields,
  ContactFieldPatch,
} from './carddav.ts'
import type { ContactCallOptions, ContactOperations } from './contact-contract.ts'
import { EmailError } from './errors.ts'
import { isValidEmailAddress } from './util.ts'

const MAX_EMAILS = 20
const MAX_PHONES = 20
const LIMITS = {
  name: 200,
  firstName: 100,
  lastName: 100,
  company: 200,
  title: 200,
  birthday: 100,
  note: 5_000,
  email: 320,
  phone: 60,
} as const

/** 创建 `ContactService` 的参数；`fetchImpl`、超时、上限与 XML 限制主要供测试注入。 */
export interface ContactServiceOptions {
  readonly credentials: CredentialStore
  readonly env?: Record<string, string | undefined>
  readonly now?: () => Date
  readonly fetchImpl?: CardDavFetch
  readonly timeoutMs?: number
  readonly maxResponseBytes?: number
  readonly maxVCardBytes?: number
  readonly maxXmlDepth?: number
  readonly maxXmlElements?: number
}

function invalidInput(message: string): EmailError {
  return new EmailError('INVALID_INPUT', message, 400)
}

function readRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalidInput(`${label}格式不正确`)
  return value
}

function hasValue(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key) && record[key] !== undefined
}

interface TextOptions {
  maxLength: number
  allowEmpty: boolean
  allowNewlines?: boolean
}

/** 校验并归一文本字段：禁止 CR/LF/控制字符（note 允许换行），去除首尾空白并限制长度。 */
function normalizeText(value: unknown, key: string, options: TextOptions): string {
  if (typeof value !== 'string') throw invalidInput(`参数 ${key} 必须是字符串`)
  let text = value
  if (options.allowNewlines === true) {
    text = text.replace(/\r\n?/g, '\n')
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) {
      throw invalidInput(`参数 ${key} 不能包含控制字符`)
    }
  } else if (/[\u0000-\u001f\u007f]/.test(text)) {
    throw invalidInput(`参数 ${key} 不能包含换行或控制字符`)
  }
  const trimmed = text.trim()
  if (!options.allowEmpty && trimmed === '') throw invalidInput(`参数 ${key} 不能为空`)
  if (trimmed.length > options.maxLength) {
    throw invalidInput(`参数 ${key} 不能超过 ${options.maxLength} 个字符`)
  }
  return trimmed
}

function requireName(value: unknown): string {
  if (value === undefined) throw invalidInput('缺少联系人 name')
  return normalizeText(value, 'name', { maxLength: LIMITS.name, allowEmpty: false })
}

function readOptionalText(record: Record<string, unknown>, key: string, options: TextOptions): string | undefined {
  if (!hasValue(record, key)) return undefined
  return normalizeText(record[key], key, options)
}

function normalizeEmails(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalidInput('参数 emails 必须是字符串数组')
  if (value.length > MAX_EMAILS) throw invalidInput(`参数 emails 不能超过 ${MAX_EMAILS} 个`)
  const emails: string[] = []
  for (const item of value) {
    const email = normalizeText(item, 'emails', { maxLength: LIMITS.email, allowEmpty: true })
    if (email === '') continue
    if (!isValidEmailAddress(email)) throw invalidInput('参数 emails 中包含格式不正确的邮箱地址')
    emails.push(email)
  }
  return emails
}

function normalizePhones(value: unknown): string[] {
  if (!Array.isArray(value)) throw invalidInput('参数 phones 必须是字符串数组')
  if (value.length > MAX_PHONES) throw invalidInput(`参数 phones 不能超过 ${MAX_PHONES} 个`)
  const phones: string[] = []
  for (const item of value) {
    const phone = normalizeText(item, 'phones', { maxLength: LIMITS.phone, allowEmpty: true })
    if (phone === '') continue
    phones.push(phone)
  }
  return phones
}

function readOptionalEmails(record: Record<string, unknown>): string[] | undefined {
  if (!hasValue(record, 'emails')) return undefined
  return normalizeEmails(record['emails'])
}

function readOptionalPhones(record: Record<string, unknown>): string[] | undefined {
  if (!hasValue(record, 'phones')) return undefined
  return normalizePhones(record['phones'])
}

function readOptionalEtag(record: Record<string, unknown>): string | undefined {
  if (!hasValue(record, 'etag')) return undefined
  const value = record['etag']
  if (typeof value !== 'string') throw invalidInput('参数 etag 必须是字符串')
  if (/[\u0000-\u001f\u007f]/.test(value)) throw invalidInput('参数 etag 不能包含控制字符')
  if (Buffer.byteLength(value, 'utf8') > MAX_ETAG_BYTES) {
    throw invalidInput(`参数 etag 不能超过 ${MAX_ETAG_BYTES} 字节`)
  }
  const etag = value.trim()
  return etag === '' ? undefined : etag
}

/** 写操作前校验服务端当前 etag：缺失/畸形时无法确认版本，必须要求刷新重试（不无条件写）。 */
function requireCurrentEtag(value: string): string {
  const raw = typeof value === 'string' ? value : ''
  const etag = raw.trim()
  if (
    /[\u0000-\u001f\u007f]/.test(raw)
    || Buffer.byteLength(raw, 'utf8') > MAX_ETAG_BYTES
    || !isValidEtag(etag)
  ) {
    throw contactConflict('无法确认联系人当前版本，请刷新后重试')
  }
  return etag
}

function encodeContactId(relativePath: string): string {
  return Buffer.from(relativePath, 'utf8').toString('base64url')
}

function decodeContactId(value: unknown): { id: string; relativePath: string } {
  if (typeof value !== 'string' || value.trim() === '') throw invalidInput('缺少联系人 id')
  const id = value.trim()
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(id)) throw invalidInput('无效的联系人 id')
  const decoded = Buffer.from(id, 'base64url').toString('utf8')
  if (Buffer.from(decoded, 'utf8').toString('base64url') !== id || !isSafeCardRelativePath(decoded)) {
    throw invalidInput('无效的联系人 id')
  }
  return { id, relativePath: decoded }
}

/** 校验联系人 id 格式并返回规范化后的 id（HTTP 路由、工具与服务共用）。 */
export function validateContactId(value: unknown): string {
  return decodeContactId(value).id
}

/**
 * 校验并归一新建联系人入参：只保留白名单字段（name/firstName/lastName/emails/phones/
 * company/title/note/birthday），未知字段忽略；返回归一后的对象，省略的可选字段不出现。
 */
export function parseContactCreateInput(input: unknown): ContactInput {
  const record = readRecord(input, '联系人参数')
  if (!hasValue(record, 'name')) throw invalidInput('缺少联系人 name')
  const parsed: ContactInput = { name: requireName(record['name']) }
  const firstName = readOptionalText(record, 'firstName', { maxLength: LIMITS.firstName, allowEmpty: true })
  if (firstName !== undefined) parsed.firstName = firstName
  const lastName = readOptionalText(record, 'lastName', { maxLength: LIMITS.lastName, allowEmpty: true })
  if (lastName !== undefined) parsed.lastName = lastName
  const emails = readOptionalEmails(record)
  if (emails !== undefined) parsed.emails = emails
  const phones = readOptionalPhones(record)
  if (phones !== undefined) parsed.phones = phones
  const company = readOptionalText(record, 'company', { maxLength: LIMITS.company, allowEmpty: true })
  if (company !== undefined) parsed.company = company
  const title = readOptionalText(record, 'title', { maxLength: LIMITS.title, allowEmpty: true })
  if (title !== undefined) parsed.title = title
  const note = readOptionalText(record, 'note', { maxLength: LIMITS.note, allowEmpty: true, allowNewlines: true })
  if (note !== undefined) parsed.note = note
  const birthday = readOptionalText(record, 'birthday', { maxLength: LIMITS.birthday, allowEmpty: true })
  if (birthday !== undefined) parsed.birthday = birthday
  return parsed
}

/**
 * 校验并归一联系人更新入参：id 必须合法；etag 可选；其余字段可选（省略/undefined 不出现，
 * 空串/[] 保留表示清空；name 如提供不得为空）。
 */
export function parseContactUpdateInput(input: unknown): ContactUpdateInput {
  const record = readRecord(input, '联系人更新参数')
  const parsed: ContactUpdateInput = { id: decodeContactId(record['id']).id }
  const etag = readOptionalEtag(record)
  if (etag !== undefined) parsed.etag = etag
  if (hasValue(record, 'name')) parsed.name = requireName(record['name'])
  const firstName = readOptionalText(record, 'firstName', { maxLength: LIMITS.firstName, allowEmpty: true })
  if (firstName !== undefined) parsed.firstName = firstName
  const lastName = readOptionalText(record, 'lastName', { maxLength: LIMITS.lastName, allowEmpty: true })
  if (lastName !== undefined) parsed.lastName = lastName
  const emails = readOptionalEmails(record)
  if (emails !== undefined) parsed.emails = emails
  const phones = readOptionalPhones(record)
  if (phones !== undefined) parsed.phones = phones
  const company = readOptionalText(record, 'company', { maxLength: LIMITS.company, allowEmpty: true })
  if (company !== undefined) parsed.company = company
  const title = readOptionalText(record, 'title', { maxLength: LIMITS.title, allowEmpty: true })
  if (title !== undefined) parsed.title = title
  const note = readOptionalText(record, 'note', { maxLength: LIMITS.note, allowEmpty: true, allowNewlines: true })
  if (note !== undefined) parsed.note = note
  const birthday = readOptionalText(record, 'birthday', { maxLength: LIMITS.birthday, allowEmpty: true })
  if (birthday !== undefined) parsed.birthday = birthday
  return parsed
}

/** 校验并归一联系人删除入参：id 合法，etag 可选。 */
export function parseContactDeleteInput(input: unknown): ContactDeleteInput {
  const record = readRecord(input, '联系人删除参数')
  const parsed: ContactDeleteInput = { id: decodeContactId(record['id']).id }
  const etag = readOptionalEtag(record)
  if (etag !== undefined) parsed.etag = etag
  return parsed
}

function parsedRecord(card: CardDavCard, maxVCardBytes?: number): ContactRecord {
  try {
    const fields = parseVCard(card.vcard, { maxBytes: maxVCardBytes }).fields
    return {
      id: encodeContactId(card.relativePath),
      name: fields.name,
      firstName: fields.firstName,
      lastName: fields.lastName,
      emails: fields.emails,
      phones: fields.phones,
      company: fields.company,
      title: fields.title,
      note: fields.note,
      birthday: fields.birthday,
      etag: card.etag,
    }
  } catch (error) {
    if (error instanceof VCardParseError) throw contactsUnavailable('通讯录服务返回的联系人数据无法解析')
    throw error
  }
}

function matchesQuery(record: ContactRecord, needle: string): boolean {
  if (needle === '') return true
  const haystack = [
    record.name,
    record.firstName,
    record.lastName,
    record.company,
    record.title,
    record.note,
    ...record.emails,
    ...record.phones,
  ].join('\n').toLowerCase()
  return haystack.includes(needle)
}

/** QQ 邮箱通讯录服务。 */
export class ContactService implements ContactOperations {
  private readonly accounts: ReturnType<typeof createAccountStore>
  private readonly fetchImpl: CardDavFetch | undefined
  private readonly timeoutMs: number | undefined
  private readonly maxResponseBytes: number | undefined
  private readonly maxVCardBytes: number | undefined
  private readonly maxXmlDepth: number | undefined
  private readonly maxXmlElements: number | undefined

  constructor(options: ContactServiceOptions) {
    if (!options || !options.credentials) throw new TypeError('createContactService 需要 credentials')
    this.accounts = createAccountStore({ credentials: options.credentials, env: options.env, now: options.now })
    this.fetchImpl = options.fetchImpl
    this.timeoutMs = options.timeoutMs
    this.maxResponseBytes = options.maxResponseBytes
    this.maxVCardBytes = options.maxVCardBytes
    this.maxXmlDepth = options.maxXmlDepth
    this.maxXmlElements = options.maxXmlElements
  }

  async listContacts(query: ContactListQuery = {}, options: ContactCallOptions = {}): Promise<ContactListResult> {
    const input = readRecord(query, '联系人查询参数')
    let searchText = ''
    if (input['query'] !== undefined && input['query'] !== null) {
      if (typeof input['query'] !== 'string') throw invalidInput('查询参数 query 必须是字符串')
      searchText = input['query'].trim().toLowerCase()
    }
    let limit = DEFAULT_CONTACT_PAGE_SIZE
    if (input['limit'] !== undefined && input['limit'] !== null) {
      const raw = input['limit']
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
        throw invalidInput('查询参数 limit 必须是正整数')
      }
      limit = Math.min(raw, MAX_CONTACT_PAGE_SIZE)
    }
    let offset = 0
    if (input['offset'] !== undefined && input['offset'] !== null) {
      const raw = input['offset']
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) {
        throw invalidInput('查询参数 offset 必须是非负整数')
      }
      offset = raw
    }

    const { client, location } = await this.connect(options)
    const cards = await client.listCards(location, { signal: options.signal })
    const records = cards.map(card => parsedRecord(card, this.maxVCardBytes))
    const matched = records.filter(record => matchesQuery(record, searchText))
    matched.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id))
    const page = matched.slice(offset, offset + limit)
    return {
      contacts: page,
      total: matched.length,
      offset,
      limit,
      hasMore: offset + page.length < matched.length,
    }
  }

  async getContact(id: string, options: ContactCallOptions = {}): Promise<ContactRecord> {
    const decoded = decodeContactId(validateContactId(id))
    const { client, location } = await this.connect(options)
    const card = await client.getCard(location, decoded.relativePath, { signal: options.signal })
    if (card === null) throw contactNotFound()
    return parsedRecord(card, this.maxVCardBytes)
  }

  async createContact(input: ContactInput, options: ContactCallOptions = {}): Promise<ContactRecord> {
    const parsed = parseContactCreateInput(input)
    const fields: ContactFields = {
      name: parsed.name,
      firstName: parsed.firstName ?? '',
      lastName: parsed.lastName ?? '',
      emails: parsed.emails ?? [],
      phones: parsed.phones ?? [],
      company: parsed.company ?? '',
      title: parsed.title ?? '',
      note: parsed.note ?? '',
      birthday: parsed.birthday ?? '',
    }
    const { client, location } = await this.connect(options)
    const uid = randomUUID().toUpperCase()
    const vcard = buildVCard(fields, uid)
    const card = await client.createCard(location, vcard, { signal: options.signal })
    return parsedRecord(card, this.maxVCardBytes)
  }

  async updateContact(input: ContactUpdateInput, options: ContactCallOptions = {}): Promise<ContactRecord> {
    const parsed = parseContactUpdateInput(input)
    const decoded = decodeContactId(parsed.id)
    const etag = parsed.etag
    const patch: ContactFieldPatch = {}
    if (parsed.name !== undefined) patch.name = parsed.name
    if (parsed.firstName !== undefined) patch.firstName = parsed.firstName
    if (parsed.lastName !== undefined) patch.lastName = parsed.lastName
    if (parsed.emails !== undefined) patch.emails = parsed.emails
    if (parsed.phones !== undefined) patch.phones = parsed.phones
    if (parsed.company !== undefined) patch.company = parsed.company
    if (parsed.title !== undefined) patch.title = parsed.title
    if (parsed.note !== undefined) patch.note = parsed.note
    if (parsed.birthday !== undefined) patch.birthday = parsed.birthday

    const { client, location } = await this.connect(options)
    const current = await client.getCard(location, decoded.relativePath, { signal: options.signal })
    if (current === null) throw contactNotFound()
    const currentEtag = requireCurrentEtag(current.etag)
    if (etag !== undefined && currentEtag !== etag) throw contactConflict()
    let vcard: string
    try {
      vcard = updateVCard(current.vcard, patch)
    } catch (error) {
      if (error instanceof VCardParseError) throw contactsUnavailable('通讯录服务返回的联系人数据无法解析')
      throw error
    }
    const updated = await client.updateCard(location, decoded.relativePath, vcard, currentEtag, { signal: options.signal })
    return parsedRecord(updated, this.maxVCardBytes)
  }

  async deleteContact(input: ContactDeleteInput, options: ContactCallOptions = {}): Promise<ContactDeleteResult> {
    const parsed = parseContactDeleteInput(input)
    const decoded = decodeContactId(parsed.id)
    const etag = parsed.etag
    const { client, location } = await this.connect(options)
    // 删除前先读当前卡取得服务端 etag；绝不凭缺失或过期的客户端 etag 直接 DELETE。
    const current = await client.getCard(location, decoded.relativePath, { signal: options.signal })
    if (current === null) throw contactNotFound()
    const currentEtag = requireCurrentEtag(current.etag)
    if (etag !== undefined && currentEtag !== etag) throw contactConflict()
    await client.deleteCard(location, decoded.relativePath, currentEtag, { signal: options.signal })
    return { id: decoded.id }
  }

  /** 解析当前账户并建立一次性的 CardDAV 客户端；未配置账户时给 NOT_CONFIGURED。 */
  private async connect(
    options: ContactCallOptions,
  ): Promise<{ client: CardDavClient; location: CardDavLocation }> {
    const account = await this.accounts.resolve()
    if (account === null) {
      throw new EmailError('NOT_CONFIGURED', '尚未配置邮箱账户，请先填写邮箱地址和授权码', 400)
    }
    const client = new CardDavClient({
      address: account.address,
      authCode: account.authCode,
      ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      ...(this.timeoutMs === undefined ? {} : { timeoutMs: this.timeoutMs }),
      ...(this.maxResponseBytes === undefined ? {} : { maxResponseBytes: this.maxResponseBytes }),
      ...(this.maxVCardBytes === undefined ? {} : { maxVCardBytes: this.maxVCardBytes }),
      ...(this.maxXmlDepth === undefined ? {} : { maxXmlDepth: this.maxXmlDepth }),
      ...(this.maxXmlElements === undefined ? {} : { maxXmlElements: this.maxXmlElements }),
    })
    const location = await client.discover({ signal: options.signal })
    return { client, location }
  }
}

/** 宿主装配入口：`createContactService({ credentials, env, fetchImpl? })`。 */
export function createContactService(options: ContactServiceOptions): ContactService {
  return new ContactService(options)
}
