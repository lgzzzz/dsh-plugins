/**
 * 产物装配：把 `lib/client.js` 当成浏览器里的独立 bundle 加载，验证模块 id / 插件名 / 服务依赖，
 * 并在替身上跑一遍「装事实中心 → 后台过滤 → 注册前台活动 → 卸载复原」。
 *
 * 这一层测的是**构建产物**：TS 擦除、打包边界、`window.__ModuleLoader__` 外壳是否都对。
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
  // 产物只允许请求宿主的共享模块：React 运行时与 primitives 的终端卡片。其余一律视为打包越界。
  const effects = []
  const externals = {
    'react': {
      useEffect: (effect) => { effects.push(effect) },
      useMemo: value => value(),
      useSyncExternalStore: () => undefined,
    },
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') },
    '@deepseek-ai/dsh-client-ui-primitives/client': { TerminalBlock: () => null },
  }
  const stub = (id) => {
    if (Object.hasOwn(externals, id)) return externals[id]
    throw new Error(`产物要求了未声明的外部模块：${id}`)
  }
  return { registration, api: registration.factory(stub), effects }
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
  const observedCalls = []
  return {
    state,
    watchRows: () => () => {},
    observe(sessionId, id) { observedCalls.push([String(sessionId), id]); return () => {} },
    kill: async () => ({ ok: true }),
    observedCalls,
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

/** 替身活动登记处：记下注册的活动，卸载时撤销。 */
function fakeActivities() {
  let registered = []
  return {
    register(activity) {
      registered = [...registered, activity]
      return () => { registered = registered.filter(item => item !== activity) }
    },
    /** 当前注册着的活动。 */
    all: () => registered,
  }
}

/** 替身槽位登记处：记下注册项（名 / key / locale / 注入面 / 组件）。 */
function fakeSlots() {
  let registered = []
  return {
    inject(name, execute) {
      return execute()
    },
    register(options, component) {
      const entry = { options, component }
      registered = [...registered, entry]
      return () => { registered = registered.filter(item => item !== entry) }
    },
    /** 当前注册着的条目。 */
    all: () => registered,
  }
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

/** 最小 Client Context：`get`、`effect`，以及 `apply` 直接读的几个服务。 */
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
      locale: services.locale,
      sessionPanelActivities: services.sessionPanelActivities,
      slots: services.slots,
    },
  }
}

const { registration, api, effects } = loadBundle()
check('模块 id 就是包名', registration.id, 'dsh-jobs-steady-rows')
check('导出的插件名与包名一致', api.name, 'dsh-jobs-steady-rows')
check('注册的服务依赖', api.inject, ['jobs', 'sessions', 'sessionPanelActivities', 'slots', 'locale'])

const jobs = fakeJobs({ s1: [row('fg'), row('bg')] })
const sessions = fakeSessions()
const activities = fakeActivities()
const slots = fakeSlots()
const locale = { register: () => () => {}, bind: () => key => key }
const browser = installBrowser()
const { ctx, cleanups } = fakeContext({ jobs, sessions, sessionPanelActivities: activities, slots, locale })

// 让前台门槛可以「快进」：源码默认读 Date.now。
const realNow = Date.now
let fakeNow = 1_000
Date.now = () => fakeNow

api.apply(ctx)

check('输出锚定装上了：建了一个 MutationObserver', browser.observers.length, 1)

// 活动已注册：id / 顺序 / 标题 / 不进口会话岛。
const activity = activities.all()[0] ?? {}
check('注册了一个活动', activities.all().length, 1)
check('活动 id', activity.id, 'foreground-jobs')
check('活动顺序在后台任务（300）之前', activity.order, 290)
check('活动标题走本插件字典', typeof activity.title, 'function')
checkTrue('活动不参与会话岛计数', activity.showOnIsland === false)
checkTrue('活动自带会话快照源', typeof activity.observe === 'function')

