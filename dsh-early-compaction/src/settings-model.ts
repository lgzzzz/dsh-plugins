/**
 * 设置页的纯逻辑：thresholdRatio ↔ 百分比换算、输入校验、原生 pressure 阈值估算与数字格式。
 *
 * 阈值公式与官方 `compaction-basic` 一致：
 * `Math.floor(Math.min(contextWindow * ratio, contextWindow - headroomTokens))`。
 * 不依赖 React / DOM / DSH 运行时，Node 24 可直接 import `.ts` 做单元测试。
 */

/** 官方 compaction-basic 的默认压缩阈值比例（1M 窗口下约 500K tokens）。 */
export const DEFAULT_THRESHOLD_RATIO = 0.5

/** 说明文案里预览用的默认上下文窗口。 */
export const DEFAULT_CONTEXT_WINDOW = 1_000_000

/** 官方 compaction-basic 默认保留的 headroom tokens。 */
export const DEFAULT_HEADROOM_TOKENS = 32_768

/**
 * 百分比输入的下界与上界（含端点）。
 *
 * 上界 90 对应原生 compaction-basic 的默认阈值 0.9（1M 窗口为 900K tokens）：
 * 本插件只下调、不上调，UI 不提供高于 90% 的目标；配置层仍允许到 1.0。
 */
export const MIN_PERCENT = 1
export const MAX_PERCENT = 90

/** `validatePercent` 的失败码；`null` 表示合法。 */
export type PercentError = 'not-finite' | 'range'

/** `parsePercentInput` 的失败码。 */
export type PercentInputError = 'empty' | 'not-a-number' | PercentError

/** `parsePercentInput` 的结果。 */
export type PercentParseResult =
  | { readonly ok: true; readonly percent: number }
  | { readonly ok: false; readonly error: PercentInputError }

/** 四舍五入到指定小数位，抹掉二进制浮点噪声。 */
function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

/**
 * 把设置里的 `thresholdRatio`（0–1）换算成百分比。
 * @param ratio - 0–1 的阈值比例。
 * @returns 百分比（最多保留 6 位小数）；非有限输入返回 `NaN`。
 */
export function thresholdRatioToPercent(ratio: number): number {
  if (!Number.isFinite(ratio)) return Number.NaN
  return roundTo(ratio * 100, 6)
}

/**
 * 把百分比换算成写回 Host 的 `thresholdRatio`（0–1）。
 * @param percent - 百分比（例如 55.5）。
 * @returns 比例（例如 0.555）；非有限输入返回 `NaN`。
 */
export function percentToThresholdRatio(percent: number): number {
  if (!Number.isFinite(percent)) return Number.NaN
  return roundTo(percent / 100, 8)
}

/**
 * 按 UI 的 0.1 步进把百分比四舍五入到 1 位小数（半数进位，不受二进制表示影响）。
 * @param percent - 任意百分比。
 * @returns 最多 1 位小数的百分比。
 */
export function roundPercent(percent: number): number {
  return Math.round((percent + 1e-9) * 10) / 10
}

/**
 * 格式化展示用百分比：最多 1 位小数，整数不带 `.0`。
 * @param percent - 百分比。
 * @returns 例如 `50`、`55.5`、`100`；非有限输入返回 `String(percent)`（如 `"NaN"`）。
 */
export function formatPercent(percent: number): string {
  if (!Number.isFinite(percent)) return String(percent)
  return String(roundPercent(percent))
}

/**
 * 校验百分比是否有限且位于 1–90（含端点）。
 * @param percent - 已解析的数字。
 * @returns 失败码；合法返回 `null`。
 */
export function validatePercent(percent: number): PercentError | null {
  if (!Number.isFinite(percent)) return 'not-finite'
  if (percent < MIN_PERCENT || percent > MAX_PERCENT) return 'range'
  return null
}

/**
 * 解析输入框文本：去空白 → Number → 校验 1–90。
 * @param text - 输入框里的原始字符串。
 * @returns 合法百分比，或明确失败码（空 / 非数字 / 非有限 / 越界）。
 */
export function parsePercentInput(text: string): PercentParseResult {
  const trimmed = text.trim()
  if (trimmed === '') return { ok: false, error: 'empty' }
  const value = Number(trimmed)
  if (Number.isNaN(value)) return { ok: false, error: 'not-a-number' }
  const failure = validatePercent(value)
  if (failure !== null) return { ok: false, error: failure }
  return { ok: true, percent: value }
}

/**
 * 两个百分比在界面精度（1 位小数）下是否相同；用于禁用“未改动”的应用按钮。
 * @param left - 百分比 A。
 * @param right - 百分比 B。
 * @returns 四舍五入到 1 位小数后是否相等。
 */
export function samePercent(left: number, right: number): boolean {
  return roundPercent(left) === roundPercent(right)
}

/**
 * 复现原生 pressure 阈值公式：
 * `Math.floor(Math.min(contextWindow * ratio, contextWindow - headroomTokens))`。
 * @param ratio - 压缩阈值比例（0–1）。
 * @param contextWindow - 上下文窗口 tokens，默认 1,000,000。
 * @param headroomTokens - 预留 headroom tokens，默认 32,768。
 * @returns 触发自动压缩的 token 数。
 */
export function estimateThresholdTokens(
  ratio: number,
  contextWindow: number = DEFAULT_CONTEXT_WINDOW,
  headroomTokens: number = DEFAULT_HEADROOM_TOKENS,
): number {
  return Math.floor(Math.min(contextWindow * ratio, contextWindow - headroomTokens))
}

/** 去掉小数末尾多余的 0。 */
function trimTrailingZeros(text: string): string {
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text
}

/**
 * 紧凑 token 数格式（中英文共用）：<1K 用整数，<1M 用 K，否则用 M。
 * @param tokens - token 数。
 * @returns 例如 `999`、`500K`、`967.2K`、`1M`、`1.5M`。
 */
export function formatTokens(tokens: number): string {
  if (!Number.isFinite(tokens)) return String(tokens)
  const magnitude = Math.abs(tokens)
  if (magnitude >= 1_000_000) return `${trimTrailingZeros((tokens / 1_000_000).toFixed(2))}M`
  if (magnitude >= 1_000) return `${trimTrailingZeros((tokens / 1_000).toFixed(1))}K`
  return String(Math.round(tokens))
}

/**
 * 从配置快照的 `value` 里读出合法 `thresholdRatio`。
 * @param value - `ConfigFormSnapshot.value`（未知形状）。
 * @returns 0–1 的有限数字；字段缺失或形状不符返回 `undefined`。
 */
export function resolveThresholdRatio(value: unknown): number | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const ratio = (value as { thresholdRatio?: unknown }).thresholdRatio
  if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return undefined
  if (ratio < 0 || ratio > 1) return undefined
  return ratio
}
