import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatAuthority,
  isLoopbackHost,
  isRuntimeTarget,
  isWildcardHost,
  normalizeFingerprint,
  resolveConfig,
} from '../src/config.ts'
import { accessUrls, errorMessage } from '../src/net.ts'

/** DSH 用 --tls-cert 启动时的监听。 */
const secureRuntime = {
  host: '127.0.0.1',
  port: 3080,
  protocol: 'https',
  certFile: '/home/u/.dsh-web/tls/dsh.pem',
  keyFile: '/home/u/.dsh-web/tls/dsh.key',
}

/** DSH 明文监听。 */
const plainRuntime = { host: '127.0.0.1', port: 3080, protocol: 'http' }

test('默认配置跟随 DSH：HTTPS 上游 + 复用同一张证书的 HTTPS 监听', () => {
  const config = resolveConfig({}, secureRuntime)
  assert.equal(config.listenHost, '0.0.0.0')
  assert.equal(config.listenPort, 8080)
  assert.equal(config.targetHost, '127.0.0.1')
  assert.equal(config.targetPort, 3080)
  assert.equal(config.targetProtocol, 'https')
  assert.equal(config.targetAuthority, '127.0.0.1:3080')
  assert.equal(config.targetOrigin, 'https://127.0.0.1:3080')
  // 上游就是 DSH 自己且读得到证书：钉住那张证书。
  assert.equal(config.targetVerify, 'fingerprint')
  assert.equal(config.fingerprintFromRuntime, true)
  // 监听复用 DSH 的证书。
  assert.deepEqual(config.listenTls, {
    certFile: secureRuntime.certFile,
    keyFile: secureRuntime.keyFile,
  })
})

test('DSH 明文监听时默认明文监听与不校验上游', () => {
  const config = resolveConfig({}, plainRuntime)
  assert.equal(config.targetProtocol, 'http')
  assert.equal(config.targetOrigin, 'http://127.0.0.1:3080')
  assert.equal(config.targetVerify, 'insecure')
  assert.equal(config.listenTls, null)
})

test('config 支持字符串端口与方括号 IPv6', () => {
  const config = resolveConfig({
    listenHost: '[::1]',
    listenPort: '9090',
    targetHost: 'localhost',
    targetPort: '3123',
    targetVerify: 'insecure',
  }, secureRuntime)
  assert.equal(config.listenHost, '::1')
  assert.equal(config.listenPort, 9090)
  assert.equal(config.targetOrigin, 'https://localhost:3123')
  assert.equal(formatAuthority('::1', 8080), '[::1]:8080')
})

test('config 拒绝非法端口、空主机与指回自己的目标', () => {
  assert.throws(() => resolveConfig({ listenPort: 0.5 }), /listenPort/)
  assert.throws(() => resolveConfig({ listenPort: 70000 }), /listenPort/)
  assert.throws(() => resolveConfig({ targetPort: 0 }), /targetPort/)
  assert.throws(() => resolveConfig({ listenHost: 'http://127.0.0.1' }), /listenHost/)
  assert.throws(() => resolveConfig({ listenHost: '0.0.0.0', listenPort: 8080, targetPort: 8080 }), /指回/)
})

test('远程 HTTPS 上游必须显式配置校验方式', () => {
  assert.throws(
    () => resolveConfig({ targetHost: 'app.example', targetPort: 443 }, secureRuntime),
    /必须显式指定 targetVerify/,
  )
})

test('显式 caFile 切换到本地 CA 校验', () => {
  const config = resolveConfig({
    targetHost: 'app.example',
    targetPort: 443,
    caFile: '/etc/ssl/private-ca.pem',
  }, secureRuntime)
  assert.equal(config.targetVerify, 'ca')
  assert.equal(config.caFile, '/etc/ssl/private-ca.pem')
  assert.equal(config.fingerprintSha256, null)
  assert.equal(config.fingerprintFromRuntime, false)
})

