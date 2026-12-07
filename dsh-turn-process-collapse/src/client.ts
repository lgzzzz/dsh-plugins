/**
 * 浏览器入口：`⌘⌥.` / `Ctrl+Alt+.` 折叠当前会话已展开的工作步骤。
 *
 * 一次收所有展开的轮次过程（带锁的除外）与过程组标题，没有外层时再收单步详情，把最新一轮的
 * 平铺明细封口成历史轮次的组头形态，并按阅读线补偿滚动位置。
 *
 * 同一份折叠实现另以客户端服务 `turnProcessCollapse` 暴露给其它插件（手机端轮次按钮直接
 * 调用，行为与按键一致）。
 *
 * 锁定器在 `dsh-turn-process-pin`；两包通过 `dsh-turn-process-utils` 共用锁标记常量。
 * 上游锚点与已知边界见 docs/dsh-turn-process-collapse.md。
 */
import { installCollapseSeal } from './collapse-seal.ts'
import { installCollapseStepsBridge } from './collapse-steps.ts'
import { name } from './runtime.ts'
import { TurnProcessCollapseService } from './service.ts'
import type { Context } from '@deepseek-ai/cordis'

export { name }

export function apply(ctx: Context): void {
  // 服务先挂出来：其它插件（手机端轮次按钮）按名字取用，行为与固定键共用同一份实现。
  new TurnProcessCollapseService(ctx)
  installCollapseSeal(ctx)
  installCollapseStepsBridge(ctx)
}
