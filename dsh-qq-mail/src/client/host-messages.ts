/**
 * 宿主返回的已知中文提示（连接测试结果、草稿 / 发送 warnings）→ 本地化文案。
 *
 * 宿主消息是稳定的中文模板（含 UID / 协议占位）；这里用 Unicode 转义匹配原始模板，
 * 中文界面保留无法识别的服务端详情，英文界面回落为通用英文文案而不直接展示中文。
 */

import type { UiLocale } from './format.ts'
import { fill } from './locale.ts'
import type { LocaleKey } from './locale.ts'

/** 只依赖词条键的翻译函数。 */
export type HostTranslate = (key: LocaleKey) => string

/** 含 CJK 字符的详情不适合直接显示在英文界面。 */
const CJK_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/

/** 英文界面可安全附带原详情（非空且不含中文）。 */
function isSafeEnglishDetail(detail: string): boolean {
  const trimmed = detail.trim()
  return trimmed !== '' && !CJK_PATTERN.test(trimmed)
}

// 连接测试消息（宿主 MailService.testConnection 的固定中文模板）。
const CONN_NOT_CONFIGURED = /\u5c1a\u672a\u914d\u7f6e\u90ae\u7bb1\u8d26\u6237\uff0c\u8bf7\u5148\u586b\u5199\u90ae\u7bb1\u5730\u5740\u4e0e\u6388\u6743\u7801/
const CONN_IMAP_OK = /IMAP \u8fde\u63a5\u4e0e\u8ba4\u8bc1\u6210\u529f/
const CONN_SMTP_OK = /SMTP \u8fde\u63a5\u4e0e\u8ba4\u8bc1\u6210\u529f/
const CONN_SMTP_VERIFY_FAILED = /SMTP \u8fde\u63a5\u4e0e\u8ba4\u8bc1\u5931\u8d25\uff0c\u8bf7\u68c0\u67e5\u90ae\u7bb1\u5730\u5740\u4e0e\u6388\u6743\u7801/
const CONN_LOGIN_FAILED = /^(IMAP|SMTP) \u767b\u5f55\u5931\u8d25\uff0c\u8bf7\u68c0\u67e5\u90ae\u7bb1\u5730\u5740\u4e0e\u6388\u6743\u7801\uff08\u6388\u6743\u7801\u4e0d\u662f QQ \u5bc6\u7801\uff09$/
const CONN_CONNECT_FAILED = /^(IMAP|SMTP) \u8fde\u63a5\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5$/
const CONN_CONNECT_DETAIL = /^(IMAP|SMTP) \u8fde\u63a5\u5931\u8d25\uff1a(.*)$/

