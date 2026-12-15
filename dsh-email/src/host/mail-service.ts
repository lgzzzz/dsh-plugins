/**
 * QQ 邮箱核心服务：实现 `service-contract.ts` 的 {@link MailOperations}。
 *
 * 设计要点：
 * - 所有 IMAP 操作串行执行（一个 Promise 队列），连接惰性建立、空闲 60 秒后自动断开、
 *   断开或出错后下一次操作自动重连；SMTP transporter 按账户缓存，close() 时统一关闭。
 * - 账户在每次操作时从凭据记录 / 环境变量重新解析，保存或清除账户后立即关闭旧连接。
 * - 上游错误统一归一成 `EmailError`，消息可展示且经脱敏，绝不包含授权码。
 * - 发送：nodemailer 生成同一份 MIME；Bcc 只进 SMTP 信封不进邮件头；发送成功后把同一份
 *   MIME 追加到已发送（\Seen），追加失败只记 warning；带 draftUid 时发送成功后删除草稿，
 *   删除失败同样只记 warning，不把已发送说成失败。
 */

import type {
  AccountInput,
  AccountSummary,
  ConnectionTestResult,
  DraftContent,
  DraftInput,
  DraftSaveResult,
  EmailAddress,
  FolderInfo,
  FolderRole,
  MessageDetail,
  MessageListQuery,
  MessageListResult,
  MessageSummary,
  PreparedReply,
  ReplyInput,
  ReplyMode,
  SendInput,
  SendResult,
  UpdateMessageInput,
  UpdateMessageResult,
} from '../protocol.ts'
import {
  DEFAULT_PAGE_SIZE,
  INBOX_PATH,
  MAX_PAGE_SIZE,
  QQ_IMAP_HOST,
  QQ_IMAP_PORT,
  QQ_SMTP_HOST,
  QQ_SMTP_PORT,
  isRecord,
} from '../protocol.ts'
import { createAccountStore } from './account.ts'
import type { AccountStore, CredentialStore, ResolvedAccount } from './account.ts'
import { EmailError, messageOf } from './errors.ts'
import type { AttachmentDownload, MailOperations } from './service-contract.ts'
import { pickFolderPath, sortFolders, toFolderInfo } from './folders.ts'
import type { MailboxEntry } from './folders.ts'
import {
  buildMimeMessage,
  buildPreparedReply,
  formatAddressList,
  htmlToPlainText,
  normalizeComposeFields,
  parseRawMail,
} from './mime.ts'
import type { ParsedMailContent } from './mime.ts'
import { defaultImapFactory, defaultSmtpFactory } from './transport.ts'
import type {
  ImapAppendResult,
  ImapBodyPart,
  ImapConnection,
  ImapConnectionConfig,
  ImapEnvelopeAddress,
  ImapFetchQuery,
  ImapMailbox,
  ImapMessage,
  ImapSearchQuery,
  SmtpConnectionConfig,
  SmtpConnectionLike,
  SmtpMailInfo,
} from './transport.ts'
import { isValidEmailAddress, redactSecret, sanitizeErrorText } from './util.ts'

/** 空闲多久后主动断开 IMAP 连接（毫秒）。 */
const DEFAULT_IDLE_TIMEOUT_MS = 60_000
/** 文件夹用途缓存时间：避免每次发送 / 存草稿都重新 LIST。 */
const FOLDER_CACHE_TTL_MS = 60_000

/** 列表 / 摘要需要的 IMAP FETCH 项（不拉正文）。 */
const SUMMARY_FETCH_QUERY: ImapFetchQuery = {
  uid: true,
  flags: true,
  envelope: true,
  internalDate: true,
  size: true,
  bodyStructure: true,
}

/** 搜索降级路径需要正文时额外带上原始 MIME。 */
const SOURCE_FETCH_QUERY: ImapFetchQuery = { ...SUMMARY_FETCH_QUERY, source: true }

/** 创建 `MailService` 的参数；`credentials`、`env`、`now`、`onWarn` 供宿主装配，其余为测试缝。 */
export interface MailServiceOptions {
  credentials: CredentialStore
  env?: Record<string, string | undefined>
  now?: () => Date
  onWarn?: (message: string) => void
  imapFactory?: (config: ImapConnectionConfig) => ImapConnection
  smtpFactory?: (config: SmtpConnectionConfig) => SmtpConnectionLike
  idleTimeoutMs?: number
}

interface FolderCache {
  key: string
  at: number
  entries: MailboxEntry[]
}

/** 邮箱核心服务。 */
export class MailService implements MailOperations {
  private readonly accounts: AccountStore
  private readonly now: () => Date
  private readonly onWarn: (message: string) => void
  private readonly imapFactory: (config: ImapConnectionConfig) => ImapConnection
  private readonly smtpFactory: (config: SmtpConnectionConfig) => SmtpConnectionLike
  private readonly idleTimeoutMs: number

  private tail: Promise<void> = Promise.resolve()
  private imap: ImapConnection | null = null
  private imapKey: string | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private lastActivity = 0
  private smtp: SmtpConnectionLike | null = null
  private smtpKey: string | null = null
  private folderCache: FolderCache | null = null

  constructor(options: MailServiceOptions) {
    if (!options || !options.credentials) throw new TypeError('createMailService 需要 credentials')
    this.accounts = createAccountStore({ credentials: options.credentials, env: options.env, now: options.now })
    this.now = options.now ?? (() => new Date())
    this.onWarn = options.onWarn ?? (() => {})
    this.imapFactory = options.imapFactory ?? defaultImapFactory
    this.smtpFactory = options.smtpFactory ?? defaultSmtpFactory
    this.idleTimeoutMs = typeof options.idleTimeoutMs === 'number' && options.idleTimeoutMs >= 0 ? options.idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS
  }

  // -------------------------------------------------------------------------
  // 账户
  // -------------------------------------------------------------------------

  async accountSummary(): Promise<AccountSummary> {
    return this.accounts.summary()
  }

  async saveAccount(input: AccountInput): Promise<AccountSummary> {
    return this.runExclusive(async () => {
      const summary = await this.accounts.save(input)
      await this.disconnectImap()
      this.closeSmtp()
      return summary
    })
  }

  async clearAccount(): Promise<AccountSummary> {
    return this.runExclusive(async () => {
      const summary = await this.accounts.clear()
      await this.disconnectImap()
      this.closeSmtp()
      return summary
    })
  }

  async testConnection(input?: AccountInput): Promise<ConnectionTestResult> {
    const resolved = await this.resolveTestAccount(input)
    if (!resolved) {
      const message = '尚未配置邮箱账户，请先填写邮箱地址与授权码'
      return { ok: false, imap: { ok: false, message }, smtp: { ok: false, message } }
    }
    const [imap, smtp] = await Promise.all([this.testImap(resolved), this.testSmtp(resolved)])
    return { ok: imap.ok && smtp.ok, imap, smtp }
  }