// 展开输出：内容槽按活动 id 取件，注入未过滤的 roster 与观测流开关。
check('注册了一个内容槽条目', slots.all().length, 1)
const content = slots.all()[0] ?? {}
check('内容槽的名字', content.options?.name, 'conversation.session.panel.activity.item.content')
check('内容槽的 key 就是活动 id', content.options?.key, 'foreground-jobs')
check('内容槽用本插件字典', content.options?.locale, 'foregroundJobs')
check('内容槽挂的是输出面板组件', typeof content.component, 'function')

// 面板挂载会订阅；这里手动订阅一次，让事实中心接上。
const stopPanel = jobs.state.subscribe(() => {})
// 面板挂上前台活动时也会订阅一次：门槛从那一刻起算，定时器也是这时才排的。
const stopForeground = activity.observe('s1').subscribe(() => {})

// 事件到达前：共享 roster 里的两条行都还没有分类，先都挡在新活动之外，也挡在后台那一栏之外。
check('分类之前：待定行都不出现', jobs.state.getSnapshot().rows.s1, undefined)
check('分类之前：前台活动是空的', activity.observe('s1').getSnapshot(), [])

// 事件到达：前台行从共享 roster 消失（后台那一栏看不到它），后台行留下
sessions.push({ type: 'tool/call', data: { callId: 'c1', name: 'bash', arguments: '{}' } })
sessions.push({ type: 'job/registered', data: { jobId: 'fg', kind: 'bash', label: 'fg 的命令', startedAt: 0, toolCall: { callId: 'c1' } } })
sessions.push({ type: 'tool/call', data: { callId: 'c2', name: 'bash', arguments: '{"run_in_background":true}' } })
sessions.push({ type: 'job/registered', data: { jobId: 'bg', kind: 'bash', label: 'bg 的命令', startedAt: 0, toolCall: { callId: 'c2' } } })
check('共享 roster 只留后台行', jobs.state.getSnapshot().rows.s1?.map(item => item.id), ['bg'])

// 前台活动拿到的是**未过滤**的 roster：快进过门槛后，前台行在它那里出现（否则就是自己把自己挡掉了）。
fakeNow += 2_000
sessions.push({ type: 'tool/call', data: { callId: 'c3', name: 'bash', arguments: '{}' } })
const foregroundItems = activity.observe('s1').getSnapshot()
check('前台活动读到未过滤的 roster', foregroundItems.map(item => item.id), ['fg'])
check('活动项是面板要的形状', foregroundItems[0] && { status: foregroundItems[0].status, text: foregroundItems[0].text }, { status: 'running', text: 'fg 的命令' })

// 前台任务结束：上游删行 + 终态事件 → 活动项立刻消失
jobs.state.setRows({ s1: [row('bg')] })
sessions.push({ type: 'job/settled', data: { jobId: 'fg', kind: 'bash', label: 'fg 的命令', startedAt: 0, toolCall: { callId: 'c1' }, finishedAt: 3_000, status: 'completed' } })
check('前台任务结束后从活动里消失', activity.observe('s1').getSnapshot(), [])
Date.now = realNow
stopForeground()

// 卸载：复原共享源、撤销活动、断开锚定
for (const dispose of cleanups.reverse()) dispose()
checkTrue('卸载：共享源的 getSnapshot 复原', jobs.state.getSnapshot().rows.s1?.length === 1)
check('卸载：活动撤销', activities.all().length, 0)
check('卸载：内容槽撤销', slots.all().length, 0)
checkTrue('卸载：观察器断开', browser.observers[0]?.disconnected === true)
stopPanel()
browser.uninstall()

// ===== 0.4 attached：job.list 的 roster 看不见前台任务，前台栏与展开输出仍应工作 =====

