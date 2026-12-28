/**
 * 行为测试夹具：假 Agent / 假 Session 与假的 execHostPolicy、agents、事件总线。
 * 只复刻插件用到的契约：allowedHosts / setAllowedHosts / localAlias、agents.list() 与 agent/created。
 */

/** 造一个带 Session 的 Agent；`header` 覆盖默认的顶层本机工作区会话头。 */
export function makeAgent(id, { header = {}, allowed } = {}) {
  const session = {
    id,
    header: { id, cwd: '/work/workspace', isSeeded: false, ...header },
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
} = {}) {
  const handlers = new Map()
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
      if (service !== 'agents') return undefined
      if (listError !== undefined) return { list() { throw listError } }
      return { list: () => agents.map(entry => entry.agent ?? entry) }
    },
    on(event, listener) {
      const list = handlers.get(event) ?? []
      list.push(listener)
      handlers.set(event, list)
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter(item => item !== listener))
      }
    },
  }
  const emit = (event, payload) => {
    for (const listener of handlers.get(event) ?? []) listener(payload)
  }
  return { ctx, policy, warnings, infos, records, handlers, emit, setCurrentHostCalls, allowedBySession }
}
