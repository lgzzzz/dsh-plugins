/**
 * 把任意错误折成一句可展示的文案。
 *
 * 已知错误码、401 / 403 / 503 与网络失败给稳定的本地化提示；未知错误详情在英文界面
 * 回落为通用英文文案（中文界面保留宿主可读消息）。
 */

import type { EmailErrorCode } from '../protocol.ts'
import { ApiError } from './api.ts'
import type { UiLocale } from './format.ts'
import { fill } from './locale.ts'
import type { LocaleKey } from './locale.ts'

/** 只依赖词条键的翻译函数（与面板的 `Translate` 兼容）。 */
export type ErrorTranslate = (key: LocaleKey) => string

/** 已知业务错误码 → 稳定本地化词条。 */
const KNOWN_CODE_KEYS: Record<EmailErrorCode, LocaleKey> = {
  NOT_CONFIGURED: 'error.notConfigured',
  INVALID_INPUT: 'error.invalidInput',
  NOT_FOUND: 'error.notFound',
  FOLDER_NOT_FOUND: 'error.folderNotFound',
  CONTACTS_UNAVAILABLE: 'error.contactsUnavailable',
  CONTACT_NOT_FOUND: 'error.contactNotFound',
  CONTACT_CONFLICT: 'error.contactConflict',
  IMAP_ERROR: 'error.imap',
  SMTP_ERROR: 'error.smtp',
  STORAGE_ERROR: 'error.storage',
  INTERNAL: 'error.internal',
}

/** 判断错误码是否属于协议里的已知业务错误码。 */
function knownCodeKey(code: string): LocaleKey | null {
  return Object.hasOwn(KNOWN_CODE_KEYS, code) ? KNOWN_CODE_KEYS[code as EmailErrorCode] : null
}

/**
 * 错误 → 可读文本。
 * @param error - 捕获到的任意值。
 * @param t - 翻译函数。
 * @param locale - 当前界面语言；未知服务端详情只在中文界面原样展示。
 * @returns 展示文案。
 */
export function errorText(error: unknown, t: ErrorTranslate, locale: UiLocale = 'zh'): string {
  if (error instanceof ApiError) {
    if (error.code === 'NETWORK') return t('error.network')
    if (error.code === 'BAD_RESPONSE') return t('error.badResponse')
    if (error.code === 'TIMEOUT') return t('error.timeout')
    if (error.code === 'ABORTED') return t('error.aborted')
    // 中文界面可保留输入校验等具体服务端详情；英文界面统一给稳定英文文案。
    if (error.code === 'INVALID_INPUT' && locale === 'zh' && error.message.trim() !== '') {
      return error.message
    }
    const known = knownCodeKey(error.code)
    if (known !== null) return t(known)
    if (error.status === 401) return t('error.unauthorized')
    if (error.status === 403) return t('error.forbidden')
    if (error.status === 503) return t('error.unavailable')
    if (error.code === 'HTTP_ERROR') return fill(t('error.http'), { status: String(error.status) })
    if (locale === 'zh' && error.message.trim() !== '') return error.message
    if (error.status >= 400) return fill(t('error.http'), { status: String(error.status) })
    return t('error.generic')
  }
  if (error instanceof Error && error.message.trim() !== '') return error.message
  return t('error.generic')
}
