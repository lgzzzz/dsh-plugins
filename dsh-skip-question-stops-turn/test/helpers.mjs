/**
 * 行为测试的共享装置：假 ctx（`on` / `agents` / `logger`）、假 Agent，以及按事件名取
 * 监听器的 harness。插件只依赖 `ctx.on`、`ctx.agents.get` 与 `ctx.logger`，假 ctx 只
 * 实现这三样。
 *
 * 事件按真实会话事件的形状构造：`tool/call` 带工具名，`tool/result` 只带
 * `message.source.callId`（工具名不在结果里，归属靠调用记录）。
 *
 * 依赖 Node 22+ 的 Type Stripping 直接 import `.ts`。
 */
import { apply } from '../index.ts'

/**
 * 装配一个假 ctx 并调用插件的 apply。
 * @returns 捕获到的监听器、告警与给会话放假 Agent 的方法。
 */
export function createHarness() {
  /** 事件名 → { callback, options }（本插件每个事件只注册一次）。 */
  const listeners = new Map()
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

/** 造一条 `tool/call` 事件。 */
export function call(callId, toolName = 'ask_user_question') {
  return { type: 'tool/call', data: { turn: 1, step: 1, callId, name: toolName, arguments: '{}' } }
}

/** 造一条成功结果的 `tool/result` 事件。 */
export function result(callId, payload) {
  return {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId },
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      },
    },
  }
}

/** 造一条失败结果的 `tool/result` 事件。 */
export function failure(callId, code, errorName = 'UserQuestionError') {
  return {
    type: 'tool/result',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        source: { kind: 'tool', callId },
        content: [{ type: 'text', text: 'Error: ask_user_question failed' }],
        isError: true,
      },
      error: { name: errorName, code },
    },
  }
}

/** 造一批答案：空数组一条即「跳过」，有 selected 或 custom 即「作答」。 */
export function answers(...items) {
  return { answers: items }
}

/** 造一条跳过的答案项。 */
export function skipped(id = 'q1') {
  return { id, selected: [] }
}

/** 造一条作答的答案项。 */
export function answered(id = 'q1', selected = ['继续'], custom) {
  return { id, selected, ...custom === undefined ? {} : { custom } }
}

/** 造一条 `user-question-reply` 消息（定时提问的迟到答案）。 */
export function reply(items, callId = 'c1') {
  return {
    type: 'user/message',
    data: {
      id: 'm1',
      role: 'user',
      source: { kind: 'user-question-reply', callId, outcome: 'answered' },
      content: [{
        type: 'text',
        text: JSON.stringify({ kind: 'answer_to_pending_question', tool: 'ask_user_question', callId, questions: [], answers: items }),
      }],
    },
  }
}

/** 造一条 `turn/end` 事件。 */
export function turnEnd() {
  return { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
}

/** 让排队的微任务跑完。 */
export function flushMicrotasks() {
  return new Promise(resolve => { setTimeout(resolve, 0) })
}