// 草稿 / 发送 warnings（宿主 MailService.saveDraftInternal / sendInternal 的中文模板）。
const WARN_DRAFT_SAME_UID = /^\u65b0\u65e7\u8349\u7a3f UID \u76f8\u540c\uff08(\d+)\uff09\uff0c\u5df2\u8df3\u8fc7\u65e7\u8349\u7a3f\u5220\u9664$/
const WARN_DRAFT_OLD_NO_DRAFTS_FOLDER = /^\u65b0\u8349\u7a3f\u5df2\u4fdd\u5b58\uff0c\u4f46\u672a\u627e\u5230\u8349\u7a3f\u7bb1\uff0c\u65e7\u8349\u7a3f\uff08UID (\d+)\uff09\u672a\u80fd\u5220\u9664$/
const WARN_DRAFT_OLD_MISSING = /^\u65b0\u8349\u7a3f\u5df2\u4fdd\u5b58\uff0c\u4f46\u65e7\u8349\u7a3f\uff08UID (\d+)\uff09\u5df2\u4e0d\u5b58\u5728\uff0c\u65e0\u9700\u5220\u9664$/
const WARN_DRAFT_OLD_NOT_DRAFT = /^\u65b0\u8349\u7a3f\u5df2\u4fdd\u5b58\uff0c\u4f46\u65e7\u8349\u7a3f\uff08UID (\d+)\uff09\u672a\u5e26 \\Draft \u6807\u8bb0\uff0c\u5df2\u8df3\u8fc7\u5220\u9664\u4ee5\u9632\u8bef\u5220$/
const WARN_DRAFT_OLD_NOT_DELETED = /^\u65b0\u8349\u7a3f\u5df2\u4fdd\u5b58\uff0c\u4f46\u65e7\u8349\u7a3f\uff08UID (\d+)\uff09\u672a\u80fd\u5220\u9664\uff0c\u8bf7\u624b\u52a8\u6e05\u7406$/
const WARN_DRAFT_OLD_DELETE_FAILED = /^\u65b0\u8349\u7a3f\u5df2\u4fdd\u5b58\uff0c\u4f46\u65e7\u8349\u7a3f\uff08UID (\d+)\uff09\u5220\u9664\u5931\u8d25\uff1a(.*)$/
const WARN_SENT_FOLDER_MISSING = /^\u672a\u627e\u5230\u5df2\u53d1\u9001\u6587\u4ef6\u5939\uff0c\u90ae\u4ef6\u5df2\u53d1\u9001\u4f46\u672a\u4fdd\u5b58\u53d1\u9001\u526f\u672c$/
const WARN_SENT_APPEND_REJECTED = /^\u90ae\u4ef6\u5df2\u53d1\u9001\uff0c\u4f46\u4fdd\u5b58\u5230\u5df2\u53d1\u9001\u6587\u4ef6\u5939\u5931\u8d25\uff1a\u670d\u52a1\u5668\u62d2\u7edd\u4e86 APPEND \u8bf7\u6c42$/
const WARN_SENT_APPEND_FAILED = /^\u90ae\u4ef6\u5df2\u53d1\u9001\uff0c\u4f46\u4fdd\u5b58\u5230\u5df2\u53d1\u9001\u6587\u4ef6\u5939\u5931\u8d25\uff1a(.*)$/
const WARN_SENT_NO_DRAFTS_FOLDER = /^\u90ae\u4ef6\u5df2\u53d1\u9001\uff0c\u4f46\u672a\u627e\u5230\u8349\u7a3f\u7bb1\uff0c\u672a\u80fd\u5220\u9664\u8349\u7a3f\uff08UID (\d+)\uff09$/
const WARN_SENT_DRAFT_NOT_DELETED = /^\u90ae\u4ef6\u5df2\u53d1\u9001\uff0c\u4f46\u670d\u52a1\u5668\u8349\u7a3f\u672a\u80fd\u5220\u9664\uff08UID (\d+)\uff09\uff0c\u8bf7\u624b\u52a8\u6e05\u7406$/
const WARN_SENT_DRAFT_DELETE_FAILED = /^\u90ae\u4ef6\u5df2\u53d1\u9001\uff0c\u4f46\u5220\u9664\u670d\u52a1\u5668\u8349\u7a3f\u5931\u8d25\uff1a(.*)$/

/**
 * 连接测试消息本地化。
 * @param message - 宿主返回的连接测试消息。
 * @param t - 翻译函数。
 * @param locale - 界面语言。
 * @returns 本地化后的消息。
 */
export function localizeConnectionMessage(message: string, t: HostTranslate, locale: UiLocale): string {
  const text = message.trim()
  if (text === '') return ''
  if (CONN_NOT_CONFIGURED.test(text)) return t('settings.testNotConfigured')
  if (CONN_IMAP_OK.test(text)) return t('settings.testImapOk')
  if (CONN_SMTP_OK.test(text)) return t('settings.testSmtpOk')
  if (CONN_SMTP_VERIFY_FAILED.test(text)) return t('settings.testSmtpVerifyFailed')
  const login = CONN_LOGIN_FAILED.exec(text)
  if (login !== null) return fill(t('settings.testLoginFailed'), { protocol: login[1] })
  const generic = CONN_CONNECT_FAILED.exec(text)
  if (generic !== null) return fill(t('settings.testConnectFailed'), { protocol: generic[1] })
  const detail = CONN_CONNECT_DETAIL.exec(text)
  if (detail !== null) {
    const protocol = detail[1]
    const rawDetail = detail[2].trim()
    if (locale === 'zh' || isSafeEnglishDetail(rawDetail)) {
      return fill(t('settings.testConnectDetail'), { protocol, detail: rawDetail })
    }
    return fill(t('settings.testConnectFailed'), { protocol })
  }
  return locale === 'zh' ? message : t('settings.testUnknown')
}

