/**
 * 子智能体审批策略的纯逻辑：从会话日志判断这次 `agent/created` 是否应把委派期写下的
 * `approval/policy: never` 恢复成 `ask`，以及恢复后子智能体看到的委派提示词。
 *
 * DSH 0.4.0-alpha.1 在委派 in-process 子智能体时把审批策略钉成 `never`（事件带
 * `source: 'delegation'`），`ApprovalService` 在派发审批瀑布前就直接返回
 * `rejected`。父会话当前是 `ask` 时，本插件只恢复「委派写入、之后没被用户改过」的
 * 那种 `never`；用户显式写下的 `never`、父会话不是 `ask`、父会话不在线，都保持原样。
 */
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
// 仅类型：`subagent/descriptor` 的会话事件声明。
import type {} from '@deepseek-ai/dsh-subagent'

/** DSH 给 in-process 子智能体注入的委派运行时上下文名。 */
export const DELEGATION_CONTEXT_NAME = 'subagent:delegation'

/**
 * DSH 0.4.0-alpha.1 的 `SUBAGENT_DELEGATION_CONTEXT` 原文
 * （dsh-subagent/src/child-agent.ts）。逐字镜像一份，这样改写是可验证的纯文本替换，
 * 而不是另一段独立文案；升级 DSH 时若原文变了，这里也要同步。
 */
export const DELEGATION_CONTEXT_TEXT
  = 'You are a delegated subagent: your permission scope was fixed when you were started and cannot be '
    + 'widened from inside this session — operations that require approval are rejected automatically. '
    + 'When the task needs access beyond that scope, do not retry the denied operation; state the '
    + 'limitation in your reply so the delegating agent can handle it. Messages from other agents begin with '
    + '"Agent <name> sent a message:". Other user messages come from the human user, who reads this conversation '
    + 'directly. You can still message other agents to coordinate, but answer the human user in your reply.'

/**
 * 被恢复为 `ask` 的子智能体看到的委派上下文：保留权限范围与消息归属说明，只把
 * 「需要审批的操作会被自动拒绝」换成「走用户审批卡片；被拒绝或取消不要重试」。
 */
export const APPROVAL_DELEGATION_CONTEXT_TEXT = DELEGATION_CONTEXT_TEXT.replace(
  'operations that require approval are rejected automatically.',
  'operations that require approval go through the user approval cards; if an approval is '
  + 'rejected or cancelled, do not retry the operation and report the limitation back to the delegating agent.',
)

/**
 * 计算 effective approval policy 需要的服务面。`ApprovalService` 的
 * `effectivePolicy()` 是私有方法，这里只用它的公开 `overrideOf()` 与 `config`。
 */
export interface ApprovalPolicySource {
  readonly config: { readonly policy?: ApprovalPolicy }
  overrideOf(session: Session): ApprovalPolicy | undefined
}

/**
 * 一个会话当前生效的审批策略，与 `ApprovalService.effectivePolicy()` 同式：
 * 会话日志的最后 override，否则服务配置的默认值，再否则 `ask`。
 *
 * @param source - 审批服务的公开面（`overrideOf` + `config`）。
 * @param session - 要读策略的会话。
 * @returns `ask` 或 `never`。
 */
export function effectiveApprovalPolicy(source: ApprovalPolicySource, session: Session): ApprovalPolicy {
  return source.overrideOf(session) ?? source.config.policy ?? 'ask'
}

/**
 * 会话日志里最后一条 `approval/policy` 事件（没有则 undefined）。
 * 策略是「最后一条胜出」，所以只认最后一条的来源。
 *
 * @param events - 会话日志，按 seq 升序。
 * @returns 最后一条 `approval/policy` 事件。
 */
export function lastApprovalPolicyEvent(events: readonly SessionEvent[]): SessionEvent<'approval/policy'> | undefined {
  let last: SessionEvent<'approval/policy'> | undefined
  for (const event of events) {
    if (event.type === 'approval/policy') last = event
  }
  return last
}

/**
 * 子会话日志的第一条 `subagent/descriptor` 是否为可继续（continuable）模式。
 * 缺 descriptor（未知）时不纳入本插件；只看模式，不卡版本号。
 *
 * @param events - 子会话日志，按 seq 升序。
 * @returns `mode === 'continuable'` 时为 true。
 */
export function isContinuableSubagent(events: readonly SessionEvent[]): boolean {
  for (const event of events) {
    if (event.type !== 'subagent/descriptor') continue
    return event.data.mode === 'continuable'
  }
  return false
}

/**
 * 一次 `agent/created` 的处理结论。
 *
 * - `restore`：最后一条策略是委派写入的 `never`，追加 `approval/policy: ask` 并纳入；
 * - `include`：子会话已经是 `ask`（恢复或此前已恢复），只纳入提示词改写；
 * - `skip`：用户显式 `never`、默认 `never` 或日志里没有委派 `never`，完全不动。
 */
export type ApprovalRestoreDecision = 'restore' | 'include' | 'skip'

/**
 * 依据子会话当前策略与日志判定这次 `agent/created` 该做什么。
 *
 * @param childPolicy - 子会话当前 effective policy。
 * @param events - 子会话日志，按 seq 升序。
 * @returns 恢复、只纳入，或跳过。
 */
export function decideApprovalRestore(childPolicy: ApprovalPolicy, events: readonly SessionEvent[]): ApprovalRestoreDecision {
  if (childPolicy === 'ask') return 'include'
  const last = lastApprovalPolicyEvent(events)
  if (last === undefined) return 'skip'
  if (last.data.source !== 'delegation') return 'skip'
  if (last.data.policy !== 'never') return 'skip'
  return 'restore'
}
