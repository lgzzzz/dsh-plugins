/**
 * 「折叠中间步骤」的能力面：由 `dsh-turn-process-display-control` 以客户端服务
 * `turnProcessDisplayControl` 暴露，手机端轮次按钮按名字取用。
 *
 * 跨插件协作只走服务、不 import 另一个插件的 `src`（见 docs/plugin-scope.md）。服务名的
 * 字符串与 `dsh-turn-process-display-control/src/service.ts` 的 `COLLAPSE_SERVICE_NAME` 必须一致，
 * 由 `test/turn-controls.test.mjs` 对照那边的导出断言。
 */

/** 服务名。 */
export const COLLAPSE_SERVICE_NAME = 'turnProcessDisplayControl'

/** 其它插件用到的折叠能力面（与提供方的导出类型结构一致）。 */
export interface TurnProcessCollapseFace {
  /**
   * 折叠 target 所在会话里已展开的中间步骤。
   * @param target - 会话里的任意元素；缺省按主会话处理。
   * @returns 折了几个展开项（0 不报错）。
   */
  collapse(target?: Element | null): number
}
