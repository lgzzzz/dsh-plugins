/**
 * IMAP / SMTP 连接的类型与默认实现。
 *
 * `MailService` 只依赖这里定义的最小结构接口，测试可以注入假的 IMAP 连接与 SMTP 传输，
 * 运行时绝不连接真实 QQ 服务器。默认工厂使用 imapflow 与 nodemailer：
 * - IMAP: imap.qq.com:993 TLS，账号 = 完整邮箱地址，密码 = QQ 邮箱授权码
 * - SMTP: smtp.qq.com:465 TLS，同样的账号与授权码
 * 连接日志全部关闭，避免任何认证过程被写进日志。
 */

import { ImapFlow } from 'imapflow'
import nodemailer from 'nodemailer'
import { QQ_IMAP_HOST, QQ_IMAP_PORT, QQ_SMTP_HOST, QQ_SMTP_PORT } from '../protocol.ts'
import type { MailboxEntry } from './folders.ts'

export interface ImapConnectionConfig {
  host: string
  port: number
  secure: boolean
  user: string
  pass: string
  /**
   * 是否禁用 ImapFlow 的自动 IDLE。主连接 / 连接测试保持默认 true（空闲即断开）；
   * 只有新邮件 watcher 会显式传 false。
   */
  disableAutoIdle?: boolean | undefined
  /** 自动进入 IDLE 前的等待时间（毫秒）；只在 watcher 连接上设置。 */
  autoIdleDelay?: number | undefined
}

export interface SmtpConnectionConfig {
  host: string
  port: number
  secure: boolean
  user: string
  pass: string
}

export interface ImapEnvelopeAddress {
  name?: string | undefined
  address?: string | undefined
}

export interface ImapEnvelope {
  date?: Date | string | undefined
  subject?: string | undefined
  messageId?: string | undefined
  inReplyTo?: string | undefined
  from?: ImapEnvelopeAddress[] | undefined
  to?: ImapEnvelopeAddress[] | undefined
  cc?: ImapEnvelopeAddress[] | undefined
  bcc?: ImapEnvelopeAddress[] | undefined
  replyTo?: ImapEnvelopeAddress[] | undefined
}

export interface ImapBodyPart {
  type: string
  parameters?: Record<string, string> | undefined
  disposition?: string | undefined
  dispositionParameters?: Record<string, string> | undefined
  childNodes?: ImapBodyPart[] | undefined
  size?: number | undefined
  id?: string | undefined
}

export interface ImapMessage {
  uid: number
  flags?: Set<string> | undefined
  envelope?: ImapEnvelope | undefined
  internalDate?: Date | string | undefined
  size?: number | undefined
  bodyStructure?: ImapBodyPart | undefined
  source?: Buffer | undefined
}

export interface ImapFetchQuery {
  uid?: boolean
  flags?: boolean
  envelope?: boolean
  internalDate?: boolean
  size?: boolean
  bodyStructure?: boolean
  source?: boolean
}

export interface ImapFetchOptions {
  uid?: boolean
}

export interface ImapSearchQuery {
  seen?: boolean
  flagged?: boolean
  answered?: boolean
  draft?: boolean
  subject?: string
  from?: string
  to?: string
  body?: string
  text?: string
  all?: boolean
  or?: ImapSearchQuery[]
}

export interface ImapSearchOptions {
  uid?: boolean
}

export interface ImapStoreOptions {
  uid?: boolean
}

export interface ImapMailbox extends MailboxEntry {
  path: string
}

export interface ImapAppendResult {
  uid?: number | undefined
  seq?: number | undefined
  /** APPENDUID 携带的 UIDVALIDITY（若服务器提供）；用于判断返回 UID 是否属于当前 UID 世代。 */
  uidValidity?: number | bigint | undefined
}

export interface ImapMoveResult {
  uidMap?: Map<number, number> | undefined
}

export interface ImapMailboxLock {
  release(): void
}