  private async resolveTestAccount(input: AccountInput | undefined): Promise<{ address: string; authCode: string } | null> {
    const base = await this.accounts.resolve()
    if (input === undefined || input === null) return base ? { address: base.address, authCode: base.authCode } : null
    if (!isRecord(input)) throw new EmailError('INVALID_INPUT', '账户设置格式不正确')
    const rawAddress = typeof input.address === 'string' ? input.address.trim() : ''
    const rawAuthCode = typeof input.authCode === 'string' ? input.authCode.trim() : ''
    if (rawAddress === '' && rawAuthCode === '') {
      return base ? { address: base.address, authCode: base.authCode } : null
    }
    if (typeof input.address !== 'undefined' && typeof input.address !== 'string') {
      throw new EmailError('INVALID_INPUT', '邮箱地址格式不正确')
    }
    if (typeof input.authCode !== 'undefined' && input.authCode !== null && typeof input.authCode !== 'string') {
      throw new EmailError('INVALID_INPUT', '授权码格式不正确')
    }
    const address = rawAddress || base?.address || ''
    if (!isValidEmailAddress(address)) throw new EmailError('INVALID_INPUT', '请填写有效的 QQ 邮箱地址')
    const authCode = rawAuthCode || base?.authCode || ''
    if (authCode === '') throw new EmailError('INVALID_INPUT', '请填写 QQ 邮箱授权码')
    return { address, authCode }
  }

  private async testImap(account: { address: string; authCode: string }): Promise<{ ok: boolean; message: string }> {
    let client: ImapConnection | null = null
    let connected = false
    try {
      client = this.imapFactory({ host: QQ_IMAP_HOST, port: QQ_IMAP_PORT, secure: true, user: account.address, pass: account.authCode })
      client.on('error', () => {})
      await client.connect()
      connected = true
      return { ok: true, message: 'IMAP 连接与认证成功' }
    } catch (error) {
      return { ok: false, message: this.describeConnectionFailure('IMAP', error, account.authCode) }
    } finally {
      if (client) {
        if (connected && client.usable !== false) {
          try {
            await client.logout()
          } catch {
            // 测试连接的收尾失败不影响结果。
          }
        }
        try {
          client.close()
        } catch {
          // 忽略关闭失败。
        }
      }
    }
  }

  private async testSmtp(account: { address: string; authCode: string }): Promise<{ ok: boolean; message: string }> {
    let smtp: SmtpConnectionLike | null = null
    try {
      smtp = this.smtpFactory({ host: QQ_SMTP_HOST, port: QQ_SMTP_PORT, secure: true, user: account.address, pass: account.authCode })
      const verified = await smtp.verify()
      if (verified === false) return { ok: false, message: 'SMTP 连接与认证失败，请检查邮箱地址与授权码' }
      return { ok: true, message: 'SMTP 连接与认证成功' }
    } catch (error) {
      return { ok: false, message: this.describeConnectionFailure('SMTP', error, account.authCode) }
    } finally {
      if (smtp) {
        try {
          smtp.close()
        } catch {
          // 忽略关闭失败。
        }
      }
    }
  }

  private describeConnectionFailure(protocol: 'IMAP' | 'SMTP', error: unknown, secret: string): string {
    const record = error as { code?: unknown; responseCode?: unknown; serverResponseCode?: unknown; authenticationFailed?: unknown; message?: unknown; response?: unknown; responseText?: unknown } | null
    const raw = messageOf(error)
    const extra = typeof record?.response === 'string' ? record.response : typeof record?.responseText === 'string' ? record.responseText : ''
    const combined = extra.trim() !== '' && !raw.includes(extra.trim()) ? `${raw} ${extra}` : raw
    const authFailed = record?.authenticationFailed === true
      || String(record?.code ?? '').toUpperCase() === 'EAUTH'
      || String(record?.code ?? '').toUpperCase() === 'AUTHENTICATIONFAILURE'
      || String(record?.responseCode ?? '') === '535'
      || record?.serverResponseCode === 'AUTHENTICATIONFAILED'
      || /authenticationfailed|authentication failed|login failed|invalid credentials|auth(?:entication)? fail/i.test(combined)
    if (authFailed) return `${protocol} 登录失败，请检查邮箱地址与授权码（授权码不是 QQ 密码）`
    const detail = sanitizeErrorText(combined, secret)
    if (detail === '' || detail === '未知错误') return `${protocol} 连接失败，请稍后重试`
    return `${protocol} 连接失败：${detail}`
  }

  // -------------------------------------------------------------------------
  // 文件夹
  // -------------------------------------------------------------------------

  async listFolders(): Promise<FolderInfo[]> {
    return this.withImap(async client => {
      let entries: ImapMailbox[]
      try {
        entries = await client.list({ statusQuery: { messages: true, unseen: true } })
      } catch (error) {
        if (error instanceof EmailError) throw error
        if (client.usable === false || isConnectionFailure(error)) throw error
        // 部分服务器不支持 LIST-STATUS：退回普通 LIST，再逐个 STATUS。
        entries = await client.list()
      }
      const folders: FolderInfo[] = []
      for (const entry of entries) {
        if (!entry || typeof entry.path !== 'string' || entry.path === '') continue
        if (hasFlag(entry.flags, '\\NonExistent')) continue
        let status = entry.status
        if (!status) {
          const fetched = await client.status(entry.path, { messages: true, unseen: true })
          status = fetched === false ? undefined : fetched
        }
        folders.push(toFolderInfo(entry, status))
      }
      return sortFolders(folders)
    })
  }

  private async resolveRolePath(client: ImapConnection, role: FolderRole): Promise<string | null> {
    const key = this.imapKey ?? ''
    const nowMs = Date.now()
    if (!this.folderCache || this.folderCache.key !== key || nowMs - this.folderCache.at > FOLDER_CACHE_TTL_MS) {
      const entries = await client.list()
      this.folderCache = { key, at: nowMs, entries }
    }
    return pickFolderPath(this.folderCache.entries, role)
  }

  // -------------------------------------------------------------------------
  // 列表
  // -------------------------------------------------------------------------