test('显式指纹被规范化；ca 模式与指纹模式互斥', () => {
  const config = resolveConfig({
    targetHost: 'app.example',
    targetPort: 443,
    fingerprintSha256: 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899',
  }, secureRuntime)
  assert.equal(config.targetVerify, 'fingerprint')
  assert.equal(
    config.fingerprintSha256,
    'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99',
  )
  assert.throws(
    () => resolveConfig({
      targetHost: 'app.example',
      targetPort: 443,
      caFile: '/tmp/ca.pem',
      fingerprintSha256: 'aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899',
    }, secureRuntime),
    /fingerprint/,
  )
})

test('normalizeFingerprint 接受冒号与空格分隔', () => {
  const digits = 'AABBCCDDEEFF00112233445566778899AABBCCDDEEFF00112233445566778899'
  const colon = digits.match(/../g).join(':')
  assert.equal(normalizeFingerprint(colon), colon)
  assert.equal(normalizeFingerprint(digits.toLowerCase()), colon)
  assert.equal(normalizeFingerprint(''), null)
  assert.throws(() => normalizeFingerprint('abcd'), /64 位十六进制/)
})

test('listenTls: false 强制明文，对象用另一张证书', () => {
  assert.equal(resolveConfig({ listenTls: false }, secureRuntime).listenTls, null)
  const custom = resolveConfig({ listenTls: { certFile: '/c/a.pem', keyFile: '/c/a.key' } }, secureRuntime)
  assert.deepEqual(custom.listenTls, { certFile: '/c/a.pem', keyFile: '/c/a.key' })
  assert.throws(() => resolveConfig({ listenTls: { certFile: '/c/a.pem' } }), /同时给出/)
})

test('HTTPS 上游显式 insecure 仍然允许，明文上游不接受可校验模式', () => {
  assert.equal(resolveConfig({ targetVerify: 'insecure' }, secureRuntime).targetVerify, 'insecure')
  assert.throws(
    () => resolveConfig({ targetProtocol: 'http', targetVerify: 'ca', caFile: '/tmp/ca.pem' }, plainRuntime),
    /http/,
  )
})

test('通配监听列出回环地址且 URL 可解析', () => {
  const config = resolveConfig({ listenPort: 8080 }, secureRuntime)
  assert.equal(isWildcardHost(config.listenHost), true)
  const urls = accessUrls(config, config.listenPort)
  assert.ok(urls.includes('https://127.0.0.1:8080'))
  assert.equal(new Set(urls).size, urls.length)
  for (const url of urls) assert.equal(new URL(url).protocol, 'https:')
})

test('明文监听的访问地址是 http', () => {
  const config = resolveConfig({ listenPort: 8080 }, plainRuntime)
  for (const url of accessUrls(config, 8080)) assert.equal(new URL(url).protocol, 'http:')
})

test('具体监听只给该地址', () => {
  const config = resolveConfig({ listenHost: '127.0.0.1', listenPort: 8080 }, plainRuntime)
  assert.deepEqual(accessUrls(config, 8080), ['http://127.0.0.1:8080'])
})

test('回环判断覆盖 127/8、::1 与 localhost', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true)
  assert.equal(isLoopbackHost('127.10.20.30'), true)
  assert.equal(isLoopbackHost('[::1]'), true)
  assert.equal(isLoopbackHost('localhost'), true)
  assert.equal(isLoopbackHost('192.168.1.20'), false)
})

test('isRuntimeTarget 比较主机与端口', () => {
  assert.equal(isRuntimeTarget('127.0.0.1', 3080, secureRuntime), true)
  assert.equal(isRuntimeTarget('127.0.0.1', 3081, secureRuntime), false)
  assert.equal(isRuntimeTarget('127.0.0.2', 3080, secureRuntime), false)
})

test('错误文本带 code', () => {
  const error = new Error('listen EADDRINUSE')
  error.code = 'EADDRINUSE'
  assert.equal(errorMessage(error), 'EADDRINUSE: listen EADDRINUSE')
})
