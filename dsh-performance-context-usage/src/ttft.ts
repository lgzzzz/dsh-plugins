/**
 * 首 token 时长（TTFT）的读取与显示格式化：纯函数，不碰 React 与 DOM。
 *
 * 取值只读 `sessionStats` projection，与上游 `ActivityPill` 同源：上游只在 projection 存在
 * 且 `steps > 0` 时渲染该按钮；`ttftSteps === 0` 表示没有样本，返回 null。窗口节点不带
 * `stepStartTime` / `firstTokenTime`，没有可折叠的兜底来源。
 *
 * 显示只输出时长本身（`2.3秒` / `2分5秒`），不带「首 token 平均（TTFT）」字样；
 * 时长格式与上游 `formatDuration` 逐字一致。
 */
import type { SessionStatsProjection, Translate } from './types.ts'

/**
 * 平均首 token 时长。
 *
 * @param projection - `useProjection("sessionStats")` 的值；缺席时为 undefined。
 * @returns 平均毫秒数；投影缺席、没有样本或数值不合法时返回 null。
 */
export function averageTTFT(projection: SessionStatsProjection | undefined): number | null {
  if (projection === undefined) return null
  if (!Number.isFinite(projection.ttftMs) || !Number.isFinite(projection.ttftSteps)) return null
  if (projection.ttftSteps <= 0) return null
  return Math.max(0, projection.ttftMs) / projection.ttftSteps
}

/**
 * 与上游 `formatDuration` 逐字一致的时长文本。
 *
 * @param ms - 时长，毫秒。
 * @param t - 聊天字典座位（复用 `duration.compactSeconds` / `compactMinutes`）。
 * @returns `<60s` 时保留 1 位小数（`2.3秒`），否则 `2分5秒`。
 */
export function formatDuration(ms: number, t: Translate): string {
  const s = ms / 1e3
  if (s < 60) return t('duration.compactSeconds', { seconds: Math.round(s * 10) / 10 })
  const whole = Math.round(s)
  return t('duration.compactMinutes', { minutes: Math.floor(whole / 60), seconds: whole % 60 })
}

/**
 * 只改写统计按钮第一段的译文：在 `stats.counts` 的结果后追加「 · 时长」。
 *
 * 这个 `t` 只交给被遮蔽的 `ActivityPill`，其它组件不受影响；按钮第一段、tooltip
 * 完整读数、`aria-label` 与气泡标题值都复用同一段译文，因此都会带上时长。
 * `segment` 为 null（没有 TTFT）时原样返回 `t`，避免无意义的 memo 失效。
 *
 * @param t - 上游交给 ActivityPill 的聊天字典座位。
 * @param segment - 已经格式化好的纯时长（如 `2.3秒`），或 null。
 * @returns 只对 `stats.counts` 追加时长的 translate。
 */
export function withDuration(t: Translate, segment: string | null): Translate {
  if (segment === null) return t
  return (key, params) => {
    const text = t(key, params)
    return key === 'stats.counts' ? `${text} · ${segment}` : text
  }
}
