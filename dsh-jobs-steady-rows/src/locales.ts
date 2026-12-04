/**
 * 「前台任务」分区的文案。只有分区标题：行上的文案全部来自上游后台任务分区那一份字典
 * （复用的行组件按 `locale: 'job'` 读它）。
 */

/** 本插件的字典命名空间。 */
export const NS = 'foregroundJobs'

/** 中文文案。 */
export const zh = {
  'section.title': '前台任务',
}

/** 英文文案。 */
export const en = {
  'section.title': 'Foreground tasks',
}

/** 文案键。 */
export type ForegroundJobKey = keyof typeof zh
