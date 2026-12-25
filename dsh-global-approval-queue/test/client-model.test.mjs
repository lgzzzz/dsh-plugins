/**
 * 浏览器纯逻辑：排序、倒计时、回答体与明文传输判定。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildAnswer,
  formatRemaining,
  isInsecureTransport,
  remainingMs,
  sortPrompts,
} from '../src/client/model.ts'

const prompt = (overrides = {}) => ({
  id: 'a',
  kind: 'password',
  command: 'id',
  cwd: '/tmp',
  hostLabel: null,
  user: 'lz',
  attempt: 1,
  maxAttempts: 3,
  lastError: null,
  reason: null,
  createdAt: 1000,
  remainingMs: 5000,
  requester: null,
  ...overrides,
})

test('sortPrompts 按创建时间升序，同时间按 id', () => {
  const sorted = sortPrompts([
    prompt({ id: 'c', createdAt: 3000 }),
    prompt({ id: 'b', createdAt: 1000 }),
    prompt({ id: 'a', createdAt: 1000 }),
  ])
  assert.deepEqual(sorted.map(item => item.id), ['a', 'b', 'c'])
  assert.deepEqual(sorted.map(item => item.createdAt), [1000, 1000, 3000])
})

test('remainingMs 基于收到时间与服务器剩余时间，降到 0 为止', () => {
  assert.equal(remainingMs(prompt(), 10_000, 10_000), 5000)
  assert.equal(remainingMs(prompt(), 10_000, 12_000), 3000)
  assert.equal(remainingMs(prompt(), 10_000, 20_000), 0)
})

test('formatRemaining 输出 mm:ss 并向上取整', () => {
  assert.equal(formatRemaining(0), '0:00')
  assert.equal(formatRemaining(-100), '0:00')
  assert.equal(formatRemaining(1), '0:01')
  assert.equal(formatRemaining(1000), '0:01')
  assert.equal(formatRemaining(1001), '0:02')
  assert.equal(formatRemaining(61_000), '1:01')
  assert.equal(formatRemaining(180_000), '3:00')
})

test('buildAnswer 按提示类型生成请求体，并拒绝无效动作 / 空密码', () => {
  const passwordPrompt = prompt()
  assert.deepEqual(buildAnswer(passwordPrompt, 'cancel', 'pw'), { id: 'a', action: 'cancel' })
  assert.deepEqual(buildAnswer(passwordPrompt, 'submit', 'pw'), { id: 'a', action: 'submit', password: 'pw' })
  assert.equal(buildAnswer(passwordPrompt, 'submit', ''), null)
  assert.equal(buildAnswer(passwordPrompt, 'confirm', 'pw'), null)

  const confirmPrompt = prompt({ kind: 'confirm', reason: 'root', attempt: 1, maxAttempts: 1 })
  assert.deepEqual(buildAnswer(confirmPrompt, 'confirm', ''), { id: 'a', action: 'confirm' })
  assert.deepEqual(buildAnswer(confirmPrompt, 'cancel', ''), { id: 'a', action: 'cancel' })
  assert.equal(buildAnswer(confirmPrompt, 'submit', 'pw'), null)
})

test('isInsecureTransport 只把非本机明文 HTTP 判为不安全', () => {
  assert.equal(isInsecureTransport('https:', 'example.com'), false)
  assert.equal(isInsecureTransport('http:', 'localhost'), false)
  assert.equal(isInsecureTransport('http:', '127.0.0.1'), false)
  assert.equal(isInsecureTransport('http:', '::1'), false)
  assert.equal(isInsecureTransport('http:', '[::1]'), false)
  assert.equal(isInsecureTransport('http:', '192.168.1.20'), true)
  assert.equal(isInsecureTransport('http:', 'EXAMPLE.COM'), true)
  assert.equal(isInsecureTransport('http:', '127.0.0.2'), true)
})
