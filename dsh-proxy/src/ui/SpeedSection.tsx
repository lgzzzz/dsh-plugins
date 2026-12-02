/**
 * 会话面板里的「流量」一栏：内核当前的上下行速率与今日累计流量。
 *
 * 这是**全局**读数，与当前会话无关，所以排在按会话展开的分区之后。数据走宿主半部
 * 的同源 `/proxy-api/state`：内核被按固定间隔采样（见宿主的 `src/stats.ts`），增量由
 * 账本按自然日累计（`src/usage.ts`），这里只负责取数、格式化与画四行。
 *
 * 边界照实说：`up` / `down` 是经本插件 SOCKS / HTTP 端口的全量吞吐，含直连与代理；
 * 内核没在跑、或刚起来还没拿到第二个样本时显示 `—`，并在下面用一行说明原因。
 * 今日累计在内核停止后仍然显示，因为它是从计数增量累计出来的，不依赖此刻的速率。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
// 仅类型：加载 session-panel 对分区槽的 SlotMap 声明。
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import { formatBytes, formatRate } from '../format.ts'
import type { PanelState, TrafficRate, UsageDay } from './api.ts'
import type { LocaleKey } from './locale.ts'
import { useTranslate } from './locale-context.tsx'

/** 轮询间隔；与主面板一致。 */
const POLL_INTERVAL_MS = 2000

/**
 * 上行 / 下行的箭头字形。
 * @param props.direction - 上行或下行。
 * @returns 16px 的 svg。
 */
function RateGlyph({ direction }: { readonly direction: 'up' | 'down' }): ReactNode {
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d={direction === 'up' ? 'M8 12.5V3.5M8 3.5 4.5 7M8 3.5 11.5 7' : 'M8 3.5V12.5M8 12.5 4.5 9M8 12.5 11.5 9'}
        stroke="currentColor"
        strokeWidth={1.2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** 一次取数拿到的两块读数。 */
interface SectionSnapshot {
  /** 当前吞吐；旧宿主不给这个字段时为 undefined。 */
  rate?: TrafficRate
  /** 今日累计流量；旧宿主不给这个字段时为 undefined。 */
  usage?: { today: UsageDay; windowDays: number }
}

/**
 * 一次取数：只要 `/state` 里的 `status.traffic` 与 `status.usage`。
 *
 * 取不到就保持上一次的读数 —— 面板闪烁比数字旧两秒更糟。
 * @param signal - 卸载时中止请求。
 * @returns 两块读数；请求失败时为 undefined。
 */
async function fetchSnapshot(signal: AbortSignal): Promise<SectionSnapshot | undefined> {
  try {
    const response = await fetch('/proxy-api/state', { credentials: 'same-origin', signal })
    if (!response.ok) return undefined
    const payload = (await response.json()) as PanelState
    return {
      ...(payload.status.traffic === undefined ? {} : { rate: payload.status.traffic }),
      ...(payload.status.usage === undefined ? {} : { usage: payload.status.usage }),
    }
  } catch {
    return undefined
  }
}

/**
 * 一行速率：箭头、标签、右对齐的数值。
 * @param props.label - 已翻译的标签。
 * @param props.direction - 决定箭头朝向。
 * @param props.value - 已格式化的速率。
 * @param props.mark - 给测试与样式用的数据属性。
 * @returns 面板行元素。
 */
function RateRow({ label, direction, value, mark }: {
  readonly label: string
  readonly direction: 'up' | 'down'
  readonly value: string
  readonly mark: Record<string, string>
}): ReactNode {
  return (
    <div data-session-panel-row="" {...mark}>
      <span data-row-part="body">
        <span data-row-part="icon" aria-hidden="true">
          <RateGlyph direction={direction} />
        </span>
        <span data-row-part="content">{label}</span>
      </span>
      <span data-row-part="trailing">{value}</span>
    </div>
  )
}

/**
 * 渲染「流量」一栏。
 *
 * 行用会话面板给 `[data-session-panel-row]` / `[data-row-part]` 铺的通用样式：每行一个
 * 16px 字形，标签在 content、数值在 trailing；没有读数时再补一行 `detail`（12px 三级色），
 * 说明为什么是 `—`。
 * @returns 上行速率 / 下行速率 / 今日上行 / 今日下行 四行。
 */
export function SpeedSection(): ReactNode {
  const t: (key: LocaleKey) => string = useTranslate()
  const [snapshot, setSnapshot] = useState<SectionSnapshot | undefined>(undefined)
  const mounted = useRef(true)

  const refresh = useCallback(async (signal: AbortSignal): Promise<void> => {
    const next = await fetchSnapshot(signal)
    if (!mounted.current || next === undefined) return
    setSnapshot(next)
  }, [])

  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    void refresh(controller.signal)
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh(controller.signal)
    }, POLL_INTERVAL_MS)
    return () => {
      mounted.current = false
      window.clearInterval(timer)
      controller.abort()
    }
  }, [refresh])

  const rate = snapshot?.rate
  const today = snapshot?.usage?.today
  const live = rate?.live === true
  const up = live ? formatRate(rate.up) : '—'
  const down = live ? formatRate(rate.down) : '—'
  const todayUp = today === undefined ? '—' : formatBytes(today.up)
  const todayDown = today === undefined ? '—' : formatBytes(today.down)
  const reason = snapshot === undefined ? null : (rate?.reason ?? t('speed.unknown'))

  // 速率两行在前、今日累计两行在后：上下行速率同量纲，相邻才可比；累计是背景读数，
  // 成块放在后面，稳定值不会夹在每次刷新都跳动的速率之间。
  return (
    <div data-proxy-speed="">
      <RateRow label={t('speed.up')} direction="up" value={up} mark={{ 'data-proxy-speed-up': '' }} />
      <RateRow label={t('speed.down')} direction="down" value={down} mark={{ 'data-proxy-speed-down': '' }} />
      {live || reason === null ? null : (
        <div data-session-panel-row="" data-proxy-speed-reason="">
          <span data-row-part="body">
            <span data-row-part="lines">
              <span data-row-part="detail" title={reason}>{reason}</span>
            </span>
          </span>
        </div>
      )}
      <RateRow label={t('speed.todayUp')} direction="up" value={todayUp} mark={{ 'data-proxy-usage-up': '' }} />
      <RateRow label={t('speed.todayDown')} direction="down" value={todayDown} mark={{ 'data-proxy-usage-down': '' }} />
    </div>
  )
}
