/**
 * src/persist.ts 的 createStoredTitleWriter 单测：通过假 SessionPersistence
 * 验证 open('write') → read → append([AUTO_RECORD, session/title], marker-first、seq 连续) →
 * flush → close，以及 service 缺席 / 中途失败时的拒绝与 close。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createStoredTitleWriter } from '../src/persist.ts'
import { AUTO_RECORD } from '../src/ids.ts'
import { createFakePersistence, makeSession, titleEvent, userMessageEvent } from './helpers.mjs'

test('createStoredTitleWriter：open write → read → append(marker-first, seq 0/1) → flush → close', async () => {
  const persistence = createFakePersistence()
  const requested = []
  const writer = createStoredTitleWriter({
    get(name) {
      requested.push(name)
      return persistence
    },
  })
  const session = makeSession('sess-1')

  await writer(session, 'Fix tests')

  assert.deepEqual(requested, ['sessionPersistence'])
  assert.deepEqual(persistence.calls.map(call => call.type), ['open', 'read', 'append', 'flush', 'close'])
  assert.deepEqual(persistence.calls[0], { type: 'open', id: 'sess-1', access: 'write' })

  const appended = persistence.calls[2].events
  assert.equal(appended.length, 2)
  // marker 先行：AUTO_RECORD 在前，titleSeq 指向紧随其后的标题 seq。
  assert.equal(appended[0].type, AUTO_RECORD)
  assert.equal(appended[0].type, 'plugin:dsh-session-title-sync/auto-title')
  assert.equal(appended[0].seq, 0)
  assert.equal(appended[0].ignorable, true)
  assert.deepEqual(appended[0].data, { titleSeq: 1 })
  assert.equal(typeof appended[0].time, 'number')
  assert.equal(appended[1].type, 'session/title')
  assert.equal(appended[1].seq, 1)
  assert.equal(appended[1].time, appended[0].time)
  assert.equal(appended[1].data.title, 'Fix tests')
  assert.deepEqual(appended[1].data.messageSeqs, [])
  assert.deepEqual(appended[1].data.source, { kind: 'user' })
  // marker.seq = last+1，title.seq = last+2，marker.titleSeq === title.seq。
  assert.equal(appended[0].seq + 1, appended[1].seq)
  assert.equal(appended[0].data.titleSeq, appended[1].seq)
  assert.equal(persistence.closeCount, 1)
})

test('createStoredTitleWriter：marker seq 取 read 日志最后一个 seq + 1，title seq = last + 2', async () => {
  const persistence = createFakePersistence({
    events: [
      userMessageEvent(0, { text: 'Old input' }),
      titleEvent(4, { title: 'Old title', messageSeqs: [], source: { kind: 'user' } }),
    ],
  })
  const writer = createStoredTitleWriter({ get: () => persistence })

  await writer(makeSession('sess-2'), 'Next title')

  const appended = persistence.calls.find(call => call.type === 'append').events
  assert.equal(appended.length, 2)
  assert.equal(appended[0].type, AUTO_RECORD)
  assert.equal(appended[0].seq, 5)
  assert.equal(appended[0].ignorable, true)
  assert.deepEqual(appended[0].data, { titleSeq: 6 })
  assert.equal(appended[1].type, 'session/title')
  assert.equal(appended[1].seq, 6)
  assert.equal(appended[1].data.title, 'Next title')
  assert.deepEqual(appended[1].data.messageSeqs, [])
  assert.deepEqual(appended[1].data.source, { kind: 'user' })
  assert.equal(appended[0].data.titleSeq, appended[1].seq)
  assert.deepEqual(persistence.calls.map(call => call.type), ['open', 'read', 'append', 'flush', 'close'])
})

test('createStoredTitleWriter：sessionPersistence service 缺席时拒绝', async () => {
  let gets = 0
  const writer = createStoredTitleWriter({
    get() {
      gets += 1
      return undefined
    },
  })
  await assert.rejects(
    () => writer(makeSession('sess-3'), 'Title'),
    /sessionPersistence service is unavailable/,
  )
  assert.equal(gets, 1)
})

test('createStoredTitleWriter：flush 失败仍 close，并把错误抛出', async () => {
  const persistence = createFakePersistence({ fail: { flush: new Error('flush failed') } })
  const writer = createStoredTitleWriter({ get: () => persistence })

  await assert.rejects(() => writer(makeSession('sess-4'), 'Title'), /flush failed/)
  assert.deepEqual(persistence.calls.map(call => call.type), ['open', 'read', 'append', 'flush', 'close'])
  assert.equal(persistence.closeCount, 1)
})

test('createStoredTitleWriter：open 失败不 close（没有 handle）', async () => {
  const persistence = createFakePersistence({ fail: { open: new Error('write lock busy') } })
  const writer = createStoredTitleWriter({ get: () => persistence })

  await assert.rejects(() => writer(makeSession('sess-5'), 'Title'), /write lock busy/)
  assert.deepEqual(persistence.calls.map(call => call.type), ['open'])
  assert.equal(persistence.closeCount, 0)
})
