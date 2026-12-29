/**
 * 纯阈值写入：固定 0.5 对 0.9 下调、对 0.3 上调、显式 modelPolicies 写 0.5、未显式条目继承、
 * retainTail 冲突照常写入、其他字段与原配置不变、不支持结构返回 undefined。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { TARGET_THRESHOLD_RATIO, applyThresholdRatio } from '../src/threshold.ts'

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

test('TARGET_THRESHOLD_RATIO 固定为 0.5', () => {
  assert.equal(TARGET_THRESHOLD_RATIO, 0.5)
})

test('固定写入 0.5 对默认 0.9 下调，其余字段与嵌套对象不变，原配置不被修改', () => {
  const original = baseConfig()
  const before = structuredClone(original)
  const next = applyThresholdRatio(original)

  assert.ok(next !== undefined)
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

test('固定写入 0.5 对 0.3 上调生效；原值已是 0.5 也返回新的冻结配置', () => {
  const original = baseConfig({ thresholdRatio: 0.3 })
  const before = structuredClone(original)
  const next = applyThresholdRatio(original)
  assert.ok(next !== undefined)
  assert.equal(next.thresholdRatio, 0.5)
  assert.notEqual(next, original)
  assert.ok(Object.isFrozen(next))
  assert.deepEqual(original, before, '上调同样不修改原配置')
  assert.equal(original.thresholdRatio, 0.3)

  const already = baseConfig({ thresholdRatio: 0.5 })
  const same = applyThresholdRatio(already)
  assert.ok(same !== undefined)
  assert.notEqual(same, already, '目标等于当前也生成新配置，没有 unchanged 分支')
  assert.equal(same.thresholdRatio, 0.5)
  assert.ok(Object.isFrozen(same))
  assert.equal(already.thresholdRatio, 0.5)
})

test('modelPolicies：显式条目写入 0.5（上调/下调均生效），未显式条目保持缺省，其他字段保留', () => {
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
  const next = applyThresholdRatio(original)

  assert.ok(next !== undefined)
  assert.equal(next.thresholdRatio, 0.5)
  assert.notEqual(next.modelPolicies, original.modelPolicies)
  assert.ok(Object.isFrozen(next))
  assert.ok(Object.isFrozen(next.modelPolicies))
  for (const index of [0, 1, 3]) {
    assert.notEqual(next.modelPolicies[index], original.modelPolicies[index])
    assert.equal(next.modelPolicies[index].thresholdRatio, 0.5, `显式策略 ${index} 写入 0.5`)
    assert.ok(Object.isFrozen(next.modelPolicies[index]))
  }
  assert.equal(next.modelPolicies[0].maxPressureFailures, 5)
  assert.equal(next.modelPolicies[0].headroomTokens, 2048)
  assert.equal(next.modelPolicies[1].quoteTokens, 1024)
  assert.equal('thresholdRatio' in next.modelPolicies[2], false, '未显式设置的策略不被凭空写入阈值')
  assert.equal(next.modelPolicies[2].maxSummaryOmissions, 7)
  assert.ok(Object.isFrozen(next.modelPolicies[2]))
  assert.deepEqual(original, before, '原策略对象与嵌套值不被修改')
})

test('顶层与显式策略同时按固定 0.5 调整：顶层上调、显式策略下调/上调，未显式条目继承', () => {
  const original = baseConfig({
    thresholdRatio: 0.4,
    modelPolicies: [
      { provider: 'p', model: 'high', thresholdRatio: 0.8 },
      { provider: 'p', model: 'low', thresholdRatio: 0.2 },
      { provider: 'p', model: 'inherit' },
    ],
  })
  const before = structuredClone(original)
  const next = applyThresholdRatio(original)
  assert.ok(next !== undefined)
  assert.equal(next.thresholdRatio, 0.5)
  assert.equal(next.modelPolicies[0].thresholdRatio, 0.5)
  assert.equal(next.modelPolicies[1].thresholdRatio, 0.5)
  assert.equal('thresholdRatio' in next.modelPolicies[2], false)
  assert.deepEqual(original, before)
})

test('retainTail 与 retainRatio / retainTokens 冲突不再跳过：阈值照常写入 0.5，retain 字段原样保留', () => {
  const ratioConflict = baseConfig({
    thresholdRatio: 0.9,
    modelPolicies: [
      { provider: 'p', model: 'ratio', thresholdRatio: 0.9, retainTail: true, retainRatio: 0.55 },
      { provider: 'p', model: 'tokens', thresholdRatio: 0.9, retainTail: true, retainTokens: 600000 },
      { provider: 'p', model: 'off', retainTail: false, retainTokens: 600000 },
    ],
  })
  const before = structuredClone(ratioConflict)
  const next = applyThresholdRatio(ratioConflict)
  assert.ok(next !== undefined)
  assert.equal(next.thresholdRatio, 0.5)
  assert.equal(next.modelPolicies[0].thresholdRatio, 0.5)
  assert.equal(next.modelPolicies[0].retainTail, true)
  assert.equal(next.modelPolicies[0].retainRatio, 0.55)
  assert.equal(next.modelPolicies[1].thresholdRatio, 0.5)
  assert.equal(next.modelPolicies[1].retainTokens, 600000)
  assert.equal('thresholdRatio' in next.modelPolicies[2], false)
  assert.equal(next.modelPolicies[2].retainTail, false)
  assert.equal(next.modelPolicies[2].retainTokens, 600000)
  assert.deepEqual(ratioConflict, before, '原配置不被修改')

  const topConflict = baseConfig({ thresholdRatio: 0.9, retainTail: true, retainRatio: 0.6 })
  const topNext = applyThresholdRatio(topConflict)
  assert.ok(topNext !== undefined)
  assert.equal(topNext.thresholdRatio, 0.5)
  assert.equal(topNext.retainTail, true)
  assert.equal(topNext.retainRatio, 0.6)

  const tokensConflict = baseConfig({
    thresholdRatio: 0.9,
    retainTail: true,
    retainRatio: undefined,
    retainTokens: 400000,
  })
  const tokensNext = applyThresholdRatio(tokensConflict)
  assert.ok(tokensNext !== undefined)
  assert.equal(tokensNext.thresholdRatio, 0.5)
  assert.equal(tokensNext.retainTail, true)
  assert.equal(tokensNext.retainTokens, 400000)
  assert.equal(tokensNext.retainRatio, undefined)
})

test('不支持的结构安全跳过（返回 undefined），不抛错、不改原对象', () => {
  const cases = [
    null,
    42,
    'bad',
    true,
    [],
    {},
    { thresholdRatio: '0.9', modelPolicies: [] },
    { thresholdRatio: Number.NaN, modelPolicies: [] },
    { thresholdRatio: 0, modelPolicies: [] },
    { thresholdRatio: 1.5, modelPolicies: [] },
    { thresholdRatio: 0.9 },
    { thresholdRatio: 0.9, modelPolicies: {} },
    { thresholdRatio: 0.9, modelPolicies: ['bad'] },
    { thresholdRatio: 0.9, modelPolicies: [null] },
    { thresholdRatio: 0.9, modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0 }] },
    { thresholdRatio: 0.9, modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: '0.5' }] },
  ]
  for (const config of cases) {
    const isObject = typeof config === 'object' && config !== null
    if (isObject) deepFreeze(config)
    const before = isObject ? structuredClone(config) : config
    let result
    assert.doesNotThrow(() => { result = applyThresholdRatio(config) })
    assert.equal(result, undefined)
    if (isObject) assert.deepEqual(config, before)
  }
})
