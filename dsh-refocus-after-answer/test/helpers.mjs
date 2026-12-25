/**
 * 行为测试的共享装置：断言与失败计数、假待答交互表、假会话 / 假输入面 / 假宿主与
 * 把 `src/client.ts` 装进假 Cordis 上下文的 harness。依赖 Node 22+ 的 Type Stripping
 * 直接 import `.ts`。
 */
import { apply as applyPlugin } from '../src/client.ts'

let failures = 0

/** 已失败的断言数，供测试文件自行判断。 */
export function failureCount() {
  return failures
}

export function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  const ok = a === e
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${e},实得 ${a}`}`)
}

export function checkTrue(label, actual) {
  const ok = actual === true
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 true,实得 ${JSON.stringify(actual)}`}`)
}

/** 打印本文件的结论并设置退出码。每个测试文件末尾调用一次。 */
export function finish() {
  console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
  process.exitCode = failures === 0 ? 0 : 1
}

/** 收集 console.warn 的文本（期间替换实现，不打印原文）。 */
export function captureWarnings(run) {
  const warnings = []
  const original = console.warn
  console.warn = (...args) => warnings.push(args.map(String).join(' '))
  try {
    run()
  } finally {
    console.warn = original
  }
  return warnings
}

/**
 * 待答交互表：`[[会话 id, { key, kind }]]`。
 * @param entries - 会话 id 与该会话当前最高优先级的请求。
 */
export function pendingTable(entries = []) {
  return new Map(entries)
}

/** 一条待答请求（与发布方给出的公开面同形：只需要 key 与 kind）。 */
export function request(key, kind) {
  return { key, kind }
}

/** 一个记录 focus 调用的输入面。 */
export function fakeComposer() {
  return {
    focusCount: 0,
    focus() {
      this.focusCount += 1
    },
  }
}

/**
 * 假 `conversation` 服务：`input.for(scoped)` 返回给定输入面（或按 `for` 注入行为）。
 * @param options - `facade` 是 `for()` 的返回；`throws` 为真时 `for()` 抛错。
 */
export function fakeConversation({ facade, throws = false } = {}) {
  return {
    input: {
      forCalls: 0,
      for() {
        this.forCalls += 1
        if (throws) throw new Error('session generation changed')
        return facade
      },
    },
  }
}

/** 假会话作用域上下文：只有 `conversation` 一项本插件会读。 */
export function fakeScopedContext({ conversation } = {}) {
  return {
    get: (name) => (name === 'conversation' ? conversation : undefined),
  }
}

/**
 * 假 `sessions` 服务：`scope(id)` 按 `scopes` 表返回作用域上下文，未登记的会话返回 undefined。
 * @param options - `scopes` 是 `会话 id → 作用域上下文`。
 */
export function fakeSessions({ scopes = {} } = {}) {
  return {
    scopeCalls: [],
    scope(id) {
      this.scopeCalls.push(id)
      return scopes[id]
    },
  }
}

/**
 * 假 `uiSession` 服务：只发布本插件订阅的待答交互表。
 * @param options - `snapshot` 是装上那一刻在等答的请求。
 */
export function fakeUiSession({ snapshot = new Map() } = {}) {
  const listeners = new Set()
  const source = {
    snapshot,
    getSnapshot() {
      return source.snapshot
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  return {
    pendingInteractions: source,
    /** 发布一份新快照并通知订阅者（与上游 `publishPendingInteractions` 同形）。 */
    publish(next) {
      source.snapshot = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}

/** 假根上下文：服务既是 `get(name)` 的读数，也直接挂在上下文上（本插件读 `ctx.uiSession`）。 */
export class FakeCtx {
  constructor(services) {
    this.services = services
    this.effects = []
    for (const [key, value] of Object.entries(services)) this[key] = value
  }
  get(name) {
    return this.services[name]
  }
  effect(execute, label) {
    const dispose = execute()
    this.effects.push({ label, dispose })
    return { dispose }
  }
  /** 卸载全部 effect（模拟插件被停用）。 */
  disposeAll() {
    for (const entry of this.effects) {
      if (typeof entry.dispose === 'function') entry.dispose()
    }
  }
}

/**
 * 装配一个完整场景：假会话目录 + 假待答交互表 + 装上插件。
 * @param options - `scopes` 会话作用域表；`snapshot` 装上时在等答的请求。
 */
export function harness({ scopes = {}, snapshot = new Map() } = {}) {
  const sessions = fakeSessions({ scopes })
  const uiSession = fakeUiSession({ snapshot })
  const ctx = new FakeCtx({ sessions, uiSession })
  const warnings = captureWarnings(() => applyPlugin(ctx))
  return { ctx, sessions, uiSession, warnings }
}

/** 一个会话作用域：`conversation` 服务的 `for()` 给出给定输入面。 */
export function scopeWith(facade, options = {}) {
  return fakeScopedContext({ conversation: fakeConversation({ facade, ...options }) })
}

export { applyPlugin }
