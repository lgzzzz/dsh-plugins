/**
 * 展开后的前台输出面板：挂在 `conversation.session.panel.activity.item.content` 上，由会话面板在
 * 读者点开一条前台任务行时挂载。
 *
 * 面板只做三件事：按活动项 id 找那一行任务、在读期间打开它的输出观测流、把已累积的输出交给
 * `TerminalBlock` 渲染。挂载即开流、卸载即关流，所以输出只在展开期间流动。
 *
 * 行从**前台活动快照**里找（`useForeground`），不是 roster：0.4 起 attached 前台任务被
 * `job.list` 过滤，roster 里根本没有它；活动快照同时带行文字与运行态，输出视图仍读
 * `jobs.state.observed`（公开的 `jobs.observe` follow 流不受 attached 过滤影响）。
 *
 * 两处与上游一致的口径：
 * 1. 观测流要等累积到的第一段输出才有内容（`observed` 里没有这个 id 时先渲染空），
 *    所以任务刚点开的那一帧什么都不画；
 * 2. 行本身已经带状态点，面板里的终端卡片不画自己的状态点。
 */

import { useEffect, useMemo, type ReactNode } from 'react'
import { TerminalBlock } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
// 仅类型：活动项形状，并把活动内容槽（`conversation.session.panel.activity.item.content`）的
// owner props 与会话作用域的标准 props（`sessionId`）带进来。
import type { SessionPanelActivityItem } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { NS } from './locales.ts'
import { terminalLabels } from './terminal-labels.ts'
import type { JobsSourceFace, RosterSnapshot } from './types.ts'
import css from './foreground-output.module.css'

/** 面板注入面：未过滤 roster（读实时输出视图）、每会话前台活动快照与输出观测流开关。 */
export interface ForegroundOutputInjected {
  readonly hooks: {
    readonly jobs: JobsSourceFace<RosterSnapshot>
  }
  /** 每会话的前台活动快照（keyed hook → `useForeground(sessionId)`）：0.4 下 attached 行的来源。 */
  readonly keyedHooks: {
    /**
     * 取一个会话的前台活动快照源。
     * @param key - 会话 id。
     * @returns 该会话的活动项快照源。
     */
    readonly foreground: (key: string) => ObservableSnapshot<readonly SessionPanelActivityItem[]> | undefined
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
 * @param props - 会话与活动项身份、roster / 前台活动钩子、观测流开关与文案。
 * @returns 终端卡片（可能带丢弃 / 中断提示），还没有可画的东西时为 `null`。
 */
export function ForegroundOutput({ sessionId, itemId, useJobs, useForeground, observe, t }: ForegroundOutputProps): ReactNode {
  // 前台活动快照里才有 attached 行（roster 没有它）；找不到就说明这一行已经离开前台栏。
  const item = useForeground(sessionId, items => items?.find(candidate => candidate.id === itemId))
  const view = useJobs(state => state.observed[itemId])
  const labels = useMemo(() => terminalLabels(t), [t])
  // 活动项把 running / stopping 都映射成 `running`（面板据此算运行中）。
  const running = item !== undefined && item.status === 'running'
  const present = item !== undefined

  useEffect(() => {
    if (!present) return
    return observe(sessionId, itemId)
  }, [sessionId, itemId, present, observe])

  if (item === undefined || view === undefined) return null
  return (
    <div className={css.panel} data-foreground-output={itemId}>
      {view.gapBefore && <div className={css.notice}>{t('output.gap')}</div>}
      {view.error !== undefined && (
        <div className={`${css.notice} ${css.noticeError}`}>{t('output.error', { error: view.error })}</div>
      )}
      <TerminalBlock
        command={item.text}
        output={view.text}
        running={running}
        copyText={item.text}
        runStateDot={false}
        maxLines={Number.POSITIVE_INFINITY}
        labels={labels}
      />
    </div>
  )
}
