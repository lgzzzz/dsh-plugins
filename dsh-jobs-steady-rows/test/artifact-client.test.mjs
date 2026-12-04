/**
 * 产物装配：把 `lib/client.js` 当成浏览器里的独立 bundle 加载，验证模块 id / 插件名 / 服务依赖，
 * 并在替身上跑一遍「装事实中心 → 后台过滤 → 延后注册前台分区 → 卸载复原」。
 *
 * 这一层测的是**构建产物**：TS 擦除、JSX 编译、打包边界、`window.__ModuleLoader__` 外壳是否都对。
 * 运行：`node test/artifact-client.test.mjs`（或 `npm test` 跑全部）。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, checkTrue, fakeDocument, fakeFrames, finish, pluginRoot } from './helpers.mjs'

/** 载入产物并返回它的注册记录与插件对象。 */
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
  const stub = (id) => {
    if (id === 'react') return { createElement: () => null, useSyncExternalStore: () => undefined }
    if (id === '@deepseek-ai/dsh-client-store') {
      return {
        defineStore: spec => ({
          spec,
          create: () => ({ getSnapshot: () => spec.init(), subscribe: () => () => {}, actions: {}, store: {} }),
        }),
      }
    }
    throw new Error(`产物要求了未声明的外部模块：${id}`)
  }
  return { registration, api: registration.factory(stub) }
}

const row = (id, extra = {}) => ({
  id,
  status: 'running',
  kind: 'bash',
  label: `${id} 的命令`,
  startedAt: 0,
  output: { total: 0, earliest: 0 },
  ...extra,
})

/** 替身 client jobs 服务。 */
function fakeJobs(rows) {
  const listeners = new Set()
  const state = {
    snapshot: { rows, observed: {} },
    getSnapshot() { return state.snapshot },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    setRows(next) {
      state.snapshot = { rows: next, observed: {} }
      for (const listener of [...listeners]) listener()
    },
  }
  return {
    state,
    watchRows: () => () => {},
    observe: () => () => {},
    kill: async () => ({ ok: true }),
  }
}

/** 替身会话服务：一份事件窗口。 */
function fakeSessions() {
  const listeners = new Set()
  const window = { entries: [], revision: 0, change: { kind: 'append', entries: [] } }
  let seq = 0
  return {
    binding: () => ({ eventSource: {
      getSnapshot: () => window,
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    } }),
    /** 往窗口追加一条持久事件并通知。 */
    push(event) {
      seq += 1
      const entry = { type: 'event', event: { ...event, seq } }
      window.entries = [...window.entries, entry]
      window.revision += 1
      window.change = { kind: 'append', entries: [entry] }
      for (const listener of [...listeners]) listener()
    },
  }
}

/** 替身 slots：账本可注入，模拟上游分区出现 / 消失。 */
function fakeSlots() {
  const listeners = new Set()
  let entries = []
  const api = {
    entriesOfSlot: () => entries,
    subscribe: (key, listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    register(options, component) {
      const entry = { options, component }
      entries = [...entries, entry]
      for (const listener of [...listeners]) listener()
      return () => {
        entries = entries.filter(item => item !== entry)
        for (const listener of [...listeners]) listener()
      }
    },
    /** 测试驱动：放上 / 撤下上游「后台任务」那一项。 */
    setUpstream(entry) {
      entries = entries.filter(item => item.options?.id !== 'background-jobs')
      if (entry !== undefined) entries = [entry, ...entries]
      for (const listener of [...listeners]) listener()
    },
    /** 当前账本上本插件注册的项。 */
    ours: () => entries.filter(item => item.options?.id === 'foreground-jobs'),
  }
  return api
}

/** 假浏览器：帧队列与 MutationObserver 都记下来。 */
function installBrowser() {
  const frames = fakeFrames()
  const observers = []
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback
      this.disconnected = false
      observers.push(this)
    }

    observe() {}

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
    observers,
    uninstall() {
      delete globalThis.document
      delete globalThis.window
    },
  }
}

