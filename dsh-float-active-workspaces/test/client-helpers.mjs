/**
 * 浏览器半部的测试夹具：假工作区控制器、假会话目录、假会话 UI 服务、假导航服务、假客户端
 * ctx、假侧栏 DOM，以及可控的帧队列与时钟。
 *
 * 假控制器只复刻插件读的两件事：`list.getSnapshot()` 给出宿主权威顺序（快照里的 `items` 已按
 * 该顺序排好）与投影状态 `state`，`list.subscribe()` 在顺序、视图或状态变化后同步通知；
 * `insertBefore` 与上游同语义（移到锚点之前，乐观改快照再通知）并记下每次写入。假侧栏只复刻
 * 两个上游锚点（`[data-sidebar-list-area]` 滚动容器与 `[data-row-key^="workspace:"]` 分组行）
 * 以及插件注册的 document 级拖拽监听。
 *
 * 帧队列把 `requestAnimationFrame` / `cancelAnimationFrame` 换成本地登记表，`Date.now` 换成可
 * 推进的假时钟：测试自己决定「排了一帧」「帧跑到」「拖拽结束后过了多久」三个时刻。
 */

/** 一份工作区视图：插件读 `workspaceId` 与账下的会话 id（活动归属）；字段按 0.4 的 `WorkspaceView` 补齐。 */
export function workspaceView(id, sessionIds = []) {
  const at = '2026-01-01T00:00:00.000Z'
  return {
    workspaceId: id,
    defaultEnvironmentId: `env-${id}`,
    path: `/work/${id}`,
    title: id,
    sessionIds,
    createdAt: at,
    updatedAt: at,
  }
}

/**
 * 假工作区控制器。
 * `setOrder` 模拟一次顺序增量；`notify` 模拟视图变化（顺序不变）；`setState` 模拟载体失联 /
 * 终止失败；`resync` 模拟断线恢复后整份替换投影。
 */
