/**
 * 本插件的 Web 字典：超时提示的可见文案。
 *
 * 提示本身由上游 `openWorkspaceSession` 的 `createFailed` 通道显示，它把错误的 `message`
 * 原样当文案，所以这里只提供一条带秒数的句子；locale 服务缺席时退回简体中文。
 */
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-slots'

/** 本插件拥有的 locale 命名空间。 */
export const NS = 'dsh-session-create-timeout'

/** 简体中文字典，同时是键的源集合。 */
export const zh = {
  timedOut: 'Host {seconds} 秒没有回包，已放弃这次请求，请重试。',
}

/** 本插件的 locale 键联合。 */
export type SessionCreateTimeoutKey = keyof typeof zh

/** 英文字典，按中文键集合校验。 */
export const en: Record<SessionCreateTimeoutKey, string> = {
  timedOut: 'The Host did not answer within {seconds}s. This attempt was dropped; please try again.',
}

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** 本插件的字典命名空间。 */
    'dsh-session-create-timeout': SessionCreateTimeoutKey
  }
}

/** 命名空间绑定后的翻译函数（键域收窄到本插件字典）。 */
export type TimeoutTranslate = TranslateNS<typeof NS>

/** locale 服务缺席时的翻译座位：按简体中文字典与 `{name}` 占位符取值。 */
export const translateZh: TimeoutTranslate = ((key: string, params?: Record<string, unknown>) => {
  const template: string = zh[key as SessionCreateTimeoutKey]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => name in params ? String(params[name]) : whole)
}) as TimeoutTranslate
