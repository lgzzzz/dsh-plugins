import test from 'node:test'
import assert from 'node:assert/strict'
import { Config } from '../index.ts'
import { resolveConfig } from '../src/config.ts'

/** DSH 明文监听。 */
const plainRuntime = { host: '127.0.0.1', port: 3080, protocol: 'http' }

test('Config schema 不写死上游默认值，省略时跟随 DSH', () => {
  const raw = Config({})
  assert.equal(raw.targetHost, undefined)
  assert.equal(raw.targetPort, undefined)
  assert.equal(raw.targetProtocol, undefined)

  const config = resolveConfig(raw, plainRuntime)
  assert.equal(config.targetHost, '127.0.0.1')
  assert.equal(config.targetPort, 3080)
  assert.equal(config.targetProtocol, 'http')
  assert.equal(config.targetVerify, 'insecure')
  assert.equal(config.targetOrigin, 'http://127.0.0.1:3080')
})

test('Config schema 保留显式给出的上游设置', () => {
  const raw = Config({
    targetHost: 'app.example',
    targetPort: 443,
    targetProtocol: 'https',
    targetVerify: 'insecure',
  })
  assert.equal(raw.targetHost, 'app.example')
  assert.equal(raw.targetPort, 443)
  assert.equal(raw.targetProtocol, 'https')

  const config = resolveConfig(raw, plainRuntime)
  assert.equal(config.targetOrigin, 'https://app.example:443')
  assert.equal(config.targetVerify, 'insecure')
})
