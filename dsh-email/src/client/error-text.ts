/**
 * 把任意错误折成一句可展示的文案。
 *
 * 401 / 403 / 503 与网络失败给本地化的会话 / 权限提示；业务错误保留宿主返回的可读消息。
 */

import { ApiError } from './api.ts'
import { fill } from './locale.ts'
import type { LocaleKey } from './locale.ts'

/** 只依赖词条键的翻译函数（与面板的 `Translate` 兼容）。 */
export type ErrorTranslate = (key: LocaleKey) => string

/**
 * 错误 → 可读文本。
 * @param error - 捕获到的任意值。
 * @param t - 翻译函数。
 * @returns 展示文案。
 */
export function errorText(error: unknown, t: ErrorTranslate): string {
  if (error instanceof ApiError) {
    if (error.code === 'NETWORK') return t('error.network')
    if (error.code === 'BAD_RESPONSE') return t('error.badResponse')
    if (error.status === 401) return t('error.unauthorized')
    if (error.status === 403) return t('error.forbidden')
    if (error.status === 503) return t('error.unavailable')
    if (error.code === 'HTTP_ERROR') return fill(t('error.http'), { status: String(error.status) })
    if (error.message.trim() !== '') return error.message
    if (error.status >= 400) return fill(t('error.http'), { status: String(error.status) })
    return t('error.generic')
  }
  if (error instanceof Error && error.message.trim() !== '') return error.message
  return t('error.generic')
}