export function createWorkspaceSource(order = [], sessions = {}) {
  const view = (id) => workspaceView(id, sessions[id] ?? [])
  let items = order.map(view)
  let state = 'idle'
  const moves = []
  const listeners = new Set()
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  const snapshot = () => ({
    items,
    archivedSessionIds: [],
    pinnedSessionIds: [],
    state,
    phase: 'ready',
    error: null,
  })
  return {
    list: {
      getSnapshot: snapshot,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    /** 当前顺序（字符串 id）。 */
    get order() {
      return items.map((item) => String(item.workspaceId))
    },
    /** 当前投影状态。 */
    get state() {
      return state
    },
    /** 一次顺序变化：换掉快照再通知。 */
    setOrder(next) {
      items = next.map(view)
      notify()
    },
    /** 一次不改变顺序的通知（改名、视图字段更新）。 */
    notify,
    /** 一次投影状态变化（载体失联 `loading`、终止失败 `error`）。 */
    setState(next) {
      state = next
      notify()
    },
    /** 断线恢复：整份替换顺序并回到 `idle`。 */
    resync(next) {
      items = next.map(view)
      state = 'idle'
      notify()
    },
    /**
     * 一次顺序写入（与上游 `insertBefore` 同语义：移到锚点之前）：乐观改快照再通知。
     * 记录下被调用的移动，供用例断言「插件有没有写顺序」。
     */
    insertBefore(workspaceId, beforeWorkspaceId) {
      const ids = items.map((item) => String(item.workspaceId))
      const id = String(workspaceId)
      const anchor = beforeWorkspaceId === undefined ? undefined : String(beforeWorkspaceId)
      moves.push([id, anchor])
      const without = ids.filter((existing) => existing !== id)
      const at = anchor === undefined ? without.length : without.indexOf(anchor)
      items = [...without.slice(0, at), id, ...without.slice(at)].map(view)
      notify()
      return Promise.resolve()
    },
    /** 已发生的顺序写入（`insertBefore` 的调用记录）。 */
    moves: () => moves,
    /** 仍然挂着的订阅数（验证卸载退订）。 */
    listenerCount: () => listeners.size,
  }
}

/**
 * 假客户端 ctx：`workspaces` 是必选服务，`sessions` / `uiSession` / `uiWorkspace` 按用例给。
 *
 * 复刻插件用到的三个口子：`effect`（登记卸载函数）、`inject(deps, callback)`（可选服务齐了
 * 就同步跑一遍回调，齐不了就跳过）与 `get(name)`（取服务）。
 */
export function createClientContext(workspaces, services = {}) {
  const disposers = []
  const entries = { workspaces, ...services }
  return {
    ctx: {
      ...entries,
      get: (service) => entries[service],
      effect: (callback) => {
        const dispose = callback()
        if (typeof dispose === 'function') disposers.push(dispose)
        return dispose
      },
      inject: (deps, callback) => {
        if (!deps.every((dep) => entries[dep] !== undefined && entries[dep] !== null)) return
        callback({
          ...entries,
          get: (service) => entries[service],
          effect: (callback) => {
            const dispose = callback()
            if (typeof dispose === 'function') disposers.push(dispose)
            return dispose
          },
        })
      },
    },
    dispose: () => {
      for (const dispose of disposers.splice(0)) dispose()
    },
    /** 让某个服务在这个假上下文里「解析不到」（`ctx.get` 返回 undefined），复刻插件重载的窗口。 */
    drop: (service) => {
      delete entries[service]
    },
  }
}

/**
 * 假会话目录：复刻插件读的 `list` 快照（`phase` 与每行的 `updatedAt` / `running`）。
 * `update` 改一行的活动时间或运行状态并通知，`setPhase` 推进目录的就绪状态。
 */
export function createSessionSource(rows = [], phase = 'ready') {
  let current = phase
  let byId = {}
  for (const row of rows) {
    byId[row.sessionId] = { updatedAt: row.updatedAt ?? 0, running: row.running ?? false }
  }
  const listeners = new Set()
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  return {
    list: {
      getSnapshot: () => ({ phase: current, ids: Object.keys(byId), byId }),
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    /** 改一行的活动时间 / 运行状态并通知；行不存在时按「新出现」处理。 */
    update(sessionId, facts) {
      byId = { ...byId, [sessionId]: { ...byId[sessionId], ...facts } }
      notify()
    },
    /** 目录就绪状态推进（`pending` → `ready`）。 */
    setPhase(next) {
      current = next
      notify()
    },
    /** 仍然挂着的订阅数（验证卸载退订）。 */
    listenerCount: () => listeners.size,
  }
}

/**
 * 假会话 UI 服务：只复刻插件读的 `pendingInteractions`（会话 id → 当前待答的请求对象）。
 * `ask` 让一个会话开始等用户，`answer` 让它结束等待。
 */
export function createUiSession() {
  let table = new Map()
  let seq = 0
  const listeners = new Set()
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  return {
    pendingInteractions: {
      getSnapshot: () => table,
      subscribe: (listener) => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    },
    /** 一次待答交互出现（审批 / 提问 / 计划确认进入应答链）。 */
    ask(sessionId, kind = 'approval') {
      seq += 1
      table = new Map(table).set(sessionId, { key: `${sessionId}:${seq}`, kind, sessionId })
      notify()
    },
    /** 一次待答交互被作答（或取消）。 */
    answer(sessionId) {
      if (!table.has(sessionId)) return
      const next = new Map(table)
      next.delete(sessionId)
      table = next
      notify()
    },
    /** 仍然挂着的订阅数（验证卸载退订）。 */
    listenerCount: () => listeners.size,
  }
}

/**
 * 假导航服务（`ctx.uiWorkspace`）：只复刻插件要包的两个入口。
 * `calls` 记录每次动作的动作名与参数；`reject` 指定某个入口返回拒绝，模拟创建 / fork 失败。
 */
export function createUiWorkspace({ reject } = {}) {
  const calls = []
  const navigation = {
    openWorkspace(workspaceId, beforeOpen, options) {
      calls.push({ action: 'openWorkspace', workspaceId: String(workspaceId), beforeOpen, options })
      return reject === 'openWorkspace' ? Promise.reject(new Error('creation refused')) : Promise.resolve()
    },
    forkSession(sessionId, onCreated, options) {
      calls.push({ action: 'forkSession', sessionId: String(sessionId), onCreated, options })
      return reject === 'forkSession'
        ? Promise.reject(new Error('fork refused'))
        : Promise.resolve(`forked-${sessionId}`)
    },
  }
  return {
    navigation,
    calls,
    /** 某个动作最后一次被调用时的参数。 */
    last: (action) => calls.filter((call) => call.action === action).at(-1),
  }
}

/**
 * 假侧栏。复刻展开态的两级滚动容器：外层 viewport（`[data-sidebar-scrollport]`）与内层区块
 * （`[data-sidebar-list-area]`）。
 * `workspaceRows` 为 false 模拟单列表视图 / 搜索中 / 收起成 rail：滚动容器还在，但没有分组行。
 * `area` / `scrollport` 为 false 模拟对应容器尚未渲染。
 */
export function createSidebarDom({
  scrollTop = 240,
  viewportTop = 0,
  viewportHeight = 300,
  viewportScrollHeight = 500,
  workspaceRows = true,
  area = true,
  scrollport = true,
} = {}) {
  const element = {
    scrollTop,
    querySelector: (selector) =>
      workspaceRows && selector === '[data-row-key^="workspace:"]' ? {} : null,
  }
  const viewport = { scrollTop: viewportTop, clientHeight: viewportHeight, scrollHeight: viewportScrollHeight }
  /** document 级监听：插件只挂拖拽相关事件。 */
  const listeners = new Map()
  const document = {
    querySelector: (selector) => {
      if (area && selector === '[data-sidebar-list-area]') return element
      if (scrollport && selector === '[data-sidebar-scrollport]') return viewport
      return null
    },
    addEventListener: (type, listener) => {
      const bucket = listeners.get(type) ?? new Set()
      bucket.add(listener)
      listeners.set(type, bucket)
    },
    removeEventListener: (type, listener) => {
      listeners.get(type)?.delete(listener)
    },
  }
  return {
    /** 滚动容器本身。 */
    area: element,
    /** 外层 viewport。 */
    viewport,
    document,
    /** 派发一次 document 级事件（只认插件注册过的监听器）。 */
    dispatch(type, event = {}) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener(event)
    },
    /** 仍然挂着的 document 监听数（验证卸载移除）。 */
    listenerCount: () =>
      [...listeners.values()].reduce((total, bucket) => total + bucket.size, 0),
  }
}

/** 一次拖拽事件的起点：工作区分组行（`closest` 只认这个选择器）。 */
export function workspaceDragTarget() {
  return { closest: (selector) => (selector === '[data-row-key^="workspace:"]' ? {} : null) }
}

/** 一次拖拽事件的起点：不在工作区分组行里（例如会话行）。 */
export function otherDragTarget() {
  return { closest: () => null }
}

/**
 * 把 `document` / `requestAnimationFrame` / `cancelAnimationFrame` / `Date.now` 换成测试可控的
 * 版本。`doc` 为 `undefined` 时删掉全局 `document`，模拟非浏览器环境。
 * @returns 帧队列、假时钟操控面与还原函数。
 */
export function installFrameEnvironment(doc) {
  const saved = new Map()
  const define = (key, value) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  const frames = new Map()
  let nextId = 1
  let now = 1_000
  if (doc === undefined) {
    saved.set('document', Object.getOwnPropertyDescriptor(globalThis, 'document'))
    delete globalThis.document
  } else {
    define('document', doc)
  }
  define('requestAnimationFrame', (callback) => {
    const id = nextId
    nextId += 1
    frames.set(id, callback)
    return id
  })
  define('cancelAnimationFrame', (id) => {
    frames.delete(id)
  })
  const realNow = Date.now
  saved.set('date.now', realNow)
  Date.now = () => now
  return {
    /** 已排上、还没跑的帧数。 */
    pending: () => frames.size,
    /** 跑掉当前排上的所有帧。 */
    flush() {
      const callbacks = [...frames.values()]
      frames.clear()
      for (const callback of callbacks) callback(0)
    },
    /** 把假时钟往前拨 `ms` 毫秒。 */
    advance(ms) {
      now += ms
    },
    restore() {
      for (const [key, descriptor] of saved) {
        if (key === 'date.now') Date.now = descriptor
        else if (descriptor === undefined) delete globalThis[key]
        else Object.defineProperty(globalThis, key, descriptor)
      }
      saved.clear()
    },
  }
}
