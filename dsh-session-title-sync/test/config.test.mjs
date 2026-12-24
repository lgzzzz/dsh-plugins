/**
 * 统一配置默认值与校验：执行限制交给官方 resolveSessionTitleLlmConfig，
 * maxInputBytes 另有 4096 硬上限；其余目标 / fallback 上限由本插件校验。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { AUTO_RECORD, Config, inject, name, PIN_RECORD } from '../index.ts'
import {
  DEFAULT_TITLE_SYNC_CONFIG,
  MAX_INPUT_BYTES,
  resolveTitleSyncConfig,
} from '../src/config.ts'

const VALID = { ...DEFAULT_TITLE_SYNC_CONFIG }

test('DEFAULT_TITLE_SYNC_CONFIG 的八个默认值与文档一致且冻结', () => {
  assert.deepEqual({ ...DEFAULT_TITLE_SYNC_CONFIG }, {
    targetWords: 5,
    targetCjkCharacters: 10,
    maxInputBytes: 4096,
    maxOutputTokens: 4096,
    timeoutMs: 60_000,
    maxTitleBytes: 80,
    fallbackMaxWords: 5,
    fallbackMaxBytes: 40,
  })
  assert.ok(Object.isFrozen(DEFAULT_TITLE_SYNC_CONFIG))
})

test('resolveTitleSyncConfig 返回完整、冻结的配置', () => {
  const resolved = resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG })
  assert.deepEqual({ ...resolved }, { ...DEFAULT_TITLE_SYNC_CONFIG })
  assert.equal(Object.keys(resolved).length, 8)
  assert.ok(Object.isFrozen(resolved))
})

test('resolveTitleSyncConfig 拒绝非正整数的目标与 fallback 上限', () => {
  for (const field of ['targetWords', 'targetCjkCharacters', 'maxTitleBytes', 'fallbackMaxWords', 'fallbackMaxBytes']) {
    for (const value of [0, -1, 1.5]) {
      assert.throws(
        () => resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, [field]: value }),
        new RegExp(field),
        `${field}=${value}`,
      )
    }
  }
})

test('resolveTitleSyncConfig 拒绝 fallbackMaxBytes > maxTitleBytes', () => {
  assert.throws(
    () => resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, maxTitleBytes: 20, fallbackMaxBytes: 21 }),
    /fallbackMaxBytes must not exceed maxTitleBytes/,
  )
  assert.doesNotThrow(() =>
    resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, maxTitleBytes: 20, fallbackMaxBytes: 20 }),
  )
})

test('maxInputBytes：1..4096 可接受，0 与 >4096 被 resolver 和 schema 拒绝', () => {
  assert.equal(MAX_INPUT_BYTES, 4096)
  assert.equal(resolveTitleSyncConfig({ ...VALID, maxInputBytes: 1 }).maxInputBytes, 1)
  assert.equal(resolveTitleSyncConfig({ ...VALID, maxInputBytes: 4096 }).maxInputBytes, 4096)
  assert.equal(Config({ ...VALID, maxInputBytes: 4096 }).maxInputBytes, 4096)

  for (const maxInputBytes of [0, -1, 1.5, 4097, 32768]) {
    assert.throws(
      () => resolveTitleSyncConfig({ ...VALID, maxInputBytes }),
      /maxInputBytes/,
      `resolve ${maxInputBytes}`,
    )
    assert.throws(
      () => Config({ ...VALID, maxInputBytes }),
      /maxInputBytes/,
      `Config ${maxInputBytes}`,
    )
  }
  assert.throws(
    () => resolveTitleSyncConfig({ ...VALID, maxInputBytes: 4097 }),
    /must not exceed 4096/,
  )
  assert.throws(
    () => resolveTitleSyncConfig({ ...VALID, maxInputBytes: 0 }),
    /maxInputBytes must be a positive integer/,
  )
})

test('resolveTitleSyncConfig 把执行配置交给官方校验（未知键 / timeout / provider / maxOutputTokens）', () => {
  assert.throws(
    () => resolveTitleSyncConfig({ ...VALID, maxOutputTokens: 0 }),
    /maxOutputTokens/,
  )
  assert.throws(
    () => resolveTitleSyncConfig({ ...VALID, timeoutMs: Number.MAX_SAFE_INTEGER }),
    /timeoutMs/,
  )
  assert.throws(
    () => resolveTitleSyncConfig({ ...VALID, timeoutMs: 0 }),
    /timeoutMs/,
  )
  assert.throws(
    () => resolveTitleSyncConfig({ ...VALID, unexpected: 1 }),
    /unknown config key/,
  )
  assert.throws(
    () => resolveTitleSyncConfig({ ...VALID, provider: 'main' }),
    /provider/,
  )
  assert.throws(
    () => resolveTitleSyncConfig({ ...VALID, model: 'aux' }),
    /model/,
  )
})

test('resolveTitleSyncConfig 拒绝缺失/非对象配置', () => {
  assert.throws(() => resolveTitleSyncConfig(null), /configuration is required/)
  assert.throws(() => resolveTitleSyncConfig(undefined), /configuration is required/)
  const { targetWords: _targetWords, ...withoutTarget } = VALID
  assert.throws(() => resolveTitleSyncConfig(withoutTarget), /targetWords must be a positive integer/)
  const { fallbackMaxBytes: _fallback, ...withoutFallback } = VALID
  assert.throws(() => resolveTitleSyncConfig(withoutFallback), /fallbackMaxBytes must be a positive integer/)
})

test('Config schema：八字段都有默认值，显式值可覆盖，整数步长与边界校验', () => {
  assert.deepEqual({ ...Config({}) }, { ...DEFAULT_TITLE_SYNC_CONFIG })
  assert.equal(Config({ targetWords: 9 }).targetWords, 9)
  assert.equal(Config({ maxInputBytes: 100 }).maxInputBytes, 100)
  for (const [field, value] of [
    ['targetWords', 0],
    ['targetCjkCharacters', 1.5],
    ['maxInputBytes', 0],
    ['maxOutputTokens', 0],
    ['timeoutMs', 1.5],
    ['maxTitleBytes', 0],
    ['fallbackMaxWords', 0],
    ['fallbackMaxBytes', 0],
  ]) {
    assert.throws(() => Config({ ...VALID, [field]: value }), new RegExp(field), `${field}=${String(value)}`)
  }
})

test('index.ts 导出固定 name/inject 与兼容常量', () => {
  assert.equal(name, 'dsh-session-title-sync')
  assert.deepEqual([...inject], ['sessions', 'llm', 'sessionTitle'])
  // pin marker 字符串必须保持旧包记法，兼容旧日志里的 pin 记录。
  assert.equal(PIN_RECORD, 'plugin:dsh-subagent-title-sync/title-pin')
  assert.equal(AUTO_RECORD, 'plugin:dsh-session-title-sync/auto-title')
})
