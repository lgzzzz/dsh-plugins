/**
 * 让本机工作区的顶层会话可以列出并切换到远程执行主机。
 *
 * 只在会话的 allowed hosts 恰好是 `[{kind: 'local'}]` 时，同步补写为
 * `[{kind: 'local'}, ...config.hosts]`；不改当前执行主机，不覆盖远程工作区、
 * 子代理 / 派生会话、seeded fork、用户或其它插件已写入的列表。写入失败只记告警，
 * 不阻断会话创建。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// 仅类型：`ctx.execHostPolicy` 服务契约与 AllowedHost 来自 dsh-exec-host-policy。
import type { AllowedHost } from '@deepseek-ai/dsh-exec-host-policy'
import { grantIfLocalOnly, targetHosts } from './src/access.ts'
import { resolveConfig } from './src/config.ts'

export { Config } from './src/config.ts'

/** 插件 id：patch 行、日志前缀都用它。 */
export const name = 'dsh-exec-host-access'

/** 需要官方执行主机策略服务提供 allowed hosts 与本地主机别名。 */
export const inject = ['execHostPolicy']

/**
 * 记一条告警；日志服务本身抛错也不能让会话创建或插件装配失败。
 * @param ctx - 宿主 Context。
 * @param message - 中文说明。
 * @param error - 捕获到的异常。
 */
function warn(ctx: Context, message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error)
  try {
    ctx.logger.warn(`[${name}] ${message}：${detail}`)
  } catch {
    // 记日志失败不向上抛：调用方位于会话创建与插件装配路径上。
  }
}

/**
 * 装配插件：校验配置，为已在运行的会话补写，并监听此后创建的会话。
 * @param ctx - 宿主 Context，已注入 `execHostPolicy`。
 * @param config - `cordis.patch.yml` 里这一行的 config；省略时使用默认主机。
 * @throws 配置不合法（重复 / 与本地别名冲突的主机 id、非绝对 cwd）时，不注册监听。
 */
export function apply(ctx: Context, config: unknown): void {
  const { hosts } = resolveConfig(config, ctx.execHostPolicy.localAlias)
  const targets: readonly AllowedHost[] = targetHosts(hosts)
  if (targets.length <= 1) {
    ctx.logger.info(`[${name}] config.hosts 为空，不授予远程执行主机`)
    return
  }
  ctx.logger.info(`[${name}] 远程执行主机：${hosts.map(host => `${host.id}（${host.cwd}）`).join('、')}`)

  const grant = (agent: Agent): undefined => {
    const result = grantIfLocalOnly(ctx.execHostPolicy, agent, targets)
    if (result.status === 'failed') {
      warn(ctx, `无法为会话 ${result.sessionId || '(未知)'} 写入执行主机访问列表`, result.error)
    }
    return undefined
  }

  // agent/created 是 serial 且被 await 的：本监听器不抛错，写入异常只记告警，不阻断会话创建。
  ctx.on('agent/created', ({ agent }) => grant(agent))

  // 装配前已在运行的会话不会再有 agent/created 事件，这里补一次。
  try {
    for (const agent of ctx.get('agents')?.list() ?? []) grant(agent)
  } catch (error: unknown) {
    warn(ctx, '无法枚举已有会话以补写执行主机访问列表', error)
  }
}
