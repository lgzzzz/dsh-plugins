import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CodeIntelRequestError,
  LspConnectionManager,
  NORMAL_CLOSE_CODE,
  errorInfoOf,
  parseHostMessage,
  reconnectDelayMs,
} from '../../../src/client/shell/connection.ts'

const ADDR_A = 'dsh-resource://file/session/s1/src/a.ts'
const ADDR_B = 'dsh-resource://file/session/s1/src/b.ts'
const BASE = 'http://127.0.0.1:3080/'

class FakeSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.sent = []
    this.closeCalls = []
    this.listeners = { open: new Set(), message: new Set(), close: new Set(), error: new Set() }
  }

  addEventListener(type, listener) { this.listeners[type].add(listener) }
  removeEventListener(type, listener) { this.listeners[type].delete(listener) }

  send(data) {
    if (this.readyState !== 1) throw new Error('socket is not open')
    this.sent.push(JSON.parse(data))
  }

  close(code, reason) {
    this.closeCalls.push({ code, reason })
    this.readyState = 3
  }

  emit(type, event) {
    for (const listener of [...this.listeners[type]]) listener(event)
  }

  open() {
    this.readyState = 1
    this.emit('open', {})
  }

  message(value) {
    this.emit('message', { data: typeof value === 'string' ? value : JSON.stringify(value) })
  }

  serverClose(code = 1006, reason = '') {
    this.readyState = 3
    this.emit('close', { code, reason })
  }
}

function createTimers() {
  let now = 0
  let seq = 1
  const scheduled = new Map()
  return {
    now: () => now,
    setTimeout(callback, delayMs) {
      const id = seq++
      scheduled.set(id, { at: now + delayMs, callback })
      return id
    },
    clearTimeout(id) { scheduled.delete(id) },
    pending() {
      return [...scheduled.values()].sort((left, right) => left.at - right.at)
    },
    advance(ms) {
      const target = now + ms
      for (;;) {
        const due = [...scheduled.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((left, right) => left[1].at - right[1].at || left[0] - right[0])
        if (due.length === 0) break
        const [id, timer] = due[0]
        scheduled.delete(id)
        now = timer.at
        timer.callback()
      }
      now = target
    },
  }
}

function createEventTarget() {
  const listeners = new Map()
  return {
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set()
      listeners.set(type, set)
      set.add(listener)
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener)
    },
    fire(type) {
      for (const listener of [...(listeners.get(type) ?? [])]) listener()
    },
    count(type) { return listeners.get(type)?.size ?? 0 },
  }
}

function createHarness(options = {}) {
  const sockets = []
  const timers = createTimers()
  const manager = new LspConnectionManager({
    createSocket: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
    timers,
    random: () => 0.5,
    baseUrl: () => BASE,
    ...options,
  })
  return {
    manager,
    sockets,
    timers,
    socket: () => sockets[sockets.length - 1],
  }
}

function sentOfType(socket, type) {
  return socket.sent.filter(message => message.type === type)
}

test('lazy connect, reference-counted document subscriptions, and cleanup on last release', () => {
  const harness = createHarness()
  const { manager, sockets, socket } = harness
  assert.equal(sockets.length, 0)

  const first = new AbortController()
  manager.acquire('tab-1', ADDR_A, first.signal)
  assert.equal(sockets.length, 1)
  assert.equal(socket().url, 'ws://127.0.0.1:3080/code-intel/lsp')
  assert.equal(manager.getSnapshot().connection.phase, 'connecting')

  socket().open()
  assert.deepEqual(socket().sent, [{ type: 'open', address: ADDR_A }])
  assert.equal(manager.getSnapshot().connection.phase, 'open')

  // A second tab on the same address shares the open; a new address opens once.
  const second = new AbortController()
  const third = new AbortController()
  manager.acquire('tab-2', ADDR_A, second.signal)
  manager.acquire('tab-3', ADDR_B, third.signal)
  assert.deepEqual(sentOfType(socket(), 'open'), [
    { type: 'open', address: ADDR_A },
    { type: 'open', address: ADDR_B },
  ])
  assert.deepEqual(manager.activeTabs(), ['tab-1', 'tab-2', 'tab-3'])
  // Idempotent re-acquire of the same tab/signal.
  manager.acquire('tab-1', ADDR_A, first.signal)
  assert.equal(manager.activeTabs().length, 3)

  // Releasing one of two tabs on A keeps A open.
  first.abort()
  assert.deepEqual(sentOfType(socket(), 'close'), [])
  assert.ok(manager.getSnapshot().docs[ADDR_A])

  // Releasing B closes B; releasing the last A closes A and then the socket.
  third.abort()
  assert.deepEqual(sentOfType(socket(), 'close'), [{ type: 'close', address: ADDR_B }])
  second.abort()
  assert.deepEqual(sentOfType(socket(), 'close'), [
    { type: 'close', address: ADDR_B },
    { type: 'close', address: ADDR_A },
  ])
  assert.equal(manager.getSnapshot().connection.phase, 'idle')
  assert.deepEqual(manager.getSnapshot().docs, {})
  assert.equal(socket().closeCalls.at(-1).code, NORMAL_CLOSE_CODE)
})

