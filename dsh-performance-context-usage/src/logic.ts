/**
 * 上下文占用读数的纯计算：从 `contextPressure` / `contextBreakdown` 投影算出
 * 输入框下方要显示的 `已用/总量` Token 数，以及明细面板的分段比例。
 *
 * 口径与上游 `ui-conversation` 的 `ContextMeter` / `contextOccupancy` 一致：
 * 已用取 `projectedTokens ?? pressureTokens`，百分比封顶 100，Token 格式沿用
 * 共享字典的 `number.thousand` / `number.million` 与上游取整规则。
 */

/** 本地化翻译函数的形状（具体 key 域由调用方约束）。 */
export type Translate = (key: string, params?: Record<string, unknown>) => string

/** 宿主下发的上下文压力投影。 */
export interface ContextPressureProjection {
  /** 最近一次请求的 provider 计费 prompt 规模。 */
  pressureTokens?: number
  /** 下一次请求的预估 prompt 规模（含增量重估）。 */
  projectedTokens?: number
  /** 最近一次已知的路由上下文窗口。 */
  contextWindow?: number
}

/** 会话明细投影：系统提示词 / 工具定义 / 对话消息的估算 Token。 */
export interface ContextBreakdownProjection {
  systemTokens: number
  toolsTokens: number
  messageTokens: number
}

/** 归一化后的上下文占用。 */
export interface ContextOccupancy {
  percent: number
  usedTokens: number
  contextWindow: number
}

/** 面板标题里拆出百分比槽的占位符（与上游一致）。 */
export const READING_SLOT = '\u0000'

/**
 * 把上下文压力投影折算成显示用的占用。
 *
 * @param pressure - 最新 `contextPressure` 投影。
 * @returns 占用；分子或容量尚未知时返回 null。
 */
export function contextOccupancy(
  pressure: ContextPressureProjection | undefined,
): ContextOccupancy | null {
  const usedTokens = pressure?.projectedTokens ?? pressure?.pressureTokens
  if (usedTokens === undefined || pressure?.contextWindow === undefined) return null
  return {
    percent: Math.min(100, Math.round(usedTokens / pressure.contextWindow * 100)),
    usedTokens,
    contextWindow: pressure.contextWindow,
  }
}

/**
 * 按上游规则格式化 Token 数（与面板右侧的 `~300K / 500K` 同口径）。
 *
 * @param value - Token 数。
 * @param t - 会话命名空间的翻译函数（含共享 `number.*` 字典）。
 * @returns `<1000` 原样数字；`<1M` 用 K 模板；否则用 M 模板。
 */
export function formatTokens(value: number, t: Translate): string {
  const scaled = (candidate: number): string => candidate >= 100
    ? String(Math.round(candidate))
    : String(Math.round(candidate * 10) / 10)
  if (value < 1_000) return String(value)
  if (value < 1_000_000) return t('number.thousand', { value: scaled(value / 1_000) })
  return t('number.million', { value: scaled(value / 1_000_000) })
}

/**
 * 生成输入框下方的读数：`已用/总量`。
 *
 * @param context - 归一化占用。
 * @param t - 翻译函数。
 * @returns 例如 `300K/500K`。
 */
export function readingOf(context: ContextOccupancy, t: Translate): string {
  return `${formatTokens(context.usedTokens, t)}/${formatTokens(context.contextWindow, t)}`
}

/**
 * 把 `context.aria` 模板按占位符拆成面板标题的前后半段。
 *
 * @param t - 翻译函数。
 * @returns 去掉首尾空白的 `headBefore` / `headAfter`。
 */
export function headlineParts(t: Translate): { headBefore: string; headAfter: string } {
  const [headBefore = '', headAfter = ''] = t('context.aria', { percent: READING_SLOT })
    .split(READING_SLOT)
    .map(part => part.trim())
  return { headBefore, headAfter }
}

/** 明细面板进度条的一段。 */
export interface BreakdownPart {
  key: 'total' | 'system' | 'tools' | 'messages'
  width: number
}

/**
 * 计算明细面板进度条的各段宽度（占整条宽的百分比）。
 *
 * @param percent - 已用百分比（已封顶 100）。
 * @param breakdown - 明细投影；缺席或合计为 0 时只有一段占满已用比例的 `total`。
 * @returns 宽度为正的各段（与上游一致，零宽段被丢弃）。
 */
export function breakdownParts(
  percent: number,
  breakdown: ContextBreakdownProjection | undefined,
): BreakdownPart[] {
  const total = breakdown === undefined
    ? 0
    : breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens
  if (breakdown === undefined || total === 0) {
    return percent > 0 ? [{ key: 'total', width: percent }] : []
  }
  const rows = [
    ['system', breakdown.systemTokens],
    ['tools', breakdown.toolsTokens],
    ['messages', breakdown.messageTokens],
  ] as const
  return rows
    .map(([key, tokens]) => ({ key, width: percent * tokens / total }))
    .filter(part => part.width > 0)
}
