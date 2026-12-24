/**
 * src/config.ts 与 index.ts 元数据单测：五个必填字段、target 的拆解与校验，
 * 以及配置 schema 的必填/步长约束。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Config, inject, name } from '../index.ts'
import { MAX_INPUT_BYTES, assertTitleTarget, resolveTitleWindowConfig } from '../src/config.ts'

const VALID = {
  targetWords: 5,
  targetCjkCharacters: 10,
  maxInputBytes: 4096,
  maxOutputTokens: 4096,
  timeoutMs: 60000,
}

test('resolveTitleWindowConfig：接受五个必填字段并原样返回', () => {
  const resolved = resolveTitleWindowConfig(VALID)
  assert.deepEqual({ ...resolved }, VALID)
  assert.equal(resolved.targetWords, 5)
  assert.equal(resolved.targetCjkCharacters, 10)
  assert.equal(resolved.maxInputBytes, 4096)
  assert.equal(Object.keys(resolved).length, 5)
})

test('resolveTitleWindowConfig / Config：恰好 4096 可接受，超过 4096 拒绝', () => {
  assert.equal(MAX_INPUT_BYTES, 4096)
  assert.equal(resolveTitleWindowConfig({ ...VALID, maxInputBytes: 4096 }).maxInputBytes, 4096)
  assert.deepEqual(Config({ ...VALID, maxInputBytes: 4096 }), { ...VALID, maxInputBytes: 4096 })

  for (const maxInputBytes of [4097, 32768]) {
    assert.throws(
      () => resolveTitleWindowConfig({ ...VALID, maxInputBytes }),
      /must not exceed|max/i,
      `resolve ${maxInputBytes}`,
    )
    assert.throws(
      () => Config({ ...VALID, maxInputBytes }),
      /must not exceed|max/i,
      `Config ${maxInputBytes}`,
    )
  }
})

test('resolveTitleWindowConfig：target 字段先被解构掉，其余字段交给官方 resolver', () => {
  // 官方的 resolveSessionTitleLlmConfig 拒绝未知键；能成功即说明 target 没有混进去。
  assert.doesNotThrow(() => resolveTitleWindowConfig(VALID))
  assert.throws(
    () => resolveTitleWindowConfig({ ...VALID, unexpected: 1 }),
    /session-title-llm: unknown config key "unexpected"/,
  )
  assert.throws(
    () => resolveTitleWindowConfig({ ...VALID, provider: 'main' }),
    /Move provider and model into config\.model/,
  )
})

test('resolveTitleWindowConfig：无效 target（0、负数、非整数、NaN）抛错', () => {
  for (const field of ['targetWords', 'targetCjkCharacters']) {
    for (const value of [0, -1, 1.5, Number.NaN]) {
      assert.throws(
        () => resolveTitleWindowConfig({ ...VALID, [field]: value }),
        new RegExp(`dsh-session-title-window: ${field} must be a positive integer`),
        `${field}=${String(value)}`,
      )
    }
  }
})

test('resolveTitleWindowConfig：缺 target 字段抛错', () => {
  const { targetWords: _targetWords, ...withoutWords } = VALID
  assert.throws(
    () => resolveTitleWindowConfig(withoutWords),
    /targetWords must be a positive integer/,
  )

  const { targetCjkCharacters: _targetCjkCharacters, ...withoutCjk } = VALID
  assert.throws(
    () => resolveTitleWindowConfig(withoutCjk),
    /targetCjkCharacters must be a positive integer/,
  )
})

test('resolveTitleWindowConfig：无效或缺失 maxInputBytes 抛错', () => {
  for (const maxInputBytes of [0, -1, 1.5, Number.NaN, undefined]) {
    assert.throws(
      () => resolveTitleWindowConfig({ ...VALID, maxInputBytes }),
      /maxInputBytes must be a positive integer/,
      `maxInputBytes=${String(maxInputBytes)}`,
    )
  }
  const { maxInputBytes: _maxInputBytes, ...withoutMaxInput } = VALID
  assert.throws(
    () => resolveTitleWindowConfig(withoutMaxInput),
    /maxInputBytes must be a positive integer/,
  )
})

test('resolveTitleWindowConfig：缺 maxOutputTokens / timeoutMs、timeout 超限也抛错', () => {
  const { maxOutputTokens: _maxOutputTokens, ...withoutMaxOutput } = VALID
  assert.throws(() => resolveTitleWindowConfig(withoutMaxOutput), /maxOutputTokens/)

  const { timeoutMs: _timeoutMs, ...withoutTimeout } = VALID
  assert.throws(() => resolveTitleWindowConfig(withoutTimeout), /timeoutMs/)

  assert.throws(
    () => resolveTitleWindowConfig({ ...VALID, timeoutMs: Number.MAX_SAFE_INTEGER }),
    /timeoutMs must not exceed/,
  )
})

test('resolveTitleWindowConfig：非对象配置抛错', () => {
  assert.throws(() => resolveTitleWindowConfig(null), /configuration is required/)
  assert.throws(() => resolveTitleWindowConfig(undefined), /configuration is required/)
})

test('assertTitleTarget：正整数原样返回，否则抛错', () => {
  assert.equal(assertTitleTarget('targetWords', 3), 3)
  assert.throws(() => assertTitleTarget('targetCjkCharacters', 0), /targetCjkCharacters/)
  assert.throws(() => assertTitleTarget('targetWords', 2.5), /targetWords/)
})

test('Config schema：五字段必填且按整数步长校验', () => {
  assert.deepEqual(Config(VALID), VALID)
  assert.throws(() => Config({ ...VALID, targetWords: 0 }), /targetWords/)
  assert.throws(() => Config({ ...VALID, targetCjkCharacters: 1.5 }), /targetCjkCharacters/)
  assert.throws(() => Config({ ...VALID, maxInputBytes: 0 }), /maxInputBytes/)
  assert.throws(() => Config({ ...VALID, maxOutputTokens: 0 }), /maxOutputTokens/)
  assert.throws(() => Config({ ...VALID, timeoutMs: 1.5 }), /timeoutMs/)
  assert.throws(() => Config({}), /targetWords/)
})

test('index 元数据：provider name 与官方一致的 inject 列表', () => {
  assert.equal(name, 'dsh-session-title-window')
  assert.deepEqual([...inject], ['sessionTitle', 'llm', 'sessions'])
})
