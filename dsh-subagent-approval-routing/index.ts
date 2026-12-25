/**
 * 宿主半部：父会话为 `ask` 时，让 in-process 子智能体的审批进入正常审批卡片。
 *
 * DSH 0.4.0-alpha.1 委派子智能体时会把子会话的 `approval/policy` 钉成 `never`
 * （`source: 'delegation'`），`ApprovalService` 在派发 `approval/request` 前就直接
 * 返回 `rejected`。本插件在子会话首回合前（`agent/created` 是 serial、被 await 的）
 * 只把这类「委派写入、还没被用户改过」的 `never` 恢复为 `ask`，并按会话改写
 * `subagent:delegation` 运行时上下文里「审批会被自动拒绝」那句提示词。
 *
 * 不覆盖用户显式的 `never`，不放宽父会话的 `never`，不自动允许任何操作；恢复后
 * 的审批仍由既有审批卡片逐次作答。失败只记告警，绝不让子会话创建失败。
 */
import type { Context } from '@deepseek-ai/cordis'
// 仅类型：`agent/created` / `agent/disposed` 事件、`agents` 服务与 Agent 的 session。
import type {} from '@deepseek-ai/dsh-agent'
// 仅类型：`system-prompt/assemble` 瀑布与 AssembleContext.session。
import type {} from '@deepseek-ai/dsh-system-prompt'
// 仅类型：`approval/policy` 事件、`approval` 服务与 ApprovalPolicy。
import type {} from '@deepseek-ai/dsh-user-approval'
// 仅类型：`subagent/descriptor` 事件的类型声明。
import type {} from '@deepseek-ai/dsh-subagent'
import {
  APPROVAL_DELEGATION_CONTEXT_TEXT,
  DELEGATION_CONTEXT_NAME,
  decideApprovalRestore,
  effectiveApprovalPolicy,
  isContinuableSubagent,
} from './src/host/policy.ts'

/** 插件 id：patch 行、日志前缀与客户端 bundle 名都用它。 */
export const name = 'dsh-subagent-approval-routing'

/**
 * 本插件读取 `agents`（找在线父会话）与 `approval`（读 effective policy）；
 * 两个服务都在才装载，避免对不存在的审批能力做任何假设。
 */
export const inject = ['agents', 'approval']

/**
 * 记一条告警；日志服务本身出问题也不能让会话创建或提示词组装失败。
 *
 * @param ctx - 宿主 Context。
 * @param message - 中文说明。
 * @param cause - 抛出的异常。
 */
function warn(ctx: Context, message: string, cause: unknown): void {
  const detail = cause instanceof Error ? cause.message : String(cause)
  try {
    ctx.logger?.warn?.(`[${name}] ${message}：${detail}`)
  } catch {
    // 记日志失败不再向上抛：调用方本来就在兜「保持原样」。
  }
}

/**
 * 装配宿主半部。
 *
 * @param ctx - 宿主 Context（已声明 inject：agents、approval）。
 */
export function apply(ctx: Context): void {
  /**
   * 已恢复（或本来就是 ask）的子会话 id：只有这些会话的 `subagent:delegation`
   * 上下文会被改写。`agent/disposed` 时移除。
   */
  const enabled = new Set<string>()

  ctx.on('agent/created', async ({ agent, signal }) => {
    try {
      if (signal?.aborted) return
      const session = agent.session
      const header = session.header
      // 只处理 in-process 的子智能体会话：header 标了 subagent 且指明父会话。
      if (header.origin !== 'subagent' || header.parentSession === undefined) return
      if (enabled.has(session.id)) return

      // 父会话不在线（独立恢复的子会话）时跳过：没有可参照的 ask 策略。
      const parent = ctx.agents.get(header.parentSession)
      if (parent === undefined) return

      const approval = ctx.approval
      // 父会话当前必须真的是 ask；父会话的 never 不放宽。
      if (effectiveApprovalPolicy(approval, parent.session) !== 'ask') return

      const events = await session.readEvents()
      if (signal?.aborted) return
      // 只覆盖可继续（continuable）的 in-process 子智能体；one-shot / 未知不处理。
      if (!isContinuableSubagent(events)) return
      const decision = decideApprovalRestore(effectiveApprovalPolicy(approval, session), events)
      if (decision === 'skip') return
      // readEvents 的 await 之间可能有第二次 created 并发进入；此处再查一次幂等。
      if (enabled.has(session.id)) return

      if (decision === 'restore') {
        // 用不带 source 的运行时策略事件覆盖委派期的 never；不往对话里 inject 用户消息。
        session.append('approval/policy', { policy: 'ask' })
      }
      enabled.add(session.id)
    } catch (error: unknown) {
      // 整个监听兜底：本插件失败不得让子智能体创建失败，保持日志原样。
      warn(ctx, '无法为子会话恢复审批策略（保持原样）', error)
    }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    enabled.delete(agent.session.id)
  })

  // root 级监听器不带 scope tag；dsh-scope 的 scopeTarget 过滤器会把它放行到每个
  // scope（`if (tag === undefined) return true`），所以能收到 scoped 的子会话组装。
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const result = await next()
    try {
      const session = context.session
      if (session === undefined || !enabled.has(session.id)) return result
      return {
        ...result,
        contexts: result.contexts.map(entry => entry.name === DELEGATION_CONTEXT_NAME
          ? { ...entry, text: APPROVAL_DELEGATION_CONTEXT_TEXT }
          : entry),
      }
    } catch (error: unknown) {
      warn(ctx, '无法改写子会话的委派上下文（保持原样）', error)
      return result
    }
  })
}
