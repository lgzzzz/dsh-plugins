/**
 * 纯阈值转换与校验：默认 0.9 -> 0.5、只下调不上调、策略合并/继承、只读原配置、
 * retainTail 冲突跳过、不支持结构跳过、非法目标报错与 Config 默认值/边界。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Config } from '../index.ts'
import {
  DEFAULT_THRESHOLD_RATIO,
  MIN_THRESHOLD_RATIO,
  lowerCompactionThresholds,
  resolveTargetRatio,
} from '../src/threshold.ts'

/** 递归冻结测试输入，模拟官方 resolveConfig 的 deepFreeze。 */
function deepFreeze(value) {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) deepFreeze(value[key])
  }
  return value
}

/** 造一份官方 ResolvedConfig 形状的配置，覆盖本插件承诺原样保留的字段。 */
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

test('resolveTargetRatio：默认 0.5、接受 (0,1]、支持 volatile 引用与 plain number', () => {
  assert.equal(DEFAULT_THRESHOLD_RATIO, 0.5)
  assert.equal(resolveTargetRatio(undefined), 0.5)
  assert.equal(resolveTargetRatio({}), 0.5)
  assert.equal(resolveTargetRatio({ thresholdRatio: 0.5 }), 0.5)
  assert.equal(resolveTargetRatio({ thresholdRatio: 1 }), 1)
  assert.equal(resolveTargetRatio({ thresholdRatio: { get: () => 0.7 } }), 0.7)
})

test('resolveTargetRatio：非法比例与配置形态抛出清晰错误', () => {
  for (const bad of [0, -0.1, 1.01, Number.NaN, Number.POSITIVE_INFINITY, '0.5', null]) {
    assert.throws(() => resolveTargetRatio({ thresholdRatio: bad }), /\[dsh-early-compaction\].*thresholdRatio/)
  }
  assert.throws(() => resolveTargetRatio('bad'), /\[dsh-early-compaction\].*配置必须是对象/)
  assert.throws(() => resolveTargetRatio([]), /\[dsh-early-compaction\].*配置必须是对象/)
  assert.throws(
    () => resolveTargetRatio({ thresholdRatio: { get: () => 0 } }),
    /\[dsh-early-compaction\].*thresholdRatio/,
  )
  assert.throws(
    () => resolveTargetRatio({ thresholdRatio: { get: () => { throw new Error('get failed') } } }),
    /\[dsh-early-compaction\].*读取 thresholdRatio 配置失败：get failed/,
  )
})

test('Config：默认值 0.5、schema 边界、volatile 元数据', () => {
  assert.equal(Config({}).thresholdRatio.get(), 0.5)
  assert.equal(Config({ thresholdRatio: 0.7 }).thresholdRatio.get(), 0.7)
  assert.equal(MIN_THRESHOLD_RATIO, 0.000001)
  assert.equal(Config({ thresholdRatio: MIN_THRESHOLD_RATIO }).thresholdRatio.get(), MIN_THRESHOLD_RATIO)
  assert.throws(() => Config({ thresholdRatio: 0 }), 'schema 拒绝 0，避免持久化后重启激活失败')
  assert.equal(Config({ thresholdRatio: 1 }).thresholdRatio.get(), 1)
  assert.throws(() => Config({ thresholdRatio: 1.1 }))
  assert.throws(() => Config({ thresholdRatio: -0.1 }))

  const schema = Config.toJSON()
  const volatileRefs = Object.entries(schema.refs).filter(([, node]) => node.meta?.volatile === true)
  assert.equal(volatileRefs.length, 1, 'thresholdRatio 是唯一的 volatile 字段')
  assert.equal(schema.refs[schema.refs[schema.uid].dict.thresholdRatio]?.meta?.volatile, true)
})

