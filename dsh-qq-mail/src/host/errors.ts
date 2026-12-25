/**
 * 宿主半部的错误类型：带稳定错误码与建议 HTTP 状态码，HTTP 与工具共用。
 * 消息必须可直接展示给用户，并且不得包含授权码、原始 MIME 或其它凭据。
 */

import type { EmailErrorCode } from '../protocol.ts'

/** 按错误码给出默认 HTTP 状态码。 */
export function statusForCode(code: EmailErrorCode): number {
  switch (code) {
    case 'INVALID_INPUT':
    case 'NOT_CONFIGURED':
    case 'FOLDER_NOT_FOUND':
      return 400
    case 'NOT_FOUND':
      return 404
    case 'CONTACT_CONFLICT':
      return 409
    case 'CONTACT_NOT_FOUND':
      return 404
    case 'IMAP_ERROR':
    case 'SMTP_ERROR':
    case 'CONTACTS_UNAVAILABLE':
      return 502
    case 'STORAGE_ERROR':
    case 'INTERNAL':
    default:
      return 500
  }
}

/** 邮件操作失败。 */
export class EmailError extends Error {
  readonly code: EmailErrorCode
  readonly status: number

  constructor(code: EmailErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'EmailError'
    this.code = code
    this.status = status ?? statusForCode(code)
  }
}

/** 把任意 thrown 值转成可以展示的一句话（不会泄露堆栈）。 */
export function messageOf(error: unknown): string {
  if (error instanceof Error && error.message !== '') return error.message
  if (typeof error === 'string' && error !== '') return error
  return '未知错误'
}

/** 把未知错误归一成 EmailError；已经带码的原样返回。 */
export function asEmailError(error: unknown, code: EmailErrorCode = 'INTERNAL', prefix?: string): EmailError {
  if (error instanceof EmailError) return error
  const message = messageOf(error)
  const text = prefix === undefined ? message : `${prefix}：${message}`
  return new EmailError(code, text)
}

/** 是否为本插件定义的业务错误。 */
export function isEmailError(error: unknown): error is EmailError {
  return error instanceof EmailError
}
