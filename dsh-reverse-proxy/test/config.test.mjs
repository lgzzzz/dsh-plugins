import test from 'node:test'
import assert from 'node:assert/strict'
import { formatAuthority, isWildcardHost, resolveConfig } from '../src/config.ts'
import { accessUrls, errorMessage } from '../src/net.ts'

test('默认配置：0.0.0.0:8080 → 127.0.0.1:3080', () => {
  const config = resolveConfig({})
  assert.equal(config.listenHost, '0.0.0.0')
  assert.equal(config.listenPort, 8080)
  assert.equal(config.targetHost, '127.0.0.1')
  assert.equal(config.targetPort, 3080)
  assert.equal(config.targetAuthority, '127.0.0.1:3080')
  assert.equal(config.targetOrigin, 'http://127.0.0.1:3080')
})

test('config 支持字符串端口与方括号 IPv6', () => {
  const config = resolveConfig({
    listenHost: '[::1]',
    listenPort: '9090',
    targetHost: 'localhost',
    targetPort: '3123',
  })
  assert.equal(config.listenHost, '::1')
  assert.equal(config.listenPort, 9090)
  assert.equal(config.targetOrigin, 'http://localhost:3123')
  assert.equal(formatAuthority('::1', 8080), '[::1]:8080')
})

test('config 拒绝非法端口、空主机与指回自己的目标', () => {
  assert.throws(() => resolveConfig({ listenPort: 0.5 }), /listenPort/)
  assert.throws(() => resolveConfig({ listenPort: 70000 }), /listenPort/)
  assert.throws(() => resolveConfig({ targetPort: 0 }), /targetPort/)
  assert.throws(() => resolveConfig({ listenHost: 'http://127.0.0.1' }), /listenHost/)
  assert.throws(() => resolveConfig({ listenHost: '0.0.0.0', listenPort: 8080, targetPort: 8080 }), /指回/)
})

test('通配监听列出回环地址且 URL 可解析', () => {
  const config = resolveConfig({ listenPort: 8080 })
  assert.equal(isWildcardHost(config.listenHost), true)
  const urls = accessUrls(config, config.listenPort)
  assert.ok(urls.includes('http://127.0.0.1:8080'))
  assert.equal(new Set(urls).size, urls.length)
  for (const url of urls) assert.equal(new URL(url).protocol, 'http:')
})

test('具体监听只给该地址', () => {
  const config = resolveConfig({ listenHost: '127.0.0.1', listenPort: 8080 })
  assert.deepEqual(accessUrls(config, 8080), ['http://127.0.0.1:8080'])
})

test('错误文本带 code', () => {
  const error = new Error('listen EADDRINUSE')
  error.code = 'EADDRINUSE'
  assert.equal(errorMessage(error), 'EADDRINUSE: listen EADDRINUSE')
})
