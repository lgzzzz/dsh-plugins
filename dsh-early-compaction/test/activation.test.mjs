/**
 * 装配与运行时接线：假 ctx / agents / engine 覆盖已有与后续主/子 Agent、
 * preset 隔离域优先与根服务回退、共享引擎去重、清理恢复、外部替换、
 * volatile 配置更新（0.5 -> 0.7 -> 1 -> 0.3 与非法值）、安全跳过与容错。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Config, apply } from '../index.ts'

/** 递归冻结测试输入，模拟官方 resolveConfig 的 deepFreeze。 */
function deepFreeze(value) {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/** 造一份官方 ResolvedConfig 形状的配置。 */
function baseConfig(overrides = {}) {
  return deepFreeze({
    thresholdRatio: 0.9,
    headroomTokens: 32768,
    retainTail: false,
    retainRatio: 0.16,
    quoteRatio: 0.16,
    quoteTokens: 32768,
    quoteBeforeSummary: false,
    includeFailedToolCalls: false,
    summarizationProvider: '',
    summarizationModel: '',
    maxTokens: 65536,
    minSummaryTokens: 16384,
    maxSummaryOmissions: 3,
    summaryToolResultLimits: { thresholdChars: 2048, headChars: 1536, tailChars: 448 },
    maxPressureFailures: 3,
    maxOverflowRetries: 1,
    modelPolicies: [],
    auto: true,
    ...overrides,
  })
}

/** 造官方 BasicCompactionEngine 形状；counted 变体用访问器统计 config 写入次数。 */
function makeEngine(config = baseConfig(), { counted = false } = {}) {
  if (!counted) {
    return {
      config: deepFreeze(config),
      compactIfNeeded() {},
      compactNow() {},
    }
  }
  let value = deepFreeze(config)
  const sets = []
  const engine = {
    compactIfNeeded() {},
    compactNow() {},
  }
  Object.defineProperty(engine, 'config', {
    get() { return value },
    set(next) {
      sets.push(next)
      value = next
    },
    enumerable: true,
    configurable: true,
  })
  return Object.assign(engine, { sets })
}

/** 造 Agent：presetEngine 供 agentPresets.serviceFor 返回，rootEngine 供 agent.ctx.get('compaction') 返回。 */
function makeAgent(id, {
  rootEngine,
  presetEngine,
  rootGetThrows = false,
  presetLookupThrows = false,
} = {}) {
  return {
    id,
    presetEngine,
    presetLookupThrows,
    ctx: {
      get(service) {
        if (service !== 'compaction') return undefined
        if (rootGetThrows) throw new Error('root get failed')
        return rootEngine
      },
    },
  }
}

/** 模拟 Loader 原地更新的 volatile 配置引用。 */
function makeVolatile(initial) {
  let value = initial
  return {
    config: { thresholdRatio: { get: () => value } },
    write(next) { value = next },
  }
}

/** 假宿主：事件总线、effect 清理、agents.list()、agentPresets.serviceFor 与日志收集。 */
function createHarness({
  agents = [],
  withPresets = true,
  listError,
  loggerThrows = false,
} = {}) {
  let currentAgents = [...agents]
  let activeListError = listError
  const handlers = new Map()
  const disposers = []
  const infos = []
  const warnings = []
  const presetCalls = []
  const services = {
    agents: {
      list() {
        if (activeListError !== undefined) throw activeListError
        return [...currentAgents]
      },
    },
  }
  if (withPresets) {
    services.agentPresets = {
      serviceFor(agent, service) {
        presetCalls.push([agent.id, service])
        if (agent.presetLookupThrows) throw new Error('preset serviceFor failed')
        return agent.presetEngine
      },
    }
  }
  const ctx = {
    logger: {
      info(...args) {
        if (loggerThrows) throw new Error('logger info failed')
        infos.push(args.map(String).join(' '))
      },
      warn(...args) {
        if (loggerThrows) throw new Error('logger warn failed')
        warnings.push(args.map(String).join(' '))
      },
    },
    agents: services.agents,
    get(service) {
      return services[service]
    },
    on(event, listener) {
      const list = handlers.get(event) ?? []
      list.push(listener)
      handlers.set(event, list)
      return () => {
        const current = handlers.get(event) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    effect(callback) {
      const cleanup = callback()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return cleanup
    },
  }
  return {
    ctx,
    services,
    handlers,
    infos,
    warnings,
    presetCalls,
    emit(event, payload) {
      for (const listener of [...(handlers.get(event) ?? [])]) listener(payload)
    },
    addAgent(agent) { currentAgents = [...currentAgents, agent] },
    setAgents(next) { currentAgents = [...next] },
    dispose() {
      for (const cleanup of disposers.splice(0)) cleanup()
    },
  }
}

test('激活时处理已运行主/子 Agent：优先 preset 隔离域，回退 agent.ctx 根服务', () => {
  const presetEngine = makeEngine(baseConfig())
  const rootEngine = makeEngine(baseConfig())
  const fallbackEngine = makeEngine(baseConfig())
  const main = makeAgent('main', { presetEngine, rootEngine })
  const sub = makeAgent('sub', { rootEngine: fallbackEngine })
  const h = createHarness({ agents: [main, sub] })

  apply(h.ctx, makeVolatile(0.5).config)

  assert.equal(presetEngine.config.thresholdRatio, 0.5)
  assert.equal(rootEngine.config.thresholdRatio, 0.9, '主 Agent 有 preset 引擎时不得改根引擎')
  assert.equal(fallbackEngine.config.thresholdRatio, 0.5)
  assert.equal(h.warnings.length, 0)
  assert.ok(h.infos.some(line => line.startsWith('[dsh-early-compaction]') && line.includes('已激活')))
  assert.ok(h.infos.some(line => line.includes('已应用') && line.includes('Agent main')))
  assert.ok(h.infos.some(line => line.includes('已应用') && line.includes('Agent sub')))
  assert.ok(h.presetCalls.some(([id, service]) => id === 'main' && service === 'compaction'))
  assert.ok(h.presetCalls.some(([id, service]) => id === 'sub' && service === 'compaction'))
})

test('agent/created 与 agent/status running 处理后续 Agent，idle 不处理', () => {
  const h = createHarness()
  apply(h.ctx, { thresholdRatio: 0.5 })

  const createdEngine = makeEngine(baseConfig())
  const created = makeAgent('created', { rootEngine: createdEngine })
  h.emit('agent/created', { agent: created, source: 'startup' })
  assert.equal(createdEngine.config.thresholdRatio, 0.5)

  const statusEngine = makeEngine(baseConfig())
  const statusAgent = makeAgent('status', { rootEngine: statusEngine })
  h.emit('agent/status', { agent: statusAgent, status: 'idle' })
  assert.equal(statusEngine.config.thresholdRatio, 0.9, 'idle 不处理')
  h.emit('agent/status', { agent: statusAgent, status: 'running' })
  assert.equal(statusEngine.config.thresholdRatio, 0.5)

  const createdHandler = h.handlers.get('agent/created')[0]
  assert.equal(createdHandler({ agent: makeAgent('no-engine', {}), source: 'startup' }), undefined)
})

test('同一引擎被多个 Agent 共享时只替换一次，清理只恢复一次', () => {
  const original = baseConfig()
  const engine = makeEngine(original, { counted: true })
  const a = makeAgent('a', { rootEngine: engine })
  const b = makeAgent('b', { rootEngine: engine })
  const h = createHarness({ agents: [a, b] })

  apply(h.ctx, { thresholdRatio: 0.5 })
  assert.equal(engine.sets.length, 1)
  assert.equal(engine.config.thresholdRatio, 0.5)
  assert.equal(h.infos.filter(line => line.startsWith('[dsh-early-compaction] 已应用')).length, 1)

  h.emit('agent/status', { agent: a, status: 'running' })
  h.emit('agent/created', { agent: b, source: 'startup' })
  assert.equal(engine.sets.length, 1, '重复同步幂等')

  h.dispose()
  assert.equal(engine.sets.length, 2)
  assert.equal(engine.config, original)
})

test('清理恢复 original 并移除监听；之后新 Agent 不再被改动', () => {
  const original = baseConfig()
  const engine = makeEngine(original)
  const existing = makeAgent('existing', { rootEngine: engine })
  const h = createHarness({ agents: [existing] })

  apply(h.ctx, { thresholdRatio: 0.5 })
  assert.equal(engine.config.thresholdRatio, 0.5)
  h.dispose()
  assert.equal(engine.config, original)
  for (const event of ['agent/created', 'agent/status', 'loader/volatile-update']) {
    assert.equal(h.handlers.get(event)?.length ?? 0, 0, `${event} 监听已移除`)
  }
  const laterEngine = makeEngine(baseConfig())
  h.emit('agent/created', { agent: makeAgent('later', { rootEngine: laterEngine }) })
  assert.equal(laterEngine.config.thresholdRatio, 0.9)
  assert.ok(h.infos.some(line => line.includes('已停用') && line.includes('恢复 1 个')))
})

test('外部替换 config 后清理不误恢复', () => {
  const original = baseConfig()
  const engine = makeEngine(original)
  const h = createHarness({ agents: [makeAgent('a', { rootEngine: engine })] })

  apply(h.ctx, { thresholdRatio: 0.5 })
  const external = baseConfig({ thresholdRatio: 0.85, headroomTokens: 1111 })
  engine.config = external
  h.dispose()

  assert.equal(engine.config, external)
  assert.equal(engine.config.thresholdRatio, 0.85)
})

test('外部替换后下次 running 以当前值为新基准重算；清理恢复外部基准而非更早 original', () => {
  const original = baseConfig()
  const engine = makeEngine(original)
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent] })

  apply(h.ctx, { thresholdRatio: 0.5 })
  const external = baseConfig({
    thresholdRatio: 0.8,
    headroomTokens: 1234,
    modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.85, maxPressureFailures: 4 }],
  })
  engine.config = external
  h.emit('agent/status', { agent, status: 'running' })

  assert.equal(engine.config.thresholdRatio, 0.5)
  assert.equal(engine.config.headroomTokens, 1234)
  assert.equal(engine.config.modelPolicies[0].thresholdRatio, 0.5)
  assert.equal(engine.config.modelPolicies[0].maxPressureFailures, 4)
  assert.notEqual(engine.config, external)
  assert.equal(external.thresholdRatio, 0.8, '外部配置对象不被修改')

  h.dispose()
  assert.equal(engine.config, external, '清理恢复到外部基准')
})