test('acquiring with an already aborted signal does nothing', () => {
  const harness = createHarness()
  const aborted = new AbortController()
  aborted.abort()
  harness.manager.acquire('tab-1', ADDR_A, aborted.signal)
  assert.equal(harness.sockets.length, 0)
  assert.deepEqual(harness.manager.activeAddresses(), [])
})

test('document, diagnostics, file error/gone and recovery data flow', () => {
  const harness = createHarness()
  const { manager, socket } = harness
  const controller = new AbortController()
  manager.acquire('tab-1', ADDR_A, controller.signal)
  socket().open()

  socket().message({
    type: 'document', address: ADDR_A, profile: 'typescript', languageId: 'typescript',
    version: 1, text: 'const a = 1',
  })
  let doc = manager.getSnapshot().docs[ADDR_A]
  assert.deepEqual(doc.document, { text: 'const a = 1', version: 1, profile: 'typescript', languageId: 'typescript' })
  assert.equal(doc.fileError, null)
  assert.equal(doc.fileGone, false)

  socket().message({
    type: 'serverStatus', address: ADDR_A, profile: 'typescript',
    status: { state: 'ready', capabilities: { hover: true, definition: true, references: true, documentSymbol: true } },
  })
  assert.equal(doc = manager.getSnapshot().docs[ADDR_A], manager.getSnapshot().docs[ADDR_A])
  assert.equal(doc.serverStatus.state, 'ready')
  assert.equal(doc.serverStatus.capabilities.definition, true)

  socket().message({
    type: 'diagnostics', address: ADDR_A,
    diagnostics: [{
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      severity: 'error', message: 'bad',
    }],
  })
  assert.equal(manager.getSnapshot().docs[ADDR_A].diagnostics.length, 1)
  // Reload confirmation with identical text keeps diagnostics (no didChange was sent).
  socket().message({ type: 'documentChanged', address: ADDR_A, version: 1, text: 'const a = 1' })
  assert.equal(manager.getSnapshot().docs[ADDR_A].diagnostics.length, 1)
  // Changed text clears diagnostics until Host pushes the new set.
  socket().message({ type: 'documentChanged', address: ADDR_A, version: 2, text: 'const a = 2' })
  assert.equal(manager.getSnapshot().docs[ADDR_A].diagnostics.length, 0)
  socket().message({
    type: 'diagnostics', address: ADDR_A,
    diagnostics: [{
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      severity: 'warning', message: 'warn',
    }],
  })
  assert.equal(manager.getSnapshot().docs[ADDR_A].diagnostics.length, 1)
  // A restart status clears stale diagnostics until the Host resends them.
  socket().message({
    type: 'serverStatus', address: ADDR_A, profile: 'typescript',
    status: { state: 'starting', capabilities: { hover: false, definition: false, references: false, documentSymbol: false } },
  })
  assert.equal(manager.getSnapshot().docs[ADDR_A].diagnostics.length, 0)

  // fileGone shows an empty state but retains metadata for recovery.
  socket().message({ type: 'fileGone', address: ADDR_A })
  doc = manager.getSnapshot().docs[ADDR_A]
  assert.equal(doc.fileGone, true)
  assert.equal(doc.diagnostics.length, 0)
  assert.equal(doc.document.text, 'const a = 2')

  // documentChanged after fileGone recovers with updated text/version.
  socket().message({ type: 'documentChanged', address: ADDR_A, version: 3, text: 'const a = 3' })
  doc = manager.getSnapshot().docs[ADDR_A]
  assert.equal(doc.fileGone, false)
  assert.equal(doc.document.version, 3)
  assert.equal(doc.document.text, 'const a = 3')
  assert.equal(doc.document.languageId, 'typescript')

  // fileError wins until a new document arrives.
  socket().message({ type: 'fileError', address: ADDR_A, error: { code: 'file-not-found', message: 'gone' } })
  doc = manager.getSnapshot().docs[ADDR_A]
  assert.equal(doc.fileError.code, 'file-not-found')
  socket().message({ type: 'fileError', address: ADDR_A, error: { code: 'weird-code', message: 'x' } })
  assert.equal(manager.getSnapshot().docs[ADDR_A].fileError.code, 'internal')

  socket().message({
    type: 'document', address: ADDR_A, profile: 'typescript', languageId: 'typescript', version: 4, text: 'ok',
  })
  doc = manager.getSnapshot().docs[ADDR_A]
  assert.equal(doc.fileError, null)
  assert.equal(doc.document.version, 4)

  // Malformed frames and unknown addresses are ignored.
  socket().message('{not json')
  socket().message({ type: 'documentChanged', address: ADDR_B, version: 1, text: 'x' })
  socket().message({ type: 'bogus', address: ADDR_A })
  assert.equal(manager.getSnapshot().docs[ADDR_A].document.version, 4)
  assert.equal(manager.getSnapshot().docs[ADDR_B], undefined)
})

