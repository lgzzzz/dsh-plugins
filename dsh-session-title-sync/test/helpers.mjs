/**
 * 测试共用的小工具：假 Session、假定时器、事件构造与 deferred。
 * 不包含测试用例，不会被 run-all.mjs 的 `*.test.mjs` 匹配到。
 */

/** 让已排队的 promise 续作与 setImmediate 回调有机会运行。 */
export const tick = () => new Promise(resolve => setImmediate(resolve))

/** 清空若干轮微任务队列。 */
export async function flush() {
  await tick()
  await tick()
}

/** 一个 text 内容块。 */
export function textBlock(text) {
  return { type: 'text', text }
}

/** 一条 user/message 事件；source 可传 kind 字符串或完整对象。 */
export function userMessageEvent(seq, { source = 'agent-message', text = 'Fix the failing tests', content } = {}) {
  return {
    type: 'user/message',
    seq,
    data: {
      role: 'user',
      source: typeof source === 'string' ? { kind: source } : source,
      content: content ?? [textBlock(text)],
    },
  }
}

/** 一条 request/header 事件（sync 通过 session.requestHeader() 取路由）。 */
export function requestHeaderEvent(seq, headerConfig = { provider: 'main-provider', model: 'main-model' }) {
  return {
    type: 'request/header',
    seq,
    data: { header: { config: headerConfig }, reason: 'initial' },
  }
}

/** 一个最新的标题快照（getTitle 的返回值）。 */
export function titleSnapshot(title, source, messageSeqs = [], eventSeq = 999, updatedAt = 0) {
  return { title, messageSeqs, source, eventSeq, updatedAt }
}

/** 一条 session/title 日志事件（用于准备初始历史或 latestTitleSnapshot 单测）。 */
export function titleEvent(seq, {
  title,
  source = { kind: 'user' },
  messageSeqs = [],
  time = seq * 1000,
} = {}) {
  return { type: 'session/title', seq, time, data: { title, messageSeqs, source } }
}

/** 一条 ignorable 的 plugin record 事件（pin marker 等）。 */
export function pluginRecordEvent(type, seq, data, { ignorable = true, time = seq * 1000 } = {}) {
  return {
    type,
    seq,
    time,
    data,
    ...(ignorable ? { ignorable: true } : {}),
  }
}

/** 成功（stop）的标题模型响应。 */
export function okResponse(title = 'Fix failing tests') {
  return {
    blocks: [textBlock(title)],
    finish: { kind: 'stop' },
    model: { provider: 'aux-provider', model: 'aux-model' },
  }
}

/** 一个可以从外部 resolve/reject 的 promise。 */
export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * 假 SessionPersistence：记录 open(id, 'write') / read / append / flush / close。
 * `fail` 里的错误会在对应操作抛出，用来测 writer 的 finally close 与错误传播。
 */
export function createFakePersistence({ events = [], fail = {} } = {}) {
  const calls = []
  const stored = [...events]
  let closed = 0
  const persistence = {
    calls,
    stored,
    get closeCount() {
      return closed
    },
    async open(id, access) {
      calls.push({ type: 'open', id, access })
      if (fail.open !== undefined) throw fail.open
      return {
        id,
        access,
        async read() {
          calls.push({ type: 'read' })
          if (fail.read !== undefined) throw fail.read
          return { events: [...stored] }
        },
        async append(batch) {
          calls.push({ type: 'append', events: batch })
          if (fail.append !== undefined) throw fail.append
          stored.push(...batch)
        },
        async flush() {
          calls.push({ type: 'flush' })
          if (fail.flush !== undefined) throw fail.flush
        },
        async close() {
          calls.push({ type: 'close' })
          closed += 1
        },
      }
    },
  }
  return persistence
}

/**
 * 假 Session：events / appended / title 快照与真实 Session 的可见行为一致。
 * append 会同步触发 dispatch（模拟 session/event 的同步发布），
 * 这样 sync 的 selfWriting 防自触发路径也能被测试到。
 */
export function makeSession(id, options = {}) {
  const events = [...(options.events ?? [])]
  const session = {
    id,
    header: { id, origin: options.origin ?? 'subagent' },
    inheritedEventCount: options.inheritedEventCount ?? 0,
    events,
    appended: [],
    reads: 0,
    live: options.live ?? true,
    headerConfig: options.headerConfig === undefined
      ? { provider: 'main-provider', model: 'main-model' }
      : options.headerConfig,
    title: options.title,
    nextSeq: events.reduce((max, event) => Math.max(max, event.seq), -1) + 1,
    /** 与真实 Session.seq 一致：下一个可 append 的 seq。 */
    get seq() {
      return session.nextSeq
    },
    dispatch: undefined,
    async readEvents() {
      session.reads += 1
      return [...session.events]
    },
    append(type, data) {
      const event = { type, seq: session.nextSeq++, time: Date.now(), data }
      session.events.push(event)
      session.appended.push(event)
      if (type === 'session/title') {
        session.title = { ...data, eventSeq: event.seq, updatedAt: event.time }
      }
      session.dispatch?.(event)
      return event
    },
    requestHeader() {
      return session.headerConfig == null ? undefined : { config: session.headerConfig }
    },
    /** 写入日志但不触发事件（用于准备初始历史）。 */
    record(event) {
      session.events.push(event)
      session.nextSeq = Math.max(session.nextSeq, event.seq + 1)
      return event
    },
  }
  return session
}

/** 手动推进的假定时器：setTimeout 只登记，runAll 才同步回调并等 promise 续作。 */
export function createFakeTimers() {
  let nextId = 1
  const pending = new Map()
  const delays = []
  return {
    delays,
    setTimeout(callback, ms) {
      const id = nextId++
      pending.set(id, { callback, ms })
      delays.push(ms)
      return id
    },
    clearTimeout(handle) {
      pending.delete(handle)
    },
    get size() {
      return pending.size
    },
    async runAll() {
      const entries = [...pending.entries()]
      pending.clear()
      for (const [, entry] of entries) entry.callback()
      await flush()
    },
  }
}
