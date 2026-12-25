/**
 * 活动项：把 roster 里的一行任务映射成会话面板「活动行」要的那份数据。
 *
 * 纯映射，不订阅、不读时钟：什么时候重算由 `foreground-source.ts` 决定，这里只管「一行任务长成
 * 一个活动项」。字段含义见上游 `SessionPanelActivityItem`。
 */

import type {
  SessionPanelActivityItem,
  SessionPanelActivityItemStatus,
} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { JobRowView } from './types.ts'

/**
 * 任务状态 → 活动项状态。
 *
 * 「前台任务」一栏只收还在跑的行，所以实际只会产出 `running`；其余映射是兜底，让以后放宽筛选时
 * 不会把未知状态画成一个假的活动项。
 * @param status - roster 行上的任务状态。
 * @returns 活动项状态。
 */
export function activityStatusOf(status: string): SessionPanelActivityItemStatus {
  switch (status) {
    case 'running':
    case 'stopping':
      return 'running'
    case 'completed':
      return 'done'
    case 'killed':
      return 'canceled'
    case 'failed':
      return 'failed'
    default:
      return 'inactive'
  }
}

/** 映射一行任务时需要的业务面。 */
export interface ForegroundItemOptions {
  /**
   * 替读者停掉一条任务。
   * @param jobId - 任务 id。
   * @returns 宿主是否收下了这次停止。
   */
  readonly killJob: (jobId: string) => Promise<boolean>
}

/**
 * 把一行任务映射成一个前台任务活动项。
 * @param row - 未过滤 roster 里的行。
 * @param options - 停止任务的入口。
 * @returns 活动项。
 */
export function foregroundItemOf(row: JobRowView, options: ForegroundItemOptions): SessionPanelActivityItem {
  const id = String(row.id)
  return {
    id,
    status: activityStatusOf(row.status),
    // 一行命令或任务名；生产者没给就退回种类，再退回 id，保证行上永远有字。
    text: row.label ?? row.kind ?? id,
    // 登记时刻：面板据此算运行时长，也据此在「进行中」组里倒序排。
    ...row.startedAt === undefined ? {} : { time: row.startedAt },
    // 只在 `running` 时给停止入口：`stopping` 已经在停，结束的行按设计不进这一栏。
    ...row.status === 'running' ? { onStop: () => options.killJob(id) } : {},
    // 还在跑的行可以点开看实时输出：面板据此把行画成可开合，内容来自本插件注册的内容槽。
    ...LIVE_STATUSES.has(row.status) ? { action: { kind: 'expand' as const } } : {},
  }
}

/** 还能开输出面板的任务状态：结束的行按设计不进这一栏，留着只为兜底。 */
const LIVE_STATUSES: ReadonlySet<string> = new Set(['running', 'stopping'])
