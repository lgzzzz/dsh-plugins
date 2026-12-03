/**
 * 3 秒门的数据层：包装上游 client jobs 服务的快照源，让「跑不满门槛的行」不进入面板视野。
 *
 * 上游分区与标题圆点读的是同一个 `ctx.jobs.state`（`{ getSnapshot, subscribe }`，按
 * `useSyncExternalStore` 的契约用）。不换对象、只覆盖这两个方法：任何已经拿到这个对象的
 * 消费者，读到的都是过滤后的快照。
 *
 * 三件必须做对的事：
 *
 * 1. **快照身份稳定**：同一个版本内多次 `getSnapshot()` 必须返回同一个对象，否则 React 会报
 *    「getSnapshot should be cached」，甚至反复重渲染。这里按 `(上游快照引用, 版本号)` 缓存；
 *    没有任何行被门住时直接返回上游对象本身，零分配。
 * 2. **要自己叫醒订阅者**：行到门槛的那一刻上游不会推新帧（roster 只在生命周期提交时推），
 *    所以只留一个定时器盯最早到期的行，到点把版本 +1 再通知一遍。
 * 3. **卸载即复原**：取回原方法、退订上游、清定时器；`WeakSet` 标记保证 HMR 重入不会重复包装。
 */

import { gateSnapshot } from './gate.ts'
import type { RosterSnapshot } from './gate.ts'

/** 上游 roster 快照源的形状：React 侧按 `useSyncExternalStore` 的契约读它。 */
export interface JobsStateFace<S extends RosterSnapshot = RosterSnapshot> {
  getSnapshot(): S
  subscribe(listener: () => void): () => void
}

/** 门控的运行参数。 */
export interface RosterGateOptions {
  /** 行要跑满多久才允许进入快照（毫秒）。 */
  readonly holdMs: number
  /** 读当前时刻；测试可注入假时钟。 */
  readonly now?: () => number
  /** 排一次性定时器，返回取消函数；测试可注入假定时器。 */
  readonly schedule?: (callback: () => void, delayMs: number) => () => void
}

/** 已经装过钩子的快照源：同一份源只包装一次。 */
const installed = new WeakSet<object>()

/**
 * 排一个一次性定时器。
 * @param callback - 到点执行的回调。
 * @param delayMs - 延迟毫秒，负数按 0 处理。
 * @returns 取消函数。
 */
function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, Math.max(0, delayMs))
  return () => { clearTimeout(timer) }
}

/**
 * 给一份 roster 快照源装上 3 秒门。
 * @param state - `ctx.jobs.state`（不替换对象，只覆盖它的两个方法）。
 * @param options - 门槛与可注入的时钟 / 定时器。
 * @returns 卸载函数：复原原方法、退订、清定时器。
 */
export function installRosterGate<S extends RosterSnapshot>(
  state: JobsStateFace<S>,
  options: RosterGateOptions,
): () => void {
  const marker = state as unknown as object
  if (installed.has(marker)) return () => {}
  installed.add(marker)

  const now = options.now ?? (() => Date.now())
  const schedule = options.schedule ?? defaultSchedule
  /** 行 id → 本页第一次见到它的时刻。 */
  const seen = new Map<string, number>()
  /** 本插件自己的订阅者。 */
  const listeners = new Set<() => void>()
  let revision = 0
  let cache: { readonly inner: S; readonly revision: number; readonly out: S } | undefined
  let cancelTimer: (() => void) | undefined
  let stopUpstream: (() => void) | undefined
  let disposed = false

  const originalGet = state.getSnapshot
  const originalSubscribe = state.subscribe

  /** 盯住最早到期的行；没有等到期的行就不留定时器。 */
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

  /** 读一次上游快照并过门（带同版本缓存）。 */
  function read(): S {
    const inner = originalGet.call(state)
    if (cache !== undefined && cache.inner === inner && cache.revision === revision) return cache.out
    const result = gateSnapshot(inner, seen, now(), options.holdMs)
    cache = { inner, revision, out: result.snapshot }
    arm(result.nextDeadline)
    return result.snapshot
  }

  /** 上游变了：版本 +1、预读一次（顺带重排定时器）、再通知。 */
  function notify(): void {
    if (disposed) return
    revision += 1
    read()
    for (const listener of [...listeners]) listener()
  }

  function patchedGet(): S {
    return disposed ? originalGet.call(state) : read()
  }

  function patchedSubscribe(listener: () => void): () => void {
    if (disposed) return originalSubscribe.call(state, listener)
    listeners.add(listener)
    stopUpstream ??= originalSubscribe.call(state, notify)
    return () => {
      if (!listeners.delete(listener)) return
      if (listeners.size > 0) return
      stopUpstream?.()
      stopUpstream = undefined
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
    listeners.clear()
    if (state.getSnapshot === patchedGet) state.getSnapshot = originalGet
    if (state.subscribe === patchedSubscribe) state.subscribe = originalSubscribe
    installed.delete(marker)
  }
}
