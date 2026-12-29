/**
 * 官方 `@deepseek-ai/dsh-compaction-basic` 已解析配置的纯阈值写入逻辑。
 *
 * 官方 `BasicCompactionEngine` 构造时执行 `resolveConfig(config)` 并 deepFreeze；引擎实例上的
 * `config` 可整体替换，每次 pressure 检查都会重新读取 `this.config`。本模块只计算一个新的
 * frozen 配置：顶层与显式设置阈值的 `modelPolicies` 条目固定写入
 * {@link TARGET_THRESHOLD_RATIO}（相对引擎原值可上调、可下调），其余字段原样保留，
 * 不修改原配置及其嵌套对象。
 */

/** 固定的目标阈值比例：1,000,000 token 上下文窗口下为 500,000 tokens。 */
export const TARGET_THRESHOLD_RATIO = 0.5

/** 模型级精确覆盖策略里与本插件相关的字段，其余字段原样透传。 */
export interface CompactionPolicyShape {
  /** 显式阈值；缺省时由官方 `resolveTargetPolicy` 继承顶层值。 */
  readonly thresholdRatio?: number
  /** 其余官方策略字段不做改动。 */
  readonly [key: string]: unknown
}

/** 本插件生成的新压缩配置对象。 */
export interface FrozenCompactionConfig {
  /** 写入后的默认压力阈值比例。 */
  readonly thresholdRatio: number
  /** 新的策略数组（新数组，元素也是新 frozen 对象）。 */
  readonly modelPolicies: readonly CompactionPolicyShape[]
  /** 其余官方配置字段（原样保留）。 */
  readonly [key: string]: unknown
}

/** 判断一个未知值是否为非数组对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 官方配置校验接受的比例范围：有限数字且位于 `(0, 1]`。 */
function isValidRatio(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1
}

/**
 * 基于当前已解析配置生成固定写入 {@link TARGET_THRESHOLD_RATIO} 的新 frozen 配置。
 *
 * - 顶层 `thresholdRatio` 与每个显式设置 `thresholdRatio` 的 `modelPolicies[]` 都固定改为 0.5；
 *   未显式设置的策略保持缺省，由官方逻辑继承新的顶层值；
 * - 其他字段（`headroomTokens`、retain/quote、summary、`maxPressureFailures`、`auto` 等）原样保留；
 * - 原配置与所有嵌套对象都不被修改；返回的新对象及其 `modelPolicies` 数组和策略对象均已冻结；
 * - 结构不符合已解析配置轮廓时返回 `undefined`，由调用方告警并跳过。
 *
 * @param config - 引擎当前的 `config`（未知形态，先做结构检查）。
 * @returns 新的冻结配置；结构不支持时为 `undefined`。
 */
export function applyThresholdRatio(config: unknown): FrozenCompactionConfig | undefined {
  if (!isRecord(config)) return undefined
  if (!isValidRatio(config.thresholdRatio)) return undefined
  const rawPolicies = config.modelPolicies
  if (!Array.isArray(rawPolicies)) return undefined

  const policies: CompactionPolicyShape[] = []
  for (const entry of rawPolicies) {
    if (!isRecord(entry)) return undefined
    if (entry.thresholdRatio !== undefined && !isValidRatio(entry.thresholdRatio)) return undefined
    policies.push(entry as CompactionPolicyShape)
  }

  const nextPolicies = Object.freeze(policies.map(policy => Object.freeze(
    policy.thresholdRatio === undefined
      ? { ...policy }
      : { ...policy, thresholdRatio: TARGET_THRESHOLD_RATIO },
  )))
  return Object.freeze({
    ...config,
    thresholdRatio: TARGET_THRESHOLD_RATIO,
    modelPolicies: nextPolicies,
  }) as unknown as FrozenCompactionConfig
}