test('外部替换为已低于目标的配置后不再下调，清理保留外部配置对象', () => {
  const engine = makeEngine(baseConfig())
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent] })

  apply(h.ctx, { thresholdRatio: 0.5 })
  const external = baseConfig({ thresholdRatio: 0.3 })
  engine.config = external
  h.emit('agent/status', { agent, status: 'running' })
  assert.equal(engine.config, external)

  h.dispose()
  assert.equal(engine.config, external)
})

test('缺少 compaction 服务、非引擎对象、不支持配置都安全跳过并只告警一次', () => {
  const missing = makeAgent('missing', { rootEngine: undefined })
  const notEngine = makeAgent('not-engine', { rootEngine: { hello: 'world' } })
  const badShape = makeAgent('bad-shape', {
    rootEngine: {
      config: { thresholdRatio: 0.9, modelPolicies: {} },
      compactIfNeeded() {},
      compactNow() {},
    },
  })
  const goodEngine = makeEngine(baseConfig())
  const good = makeAgent('good', { rootEngine: goodEngine })
  const h = createHarness({ agents: [missing, notEngine, badShape, good] })

  apply(h.ctx, { thresholdRatio: 0.5 })
  assert.equal(goodEngine.config.thresholdRatio, 0.5)
  assert.equal(h.warnings.length, 3)
  for (const line of h.warnings) assert.ok(line.startsWith('[dsh-early-compaction]'))
  assert.ok(h.warnings.some(line => line.includes('missing')))
  assert.ok(h.warnings.some(line => line.includes('not-engine')))
  assert.ok(h.warnings.some(line => line.includes('bad-shape')))

  h.emit('agent/status', { agent: missing, status: 'running' })
  h.emit('agent/status', { agent: notEngine, status: 'running' })
  h.emit('agent/status', { agent: badShape, status: 'running' })
  assert.equal(h.warnings.length, 3, '重复 running 不重复告警')
})

