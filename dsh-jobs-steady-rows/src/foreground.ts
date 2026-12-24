/**
 * 「前台任务」这一栏的纯时间线：
 *
 * 1. **门槛**：前台任务从本页第一次见到起跑满 1 秒才出现（几十毫秒的命令完全不出现）；
 * 2. **终态**：任务一结束（不再是 `running` / `stopping`）就从这一栏消失——不合成结束行，也不留
 *    历史行；
 * 3. **开销**：只为「还在跑但还没露面」的行留一个到期时刻，其余每次投影都从 roster 现算。
 *
 * 纯函数：时间从外面传进来，定时器由调用方按 `nextDeadline` 排。
 */

import type { JobClass } from './facts.ts'
import type { JobRowView } from './types.ts'

/** 一行在「前台任务」里的时间账。 */
export interface ForegroundClock {
  /** 本页第一次见到这一行的时刻。 */
  readonly firstSeen: number
  /** 它第一次出现在活动里的时刻；还没露面时缺席。 */
  readonly visibleAt?: number
}

/** 读一条任务的分类。 */
export type ForegroundClassLookup = (jobId: string) => JobClass

/** 一次投影的输入。 */
export interface ForegroundInput {
  /** 这一栏的候选行：roster 行，或从会话事件合成的 attached 行。 */
  readonly rows: readonly JobRowView[]
  /** 上一次投影留下的时间账。 */
  readonly clocks: ReadonlyMap<string, ForegroundClock>
  /** 读分类。 */
  readonly classOf: ForegroundClassLookup
  /** 当前时刻（毫秒）。 */
  readonly now: number
  /** 跑满多久才出现（毫秒）。 */
  readonly showAfterMs: number
}

/** 一次投影的结果。 */
export interface ForegroundProjection {
  /** 这一栏要显示的行。 */
  readonly rows: readonly JobRowView[]
  /** 下一次需要重算的时刻（门槛到期）；没有待办时为 undefined。 */
  readonly nextDeadline: number | undefined
  /** 更新后的时间账（只留还在跑的行）。 */
  readonly clocks: Map<string, ForegroundClock>
}

/** 运行中 / 正在停止。 */
function isLive(row: JobRowView): boolean {
  return row.status === 'running' || row.status === 'stopping'
}

/**
 * 投影一次「前台任务」。
 * @param input - roster 候选行、上次的时间账、分类读取与门槛。
 * @returns 要显示的行、下一个到期时刻与新的时间账。
 */
export function projectForeground(input: ForegroundInput): ForegroundProjection {
  const clocks = new Map<string, ForegroundClock>()
  const rows: JobRowView[] = []
  let nextDeadline: number | undefined

  for (const row of input.rows) {
    const id = String(row.id)
    if (input.classOf(id) !== 'foreground') continue
    // 已经结束（含正在结束）的行不进这一栏：结束即消失，也不给它留时间账。
    if (!isLive(row)) continue
    const clock = input.clocks.get(id) ?? { firstSeen: input.now }
    if (clock.visibleAt === undefined) {
      const readyAt = clock.firstSeen + input.showAfterMs
      if (input.now < readyAt) {
        clocks.set(id, clock)
        if (nextDeadline === undefined || readyAt < nextDeadline) nextDeadline = readyAt
        continue
      }
      clocks.set(id, { firstSeen: clock.firstSeen, visibleAt: readyAt })
      rows.push(row)
      continue
    }
    clocks.set(id, clock)
    rows.push(row)
  }

  return { rows, nextDeadline, clocks }
}
