/**
 * 宿主半部：在原生 pressure 语义下让主智能体与子智能体更早自动压缩。
 *
 * 只下调官方 `BasicCompactionEngine` 实例的 `thresholdRatio`（默认 0.5；1,000,000 窗口下为
 * 500,000 tokens），复用其原生 `agent/pre-step` pressure 选区、摘要、失败计数/暂停与模型切换
 * 逻辑；不复制或修改 preset 配置，也不增加第二条压缩逻辑。激活时处理已存在的 Agent，
 * 之后跟随 `agent/created` 与 `agent/status`（仅 running）；`thresholdRatio` 是 volatile 配置，
 * `loader/volatile-update` 后按保存的 original 与新比例重算（可下调、可上调回原值）并重新扫描
 * Agent；停用/卸载时只恢复仍为本插件写入的配置，不覆盖外部后来替换的值。
 */
import type { Context, Volatile } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// 仅类型：为 Context 增加 agentPresets 服务声明。
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
// 仅类型：注册并声明 Loader 的 `loader/volatile-update` 事件。
import type {} from '@deepseek-ai/cordis-plugin-loader'
import z from '@deepseek-ai/schemastery'
import { asCompactionEngine, type CompactionEngineLike } from './src/engine.ts'
import {
  DEFAULT_THRESHOLD_RATIO,
  MIN_THRESHOLD_RATIO,
  lowerCompactionThresholds,
  resolveTargetRatio,
  type FrozenCompactionConfig,
} from './src/threshold.ts'

/** 插件 id：patch 行、日志前缀与导出 name 共用。 */
export const name = 'dsh-early-compaction'

/** 需要官方 agents 注册表：装配时枚举已存在 Agent，并接收后续生命周期事件。 */
export const inject = ['agents']

/** 本插件的 Host 配置：`thresholdRatio` 是可原地更新的 volatile 引用。 */
export interface Config {
  /** 目标压缩阈值比例；Loader 更新引用后本插件通过 `loader/volatile-update` 重新读取。 */
  readonly thresholdRatio: Volatile<number>
}

/**
 * 插件配置 schema：下界 `MIN_THRESHOLD_RATIO` 拒绝 0，apply 另按 `(0, 1]` 规则校验。
 * `volatile()` 使设置写回不重挂本插件，并让 `dsh-settings` 投影这条配置命名空间。
 */
export const Config = z.object({
  thresholdRatio: z.number().min(MIN_THRESHOLD_RATIO).max(1).default(DEFAULT_THRESHOLD_RATIO).volatile(),
})

/** `apply` 接受的配置：Loader 传 volatile 引用；测试可直接传 plain number。 */
export type ApplyConfig = Config | { readonly thresholdRatio?: number }

const PREFIX = `[${name}]`

/** 某个引擎的原始配置与本插件写入的配置；用于幂等判断与安全恢复。 */
interface EngineRecord {
  readonly original: unknown
  readonly applied: FrozenCompactionConfig
}