/** 最小 Client Context：`get`、`effect`，以及 `apply` 直接读的两个服务。 */
function fakeContext(services) {
  const cleanups = []
  return {
    cleanups,
    ctx: {
      get(name) { return services[name] },
      effect(execute) {
        const dispose = execute()
        cleanups.push(dispose)
        return dispose
      },
      slots: services.slots,
      locale: services.locale,
    },
  }
}

const { registration, api } = loadBundle()
check('模块 id 就是包名', registration.id, 'dsh-jobs-steady-rows')
check('导出的插件名与包名一致', api.name, 'dsh-jobs-steady-rows')
check('注册的服务依赖', api.inject, ['jobs', 'sessions', 'slots', 'locale'])

const jobs = fakeJobs({ s1: [row('fg'), row('bg')] })
const sessions = fakeSessions()
const slots = fakeSlots()
const locale = { register: () => () => {}, bind: () => key => key }
const browser = installBrowser()
const { ctx, cleanups } = fakeContext({ jobs, sessions, slots, locale })

// 让前台门槛可以「快进」：源码默认读 Date.now。
const realNow = Date.now
let fakeNow = 1_000
Date.now = () => fakeNow

api.apply(ctx)

// 面板挂载会订阅；这里手动订阅一次，让事实中心接上。
const stopPanel = jobs.state.subscribe(() => {})
check('分类之前：待定行都不出现', jobs.state.getSnapshot().rows.s1, undefined)
check('分类之前：前台分区还没注册（账本里没有上游那一项）', slots.ours().length, 0)
check('输出锚定装上了：建了一个 MutationObserver', browser.observers.length, 1)

// 上游分区出现 → 本插件注册自己的分区
slots.setUpstream({ options: { id: 'background-jobs' }, component: () => null })
check('上游出现后注册了前台分区', slots.ours().length, 1)
const registered = slots.ours()[0]?.options ?? {}
check('分区 id', registered.id, 'foreground-jobs')
check('分区顺序在后台任务之前', registered.order, 290)
check('分区复用上游的文案命名空间', registered.locale, 'job')
check('分区带自己的 store 座位', typeof registered.store, 'object')
check('分区标题走本插件字典', typeof registered.label, 'function')

// 分区挂载会订阅自己的源；这里手动订阅一次，让前台门槛从此刻起算。
const injected = slots.ours()[0].options.inject()
const stopForeground = injected.hooks.jobs.subscribe(() => {})

// 事件到达：前台行从共享 roster 消失，后台行留下
sessions.push({ type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{}' } })
sessions.push({ type: 'job/registered', data: { jobId: 'fg', kind: 'bash', label: 'fg 的命令', startedAt: 0, toolCall: { callId: 'c1' } } })
sessions.push({ type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: '{"run_in_background":true}' } })
sessions.push({ type: 'job/registered', data: { jobId: 'bg', kind: 'bash', label: 'bg 的命令', startedAt: 0, toolCall: { callId: 'c2' } } })
check('共享 roster 只留后台行', jobs.state.getSnapshot().rows.s1?.map(item => item.id), ['bg'])

// 前台分区拿到的是**未过滤**的源：快进过门槛后，前台行在它那里出现（否则就是自己把自己挡掉了）。
fakeNow += 2_000
sessions.push({ type: 'tool/call', data: { callId: 'c3', name: 'bash', arguments: '{}' } })
check('前台分区读到未过滤的 roster', injected.hooks.jobs.getSnapshot().rows.s1?.map(item => item.id), ['fg'])
stopForeground()
Date.now = realNow

// 卸载：复原共享源、撤销分区、断开锚定
for (const dispose of cleanups.reverse()) dispose()
checkTrue('卸载：共享源的 getSnapshot 复原', jobs.state.getSnapshot().rows.s1?.length === 2)
check('卸载：前台分区撤销', slots.ours().length, 0)
checkTrue('卸载：观察器断开', browser.observers[0]?.disconnected === true)
stopPanel()
browser.uninstall()
finish()