const attachedJobs = fakeJobs({})
const attachedSessions = fakeSessions()
const attachedActivities = fakeActivities()
const attachedSlots = fakeSlots()
const attachedBrowser = installBrowser()
const { ctx: attachedCtx, cleanups: attachedCleanups } = fakeContext({
  jobs: attachedJobs,
  sessions: attachedSessions,
  sessionPanelActivities: attachedActivities,
  slots: attachedSlots,
  locale,
})
fakeNow = 2_000
Date.now = () => fakeNow
api.apply(attachedCtx)

const attachedActivity = attachedActivities.all()[0] ?? {}
const attachedContent = attachedSlots.all()[0] ?? {}
const stopAttachedForeground = attachedActivity.observe('s1').subscribe(() => {})
check('attached：roster 没有任何会话键（job.list 过滤 attached）', attachedJobs.state.getSnapshot().rows, {})

attachedSessions.push({ type: 'tool/call', data: { callId: 'a1', name: 'bash', arguments: '{}' } })
attachedSessions.push({ type: 'job/registered', data: { jobId: 'attached', kind: 'bash', label: 'sleep 30', startedAt: 1_000, toolCall: { callId: 'a1' } } })
check('attached：门槛内还没有活动项', attachedActivity.observe('s1').getSnapshot(), [])

// 快进过 1 秒门槛；测试用替身不排默认 setTimeout，所以再推一条事件触发重算。
fakeNow += 2_000
attachedSessions.push({ type: 'tool/call', data: { callId: 'a2', name: 'bash', arguments: '{}' } })
const attachedItems = attachedActivity.observe('s1').getSnapshot()
check('attached：roster 为空时前台栏仍出现', attachedItems.map(item => item.id), ['attached'])
check(
  'attached：活动项来自 job/registered 的字段',
  attachedItems[0] && { status: attachedItems[0].status, text: attachedItems[0].text, time: attachedItems[0].time },
  { status: 'running', text: 'sleep 30', time: 1_000 },
)
check('attached：roster 仍然是空的', attachedJobs.state.getSnapshot().rows, {})

const attachedInjected = attachedContent.options.inject()
check('输出面板注入按会话的前台活动快照', typeof attachedInjected.keyedHooks?.foreground, 'function')
const panelForeground = attachedInjected.keyedHooks.foreground('s1')
check('keyed foreground 快照含 attached 行', panelForeground?.getSnapshot().map(item => item.id), ['attached'])
checkTrue('它就是活动订阅的同一份快照源', panelForeground === attachedActivity.observe('s1'))

// 用产物自己的 React 替身跑一次展开组件：hooks 按渲染器口径接到注入面上。
effects.length = 0
attachedJobs.observedCalls.length = 0
const useAttachedJobs = selector => selector(attachedInjected.hooks.jobs.getSnapshot())
const useAttachedForeground = (key, selector) => selector(attachedInjected.keyedHooks.foreground(key)?.getSnapshot())
attachedContent.component({
  sessionId: 's1',
  itemId: 'attached',
  useJobs: useAttachedJobs,
  useForeground: useAttachedForeground,
  observe: attachedInjected.observe,
  t: key => key,
})
const observeStops = effects.map(effect => effect())
check('展开 attached 行会打开该任务的公开观测流', attachedJobs.observedCalls, [['s1', 'attached']])
for (const stopObserve of observeStops) stopObserve?.()

attachedSessions.push({ type: 'job/settled', data: { jobId: 'attached', kind: 'bash', label: 'sleep 30', startedAt: 1_000, toolCall: { callId: 'a1' }, finishedAt: 5_000, status: 'completed', detail: 'exit code: 0' } })
check('attached：job/settled 后离开前台栏', attachedActivity.observe('s1').getSnapshot(), [])

stopAttachedForeground()
for (const dispose of attachedCleanups.reverse()) dispose()
check('attached：卸载活动撤销', attachedActivities.all().length, 0)
check('attached：卸载内容槽撤销', attachedSlots.all().length, 0)
checkTrue('attached：观察器断开', attachedBrowser.observers[0]?.disconnected === true)
attachedBrowser.uninstall()
Date.now = realNow
finish()
