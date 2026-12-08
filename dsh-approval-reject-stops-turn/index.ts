/**
 * 拒绝审批后立即停止当前回合。
 *
 * 授权卡上的「拒绝」只让这一次工具调用失败，回合照常继续：模型可能紧接着再走一步，
 * 用户想纠正就得等它动完再补一句。本插件把这次拒绝升级成「用户中止」——当前回合立即
 * 结束，会话保持打开，用户下一条提示词作为新回合执行。
 *
 * 两个钩子：
 *   - `approval/request`（`prepend: true`）：只观察，把应答链的结果原样返回；结果是
 *     `rejected` 时记一次「交互式拒绝」。这条记录把用户亲手点的拒绝与
 *     `approval: 'never'` 策略在分发前的自动拒绝分开——策略拒绝根本不会进入应答链，
 *     因此不留记录，也就不会停回合。
 *   - `session/event` 的 `approval/decided`：结果已经定局（`decide()` 的 abort 竞速
 *     监听已移除），按记录停回合。晚一个微任务再取消：`session/event` 在 append 的发布
 *     窗口内同步触发，此时嵌套 append 会抛错；一个微任务既离开发布窗口，又远早于下一步
 *     模型请求。
 *
 * 不能在 `approval/request` 的包装里直接取消：`ApprovalService.decide()` 拿 `req.signal`
 * 与应答链赛跑，此时 abort 会先赢，结果被改写成 `cancelled`，拒绝与工具结果一起丢掉。
 *
 * 停回合走 `Agent.cancel({ kind: 'user' }, { keepInbox: true })`，与用户点「停止」同一条
 * 通路：已启动的兄弟工具调用被中止，`agent/turn-stopping` 钩子不跑，排队消息保留。
 * 被拒工具的结果仍在历史里（`Error: the user rejected tool "<name>"`），模型在下一个
 * 回合看得到。停用本行为的方式就是卸载本 bundle；插件没有配置项，也没有客户端半部。
 */
import type { Context } from '@deepseek-ai/cordis'
// 空类型导入：加载 `agents` 服务、`approval/request` 瀑布与 `approval/decided` 会话事件的
// 类型声明；不引入运行时导入。
import type {} from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-approval/types'

/** 插件标识（日志名，与包名一致）。 */
export const name = 'dsh-approval-reject-stops-turn'

/** 停回合需要 `agents` 服务；它不在时插件不装载（没有 Agent 也就不可能有审批）。 */
export const inject = ['agents']

/** 交互式拒绝的待消费次数：SessionId → 次数。 */
export type RejectionCounts = Map<Session['id'], number>

/**
 * 记一次交互式拒绝。
 * @param counts - 当前插件的次数表。
 * @param sessionId - 发起审批请求的会话。
 */
export function markRejection(counts: RejectionCounts, sessionId: Session['id']): void {
  counts.set(sessionId, (counts.get(sessionId) ?? 0) + 1)
}

/**
 * 消费一次交互式拒绝记录。
 * @param counts - 当前插件的次数表。
 * @param sessionId - 结果已定局的会话。
 * @returns 这条 `approval/decided` 是否来自用户亲手点的拒绝。
 */
export function consumeRejection(counts: RejectionCounts, sessionId: Session['id']): boolean {
  const pending = counts.get(sessionId) ?? 0
  if (pending === 0) return false
  if (pending === 1) counts.delete(sessionId)
  else counts.set(sessionId, pending - 1)
  return true
}

/**
 * 丢掉某个会话的残留记录（回合结束时调用；拒绝结果没写成 `approval/decided` 时会留下）。
 * @param counts - 当前插件的次数表。
 * @param sessionId - 刚结束回合的会话。
 */
export function forgetRejections(counts: RejectionCounts, sessionId: Session['id']): void {
  counts.delete(sessionId)
}

/**
 * 判断这条已提交事件是否该触发停止，命中时消费一条记录。
 * @param counts - 当前插件的次数表。
 * @param sessionId - 事件所属会话。
 * @param event - 刚提交的会话事件。
 * @returns 是否停止该会话的当前回合。
 */
export function takeStopDecision(counts: RejectionCounts, sessionId: Session['id'], event: SessionEvent): boolean {
  if (event.type !== 'approval/decided') return false
  if (event.data.outcome !== 'rejected') return false
  return consumeRejection(counts, sessionId)
}

/**
 * 安装「拒绝审批即停回合」。
 * @param ctx - 宿主半部的根上下文。
 */
export function apply(ctx: Context): void {
  const counts: RejectionCounts = new Map()

  ctx.on('approval/request', async (request, next) => {
    const outcome = await next()
    if (outcome === 'rejected') markRejection(counts, request.agent.session.id)
    return outcome
  }, { prepend: true })

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') {
      forgetRejections(counts, session.id)
      return
    }
    if (!takeStopDecision(counts, session.id, event)) return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return
    queueMicrotask(() => {
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      } catch (error: unknown) {
        ctx.logger.warn(`${name}: the rejected approval could not stop the turn: ${String(error)}`)
      }
    })
  })
}
