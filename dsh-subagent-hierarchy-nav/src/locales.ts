/**
 * 本插件的 Web 字典：两栏的标题、角色标签与每一行的读屏名称。
 *
 * 上级栏的角色标签只在上级链不止一级时出现：链首是最顶层的主智能体（分区标题已经
 * 说明），其余每一级都是「上级智能体」。这样一级子智能体的常见场景只有一行标题，
 * 多级时也能一眼分出顶层与中间层。同级栏反过来——每行都是平级，只在不是「可继续」
 * 的常规子会话时补一个创建方式标签，免得把一次性任务当成能接着聊的会话。
 */
import type {} from '@deepseek-ai/dsh-client-ui-slots'

/** 本插件拥有的 locale 命名空间。 */
export const NS = 'dsh-subagent-parent-nav'

/** 简体中文字典，同时是键的源集合。 */
export const zh = {
  'section.title': '主智能体',
  'sibling.title': '同级智能体',
  'row.parent': '上级智能体',
  'row.jump': '跳转到 {title}',
  'row.jumpRunning': '跳转到 {title}（正在运行）',
  'row.current': '当前会话：{title}',
  'row.currentRunning': '当前会话：{title}（正在运行）',
  'sibling.oneShot': '一次性',
  'sibling.unknown': '模式未知',
  'activity.running': '正在运行',
  'activity.inactive': '当前未运行',
}

/** 本插件的 locale 键联合。 */
export type SubagentParentKey = keyof typeof zh

/** 英文字典，按中文键集合校验。 */
export const en = {
  'section.title': 'Main agent',
  'sibling.title': 'Sibling agents',
  'row.parent': 'Ancestor agent',
  'row.jump': 'Open {title}',
  'row.jumpRunning': 'Open {title} (running)',
  'row.current': 'Current session: {title}',
  'row.currentRunning': 'Current session: {title} (running)',
  'sibling.oneShot': 'One-shot',
  'sibling.unknown': 'Unknown mode',
  'activity.running': 'Running',
  'activity.inactive': 'Not running',
} satisfies Record<SubagentParentKey, string>

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** 「主智能体」一栏的文案命名空间；注册项的 `locale:` 与 `t` 座位都按它取键。 */
    'dsh-subagent-parent-nav': SubagentParentKey
  }
}