  async listMessages(input: MessageListQuery): Promise<MessageListResult> {
    const query: Partial<MessageListQuery> = isRecord(input) ? input : {}
    const folder = readFolderWithFallback(query.folder, INBOX_PATH)
    const limit = normalizeLimit(query.limit)
    const offset = normalizeOffset(query.offset)
    const unreadOnly = readBoolean(query.unreadOnly)
    const searchText = typeof query.query === 'string' ? query.query.trim() : ''
    if (query.query !== undefined && query.query !== null && typeof query.query !== 'string') {
      throw new EmailError('INVALID_INPUT', '搜索关键词格式不正确')
    }
    return this.withImap(async client => {
      return this.withFolder(client, folder, async () => {
        const mailbox = client.mailbox
        const total = mailbox !== false && typeof mailbox?.exists === 'number'
          ? mailbox.exists
          : await this.folderTotal(client, folder)
        if (!unreadOnly && searchText === '') {
          const end = Math.max(0, total - offset)
          const start = Math.max(1, end - limit + 1)
          let messages: MessageSummary[] = []
          if (end > 0 && start <= end) {
            const fetched = await this.collect(client.fetch(`${start}:${end}`, SUMMARY_FETCH_QUERY))
            messages = fetched.map(message => summaryFromMessage(message, folder)).sort((a, b) => b.uid - a.uid)
          }
          return { folder, total, matched: total, offset, limit, messages }
        }
        const filtered = await this.filteredMessages(client, folder, { unreadOnly, searchText, offset, limit })
        return { folder, total, matched: filtered.matched, offset, limit, messages: filtered.messages }
      })
    })
  }

  private async filteredMessages(
    client: ImapConnection,
    folder: string,
    options: { unreadOnly: boolean; searchText: string; offset: number; limit: number },
  ): Promise<{ matched: number; messages: MessageSummary[] }> {
    const { unreadOnly, searchText, offset, limit } = options
    const searchQuery: ImapSearchQuery = {}
    if (unreadOnly) searchQuery.seen = false
    if (searchText !== '') {
      searchQuery.or = [{ subject: searchText }, { from: searchText }, { body: searchText }]
    }
    let searched: number[] | null = null
    try {
      const found = await client.search(searchQuery, { uid: true })
      if (Array.isArray(found)) searched = found
    } catch (error) {
      if (isSearchUnsupported(error)) searched = null
      else throw error
    }
    if (searched !== null) {
      const sorted = [...new Set(searched.filter(uid => Number.isInteger(uid) && uid > 0))].sort((a, b) => b - a)
      const pageUids = sorted.slice(offset, offset + limit)
      const messages = pageUids.length === 0 ? [] : await this.fetchSummariesByUid(client, folder, pageUids)
      return { matched: sorted.length, messages }
    }
    // 搜索不可用时的降级：扫描整个文件夹在本地过滤，保证 matched 精确。
    const query = searchText === '' ? SUMMARY_FETCH_QUERY : SOURCE_FETCH_QUERY
    const all = await this.collect(client.fetch('1:*', query))
    const needle = searchText.toLowerCase()
    const matched: MessageSummary[] = []
    for (const message of all) {
      let summary = summaryFromMessage(message, folder)
      let parsed: ParsedMailContent | null = null
      if (searchText !== '') {
        parsed = await this.tryParseMessageSource(message)
        if (parsed) {
          if (summary.subject === '' && parsed.subject !== '') summary = { ...summary, subject: parsed.subject }
          if (summary.from.length === 0 && parsed.from.length > 0) summary = { ...summary, from: parsed.from }
        }
      }
      if (unreadOnly && summary.seen) continue
      if (needle !== '') {
        const subjectHit = summary.subject.toLowerCase().includes(needle)
        const fromHit = summary.from.some(address => address.name.toLowerCase().includes(needle) || address.address.toLowerCase().includes(needle))
        let bodyHit = false
        if (!subjectHit && !fromHit && parsed) {
          bodyHit = parsed.text.toLowerCase().includes(needle)
          if (!bodyHit && parsed.html) bodyHit = htmlToPlainText(parsed.html).toLowerCase().includes(needle)
        }
        if (!subjectHit && !fromHit && !bodyHit) continue
      }
      matched.push(summary)
    }
    matched.sort((a, b) => b.uid - a.uid)
    return { matched: matched.length, messages: matched.slice(offset, offset + limit) }
  }

  private async fetchSummariesByUid(client: ImapConnection, folder: string, uids: readonly number[]): Promise<MessageSummary[]> {
    if (uids.length === 0) return []
    const range = [...uids].sort((a, b) => a - b).join(',')
    const fetched = await this.collect(client.fetch(range, SUMMARY_FETCH_QUERY, { uid: true }))
    const byUid = new Map<number, MessageSummary>()
    for (const message of fetched) byUid.set(message.uid, summaryFromMessage(message, folder))
    return uids.map(uid => byUid.get(uid)).filter((value): value is MessageSummary => value !== undefined)
  }

  private async folderTotal(client: ImapConnection, folder: string): Promise<number> {
    const status = await client.status(folder, { messages: true })
    return status === false ? 0 : typeof status.messages === 'number' ? status.messages : 0
  }

  private async collect(iterable: AsyncIterable<ImapMessage>): Promise<ImapMessage[]> {
    const out: ImapMessage[] = []
    for await (const message of iterable) out.push(message)
    return out
  }

  private async tryParseMessageSource(message: ImapMessage): Promise<ParsedMailContent | null> {
    const source = message.source
    if (!source || !Buffer.isBuffer(source) || source.length === 0) return null
    try {
      return await parseRawMail(source)
    } catch {
      return null
    }
  }

  // -------------------------------------------------------------------------
  // 读取
  // -------------------------------------------------------------------------

  async readMessage(folder: string, uid: number, options?: { markSeen?: boolean }): Promise<MessageDetail> {
    const folderPath = requireFolderPath(folder)
    const uidValue = normalizeUid(uid)
    const markSeen = options?.markSeen !== false
    return this.withImap(async (client, account) => this.readMessageInternal(client, account, folderPath, uidValue, markSeen))
  }

