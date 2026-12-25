/**
 * QQ 邮箱账户的保存与解析。
 *
 * 授权码只存在 DSH 凭据服务的 `dsh-email/qq` 记录里（kind `grant`，payload 为
 * `{ address, authCode, displayName, updatedAt }`），或来自环境变量回退
 * `DSH_EMAIL_ADDRESS` / `DSH_EMAIL_AUTH_CODE` / `DSH_EMAIL_DISPLAY_NAME`。
 * 对界面与 HTTP 只暴露 {@link AccountSummary}，永不包含授权码。
 */

import type { CredentialKey, CredentialRecord } from '@deepseek-ai/dsh-credentials'
import type { AccountInput, AccountSummary } from '../protocol.ts'
import {
  ACCOUNT_RECORD_KEY,
  ENV_EMAIL_ADDRESS,
  ENV_EMAIL_AUTH_CODE,
  ENV_EMAIL_DISPLAY_NAME,
  QQ_IMAP_HOST,
  QQ_IMAP_PORT,
  QQ_SMTP_HOST,
  QQ_SMTP_PORT,
  isRecord,
} from '../protocol.ts'
import { EmailError, messageOf } from './errors.ts'
import { isValidEmailAddress, redactSecret } from './util.ts'

/**
 * 凭据服务里冻结账户记录的最小接口；DSH 的 `ctx.credentials` 结构上直接满足它。
 * 测试可以注入内存实现。
 */
export interface CredentialStore {
  readRecord(key: CredentialKey): Promise<CredentialRecord | undefined>
  modifyRecord(
    key: CredentialKey,
    mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>,
  ): Promise<CredentialRecord | undefined>
  deleteRecord(key: CredentialKey): Promise<void>
}

/** 凭据记录里的账户负载。 */
export interface StoredAccount {
  address: string
  authCode: string
  displayName: string
  updatedAt: string
}

/** 一次操作解析出来的可用账户（含授权码，绝不能序列化给界面）。 */
export interface ResolvedAccount {
  address: string
  authCode: string
  displayName: string
  source: 'credentials' | 'environment'
}

export interface AccountStoreOptions {
  credentials: CredentialStore
  env?: Record<string, string | undefined>
  now?: () => Date
}

/** 凭据记录 key 的带品牌形式（`dsh-email/qq`）。 */
export const ACCOUNT_CREDENTIAL_KEY = ACCOUNT_RECORD_KEY as CredentialKey

/** 解析记录负载；非 grant 或负载损坏时视为没有已保存账户。 */
function parseRecord(record: CredentialRecord | undefined): StoredAccount | undefined {
  if (!record || record.kind !== 'grant') return undefined
  if (!isRecord(record.payload)) return undefined
  const payload = record.payload
  const address = typeof payload.address === 'string' ? payload.address.trim() : ''
  const authCode = typeof payload.authCode === 'string' ? payload.authCode : ''
  const displayName = typeof payload.displayName === 'string' ? payload.displayName : ''
  const updatedAt = typeof payload.updatedAt === 'string' ? payload.updatedAt : ''
  if (!address && !authCode && !displayName) return undefined
  return { address, authCode, displayName, updatedAt }
}

/**
 * 存储层错误归一：能用已知授权码脱敏时保留脱敏后的短摘要；没有任何已知授权码时只给
 * 固定通用文案，绝不透传可能包含凭据记录的原始存储错误。
 */
function storageError(
  prefix: string,
  error: unknown,
  secrets: readonly (string | null | undefined)[] = [],
): EmailError {
  const knownSecrets = normalizeSecrets(secrets)
  if (knownSecrets.length === 0) {
    return new EmailError('STORAGE_ERROR', `${prefix}，请稍后重试`)
  }
  return new EmailError('STORAGE_ERROR', `${prefix}：${sanitizeStorageMessage(error, knownSecrets)}`)
}

/** 去重、过滤空值并按长度从长到短排列，避免短 secret 先替换破坏长 secret。 */
function normalizeSecrets(secrets: readonly (string | null | undefined)[]): string[] {
  const known = new Set<string>()
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.trim() === '') continue
    known.add(secret)
  }
  return [...known].sort((a, b) => b.length - a.length)
}

function sanitizeStorageMessage(error: unknown, secrets: readonly string[]): string {
  // 先脱敏再截断，避免长错误在截断边界处只留下授权码的一部分而绕过替换。
  let raw = messageOf(error)
  for (const secret of secrets) raw = redactSecret(raw, secret)
  raw = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return raw.length > 200 ? `${raw.slice(0, 199)}…` : raw || '未知错误'
}

/** 账户记录与环境变量回退的读取器。 */
export class AccountStore {
  private readonly credentials: CredentialStore
  private readonly env: Record<string, string | undefined>
  private readonly now: () => Date

  constructor(options: AccountStoreOptions) {
    this.credentials = options.credentials
    this.env = options.env ?? process.env
    this.now = options.now ?? (() => new Date())
  }

  private envValue(name: string): string {
    const raw = this.env[name]
    return typeof raw === 'string' ? raw.trim() : ''
  }

  private async readStored(): Promise<StoredAccount | undefined> {
    try {
      return parseRecord(await this.credentials.readRecord(ACCOUNT_CREDENTIAL_KEY))
    } catch (error) {
      // 读取失败时无法知道已保存记录里的授权码，绝不透传存储层原始错误。
      throw storageError('读取邮箱账户失败', error)
    }
  }

