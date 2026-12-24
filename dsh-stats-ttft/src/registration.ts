/** 本插件在 `conversation.composer.dock` 里的注册契约。 */
import { STATS_SLOT } from './shadow.ts'

/** 输入框下方的 dock 槽键（TTFT 遮蔽与上下文 Token 控件共用）。 */
export const DOCK_SLOT = STATS_SLOT

/** 本插件在该槽里的注册 id。 */
export const DOCK_ID = 'dsh-context-meter-tokens'

/** 排在性能（order 0）与用量（order 1）两个上游胶囊之后。 */
export const DOCK_ORDER = 10

/** 复用的上游会话字典命名空间。 */
export const LOCALE_NS = 'conversation'