test('preset 隔离域返回非引擎对象时不回退改根引擎', () => {
  const rootEngine = makeEngine(baseConfig())
  const agent = makeAgent('a', { presetEngine: { nope: true }, rootEngine })
  const h = createHarness({ agents: [agent] })

  apply(h.ctx, { thresholdRatio: 0.5 })
  assert.equal(rootEngine.config.thresholdRatio, 0.9)
  assert.equal(h.warnings.length, 1)
  assert.ok(h.warnings[0].includes('preset 隔离域'))
})

test('preset 服务缺失时回退 agent.ctx 根服务', () => {
  const engine = makeEngine(baseConfig())
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent], withPresets: false })

  apply(h.ctx, { thresholdRatio: 0.5 })
  assert.equal(engine.config.thresholdRatio, 0.5)
  assert.equal(h.warnings.length, 0)
})

test('retainTail 冲突的引擎跳过且只告警一次；其他引擎照常应用', () => {
  const conflictEngine = makeEngine(baseConfig({ thresholdRatio: 0.9, retainTail: true, retainRatio: 0.6 }))
  const goodEngine = makeEngine(baseConfig())
  const conflict = makeAgent('conflict', { rootEngine: conflictEngine })
  const good = makeAgent('good', { rootEngine: goodEngine })
  const h = createHarness({ agents: [conflict, good] })

  apply(h.ctx, { thresholdRatio: 0.5 })
  assert.equal(conflictEngine.config.thresholdRatio, 0.9)
  assert.equal(goodEngine.config.thresholdRatio, 0.5)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /retainRatio/)

  h.emit('agent/status', { agent: conflict, status: 'running' })
  assert.equal(h.warnings.length, 1)
  h.dispose()
  assert.equal(conflictEngine.config.thresholdRatio, 0.9)
})

