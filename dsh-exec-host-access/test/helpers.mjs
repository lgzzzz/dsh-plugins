/**
 * 行为测试夹具：假 Agent / 假 Session 与假的 execHostPolicy、agents、事件总线。
 * 只复刻插件用到的契约：allowedHosts / setAllowedHosts / localAlias、agents.list() 与 agent/created。
 */

/** 造一个带 Session 的 Agent；`header` 覆盖默认的顶层本机工作区会话头。
 *  Session 记录 append 的事件并跟踪 approval/policy 的最新值，供审批策略租约测试断言。
 */
export function makeAgent(id, { header = {}, allowed } = {}) {
  const events = []
  const session = {
    id,
    header: { id, cwd: '/work/workspace', isSeeded: false, ...header },
    events,
    approvalPolicy: undefined,
    append(type, data) {
      events.push({ type, data })
      if (type === 'approval/policy') this.approvalPolicy = data.policy
    },
  }
  return { agent: { session }, session, allowed }
}

/**
 * 造假 Context 与假 execHostPolicy。
 * `failSetFor` / `failAllowedFor` 按会话 id 让对应方法抛错；`listError` 让 agents.list() 抛错。
 */
export function createHarness({
  agents = [],
  localAlias = 'local',
  allowedBySession = new Map(),
  failSetFor = new Set(),
  failAllowedFor = new Set(),
  setAllowedError = new Error('setAllowedHosts failed'),
  allowedError = new Error('allowedHosts failed'),
  listError,
  sandboxPolicy,
  approval,
  toolsService,
} = {}) {
  const handlers = new Map()
  /** tools 子上下文上的监听器：event → [{ callback, options }]（按注册顺序）。 */
  const toolListeners = new Map()
  const toolDisposers = []
  const warnings = []
  const infos = []
  const records = []
  const setCurrentHostCalls = []
  const policy = {
    localAlias,
    allowedHosts(session) {
      if (failAllowedFor.has(session.id)) throw allowedError
      return allowedBySession.get(session.id) ?? [{ kind: 'local' }]
    },
    setAllowedHosts(session, hosts) {
      if (failSetFor.has(session.id)) throw setAllowedError
      records.push({ sessionId: session.id, hosts: structuredClone(hosts) })
      allowedBySession.set(session.id, hosts)
    },
    // 插件不应调用它；保留哨兵以便断言。
    setCurrentHost(...args) {
      setCurrentHostCalls.push(args)
    },
  }
  const ctx = {
    execHostPolicy: policy,
    logger: {
      info: (...args) => infos.push(args.map(String).join(' ')),
      warn: (...args) => warnings.push(args.map(String).join(' ')),
    },
    get(service) {
      if (service === 'agents') {
        if (listError !== undefined) return { list() { throw listError } }
        return { list: () => agents.map(entry => entry.agent ?? entry) }
      }
      if (service === 'sandboxPolicy') return sandboxPolicy
      if (service === 'approval') return approval
      return undefined
    },
    on(event, listener) {
      const list = handlers.get(event) ?? []
      list.push(listener)
      handlers.set(event, list)
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter(item => item !== listener))
      }
    },
    inject(deps, callback) {
      if (!deps.includes('tools')) return undefined
      const scope = {
        get: (service) => ctx.get(service),
        tools: toolsService ?? {
          async execute() { throw new Error('tools.execute is not configured in this harness') },
        },
        on(event, listener, options = {}) {
          const list = toolListeners.get(event) ?? []
          const entry = { callback: listener, options }
          if (options.prepend === true) list.unshift(entry)
          else list.push(entry)
          toolListeners.set(event, list)
          const dispose = () => {
            const current = toolListeners.get(event)
            if (current === undefined) return
            const index = current.indexOf(entry)
            if (index >= 0) current.splice(index, 1)
          }
          toolDisposers.push(dispose)
          return dispose
        },
      }
      callback(scope)
      return undefined
    },
  }
  const emit = (event, ...args) => {
    for (const listener of handlers.get(event) ?? []) listener(...args)
  }
  const attachedSessions = new WeakSet()
  /** 让假 Session.append 像真实会话一样同步派发 `session/event`（供 session/event 监听测试）。 */
  const attachSession = (session) => {
    if (attachedSessions.has(session)) return
    attachedSessions.add(session)
    const append = session.append
    session.append = function (type, data) {
      append.call(this, type, data)
      emit('session/event', session, { type, data })
    }
  }
  /** 模拟插件卸载：移除 tools 子上下文注册的全部监听器。 */
  const disposeHooks = () => {
    for (const dispose of toolDisposers.splice(0)) dispose()
  }
  /** 取某个 tools 事件的监听器（按注册顺序）；缺失返回 undefined。 */
  const toolListener = event => toolListeners.get(event)?.[0]?.callback
  /** 取某个 tools 事件的全部条目。 */
  const toolEntries = event => toolListeners.get(event) ?? []
  return {
    ctx, policy, warnings, infos, records, handlers, emit, setCurrentHostCalls, allowedBySession,
    toolListeners, toolListener, toolEntries, disposeHooks, attachSession,
  }
}
