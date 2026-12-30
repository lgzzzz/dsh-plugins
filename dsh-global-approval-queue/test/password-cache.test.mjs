/**
 * sudo 密码短期缓存：键构造、TTL 边界、覆盖重置、关闭与清理。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DEFAULT_CONFIG, resolveConfig } from '../src/host/config.ts'
import { createPasswordCache, passwordCacheKey } from '../src/host/password-cache.ts'

test('默认配置 15 分钟，支持覆盖与 0–1 小时边界', () => {
  assert.equal(DEFAULT_CONFIG.passwordCacheTtlMs, 900_000)
  assert.equal(resolveConfig({}).passwordCacheTtlMs, 900_000)
  assert.equal(resolveConfig({ passwordCacheTtlMs: 60_000 }).passwordCacheTtlMs, 60_000)
  assert.equal(resolveConfig({ passwordCacheTtlMs: 0 }).passwordCacheTtlMs, 0)
  assert.equal(resolveConfig({ passwordCacheTtlMs: 3_600_000 }).passwordCacheTtlMs, 3_600_000)
  assert.throws(() => resolveConfig({ passwordCacheTtlMs: -1 }))
  assert.throws(() => resolveConfig({ passwordCacheTtlMs: 3_600_001 }))
})

test('缓存键按执行目标与用户区分', () => {
  assert.equal(passwordCacheKey(undefined, 'lz'), passwordCacheKey(undefined, 'lz'))
  assert.notEqual(passwordCacheKey(undefined, 'lz'), passwordCacheKey(undefined, 'root'))
  assert.notEqual(passwordCacheKey(undefined, 'lz'), passwordCacheKey('build', 'lz'))
  assert.notEqual(passwordCacheKey('build', 'lz'), passwordCacheKey('other', 'lz'))
})

test('TTL 内可读取，到过期时刻立即失效；读取不延长有效期', () => {
  let now = 1_000
  const cache = createPasswordCache({ ttlMs: 1_000, now: () => now })
  assert.equal(cache.ttlMs, 1_000)
  cache.set('k', 'secret-pw')
  assert.equal(cache.get('k'), 'secret-pw')
  now = 1_999
  assert.equal(cache.get('k'), 'secret-pw')
  assert.equal(cache.get('k'), 'secret-pw', '重复读取不延长 TTL')
  now = 2_000
  assert.equal(cache.get('k'), undefined)
  cache.dispose()
})

test('覆盖写入会重置过期时间', () => {
  let now = 0
  const cache = createPasswordCache({ ttlMs: 1_000, now: () => now })
  cache.set('k', 'old-pw')
  now = 800
  cache.set('k', 'new-pw')
  now = 1_500
  assert.equal(cache.get('k'), 'new-pw', '旧截止点不应删除新密码')
  now = 1_799
  assert.equal(cache.get('k'), 'new-pw')
  now = 1_800
  assert.equal(cache.get('k'), undefined)
  cache.dispose()
})

test('ttl <= 0 或非法 TTL 关闭缓存', () => {
  for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const cache = createPasswordCache({ ttlMs, now: () => 0 })
    assert.equal(cache.ttlMs, 0)
    cache.set('k', 'secret-pw')
    assert.equal(cache.get('k'), undefined)
    cache.dispose()
  }
})

test('delete / clear / dispose 立即清除并取消定时器', () => {
  let now = 0
  const cache = createPasswordCache({ ttlMs: 1_000, now: () => now })
  cache.set('a', '1')
  cache.set('b', '2')
  cache.delete('a')
  assert.equal(cache.get('a'), undefined)
  assert.equal(cache.get('b'), '2')
  cache.set('a', '1')
  cache.clear()
  assert.equal(cache.get('a'), undefined)
  assert.equal(cache.get('b'), undefined)

  cache.set('c', '3')
  cache.dispose()
  assert.equal(cache.get('c'), undefined)
  cache.set('d', '4')
  assert.equal(cache.get('d'), undefined, 'dispose 之后不再接受新密码')
  cache.dispose()
})

test('过期定时器 unref，不拖住进程退出', () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const moduleUrl = pathToFileURL(resolve(here, '../src/host/password-cache.ts')).href
  const script = `import { createPasswordCache } from ${JSON.stringify(moduleUrl)}; const cache = createPasswordCache({ ttlMs: 60000 }); cache.set('k', 'secret-pw');`
  const started = Date.now()
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5_000,
  })
  assert.equal(result.error, undefined, `子进程不应被定时器拖住: ${String(result.error)}`)
  assert.equal(result.status, 0, result.stderr)
  assert.ok(Date.now() - started < 4_000)
})
