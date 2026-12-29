/**
 * 装配与运行时接线：假 ctx / agents / engine 覆盖已有与后续主/子 Agent、
 * preset 隔离域优先与根服务回退、固定 0.5 的上调与下调、共享引擎幂等、清理恢复、
 * 外部替换、retain 冲突不再跳过、不支持结构安全跳过与日志/异常容错。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply } from '../index.ts'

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

  apply(h.ctx)

  assert.equal(presetEngine.config.thresholdRatio, 0.5)
  assert.equal(rootEngine.config.thresholdRatio, 0.9, '主 Agent 有 preset 引擎时不得改根引擎')
  assert.equal(fallbackEngine.config.thresholdRatio, 0.5)
  assert.equal(h.warnings.length, 0)
  assert.ok(h.infos.some(line => line.startsWith('[dsh-early-compaction]') && line.includes('已激活')))
  assert.ok(h.infos.some(line => line.includes('已激活') && line.includes('thresholdRatio=0.5') && line.includes('固定')))
  assert.ok(h.infos.some(line => line.includes('已应用') && line.includes('Agent main') && line.includes('thresholdRatio=0.5')))
  assert.ok(h.infos.some(line => line.includes('已应用') && line.includes('Agent sub')))
  assert.ok(h.infos.every(line => !line.includes('只下调')))
  assert.ok(h.presetCalls.some(([id, service]) => id === 'main' && service === 'compaction'))
  assert.ok(h.presetCalls.some(([id, service]) => id === 'sub' && service === 'compaction'))
})

test('agent/created 与 agent/status running 处理后续 Agent，idle 不处理', () => {
  const h = createHarness()
  apply(h.ctx)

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

test('固定 0.5 允许上调：已有、created 与 running 的 Agent 从 0.3 上调，idle 不处理', () => {
  const lowConfig = () => baseConfig({
    thresholdRatio: 0.3,
    modelPolicies: [
      { provider: 'p', model: 'm', thresholdRatio: 0.2 },
      { provider: 'p', model: 'n' },
    ],
  })
  const existingEngine = makeEngine(lowConfig())
  const createdEngine = makeEngine(lowConfig())
  const statusEngine = makeEngine(lowConfig())
  const h = createHarness({ agents: [makeAgent('existing', { rootEngine: existingEngine })] })

  apply(h.ctx)
  assert.equal(existingEngine.config.thresholdRatio, 0.5)
  assert.equal(existingEngine.config.modelPolicies[0].thresholdRatio, 0.5)
  assert.equal('thresholdRatio' in existingEngine.config.modelPolicies[1], false)

  h.emit('agent/created', { agent: makeAgent('created', { rootEngine: createdEngine }), source: 'startup' })
  assert.equal(createdEngine.config.thresholdRatio, 0.5)
  assert.equal(createdEngine.config.modelPolicies[0].thresholdRatio, 0.5)

  const statusAgent = makeAgent('status', { rootEngine: statusEngine })
  h.emit('agent/status', { agent: statusAgent, status: 'idle' })
  assert.equal(statusEngine.config.thresholdRatio, 0.3)
  h.emit('agent/status', { agent: statusAgent, status: 'running' })
  assert.equal(statusEngine.config.thresholdRatio, 0.5)
  assert.equal(statusEngine.config.modelPolicies[0].thresholdRatio, 0.5)
  assert.equal(h.warnings.length, 0)

  h.dispose()
  assert.equal(existingEngine.config.thresholdRatio, 0.3)
  assert.equal(createdEngine.config.thresholdRatio, 0.3)
  assert.equal(statusEngine.config.thresholdRatio, 0.3)
})

test('同一引擎被多个 Agent 共享时只替换一次，清理只恢复一次', () => {
  const original = baseConfig()
  const engine = makeEngine(original, { counted: true })
  const a = makeAgent('a', { rootEngine: engine })
  const b = makeAgent('b', { rootEngine: engine })
  const h = createHarness({ agents: [a, b] })

  apply(h.ctx)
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

  apply(h.ctx)
  assert.deepEqual([...h.handlers.keys()].sort(), ['agent/created', 'agent/status'], '只注册生命周期监听')
  assert.equal(engine.config.thresholdRatio, 0.5)
  h.dispose()
  assert.equal(engine.config, original)
  for (const event of ['agent/created', 'agent/status']) {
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

  apply(h.ctx)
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

  apply(h.ctx)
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
  assert.ok(h.infos.some(line => line.includes('已被外部替换')))

  h.dispose()
  assert.equal(engine.config, external, '清理恢复到外部基准')
})

test('外部替换为低于或等于 0.5 的配置仍重新写入 0.5，清理恢复外部基准对象', () => {
  const original = baseConfig()
  const engine = makeEngine(original)
  const agent = makeAgent('lower', { rootEngine: engine })
  const h = createHarness({ agents: [agent] })

  apply(h.ctx)
  const lower = baseConfig({ thresholdRatio: 0.3 })
  engine.config = lower
  h.emit('agent/status', { agent, status: 'running' })
  assert.equal(engine.config.thresholdRatio, 0.5, '外部基准更低时上调到 0.5')
  assert.notEqual(engine.config, lower)
  assert.equal(lower.thresholdRatio, 0.3, '外部配置对象不被修改')
  h.dispose()
  assert.equal(engine.config, lower)

  const sameEngine = makeEngine(baseConfig())
  const sameAgent = makeAgent('same', { rootEngine: sameEngine })
  const sameHarness = createHarness({ agents: [sameAgent] })
  apply(sameHarness.ctx)
  const sameTarget = baseConfig({ thresholdRatio: 0.5, headroomTokens: 777 })
  sameEngine.config = sameTarget
  sameHarness.emit('agent/status', { agent: sameAgent, status: 'running' })
  assert.notEqual(sameEngine.config, sameTarget, '目标等于当前也生成并写入新配置')
  assert.equal(sameEngine.config.thresholdRatio, 0.5)
  assert.equal(sameEngine.config.headroomTokens, 777)
  assert.equal(sameTarget.headroomTokens, 777)
  sameHarness.dispose()
  assert.equal(sameEngine.config, sameTarget)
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
  const badRangeEngine = {
    config: { thresholdRatio: 0, modelPolicies: [] },
    compactIfNeeded() {},
    compactNow() {},
  }
  const badPolicyEngine = {
    config: { thresholdRatio: 0.9, modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0 }] },
    compactIfNeeded() {},
    compactNow() {},
  }
  const badRange = makeAgent('bad-range', { rootEngine: badRangeEngine })
  const badPolicy = makeAgent('bad-policy', { rootEngine: badPolicyEngine })
  const goodEngine = makeEngine(baseConfig())
  const good = makeAgent('good', { rootEngine: goodEngine })
  const h = createHarness({ agents: [missing, notEngine, badShape, badRange, badPolicy, good] })

  apply(h.ctx)
  assert.equal(goodEngine.config.thresholdRatio, 0.5)
  assert.equal(h.warnings.length, 5)
  for (const line of h.warnings) assert.ok(line.startsWith('[dsh-early-compaction]'))
  for (const id of ['missing', 'not-engine', 'bad-shape', 'bad-range', 'bad-policy']) {
    assert.ok(h.warnings.some(line => line.includes(id)), `告警包含 ${id}`)
  }
  assert.equal(badRangeEngine.config.thresholdRatio, 0)
  assert.equal(badPolicyEngine.config.thresholdRatio, 0.9)

  for (const agent of [missing, notEngine, badShape, badRange, badPolicy]) {
    h.emit('agent/status', { agent, status: 'running' })
  }
  assert.equal(h.warnings.length, 5, '重复 running 不重复告警')
})

test('preset 隔离域返回非引擎对象时不回退改根引擎', () => {
  const rootEngine = makeEngine(baseConfig())
  const agent = makeAgent('a', { presetEngine: { nope: true }, rootEngine })
  const h = createHarness({ agents: [agent] })

  apply(h.ctx)
  assert.equal(rootEngine.config.thresholdRatio, 0.9)
  assert.equal(h.warnings.length, 1)
  assert.ok(h.warnings[0].includes('preset 隔离域'))
})

test('preset 服务缺失时回退 agent.ctx 根服务', () => {
  const engine = makeEngine(baseConfig())
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent], withPresets: false })

  apply(h.ctx)
  assert.equal(engine.config.thresholdRatio, 0.5)
  assert.equal(h.warnings.length, 0)
})

test('retainTail 与 retainRatio / retainTokens 冲突不再跳过：照常写入 0.5 且无告警，清理恢复 original', () => {
  const original = baseConfig({
    thresholdRatio: 0.9,
    retainTail: true,
    retainRatio: 0.6,
    modelPolicies: [
      { provider: 'p', model: 'ratio', thresholdRatio: 0.9, retainTail: true, retainRatio: 0.55 },
      { provider: 'p', model: 'tokens', thresholdRatio: 0.9, retainTail: true, retainTokens: 600000 },
      { provider: 'p', model: 'inherit' },
    ],
  })
  const engine = makeEngine(original)
  const agent = makeAgent('a', { rootEngine: engine })
  const h = createHarness({ agents: [agent] })

  apply(h.ctx)
  assert.equal(engine.config.thresholdRatio, 0.5)
  assert.equal(engine.config.retainTail, true)
  assert.equal(engine.config.retainRatio, 0.6)
  assert.equal(engine.config.modelPolicies[0].thresholdRatio, 0.5)
  assert.equal(engine.config.modelPolicies[0].retainRatio, 0.55)
  assert.equal(engine.config.modelPolicies[1].thresholdRatio, 0.5)
  assert.equal(engine.config.modelPolicies[1].retainTokens, 600000)
  assert.equal('thresholdRatio' in engine.config.modelPolicies[2], false)
  assert.equal(h.warnings.length, 0)
  assert.ok(h.infos.some(line => line.includes('已应用')))

  h.dispose()
  assert.equal(engine.config, original)
})

test('agents.list() 抛错不阻断激活，后续 created/running 仍同步', () => {
  const h = createHarness({ listError: new Error('list failed') })
  assert.doesNotThrow(() => apply(h.ctx))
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

  assert.doesNotThrow(() => apply(h.ctx))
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

  assert.doesNotThrow(() => apply(h.ctx))
  assert.equal(rootEngine.config.thresholdRatio, 0.9)
  assert.equal(h.warnings.length, 2)
  h.emit('agent/status', { agent: presetThrows, status: 'running' })
  h.emit('agent/status', { agent: rootThrows, status: 'running' })
  assert.equal(h.warnings.length, 2)
})

test('日志服务抛错不影响激活、应用与会话创建', () => {
  const engine = makeEngine(baseConfig())
  const h = createHarness({ agents: [makeAgent('a', { rootEngine: engine })], loggerThrows: true })
  assert.doesNotThrow(() => apply(h.ctx))
  assert.equal(engine.config.thresholdRatio, 0.5)
  assert.doesNotThrow(() => h.emit('agent/created', { agent: makeAgent('b', { rootEngine: makeEngine(baseConfig()) }) }))
  assert.doesNotThrow(() => h.dispose())
  assert.equal(engine.config.thresholdRatio, 0.9)
})
