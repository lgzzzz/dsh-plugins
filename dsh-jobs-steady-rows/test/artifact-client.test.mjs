/**
 * 产物装配：把 `lib/client.js` 当成浏览器里的独立 bundle 加载，验证模块 id / 插件名 / 注册的
 * 服务依赖，并在替身 window 上跑一遍「装上 3 秒门与输出锚定 → 卸载复原」。
 *
 * 这一层测的是**构建产物**：TS 擦除、打包边界、`window.__ModuleLoader__` 外壳是否都对。
 * 运行：`node test/artifact-client.test.mjs`（或 `pnpm test` 跑全部）。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, checkTrue, fakeDocument, fakeFrames, finish, pluginRoot } from './helpers.mjs'

/** 载入产物并返回它的注册记录。 */
function loadBundle() {
  let registration = null
  globalThis.window = {
    __ModuleLoader__: {
      load: (value) => { registration = value },
    },
  }
  try {
    // eslint-disable-next-line no-eval
    ;(0, eval)(readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8'))
  } finally {
    delete globalThis.window
  }
  if (registration === null) throw new Error('bundle 没有注册到 __ModuleLoader__')
  return registration
}

/** 上游快照源替身：一份运行中的行，读两次都返回同一个对象。 */
function fakeJobsState() {
  const listeners = new Set()
  const state = {
    snapshot: { rows: { s1: [{ id: 'a', status: 'running' }] }, observed: {} },
    getSnapshot() { return state.snapshot },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return state
}

/** 假浏览器：帧队列与 MutationObserver 都记下来，供断言。 */
function installBrowser() {
  const frames = fakeFrames()
  const observers = []
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.disconnected = false
      observers.push(this)
    }

    observe(target, options) {
      this.observed = { target, options }
    }

    disconnect() {
      this.disconnected = true
    }
  }
  globalThis.document = fakeDocument({})
  globalThis.window = {
    MutationObserver: FakeMutationObserver,
    requestAnimationFrame: callback => frames.requestFrame(callback),
    cancelAnimationFrame: handle => frames.cancelFrame(handle),
  }
  return {
    frames,
    observers,
    uninstall() {
      delete globalThis.document
      delete globalThis.window
    },
  }
}

/** 最小 Client Context：只提供 `get` / `effect`。 */
function fakeContext(state) {
  const cleanups = []
  return {
    cleanups,
    ctx: {
      get(name) {
        return name === 'jobs' ? { state } : undefined
      },
      effect(execute) {
        const dispose = execute()
        cleanups.push(dispose)
        return dispose
      },
    },
  }
}

const registration = loadBundle()
const api = registration.factory((id) => {
  throw new Error(`产物要求了未声明的外部模块：${id}`)
})

check('模块 id 就是包名', registration.id, 'dsh-jobs-steady-rows')
check('导出的插件名与包名一致', api.name, 'dsh-jobs-steady-rows')
check('注册的服务依赖只有 jobs', api.inject, ['jobs'])

const state = fakeJobsState()
const originalGet = state.getSnapshot
const originalSubscribe = state.subscribe
const { ctx, cleanups } = fakeContext(state)
const browser = installBrowser()

api.apply(ctx)
check('3 秒门装上了：运行中的行被挡住', state.getSnapshot().rows.s1, undefined)
checkTrue('3 秒门装上了：getSnapshot 已换成包装实现', state.getSnapshot !== originalGet)
check('输出锚定装上了：建了一个 MutationObserver', browser.observers.length, 1)
checkTrue('输出锚定装上了：观察整页结构变化', browser.observers[0]?.observed?.options?.subtree === true)

for (const dispose of cleanups.reverse()) dispose()
checkTrue('卸载：getSnapshot 复原', state.getSnapshot === originalGet)
checkTrue('卸载：subscribe 复原', state.subscribe === originalSubscribe)
checkTrue('卸载：观察器断开', browser.observers[0]?.disconnected === true)

browser.uninstall()
finish()
