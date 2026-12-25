/**
 * 本包的运行时基础：插件名、诊断前缀，以及从 `dsh-shortcut-utils` 复用的固定输入 / 主视图查询。
 *
 * 固定行与免聚焦桥接必须一起装：桥接靠固定目录行判断「这一按归谁」，固定行负责注册这些行。
 */
import { warnWith } from 'dsh-shortcut-utils/runtime.ts'
import type { KeydownInput, SessionId } from 'dsh-shortcut-utils/runtime.ts'

export { isKeydown, mainViewSessionId } from 'dsh-shortcut-utils/runtime.ts'
export type { KeydownInput, SessionId } from 'dsh-shortcut-utils/runtime.ts'

/** 插件 id：模块表 id、诊断前缀与固定输入标签都用它。 */
export const name = 'dsh-global-keyboard-shortcuts'

/** 输出一行带插件前缀的诊断信息。 */
export const warn = warnWith(name)

/** 本包用到的会话标识类型（从共享查询再导出，调用处不必另取）。 */
export type Session = SessionId