  private async readMessageInternal(
    client: ImapConnection,
    _account: ResolvedAccount,
    folder: string,
    uid: number,
    markSeen: boolean,
  ): Promise<MessageDetail> {
    return this.withFolder(client, folder, async () => {
      const message = await client.fetchOne(
        String(uid),
        { ...SUMMARY_FETCH_QUERY, source: true },
        { uid: true },
      )
      if (!message) throw new EmailError('NOT_FOUND', `找不到邮件（${folder} #${uid}）`)
      const parsed = await this.parseMessageSource(message)
      const summary = summaryFromMessage(message, folder)
      const detail: MessageDetail = {
        ...summary,
        subject: parsed.subject !== '' ? parsed.subject : summary.subject,
        from: parsed.from.length > 0 ? parsed.from : summary.from,
        to: parsed.to.length > 0 ? parsed.to : summary.to,
        date: parsed.date ?? summary.date,
        hasAttachments: summary.hasAttachments || parsed.attachments.some(attachment => !attachment.inline),
        cc: parsed.cc,
        bcc: parsed.bcc,
        replyTo: parsed.replyTo,
        messageId: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        references: parsed.references,
        text: parsed.text,
        html: parsed.html,
        attachments: parsed.attachments.map(attachment => ({
          index: attachment.index,
          filename: attachment.filename,
          contentType: attachment.contentType,
          size: attachment.size,
          inline: attachment.inline,
        })),
      }
      const flags = flagsOf(message)
      if (markSeen && !hasFlag(flags, '\\Seen')) {
        const updated = await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true })
        if (updated === false) throw new EmailError('IMAP_ERROR', '标记邮件为已读失败')
        detail.seen = true
      }
      return detail
    })
  }

  private async parseMessageSource(message: ImapMessage): Promise<ParsedMailContent> {
    const source = message.source
    if (!source || !Buffer.isBuffer(source) || source.length === 0) {
      throw new EmailError('IMAP_ERROR', '无法读取邮件内容：服务器没有返回原始邮件')
    }
    try {
      return await parseRawMail(source)
    } catch (error) {
      throw new EmailError('IMAP_ERROR', `邮件内容解析失败：${sanitizeErrorText(messageOf(error), undefined, 160)}`)
    }
  }

  async readAttachment(folder: string, uid: number, index: number): Promise<AttachmentDownload> {
    const folderPath = requireFolderPath(folder)
    const uidValue = normalizeUid(uid)
    const indexValue = normalizeAttachmentIndex(index)
    return this.withImap(async client => {
      return this.withFolder(client, folderPath, async () => {
        const message = await client.fetchOne(String(uidValue), { uid: true, source: true }, { uid: true })
        if (!message) throw new EmailError('NOT_FOUND', `找不到邮件（${folderPath} #${uidValue}）`)
        const parsed = await this.parseMessageSource(message)
        const attachment = parsed.attachments[indexValue]
        if (!attachment) throw new EmailError('NOT_FOUND', '找不到该附件')
        return {
          filename: attachment.filename,
          contentType: attachment.contentType,
          content: Buffer.from(attachment.content),
        }
      })
    })
  }

  // -------------------------------------------------------------------------
  // 草稿
  // -------------------------------------------------------------------------

  async readDraft(folder: string, uid: number): Promise<DraftContent> {
    const uidValue = normalizeUid(uid)
    const folderValue = typeof folder === 'string' ? folder.trim() : ''
    return this.withImap(async client => {
      const target = folderValue !== '' ? folderValue : await this.resolveRolePath(client, 'drafts')
      if (!target) throw new EmailError('FOLDER_NOT_FOUND', '未找到草稿箱文件夹')
      return this.readDraftInternal(client, target, uidValue)
    })
  }

  private async readDraftInternal(client: ImapConnection, folder: string, uid: number): Promise<DraftContent> {
    return this.withFolder(client, folder, async () => {
      const message = await client.fetchOne(
        String(uid),
        { uid: true, flags: true, envelope: true, internalDate: true, size: true, bodyStructure: true, source: true },
        { uid: true },
      )
      if (!message) throw new EmailError('NOT_FOUND', `找不到草稿（${folder} #${uid}）`)
      const parsed = await this.parseMessageSource(message)
      return {
        draftUid: uid,
        folder,
        to: formatAddressList(parsed.to),
        cc: formatAddressList(parsed.cc),
        bcc: formatAddressList(parsed.bcc),
        subject: parsed.subject,
        text: parsed.text,
        attachments: parsed.attachments.map(attachment => ({
          filename: attachment.filename,
          contentType: attachment.contentType,
          dataBase64: attachment.content.toString('base64'),
        })),
        inReplyTo: parsed.inReplyTo,
        references: parsed.references,
      }
    })
  }

  async saveDraft(input: DraftInput): Promise<DraftSaveResult> {
    if (!isRecord(input)) throw new EmailError('INVALID_INPUT', '草稿参数格式不正确')
    normalizeOptionalUid(input.draftUid)
    return this.withImap(async (client, account) => this.saveDraftInternal(client, account, input))
  }

  private async saveDraftInternal(client: ImapConnection, account: ResolvedAccount, input: DraftInput): Promise<DraftSaveResult> {
    const draftUid = normalizeOptionalUid(input.draftUid)
    const fields = normalizeComposeFields({
      to: input.to,
      cc: input.cc,
      bcc: input.bcc,
      subject: input.subject,
      text: input.text,
      attachments: input.attachments,
      inReplyTo: input.inReplyTo,
      references: input.references,
    })
    const draftsPath = await this.resolveRolePath(client, 'drafts')
    if (!draftsPath) throw new EmailError('FOLDER_NOT_FOUND', '未找到草稿箱文件夹（Drafts）')
    const built = await buildMimeMessage({
      account: { address: account.address, displayName: account.displayName },
      to: fields.to,
      cc: fields.cc,
      bcc: fields.bcc,
      subject: fields.subject,
      text: fields.text,
      attachments: fields.attachments,
      inReplyTo: fields.inReplyTo,
      references: fields.references,
      date: this.now(),
      keepBcc: true,
    })
    const appended = await client.append(draftsPath, built.raw, ['\\Draft'], this.now())
    if (!appended) throw new EmailError('IMAP_ERROR', '保存草稿失败：服务器拒绝了 APPEND 请求')
    const newUid = await this.resolveAppendedUid(client, draftsPath, appended)
    const warnings: string[] = []
    let replacedUid: number | null = null
    if (draftUid !== null) {
      if (draftUid === newUid) {
        warnings.push(`新旧草稿 UID 相同（${newUid}），已跳过旧草稿删除`)
      } else {
        try {
          const deleted = await this.withFolder(client, draftsPath, async () => {
            const result = await client.messageDelete(String(draftUid), { uid: true })
            return result !== false
          })
          if (deleted) replacedUid = draftUid
          else this.warn(warnings, `新草稿已保存，但旧草稿（UID ${draftUid}）未能删除，请手动清理`)
        } catch (error) {
          if (isConnectionFailure(error) || (this.imap && this.imap.usable === false)) await this.disconnectImap()
          this.warn(warnings, `新草稿已保存，但旧草稿（UID ${draftUid}）删除失败：${this.friendlyError(error, account)}`)
        }
      }
    }
    return { uid: newUid, folder: draftsPath, replacedUid, warnings }
  }

  private async resolveAppendedUid(client: ImapConnection, folder: string, appended: ImapAppendResult): Promise<number> {
    if (typeof appended.uid === 'number' && Number.isInteger(appended.uid) && appended.uid > 0) return appended.uid
    return this.withFolder(client, folder, async () => {
      if (typeof appended.seq === 'number' && appended.seq > 0) {
        const message = await client.fetchOne(String(appended.seq), { uid: true })
        if (message && typeof message.uid === 'number') return message.uid
      }
      const latest = await client.fetchOne('*', { uid: true })
      if (latest && typeof latest.uid === 'number') return latest.uid
      throw new EmailError('IMAP_ERROR', '无法确定新草稿的 UID')
    })
  }

  // -------------------------------------------------------------------------
  // 回复 / 转发
  // -------------------------------------------------------------------------

  async prepareReply(input: ReplyInput): Promise<PreparedReply> {
    if (!isRecord(input)) throw new EmailError('INVALID_INPUT', '回复参数格式不正确')
    return this.withImap(async (client, account) => this.prepareReplyInternal(client, account, input))
  }

  private async prepareReplyInternal(client: ImapConnection, account: ResolvedAccount, input: ReplyInput): Promise<PreparedReply> {
    const folder = requireFolderPath(input.folder)
    const uid = normalizeUid(input.uid)
    const mode = normalizeReplyMode(input.mode)
    if (input.locale !== undefined && input.locale !== null && input.locale !== 'zh' && input.locale !== 'en') {
      throw new EmailError('INVALID_INPUT', 'locale 只能是 zh 或 en')
    }
    if (input.text !== undefined && input.text !== null && typeof input.text !== 'string') {
      throw new EmailError('INVALID_INPUT', '回复正文格式不正确')
    }
    const detail = await this.readMessageInternal(client, account, folder, uid, false)
    return buildPreparedReply({
      message: detail,
      mode,
      locale: input.locale === 'en' ? 'en' : 'zh',
      accountAddress: account.address,
      userText: typeof input.text === 'string' ? input.text : '',
    })
  }

  async createReplyDraft(input: ReplyInput): Promise<DraftSaveResult> {
    if (!isRecord(input)) throw new EmailError('INVALID_INPUT', '回复参数格式不正确')
    const draftUid = normalizeOptionalUid(input.draftUid)
    return this.withImap(async (client, account) => {
      const prepared = await this.prepareReplyInternal(client, account, input)
      return this.saveDraftInternal(client, account, {
        to: prepared.to,
        cc: prepared.cc,
        bcc: prepared.bcc,
        subject: prepared.subject,
        text: prepared.text,
        attachments: input.attachments,
        inReplyTo: prepared.inReplyTo,
        references: prepared.references,
        draftUid: draftUid === null ? undefined : draftUid,
      })
    })
  }

  // -------------------------------------------------------------------------
  // 发送
  // -------------------------------------------------------------------------

  async send(input: SendInput): Promise<SendResult> {
    return this.runExclusive(async () => {
      const account = await this.requireAccount()
      try {
        return await this.sendInternal(account, input)
      } catch (error) {
        if (error instanceof EmailError) throw error
        this.closeSmtp()
        throw this.normalizeSmtpError(error, account)
      } finally {
        if (this.imap) this.touchIdle()
        else this.clearIdleTimer()
      }
    })
  }

  private async sendInternal(account: ResolvedAccount, input: SendInput): Promise<SendResult> {
    if (!isRecord(input)) throw new EmailError('INVALID_INPUT', '发送参数格式不正确')
    const draftUid = normalizeOptionalUid(input.draftUid)
    let toRaw: unknown = input.to
    let ccRaw: unknown = input.cc
    let bccRaw: unknown = input.bcc
    let subjectRaw: unknown = input.subject
    let textRaw: unknown = input.text
    let attachmentsRaw: unknown = input.attachments
    let inReplyToRaw: unknown = input.inReplyTo
    let referencesRaw: unknown = input.references
    const providedRecipients = [input.to, input.cc, input.bcc].some(value => typeof value === 'string' && value.trim() !== '')
    if (draftUid !== null && !providedRecipients) {
      // 只给 draftUid（例如 email_send 发草稿）：从服务器草稿箱读取内容再发送。
      const client = await this.getImap(account)
      const draftsPath = await this.resolveRolePath(client, 'drafts')
      if (!draftsPath) throw new EmailError('FOLDER_NOT_FOUND', '未找到草稿箱文件夹，无法发送该草稿')
      const draft = await this.readDraftInternal(client, draftsPath, draftUid)
      toRaw = draft.to
      ccRaw = draft.cc ?? ''
      bccRaw = draft.bcc ?? ''
      if (typeof subjectRaw !== 'string' || subjectRaw.trim() === '') subjectRaw = draft.subject ?? ''
      if (typeof textRaw !== 'string' || textRaw === '') textRaw = draft.text
      if (attachmentsRaw === undefined || attachmentsRaw === null) attachmentsRaw = draft.attachments
      if (inReplyToRaw === undefined || inReplyToRaw === null) inReplyToRaw = draft.inReplyTo
      if (referencesRaw === undefined || referencesRaw === null) referencesRaw = draft.references
    }
    const fields = normalizeComposeFields({
      to: toRaw,
      cc: ccRaw,
      bcc: bccRaw,
      subject: subjectRaw,
      text: textRaw,
      attachments: attachmentsRaw,
      inReplyTo: inReplyToRaw,
      references: referencesRaw,
    })
    if (fields.to.length + fields.cc.length + fields.bcc.length === 0) {
      throw new EmailError('INVALID_INPUT', '请至少填写一个收件人')
    }
    const built = await buildMimeMessage({
      account: { address: account.address, displayName: account.displayName },
      to: fields.to,
      cc: fields.cc,
      bcc: fields.bcc,
      subject: fields.subject,
      text: fields.text,
      attachments: fields.attachments,
      inReplyTo: fields.inReplyTo,
      references: fields.references,
      date: this.now(),
      keepBcc: false,
    })
    if (built.envelope.to.length === 0) {
      const seen = new Set<string>()
      const recipients: string[] = []
      for (const address of [...fields.to, ...fields.cc, ...fields.bcc]) {
        const key = address.address.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        recipients.push(address.address)
      }
      built.envelope.to = recipients
    }
    let info: SmtpMailInfo
    try {
      const smtp = this.getSmtp(account)
      info = await smtp.sendMail({ envelope: built.envelope, raw: built.raw })
    } catch (error) {
      this.closeSmtp()
      throw this.normalizeSmtpError(error, account)
    }
    let accepted = Array.isArray(info?.accepted) ? info.accepted.map(String) : []
    const rejected = Array.isArray(info?.rejected) ? info.rejected.map(String) : []
    if (accepted.length === 0 && rejected.length === 0) accepted = built.envelope.to.slice()
    if (accepted.length === 0 && rejected.length > 0) {
      throw new EmailError('SMTP_ERROR', `邮件发送失败：所有收件人都被服务器拒绝（${rejected.map(item => redactSecret(item, account.authCode)).join(', ')}）`)
    }
    const response = typeof info?.response === 'string' ? info.response : ''
    const warnings: string[] = []

    // 发送成功后追加同一份 MIME 到已发送；失败只记 warning，不影响已发送的事实。
    let savedToSent = false
    let sentFolder: string | null = null
    if (input.saveToSent !== false) {
      try {
        const client = await this.getImap(account)
        const sentPath = await this.resolveRolePath(client, 'sent')
        if (!sentPath) {
          this.warn(warnings, '未找到已发送文件夹，邮件已发送但未保存发送副本')
        } else {
          const appended = await client.append(sentPath, built.raw, ['\\Seen'], this.now())
          if (!appended) {
            this.warn(warnings, '邮件已发送，但保存到已发送文件夹失败：服务器拒绝了 APPEND 请求')
          } else {
            savedToSent = true
            sentFolder = sentPath
          }
        }
      } catch (error) {
        if (isConnectionFailure(error) || (this.imap && this.imap.usable === false)) await this.disconnectImap()
        this.warn(warnings, `邮件已发送，但保存到已发送文件夹失败：${this.friendlyError(error, account)}`)
      }
    }

    // 带 draftUid 时发送成功后删除服务器草稿；删除失败只记 warning。
    let draftDeleted = false
    if (draftUid !== null) {
      try {
        const client = await this.getImap(account)
        const draftsPath = await this.resolveRolePath(client, 'drafts')
        if (!draftsPath) {
          this.warn(warnings, `邮件已发送，但未找到草稿箱，未能删除草稿（UID ${draftUid}）`)
        } else {
          const deleted = await this.withFolder(client, draftsPath, async () => {
            const result = await client.messageDelete(String(draftUid), { uid: true })
            return result !== false
          })
          if (deleted) draftDeleted = true
          else this.warn(warnings, `邮件已发送，但服务器草稿未能删除（UID ${draftUid}），请手动清理`)
        }
      } catch (error) {
        if (isConnectionFailure(error) || (this.imap && this.imap.usable === false)) await this.disconnectImap()
        this.warn(warnings, `邮件已发送，但删除服务器草稿失败：${this.friendlyError(error, account)}`)
      }
    }

    return {
      messageId: built.messageId,
      accepted,
      rejected,
      response,
      savedToSent,
      sentFolder,
      draftDeleted,
      warnings,
    }
  }

  // -------------------------------------------------------------------------
  // 更新邮件
  // -------------------------------------------------------------------------

  async updateMessage(input: UpdateMessageInput): Promise<UpdateMessageResult> {
    if (!isRecord(input)) throw new EmailError('INVALID_INPUT', '更新邮件参数格式不正确')
    const folder = requireFolderPath(input.folder)
    const uid = normalizeUid(input.uid)
    const action = input.action
    if (action !== 'markRead' && action !== 'markUnread' && action !== 'flag' && action !== 'unflag' && action !== 'delete' && action !== 'move') {
      throw new EmailError('INVALID_INPUT', '不支持的邮件操作')
    }
    let targetFolder: string | null = null
    if (action === 'move') {
      if (typeof input.targetFolder !== 'string' || input.targetFolder.trim() === '') {
        throw new EmailError('INVALID_INPUT', '移动邮件需要目标文件夹')
      }
      targetFolder = input.targetFolder.trim()
    }
    return this.withImap(async client => {
      return this.withFolder(client, folder, async () => {
        const existing = await client.fetchOne(String(uid), { uid: true }, { uid: true })
        if (!existing) throw new EmailError('NOT_FOUND', `找不到邮件（${folder} #${uid}）`)
        if (action === 'markRead' || action === 'markUnread' || action === 'flag' || action === 'unflag') {
          const add = action === 'markRead' || action === 'flag'
          const flag = action === 'markRead' || action === 'markUnread' ? '\\Seen' : '\\Flagged'
          const updated = add
            ? await client.messageFlagsAdd(String(uid), [flag], { uid: true })
            : await client.messageFlagsRemove(String(uid), [flag], { uid: true })
          if (updated === false) throw new EmailError('IMAP_ERROR', '更新邮件标记失败')
          return { action, folder, uid, movedTo: null, deleted: false }
        }
        if (action === 'move' && targetFolder !== null) {
          if (targetFolder === folder) return { action, folder, uid, movedTo: null, deleted: false }
          return this.moveMessage(client, uid, action, targetFolder)
        }
        // delete：优先移入垃圾箱，已在垃圾箱（或没有垃圾箱）时永久删除。
        const trashPath = await this.resolveRolePath(client, 'trash')
        if (trashPath && trashPath !== folder) {
          let moved: { uidMap?: Map<number, number> } | false = false
          try {
            moved = await client.messageMove(String(uid), trashPath, { uid: true })
          } catch (error) {
            if (!isMissingFolderError(error)) throw error
            moved = false
          }
          if (moved) {
            const newUid = moved.uidMap?.get(uid) ?? uid
            return { action, folder: trashPath, uid: newUid, movedTo: trashPath, deleted: false }
          }
          // 垃圾箱文件夹在服务器上已不可用（或移动被拒绝）：不冒险永久删除，直接报错。
          throw new EmailError('IMAP_ERROR', '移入垃圾箱失败')
        }
        const deleted = await client.messageDelete(String(uid), { uid: true })
        if (deleted === false) throw new EmailError('IMAP_ERROR', '删除邮件失败')
        return { action, folder, uid, movedTo: null, deleted: true }
      })
    })
  }

  private async moveMessage(
    client: ImapConnection,
    uid: number,
    action: 'move' | 'delete',
    targetFolder: string,
  ): Promise<UpdateMessageResult> {
    let moved: { uidMap?: Map<number, number> } | false
    try {
      moved = await client.messageMove(String(uid), targetFolder, { uid: true })
    } catch (error) {
      if (isMissingFolderError(error)) throw new EmailError('FOLDER_NOT_FOUND', `找不到目标文件夹：${targetFolder}`)
      throw error
    }
    if (!moved) throw new EmailError('IMAP_ERROR', `移动邮件失败：${targetFolder}`)
    const newUid = moved.uidMap?.get(uid) ?? uid
    return { action, folder: targetFolder, uid: newUid, movedTo: targetFolder, deleted: false }
  }

  // -------------------------------------------------------------------------
  // 关闭
  // -------------------------------------------------------------------------

  async close(): Promise<void> {
    this.clearIdleTimer()
    await this.runExclusive(async () => {
      await this.disconnectImap()
      this.closeSmtp()
    })
  }

  // -------------------------------------------------------------------------
  // 连接管理
  // -------------------------------------------------------------------------

  private accountKey(account: { address: string; authCode: string }): string {
    return `${account.address}\u0000${account.authCode}`
  }

  private async requireAccount(): Promise<ResolvedAccount> {
    const account = await this.accounts.resolve()
    if (!account) throw new EmailError('NOT_CONFIGURED', '尚未配置邮箱账户，请先在设置中填写 QQ 邮箱地址和授权码')
    return account
  }

  private runExclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tail.then(task, task)
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  private async withImap<T>(task: (client: ImapConnection, account: ResolvedAccount) => Promise<T>): Promise<T> {
    return this.runExclusive(async () => {
      const account = await this.requireAccount()
      try {
        const client = await this.getImap(account)
        return await task(client, account)
      } catch (error) {
        if (isConnectionFailure(error) || (this.imap && this.imap.usable === false)) {
          await this.disconnectImap()
        }
        throw this.normalizeImapError(error, account)
      } finally {
        if (this.imap) this.touchIdle()
        else this.clearIdleTimer()
      }
    })
  }

  private async getImap(account: ResolvedAccount): Promise<ImapConnection> {
    const key = this.accountKey(account)
    if (this.imap && this.imapKey === key && this.imap.usable !== false) return this.imap
    if (this.imap || this.imapKey) await this.disconnectImap()
    const client = this.imapFactory({
      host: QQ_IMAP_HOST,
      port: QQ_IMAP_PORT,
      secure: true,
      user: account.address,
      pass: account.authCode,
    })
    const drop = (): void => {
      if (this.imap === client) {
        this.imap = null
        this.imapKey = null
        this.folderCache = null
      }
    }
    try {
      client.on('error', () => {
        drop()
        try {
          client.close()
        } catch {
          // 连接出错时忽略二次关闭错误。
        }
      })
      client.on('close', drop)
      await client.connect()
    } catch (error) {
      drop()
      try {
        client.close()
      } catch {
        // ignore
      }
      throw this.normalizeImapError(error, account)
    }
    this.imap = client
    this.imapKey = key
    this.folderCache = null
    return client
  }

  private async disconnectImap(): Promise<void> {
    this.clearIdleTimer()
    const client = this.imap
    this.imap = null
    this.imapKey = null
    this.folderCache = null
    if (!client) return
    try {
      if (client.usable !== false) await client.logout()
    } catch {
      // 连接可能已经断开，logout 失败不需要上报。
    }
    try {
      client.close()
    } catch {
      // ignore
    }
  }

  private getSmtp(account: ResolvedAccount): SmtpConnectionLike {
    const key = this.accountKey(account)
    if (this.smtp && this.smtpKey === key) return this.smtp
    this.closeSmtp()
    const smtp = this.smtpFactory({
      host: QQ_SMTP_HOST,
      port: QQ_SMTP_PORT,
      secure: true,
      user: account.address,
      pass: account.authCode,
    })
    this.smtp = smtp
    this.smtpKey = key
    return smtp
  }

  private closeSmtp(): void {
    const smtp = this.smtp
    this.smtp = null
    this.smtpKey = null
    if (smtp) {
      try {
        smtp.close()
      } catch {
        // ignore
      }
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private touchIdle(): void {
    this.clearIdleTimer()
    this.lastActivity = Date.now()
    if (this.idleTimeoutMs <= 0) return
    const timer = setTimeout(() => {
      this.idleTimer = null
      void this.runExclusive(async () => {
        if (this.imap && Date.now() - this.lastActivity >= this.idleTimeoutMs - 50) {
          await this.disconnectImap()
        }
      }).catch(() => {})
    }, this.idleTimeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    this.idleTimer = timer
  }

  private async withFolder<T>(client: ImapConnection, folder: string, task: () => Promise<T>): Promise<T> {
    let lock: { release(): void }
    try {
      lock = await client.getMailboxLock(folder)
    } catch (error) {
      if (isMissingFolderError(error)) throw new EmailError('FOLDER_NOT_FOUND', `找不到文件夹：${folder}`)
      throw error
    }
    try {
      return await task()
    } finally {
      try {
        lock.release()
      } catch {
        // 释放锁失败不覆盖操作结果。
      }
    }
  }

  // -------------------------------------------------------------------------
  // 错误归一化与告警
  // -------------------------------------------------------------------------

  private normalizeImapError(error: unknown, account?: ResolvedAccount): EmailError {
    if (error instanceof EmailError) return error
    const secret = account?.authCode
    const record = error as {
      message?: unknown
      responseText?: unknown
      response?: unknown
      authenticationFailed?: unknown
      serverResponseCode?: unknown
      code?: unknown
    } | null
    let raw = messageOf(error)
    const extra = typeof record?.responseText === 'string'
      ? record.responseText
      : typeof record?.response === 'string'
        ? record.response
        : ''
    if (extra.trim() !== '' && !raw.includes(extra.trim())) raw = raw === '' ? extra : `${raw}（${extra.trim()}）`
    const authFailed = record?.authenticationFailed === true
      || record?.serverResponseCode === 'AUTHENTICATIONFAILED'
      || String(record?.code ?? '').toUpperCase() === 'AUTHENTICATIONFAILURE'
      || /authenticationfailed|authentication failed|login failed|invalid credentials|auth(?:entication)? fail/i.test(raw)
    if (authFailed) return new EmailError('IMAP_ERROR', 'IMAP 登录失败，请检查邮箱地址与授权码（授权码不是 QQ 密码）')
    const detail = sanitizeErrorText(raw, secret)
    if (detail === '' || detail === '未知错误') return new EmailError('IMAP_ERROR', 'IMAP 操作失败，请稍后重试')
    return new EmailError('IMAP_ERROR', `IMAP 操作失败：${detail}`)
  }

  private normalizeSmtpError(error: unknown, account?: ResolvedAccount): EmailError {
    if (error instanceof EmailError) return error
    const secret = account?.authCode
    const record = error as { message?: unknown; code?: unknown; responseCode?: unknown; authenticationFailed?: unknown; response?: unknown } | null
    const raw = messageOf(error)
    const extra = typeof record?.response === 'string' ? record.response : ''
    const combined = extra.trim() !== '' && !raw.includes(extra.trim()) ? `${raw}（${extra.trim()}）` : raw
    const authFailed = record?.authenticationFailed === true
      || String(record?.code ?? '').toUpperCase() === 'EAUTH'
      || String(record?.responseCode ?? '') === '535'
      || /authentication failed|auth(?:entication)? fail|invalid login|EAUTH/i.test(combined)
    if (authFailed) return new EmailError('SMTP_ERROR', 'SMTP 登录失败，请检查邮箱地址与授权码（授权码不是 QQ 密码）')
    const detail = sanitizeErrorText(combined, secret)
    if (detail === '' || detail === '未知错误') return new EmailError('SMTP_ERROR', '发送邮件失败，请稍后重试')
    return new EmailError('SMTP_ERROR', `发送邮件失败：${detail}`)
  }

  private friendlyError(error: unknown, account?: ResolvedAccount): string {
    if (error instanceof EmailError) return error.message
    const detail = sanitizeErrorText(messageOf(error), account?.authCode)
    return detail === '' || detail === '未知错误' ? '未知错误' : detail
  }

  private warn(warnings: string[], message: string): void {
    warnings.push(message)
    try {
      this.onWarn(message)
    } catch {
      // 告警回调抛错不能影响主流程。
    }
  }
}

// ---------------------------------------------------------------------------
// 工厂
// ---------------------------------------------------------------------------

/** 宿主装配入口：`createMailService({ credentials, env, now, onWarn })`。 */
export function createMailService(options: MailServiceOptions): MailService {
  return new MailService(options)
}

// ---------------------------------------------------------------------------
// 纯函数辅助
// ---------------------------------------------------------------------------

function requireFolderPath(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '') throw new EmailError('INVALID_INPUT', '缺少文件夹参数')
  return value.trim()
}

function readFolderWithFallback(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new EmailError('INVALID_INPUT', '文件夹参数格式不正确')
  const trimmed = value.trim()
  return trimmed === '' ? fallback : trimmed
}

function normalizeUid(value: unknown): number {
  const num = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN
  if (!Number.isInteger(num) || num <= 0) throw new EmailError('INVALID_INPUT', '无效的邮件 UID')
  return num
}

function normalizeOptionalUid(value: unknown): number | null {
  if (value === undefined || value === null) return null
  return normalizeUid(value)
}

function normalizeAttachmentIndex(value: unknown): number {
  const num = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN
  if (!Number.isInteger(num) || num < 0) throw new EmailError('INVALID_INPUT', '无效的附件序号')
  return num
}

function normalizeLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_PAGE_SIZE
  const num = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN
  if (!Number.isFinite(num) || num < 1) throw new EmailError('INVALID_INPUT', 'limit 必须是大于 0 的整数')
  return Math.min(MAX_PAGE_SIZE, Math.floor(num))
}