test('默认配置 0.9 -> 0.5，其余字段与嵌套对象不变，原配置与嵌套对象不被修改', () => {
  const original = baseConfig()
  const before = structuredClone(original)
  const result = lowerCompactionThresholds(original, 0.5)

  assert.equal(result.status, 'applied')
  const next = result.config
  assert.equal(next.thresholdRatio, 0.5)
  assert.notEqual(next, original)
  assert.notEqual(next.modelPolicies, original.modelPolicies)
  assert.ok(Object.isFrozen(next))
  assert.ok(Object.isFrozen(next.modelPolicies))
  assert.deepEqual(original, before, '原配置及其嵌套对象完全不变')
  assert.equal(original.thresholdRatio, 0.9)

  for (const key of [
    'headroomTokens', 'retainTail', 'retainRatio', 'quoteRatio', 'quoteTokens',
    'quoteBeforeSummary', 'includeFailedToolCalls', 'summarizationProvider', 'summarizationModel',
    'maxTokens', 'minSummaryTokens', 'maxSummaryOmissions', 'summaryToolResultLimits',
    'maxPressureFailures', 'maxOverflowRetries', 'modelPolicies', 'auto',
  ]) {
    assert.deepEqual(next[key], original[key], `${key} 原样保留`)
  }
  assert.equal(next.summaryToolResultLimits, original.summaryToolResultLimits, '嵌套字段引用保留且未被改写')
})

test('原配置已经 <= 目标时不替换（0.3 不抬升、0.5 边界、策略全低）', () => {
  for (const config of [
    baseConfig({ thresholdRatio: 0.3 }),
    baseConfig({ thresholdRatio: 0.5 }),
    baseConfig({
      thresholdRatio: 0.4,
      modelPolicies: [
        { provider: 'p', model: 'a', thresholdRatio: 0.2 },
        { provider: 'p', model: 'b' },
      ],
    }),
  ]) {
    const result = lowerCompactionThresholds(config, 0.5)
    assert.deepEqual(result, { status: 'unchanged' })
  }
})

test('modelPolicies：显式 0.9 降到 0.5、0.2 保留、未设置继承新顶层、其余字段保留', () => {
  const original = baseConfig({
    thresholdRatio: 0.9,
    modelPolicies: [
      { provider: 'p', model: 'm1', thresholdRatio: 0.9, maxPressureFailures: 5, headroomTokens: 2048 },
      { provider: 'p', model: 'm2', thresholdRatio: 0.2, quoteTokens: 1024 },
      { provider: 'p', model: 'm3', maxSummaryOmissions: 7 },
      { provider: 'p', model: 'm4', thresholdRatio: 0.5 },
    ],
  })
  const before = structuredClone(original)
  const result = lowerCompactionThresholds(original, 0.5)
  assert.equal(result.status, 'applied')
  const { config } = result
  assert.equal(config.thresholdRatio, 0.5)
  assert.notEqual(config.modelPolicies, original.modelPolicies)
  assert.ok(Object.isFrozen(config))
  assert.ok(Object.isFrozen(config.modelPolicies))
  assert.notEqual(config.modelPolicies[0], original.modelPolicies[0])

  assert.equal(config.modelPolicies[0].thresholdRatio, 0.5)
  assert.equal(config.modelPolicies[0].maxPressureFailures, 5)
  assert.equal(config.modelPolicies[0].headroomTokens, 2048)
  assert.equal(config.modelPolicies[1].thresholdRatio, 0.2)
  assert.equal(config.modelPolicies[1].quoteTokens, 1024)
  assert.equal('thresholdRatio' in config.modelPolicies[2], false, '未显式设置的策略不被凭空写入阈值')
  assert.equal(config.modelPolicies[2].maxSummaryOmissions, 7)
  assert.equal(config.modelPolicies[3].thresholdRatio, 0.5)
  for (const policy of config.modelPolicies) assert.ok(Object.isFrozen(policy))
  assert.deepEqual(original, before, '原策略对象与嵌套值不被修改')

  const again = lowerCompactionThresholds(config, 0.5)
  assert.deepEqual(again, { status: 'unchanged' }, '对已应用配置再次调用保持幂等')
})

test('顶层已低于目标但某策略更高：只下调该策略并保持策略继承新顶层', () => {
  const original = baseConfig({
    thresholdRatio: 0.4,
    modelPolicies: [
      { provider: 'p', model: 'high', thresholdRatio: 0.8 },
      { provider: 'p', model: 'inherit' },
    ],
  })
  const result = lowerCompactionThresholds(original, 0.5)
  assert.equal(result.status, 'applied')
  assert.equal(result.config.thresholdRatio, 0.4)
  assert.equal(result.config.modelPolicies[0].thresholdRatio, 0.5)
  assert.equal('thresholdRatio' in result.config.modelPolicies[1], false)
})

