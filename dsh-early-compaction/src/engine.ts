/**
 * 运行中 compaction 引擎的结构识别。
 *
 * 本插件不 import `@deepseek-ai/dsh-compaction-basic`（运行中的 DSH 安装自己持有它），
 * 只通过服务对象操作。识别时同时检查引擎方法与已解析配置轮廓，
 * 避免把其它 compaction 后端或无关服务误当成 `BasicCompactionEngine` 改坏。
 */

/** 与官方 `BasicCompactionEngine` 实例对接的最小结构。 */
export interface CompactionEngineLike {
  /** 引擎当前配置；官方实例上是普通可写自有属性，每次 pressure 检查动态读取。 */
  config: unknown
  /** 官方自动/显式压缩入口，只用于确认对象形态，不改变调用方式。 */
  compactIfNeeded: (...args: unknown[]) => unknown
  /** 官方显式压缩入口，只用于确认对象形态。 */
  compactNow: (...args: unknown[]) => unknown
}

/**
 * 判断服务对象是否具备官方 `BasicCompactionEngine` 的必要结构与已解析配置轮廓。
 *
 * 要求：对象自身带有 `compactIfNeeded` / `compactNow` 两个函数，`config` 是非数组对象，
 * 且具有数字 `thresholdRatio` 与数组 `modelPolicies`。任何读取异常都按不支持处理。
 *
 * @param value - 从 `agentPresets.serviceFor` 或 `agent.ctx.get('compaction')` 取到的服务。
 * @returns 可安全替换 `config` 的引擎视图；不支持时为 undefined。
 */
export function asCompactionEngine(value: unknown): CompactionEngineLike | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  try {
    const candidate = value as Record<string, unknown>
    if (typeof candidate.compactIfNeeded !== 'function' || typeof candidate.compactNow !== 'function') {
      return undefined
    }
    const config = candidate.config
    if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined
    const shape = config as Record<string, unknown>
    if (typeof shape.thresholdRatio !== 'number' || !Array.isArray(shape.modelPolicies)) return undefined
    return value as unknown as CompactionEngineLike
  } catch {
    return undefined
  }
}
