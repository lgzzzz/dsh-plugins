/**
 * 宿主半部：在原生 pressure 语义下让主智能体与子智能体自动压缩。
 *
 * 纯 Host、无任何配置项：固定把官方 `BasicCompactionEngine` 实例的运行时 `thresholdRatio` 设为
 * 0.5（1,000,000 窗口下为 500,000 tokens）：顶层与显式设置阈值的 `modelPolicies` 条目都写入 0.5，
 * 相对引擎原值可上调、可下调，其他字段原样保留；复用其原生 `agent/pre-step` pressure 选区、摘要、
 * 失败计数/暂停与模型切换逻辑，不复制或修改 preset 配置，也不增加第二条压缩逻辑。激活时处理已存在
 * 的 Agent，之后跟随 `agent/created` 与 `agent/status`（仅 running）；停用/卸载时只恢复仍为本插件
 * 写入的配置，不覆盖外部后来替换的值。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// 仅类型：为 Context 增加 agentPresets 服务声明。
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { asCompactionEngine, type CompactionEngineLike } from './src/engine.ts'
import {
  TARGET_THRESHOLD_RATIO,
  applyThresholdRatio,
  type FrozenCompactionConfig,
} from './src/threshold.ts'

/** 插件 id：patch 行、日志前缀与导出 name 共用。 */
export const name = 'dsh-early-compaction'

/** 需要官方 agents 注册表：装配时枚举已存在 Agent，并接收后续生命周期事件。 */
export const inject = ['agents']

const PREFIX = `[${name}]`

/** 某个引擎的原始配置与本插件当前写入的配置。 */
interface EngineRecord {
  readonly original: unknown
  readonly applied: FrozenCompactionConfig
}

/** 单个 Agent 的 compaction 服务查找结果；失败时带告警信息。 */
interface LookupResult {
  readonly engine?: CompactionEngineLike
  readonly owner: object
  readonly message?: string
}

/** 提取异常信息；日志里不带栈，避免刷屏。 */
function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 读取 Agent 的可读标识（官方 Agent 的 id 或 session.id）。 */
function agentLabel(agent: unknown): string {
  if (typeof agent === 'object' && agent !== null) {
    const record = agent as { id?: unknown; session?: { id?: unknown } }
    if (typeof record.id === 'string') return record.id
    if (typeof record.session?.id === 'string') return record.session.id
  }
  return '(未知 Agent)'
}

/**
 * 装配插件：监听新 Agent / 状态变化，立即同步已存在 Agent；
 * `ctx.effect` 清理监听并恢复仍归本插件所有的原始配置。
 *
 * @param ctx - 宿主 Context，已注入 `agents`。
 */