/** `MailService` 用到的 IMAP 连接能力（imapflow 的 ImapFlow 结构兼容）。 */
export interface ImapConnection {
  usable: boolean
  mailbox: { exists?: number; uidValidity?: number | bigint | undefined } | false
  on(event: string, listener: (...args: any[]) => void): unknown
  connect(): Promise<void>
  logout(): Promise<void>
  close(): void
  /** 选中一个邮箱（不发 FETCH / STATUS）。watcher 用它让 ImapFlow 自动进入 IDLE。 */
  mailboxOpen(path: string): Promise<unknown>
  /** 轻量 NOOP：让服务器回送期间的 EXISTS 计数变化。 */
  noop(): Promise<void>
  list(options?: { statusQuery?: { messages?: boolean; unseen?: boolean } }): Promise<ImapMailbox[]>
  status(
    path: string,
    query: { messages?: boolean; unseen?: boolean },
  ): Promise<{ messages?: number; unseen?: number } | false>
  getMailboxLock(path: string): Promise<ImapMailboxLock>
  fetchOne(seq: string, query: ImapFetchQuery, options?: ImapFetchOptions): Promise<ImapMessage | false>
  fetch(range: string | number[], query: ImapFetchQuery, options?: ImapFetchOptions): AsyncIterable<ImapMessage>
  search(query: ImapSearchQuery, options?: ImapSearchOptions): Promise<number[] | false | undefined>
  append(path: string, content: Buffer, flags?: string[], idate?: Date): Promise<ImapAppendResult | false>
  messageFlagsAdd(range: string | number[], flags: string[], options?: ImapStoreOptions): Promise<boolean>
  messageFlagsRemove(range: string | number[], flags: string[], options?: ImapStoreOptions): Promise<boolean>
  messageDelete(range: string | number[], options?: ImapStoreOptions): Promise<boolean>
  messageMove(range: string | number[], destination: string, options?: ImapStoreOptions): Promise<ImapMoveResult | false>
}

export interface SmtpMailInfo {
  accepted?: string[] | undefined
  rejected?: string[] | undefined
  response?: string | undefined
}

/** `MailService` 用到的 SMTP 传输能力（nodemailer transporter 的包装）。 */
export interface SmtpConnectionLike {
  sendMail(message: { envelope: { from: string; to: string[] }; raw: Buffer }): Promise<SmtpMailInfo>
  verify(): Promise<boolean>
  close(): void
}

/** 默认 IMAP 工厂：固定连接 QQ 邮箱的 TLS 993 端口。 */
export function defaultImapFactory(config: ImapConnectionConfig): ImapConnection {
  const client = new ImapFlow({
    host: config.host || QQ_IMAP_HOST,
    port: config.port || QQ_IMAP_PORT,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
    logger: false,
    disableAutoIdle: config.disableAutoIdle ?? true,
    ...(typeof config.autoIdleDelay === 'number' ? { autoIdleDelay: config.autoIdleDelay } : {}),
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 120_000,
    tls: { rejectUnauthorized: true },
    clientInfo: { name: 'dsh-qq-mail', version: '0.1.0' },
  })
  return client as unknown as ImapConnection
}

/** 默认 SMTP 工厂：固定连接 QQ 邮箱的 TLS 465 端口；日志关闭。 */
export function defaultSmtpFactory(config: SmtpConnectionConfig): SmtpConnectionLike {
  const transporter = nodemailer.createTransport({
    host: config.host || QQ_SMTP_HOST,
    port: config.port || QQ_SMTP_PORT,
    secure: config.secure,
    auth: { user: config.user, pass: config.pass },
    logger: false,
    debug: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  })
  return {
    async sendMail(message) {
      const info = (await transporter.sendMail({
        envelope: message.envelope,
        raw: message.raw,
      })) as { accepted?: unknown; rejected?: unknown; response?: unknown } | undefined
      const accepted = Array.isArray(info?.accepted) ? info.accepted.map(String) : undefined
      const rejected = Array.isArray(info?.rejected) ? info.rejected.map(String) : undefined
      const response = typeof info?.response === 'string' ? info.response : info?.response === undefined ? undefined : String(info.response)
      return { accepted, rejected, response }
    },
    async verify() {
      return transporter.verify()
    },
    close() {
      transporter.close()
    },
  }
}