test('request ids, response routing, host errors, cancellation and mismatched kinds', async () => {
  const harness = createHarness()
  const { manager, socket } = harness
  const controller = new AbortController()
  manager.acquire('tab-1', ADDR_A, controller.signal)
  socket().open()

  const hoverPromise = manager.request(ADDR_A, { kind: 'hover', position: { line: 0, character: 0 } })
  const hover = sentOfType(socket(), 'request')[0]
  assert.equal(hover.id, '1')
  socket().message({ type: 'response', id: hover.id, ok: true, result: { kind: 'hover', value: { markdown: '**hi**' } } })
  assert.deepEqual(await hoverPromise, { markdown: '**hi**' })

  const definitionPromise = manager.request(ADDR_A, { kind: 'definition', position: { line: 0, character: 1 } })
  const definition = sentOfType(socket(), 'request')[1]
  assert.equal(definition.id, '2')
  socket().message({
    type: 'response', id: definition.id, ok: false,
    error: { code: 'server-crashed', message: 'boom' },
  })
  await assert.rejects(definitionPromise, (error) => {
    assert.ok(error instanceof CodeIntelRequestError)
    assert.equal(error.info.code, 'server-crashed')
    return true
  })

  const cancelController = new AbortController()
  const referencesPromise = manager.request(
    ADDR_A,
    { kind: 'references', position: { line: 0, character: 0 }, includeDeclaration: true },
    { signal: cancelController.signal },
  )
  const references = sentOfType(socket(), 'request')[2]
  assert.equal(references.id, '3')
  cancelController.abort()
  assert.deepEqual(socket().sent.at(-1), { type: 'cancel', id: '3' })
  await assert.rejects(referencesPromise, error => error.info.code === 'request-cancelled')
  // A late response for a cancelled request is ignored.
  socket().message({
    type: 'response', id: '3', ok: true,
    result: { kind: 'references', value: { items: [], total: 0, truncated: false } },
  })

  const mismatchPromise = manager.request(ADDR_A, { kind: 'hover', position: { line: 0, character: 0 } })
  const mismatch = sentOfType(socket(), 'request')[3]
  socket().message({ type: 'response', id: mismatch.id, ok: true, result: { kind: 'definition', value: { items: [], truncated: false } } })
  await assert.rejects(mismatchPromise, error => error.info.code === 'internal')

  // Requesting an unsubscribed address fails locally without sending.
  await assert.rejects(
    manager.request(ADDR_B, { kind: 'hover', position: { line: 0, character: 0 } }),
    error => error.info.code === 'not-open',
  )
})

