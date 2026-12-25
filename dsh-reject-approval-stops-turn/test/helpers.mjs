/**
 * 行为测试的共享装置：假 ctx（`on` / `agents` / `logger`）、假 Agent，以及按事件名取监听器的
 * harness。插件只依赖 `ctx.on`、`ctx.agents.get` 与 `ctx.logger`，假 ctx 只实现这三样。
 *
 * 依赖 Node 22+ 的 Type Stripping 直接 import `.ts`。
 */
import { apply } from '../index.ts'

/**
 * 装配一个假 ctx 并调用插件的 apply。
 * @returns 捕获到的监听器、cancel 记录、告警与给会话放假 Agent 的方法。
 */
export function createHarness() {
  /** 事件名 → { callback, options }（本插件每个事件只注册一次）。 */
  const listeners = new Map()
  /** 所有假 Agent，按创建顺序。 */
  const agents = []
  /** cancel 之外想观察的告警文本。 */
  const warnings = []
  /** 会话 → 假 Agent。 */
  const bySession = new Map()

  const ctx = {
    logger: {
      warn(message) {
        warnings.push(String(message))
      },
    },
    on(eventName, callback, options) {
      listeners.set(eventName, { callback, options })
      return () => true
    },
    agents: {
      get(sessionId) {
        return bySession.get(sessionId)
      },
    },
  }

  apply(ctx)

  return {
    listeners,
    warnings,
    /**
     * 给一个会话放一个记录 cancel 调用的假 Agent。
     * @param sessionId - 会话标识。
     * @returns 记录 `calls` 的假 Agent。
     */
    agent(sessionId) {
      const record = {
        id: sessionId,
        calls: [],
        cancel(cause, options) {
          record.calls.push({ cause, options })
        },
      }
      bySession.set(sessionId, record)
      agents.push(record)
      return record
    },
    /**
     * 取某个事件的监听器注册。
     * @param eventName - 事件名。
     * @returns 该事件的 { callback, options }。
     */
    listener(eventName) {
      const entry = listeners.get(eventName)
      if (entry === undefined) throw new Error(`no listener for "${eventName}"`)
      return entry
    },
  }
}

/** 造一条 `approval/decided` 事件。 */
export function decided(outcome) {
  return { type: 'approval/decided', data: { id: 'req-1', outcome } }
}

/** 造一条 `turn/end` 事件。 */
export function turnEnd() {
  return { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
}

/** 让排队的微任务跑完。 */
export function flushMicrotasks() {
  return new Promise(resolve => { setTimeout(resolve, 0) })
}
