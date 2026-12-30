/**
 * 配置默认值与校验。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_CONFIG, Config, resolveConfig } from '../src/host/config.ts'

test('省略配置取默认值', () => {
  assert.deepEqual(resolveConfig(undefined), DEFAULT_CONFIG)
  assert.deepEqual(resolveConfig({}), DEFAULT_CONFIG)
})

test('显式字段覆盖默认值', () => {
  assert.deepEqual(resolveConfig({
    promptTimeoutMs: 120_000,
    maxPasswordAttempts: 5,
    passwordCacheTtlMs: 0,
    confirmWithoutPassword: false,
    redirectBashSudo: false,
  }), {
    promptTimeoutMs: 120_000,
    maxPasswordAttempts: 5,
    passwordCacheTtlMs: 0,
    confirmWithoutPassword: false,
    redirectBashSudo: false,
  })
})

test('密码缓存默认 15 分钟，允许 0 关闭与 1 小时上限', () => {
  assert.equal(DEFAULT_CONFIG.passwordCacheTtlMs, 900_000)
  assert.equal(resolveConfig({}).passwordCacheTtlMs, 900_000)
  assert.equal(resolveConfig({ passwordCacheTtlMs: 0 }).passwordCacheTtlMs, 0)
  assert.equal(resolveConfig({ passwordCacheTtlMs: 3_600_000 }).passwordCacheTtlMs, 3_600_000)
})

test('超出范围或类型错误被拒绝', () => {
  assert.throws(() => resolveConfig({ promptTimeoutMs: 999 }))
  assert.throws(() => resolveConfig({ maxPasswordAttempts: 0 }))
  assert.throws(() => resolveConfig({ maxPasswordAttempts: 11 }))
  assert.throws(() => resolveConfig({ passwordCacheTtlMs: -1 }))
  assert.throws(() => resolveConfig({ passwordCacheTtlMs: 3_600_001 }))
  assert.throws(() => resolveConfig({ passwordCacheTtlMs: '900000' }))
  assert.throws(() => resolveConfig({ confirmWithoutPassword: 'yes' }))
  assert.throws(() => resolveConfig({ redirectBashSudo: 1 }))
})

test('导出的 Config schema 存在', () => {
  assert.equal(typeof Config, 'function')
})
