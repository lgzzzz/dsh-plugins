/**
 * 浏览器入口：把已结束轮次的中间过程锁定为展开。
 *
 * 本插件的存在就是行为开关——从 profile 的 `dsh.profile.bundles` 里移除本包，下一轮
 * 「新消息到达 / 回答结束后」的自动折叠立即恢复。没有配置项、不注册槽位；副作用只有
 * per-session Chat store 的展开记录（内存态，刷新即清）、标题上的锁标记、一条样式与一个
 * document 级点击拦截，随插件卸载一并清理。
 *
 * `⌘⌥.` 折叠桥在 `dsh-turn-process-collapse`；两包通过 `dsh-turn-process-utils` 共用
 * 锁标记常量。上游锚点与已知边界见 docs/dsh-turn-process-pin.md。
 */
import { installPin } from './pin.ts'
import { name } from './runtime.ts'
import type { Context } from '@deepseek-ai/cordis'

export { name }

export function apply(ctx: Context): void {
  ctx.effect(() => {
    const controller = installPin()
    return () => controller.dispose()
  }, `${name}: turn process lock`)
}