test('retainTail + 显式 retainTokens 的引擎保守跳过且只告警一次；不修改 retainTokens', () => {
  const tokensEngine = makeEngine(baseConfig({
    thresholdRatio: 0.9,
    retainTail: true,
    retainRatio: undefined,
    retainTokens: 600000,
  }))
  const goodEngine = makeEngine(baseConfig())
  const tokensAgent = makeAgent('tokens', { rootEngine: tokensEngine })
  const h = createHarness({
    agents: [tokensAgent, makeAgent('good', { rootEngine: goodEngine })],
  })

  apply(h.ctx, { thresholdRatio: 0.5 })
  assert.equal(tokensEngine.config.thresholdRatio, 0.9)
  assert.equal(tokensEngine.config.retainTokens, 600000)
  assert.equal(goodEngine.config.thresholdRatio, 0.5)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /retainTokens \(600000\)/)

  h.emit('agent/status', { agent: tokensAgent, status: 'running' })
  assert.equal(h.warnings.length, 1)
  h.dispose()
  assert.equal(tokensEngine.config.thresholdRatio, 0.9)
})

test('启动时非法 thresholdRatio 抛清晰错误且不注册监听、不改引擎', () => {
  const engine = makeEngine(baseConfig())
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent] })

  for (const bad of [0, 1.5, -0.1, Number.NaN, '0.5']) {
    assert.throws(() => apply(h.ctx, { thresholdRatio: bad }), /\[dsh-early-compaction\].*thresholdRatio/)
  }
  assert.throws(() => Config({ thresholdRatio: 0 }), /thresholdRatio.*0\.000001/)
  assert.equal(engine.config.thresholdRatio, 0.9)
  for (const event of ['agent/created', 'agent/status', 'loader/volatile-update']) {
    assert.equal(h.handlers.get(event)?.length ?? 0, 0)
  }
})

test('省略配置默认 0.5；plain number 与 Config() volatile 配置都可直接传入', () => {
  const e1 = makeEngine(baseConfig())
  const h1 = createHarness({ agents: [makeAgent('a', { rootEngine: e1 })] })
  apply(h1.ctx)
  assert.equal(e1.config.thresholdRatio, 0.5)

  const e2 = makeEngine(baseConfig())
  const h2 = createHarness({ agents: [makeAgent('b', { rootEngine: e2 })] })
  apply(h2.ctx, { thresholdRatio: 0.7 })
  assert.equal(e2.config.thresholdRatio, 0.7)

  const e3 = makeEngine(baseConfig())
  const h3 = createHarness({ agents: [makeAgent('c', { rootEngine: e3 })] })
  apply(h3.ctx, Config({ thresholdRatio: 0.4 }))
  assert.equal(e3.config.thresholdRatio, 0.4)
})

test('agents.list() 抛错不阻断激活，后续 created/running 仍同步', () => {
  const h = createHarness({ listError: new Error('list failed') })
  assert.doesNotThrow(() => apply(h.ctx, { thresholdRatio: 0.5 }))
  assert.ok(h.warnings.some(line => line.includes('枚举已存在 Agent 失败')))

  const engine = makeEngine(baseConfig())
  h.emit('agent/created', { agent: makeAgent('later', { rootEngine: engine }) })
  assert.equal(engine.config.thresholdRatio, 0.5)
})