test('retainTail 冲突：顶层 retainRatio >= 新阈值时跳过整个引擎，不改 retainRatio、不抬阈值', () => {
  for (const retainRatio of [0.6, 0.5]) {
    const original = baseConfig({ thresholdRatio: 0.9, retainTail: true, retainRatio })
    const before = structuredClone(original)
    const result = lowerCompactionThresholds(original, 0.5)
    assert.equal(result.status, 'skipped')
    assert.equal(result.code, 'retain-ratio-conflict')
    assert.match(result.reason, /retainRatio/)
    assert.deepEqual(original, before)
  }
})

test('retainTail 安全：retainRatio < 新阈值允许下调，retainTail=false 时不检查保留比例', () => {
  const allowed = baseConfig({ thresholdRatio: 0.9, retainTail: true, retainRatio: 0.4 })
  const result = lowerCompactionThresholds(allowed, 0.5)
  assert.equal(result.status, 'applied')
  assert.equal(result.config.thresholdRatio, 0.5)
  assert.equal(result.config.retainTail, true)
  assert.equal(result.config.retainRatio, 0.4)

  const tailOff = baseConfig({ thresholdRatio: 0.9, retainTail: false, retainRatio: 0.6 })
  assert.equal(lowerCompactionThresholds(tailOff, 0.5).status, 'applied')
})

test('retainTail 默认 retainRatio=0.16 会随阈值检查：目标 0.1 时跳过', () => {
  const original = baseConfig({ thresholdRatio: 0.9, retainTail: true, retainRatio: undefined })
  const result = lowerCompactionThresholds(original, 0.1)
  assert.equal(result.status, 'skipped')
  assert.equal(result.code, 'retain-ratio-conflict')
  assert.match(result.reason, /0\.16/)
})

test('modelPolicies 的 retainTail/retainRatio 冲突同样跳过整个引擎', () => {
  const original = baseConfig({
    thresholdRatio: 0.9,
    modelPolicies: [
      { provider: 'p', model: 'safe', thresholdRatio: 0.9 },
      { provider: 'p', model: 'conflict', thresholdRatio: 0.9, retainTail: true, retainRatio: 0.55 },
    ],
  })
  const before = structuredClone(original)
  const result = lowerCompactionThresholds(original, 0.5)
  assert.equal(result.status, 'skipped')
  assert.equal(result.code, 'retain-ratio-conflict')
  assert.match(result.reason, /modelPolicies\[1\]/)
  assert.deepEqual(original, before, '顶层策略冲突时不会部分应用')

  const inheritConflict = baseConfig({
    thresholdRatio: 0.9,
    retainTail: false,
    retainRatio: 0.45,
    modelPolicies: [{ provider: 'p', model: 'tail', thresholdRatio: 0.9, retainTail: true }],
  })
  assert.equal(lowerCompactionThresholds(inheritConflict, 0.5).status, 'applied')
  const lower = lowerCompactionThresholds(inheritConflict, 0.4)
  assert.equal(lower.status, 'skipped')
  assert.equal(lower.code, 'retain-ratio-conflict')
})

