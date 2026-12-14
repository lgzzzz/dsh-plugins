/**
 * 展开后的前台输出面板：挂在 `conversation.session.panel.activity.item.content` 上，由会话面板在
 * 读者点开一条前台任务行时挂载。
 *
 * 面板只做三件事：按活动项 id 找那一行任务、在读期间打开它的输出观测流、把已累积的输出交给
 * `TerminalBlock` 渲染。挂载即开流、卸载即关流，所以输出只在展开期间流动。
 *
 * 两处与上游一致的口径：
 * 1. 观测流要等累积到的第一段输出才有内容（`observed` 里没有这个 id 时先渲染空），
 *    所以任务刚点开的那一帧什么都不画；
 * 2. 行本身已经带状态点，面板里的终端卡片不再画自己的状态点。
 */

import { useEffect, useMemo, type ReactNode } from 'react'
import { TerminalBlock } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
// 仅类型：把活动内容槽（`conversation.session.panel.activity.item.content`）的 owner props 与
// 会话作用域的标准 props（`sessionId`）带进来。
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { NS } from './locales.ts'
import { terminalLabels } from './terminal-labels.ts'
import type { JobsSourceFace, RosterSnapshot } from './types.ts'
import css from './foreground-output.module.css'

/** 面板注入面：未过滤的 roster（含前台行）与输出观测流开关。 */
export interface ForegroundOutputInjected {
  readonly hooks: {
    readonly jobs: JobsSourceFace<RosterSnapshot>
  }
  /**
   * 打开一条任务的输出观测流。
   * @param sessionId - 任务所属会话。
   * @param id - 任务 id。
   * @returns 停止观测的函数。
   */
  readonly observe: (sessionId: SessionId | undefined, id: string) => () => void
}

/** 前台输出面板的完整 props：槽位运行时 + 本插件字典 + 上面那份注入面。 */
export type ForegroundOutputProps =
  PropsRuntime<'conversation.session.panel.activity.item.content'>
  & PropsLocale<typeof NS>
  & InjectFace<ForegroundOutputInjected>

/**
 * 渲染一条已展开的前台任务的实时输出。
 * @param props - 会话与活动项身份、roster 钩子、观测流开关与文案。
 * @returns 终端卡片（可能带丢弃 / 中断提示），还没有可画的东西时为 `null`。
 */
export function ForegroundOutput({ sessionId, itemId, useJobs, observe, t }: ForegroundOutputProps): ReactNode {
  const row = useJobs(state => state.rows[sessionId]?.find(candidate => String(candidate.id) === itemId))
  const view = useJobs(state => state.observed[itemId])
  const labels = useMemo(() => terminalLabels(t), [t])
  const running = row !== undefined && (row.status === 'running' || row.status === 'stopping')

  useEffect(() => {
    if (row === undefined) return
    return observe(sessionId, itemId)
  }, [sessionId, itemId, row, observe])

  if (row === undefined || view === undefined) return null
  return (
    <div className={css.panel} data-foreground-output={itemId}>
      {view.gapBefore && <div className={css.notice}>{t('output.gap')}</div>}
      {view.error !== undefined && (
        <div className={`${css.notice} ${css.noticeError}`}>{t('output.error', { error: view.error })}</div>
      )}
      <TerminalBlock
        command={row.label ?? row.kind ?? itemId}
        output={view.text}
        running={running}
        copyText={row.label ?? itemId}
        runStateDot={false}
        maxLines={Number.POSITIVE_INFINITY}
        labels={labels}
      />
    </div>
  )
}