function normalizeOffset(value: unknown): number {
  if (value === undefined || value === null) return 0
  const num = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN
  if (!Number.isFinite(num) || num < 0) throw new EmailError('INVALID_INPUT', 'offset 必须是不小于 0 的整数')
  return Math.floor(num)
}

function readBoolean(value: unknown): boolean {
  if (value === true || value === 1) return true
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    return normalized === '1' || normalized === 'true'
  }
  return false
}

function normalizeReplyMode(value: unknown): ReplyMode {
  if (value === 'reply' || value === 'replyAll' || value === 'forward') return value
  throw new EmailError('INVALID_INPUT', '不支持的回复模式')
}

function flagsOf(message: ImapMessage): Set<string> {
  const raw = message.flags as unknown
  if (raw instanceof Set) {
    const out = new Set<string>()
    for (const flag of raw) if (typeof flag === 'string') out.add(flag)
    return out
  }
  if (Array.isArray(raw)) {
    const out = new Set<string>()
    for (const flag of raw) if (typeof flag === 'string') out.add(flag)
    return out
  }
  return new Set<string>()
}

function hasFlag(flags: Iterable<string> | undefined, name: string): boolean {
  if (!flags) return false
  const target = name.toLowerCase()
  for (const flag of flags) {
    if (typeof flag === 'string' && flag.toLowerCase() === target) return true
  }
  return false
}

