/**
 * 纯逻辑：哪些会话可以获得远程执行主机，以及如何把授予结果写成不向事件监听路径抛错的形式。
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { AllowedHost, ExecHostPolicyService } from '@deepseek-ai/dsh-exec-host-policy'
import type { HostTarget } from './config.ts'

/** 一次授予尝试的结果；失败携带原因，由调用方记日志。 */
export type GrantResult =
  | { readonly status: 'granted' }
  | { readonly status: 'skipped'; readonly reason: 'no-targets' | 'parent-session' | 'seeded' | 'no-cwd' | 'not-local-only' }
  | { readonly status: 'failed'; readonly sessionId: string; readonly error: unknown }

/**
 * 构造写入的完整 allowed hosts 列表：本机在前，随后是按配置顺序的远程主机。
 * 官方 `setAllowedHosts` 接收完整列表并整体替换，所以本机必须显式保留。
 * @param hosts - 配置的远程主机。
 * @returns 传给 `setAllowedHosts` 的新数组。
 */
export function targetHosts(hosts: readonly HostTarget[]): AllowedHost[] {
  return [
    { kind: 'local' },
    ...hosts.map(host => ({ kind: 'exec-host', id: host.id, cwd: host.cwd } as const)),
  ]
}

/**
 * allowed hosts 是否恰好只有本机一项。这是本插件唯一会改写的前置条件：
 * 远程工作区（单远程主机）、已授予过的会话（本机 + 远程）、用户或其它插件写入的列表都不满足。
 * @param allowed - `ctx.execHostPolicy.allowedHosts(session)` 的返回值。
 * @returns 恰为 `[{kind: 'local'}]` 时为 true。
 */
export function isLocalOnly(allowed: readonly AllowedHost[]): boolean {
  return allowed.length === 1 && allowed[0]?.kind === 'local'
}

/**
 * 尝试给一个 Agent 的会话追加远程执行主机。本函数不抛错。
 *
 * - `header.parentSession` 有值的会话（子智能体、side / rewind 等派生会话，以及带来源 id 的
 *   历史普通 fork）跳过；`header.isSeeded === true` 的 fork 也一律跳过：官方工作区放置逻辑
 *   对所有 seeded 会话不生效，这里同样不补写，避免远程工作区 fork 的继承前缀缺少
 *   allowed-hosts 记录时被误授予本机 + 远程。已继承两项记录的 fork 靠日志里的记录继续工作。
 * - 没有 `header.cwd` 的会话不是工作区会话，跳过。
 * - 通过 `setAllowedHosts` 写入，不调用 `setCurrentHost`：写入不改当前执行主机。
 * @param policy - 官方 exec-host-policy 服务（或其只含所需方法的替身）。
 * @param agent - 待检查的 Agent。
 * @param targets - `targetHosts()` 构造的完整列表。
 * @returns 授予、跳过（附原因）或失败（附会话 id 与错误）。
 */
export function grantIfLocalOnly(
  policy: Pick<ExecHostPolicyService, 'allowedHosts' | 'setAllowedHosts'>,
  agent: Agent,
  targets: readonly AllowedHost[],
): GrantResult {
  let sessionId = ''
  try {
    const session = agent.session
    sessionId = session.id
    if (targets.length <= 1) return { status: 'skipped', reason: 'no-targets' }
    if (session.header.parentSession !== undefined) return { status: 'skipped', reason: 'parent-session' }
    if (session.header.isSeeded === true) return { status: 'skipped', reason: 'seeded' }
    if (session.header.cwd === undefined || session.header.cwd.length === 0) return { status: 'skipped', reason: 'no-cwd' }
    if (!isLocalOnly(policy.allowedHosts(session))) return { status: 'skipped', reason: 'not-local-only' }
    policy.setAllowedHosts(session, targets)
    return { status: 'granted' }
  } catch (error: unknown) {
    return { status: 'failed', sessionId, error }
  }
}