test('单个引擎写入抛错只告警一次，不影响其他 Agent 与激活', () => {
  const badEngine = {
    compactIfNeeded() {},
    compactNow() {},
  }
  Object.defineProperty(badEngine, 'config', {
    get() { return baseConfig() },
    set() { throw new Error('readonly config') },
    enumerable: true,
    configurable: true,
  })
  const goodEngine = makeEngine(baseConfig())
  const bad = makeAgent('bad', { rootEngine: badEngine })
  const good = makeAgent('good', { rootEngine: goodEngine })
  const h = createHarness({ agents: [bad, good] })

  assert.doesNotThrow(() => apply(h.ctx, { thresholdRatio: 0.5 }))
  assert.equal(goodEngine.config.thresholdRatio, 0.5)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /readonly config/)

  h.emit('agent/status', { agent: bad, status: 'running' })
  assert.equal(h.warnings.length, 1)
})

test('服务读取异常只告警一次且不抛出，不改动任何引擎', () => {
  const rootEngine = makeEngine(baseConfig())
  const presetThrows = makeAgent('preset-throws', {
    presetLookupThrows: true,
    rootEngine,
  })
  const rootThrows = makeAgent('root-throws', { rootGetThrows: true })
  const h = createHarness({ agents: [presetThrows, rootThrows] })

  assert.doesNotThrow(() => apply(h.ctx, { thresholdRatio: 0.5 }))
  assert.equal(rootEngine.config.thresholdRatio, 0.9)
  assert.equal(h.warnings.length, 2)
  h.emit('agent/status', { agent: presetThrows, status: 'running' })
  h.emit('agent/status', { agent: rootThrows, status: 'running' })
  assert.equal(h.warnings.length, 2)
})

test('日志服务抛错不影响激活、应用与会话创建', () => {
  const engine = makeEngine(baseConfig())
  const h = createHarness({ agents: [makeAgent('a', { rootEngine: engine })], loggerThrows: true })
  assert.doesNotThrow(() => apply(h.ctx, { thresholdRatio: 0.5 }))
  assert.equal(engine.config.thresholdRatio, 0.5)
  assert.doesNotThrow(() => h.emit('agent/created', { agent: makeAgent('b', { rootEngine: makeEngine(baseConfig()) }) }))
  assert.doesNotThrow(() => h.dispose())
  assert.equal(engine.config.thresholdRatio, 0.9)
})

test('volatile 更新 0.5 -> 0.7 -> 1 -> 0.3：按保存的 original 重算，1 时恢复 original 对象', () => {
  const original = baseConfig({
    thresholdRatio: 0.9,
    modelPolicies: [
      { provider: 'p', model: 'm', thresholdRatio: 0.8 },
      { provider: 'p', model: 'n' },
    ],
  })
  const engine = makeEngine(original)
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent] })
  const volatile = makeVolatile(0.5)

  apply(h.ctx, volatile.config)
  assert.equal(engine.config.thresholdRatio, 0.5)
  assert.equal(engine.config.modelPolicies[0].thresholdRatio, 0.5)
  assert.equal('thresholdRatio' in engine.config.modelPolicies[1], false)

  volatile.write(0.7)
  h.emit('loader/volatile-update', [['thresholdRatio']])
  assert.equal(engine.config.thresholdRatio, 0.7)
  assert.equal(engine.config.modelPolicies[0].thresholdRatio, 0.7, '从 original 0.8 下调到 0.7，而非卡在旧 applied 0.5')
  assert.equal('thresholdRatio' in engine.config.modelPolicies[1], false)

  volatile.write(1)
  h.emit('loader/volatile-update', [['thresholdRatio']])
  assert.equal(engine.config, original, '比例 1 不再需要下调时恢复 original 对象')
  assert.equal(engine.config.thresholdRatio, 0.9)
  assert.equal(engine.config.modelPolicies[0].thresholdRatio, 0.8)

  volatile.write(0.3)
  h.emit('loader/volatile-update', [['thresholdRatio']])
  assert.equal(engine.config.thresholdRatio, 0.3)
  assert.equal(engine.config.modelPolicies[0].thresholdRatio, 0.3)
  assert.equal('thresholdRatio' in engine.config.modelPolicies[1], false)
  assert.notEqual(engine.config, original)

  h.dispose()
  assert.equal(engine.config, original)
})