export function apply(ctx: Context): void {
  const records = new Map<CompactionEngineLike, EngineRecord>()
  const warned = new WeakSet<object>()
  let warnedGlobal = false

  /** 记一条信息日志；日志服务本身抛错也不能影响装配与会话创建。 */
  const info = (message: string): void => {
    try {
      ctx.logger.info(`${PREFIX} ${message}`)
    } catch {
      // 忽略日志异常。
    }
  }

  /** 记一条告警；同样不允许向上抛。 */
  const warn = (message: string): void => {
    try {
      ctx.logger.warn(`${PREFIX} ${message}`)
    } catch {
      // 忽略日志异常。
    }
  }

  /** 同一个归属对象只告警一次；归属对象缺失或不是对象时全局只告警一次。 */
  const warnOnce = (owner: object | null | undefined, message: string): void => {
    if (typeof owner !== 'object' || owner === null) {
      if (warnedGlobal) return
      warnedGlobal = true
    } else {
      if (warned.has(owner)) return
      warned.add(owner)
    }
    warn(message)
  }

  /**
   * 查找某个 Agent 当前生效的 compaction 服务：
   * 先查 preset 隔离域 `agentPresets.serviceFor(agent, 'compaction')`（覆盖主/子智能体与
   * 不同 preset revision），只有它缺席或返回空值时回退 `agent.ctx.get('compaction')`。
   * 查找异常或服务形态不匹配都安全返回，不向上抛。
   */
  const lookupEngine = (agent: Agent, label: string): LookupResult => {
    let presets: unknown
    try {
      presets = ctx.get('agentPresets')
    } catch (error: unknown) {
      return { owner: agent, message: `读取 agentPresets 服务失败，跳过 ${label}：${detailOf(error)}` }
    }
    if (presets !== undefined && presets !== null) {
      const serviceFor = (presets as { serviceFor?: unknown }).serviceFor
      if (typeof serviceFor === 'function') {
        let scoped: unknown
        try {
          scoped = (serviceFor as (target: Agent, service: 'compaction') => unknown).call(presets, agent, 'compaction')
        } catch (error: unknown) {
          return { owner: agent, message: `在 preset 隔离域查找 ${label} 的 compaction 服务失败：${detailOf(error)}` }
        }
        if (scoped !== undefined && scoped !== null) {
          const engine = asCompactionEngine(scoped)
          const owner = typeof scoped === 'object' && scoped !== null ? scoped : agent
          if (engine !== undefined) return { engine, owner }
          return {
            owner,
            message: `跳过 ${label}：preset 隔离域的 compaction 服务不是可识别的 BasicCompactionEngine`,
          }
        }
      }
    }

    let root: unknown
    try {
      const agentCtx = (agent as { ctx?: unknown }).ctx
      const get = typeof agentCtx === 'object' && agentCtx !== null
        ? (agentCtx as { get?: unknown }).get
        : undefined
      root = typeof get === 'function'
        ? (get as (service: string) => unknown).call(agentCtx, 'compaction')
        : undefined
    } catch (error: unknown) {
      return { owner: agent, message: `读取 ${label} 的 compaction 服务失败：${detailOf(error)}` }
    }
    if (root === undefined || root === null) {
      return {
        owner: agent,
        message: `跳过 ${label}：未找到 compaction 引擎（无 preset 隔离域服务，agent.ctx 也没有 compaction）`,
      }
    }
    const engine = asCompactionEngine(root)
    const owner = typeof root === 'object' && root !== null ? root : agent
    if (engine !== undefined) return { engine, owner }
    return { owner, message: `跳过 ${label}：compaction 服务不是可识别的 BasicCompactionEngine` }
  }

  /**
   * 同步一个引擎：
   * - 已记录且当前仍是本插件写入的配置时直接返回（幂等）；
   * - 当前配置被外部替换时丢弃旧记录，以当前值为新 `original` 重新计算；
   * - 任何异常只告警一次，不向上抛。
   */
  const syncEngine = (engine: CompactionEngineLike, label: string, source: string): void => {
    let current: unknown
    try {
      current = engine.config
    } catch (error: unknown) {
      warnOnce(engine, `无法读取 ${label} 的压缩引擎配置：${detailOf(error)}`)
      return
    }
    const existing = records.get(engine)
    let original = current
    if (existing !== undefined) {
      if (current === existing.applied) return
      records.delete(engine)
      info(`检测到 ${label} 的压缩配置已被外部替换，将基于当前配置重新计算`)
    }

    let next: FrozenCompactionConfig | undefined
    try {
      next = applyThresholdRatio(current)
    } catch (error: unknown) {
      warnOnce(engine, `计算 ${label} 的压缩阈值失败：${detailOf(error)}`)
      return
    }
    if (next === undefined) {
      warnOnce(
        engine,
        `跳过 ${label} 的压缩引擎：config 结构不受支持（需要对象含 (0, 1] 的 thresholdRatio 与数组 modelPolicies）`,
      )
      return
    }

    try {
      engine.config = next
    } catch (error: unknown) {
      warnOnce(engine, `无法为 ${label} 应用提前压缩阈值（来源：${source}）：${detailOf(error)}`)
      return
    }
    let after: unknown
    try {
      after = engine.config
    } catch (error: unknown) {
      warnOnce(engine, `写入后无法读取 ${label} 的压缩引擎配置：${detailOf(error)}`)
      return
    }
    if (after !== next) {
      warnOnce(engine, `无法为 ${label} 应用提前压缩阈值（来源：${source}）：引擎未接受新的 config`)
      return
    }
    records.set(engine, { original, applied: next })
    info(`已应用（来源：${source}，${label}）：thresholdRatio=${TARGET_THRESHOLD_RATIO}`)
  }

  /** 同步一个 Agent：查找服务并应用；永不抛出，避免阻断 activation 或会话创建。 */
  const syncAgent = (agent: Agent, source: string): void => {
    const label = `Agent ${agentLabel(agent)}`
    try {
      const lookup = lookupEngine(agent, label)
      if (lookup.engine === undefined) {
        warnOnce(lookup.owner, lookup.message ?? `跳过 ${label}：未找到可用的 compaction 引擎`)
        return
      }
      syncEngine(lookup.engine, label, source)
    } catch (error: unknown) {
      const owner = typeof agent === 'object' && agent !== null ? agent : undefined
      warnOnce(owner, `同步 ${label} 的压缩阈值失败：${detailOf(error)}`)
    }
  }

  /** 只恢复仍精确等于本插件写入值的引擎；外部替换过的一律不动。 */
  const restoreAll = (): void => {
    let restored = 0
    let skipped = 0
    for (const [engine, record] of records) {
      try {
        let current: unknown
        try {
          current = engine.config
        } catch (error: unknown) {
          warn(`恢复压缩配置时无法读取引擎当前配置：${detailOf(error)}`)
          continue
        }
        if (current !== record.applied) {
          skipped += 1
          continue
        }
        engine.config = record.original
        if (engine.config === record.original) restored += 1
        else warn('恢复压缩配置失败：引擎未接受原始 config')
      } catch (error: unknown) {
        warn(`恢复压缩配置失败：${detailOf(error)}`)
      }
    }
    records.clear()
    if (restored > 0) info(`已停用：恢复 ${restored} 个 compaction 引擎的原始配置`)
    if (skipped > 0) info(`停用时检测到 ${skipped} 个 compaction 引擎的配置已被外部替换，保留当前配置不恢复`)
  }

  info(
    `已激活：目标 thresholdRatio=${TARGET_THRESHOLD_RATIO}（固定）；复用原生 pressure 自动压缩，`
    + '覆盖已存在及后续创建的主/子智能体',
  )

  ctx.effect(() => {
    // agent/created 是 serial 且被 await 的：监听器不抛错，异常只告警，不阻断会话创建。
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      syncAgent(agent, 'agent/created')
      return undefined
    })
    // 只在下一次步骤开始前的 running 状态同步，给外部替换后的修复留入口；idle 不处理。
    const offStatus = ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'running') syncAgent(agent, 'agent/status running')
    })

    // 装配前已经存在的 Agent 不会再有 agent/created 事件，这里立即补一次。
    try {
      for (const agent of ctx.agents.list()) syncAgent(agent, 'activation-existing')
    } catch (error: unknown) {
      warn(`枚举已存在 Agent 失败；后续 agent/created 与 running 事件仍会同步：${detailOf(error)}`)
    }

    return () => {
      try {
        offCreated()
      } catch (error: unknown) {
        warn(`移除 agent/created 监听失败：${detailOf(error)}`)
      }
      try {
        offStatus()
      } catch (error: unknown) {
        warn(`移除 agent/status 监听失败：${detailOf(error)}`)
      }
      restoreAll()
    }
  }, `${name}: 在原生 pressure 语义下提前自动压缩`)
}
