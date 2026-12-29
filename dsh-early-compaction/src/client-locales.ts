/**
 * 本插件 Web 半部的 locale 字典：设置行「提前自动压缩」的标题、说明、按钮与错误提示。
 *
 * 可见文案走 Client locale（`t` 由注册项的 `locale:` 座位交进来；locale 服务缺席或测试环境
 * 退回简体中文）。说明文案只保留目标百分比、预估触发 token 与“只下调、不上调”提示。
 */
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'

/** 本插件拥有的 locale 命名空间（也用于设置行的 `locale:` 座位）。 */
export const NS = 'dsh-early-compaction'

/** 本插件命名空间的类型形态。 */
export type EarlyCompactionLocaleNS = typeof NS

/** 简体中文字典，同时是键的源集合。 */
export const zh = {
  title: '提前自动压缩',
  description: '目标 {percent}%，{window} 窗口约 {tokens} tokens 触发；只下调、不上调',
  inputLabel: '自动压缩阈值（百分比，1–90）',
  apply: '应用',
  saving: '正在保存…',
  saved: '已保存',
  loading: '正在读取设置…',
  errorNumber: '请输入 1 到 90 之间的数字',
  errorRange: '阈值需在 1% 到 90% 之间',
  errorSave: '保存失败，请重试',
  errorUnavailable: '设置暂不可用',
  readOnly: '当前设置只读，无法在此修改',
}

/** 本插件的 locale 键联合。 */
export type EarlyCompactionKey = keyof typeof zh

/** 英文字典，按中文键集合校验。 */
export const en = {
  title: 'Earlier auto-compaction',
  description: 'Target {percent}%: about {tokens} tokens in a {window} window; only lowers, never raises',
  inputLabel: 'Auto-compaction threshold (percent, 1–90)',
  apply: 'Apply',
  saving: 'Saving…',
  saved: 'Saved',
  loading: 'Loading settings…',
  errorNumber: 'Enter a number from 1 to 90',
  errorRange: 'The threshold must be between 1% and 90%',
  errorSave: 'Could not save. Try again.',
  errorUnavailable: 'Settings are unavailable right now',
  readOnly: 'This setting is read-only here',
} satisfies Record<EarlyCompactionKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** 本插件设置行的字典命名空间。 */
    'dsh-early-compaction': EarlyCompactionKey
  }
}

/** locale 服务缺席时的翻译座位：按简体中文字典与 `{name}` 占位符取值。 */
export const translateZh: TranslateNS<EarlyCompactionLocaleNS> = ((key: string, params?: Record<string, unknown>) => {
  const template = (zh as Record<string, string>)[key]
  if (template === undefined) return key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => name in params ? String(params[name]) : whole)
}) as TranslateNS<EarlyCompactionLocaleNS>
