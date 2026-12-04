/**
 * 「前台任务」这一栏的纯时间线：
 *
 * 1. **门槛**：前台任务从本页第一次见到起跑满 1 秒才出现（几十毫秒的命令完全不出现）；
 * 2. **停留**：条目从「第一次出现」与「任务结束」两者取较晚者，再停 1 秒才消失；
 * 3. **终态**：前台 job 一结束就被上游删掉，所以结束行用 `job/settled` 合成——状态、退出码、
 *    结束时刻都是真的，不是猜的；
 * 4. **兜底**：终态事件比 roster 移除来得晚时，先用最后一帧在线行撑住，不制造「消失又出现」。
 *
 * 纯函数：时间从外面传进来，定时器由调用方按 `nextDeadline` 排。
 */

import type { JobClass, JobFact } from './facts.ts'
import type { JobRowView } from './types.ts'

/** 一行在「前台任务」里的时间账。 */
export interface ForegroundClock {
  /** 本页第一次见到这一行的时刻。 */
  readonly firstSeen: number
  /** 它第一次出现在分区里的时刻；还没露面时缺席。 */
  readonly visibleAt?: number
  /**
   * 本页第一次看到它结束的时刻（浏览器时钟）。
   *
   * 停留期限用这个而不是事件里的 `finishedAt`：后者是宿主时钟，与浏览器的「现在」不是同一个
   * 时基（远程访问时还可能差几秒），拿来做减法会把停留算成负数或几天。
   */
  readonly settledAt?: number
  /** 最后一次从 roster 看到的行：合成结束行时借它的输出坐标。 */
  readonly lastRow?: JobRowView
}

/** 读一条任务的事实与分类。 */
export type ForegroundFactLookup = (jobId: string) => {
  /** 三分类。 */
  readonly cls: JobClass
  /** 登记 / 终态事实。 */
  readonly job: JobFact | undefined
}

/** 一次投影的输入。 */
export interface ForegroundInput {
  /** 上游 roster 里这一栏的候选行（未过滤）。 */
  readonly rows: readonly JobRowView[]
  /** 上一次投影留下的时间账。 */
  readonly clocks: ReadonlyMap<string, ForegroundClock>
  /** 读事实与分类。 */
  readonly factOf: ForegroundFactLookup
  /** 当前时刻（毫秒）。 */
  readonly now: number
  /** 跑满多久才出现（毫秒）。 */
  readonly showAfterMs: number
  /** 结束后至少停留多久（毫秒）。 */
  readonly keepMs: number
}

/** 一次投影的结果。 */
export interface ForegroundProjection {
  /** 这一栏要显示的行。 */
  readonly rows: readonly JobRowView[]
  /** 下一次需要重算的时刻（门槛到期或停留到期）；没有待办时为 undefined。 */
  readonly nextDeadline: number | undefined
  /** 更新后的时间账（只留仍在名单里的行）。 */
  readonly clocks: Map<string, ForegroundClock>
}

/** 运行中 / 正在停止。 */
function isLive(row: JobRowView): boolean {
  return row.status === 'running' || row.status === 'stopping'
}

/**
 * 用真实终态合成一条已结束行。
 * @param fact - 有终态的任务事实。
 * @param last - 最后一次在线快照；拿它的输出坐标，展开着的输出才不会在结束时丢掉。
 * @returns 供上游组件渲染的行。
 */
function settledRow(fact: JobFact, last: JobRowView | undefined): JobRowView {
  const settled = fact.settled
  if (settled === undefined) throw new Error('settledRow 需要一个带终态的任务事实')
  return {
    id: fact.id,
    status: settled.status,
    ...fact.kind !== undefined ? { kind: fact.kind } : last?.kind !== undefined ? { kind: last.kind } : {},
    ...fact.label !== undefined ? { label: fact.label } : last?.label !== undefined ? { label: last.label } : {},
    startedAt: fact.startedAt ?? last?.startedAt ?? settled.finishedAt,
    finishedAt: settled.finishedAt,
    ...settled.detail !== undefined ? { detail: settled.detail } : {},
    ...settled.exitCode !== undefined ? { exitCode: settled.exitCode } : {},
    output: last?.output ?? { total: 0, earliest: 0 },
  }
}

/**
 * 投影一次「前台任务」。
 * @param input - roster 候选行、上次的时间账、事实读取与阈值。
 * @returns 要显示的行、下一个到期时刻与新的时间账。
 */
export function projectForeground(input: ForegroundInput): ForegroundProjection {
  const clocks = new Map<string, ForegroundClock>()
  const rows: JobRowView[] = []
  const present = new Set<string>()
  let nextDeadline: number | undefined

  const note = (at: number | undefined): void => {
    if (at === undefined) return
    if (nextDeadline === undefined || at < nextDeadline) nextDeadline = at
  }

  for (const row of input.rows) {
    const id = String(row.id)
    if (input.factOf(id).cls !== 'foreground') continue
    present.add(id)
    const clock: ForegroundClock = input.clocks.get(id) ?? { firstSeen: input.now }
    if (isLive(row)) {
      if (clock.visibleAt === undefined) {
        const readyAt = clock.firstSeen + input.showAfterMs
        if (input.now < readyAt) {
          clocks.set(id, { ...clock, lastRow: row })
          note(readyAt)
          continue
        }
        clocks.set(id, { ...clock, visibleAt: readyAt, lastRow: row })
        rows.push(row)
        continue
      }
      clocks.set(id, { ...clock, lastRow: row })
      rows.push(row)
      continue
    }
    // 已结束的行还在 roster 里（正常的前台命令会被删掉，这里兜住正好抓到 settle 帧的情况）。
    if (clock.visibleAt === undefined) continue
    const settledAt = clock.settledAt ?? input.now
    const dismissAt = Math.max(clock.visibleAt, settledAt) + input.keepMs
    if (input.now >= dismissAt) continue
    clocks.set(id, { ...clock, settledAt, lastRow: row })
    rows.push(row)
    note(dismissAt)
  }

  // 已经离开 roster 的前台行：用终态事件合成，按停留期限收尾。
  for (const [id, clock] of input.clocks) {
    if (present.has(id)) continue
    const { cls, job } = input.factOf(id)
    if (cls !== 'foreground' || clock.visibleAt === undefined || job === undefined) continue
    const settled = job.settled
    if (settled !== undefined) {
      const settledAt = clock.settledAt ?? input.now
      const dismissAt = Math.max(clock.visibleAt, settledAt) + input.keepMs
      if (input.now >= dismissAt) continue
      clocks.set(id, { ...clock, settledAt })
      rows.push(settledRow(job, clock.lastRow))
      note(dismissAt)
      continue
    }
    // 终态事件还没到：先用最后一帧撑住，最多撑到停留期限。
    const graceEnd = clock.visibleAt + input.keepMs
    if (input.now >= graceEnd || clock.lastRow === undefined) continue
    clocks.set(id, clock)
    rows.push(clock.lastRow)
    note(graceEnd)
  }

  return { rows, nextDeadline, clocks }
}
