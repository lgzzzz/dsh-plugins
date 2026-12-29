/**
 * `@deepseek-ai/dsh-compaction-basic` 已解析配置的纯阈值下调逻辑。
 *
 * 官方 `BasicCompactionEngine` 在构造时执行 `resolveConfig(config)` 并把结果 deepFreeze；
 * 引擎实例上的 `config` 字段可整体替换，而每次 pressure 检查都会重新读取 `this.config`。
 * 本模块只负责计算一个新的 frozen 配置：只下调阈值、不修改原配置及其嵌套对象，
 * 并在 `retainTail` 的保留比例会与新阈值冲突时跳过。
 */

/** 默认目标阈值比例：1,000,000 token 上下文窗口下为 500,000 tokens。 */
export const DEFAULT_THRESHOLD_RATIO = 0.5

/**
 * 导出给 schemastery `Config` 的正数下界（`0.000001`）。
 *
 * apply 仍按 `(0, 1]` 校验；schema 不能让 `0` 通过，否则配置持久化后重启激活会失败。
 */
export const MIN_THRESHOLD_RATIO = 0.000001

/** 官方 resolveConfig 在 retainTail 开启但未显式设置保留比例时使用的默认 retainRatio。 */
const DEFAULT_RETAIN_RATIO = 0.16

/** 模型级精确覆盖策略里与本插件相关的字段，其余字段原样透传。 */
export interface CompactionPolicyShape {
  /** 显式阈值；缺省时由官方 `resolveTargetPolicy` 继承顶层值。 */
  readonly thresholdRatio?: number
  /** 是否保留对话尾部原文。 */
  readonly retainTail?: boolean
  /** 尾部保留比例（与 retainTokens 互斥）。 */
  readonly retainRatio?: number
  /** 尾部保留的绝对 token 数（与 retainRatio 互斥）。 */
  readonly retainTokens?: number
  /** 其余官方策略字段（headroom、quote、summary、失败次数等）不做改动。 */
  readonly [key: string]: unknown
}

/** 已解析压缩配置中本插件读取并可能改写的字段。 */
export interface CompactionConfigShape {
  /** 当前生效的默认压力阈值比例。 */
  readonly thresholdRatio: number
  /** 各模型的精确覆盖列表。 */
  readonly modelPolicies: readonly CompactionPolicyShape[]
  /** 默认是否保留对话尾部原文。 */
  readonly retainTail?: boolean
  /** 默认尾部保留比例。 */
  readonly retainRatio?: number
  /** 默认尾部保留的绝对 token 数。 */
  readonly retainTokens?: number
  /** 其余官方配置字段（auto、headroomTokens 等）原样保留。 */
  readonly [key: string]: unknown
}

/** 本插件生成的新模型策略对象。 */
export interface FrozenCompactionPolicy {
  /** 显式阈值；原本未显式设置时不会凭空添加该字段。 */
  readonly thresholdRatio?: number
  /** 其余字段原样透传。 */
  readonly [key: string]: unknown
}

/** 本插件生成的新压缩配置对象。 */
export interface FrozenCompactionConfig {
  /** 下调后的默认压力阈值比例。 */
  readonly thresholdRatio: number
  /** 新的策略数组（新数组，元素也是新 frozen 对象）。 */
  readonly modelPolicies: readonly FrozenCompactionPolicy[]
  /** 其余官方配置字段（原样保留）。 */
  readonly [key: string]: unknown
}

/** `lowerCompactionThresholds` 的结果。 */
export type ThresholdRewriteResult =
  | { readonly status: 'unchanged' }
  | { readonly status: 'applied'; readonly config: FrozenCompactionConfig }
  | {
    readonly status: 'skipped'
    readonly code: 'unsupported-config' | 'retain-ratio-conflict' | 'retain-tokens-unverified'
    readonly reason: string
  }

/** 判断一个未知值是否为非数组对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 官方配置校验接受的比例范围：有限数字且位于 `(0, 1]`。 */
function isValidRatio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1
}

/** 校验一个已取出的比例值；非法时抛出带插件前缀的清晰错误。 */
function validateTargetRatio(value: unknown): number {
  if (!isValidRatio(value)) {
    throw new Error(`[dsh-early-compaction] thresholdRatio (${String(value)}) 必须是 (0, 1] 内的有限数字`)
  }
  return value
}

/**
 * 校验并解析插件配置里的目标阈值比例。
 *
 * 支持带 `.get()` 的 volatile 配置引用（Loader 会原地更新同一个引用）以及测试用的 plain
 * number。省略时使用 {@link DEFAULT_THRESHOLD_RATIO}；显式传值必须位于 `(0, 1]`。
 * 与导出的 schemastery `Config` 不同，这里额外拒绝 `0`：官方 `resolveConfig` 不允许 0 比例。
 *
 * @param raw - `apply` 收到的配置、`Config(...)` 的解析结果，或直接传入的测试值。
 * @returns 合法目标比例。
 * @throws 配置不是对象、volatile 引用读取失败或 `thresholdRatio` 非法时抛出带插件前缀的清晰错误。
 */