/** 单个 Agent 的 compaction 服务查找结果。 */
interface LookupResult {
  readonly engine?: CompactionEngineLike
  readonly owner: object | undefined
  readonly code: string
  readonly message: string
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

/** 格式化日志里的阈值：顶层与显式策略值；未显式设置的策略不列出。 */
function describeThresholds(value: unknown): string {
  if (typeof value !== 'object' || value === null) return String(value)
  const record = value as Record<string, unknown>
  const top = record.thresholdRatio
  const policies = Array.isArray(record.modelPolicies)
    ? record.modelPolicies.flatMap((policy, index) => {
        if (typeof policy !== 'object' || policy === null) return []
        const ratio = (policy as Record<string, unknown>).thresholdRatio
        return typeof ratio === 'number' ? [`modelPolicies[${index}]=${ratio}`] : []
      })
    : []
  return policies.length > 0 ? `${String(top)}（${policies.join('，')}）` : String(top)
}

/**
 * 装配插件：校验目标比例，监听新 Agent / 状态变化，立即同步已存在 Agent；
 * `ctx.effect` 清理监听并恢复仍归本插件所有的原始配置。
 *
 * @param ctx - 宿主 Context，已注入 `agents`。
 * @param config - 该行配置（volatile 引用或测试用 plain number）；省略时默认 `thresholdRatio` 0.5。
 * @throws 目标 `thresholdRatio` 不在 `(0, 1]` 或配置不是对象时抛出清晰错误（不注册监听）。
 */
export function apply(ctx: Context, config?: ApplyConfig): void {
  let targetRatio = resolveTargetRatio(config)
  const records = new Map<CompactionEngineLike, EngineRecord>()
  const warned = new WeakMap<object, Set<string>>()
  const warnedGlobal = new Set<string>()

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

  /**
   * 同一个归属对象（引擎 / Agent）的同一类问题只告警一次。
   * 对象缺失时退化为按 code 全局去重。
   */
  const warnOnce = (owner: object | undefined, code: string, message: string): void => {
    if (owner === undefined) {
      if (warnedGlobal.has(code)) return
      warnedGlobal.add(code)
      warn(message)
      return
    }
    const codes = warned.get(owner)
    if (codes?.has(code) === true) return
    if (codes === undefined) warned.set(owner, new Set([code]))
    else codes.add(code)
    warn(message)
  }

  /**
   * 查找某个 Agent 当前生效的 compaction 服务：
   * 先查 preset 隔离域 `agentPresets.serviceFor(agent, 'compaction')`（覆盖主/子智能体与
   * 不同 preset revision），只有它缺席或返回空值时回退 `agent.ctx.get('compaction')`。
   * 查找异常或服务形态不匹配都安全返回，不向上抛。
   */
  const lookupEngine = (agent: Agent): LookupResult => {
    let presets: unknown
    try {
      presets = ctx.get('agentPresets')
    } catch (error: unknown) {
      return {
        owner: agent,
        code: 'preset-lookup-failed',
        message: `读取 agentPresets 服务失败，跳过 Agent ${agentLabel(agent)}：${detailOf(error)}`,
      }
    }
    if (presets !== undefined && presets !== null) {
      const serviceFor = (presets as { serviceFor?: unknown }).serviceFor
      if (typeof serviceFor === 'function') {
        let scoped: unknown
        try {
          scoped = (serviceFor as (target: Agent, service: 'compaction') => unknown).call(presets, agent, 'compaction')
        } catch (error: unknown) {
          return {
            owner: agent,
            code: 'preset-lookup-failed',
            message: `在 preset 隔离域查找 Agent ${agentLabel(agent)} 的 compaction 服务失败：${detailOf(error)}`,
          }
        }
        if (scoped !== undefined && scoped !== null) {
          const engine = asCompactionEngine(scoped)
          const owner = typeof scoped === 'object' && scoped !== null ? scoped : agent
          if (engine !== undefined) return { engine, owner, code: '', message: '' }
          return {
            owner,
            code: 'unsupported-engine',
            message: `跳过 Agent ${agentLabel(agent)}：preset 隔离域的 compaction 服务不是可识别的 BasicCompactionEngine`
              + '（需要 config 对象含数字 thresholdRatio、数组 modelPolicies，且提供 compactIfNeeded/compactNow）',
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
      return {
        owner: agent,
        code: 'compaction-lookup-failed',
        message: `读取 Agent ${agentLabel(agent)} 的 compaction 服务失败：${detailOf(error)}`,
      }
    }
    if (root === undefined || root === null) {
      return {
        owner: agent,
        code: 'missing-compaction',
        message: `跳过 Agent ${agentLabel(agent)}：未找到 compaction 引擎（无 preset 隔离域服务，agent.ctx 也没有 compaction）`,
      }
    }
    const engine = asCompactionEngine(root)
    const owner = typeof root === 'object' && root !== null ? root : agent
    if (engine !== undefined) return { engine, owner, code: '', message: '' }
    return {
      owner,
      code: 'unsupported-engine',
      message: `跳过 Agent ${agentLabel(agent)}：compaction 服务不是可识别的 BasicCompactionEngine`
        + '（需要 config 对象含数字 thresholdRatio、数组 modelPolicies，且提供 compactIfNeeded/compactNow）',
    }
  }

  /**
   * 同步一个引擎：幂等（仍为本插件写入的配置直接返回）；检测到外部替换时丢弃旧记录，
   * 基于当前配置重新计算并记录新的 `{ original, applied }`。任何异常只告警一次。
   */
  const syncEngine = (engine: CompactionEngineLike, agent: Agent, source: string): void => {
    let current: unknown
    try {
      current = engine.config
    } catch (error: unknown) {
      warnOnce(engine, 'config-read-failed', `无法读取 Agent ${agentLabel(agent)} 的压缩引擎配置：${detailOf(error)}`)
      return
    }
    const existing = records.get(engine)
    if (existing !== undefined) {
      if (current === existing.applied) return
      // 外部替换过 config：旧记录不再可安全恢复，丢弃后基于当前值重新计算。
      records.delete(engine)
      info(`检测到 Agent ${agentLabel(agent)} 的压缩配置已被外部替换，将基于当前配置重新计算`)
    }

    const result = lowerCompactionThresholds(current, targetRatio)
    if (result.status === 'unchanged') return
    if (result.status === 'skipped') {
      warnOnce(engine, result.code, `跳过 Agent ${agentLabel(agent)} 的压缩引擎：${result.reason}`)
      return
    }

    try {
      engine.config = result.config
    } catch (error: unknown) {
      warnOnce(
        engine,
        'apply-failed',
        `无法为 Agent ${agentLabel(agent)} 应用提前压缩阈值（来源：${source}）：${detailOf(error)}`,
      )
      return
    }
    let after: unknown
    try {
      after = engine.config
    } catch (error: unknown) {
      warnOnce(engine, 'apply-failed', `写入后无法读取 Agent ${agentLabel(agent)} 的压缩引擎配置：${detailOf(error)}`)
      return
    }
    if (after !== result.config) {
      warnOnce(
        engine,
        'apply-failed',
        `无法为 Agent ${agentLabel(agent)} 应用提前压缩阈值（来源：${source}）：引擎未接受新的 config`,
      )
      return
    }
    records.set(engine, { original: current, applied: result.config })
    info(
      `已应用（来源：${source}，Agent ${agentLabel(agent)}）：thresholdRatio `
      + `${describeThresholds(current)} -> ${describeThresholds(result.config)}`,
    )
  }

  /** 同步一个 Agent：查找服务并应用；永不抛出，避免阻断 activation 或会话创建。 */
  const syncAgent = (agent: Agent, source: string): void => {
    try {
      const lookup = lookupEngine(agent)
      if (lookup.engine === undefined) {
        warnOnce(lookup.owner, lookup.code, lookup.message)
        return
      }
      syncEngine(lookup.engine, agent, source)
    } catch (error: unknown) {
      const owner = typeof agent === 'object' && agent !== null ? agent : undefined
      warnOnce(owner, 'sync-failed', `同步 Agent ${agentLabel(agent)} 的压缩阈值失败：${detailOf(error)}`)
    }
  }

  /**
   * 配置比例变化后，按每个已记录引擎保存的 `original` 与新 `targetRatio` 重算：
   * - 仍为本插件写入（`engine.config === record.applied`）时以 `original` 为基准，
   *   可按新比例下调或上调（不超过 original）；不再需要下调时恢复 `original` 并删除记录；
   * - 外部替换过 config 时丢弃旧记录，以当前值为新基准（仍只下调），成功后记录新 `{ original, applied }`；
   * - 新比例会触发 `retainTail` 保留比例冲突时只告警一次，保持当前引擎配置不变（不抬回阈值）。
   */
  const recomputeRecords = (source: string): void => {
    for (const [engine, record] of [...records]) {
      let current: unknown
      try {
        current = engine.config
      } catch (error: unknown) {
        warn(`重算压缩配置时无法读取引擎当前配置：${detailOf(error)}`)
        continue
      }
      let external = false
      let base: unknown = record.original
      if (current !== record.applied) {
        // 外部替换过 config：旧 original 不应再用于恢复或重算，当前值成为新基准。
        external = true
        base = current
        records.delete(engine)
        info(`检测到压缩配置已被外部替换，将基于当前配置按 thresholdRatio=${targetRatio} 重新计算`)
      }

      let result: ReturnType<typeof lowerCompactionThresholds>
      try {
        result = lowerCompactionThresholds(base, targetRatio)
      } catch (error: unknown) {
        warn(`按 thresholdRatio=${targetRatio} 重算压缩配置失败：${detailOf(error)}`)
        continue
      }
      if (result.status === 'unchanged') {
        if (external) continue
        try {
          engine.config = record.original
          if (engine.config === record.original) {
            records.delete(engine)
            info(`已恢复原始压缩配置（目标 thresholdRatio=${targetRatio} 不再需要下调，来源：${source}）`)
          } else {
            warn('恢复原始压缩配置失败：引擎未接受原始 config')
          }
        } catch (error: unknown) {
          warn(`恢复原始压缩配置失败：${detailOf(error)}`)
        }
        continue
      }
      if (result.status === 'skipped') {
        warnOnce(engine, result.code, `跳过已有 Agent 的压缩引擎：${result.reason}`)
        continue
      }

      try {
        engine.config = result.config
      } catch (error: unknown) {
        warn(`无法按 thresholdRatio=${targetRatio} 应用提前压缩阈值：${detailOf(error)}`)
        continue
      }
      let after: unknown
      try {
        after = engine.config
      } catch (error: unknown) {
        warn(`写入后无法读取压缩引擎配置：${detailOf(error)}`)
        continue
      }
      if (after !== result.config) {
        warn('无法按新 thresholdRatio 应用提前压缩阈值：引擎未接受新的 config')
        continue
      }
      records.set(engine, { original: base, applied: result.config })
      info(
        `已应用（来源：${source}，已有引擎）：thresholdRatio `
        + `${describeThresholds(base)} -> ${describeThresholds(result.config)}`,
      )
    }
  }

  /** 配置变化后：先按保存的 original 重算已记录引擎，再重新扫描当前全部 Agent。 */
  const syncAll = (source: string): void => {
    recomputeRecords(source)
    try {
      for (const agent of ctx.agents.list()) syncAgent(agent, source)
    } catch (error: unknown) {
      warn(`枚举 Agent 失败（来源：${source}），后续事件仍会同步：${detailOf(error)}`)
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
    `已激活：目标 thresholdRatio=${targetRatio}（只下调、不上调）；复用原生 pressure 自动压缩，`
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
    // volatile 配置原地更新后重新读取；非法值只告警并保留上一次有效值，不向上抛。
    const offVolatile = ctx.on('loader/volatile-update', () => {
      try {
        const nextRatio = resolveTargetRatio(config)
        if (nextRatio === targetRatio) return
        targetRatio = nextRatio
        info(`检测到 thresholdRatio 配置更新为 ${targetRatio}，重新计算已有引擎并扫描 Agent`)
        syncAll('loader/volatile-update')
      } catch (error: unknown) {
        warn(`忽略非法的 thresholdRatio 配置更新，保留上一次有效值 ${targetRatio}：${detailOf(error)}`)
      }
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
      try {
        offVolatile()
      } catch (error: unknown) {
        warn(`移除 loader/volatile-update 监听失败：${detailOf(error)}`)
      }
      restoreAll()
    }
  }, `${name}: 在原生 pressure 语义下提前自动压缩`)
}
