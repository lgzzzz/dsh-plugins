/**
 * 按会话取输入面（composer）并把键盘交回去。
 *
 * 输入面由会话作用域里的 `conversation` 服务提供：`resolver.for(actx)` 给出该会话的
 * `SessionInput`，它的 `focus()` 正是上游留给「抢走焦点的浮层」的归还动作——它把键盘与上一次
 * 的选区一起交还给输入框（Facade 内部走 Lexical 的 `editor.focus()`）。
 *
 * 会话不存在、正在切换换代、或组合里没有会话 UI（本来就没有输入框）时返回 undefined，
 * 本插件静默跳过这一条：作答本身已经完成，不该因为聚焦失败留下异常。
 */
import { warn } from './runtime.ts'
import type { IConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ISessions, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { Context } from '@deepseek-ai/cordis'

/** 会话标识：直接取上游 `SessionSummary.id` 的类型（含品牌），不另定义。 */
export type SessionId = SessionSummary['id']

/** 输入面里本插件唯一用到的能力：把键盘交还输入框。 */
export interface ComposerFocus {
  focus(): void
}

/**
 * 某个会话的输入面；取不到时返回 undefined。
 *
 * `sessions.scope(id)` 只在会话仍被保留时给出作用域（切换过程中可能暂时没有）；
 * `conversation` 服务缺席说明这套组合里没有输入框，这不算错误。
 *
 * @param scope - 浏览器半部的根上下文（提供 `sessions` 服务）。
 * @param sessionId - 刚作答完毕的会话。
 * @returns 可调用 `focus()` 的输入面。
 */
export function composerFocusFor(scope: Context, sessionId: SessionId): ComposerFocus | undefined {
  const sessions: ISessions | undefined = scope.sessions
  if (sessions === undefined || typeof sessions.scope !== 'function') return undefined
  const scoped = sessions.scope(sessionId)
  if (scoped === undefined) return undefined
  const conversation: IConversation | undefined = scoped.get('conversation')
  const resolver = conversation?.input
  if (resolver === undefined || typeof resolver.for !== 'function') return undefined
  try {
    return resolver.for(scoped)
  } catch (error) {
    // 会话正在换代（切走或替换）时 `for()` 会抛错：这一次作答已经结束，不把异常抛给发布方。
    warn('作答后取不到输入面，跳过聚焦：', error)
    return undefined
  }
}