function addressListFromEnvelope(list: ImapEnvelopeAddress[] | undefined): EmailAddress[] {
  const out: EmailAddress[] = []
  for (const item of list ?? []) {
    if (!item || typeof item !== 'object') continue
    const address = typeof item.address === 'string' ? item.address.trim() : ''
    if (address === '') continue
    out.push({ name: typeof item.name === 'string' ? item.name.trim() : '', address })
  }
  return out
}

function toIsoDate(value: Date | string | undefined): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value === 'string' && value.trim() !== '') {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date.toISOString()
  }
  return null
}

function bodyStructureHasAttachments(node: ImapBodyPart | undefined): boolean {
  if (!node || typeof node !== 'object') return false
  const disposition = typeof node.disposition === 'string' ? node.disposition.toLowerCase() : ''
  if (disposition === 'attachment') return true
  if (Array.isArray(node.childNodes) && node.childNodes.length > 0) {
    return node.childNodes.some(child => bodyStructureHasAttachments(child))
  }
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name
  if (typeof filename === 'string' && filename.trim() !== '' && disposition !== 'inline') return true
  return false
}

function summaryFromMessage(message: ImapMessage, folder: string): MessageSummary {
  const flags = flagsOf(message)
  const envelope = message.envelope
  return {
    uid: message.uid,
    folder,
    subject: typeof envelope?.subject === 'string' ? envelope.subject : '',
    from: addressListFromEnvelope(envelope?.from),
    to: addressListFromEnvelope(envelope?.to),
    date: toIsoDate(envelope?.date) ?? toIsoDate(message.internalDate),
    seen: hasFlag(flags, '\\Seen'),
    flagged: hasFlag(flags, '\\Flagged'),
    answered: hasFlag(flags, '\\Answered'),
    hasAttachments: bodyStructureHasAttachments(message.bodyStructure),
    size: typeof message.size === 'number' ? message.size : null,
  }
}

