/**
 * 「前台任务」活动的数据源：把**未过滤**的 roster、任务事实索引与定时器合成每个会话一份、
 * 身份稳定的活动项快照。
 *
 * 为什么读未过滤的 roster：本插件在共享源（`ctx.jobs.state`）外面包了一层「只放行后台行」的过滤，
 * 前台行只能在包装之前的那两个原方法上读。插件安装时先把原方法绑定抓下来，这里一直用它们。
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
import type { FactsHub } from './facts-index.ts'
import type { ForegroundClock } from './foreground.ts'
import { projectForeground } from './foreground.ts'
import type { JobsSourceFace, RosterSnapshot } from './types.ts'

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
    const sessions = Object.keys(raw.rows)
    options.facts.sync(sessions)
    const bySession = new Map<string, readonly SessionPanelActivityItem[]>()
    let nextDeadline: number | undefined
    for (const sessionId of sessions) {
      const sessionFacts = options.facts.factsOf(sessionId)
      const projection = projectForeground({
        rows: raw.rows[sessionId] ?? [],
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
      clocks.clear()
      cache = undefined
    },
  }
}
