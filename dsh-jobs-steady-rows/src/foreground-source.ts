/**
 * 「前台任务」分区的数据源：把**未过滤**的 roster、任务事实索引与定时器合成一份身份稳定的快照源。
 *
 * 为什么读未过滤的 roster：共享源（`ctx.jobs.state`）被本插件改成了「只放行后台行」，前台行只能在
 * 包装之前的那两个原方法上读。插件安装时先把原方法绑定抓下来，这里一直用它们。
 *
 * 三件事：
 * 1. 每个被观察会话按需接上事件窗口（`facts.sync`），事实到位后通知重算；
 * 2. 时间线全在纯函数 `projectForeground` 里，这里只负责「什么时候重算」——用**一个**定时器盯
 *    最早的门槛 / 停留到期；
 * 3. 快照按 `(上游快照引用, 版本号)` 缓存，同一版本内返回同一个对象（React 的
 *    `useSyncExternalStore` 要求）。
 */

import { FOREGROUND_KEEP_MS, FOREGROUND_SHOW_AFTER_MS } from './constants.ts'
import type { FactsHub } from './facts-index.ts'
import type { ForegroundClock } from './foreground.ts'
import { projectForeground } from './foreground.ts'
import type { JobRowView, JobsSourceFace, RosterSnapshot } from './types.ts'

/** 未过滤的 roster 读取面（包装共享源之前抓下来的原方法）。 */
export type RawRoster = JobsSourceFace<RosterSnapshot>

/** 前台源的可注入项。 */
export interface ForegroundSourceOptions {
  /** 未过滤的 roster。 */
  readonly raw: RawRoster
  /** 任务事实中心。 */
  readonly facts: FactsHub
  /** 读当前时刻；测试可注入假时钟。 */
  readonly now?: () => number
  /** 排一次性定时器；测试可注入假定时器。 */
  readonly schedule?: (callback: () => void, delayMs: number) => () => void
}

/** 前台任务分区的快照源。 */
export interface ForegroundSource extends RawRoster {
  /** 退订上游、清定时器。 */
  dispose(): void
}

/**
 * 排一个一次性定时器。
 * @param callback - 到点执行的回调。
 * @param delayMs - 延迟毫秒（负数按 0）。
 * @returns 取消函数。
 */
function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, Math.max(0, delayMs))
  return () => { clearTimeout(timer) }
}

/**
 * 建一份前台任务分区的快照源。
 * @param options - 未过滤的 roster、事实中心与可注入的时钟 / 定时器。
 * @returns 快照源与卸载函数。
 */
export function createForegroundSource(options: ForegroundSourceOptions): ForegroundSource {
  const now = options.now ?? (() => Date.now())
  const schedule = options.schedule ?? defaultSchedule
  /** 会话 → 行 id → 时间账。 */
  const clocks = new Map<string, Map<string, ForegroundClock>>()
  const listeners = new Set<() => void>()
  let revision = 0
  let cache: { readonly raw: RosterSnapshot; readonly revision: number; readonly out: RosterSnapshot } | undefined
  let cancelTimer: (() => void) | undefined
  let stopRaw: (() => void) | undefined
  let stopFacts: (() => void) | undefined
  let disposed = false

  /** 盯最早的门槛 / 停留到期；没有待办就不留定时器。 */
  function arm(deadline: number | undefined): void {
    cancelTimer?.()
    cancelTimer = undefined
    if (disposed || deadline === undefined) return
    cancelTimer = schedule(() => {
      cancelTimer = undefined
      if (disposed) return
      revision += 1
      read()
      for (const listener of [...listeners]) listener()
    }, Math.max(0, deadline - now()))
  }

  /** 读一个会话的时间账（懒建）。 */
  function clocksOf(sessionId: string): Map<string, ForegroundClock> {
    let seen = clocks.get(sessionId)
    if (seen === undefined) {
      seen = new Map()
      clocks.set(sessionId, seen)
    }
    return seen
  }

  /** 读一次快照并重算前台行（带同版本缓存）。 */
  function read(): RosterSnapshot {
    const raw = options.raw.getSnapshot()
    if (cache !== undefined && cache.raw === raw && cache.revision === revision) return cache.out
    const sessions = Object.keys(raw.rows)
    options.facts.sync(sessions)
    const rows: Record<string, readonly JobRowView[]> = {}
    let nextDeadline: number | undefined
    for (const sessionId of sessions) {
      const sessionFacts = options.facts.factsOf(sessionId)
      const projection = projectForeground({
        rows: raw.rows[sessionId] ?? [],
        clocks: clocksOf(sessionId),
        factOf: (id) => ({
          cls: sessionFacts?.classify(id) ?? 'pending',
          job: sessionFacts?.job(id),
        }),
        now: now(),
        showAfterMs: FOREGROUND_SHOW_AFTER_MS,
        keepMs: FOREGROUND_KEEP_MS,
      })
      clocks.set(sessionId, projection.clocks)
      if (projection.rows.length > 0) rows[sessionId] = projection.rows
      if (projection.nextDeadline !== undefined
        && (nextDeadline === undefined || projection.nextDeadline < nextDeadline)) {
        nextDeadline = projection.nextDeadline
      }
    }
    arm(nextDeadline)
    const out: RosterSnapshot = { rows, observed: raw.observed }
    cache = { raw, revision, out }
    return out
  }

  /** 上游或事实变了：版本 +1、预读一次、再通知。 */
  function notify(): void {
    if (disposed) return
    revision += 1
    read()
    for (const listener of [...listeners]) listener()
  }

  return {
    getSnapshot() {
      return disposed ? options.raw.getSnapshot() : read()
    },
    subscribe(listener) {
      if (disposed) return options.raw.subscribe(listener)
      listeners.add(listener)
      stopRaw ??= options.raw.subscribe(notify)
      stopFacts ??= options.facts.subscribe(notify)
      // 首次订阅就把事实订阅接上、把门槛计时起算：不等读者第一次读快照。
      if (listeners.size === 1) read()
      return () => {
        if (!listeners.delete(listener)) return
        if (listeners.size > 0) return
        stopRaw?.()
        stopRaw = undefined
        stopFacts?.()
        stopFacts = undefined
        cancelTimer?.()
        cancelTimer = undefined
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      cancelTimer?.()
      cancelTimer = undefined
      stopRaw?.()
      stopRaw = undefined
      stopFacts?.()
      stopFacts = undefined
      listeners.clear()
      clocks.clear()
      cache = undefined
    },
  }
}