function isConnectionFailure(error: unknown): boolean {
  if (error instanceof EmailError) return false
  const record = error as { code?: unknown; message?: unknown; authenticationFailed?: unknown } | null
  const code = typeof record?.code === 'string' ? record.code : ''
  if (['NoConnection', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ERR_STREAM_DESTROYED', 'ERR_SOCKET_CLOSED'].includes(code)) return true
  if (record?.authenticationFailed === true) return true
  const text = typeof record?.message === 'string' ? record.message : ''
  return /connection (?:closed|not available|lost)|socket (?:closed|ended|destroyed)|not connected|no connection/i.test(text)
}

function isMissingFolderError(error: unknown): boolean {
  if (error instanceof EmailError) return error.code === 'FOLDER_NOT_FOUND' || error.code === 'NOT_FOUND'
  const record = error as { mailboxMissing?: unknown; responseText?: unknown; response?: unknown; message?: unknown } | null
  if (record?.mailboxMissing === true) return true
  const text = `${typeof record?.message === 'string' ? record.message : ''} ${typeof record?.responseText === 'string' ? record.responseText : ''} ${typeof record?.response === 'string' ? record.response : ''}`
  return /NONEXISTENT|no such mailbox|mailbox (?:does not exist|doesn't exist|not found)|folder not found|文件夹不存在|邮箱不存在/i.test(text)
}

function isSearchUnsupported(error: unknown): boolean {
  if (error instanceof EmailError) return false
  const record = error as { responseStatus?: unknown; responseText?: unknown; message?: unknown } | null
  const status = typeof record?.responseStatus === 'string' ? record.responseStatus.toUpperCase() : ''
  if (status === 'NO' || status === 'BAD') return true
  const text = `${typeof record?.message === 'string' ? record.message : ''} ${typeof record?.responseText === 'string' ? record.responseText : ''}`
  if (/connection|socket|timeout|closed/i.test(text)) return false
  return /search.*(?:not supported|unsupported)|unsupported search|charset|invalid.*search|\bBAD\b/i.test(text)
}
