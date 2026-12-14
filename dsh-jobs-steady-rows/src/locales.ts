/**
 * 「前台任务」活动的文案：只有活动标题。行上的字全部由活动项自己给（命令文本、状态、时长），
 * 不再借上游后台任务活动那一份字典。
 */

import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

/** 本插件的字典命名空间。 */
export const NS = 'foregroundJobs'

/** 中文文案。 */
export const zh = {
  'activity.title': '前台任务',
}

/** 英文文案。 */
export const en = {
  'activity.title': 'Foreground tasks',
}

/** 文案键。 */
export type ForegroundJobKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** 本插件自己的文案（活动标题）。 */
    'foregroundJobs': ForegroundJobKey
  }
}
