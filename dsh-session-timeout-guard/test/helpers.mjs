/**
 * 行为测试的共享装置：断言与失败计数、可控的假会话控制器、把 `src/client.ts`
 * 装进假 Cordis 上下文的 harness。依赖 Node 22+ 的 Type Stripping 直接 import `.ts`。
 */
import { install as installPlugin } from '../src/client.ts'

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

/** 一个可手动结算的 Promise。 */
export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** 假 `sessions` 服务：`create()` 记一次调用，返回由测试逐个结算的 Promise。 */
export function fakeSessions() {
  const pending = []
  return {
    created: [],
    pending,
    create(...args) {
      this.created.push(args)
      const slot = deferred()
      pending.push(slot)
      return slot.promise
    },
  }
}

/**
 * 假根上下文：`get(name)` 从服务表读数，`inject()` 立刻用作用域回调装一遍，
 * `effect()` 记住清理函数并在 `disposeAll()` 时执行（模拟插件停用）。
 */
export class FakeCtx {
  constructor(services) {
    this.services = services
    this.effects = []
    this.injected = []
  }

  get(name) {
    return this.services[name]
  }

  inject(deps, callback) {
    const scope = {
      get: (name) => this.get(name),
      effect: (execute, label) => this.effect(execute, label),
    }
    this.injected.push({ deps, scope })
    callback(scope)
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
 * 装配一个完整场景：假会话控制器 + 装上插件。
 * @param options - `sessions` 传入替身；`locale` 传入假 locale 服务。
 */
export function harness({ sessions = fakeSessions(), locale } = {}) {
  const services = { sessions }
  if (locale !== undefined) services.locale = locale
  const ctx = new FakeCtx(services)
  const warnings = captureWarnings(() => installPlugin(ctx, 20))
  return { ctx, sessions, warnings }
}

export { installPlugin }
