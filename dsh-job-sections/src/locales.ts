/**
 * 「前台任务」活动的文案：活动标题，以及展开后的输出面板要的那组终端词条
 * （复制 / 已复制 / 运行中等）。行上的字仍由活动项自己给（命令文本、状态、时长），
 * 不借上游后台任务活动那一份字典。
 */

import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

/** 本插件的字典命名空间。 */
export const NS = 'foregroundJobs'

/** 中文文案。 */
export const zh = {
  'activity.title': '前台任务',
  'terminal.commandLine': '命令行 {n}',
  'terminal.signal': '信号 {signal}',
  'terminal.exitCode': '退出码 {code}',
  'terminal.noExitCode': '没有退出码',
  'terminal.running': '运行中',
  'terminal.failed': '失败',
  'terminal.done': '完成',
  'terminal.copy': '复制',
  'terminal.copied': '已复制',
  'terminal.noOutput': '暂无输出',
  'terminal.collapseAria': '收起输出',
  'terminal.collapse': '收起',
  'terminal.expandAria': '展开隐藏的 {hidden} 行',
  'terminal.expand': '展开 {hidden} 行',
  'output.gap': '前面的输出已被丢弃，下面是保留的最后一段。',
  'output.error': '输出流中断：{error}',
}

/** 英文文案。 */
export const en = {
  'activity.title': 'Foreground tasks',
  'terminal.commandLine': 'Command line {n}',
  'terminal.signal': 'Signal {signal}',
  'terminal.exitCode': 'Exit code {code}',
  'terminal.noExitCode': 'No exit code',
  'terminal.running': 'Running',
  'terminal.failed': 'Failed',
  'terminal.done': 'Done',
  'terminal.copy': 'Copy',
  'terminal.copied': 'Copied',
  'terminal.noOutput': 'No output',
  'terminal.collapseAria': 'Collapse output',
  'terminal.collapse': 'Collapse',
  'terminal.expandAria': 'Expand {hidden} hidden lines',
  'terminal.expand': 'Expand {hidden} lines',
  'output.gap': 'Earlier output was dropped; only the retained tail is shown.',
  'output.error': 'Output stream failed: {error}',
}

/** 文案键。 */
export type ForegroundJobKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** 本插件自己的文案（活动标题与前台输出面板的终端词条）。 */
    'foregroundJobs': ForegroundJobKey
  }
}