export function resolveTargetRatio(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_THRESHOLD_RATIO
  if (!isRecord(raw)) {
    throw new Error('[dsh-early-compaction] 配置必须是对象，thresholdRatio 必须是 (0, 1] 内的有限数字')
  }
  const field = raw.thresholdRatio
  if (field === undefined) return DEFAULT_THRESHOLD_RATIO
  if (typeof field === 'object' && field !== null) {
    const get = (field as { get?: unknown }).get
    if (typeof get === 'function') {
      let snapshot: unknown
      try {
        snapshot = (get as () => unknown).call(field)
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`[dsh-early-compaction] 读取 thresholdRatio 配置失败：${detail}`)
      }
      if (snapshot === undefined) return DEFAULT_THRESHOLD_RATIO
      return validateTargetRatio(snapshot)
    }
  }
  return validateTargetRatio(field)
}

/** 返回配置/策略上保留字段的形态问题；无问题返回 undefined。 */
function retentionProblem(scope: Record<string, unknown>, label: string): string | undefined {
  if (scope.retainTail !== undefined && typeof scope.retainTail !== 'boolean') {
    return `${label}.retainTail 必须是布尔值`
  }
  if (scope.retainRatio !== undefined && !isValidRatio(scope.retainRatio)) {
    return `${label}.retainRatio 必须是 (0, 1] 内的有限数字`
  }
  if (scope.retainTokens !== undefined
    && (typeof scope.retainTokens !== 'number' || !Number.isInteger(scope.retainTokens) || scope.retainTokens < 0)) {
    return `${label}.retainTokens 必须是非负整数`
  }
  if (scope.retainRatio !== undefined && scope.retainTokens !== undefined) {
    return `${label}: retainRatio 与 retainTokens 互斥`
  }
  return undefined
}

/** 按官方 resolveConfig 的优先级解析某一层的生效保留方式。 */
function resolveRetention(
  scope: Record<string, unknown>,
  fallback: { readonly retainRatio?: number; readonly retainTokens?: number },
): { readonly retainRatio?: number; readonly retainTokens?: number } {
  if (scope.retainTokens !== undefined) return { retainTokens: scope.retainTokens as number }
  if (scope.retainRatio !== undefined) return { retainRatio: scope.retainRatio as number }
  return fallback
}

/**
 * 基于当前已解析配置计算一个阈值只降不升的新 frozen 配置。
 *
 * - 顶层 `thresholdRatio` 与每个显式设置 `thresholdRatio` 的 `modelPolicies[]` 取
 *   `min(原值, targetRatio)`；未显式设置的策略保持缺省，由官方逻辑继承新的顶层值；
 * - 其他字段（`headroomTokens`、retain/quote、summary、`maxPressureFailures`、`auto` 等）原样保留；
 * - 原配置与所有嵌套对象都不被修改；返回的新对象及其 `modelPolicies` 数组和策略对象均已冻结；
 * - 若原本已经全部不高于目标则返回 `unchanged`，不产生新对象；
 * - 若 `retainTail` 开启且将生效的 `retainRatio >= 新阈值`（官方加载期校验会拒绝、
 *   运行期 `resolveCompactSpec` 也会报错），跳过整个引擎，不偷偷改保留比例或抬回阈值；
 * - 若生效的 tail 保留使用显式 `retainTokens`，在不知道模型上下文窗口时无法确认
 *   `retainTokens < 新 thresholdTokens`（官方运行期 `resolveCompactSpec` 可能因此报错），
 *   同样跳过整个引擎，不偷偷改 `retainTokens`；
 * - 结构不支持官方已解析配置时返回 `skipped`，由调用方告警一次。
 *
 * @param config - 引擎当前的 `config`（未知形态，先做结构检查）。
 * @param targetRatio - 目标阈值比例，必须在 `(0, 1]`。
 * @returns 未变化、已生成新配置或跳过原因。
 * @throws `targetRatio` 不合法时抛出错误（属于插件自身配置错误，不是引擎形态问题）。
 */
