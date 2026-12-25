/**
 * 客户端 SSE 事件订阅模块测试：用假 EventSource 验证同源 URL、帧校验、刷新时机、
 * 重连补偿、关闭清理与无 EventSource 环境降级；全部在 Node 中直接 import 源码执行。
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { API_PREFIX, API_ROUTES } from '../src/protocol.ts'
import { mailEventsUrl, parseInboxEvent, subscribeMailEvents } from '../src/client/mail-events.ts'

const VALID = { type: 'inbox', folder: 'INBOX', count: 123, at: '2026-01-01T00:00:00.000Z' }

class FakeEventSource {
  constructor(url) {
    this.url = url
    this.closeCalls = 0
    this.listeners = new Map()
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type).add(listener)
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener)
  }

  close() {
    this.closeCalls += 1
  }

  listenerCount(type) {
    return this.listeners.get(type)?.size ?? 0
  }

  emit(type, event = {}) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event)
  }
}

function fakeFactory() {
  const instances = []
  const createEventSource = (url) => {
    const source = new FakeEventSource(url)
    instances.push(source)
    return source
  }
  return { createEventSource, instances }
}

test('mail-events：连接同源 `${API_PREFIX}/events`（/email-api/events）', () => {
  assert.equal(API_PREFIX, '/email-api')
  assert.equal(API_ROUTES.events, '/events')
  assert.equal(mailEventsUrl(), '/email-api/events')

  const { createEventSource, instances } = fakeFactory()
  const close = subscribeMailEvents(() => {}, { createEventSource })
  assert.equal(instances.length, 1, '一次订阅只建立一条连接')
  assert.equal(instances[0].url, `${API_PREFIX}/events`)
  assert.equal(instances[0].url, '/email-api/events')
  assert.equal(instances[0].listenerCount('open'), 1)
  assert.equal(instances[0].listenerCount('message'), 1)
  assert.equal(instances[0].listenerCount('error'), 1)
  close()
})

test('parseInboxEvent：只接受 type/folder/count/at 形状合法的 inbox 事件', () => {
  assert.deepEqual(parseInboxEvent(JSON.stringify(VALID)), VALID)
  // 多余字段被丢弃，只保留协议字段。
  assert.deepEqual(parseInboxEvent(JSON.stringify({ ...VALID, extra: true })), VALID)

  const invalid = [
    'not json',
    '',
    'null',
    '[]',
    '"inbox"',
    '{}',
    JSON.stringify({ ...VALID, type: 'other' }),
    JSON.stringify({ ...VALID, folder: 12 }),
    JSON.stringify({ ...VALID, folder: null }),
    JSON.stringify({ ...VALID, count: '123' }),
    JSON.stringify({ ...VALID, count: null }),
    // JSON.parse 会把 1e999 解析成 Infinity，不是有限数字。
    '{"type":"inbox","folder":"INBOX","count":1e999,"at":"2026-01-01T00:00:00.000Z"}',
    JSON.stringify({ ...VALID, at: 1 }),
    JSON.stringify({ ...VALID, at: null }),
    undefined,
    null,
    42,
    { type: 'inbox', folder: 'INBOX', count: 1, at: 'x' },
  ]
  for (const raw of invalid) {
    assert.equal(parseInboxEvent(raw), null, `应忽略非法帧：${String(raw)}`)
  }
})

test('parseInboxEvent：reason 只接受 snapshot/new，保留在结果里；旧宿主缺少时保持 undefined', () => {
  const legacy = parseInboxEvent(JSON.stringify(VALID))
  assert.ok(legacy !== null)
  assert.deepEqual(legacy, VALID)
  assert.equal(legacy.reason, undefined, '缺少 reason 的旧宿主事件不得被当成新邮件')

  const fresh = { ...VALID, reason: 'new' }
  assert.deepEqual(parseInboxEvent(JSON.stringify(fresh)), fresh)
  const snapshot = { ...VALID, reason: 'snapshot' }
  assert.deepEqual(parseInboxEvent(JSON.stringify(snapshot)), snapshot)
  // reason 之外的多余字段仍然丢弃。
  assert.deepEqual(
    parseInboxEvent(JSON.stringify({ ...fresh, extra: true })),
    fresh,
  )

  for (const reason of ['other', '', null, 1, true, {}, []]) {
    assert.equal(
      parseInboxEvent(JSON.stringify({ ...VALID, reason })),
      null,
      `非法 reason 应忽略：${String(reason)}`,
    )
  }
})

test('subscribeMailEvents：snapshot / new 事件原样传给回调，重连 null 仍触发', () => {
  const { createEventSource, instances } = fakeFactory()
  const calls = []
  const close = subscribeMailEvents((event) => { calls.push(event) }, { createEventSource })
  const source = instances[0]
  const snapshot = { ...VALID, count: 123, reason: 'snapshot' }
  const fresh = { ...VALID, count: 124, reason: 'new' }

  source.emit('open')
  source.emit('message', { data: JSON.stringify(snapshot) })
  source.emit('message', { data: JSON.stringify(fresh) })
  source.emit('open')
  assert.deepEqual(calls, [snapshot, fresh, null])
  close()
})

test('subscribeMailEvents：合法 inbox 事件触发刷新，坏帧 / 无关帧 / onerror 静默忽略', () => {
  const { createEventSource, instances } = fakeFactory()
  const calls = []
  const close = subscribeMailEvents((event) => { calls.push(event) }, { createEventSource })
  const source = instances[0]

  source.emit('open')
  assert.deepEqual(calls, [], '首个 open 不触发刷新')

  source.emit('message', { data: JSON.stringify(VALID) })
  assert.deepEqual(calls, [VALID])

  // 坏 JSON、坏形状、非 inbox 类型、空事件都不得触发刷新或抛错。
  const badFrames = [
    'not json',
    '',
    'null',
    '[]',
    JSON.stringify({ type: 'other', folder: 'INBOX', count: 1, at: 't' }),
    JSON.stringify({ type: 'inbox', folder: 'INBOX', count: '1', at: 't' }),
    JSON.stringify({ type: 'inbox', folder: 'INBOX', at: 't' }),
    JSON.stringify({ type: 'inbox', folder: 'INBOX', count: 1 }),
    '{"type":"inbox","folder":"INBOX","count":1e999,"at":"t"}',
  ]
  for (const data of badFrames) source.emit('message', { data })
  source.emit('message')
  source.emit('message', {})
  source.emit('message', { data: undefined })
  assert.deepEqual(calls, [VALID], '坏帧应静默忽略')

  assert.doesNotThrow(() => source.emit('error', new Error('network')))
  assert.deepEqual(calls, [VALID], 'onerror 不触发刷新也不抛错')

  // 坏帧之后合法事件仍然正常触发。
  const next = { ...VALID, count: 124 }
  source.emit('message', { data: JSON.stringify(next) })
  assert.deepEqual(calls, [VALID, next])
  close()
})

test('subscribeMailEvents：首个 open 不刷新，之后每次重连 open 触发刷新（无 folder → null）', () => {
  const { createEventSource, instances } = fakeFactory()
  const calls = []
  const close = subscribeMailEvents((event) => { calls.push(event) }, { createEventSource })
  const source = instances[0]

  source.emit('open')
  assert.deepEqual(calls, [], '首次连接成功不刷新')

  source.emit('open')
  assert.deepEqual(calls, [null], '重连成功通知刷新，folder 由调用方按 INBOX 处理')

  source.emit('open')
  assert.deepEqual(calls, [null, null], '每次重连都刷新')
  close()
})

test('subscribeMailEvents：onerror 后由浏览器自动重连，重连 open 触发刷新', () => {
  const { createEventSource, instances } = fakeFactory()
  const calls = []
  const close = subscribeMailEvents((event) => { calls.push(event) }, { createEventSource })
  const source = instances[0]

  source.emit('open')
  source.emit('error')
  assert.deepEqual(calls, [])
  assert.equal(source.closeCalls, 0, '断线时不主动 close，交给 EventSource 自动重连')

  source.emit('open')
  assert.deepEqual(calls, [null])
  close()
})

test('subscribeMailEvents：close 移除监听并关闭连接，不再触发回调，重复关闭安全', () => {
  const { createEventSource, instances } = fakeFactory()
  const calls = []
  const close = subscribeMailEvents((event) => { calls.push(event) }, { createEventSource })
  const source = instances[0]
  source.emit('open')
  // 模拟浏览器/外部仍然持有旧监听器引用的最坏情况。
  const staleMessage = [...(source.listeners.get('message') ?? [])]

  close()
  assert.equal(source.closeCalls, 1)
  assert.equal(source.listenerCount('open'), 0)
  assert.equal(source.listenerCount('message'), 0)
  assert.equal(source.listenerCount('error'), 0)

  for (const listener of staleMessage) listener({ data: JSON.stringify(VALID) })
  source.emit('message', { data: JSON.stringify(VALID) })
  source.emit('open')
  source.emit('error')
  assert.deepEqual(calls, [], '关闭后不再刷新')

  close()
  assert.equal(source.closeCalls, 1, '重复 close 不再操作连接')
})

test('subscribeMailEvents：无 EventSource 环境安静降级；工厂抛错或返回 null 也不抛错', () => {
  const original = globalThis.EventSource
  try {
    delete globalThis.EventSource
    let called = false
    const close = subscribeMailEvents(() => { called = true })
    assert.equal(typeof close, 'function')
    assert.doesNotThrow(() => close())
    assert.equal(called, false)
  } finally {
    if (original === undefined) delete globalThis.EventSource
    else globalThis.EventSource = original
  }

  const closeNull = subscribeMailEvents(() => {}, { createEventSource: null })
  assert.doesNotThrow(() => closeNull())

  const closeReturnsNull = subscribeMailEvents(() => {}, { createEventSource: () => null })
  assert.doesNotThrow(() => closeReturnsNull())

  const closeThrows = subscribeMailEvents(() => {}, {
    createEventSource: () => { throw new Error('boom') },
  })
  assert.doesNotThrow(() => closeThrows())
})

test('subscribeMailEvents：未注入工厂时默认使用全局原生 EventSource', () => {
  const original = globalThis.EventSource
  const created = []
  class StubEventSource extends FakeEventSource {
    constructor(url) {
      super(url)
      created.push(this)
    }
  }
  globalThis.EventSource = StubEventSource
  try {
    const calls = []
    const close = subscribeMailEvents((event) => { calls.push(event) })
    assert.equal(created.length, 1)
    assert.equal(created[0].url, '/email-api/events')
    created[0].emit('open')
    created[0].emit('message', { data: JSON.stringify(VALID) })
    assert.deepEqual(calls, [VALID])
    close()
    assert.equal(created[0].closeCalls, 1)
  } finally {
    if (original === undefined) delete globalThis.EventSource
    else globalThis.EventSource = original
  }
})
