/**
 * 本包的运行时基础：插件名、诊断前缀，以及从 `dsh-shortcut-utils` 复用的固定输入查询。
 */
import { warnWith } from 'dsh-shortcut-utils/runtime.ts'

export { isKeydown } from 'dsh-shortcut-utils/runtime.ts'
export type { KeydownInput } from 'dsh-shortcut-utils/runtime.ts'

/** 插件 id：模块表 id、诊断前缀与样式 `data-plugin` 都用它。 */
export const name = 'dsh-turn-process-display-control'

/** 输出一行带插件前缀的诊断信息。 */
export const warn = warnWith(name)