test('connection loss rejects pending requests, reconnects with backoff and reopens active documents', async () => {
  const harness = createHarness()
  const { manager, sockets, socket, timers } = harness
  const first = new AbortController()
  const second = new AbortController()
  manager.acquire('tab-1', ADDR_A, first.signal)
  manager.acquire('tab-2', ADDR_B, second.signal)
  socket().open()
  socket().message({
    type: 'document', address: ADDR_A, profile: 'typescript', languageId: 'typescript', version: 1, text: 'keep me',
  })
  socket().message({
    type: 'serverStatus', address: ADDR_A, profile: 'typescript',
    status: { state: 'ready', capabilities: { hover: true, definition: true, references: true, documentSymbol: true } },
  })
  const pending = manager.request(ADDR_A, { kind: 'hover', position: { line: 0, character: 0 } })
  const oldSocket = socket()
  oldSocket.serverClose(1006, 'server down')

  await assert.rejects(pending, error => error.info.code === 'request-failed')
  assert.equal(manager.getSnapshot().connection.phase, 'reconnecting')
  assert.equal(manager.getSnapshot().connection.attempt, 1)
  assert.equal(timers.pending().length, 1)
  assert.equal(timers.pending()[0].at, 500)
  assert.equal(sockets.length, 1)
  // Content is kept; stale capabilities are cleared on reconnect.
  assert.equal(manager.getSnapshot().docs[ADDR_A].document.text, 'keep me')

  // Advance to the scheduled reconnect.
  timers.advance(500)
  assert.equal(sockets.length, 2)
  assert.equal(socket().url, 'ws://127.0.0.1:3080/code-intel/lsp')
  assert.equal(manager.getSnapshot().connection.phase, 'connecting')
  socket().open()
  assert.equal(manager.getSnapshot().connection.phase, 'open')
  assert.equal(manager.getSnapshot().connection.attempt, 0)
  assert.deepEqual(sentOfType(socket(), 'open'), [
    { type: 'open', address: ADDR_A },
    { type: 'open', address: ADDR_B },
  ])
  assert.equal(sentOfType(socket(), 'request').length, 0, 'old requests are not replayed')
  assert.equal(manager.getSnapshot().docs[ADDR_A].document.text, 'keep me')
  assert.equal(manager.getSnapshot().docs[ADDR_A].serverStatus.state, 'starting')
  assert.equal(manager.getSnapshot().docs[ADDR_A].serverStatus.capabilities.definition, false)

  // Stale socket events are ignored by generation.
  oldSocket.message({
    type: 'documentChanged', address: ADDR_A, version: 99, text: 'stale',
  })
  assert.equal(manager.getSnapshot().docs[ADDR_A].document.version, 1)

  // A request on the new connection starts ids from 1 again.
  const fresh = manager.request(ADDR_A, { kind: 'hover', position: { line: 0, character: 0 } })
  assert.equal(sentOfType(socket(), 'request')[0].id, '1')
  socket().message({ type: 'response', id: '1', ok: true, result: { kind: 'hover', value: null } })
  assert.equal(await fresh, null)

  // A failure after a successful connection starts the backoff from attempt 1 again.
  socket().serverClose(1006)
  assert.equal(manager.getSnapshot().connection.attempt, 1)
  assert.equal(timers.pending()[0].at - timers.now(), 500)
  // A failed reconnect before open counts as consecutive failure 2 (doubled delay).
  timers.advance(500)
  socket().serverClose(1006)
  assert.equal(manager.getSnapshot().connection.attempt, 2)
  assert.equal(timers.pending()[0].at - timers.now(), 1000)
})

test('exponential backoff with jitter and cap', () => {
  const random = 0.5
  assert.equal(reconnectDelayMs(1, () => random), 500)
  assert.equal(reconnectDelayMs(2, () => random), 1000)
  assert.equal(reconnectDelayMs(3, () => random), 2000)
  assert.equal(reconnectDelayMs(4, () => random), 4000)
  assert.equal(reconnectDelayMs(5, () => random), 8000)
  assert.equal(reconnectDelayMs(6, () => random), 12_000)
  assert.equal(reconnectDelayMs(20, () => random), 12_000)
  // Jitter keeps delays bounded and never negative.
  assert.equal(reconnectDelayMs(1, () => 0, 500, 12_000, 0.25), 375)
  assert.equal(reconnectDelayMs(1, () => 0.999999, 500, 12_000, 0.25), 625)
  assert.equal(reconnectDelayMs(1, () => 1, 500, 12_000, 0.25), 625)
})

test('online and visibility events retry before the backoff timer', () => {
  const online = createEventTarget()
  const visibility = Object.assign(createEventTarget(), { visibilityState: 'visible' })
  const harness = createHarness({ onlineTarget: online, visibilityTarget: visibility })
  const { manager, sockets, socket, timers } = harness
  const controller = new AbortController()
  manager.acquire('tab-1', ADDR_A, controller.signal)
  socket().open()
  socket().serverClose(1006)
  assert.equal(timers.pending().length, 1)

  online.fire('online')
  assert.equal(sockets.length, 2)
  assert.equal(timers.pending().length, 0)
  socket().open()

  // Hidden visibility changes do not reconnect; visible changes do.
  socket().serverClose(1006)
  assert.equal(timers.pending().length, 1)
  visibility.visibilityState = 'hidden'
  visibility.fire('visibilitychange')
  assert.equal(sockets.length, 2)
  assert.equal(timers.pending().length, 1)
  visibility.visibilityState = 'visible'
  visibility.fire('visibilitychange')
  assert.equal(sockets.length, 3)
  assert.equal(timers.pending().length, 0)
})

