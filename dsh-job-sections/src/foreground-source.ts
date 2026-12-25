/**
 * 「前台任务」活动的数据源：把未过滤的 roster、会话事件任务事实与定时器合成每个会话一份、
 * 身份稳定的活动项快照。
 *
 * 0.4 起前台 shell 调用登记为 `attached: true`，`job.list` 会把它们从 roster 里过滤掉（见
 * `job-registry-detach`）；所以前台候选行不能只看 roster：
 * - roster 里已有的行照旧使用（状态更鲜、还可能带 `stopping`）；
 * - 事实索引里判为前台、roster 里又没有的行，按 `job/registered` 的字段合成一条 `JobRowView`。
 *
 * 同理，会话本身也不能只从 `Object.keys(raw.rows)` 来：attached 任务不产生 roster 键，正在看
 * 的会话（`observe`）必须一直是事实索引的同步对象，否则连事件窗口都接不上。
 *
 * 三件事：
 * 1. 每个被观察会话按需接上事件窗口（`facts.sync`），事实到位后通知重算；
 * 2. 时间线全在纯函数 `projectForeground` 里，这里只负责「什么时候重算」——用**一个**定时器盯
 *    最早的门槛到期；
 * 3. 每个会话的活动项按 `(上游快照引用, 版本号)` 缓存，同一版本内返回同一个数组（React 的
 *    `useSyncExternalStore` 要求）。
 */

import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { SessionPanelActivityItem } from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ForegroundItemOptions } from './activity-items.ts'
import { foregroundItemOf } from './activity-items.ts'
import { FOREGROUND_SHOW_AFTER_MS } from './constants.ts'
import type { JobFact } from './facts.ts'
import type { FactsHub } from './facts-index.ts'
import type { ForegroundClock } from './foreground.ts'
import { projectForeground } from './foreground.ts'
import type { JobRowView, JobsSourceFace, RosterSnapshot } from './types.ts'

/** 未过滤的 roster 读取面（包装共享源之前抓下来的原方法）。 */
export type RawRoster = JobsSourceFace<RosterSnapshot>

/** 前台任务源的可注入项。 */
export interface ForegroundSourceOptions {
  /** 未过滤的 roster。 */
  readonly raw: RawRoster
  /** 任务事实中心。 */
  readonly facts: FactsHub
  /**
   * 替读者停掉一条任务。
   * @param sessionId - 任务所属会话（roster 的键，类型上就是会话 id）。
   * @param jobId - 任务 id。
   * @returns 宿主是否收下了这次停止。
   */
  readonly killJob: (sessionId: string, jobId: string) => Promise<boolean>
  /** 读当前时刻；测试可注入假时钟。 */
  readonly now?: () => number
  /** 排一次性定时器；测试可注入假定时器。 */
  readonly schedule?: (callback: () => void, delayMs: number) => () => void
}

/** 前台任务活动的数据源：每个会话一份活动项快照。 */
export interface ForegroundSource {
  /**
   * 读一个会话的活动项快照源（同一会话反复取到同一个对象）。
   * @param sessionId - 会话 id。
   * @returns 交给 `sessionPanelActivities.register({ observe })` 的快照源。
   */
  observe(sessionId: SessionId): ObservableSnapshot<readonly SessionPanelActivityItem[]>
  /** 退订上游、清定时器。 */
  dispose(): void
}

/** 没有前台任务的会话：空数组必须是同一个对象，否则 React 每帧都会重渲染。 */
const NO_ITEMS: readonly SessionPanelActivityItem[] = []

/**
 * 把一条任务事实合成一条前台候选行（attached 任务在 roster 里没有行）。
 *
 * `startedAt` / `kind` / `label` 来自 `job/registered`；`status` 与终态字段来自 `job/settled`，
 * 还没 settle 就是 `running`。合成行没有 `output` 坐标——那只有观测流知道，而点击展开本来
 * 就由活动项的状态决定、输出走 `jobs.observe` 的公开 follow 流（该流不按 attached 过滤）。
 * @param fact - 一条会话事件事实。
 * @returns roster 形状的一行。
 */
