/**
 * 「流量统计」页签：最近 30 天里每天的上下行字节数。
 *
 * 服务端返回按日期升序的完整窗口（缺失的天补 0），这里倒序渲染，今天在最上面。每天一行：
 * 日期、上行、下行，以及一条按窗口内最大日总量缩放的横条——上行与下行在同一行里分段，
 * 一眼能看出哪天流量最大、两个方向各占多少。
 *
 * 数字是**累计字节**，不是速率；列表下方写明统计边界：只统计经本插件端口、按本机时区的
 * 自然日切分。
 */

import { formatBytes } from '../format.ts'
import type { UsageDay, UsageView } from './api.ts'
import { Button, Empty, Hint } from './Controls.tsx'
import { fill } from './locale.ts'
import { useTranslate } from './locale-context.tsx'
import { useUsage } from './use-usage.ts'
import css from './Panel.module.css'

/**
 * 一条横条里两个方向的宽度：都按窗口内最大日总量归一化，两者相加不会超过 100%。
 * @param day - 当天流量。
 * @param max - 窗口内最大的 `up + down`。
 * @returns 上行 / 下行的百分比宽度。
 */
function shareOf(day: UsageDay, max: number): { up: number; down: number } {
  if (max <= 0) return { up: 0, down: 0 }
  return { up: (day.up / max) * 100, down: (day.down / max) * 100 }
}

/**
 * 渲染一天。
 * @param props.day - 当天的累计流量。
 * @param props.max - 窗口内最大日总量。
 * @param props.today - 是否是今天。
 * @returns 一行日期、两个数值与一条分段横条。
 */
function UsageRow({ day, max, today }: { readonly day: UsageDay; readonly max: number; readonly today: boolean }) {
  const t = useTranslate()
  const share = shareOf(day, max)
  return (
    <div className={css['usageRow']} data-today={today} data-usage-day={day.date}>
      <span className={css['usageDate']} title={day.date}>
        {day.date.slice(5)}
        {today ? <span className={css['usageBadge']}>{t('usage.today')}</span> : null}
      </span>
      <span className={css['usageNumber']} title={`${day.up} B`} data-usage-up={day.up}>
        {formatBytes(day.up)}
      </span>
      <span className={css['usageNumber']} title={`${day.down} B`} data-usage-down={day.down}>
        {formatBytes(day.down)}
      </span>
      <span className={css['usageBars']} aria-hidden="true">
        <span className={css['usageBarUp']} style={{ width: `${share.up}%` }} />
        <span className={css['usageBarDown']} style={{ width: `${share.down}%` }} />
      </span>
    </div>
  )
}

/**
 * 渲染「流量统计」页签。
 * @returns 窗口汇总、每日列表与边界说明。
 */
export function UsageTab() {
  const t = useTranslate()
  const usage = useUsage()
  const view: UsageView | null = usage.view

  if (view === null) {
    return usage.error === ''
      ? <Hint>{t('common.loading')}</Hint>
      : <Hint>{`${t('common.error')}：${usage.error}`}</Hint>
  }

  const totalUp = view.days.reduce((sum, day) => sum + day.up, 0)
  const totalDown = view.days.reduce((sum, day) => sum + day.down, 0)
  const max = Math.max(1, ...view.days.map((day) => day.up + day.down))
  const empty = totalUp === 0 && totalDown === 0

  return (
    <div>
      <div className={css['usageBar']}>
        <span className={css['usageSummary']}>
          {fill(t('usage.summary'), {
            days: String(view.days.length),
            up: formatBytes(totalUp),
            down: formatBytes(totalDown),
          })}
        </span>
        <Button onClick={usage.refresh}>{t('usage.refresh')}</Button>
      </div>

      {usage.error === '' ? null : <Hint space="spaced">{`${t('common.error')}：${usage.error}`}</Hint>}
      {view.error === undefined ? null : <Hint space="spaced">{view.error}</Hint>}

      {empty ? (
        <Empty>{t('usage.empty')}</Empty>
      ) : (
        <div className={css['usage']}>
          <div className={css['usageHead']}>
            <span className={css['usageDate']}>{t('usage.date')}</span>
            <span className={css['usageNumber']}>{t('usage.up')}</span>
            <span className={css['usageNumber']}>{t('usage.down')}</span>
          </div>
          {[...view.days].reverse().map((day) => (
            <UsageRow
              key={day.date}
              day={day}
              max={max}
              today={day.date === view.today.date}
            />
          ))}
        </div>
      )}

      <Hint space="spaced">{t('usage.note')}</Hint>
    </div>
  )
}
