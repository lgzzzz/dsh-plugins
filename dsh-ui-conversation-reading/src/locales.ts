/**
 * 手机端轮次按钮的文案：走 Client locale，命名空间是本插件名。
 *
 * 三枚按钮各一条 `aria-label`，工具栏本身一条分组名；桌面档不渲染这组控件，文案不会出现。
 */
import type {} from '@deepseek-ai/dsh-client-ui-slots'

/** 本插件的 locale 命名空间。 */
export const NS = 'dsh-ui-conversation-reading'

/** 中文文案。 */
export const zh = {
  'turn.group': '轮次',
  'turn.previous': '上一轮',
  'turn.collapse': '折叠中间步骤',
  'turn.next': '下一轮',
}

/** 英文文案。 */
export const en = {
  'turn.group': 'Turns',
  'turn.previous': 'Previous turn',
  'turn.collapse': 'Collapse steps',
  'turn.next': 'Next turn',
}

/** 文案键。 */
export type TurnControlsKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** 本插件的字典命名空间；按钮文案按它取键。 */
    'dsh-ui-conversation-reading': TurnControlsKey
  }
}
