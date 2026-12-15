/**
 * 邮件工具的按 Agent 暴露（技能门控）。
 *
 * 全部 7 个 `email_*` 工具初始对任何 Agent 都不可见，只有 `email` 技能**成功加载**之后
 * 才对该 Agent 解锁。两个解锁来源覆盖模型与用户两条入口：
 * - 模型调用 `skill` 且结果成功（监听 `tools/result`）；
 * - 用户以 `/email …` 显式调用技能（监听 `session/event` 里的 `skill-invocation`）。
 *
 * 条件注册落在按 Agent 的私有注册表上：7 个工具先注册进 `AgentToolRegistry`，再用
 * `ctx.tools.include()` 挂进调用方作用域，解锁时用 `set(agent, names)` 写入该 Agent 可见的
 * 名字集合；初始对每个 Agent 都是空集合。
 *
 * 恢复与分叉：新建的 Agent 没有内存标记，所以再读一次 `session.requestHeader().tools`；
 * native 模式下工具声明随请求头落进日志，resume / fork 之后仍然看得见；如果请求头里
 * 没有声明过任何 `email_*` 工具（例如 PTC 会话），重新加载一次 `email` 技能即可。
 *
 * 这里**刻意没有** `exposure: 'always'` 之类的旁路：所有 7 个工具都必须经过门控，调用方
 * 无法把任何邮件工具直接注册进 `ctx.tools` 常驻暴露。
 */

import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// 仅类型：`ctx.on('tools/result')` 的签名、skill 调用消息的 source 类型。
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-session'

/** 门控配置：技能名与受控工具名，顺序与注册顺序一致。 */
export interface SkillGateOptions {
  /** 成功加载后解锁工具的技能名。 */
  readonly skill: string
  /** 受技能加载控制的工具名。 */
  readonly tools: readonly string[]
}

/** 受技能加载控制的一组工具：私有注册表加上挂载 / 监听入口。 */
export interface SkillGatedTools {
  /** 受控工具先由调用方 `register()` 进来，再由 `start()` 挂到 `ctx.tools`。 */
  readonly registry: AgentToolRegistry
  /** 受控工具名，顺序与注册顺序一致。 */
  readonly names: readonly string[]
  /**
   * 把注册表挂进 `ctx.tools`，并开始监听解锁事件与 Agent 生命周期。
   *
   * 必须在受控工具全部注册之后调用：`AgentToolRegistry.set()` 只接受已注册的名字。
   * @returns 撤销 include 与全部监听的 disposer。
   */
  start(): () => void
}

/** 从一次工具调用的参数里取出被加载的技能名；不是 `skill` 调用时返回 `undefined`。 */
function loadedSkillName(name: string, args: unknown): string | undefined {
  if (name !== 'skill') return undefined
  if (typeof args !== 'object' || args === null || !('name' in args)) return undefined
  const skill = (args as { name: unknown }).name
  return typeof skill === 'string' ? skill : undefined
}

/**
 * 建立按 Agent 的邮件工具暴露状态。
 * @param ctx - 注册监听用的宿主 Context。
 * @param options - 技能名与受控工具名。
 * @returns 私有注册表与 `start()`。
 */
export function createSkillGatedTools(ctx: Context, options: SkillGateOptions): SkillGatedTools {
  const registry = new AgentToolRegistry()
  const names = [...options.tools]
  const gated = new Set(names)
  const unlocked = new WeakSet<Agent>()

  /** 已经标记过、或请求头里确实声明过受控工具（恢复 / 分叉）。 */
  function isUnlocked(agent: Agent): boolean {
    if (unlocked.has(agent)) return true
    const declared = agent.session.requestHeader()?.tools
    if (declared === undefined || !declared.some((tool) => gated.has(tool.name))) return false
    // 记进标记，后面的每一步都不用再折一次 header。
    unlocked.add(agent)
    return true
  }

  /** 把该 Agent 当前应看到的受控工具写进注册表。 */
  function apply(agent: Agent): void {
    registry.set(agent, isUnlocked(agent) ? names : [])
  }

  return {
    registry,
    names,
    start(): () => void {
      const include = ctx.tools.include(registry)
      const offCreated = ctx.on('agent/created', ({ agent }) => {
        apply(agent)
        return undefined
      })
      const offLoaded = ctx.on('tools/result', (exec, result) => {
        if (exec.agent === undefined || result.isError) return
        if (loadedSkillName(exec.name, exec.arguments) !== options.skill) return
        unlocked.add(exec.agent)
        apply(exec.agent)
      })
      const offInvoked = ctx.on('session/event', (session, event) => {
        if (event.type !== 'user/message') return
        const source = event.data.source
        if (source.kind !== 'skill-invocation' || source.name !== options.skill) return
        // `agents` 是可选的：没挂 Agent 注册表时这条入口不生效，模型入口照常。
        const agent = ctx.get('agents')?.get(session.id)
        if (agent === undefined || agent.session.id !== session.id) return
        unlocked.add(agent)
        apply(agent)
      })
      const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
        unlocked.delete(agent)
      })
      // 插件在已有 Agent 上加载（HMR / 重新启用）时补一次：默认集合为空，除非 header 已声明。
      for (const agent of ctx.get('agents')?.list() ?? []) apply(agent)
      return () => {
        offCreated()
        offLoaded()
        offInvoked()
        offDisposed()
        include()
      }
    },
  }
}
