/**
 * 浏览器半部：兜底遮蔽「会话续跑」恢复卡片的 slot 单元格，渲染空。
 *
 * 恢复通知的主动处理在独立插件 `dsh-auto-handle-resume-notices`（Host 半部）：它跟随官方
 * `sessionAutoResume` 服务，把待决定 → resume、当前 run 已落定 → dismiss、earlierRuns →
 * acknowledge，官方 view 清空后卡片本来就不会渲染。本包这一层是遮蔽兜底：处理器不可用或
 * 失败时仍不让卡片露出；停用本插件也不影响那个独立的处理插件。
 *
 * `shell.overlay` 是 list slot，同 id 的条目按 `priority` 升序排列、只有最低的一条渲染。
 * 上游 `@deepseek-ai/dsh-session-auto-resume` 以默认 priority 0 注册
 * `session-auto-resume.card`；这里用 -1 抢在它前面，卡片组件就永远不渲染。
 *
 * 只动浏览器里的这一个单元格：Host 的标记、恢复队列与继续消息都不受影响。
 * 上游若改了卡片 id 或把 priority 压到 -1 以下，这条遮蔽即失效（css-contract.json 钉住这些事实）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'

export const name = 'dsh-hide-auto-resume-card'

/** 上游恢复卡片在 `shell.overlay` 里的单元格 id。 */
const CARD_ID = 'session-auto-resume.card'

/** 比上游默认 priority 更低；list slot 的同一单元格只有最低的那条渲染。 */
const SHADOW_PRIORITY = -1

/** 用到的客户端服务：只要 slots。 */
export const inject = ['slots']

/**
 * 注册空的占位条目。放在 `slots.inject` 里，`shell.overlay` 尚未声明时等待它声明，
 * 卸载时随 `ctx.effect` 一起撤销。
 * @param ctx - 浏览器插件上下文。
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: CARD_ID,
    priority: SHADOW_PRIORITY,
  }, () => null)))
}