export function lowerCompactionThresholds(config: unknown, targetRatio: number): ThresholdRewriteResult {
  if (!isValidRatio(targetRatio)) {
    throw new Error(`[dsh-early-compaction] 目标 thresholdRatio (${String(targetRatio)}) 必须是 (0, 1] 内的有限数字`)
  }
  if (!isRecord(config)) {
    return { status: 'skipped', code: 'unsupported-config', reason: 'compaction 引擎的 config 不是对象' }
  }
  const originalTop = config.thresholdRatio
  if (typeof originalTop !== 'number') {
    return { status: 'skipped', code: 'unsupported-config', reason: 'compaction 引擎的 config 缺少数字 thresholdRatio' }
  }
  if (!isValidRatio(originalTop)) {
    return {
      status: 'skipped',
      code: 'unsupported-config',
      reason: `compaction 引擎的 config.thresholdRatio (${String(originalTop)}) 不是 (0, 1] 内的有限数字`,
    }
  }
  const rawPolicies = config.modelPolicies
  if (!Array.isArray(rawPolicies)) {
    return { status: 'skipped', code: 'unsupported-config', reason: 'compaction 引擎的 config.modelPolicies 不是数组' }
  }
  const topRetentionIssue = retentionProblem(config, 'BasicCompactionConfig')
  if (topRetentionIssue !== undefined) {
    return { status: 'skipped', code: 'unsupported-config', reason: topRetentionIssue }
  }

  const policies: CompactionPolicyShape[] = []
  for (const [index, entry] of rawPolicies.entries()) {
    if (!isRecord(entry)) {
      return {
        status: 'skipped',
        code: 'unsupported-config',
        reason: `compaction 引擎的 config.modelPolicies[${index}] 不是对象`,
      }
    }
    if (entry.thresholdRatio !== undefined && !isValidRatio(entry.thresholdRatio)) {
      return {
        status: 'skipped',
        code: 'unsupported-config',
        reason: `compaction 引擎的 config.modelPolicies[${index}].thresholdRatio 不是 (0, 1] 内的有限数字`,
      }
    }
    const issue = retentionProblem(entry, `BasicCompactionConfig.modelPolicies[${index}]`)
    if (issue !== undefined) {
      return { status: 'skipped', code: 'unsupported-config', reason: issue }
    }
    policies.push(entry as unknown as CompactionPolicyShape)
  }

  const nextTop = Math.min(originalTop, targetRatio)
  const nextPolicyRatios = policies.map(policy => (
    policy.thresholdRatio === undefined ? undefined : Math.min(policy.thresholdRatio, targetRatio)
  ))
  const changed = nextTop < originalTop
    || policies.some((policy, index) => nextPolicyRatios[index] !== policy.thresholdRatio)
  if (!changed) return { status: 'unchanged' }

  const topTail = config.retainTail === true
  const topRetention = resolveRetention(config, { retainRatio: DEFAULT_RETAIN_RATIO })
  if (topTail && topRetention.retainTokens !== undefined) {
    return {
      status: 'skipped',
      code: 'retain-tokens-unverified',
      reason: `BasicCompactionConfig 使用显式 retainTokens (${topRetention.retainTokens})，`
        + `无法在不知道上下文窗口的情况下确认它小于下调后的 thresholdRatio (${nextTop}) 对应的阈值 tokens`,
    }
  }
  if (topTail && topRetention.retainRatio !== undefined && topRetention.retainRatio >= nextTop) {
    return {
      status: 'skipped',
      code: 'retain-ratio-conflict',
      reason: `BasicCompactionConfig 的 retainRatio (${topRetention.retainRatio}) 不小于下调后的 thresholdRatio (${nextTop})`,
    }
  }
  for (const [index, policy] of policies.entries()) {
    const effectiveTail = typeof policy.retainTail === 'boolean' ? policy.retainTail : topTail
    if (!effectiveTail) continue
    const retention = resolveRetention(policy, topRetention)
    const effectiveThreshold = nextPolicyRatios[index] ?? nextTop
    if (retention.retainTokens !== undefined) {
      return {
        status: 'skipped',
        code: 'retain-tokens-unverified',
        reason: `modelPolicies[${index}] 的生效保留使用显式 retainTokens (${retention.retainTokens})，`
          + `无法在不知道上下文窗口的情况下确认它小于下调后的 thresholdRatio (${effectiveThreshold}) 对应的阈值 tokens`,
      }
    }
    if (retention.retainRatio !== undefined && retention.retainRatio >= effectiveThreshold) {
      return {
        status: 'skipped',
        code: 'retain-ratio-conflict',
        reason: `modelPolicies[${index}] 的 retainRatio (${retention.retainRatio}) 不小于下调后的 thresholdRatio (${effectiveThreshold})`,
      }
    }
  }

  const nextPolicies = Object.freeze(policies.map((policy, index) => {
    const copy: Record<string, unknown> = { ...policy }
    const nextRatio = nextPolicyRatios[index]
    if (nextRatio !== undefined) copy.thresholdRatio = nextRatio
    return Object.freeze(copy)
  }))
  const nextConfig: Record<string, unknown> = {
    ...config,
    thresholdRatio: nextTop,
    modelPolicies: nextPolicies,
  }
  return {
    status: 'applied',
    config: Object.freeze(nextConfig) as unknown as FrozenCompactionConfig,
  }
}
