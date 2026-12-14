/**
 * 共享 roster 的「后台专用」过滤：包一层 `ctx.jobs.state`，让上游「后台任务」活动只看见后台任务。
 *
 * 上游的前台 bash 调用为了「超时转后台」也会登记成 job，完成后又删掉；这些行不属于「后台任务」，
 * 已经挪到本插件自己报的「前台任务」活动。这里按事实索引分三态处理：
 *
 * - `background` → 放行（后台任务照常立即显示，没有门槛）；
 * - `foreground` → 挡掉；
 * - `pending`（事件还没到 / 调用在事件窗口之外）→ 先挡；等满 `CLASSIFY_GIVE_UP_MS` 仍判不出来就
 *   按后台放行。这样「后台任务只显示后台任务」是严格成立的，同时老任务不会永久消失。
 *
 * 包装必须守住的三条约束：同版本快照身份稳定、用 `subscribe` 扇出而不是替换对象、
 * 卸载时取回原方法（`WeakSet` 标记保证 HMR 重入不重复包装）。
 */

import type { FactsHub } from './facts-index.ts'
import type { JobRowView, JobsSourceFace, RosterSnapshot } from './types.ts'

/** 未过滤的 roster 读取面（包装之前抓下来的原方法）。 */
export type RawRoster = JobsSourceFace<RosterSnapshot>

/** 后台过滤的运行参数。 */
export interface BackgroundRosterOptions {
  /** 未过滤的 roster。 */
  readonly raw: RawRoster
  /** 任务事实中心。 */
  readonly facts: FactsHub
  /** 判不出来的行最多等多久再按后台放行（毫秒）。 */
  readonly giveUpMs: number
  /** 读当前时刻；测试可注入假时钟。 */
  readonly now?: () => number
  /** 排一次性定时器；测试可注入假定时器。 */
  readonly schedule?: (callback: () => void, delayMs: number) => () => void
}

/** 已经装过钩子的快照源：同一份源只包装一次。 */
const installed = new WeakSet<object>()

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
 * 给共享 roster 装上「只放行后台行」的过滤。
 * @param state - `ctx.jobs.state`（不替换对象，只覆盖它的两个方法）。
 * @param options - 事实中心、兜底时限与可注入的时钟 / 定时器。
 * @returns 卸载函数：复原原方法、退订、清定时器。
 */
export function installBackgroundRoster(
  state: JobsSourceFace,
  options: BackgroundRosterOptions,
): () => void {
  const marker = state as unknown as object
  if (installed.has(marker)) return () => {}
  installed.add(marker)

  const now = options.now ?? (() => Date.now())
  const schedule = options.schedule ?? defaultSchedule
  /** 待定行 → 本页第一次见到它的时刻。 */
  const pendingSince = new Map<string, number>()
  const listeners = new Set<() => void>()
  let revision = 0
  let cache: { readonly raw: RosterSnapshot; readonly revision: number; readonly out: RosterSnapshot } | undefined
  let cancelTimer: (() => void) | undefined
  let stopUpstream: (() => void) | undefined
  let stopFacts: (() => void) | undefined
  let disposed = false

  const originalGet = state.getSnapshot
  const originalSubscribe = state.subscribe

  /** 盯最早到期的待定行；没有待定行就不留定时器。 */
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

  /** 读一次上游快照并只留后台行（带同版本缓存）。 */
  function read(): RosterSnapshot {
    const raw = originalGet.call(state)
    if (cache !== undefined && cache.raw === raw && cache.revision === revision) return cache.out
    const sessions = Object.keys(raw.rows)
    options.facts.sync(sessions)
    const alive = new Set<string>()
    const rows: Record<string, readonly JobRowView[]> = {}
    let nextDeadline: number | undefined
    let filtered = false
    const moment = now()
    for (const sessionId of sessions) {
      const sessionFacts = options.facts.factsOf(sessionId)
      const list = raw.rows[sessionId] ?? []
      let kept: JobRowView[] | undefined
      for (let index = 0; index < list.length; index += 1) {
        const row = list[index]
        const id = String(row.id)
        alive.add(id)
        const cls = sessionFacts?.classify(id) ?? 'pending'
        if (cls === 'background') {
          pendingSince.delete(id)
          kept?.push(row)
          continue
        }
        if (cls === 'foreground') {
          pendingSince.delete(id)
          filtered = true
          if (kept === undefined) kept = list.slice(0, index)
          continue
        }
        // 待定：先挡，等满兜底时限再按后台放行。
        let since = pendingSince.get(id)
        if (since === undefined) {
          since = moment
          pendingSince.set(id, since)
        }
        const readyAt = since + options.giveUpMs
        if (moment >= readyAt) {
          kept?.push(row)
          continue
        }
        filtered = true
        if (kept === undefined) kept = list.slice(0, index)
        if (nextDeadline === undefined || readyAt < nextDeadline) nextDeadline = readyAt
      }
      if (kept === undefined) {
        rows[sessionId] = list
      } else if (kept.length > 0) {
        rows[sessionId] = kept
      }
    }
    for (const id of [...pendingSince.keys()]) {
      if (!alive.has(id)) pendingSince.delete(id)
    }
    arm(nextDeadline)
    if (!filtered) {
      cache = { raw, revision, out: raw }
      return raw
    }
    const out: RosterSnapshot = { rows, observed: raw.observed }
    cache = { raw, revision, out }
    return out
  }

  /** 上游变了：版本 +1、预读一次、再通知。 */
  function notify(): void {
    if (disposed) return
    revision += 1
    read()
    for (const listener of [...listeners]) listener()
  }

  function patchedGet(): RosterSnapshot {
    return disposed ? originalGet.call(state) : read()
  }

  function patchedSubscribe(listener: () => void): () => void {
    if (disposed) return originalSubscribe.call(state, listener)
    listeners.add(listener)
    stopUpstream ??= originalSubscribe.call(state, notify)
    // 分类是靠会话事件判出来的：事实一到就得重算，否则前台行会一直挂在「待定」里。
    stopFacts ??= options.facts.subscribe(notify)
    // 首次订阅先把事实订阅接上，免得第一帧把前台行当成「待定」放过去。
    if (listeners.size === 1) read()
    return () => {
      if (!listeners.delete(listener)) return
      if (listeners.size > 0) return
      stopUpstream?.()
      stopUpstream = undefined
      stopFacts?.()
      stopFacts = undefined
      cancelTimer?.()
      cancelTimer = undefined
    }
  }

  state.getSnapshot = patchedGet
  state.subscribe = patchedSubscribe

  return () => {
    if (disposed) return
    disposed = true
    cancelTimer?.()
    cancelTimer = undefined
    stopUpstream?.()
    stopUpstream = undefined
    stopFacts?.()
    stopFacts = undefined
    listeners.clear()
    pendingSince.clear()
    if (state.getSnapshot === patchedGet) state.getSnapshot = originalGet
    if (state.subscribe === patchedSubscribe) state.subscribe = originalSubscribe
    installed.delete(marker)
  }
}
