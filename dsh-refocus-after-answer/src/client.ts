/**
 * 浏览器半部：审批 / 提问作答后把焦点交回输入框。
 *
 * 订阅 `uiSession.pendingInteractions`（每个会话当前最高优先级的待答交互）：某条
 * approval / question / plan-review 从表里消失，就说明它刚被作答。作答途径不限——面板上的
 * 「允许 / 拒绝」、提问卡片的提交或取消、`dsh-global-keyboard-shortcuts` 的 `Enter` / `Esc` 免聚焦桥
 * ——都走同一条状态发布，所以这里判「作答完成」而不是判某个按键。
 *
 * 同一个回合里紧接着的下一个请求（换了一条记录）不算作答：浮层还在，键盘仍归它。
 *
 * 取输入面用会话作用域的 `conversation` 服务，交还动作用它的 `focus()`（见 composer.ts）；
 * 浮层摘除与 React 提交之间的时序由 restore.ts 按帧重试处理。
 */
import { answeredSessions, type PendingTable } from './answered.ts'
import { composerFocusFor, type SessionId } from './composer.ts'
import { restoreComposerFocus } from './restore.ts'
import { name, warn } from './runtime.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { UiSessionService } from '@deepseek-ai/dsh-client-ui-session/client'

export { name }

/** 待答交互表由会话 UI 服务发布；输入面由会话作用域的 `conversation` 服务提供。 */
export const inject = ['sessions', 'uiSession']

/**
 * 安装「作答后聚焦输入框」。
 * @param ctx - 浏览器半部的根上下文。
 */
export function apply(ctx: Context): void {
  const uiSession: UiSessionService = ctx.uiSession
  const interactions = uiSession?.pendingInteractions
  if (interactions === undefined || typeof interactions.subscribe !== 'function') {
    warn('uiSession 没有发布待答交互表，「答完聚焦输入框」未安装')
    return
  }
  // 装上那一刻正在等答的请求不是「刚作答」：先取一份基线，只对比之后的变化。
  let previous: PendingTable<SessionId> = interactions.getSnapshot()
  ctx.effect(() => interactions.subscribe(() => {
    const next: PendingTable<SessionId> = interactions.getSnapshot()
    const answered: SessionId[] = answeredSessions(previous, next)
    previous = next
    for (const sessionId of answered) {
      const composer = composerFocusFor(ctx, sessionId)
      if (composer !== undefined) restoreComposerFocus(() => {
        composer.focus()
      })
    }
  }), `${name}: pending interactions`)
}