test('retainTail + 显式 retainTokens：无法确认阈值时跳过顶层与 modelPolicies，不改 retainTokens', () => {
  const original = baseConfig({
    thresholdRatio: 0.9,
    retainTail: true,
    retainRatio: undefined,
    retainTokens: 400000,
  })
  const result = lowerCompactionThresholds(original, 0.5)
  assert.equal(result.status, 'skipped')
  assert.equal(result.code, 'retain-tokens-unverified')
  assert.match(result.reason, /retainTokens \(400000\)/)
  assert.equal(original.thresholdRatio, 0.9)
  assert.equal(original.retainTokens, 400000)

  const withPolicy = baseConfig({
    thresholdRatio: 0.9,
    modelPolicies: [
      { provider: 'p', model: 'safe', thresholdRatio: 0.9 },
      { provider: 'p', model: 'tokens', thresholdRatio: 0.9, retainTail: true, retainTokens: 600000 },
    ],
  })
  const policyResult = lowerCompactionThresholds(withPolicy, 0.5)
  assert.equal(policyResult.status, 'skipped')
  assert.equal(policyResult.code, 'retain-tokens-unverified')
  assert.match(policyResult.reason, /modelPolicies\[1\].*retainTokens \(600000\)/)

  const inherited = baseConfig({
    thresholdRatio: 0.9,
    retainTail: false,
    retainRatio: undefined,
    retainTokens: 400000,
    modelPolicies: [{ provider: 'p', model: 'tail', thresholdRatio: 0.9, retainTail: true }],
  })
  const inheritedResult = lowerCompactionThresholds(inherited, 0.5)
  assert.equal(inheritedResult.status, 'skipped')
  assert.equal(inheritedResult.code, 'retain-tokens-unverified')
  assert.match(inheritedResult.reason, /modelPolicies\[0\].*retainTokens \(400000\)/)
})

test('retainTail=false 时不检查 retainTokens；策略覆盖为 false 时也不检查', () => {
  const topOff = baseConfig({
    thresholdRatio: 0.9,
    retainTail: false,
    retainRatio: undefined,
    retainTokens: 400000,
  })
  const topResult = lowerCompactionThresholds(topOff, 0.5)
  assert.equal(topResult.status, 'applied')
  assert.equal(topResult.config.retainTokens, 400000)

  const policyOff = baseConfig({
    thresholdRatio: 0.9,
    retainTail: true,
    modelPolicies: [
      { provider: 'p', model: 'off', thresholdRatio: 0.9, retainTail: false, retainTokens: 600000 },
    ],
  })
  const policyResult = lowerCompactionThresholds(policyOff, 0.5)
  assert.equal(policyResult.status, 'applied')
  assert.equal(policyResult.config.modelPolicies[0].retainTokens, 600000)
  assert.equal(policyResult.config.modelPolicies[0].retainTail, false)
})

test('阈值无需下调时 retainTokens 不触发跳过（先判定 unchanged）', () => {
  const original = baseConfig({
    thresholdRatio: 0.5,
    retainTail: true,
    retainRatio: undefined,
    retainTokens: 400000,
  })
  assert.deepEqual(lowerCompactionThresholds(original, 0.5), { status: 'unchanged' })
  assert.equal(lowerCompactionThresholds(original, 0.4).code, 'retain-tokens-unverified')
})

test('不支持的结构安全跳过，不抛错、不改原对象', () => {
  const cases = [
    null,
    42,
    [],
    {},
    { thresholdRatio: '0.9', modelPolicies: [] },
    { thresholdRatio: Number.NaN, modelPolicies: [] },
    { thresholdRatio: 0, modelPolicies: [] },
    { thresholdRatio: 1.5, modelPolicies: [] },
    { thresholdRatio: 0.9 },
    { thresholdRatio: 0.9, modelPolicies: {} },
    { thresholdRatio: 0.9, modelPolicies: ['bad'] },
    { thresholdRatio: 0.9, modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0 }] },
    { thresholdRatio: 0.9, modelPolicies: [{ provider: 'p', model: 'm', retainRatio: 2 }] },
    { thresholdRatio: 0.9, retainTail: 'yes', modelPolicies: [] },
    { thresholdRatio: 0.9, retainTokens: 1.5, modelPolicies: [] },
    { thresholdRatio: 0.9, retainTail: true, retainRatio: 0.2, retainTokens: 1000, modelPolicies: [] },
  ]
  for (const config of cases) {
    if (typeof config === 'object' && config !== null) deepFreeze(config)
    const before = structuredClone(config)
    const result = lowerCompactionThresholds(config, 0.5)
    assert.equal(result.status, 'skipped')
    assert.equal(result.code, 'unsupported-config')
    if (typeof config === 'object' && config !== null) assert.deepEqual(config, before)
  }
})

test('非法目标比例传入 lowerCompactionThresholds 时抛错', () => {
  for (const bad of [0, -0.1, 1.1, Number.NaN, '0.5']) {
    assert.throws(() => lowerCompactionThresholds(baseConfig(), bad), /\[dsh-early-compaction\].*thresholdRatio/)
  }
})
