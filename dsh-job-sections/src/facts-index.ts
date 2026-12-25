/**
 * 把每条被观察会话的**事件窗口**接成一份可查询的任务事实索引。
 *
 * 上游的客户端会话服务给每个会话一份连续的事件窗口（`ctx.sessions.binding(id).eventSource`），
 * 里面除聊天事件外还有本插件要的持久事件：`tool/call`、`job/registered`、`job/settled` 与
 * `tool/result`。
 * 这里按窗口给出的增量（`change`）吃事件，而不是每次重扫整个窗口——助手流式输出每帧都在往窗口
 * 里追加条目，全量重扫会白烧 CPU。
 *
 * 三种增量：`append` 只吃新增条目；`prepend`（往回翻页）与 `replace`（窗口换了内容）重建；
 * 助手直播块（transient）与 `settle-assistant` 与任务无关，直接跳过。
 *
 * 会话绑定可能比活动晚到位，也可能在会话重开时被换掉：每次 `sync()` 都重新取一次，变了就重订。
 */

import { JobFacts } from './facts.ts'
import type { FactEvent } from './facts.ts'

/** 事件窗口里的一条：持久事件，或助手直播块（transient）。 */
export interface WindowEntry {
  readonly type: 'event' | 'transient'
  readonly event: FactEvent & { readonly seq?: number }
}

/** 窗口的自描述增量。 */
export type WindowChange =
  | { readonly kind: 'replace' | 'prepend' | 'append'; readonly entries: readonly WindowEntry[] }
  | { readonly kind: 'settle-assistant'; readonly attemptId?: unknown }

/** 一份会话事件窗口的快照。 */
export interface WindowSnapshot {
  readonly entries: readonly WindowEntry[]
  readonly revision: number
  readonly change: WindowChange
}

/** 上游 `SessionEventSource` 的最小形状。 */
export interface EventSourceFace {
  getSnapshot(): WindowSnapshot
  subscribe(listener: () => void): () => void
}

/** 上游 `SessionBinding` 里本插件读的那一项。 */
export interface SessionBindingFace {
  readonly eventSource?: EventSourceFace
}

/** 上游客户端会话服务里本插件用到的两个方法。 */
export interface SessionsFace {
  binding(id: string): SessionBindingFace | undefined
}

/** 一份事实索引的中心：按会话给事实，变化时通知。 */
export interface FactsHub {
  /**
   * 读一个会话的事实索引。
   * @param sessionId - 会话 id。
   * @returns 索引；还没接上这个会话时为 undefined。
   */
  factsOf(sessionId: string): JobFacts | undefined
  /** 全部会话的版本之和：任何一处变化都会让它变大。 */
  revision(): number
  /**
   * 订阅变化。
   * @param listener - 变化回调。
   * @returns 退订函数。
   */
  subscribe(listener: () => void): () => void
  /**
   * 确保这些会话的事实订阅在位（幂等）。
   * @param sessionIds - 需要跟踪的会话 id。
   */
  sync(sessionIds: readonly string[]): void
  /** 退订所有窗口并清空监听者。 */
  dispose(): void
}

/** 一条会话的跟踪记录。 */
interface Tracked {
  readonly facts: JobFacts
  /** 当前订阅的事件窗口（换绑时替换）。 */
  source?: EventSourceFace
  /** 退订函数。 */
  stop?: () => void
  /** 已经吃到的最新 seq；`prepend` / `replace` 后重建。 */
  lastSeq: number
}

/** 条目里的一条持久事件 seq。 */
function seqOf(entry: WindowEntry): number {
  return entry.type === 'event' ? entry.event.seq ?? -1 : -1
}

/**
 * 建一个事实索引中心。
 * @param sessions - 客户端会话服务（只用 `binding`）。
 * @param options - 失败回调（读事件出错时用；默认吞掉，不影响面板）。
 * @returns 事实索引中心。
 */
export function createFactsHub(sessions: SessionsFace, options: { onError?: (error: unknown) => void } = {}): FactsHub {
  const tracked = new Map<string, Tracked>()
  const listeners = new Set<() => void>()
  let revision = 0
  let disposed = false

  /** 通知所有订阅者。 */
  function notify(): void {
    if (disposed) return
    revision += 1
    for (const listener of [...listeners]) listener()
  }

  /** 重建一份索引：从窗口当前内容从头吃一遍。 */
  function rebuild(record: Tracked, window: WindowSnapshot): void {
    record.facts.reset()
    record.lastSeq = -1
    for (const entry of window.entries) {
      if (entry.type !== 'event') continue
      record.facts.accept(entry.event)
      record.lastSeq = Math.max(record.lastSeq, seqOf(entry))
    }
  }

  /** 吃一条窗口增量。 */
  function consume(record: Tracked, window: WindowSnapshot): boolean {
    const change = window.change
    if (change.kind === 'settle-assistant') return false
    if (change.kind !== 'append') {
      rebuild(record, window)
      return true
    }
    let changed = false
    for (const entry of change.entries) {
      if (entry.type !== 'event') continue
      const seq = seqOf(entry)
      if (seq <= record.lastSeq) continue
      record.lastSeq = seq
      if (record.facts.accept(entry.event)) changed = true
    }
    return changed
  }

  /** 给一个会话接上 / 换掉事件窗口订阅。 */
  function attach(sessionId: string, record: Tracked): void {
    const binding = sessions.binding(sessionId)
    const source = binding?.eventSource
    if (source === undefined) return
    if (record.source === source) return
    record.stop?.()
    record.source = source
    record.stop = source.subscribe(() => {
      if (disposed) return
      try {
        if (consume(record, source.getSnapshot())) notify()
      } catch (error: unknown) {
        options.onError?.(error)
      }
    })
    rebuild(record, source.getSnapshot())
  }

  return {
    factsOf(sessionId) {
      return tracked.get(sessionId)?.facts
    },
    revision() {
      let total = revision
      for (const record of tracked.values()) total += record.facts.revision()
      return total
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    sync(sessionIds) {
      if (disposed) return
      for (const sessionId of sessionIds) {
        let record = tracked.get(sessionId)
        if (record === undefined) {
          record = { facts: new JobFacts(), lastSeq: -1 }
          tracked.set(sessionId, record)
        }
        attach(sessionId, record)
      }
    },
    dispose() {
      disposed = true
      for (const record of tracked.values()) record.stop?.()
      tracked.clear()
      listeners.clear()
    },
  }
}