test('运行中非法 volatile 值只告警并保留上一次有效值，不抛', () => {
  const engine = makeEngine(baseConfig())
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent] })
  const volatile = makeVolatile(0.5)

  apply(h.ctx, volatile.config)
  const warningsBefore = h.warnings.length
  for (const bad of [0, 1.5, -0.2, Number.NaN, 'bad']) {
    volatile.write(bad)
    assert.doesNotThrow(() => h.emit('loader/volatile-update', [['thresholdRatio']]))
    assert.equal(engine.config.thresholdRatio, 0.5)
  }
  assert.equal(h.warnings.length, warningsBefore + 5)
  assert.ok(h.warnings.slice(warningsBefore).every(line => line.includes('保留上一次有效值 0.5')))

  volatile.write(0.3)
  h.emit('loader/volatile-update', [['thresholdRatio']])
  assert.equal(engine.config.thresholdRatio, 0.3)
})

test('volatile 更新重新扫描 ctx.agents.list()，覆盖新出现的 Agent', () => {
  const h = createHarness()
  const volatile = makeVolatile(0.5)
  apply(h.ctx, volatile.config)

  const engine = makeEngine(baseConfig())
  h.addAgent(makeAgent('new', { rootEngine: engine }))
  volatile.write(0.7)
  h.emit('loader/volatile-update', [['thresholdRatio']])
  assert.equal(engine.config.thresholdRatio, 0.7)
})

test('volatile 更新按已保存 original 重算引擎，即使 Agent 暂时不在 list() 中', () => {
  const engine = makeEngine(baseConfig())
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent] })
  const volatile = makeVolatile(0.5)
  apply(h.ctx, volatile.config)

  h.setAgents([])
  volatile.write(0.3)
  h.emit('loader/volatile-update', [['thresholdRatio']])
  assert.equal(engine.config.thresholdRatio, 0.3)
})

test('外部替换后再发生 volatile 更新：以当前值为新基准，清理恢复外部基准', () => {
  const engine = makeEngine(baseConfig())
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent] })
  const volatile = makeVolatile(0.5)
  apply(h.ctx, volatile.config)

  const external = baseConfig({ thresholdRatio: 0.8, headroomTokens: 111 })
  engine.config = external
  volatile.write(0.6)
  h.emit('loader/volatile-update', [['thresholdRatio']])
  assert.equal(engine.config.thresholdRatio, 0.6)
  assert.equal(engine.config.headroomTokens, 111)
  assert.equal(external.thresholdRatio, 0.8, '外部配置对象不被修改')

  volatile.write(0.9)
  h.emit('loader/volatile-update', [['thresholdRatio']])
  assert.equal(engine.config, external, '新目标高于外部基准时不再下调，保留外部配置对象')
  h.dispose()
  assert.equal(engine.config, external)
})

test('volatile 更新触发 retainTail 冲突时保留上次有效 applied，不抬回阈值，清理仍恢复 original', () => {
  const original = baseConfig({ thresholdRatio: 0.9, retainTail: true, retainRatio: 0.6 })
  const engine = makeEngine(original)
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent] })
  const volatile = makeVolatile(0.7)

  apply(h.ctx, volatile.config)
  assert.equal(engine.config.thresholdRatio, 0.7)
  const previousApplied = engine.config
  const warningsBefore = h.warnings.length

  volatile.write(0.5)
  h.emit('loader/volatile-update', [['thresholdRatio']])
  assert.equal(engine.config, previousApplied, '冲突时保持上次有效配置')
  assert.equal(engine.config.thresholdRatio, 0.7)
  assert.equal(engine.config.retainRatio, 0.6)
  assert.equal(h.warnings.length, warningsBefore + 1)
  assert.match(h.warnings.at(-1), /retainRatio/)

  h.dispose()
  assert.equal(engine.config, original)
})

test('volatile 更新目标非法时不改动 targetRatio，后续合法更新仍可应用', () => {
  const engine = makeEngine(baseConfig())
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent] })
  const volatile = makeVolatile(0.5)
  apply(h.ctx, volatile.config)

  volatile.write(0)
  h.emit('loader/volatile-update', [['thresholdRatio']])
  assert.equal(engine.config.thresholdRatio, 0.5)
  volatile.write(0.6)
  h.emit('loader/volatile-update', [['thresholdRatio']])
  assert.equal(engine.config.thresholdRatio, 0.6)
})
