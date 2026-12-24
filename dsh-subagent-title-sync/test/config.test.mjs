/**
 * 配置默认值与校验：执行限制交给官方 resolveSessionTitleLlmConfig，
 * 其余目标 / fallback 上限由本插件校验。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { Config, inject, name, OUR_PROVIDER_ID, PIN_RECORD } from '../index.ts'
import { DEFAULT_TITLE_SYNC_CONFIG, resolveTitleSyncConfig } from '../src/config.ts'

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

test('resolveTitleSyncConfig 把执行配置交给官方校验（未知键 / timeout / provider）', () => {
  assert.throws(
    () => resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, maxInputBytes: 0 }),
    /maxInputBytes/,
  )
  assert.throws(
    () => resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, maxOutputTokens: 0 }),
    /maxOutputTokens/,
  )
  assert.throws(
    () => resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, timeoutMs: Number.MAX_SAFE_INTEGER }),
    /timeoutMs/,
  )
  assert.throws(
    () => resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, unexpected: 1 }),
    /unknown config key/,
  )
  assert.throws(
    () => resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, provider: 'main' }),
    /provider/,
  )
})

test('index.ts 导出固定 name/inject，Config schema 用默认值补齐八个字段', () => {
  assert.equal(name, 'dsh-subagent-title-sync')
  assert.deepEqual([...inject], ['sessions', 'llm', 'sessionTitle'])
  // 旧 provider id 与 pin marker 名保留为公开常量；v4 后自动标题 source 不再用它们。
  assert.equal(OUR_PROVIDER_ID, 'dsh-subagent-title-sync')
  assert.equal(PIN_RECORD, 'plugin:dsh-subagent-title-sync/title-pin')
  assert.deepEqual({ ...Config({}) }, { ...DEFAULT_TITLE_SYNC_CONFIG })
  assert.equal(Config({ targetWords: 9 }).targetWords, 9)
})