/**
 * 单条宿主 warning 本地化。
 * @param warning - 宿主 warnings 数组中的一条。
 * @param t - 翻译函数。
 * @param locale - 界面语言。
 * @returns 本地化后的 warning；无法识别时中文界面保留原文、英文界面给通用文案。
 */
export function localizeHostWarning(warning: string, t: HostTranslate, locale: UiLocale): string {
  const text = warning.trim()
  if (text === '') return ''
  const sameUid = WARN_DRAFT_SAME_UID.exec(text)
  if (sameUid !== null) return fill(t('compose.warning.draftSameUid'), { uid: sameUid[1] })
  const oldNoDraftsFolder = WARN_DRAFT_OLD_NO_DRAFTS_FOLDER.exec(text)
  if (oldNoDraftsFolder !== null) {
    return fill(t('compose.warning.draftOldNoDraftsFolder'), { uid: oldNoDraftsFolder[1] })
  }
  const oldMissing = WARN_DRAFT_OLD_MISSING.exec(text)
  if (oldMissing !== null) return fill(t('compose.warning.draftOldMissing'), { uid: oldMissing[1] })
  const oldNotDraft = WARN_DRAFT_OLD_NOT_DRAFT.exec(text)
  if (oldNotDraft !== null) return fill(t('compose.warning.draftOldNotDraft'), { uid: oldNotDraft[1] })
  const oldNotDeleted = WARN_DRAFT_OLD_NOT_DELETED.exec(text)
  if (oldNotDeleted !== null) return fill(t('compose.warning.draftOldNotDeleted'), { uid: oldNotDeleted[1] })
  const draftDeleteFailed = WARN_DRAFT_OLD_DELETE_FAILED.exec(text)
  if (draftDeleteFailed !== null) {
    const uid = draftDeleteFailed[1]
    const detail = draftDeleteFailed[2].trim()
    if (locale === 'zh' || isSafeEnglishDetail(detail)) {
      return fill(t('compose.warning.draftOldDeleteFailed'), { uid, detail })
    }
    return fill(t('compose.warning.draftOldDeleteFailedGeneric'), { uid })
  }
  if (WARN_SENT_FOLDER_MISSING.test(text)) return t('compose.warning.sentFolderMissing')
  if (WARN_SENT_APPEND_REJECTED.test(text)) return t('compose.warning.sentAppendRejected')
  const appendFailed = WARN_SENT_APPEND_FAILED.exec(text)
  if (appendFailed !== null) {
    const detail = appendFailed[1].trim()
    if (locale === 'zh' || isSafeEnglishDetail(detail)) {
      return fill(t('compose.warning.sentAppendFailed'), { detail })
    }
    return t('compose.warning.sentAppendFailedGeneric')
  }
  const noDrafts = WARN_SENT_NO_DRAFTS_FOLDER.exec(text)
  if (noDrafts !== null) return fill(t('compose.warning.sentNoDraftsFolder'), { uid: noDrafts[1] })
  const draftNotDeleted = WARN_SENT_DRAFT_NOT_DELETED.exec(text)
  if (draftNotDeleted !== null) return fill(t('compose.warning.sentDraftNotDeleted'), { uid: draftNotDeleted[1] })
  const sentDraftDeleteFailed = WARN_SENT_DRAFT_DELETE_FAILED.exec(text)
  if (sentDraftDeleteFailed !== null) {
    const detail = sentDraftDeleteFailed[1].trim()
    if (locale === 'zh' || isSafeEnglishDetail(detail)) {
      return fill(t('compose.warning.sentDraftDeleteFailed'), { detail })
    }
    return t('compose.warning.sentDraftDeleteFailedGeneric')
  }
  return locale === 'zh' ? warning : t('compose.warning.unknown')
}

/**
 * 本地化并去重一组宿主 warnings（保持顺序，忽略空白项）。
 * @param warnings - 宿主返回的 warnings。
 * @param t - 翻译函数。
 * @param locale - 界面语言。
 * @returns 本地化后的 warnings 列表。
 */
export function localizeHostWarnings(
  warnings: readonly string[],
  t: HostTranslate,
  locale: UiLocale,
): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const warning of warnings) {
    const localized = localizeHostWarning(warning, t, locale)
    if (localized === '' || seen.has(localized)) continue
    seen.add(localized)
    out.push(localized)
  }
  return out
}