  /**
   * 解析当前可用账户：凭据记录优先，缺失的字段用环境变量补齐；地址与授权码缺一不可。
   * 返回 null 表示尚未配置。
   */
  async resolve(): Promise<ResolvedAccount | null> {
    const stored = await this.readStored()
    const envAddress = this.envValue(ENV_EMAIL_ADDRESS)
    const envAuthCode = this.envValue(ENV_EMAIL_AUTH_CODE)
    const envDisplayName = this.envValue(ENV_EMAIL_DISPLAY_NAME)
    const address = stored?.address || envAddress
    const authCode = stored?.authCode || envAuthCode
    const displayName = stored?.displayName || envDisplayName
    if (!address || !authCode) return null
    const source: ResolvedAccount['source'] = stored?.address && stored?.authCode ? 'credentials' : 'environment'
    return { address, authCode, displayName, source }
  }

  /** 给界面 / HTTP 的安全视图；不含授权码。 */
  async summary(): Promise<AccountSummary> {
    const resolved = await this.resolve()
    return {
      configured: resolved !== null,
      address: resolved?.address ?? '',
      displayName: resolved?.displayName ?? '',
      authCodeSet: resolved !== null,
      source: resolved?.source ?? 'none',
      imapHost: QQ_IMAP_HOST,
      imapPort: QQ_IMAP_PORT,
      smtpHost: QQ_SMTP_HOST,
      smtpPort: QQ_SMTP_PORT,
    }
  }

  /**
   * 保存账户设置。`authCode` 留空沿用已保存的旧值（若已保存记录里没有，则继续沿用环境变量
   * 里的授权码而不把它复制进凭据文件）；都没有时拒绝保存。
   */
  async save(input: AccountInput): Promise<AccountSummary> {
    if (!isRecord(input)) throw new EmailError('INVALID_INPUT', '账户设置格式不正确')
    const address = typeof input.address === 'string' ? input.address.trim() : ''
    if (!address) throw new EmailError('INVALID_INPUT', '请填写 QQ 邮箱地址')
    if (!isValidEmailAddress(address)) throw new EmailError('INVALID_INPUT', '邮箱地址格式不正确')
    const rawAuthCode = input.authCode === undefined || input.authCode === null ? '' : String(input.authCode).trim()
    let displayName: string | undefined
    if (input.displayName !== undefined && input.displayName !== null) {
      displayName = String(input.displayName).trim()
      if (displayName.length > 120) throw new EmailError('INVALID_INPUT', '显示名不能超过 120 个字符')
    }
    const envAuthCode = this.envValue(ENV_EMAIL_AUTH_CODE)
    const previousAuthCodes = new Set<string>()
    let mutateInvoked = false
    let unknownPreviousSecret = false
    let validationError: EmailError | undefined
    try {
      await this.credentials.modifyRecord(ACCOUNT_CREDENTIAL_KEY, async (current) => {
        mutateInvoked = true
        const previous = parseRecord(current)
        if (current !== undefined && previous === undefined) unknownPreviousSecret = true
        if (previous?.authCode) previousAuthCodes.add(previous.authCode)
        const authCode = rawAuthCode || previous?.authCode || ''
        if (!authCode && !envAuthCode) {
          validationError = new EmailError('INVALID_INPUT', '请填写 QQ 邮箱授权码')
          throw validationError
        }
        const next: StoredAccount = {
          address,
          authCode,
          displayName: displayName !== undefined ? displayName : (previous?.displayName ?? ''),
          updatedAt: this.now().toISOString(),
        }
        return { kind: 'grant', payload: next }
      })
    } catch (error) {
      if (validationError !== undefined && error === validationError) throw validationError
      if (!mutateInvoked) {
        // modifyRecord 在 mutate 之前就失败时拿不到 previousAuthCode；只要已有旧记录，
        // 就不能确认旧授权码是否也随错误回显，直接使用固定通用文案最保守。
        let hasPreviousRecord = true
        try {
          hasPreviousRecord = await this.credentials.readRecord(ACCOUNT_CREDENTIAL_KEY) !== undefined
        } catch {
          // 连旧记录是否存在都无法确认时，同样按“可能有旧授权码”处理。
          hasPreviousRecord = true
        }
        if (hasPreviousRecord) throw storageError('保存邮箱账户失败', error, [])
      }
      if (unknownPreviousSecret) throw storageError('保存邮箱账户失败', error, [])
      // 旧授权码可能已随 mutate 回显，新授权码与环境变量回退也可能同时出现在错误里。
      throw storageError('保存邮箱账户失败', error, [rawAuthCode, envAuthCode, ...previousAuthCodes])
    }
    return this.summary()
  }

  /** 删除凭据服务里的账户记录；环境变量回退仍然生效。 */
  async clear(): Promise<AccountSummary> {
    try {
      await this.credentials.deleteRecord(ACCOUNT_CREDENTIAL_KEY)
    } catch (error) {
      // 清除失败时同样可能回显记录内容，只返回固定通用文案。
      throw storageError('清除邮箱账户失败', error)
    }
    return this.summary()
  }
}

/** 创建账户读取器（`MailService` 内部使用，也方便单独测试）。 */
export function createAccountStore(options: AccountStoreOptions): AccountStore {
  return new AccountStore(options)
}
