/**
 * 改写类工具的按需暴露。
 *
 * 五个只读工具常驻；另外四个（`check` / `explain` / `write` / `subscription`）只在
 * `proxy-routing` 技能成功加载之后才进入工具列表。这样做是因为这四项合计承担了
 * 全部 9 个工具 schema 里约 2.4k token 的大头，而它们的结论只有读完技能才解释得清：
 * `uncertain` / `opaque` / `missing` 的区别、`patch` 的语义、什么时候会回滚。
 *
 * 两个解锁来源，覆盖模型和用户两条入口：
 *   1. 模型调用 `skill` 且结果成功 —— 监听 `tools/result`；
 *   2. 用户以 `/proxy-routing …` 显式调用技能 —— 监听 `session/event` 里的 `user/message`。
 *
 * 0.2.3-alpha.3 起 `ctx.tools.register(tool, { when })` 与 `ToolActivationContext` 被移除，
 * 按步骤求值的条件注册改成了按 Agent 的注册表：受控工具先注册进一个私有
 * `AgentToolRegistry`，用 `ctx.tools.include()` 挂进调用方作用域，再在解锁事件发生时
 * 用 `set(agent, names)` 写入该 Agent 可见的名字集合。解锁判定本身与之前一致。
 *
 * 恢复与分叉：新建的 Agent 没有内存标记，所以再读一次 `session.requestHeader().tools`。
 * native 模式下工具声明随 header 落进日志，resume / fork 之后仍然看得见；PTC 的 header
 * 只有 `run_code`，因此分叉或恢复后需要重新加载技能 —— 技能正文里写明了这一点。
 *
 * 标记按 Agent 存放，`agent/disposed` 时清掉。命中过一次 header 后也记进标记，
 * 于是每个 Agent 最多付一次 header 折叠的代价。
 */

import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// 仅类型：`ctx.on('tools/result')` 的签名、skill 调用消息的 source 类型。
import type {} from '@deepseek-ai/dsh-skill'
import type {} from '@deepseek-ai/dsh-session'

/** 工具的暴露策略：`skill` 等技能加载，`always` 一直暴露全部工具。 */
export type ToolExposure = 'skill' | 'always'

/** 激活判定的输入。 */
export interface ToolActivationOptions {
  /** 策略；`always` 时本模块不注册任何监听，返回 `undefined`。 */
  readonly exposure: ToolExposure
  /** 成功加载后解锁工具的技能名。 */
  readonly skill: string
  /** 受技能加载控制的工具名。 */
  readonly tools: readonly string[]
}

/** 受技能加载控制的一组工具：私有注册表加上挂载 / 监听入口。 */
export interface SkillGatedTools {
  /** 先由调用方把受控工具的定义 `register()` 进来，再由 `start()` 挂到 `ctx.tools`。 */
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
 * 建立这套按 Agent 的工具暴露状态。
 * @param ctx - 注册监听用的宿主 Context。
 * @param options - 策略、技能名与受控工具名。
 * @returns 私有注册表与 `start()`；`always` 策略下整个受控组常驻，返回 `undefined`。
 */
export function createSkillGatedTools(ctx: Context, options: ToolActivationOptions): SkillGatedTools | undefined {
  if (options.exposure === 'always') return undefined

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
      const offDisposed = ctx.on('agent/disposed', ({ agent }) => { unlocked.delete(agent) })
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