function rowOfFact(fact: JobFact): JobRowView {
  const settled = fact.settled
  return {
    id: fact.id,
    status: settled?.status ?? 'running',
    ...fact.kind === undefined ? {} : { kind: fact.kind },
    ...fact.label === undefined ? {} : { label: fact.label },
    ...fact.startedAt === undefined ? {} : { startedAt: fact.startedAt },
    ...settled === undefined ? {} : {
      finishedAt: settled.finishedAt,
      ...settled.detail === undefined ? {} : { detail: settled.detail },
      ...settled.exitCode === undefined ? {} : { exitCode: settled.exitCode },
    },
  }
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
 * 建一份前台任务活动的数据源。
 * @param options - 未过滤的 roster、事实中心、停止入口与可注入的时钟 / 定时器。
 * @returns 数据源与卸载函数。
 */
export function createForegroundSource(options: ForegroundSourceOptions): ForegroundSource {
  const now = options.now ?? (() => Date.now())
  const schedule = options.schedule ?? defaultSchedule
  /** 会话 → 行 id → 时间账。 */
  const clocks = new Map<string, Map<string, ForegroundClock>>()
  /** 会话 → 对外交付的快照源（同一会话身份稳定）。 */
  const sources = new Map<string, ObservableSnapshot<readonly SessionPanelActivityItem[]>>()
  /** 被观察的会话：roster 里没有键（attached 前台任务被过滤）时也要接上事件窗口。 */
  const watched = new Set<string>()
  const listeners = new Set<() => void>()
  let revision = 0
  let cache: {
    readonly raw: RosterSnapshot
    readonly revision: number
    readonly bySession: Map<string, readonly SessionPanelActivityItem[]>
  } | undefined
  let cancelTimer: (() => void) | undefined
  let stopRaw: (() => void) | undefined
  let stopFacts: (() => void) | undefined
  let disposed = false

  /** 盯最早的门槛到期；没有待办就不留定时器。 */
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

  /** 收一份会话的停止入口，交给活动项工厂。 */
  function itemOptionsOf(sessionId: string): ForegroundItemOptions {
    return { killJob: jobId => options.killJob(sessionId, jobId) }
  }

  /** 重算所有会话的活动项（带同版本缓存）。 */
  function read(): Map<string, readonly SessionPanelActivityItem[]> {
    const raw = options.raw.getSnapshot()
    if (cache !== undefined && cache.raw === raw && cache.revision === revision) return cache.bySession
    // attached 前台任务不产生 roster 键，被观察的会话本身是另一份候选来源。
    const sessions = new Set(Object.keys(raw.rows))
    for (const sessionId of watched) sessions.add(sessionId)
    const sessionIds = [...sessions]
    options.facts.sync(sessionIds)
    const bySession = new Map<string, readonly SessionPanelActivityItem[]>()
    let nextDeadline: number | undefined
    for (const sessionId of sessionIds) {
      const sessionFacts = options.facts.factsOf(sessionId)
      const rosterRows = raw.rows[sessionId] ?? []
      // roster 行优先（状态更鲜）；没有 roster 行的前台事实按登记字段补成候选行。
      const rows: JobRowView[] = [...rosterRows]
      if (sessionFacts !== undefined) {
        const inRoster = new Set(rosterRows.map(row => String(row.id)))
        for (const fact of sessionFacts.list()) {
          if (inRoster.has(fact.id)) continue
          if (sessionFacts.classify(fact.id) !== 'foreground') continue
          rows.push(rowOfFact(fact))
        }
      }
      const projection = projectForeground({
        rows,
        clocks: clocksOf(sessionId),
        classOf: id => sessionFacts?.classify(id) ?? 'pending',
        now: now(),
        showAfterMs: FOREGROUND_SHOW_AFTER_MS,
      })
      clocks.set(sessionId, projection.clocks)
      if (projection.rows.length > 0) {
        const items = itemOptionsOf(sessionId)
        bySession.set(sessionId, projection.rows.map(row => foregroundItemOf(row, items)))
      }
      if (projection.nextDeadline !== undefined
        && (nextDeadline === undefined || projection.nextDeadline < nextDeadline)) {
        nextDeadline = projection.nextDeadline
      }
    }
    arm(nextDeadline)
    cache = { raw, revision, bySession }
    return bySession
  }

  /** 上游或事实变了：版本 +1、预读一次、再通知。 */
  function notify(): void {
    if (disposed) return
    revision += 1
    read()
    for (const listener of [...listeners]) listener()
  }

  /** 读一个会话的当前活动项（订阅开启后才重算，没订阅时返回空表）。 */
  function itemsOf(sessionId: string): readonly SessionPanelActivityItem[] {
    if (disposed) return NO_ITEMS
    return read().get(sessionId) ?? NO_ITEMS
  }

  /** 订阅变化；第一个订阅者接上上游与事实，最后一个走掉就全断开。 */
  function subscribe(listener: () => void): () => void {
    if (disposed) return () => {}
    listeners.add(listener)
    if (listeners.size === 1) {
      revision += 1
      stopRaw = options.raw.subscribe(notify)
      stopFacts = options.facts.subscribe(notify)
      // 首次订阅就把事实订阅接上、把门槛计时起算：不等读者第一次读快照。
      read()
    }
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
  }

  return {
    observe(sessionId) {
      const key = String(sessionId)
      if (!watched.has(key)) {
        watched.add(key)
        revision += 1
        cache = undefined
      }
      let source = sources.get(key)
      if (source === undefined) {
        source = {
          getSnapshot: () => itemsOf(key),
          subscribe: listener => subscribe(listener),
        }
        sources.set(key, source)
      }
      return source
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
      sources.clear()
      watched.clear()
      clocks.clear()
      cache = undefined
    },
  }
}
