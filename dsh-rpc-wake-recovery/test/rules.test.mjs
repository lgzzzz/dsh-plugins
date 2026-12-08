/**
 * 纯判定规则的单测：请求形态、可重放性、睡醒判定、重发条件。
 * 这些函数决定「拦哪条请求」和「什么时候重发」，判错会造成漏拦或误重发。
 */
import assert from 'node:assert/strict'
import {
  PROBE_INTERVAL_MS,
  UNARY_TIMEOUT_MS,
  WAKE_GAP_MS,
  isUnaryApiRequest,
  replayableBody,
  requestFact,
  shouldRetry,
  sleptBetween,
} from '../src/rules.ts'

const BASE = 'http://127.0.0.1:3080/'
const ORIGIN = 'http://127.0.0.1:3080'

const cases = []
const test = (name, fn) => { cases.push({ name, fn }) }

test('只拦 /api 通道上的 POST', () => {
  assert.equal(isUnaryApiRequest({ url: 'api/session/create', method: 'POST' }, BASE, ORIGIN), true)
  assert.equal(isUnaryApiRequest({ url: '/api/session/create', method: 'post' }, BASE, ORIGIN), true)
  assert.equal(isUnaryApiRequest({ url: 'api', method: 'POST' }, BASE, ORIGIN), true)
  // 非 POST、非该通道、跨源、前缀相近但不同的路径都不拦。
  assert.equal(isUnaryApiRequest({ url: 'api/session/create', method: 'GET' }, BASE, ORIGIN), false)
  assert.equal(isUnaryApiRequest({ url: 'assets/app.js', method: 'POST' }, BASE, ORIGIN), false)
  assert.equal(isUnaryApiRequest({ url: 'apix/thing', method: 'POST' }, BASE, ORIGIN), false)
  assert.equal(isUnaryApiRequest({ url: 'https://example.com/api/x', method: 'POST' }, BASE, ORIGIN), false)
})

test('安装前缀下的页面按同一前缀解析', () => {
  const base = 'http://127.0.0.1:3080/dsh/'
  // 相对的 `api/<endpoint>` 由浏览器按 baseURI 解析成 /dsh/api/...，命中。
  assert.equal(isUnaryApiRequest({ url: 'api/session/create', method: 'POST' }, base, ORIGIN), true)
  // 重复拼前缀、或落在前缀之外的路径都不命中。
  assert.equal(isUnaryApiRequest({ url: 'dsh/api/session/create', method: 'POST' }, base, ORIGIN), false)
  assert.equal(isUnaryApiRequest({ url: '/api/session/create', method: 'POST' }, base, ORIGIN), false)
})

test('畸形地址不抛异常', () => {
  assert.equal(isUnaryApiRequest({ url: 'http://[bad', method: 'POST' }, BASE, ORIGIN), false)
  assert.equal(isUnaryApiRequest({ url: 'api/x', method: 'POST' }, 'not a base', ORIGIN), false)
})

test('只有字符串正文可重放', () => {
  assert.equal(replayableBody('{"a":1}'), true)
  assert.equal(replayableBody(undefined), false)
  assert.equal(replayableBody(new FormData()), false)
  assert.equal(replayableBody(new URLSearchParams('a=1')), false)
})

test('睡醒判定：墙钟多走够阈值才算', () => {
  assert.equal(sleptBetween(60_000, 1_000), true)
  assert.equal(sleptBetween(1_000, 1_000), false)
  // 阈值边界：差一点不算，刚好够才算。跟随常量，改阈值不会让这条失效。
  assert.equal(sleptBetween(WAKE_GAP_MS - 1, 0), false)
  assert.equal(sleptBetween(WAKE_GAP_MS, 0), true)
  assert.equal(sleptBetween(WAKE_GAP_MS + 5_000, 5_000), true)
  assert.equal(sleptBetween(WAKE_GAP_MS + 1, 0), true)
  // 单调钟走得更快（时钟回拨或校准）不该判定为睡醒。
  assert.equal(sleptBetween(1_000, 30_000), false)
})

test('只重发一次，且不覆盖调用方取消', () => {
  assert.equal(shouldRetry(0, false, true), true)
  assert.equal(shouldRetry(1, false, true), false)
  assert.equal(shouldRetry(0, true, true), false)
  assert.equal(shouldRetry(0, false, false), false)
})

test('入参归一化覆盖字符串 / URL / Request 形态', () => {
  assert.deepEqual(requestFact('api/x', { method: 'POST' }), { url: 'api/x', method: 'POST' })
  assert.deepEqual(requestFact(new URL('http://h/api/x')), { url: 'http://h/api/x', method: 'GET' })
  const request = new Request('http://127.0.0.1:3080/api/x', { method: 'POST' })
  assert.deepEqual(requestFact(request), { url: 'http://127.0.0.1:3080/api/x', method: 'POST' })
})

test('三个阈值的量级与先后关系', () => {
  assert.ok(Number.isFinite(UNARY_TIMEOUT_MS) && UNARY_TIMEOUT_MS > 0)
  assert.ok(Number.isFinite(WAKE_GAP_MS) && WAKE_GAP_MS > 0)
  assert.ok(Number.isFinite(PROBE_INTERVAL_MS) && PROBE_INTERVAL_MS > 0)
  assert.ok(WAKE_GAP_MS < UNARY_TIMEOUT_MS, '唤醒判定必须比兜底超时更快，否则快速恢复没有意义')
  assert.ok(PROBE_INTERVAL_MS < WAKE_GAP_MS, '采样周期必须小于唤醒阈值，否则检测延迟接近两倍阈值')
})

let failed = 0
for (const { name, fn } of cases) {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}
console.log(`\n${cases.length - failed}/${cases.length} passed`)
if (failed > 0) process.exitCode = 1