test('restart and reload messages, restart cancels pending and clears capabilities', async () => {
  const harness = createHarness()
  const { manager, socket } = harness
  const controller = new AbortController()
  manager.acquire('tab-1', ADDR_A, controller.signal)
  socket().open()
  socket().message({
    type: 'document', address: ADDR_A, profile: 'go', languageId: 'go', version: 1, text: 'package main',
  })
  socket().message({
    type: 'serverStatus', address: ADDR_A, profile: 'go',
    status: { state: 'ready', capabilities: { hover: true, definition: true, references: true, documentSymbol: true } },
  })

  assert.equal(manager.reload(ADDR_A), true)
  assert.deepEqual(socket().sent.at(-1), { type: 'reload', address: ADDR_A })
  assert.equal(manager.reload(ADDR_B), false)

  const pending = manager.request(ADDR_A, { kind: 'hover', position: { line: 0, character: 0 } })
  const pendingId = sentOfType(socket(), 'request')[0].id
  assert.equal(manager.restart(ADDR_A), true)
  assert.deepEqual(socket().sent.find(message => message.type === 'cancel'), { type: 'cancel', id: pendingId })
  assert.deepEqual(socket().sent.at(-1), { type: 'restart', address: ADDR_A })
  await assert.rejects(pending, error => error.info.code === 'request-cancelled')
  const doc = manager.getSnapshot().docs[ADDR_A]
  assert.equal(doc.serverStatus.state, 'starting')
  assert.equal(doc.serverStatus.capabilities.hover, false)
  assert.equal(doc.document.text, 'package main')
})

test('dispose closes the socket, rejects pending work and prevents further connections', async () => {
  const harness = createHarness()
  const { manager, socket, timers, sockets } = harness
  const controller = new AbortController()
  manager.acquire('tab-1', ADDR_A, controller.signal)
  socket().open()
  const pending = manager.request(ADDR_A, { kind: 'hover', position: { line: 0, character: 0 } })
  manager.dispose()
  await assert.rejects(pending, error => error.info.code === 'request-cancelled')
  assert.equal(socket().closeCalls.at(-1).code, NORMAL_CLOSE_CODE)
  assert.deepEqual(manager.getSnapshot().docs, {})
  assert.equal(manager.getSnapshot().connection.phase, 'idle')
  // Late socket events and timers do nothing.
  socket().serverClose(1006)
  timers.advance(60_000)
  assert.equal(sockets.length, 1)
  manager.acquire('tab-2', ADDR_A, new AbortController().signal)
  assert.equal(sockets.length, 1)
})

test('parseHostMessage validates frames and maps unknown error codes', () => {
  assert.equal(parseHostMessage(null), null)
  assert.equal(parseHostMessage({ type: 'document', address: ADDR_A, profile: 'go', languageId: 'go', version: 1, text: 'x' }).profile, 'go')
  assert.equal(parseHostMessage({ type: 'document', address: ADDR_A, profile: 'nope', languageId: 'go', version: 1, text: 'x' }), null)
  assert.equal(parseHostMessage({ type: 'document', address: ADDR_A, profile: 'go', languageId: 'nope', version: 1, text: 'x' }), null)
  assert.equal(parseHostMessage({ type: 'documentChanged', address: ADDR_A, version: 'x', text: '' }), null)
  assert.equal(parseHostMessage({ type: 'fileError', address: ADDR_A, error: { code: 'x', message: 'm' } }).error.code, 'internal')
  assert.equal(parseHostMessage({ type: 'serverStatus', address: ADDR_A, profile: 'go', status: { state: 'weird', capabilities: {} } }), null)
  const diagnostics = parseHostMessage({
    type: 'diagnostics', address: ADDR_A,
    diagnostics: [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 'warning', message: 'ok' },
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, severity: 'bad', message: 'drop' },
    ],
  })
  assert.equal(diagnostics.diagnostics.length, 1)
  assert.equal(parseHostMessage({ type: 'response', id: '1', ok: true, result: { kind: 'outline', value: {} } }), null)
})

test('errorInfoOf extracts request errors and falls back safely', () => {
  assert.equal(errorInfoOf(new CodeIntelRequestError({ code: 'request-timeout', message: 't' })).code, 'request-timeout')
  assert.equal(errorInfoOf(new Error('boom')).code, 'request-failed')
  assert.equal(errorInfoOf('boom').message, 'boom')
})
