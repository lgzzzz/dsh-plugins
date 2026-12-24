/**
 * installTitleSync 的 Cordis 接线单测：ctx.on 的 session/event、session/disposed，
 * ctx.effect 卸载清理、apply 时补查、默认 getTitle/isLive 与默认 warn。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_TITLE_SYNC_CONFIG, resolveTitleSyncConfig } from '../src/config.ts'
import { AUTO_RECORD } from '../src/ids.ts'
import { installTitleSync } from '../src/sync.ts'
import {
  createFakePersistence,
  createFakeTimers,
  deferred,
  flush,
  makeSession,
  okResponse,
  pluginRecordEvent,
  requestHeaderEvent,
  titleEvent,
  titleSnapshot,
  userMessageEvent,
} from './helpers.mjs'

const configWith = (overrides = {}) =>
  resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, ...overrides })

/** 模拟 writeAutoRecord：把 AUTO_RECORD 记进（假）会话日志。 */
const recordAuto = (session, titleSeq) =>
  session.record(pluginRecordEvent(AUTO_RECORD, session.nextSeq, { titleSeq }))

/** 假 Cordis Context：on / effect / sessions / sessionTitle / logger / get。 */
function createFakeCtx(initialSessions = [], services = {}) {
  const listeners = new Map()
  const effects = []
  const warnings = []
  const state = { sessions: [...initialSessions], listed: 0 }
  const ctx = {
    on(event, callback) {
      const list = listeners.get(event) ?? []
      list.push(callback)
      listeners.set(event, list)
      return () => {
        listeners.set(event, (listeners.get(event) ?? []).filter(candidate => candidate !== callback))
      }
    },
    effect(callback, label) {
      const cleanup = callback()
      effects.push({ label, cleanup })
      return cleanup
    },
    sessions: {
      list() {
        state.listed += 1
        return state.sessions
      },
      get(id) {
        return state.sessions.find(session => session.id === id)
      },
    },
    sessionTitle: { get: session => session.title },
    logger: { warn: message => warnings.push(String(message)) },
    get(name) {
      return services[name]
    },
  }
  return { ctx, listeners, effects, warnings, state }
}

/** 触发某个 session 事件的所有监听器。 */
async function fire(harness, event, ...args) {
  for (const callback of harness.listeners.get(event) ?? []) await callback(...args)
}

/** 写入日志（准备事件用；不经 controller）。 */
function addEvent(session, event) {
  session.record(event)
  return event
}

test('installTitleSync 注册监听与 effect，apply 时按默认 startupScan 补查在线会话', async () => {
  const timers = createFakeTimers()
  const s = makeSession('s', { events: [userMessageEvent(1, { text: 'Bootstrap the parser' })] })
  const harness = createFakeCtx([s])
  const calls = []
  const controller = await installTitleSync(harness.ctx, configWith(), {
    writeAutoRecord: recordAuto,
    execute: async (request, prepared) => {
      calls.push({ request, prepared })
      return okResponse('Bootstrapped title')
    },
    delayMs: 40,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })

  assert.equal(harness.state.listed, 1)
  assert.equal(harness.listeners.get('session/event')?.length, 1)
  assert.equal(harness.listeners.get('session/disposed')?.length, 1)
  assert.equal(harness.effects.length, 1)
  assert.equal(harness.effects[0].label, 'dsh-session-title-sync lifecycle')
  assert.equal(controller.stateOf(s)?.scheduled, true)
  assert.equal(timers.size, 1)
  assert.deepEqual(timers.delays, [40])
  assert.equal(calls.length, 0)

  await timers.runAll()
  assert.equal(calls.length, 1)
  assert.equal(s.title.title, 'Bootstrapped title')
  assert.deepEqual(s.title.source, { kind: 'user' })
  assert.deepEqual(s.title.messageSeqs, [])
  assert.equal(s.events.some(event => event.type === 'session/title-llm-request'), false)

  // effect 的 cleanup 调 controller.dispose()
  assert.equal(typeof harness.effects[0].cleanup, 'function')
  harness.effects[0].cleanup()
  assert.equal(controller.stateOf(s), undefined)
  assert.equal(timers.size, 0)

  // 卸载后 controller 不再处理监听器送来的事件。
  const after = addEvent(s, userMessageEvent(s.nextSeq, { text: 'After dispose' }))
  await fire(harness, 'session/event', s, after)
  assert.equal(controller.stateOf(s), undefined)
  assert.equal(timers.size, 0)
})

test('installTitleSync：startupScan:false 不补查；session/event 与 session/disposed 监听生效', async () => {
  const timers = createFakeTimers()
  const pending = deferred()
  const s = makeSession('s')
  const harness = createFakeCtx([s])
  const calls = []
  const storedWrites = []
  const controller = await installTitleSync(harness.ctx, configWith(), {
    writeAutoRecord: recordAuto,
    execute: (request, prepared) => {
      calls.push({ request, prepared })
      return pending.promise
    },
    startupScan: false,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    writeStoredTitle: async (session, title) => {
      storedWrites.push({ session, title })
    },
  })

  assert.equal(harness.state.listed, 0)
  assert.equal(timers.size, 0)
  assert.equal(controller.stateOf(s), undefined)

  const userEvent = addEvent(s, userMessageEvent(1, { text: 'Fix the parser' }))
  await fire(harness, 'session/event', s, userEvent)
  assert.equal(controller.stateOf(s)?.scheduled, true)
  assert.equal(timers.size, 1)

  const headerEvent = addEvent(s, requestHeaderEvent(2))
  await fire(harness, 'session/event', s, headerEvent)
  assert.equal(timers.size, 1)
  await timers.runAll()
  assert.equal(calls.length, 1)
  const signal = calls[0].request.signal

  // 模拟 session 离开 SessionStore，然后派发 session/disposed。
  harness.state.sessions.splice(harness.state.sessions.indexOf(s), 1)
  await fire(harness, 'session/disposed', s)
  assert.equal(signal.aborted, false)
  assert.equal(controller.stateOf(s)?.disposed, true)
  assert.equal(controller.stateOf(s)?.inFlight, true)
  assert.equal(timers.size, 0)

  pending.resolve(okResponse('Late title'))
  await flush()
  assert.deepEqual(storedWrites, [{ session: s, title: 'Late title' }])
  assert.equal(controller.stateOf(s), undefined)
  assert.equal(s.appended.length, 1)
  assert.ok(!s.appended.some(event => event.data?.title === 'Late title'))
  assert.equal(harness.warnings.length, 0)
})

test('installTitleSync：startupScan 默认补查所有在线会话（主会话 root、side 与 subagent 都排期）', async () => {
  const timers = createFakeTimers()
  const root = makeSession('root', { origin: 'root', events: [userMessageEvent(1, { text: 'Root topic' })] })
  const side = makeSession('side', { origin: 'side', events: [userMessageEvent(1, { text: 'Side topic' })] })
  const sub = makeSession('sub', { origin: 'subagent', events: [userMessageEvent(1, { text: 'Sub topic' })] })
  const offline = makeSession('offline', { origin: 'root', live: false, events: [userMessageEvent(1, { text: 'Offline' })] })
  // offline 不在 ctx.sessions 列表里：默认 isLive 为 false。
  const harness = createFakeCtx([root, side, sub])
  const calls = []
  await installTitleSync(harness.ctx, configWith(), {
    execute: async (request, prepared) => {
      calls.push({ request, prepared })
      return okResponse('Scanned title')
    },
    writeAutoRecord: recordAuto,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })

  assert.equal(timers.size, 3)
  assert.equal(harness.warnings.length, 0)
  await timers.runAll()
  assert.equal(calls.length, 3)
  assert.deepEqual(calls.map(call => call.request.session.id).sort(), ['root', 'side', 'sub'])
  for (const s of [root, side, sub]) {
    assert.equal(s.title.title, 'Scanned title', s.id)
    assert.deepEqual(s.title.source, { kind: 'user' }, s.id)
    assert.deepEqual(s.title.messageSeqs, [], s.id)
  }
  assert.equal(offline.appended.length, 0)
})

test('installTitleSync 默认 getTitle 读取 ctx.sessionTitle.get：user pin 不排期', async () => {
  const timers = createFakeTimers()
  const s = makeSession('s', {
    events: [
      userMessageEvent(1, { text: 'Fix tests' }),
      titleEvent(2, { title: 'Pinned', source: { kind: 'user' } }),
    ],
    inheritedEventCount: 10,
    title: titleSnapshot('Pinned', { kind: 'user' }, [], 2),
  })
  const harness = createFakeCtx([s])
  let calls = 0
  const controller = await installTitleSync(harness.ctx, configWith(), {
    writeAutoRecord: recordAuto,
    execute: async () => {
      calls += 1
      return okResponse()
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })

  assert.equal(harness.state.listed, 1)
  assert.equal(timers.size, 0)
  assert.equal(controller.stateOf(s)?.pinned, true)
  assert.equal(controller.stateOf(s)?.scheduled, false)
  assert.equal(calls, 0)
})

test('installTitleSync 默认 isLive 要求 ctx.sessions.get(session.id) === session', async () => {
  const timers = createFakeTimers()
  const s = makeSession('s')
  const harness = createFakeCtx([]) // s 不在 ctx.sessions 里：默认 isLive 为 false
  let calls = 0
  await installTitleSync(harness.ctx, configWith(), {
    writeAutoRecord: recordAuto,
    execute: async () => {
      calls += 1
      return okResponse()
    },
    startupScan: false,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })

  const userEvent = addEvent(s, userMessageEvent(1, { text: 'Fix tests' }))
  await fire(harness, 'session/event', s, userEvent)
  const headerEvent = addEvent(s, requestHeaderEvent(2))
  await fire(harness, 'session/event', s, headerEvent)
  await timers.runAll()
  assert.equal(calls, 0)

  // 加入在线列表后同样的后续输入可以正常生成。
  harness.state.sessions.push(s)
  const userEvent2 = addEvent(s, userMessageEvent(3, { text: 'Fix tests again' }))
  await fire(harness, 'session/event', s, userEvent2)
  const headerEvent2 = addEvent(s, requestHeaderEvent(4))
  await fire(harness, 'session/event', s, headerEvent2)
  await timers.runAll()
  assert.equal(calls, 1)
  assert.equal(s.title.title, 'Fix failing tests')
})

test('installTitleSync 默认 warn 走 ctx.logger.warn 并带插件前缀', async () => {
  const timers = createFakeTimers()
  const s = makeSession('s')
  const harness = createFakeCtx([s])
  await installTitleSync(harness.ctx, configWith(), {
    writeAutoRecord: recordAuto,
    execute: async () => {
      throw new Error('model offline')
    },
    startupScan: false,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })

  const userEvent = addEvent(s, userMessageEvent(1, { text: 'Fix tests' }))
  await fire(harness, 'session/event', s, userEvent)
  const headerEvent = addEvent(s, requestHeaderEvent(2))
  await fire(harness, 'session/event', s, headerEvent)
  await timers.runAll()

  assert.equal(harness.warnings.length, 1)
  assert.match(harness.warnings[0], /^\[dsh-session-title-sync\] /)
  assert.match(harness.warnings[0], /model offline/)
})

test('installTitleSync 转发 writeAutoRecord：写标题前先写 auto marker（titleSeq 指向该标题）', async () => {
  const timers = createFakeTimers()
  const s = makeSession('s', { origin: 'root' })
  const harness = createFakeCtx([s])
  const autoWrites = []
  await installTitleSync(harness.ctx, configWith(), {
    execute: async () => okResponse('Generated title'),
    startupScan: false,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    writeAutoRecord: (session, titleSeq) => {
      autoWrites.push({ session, titleSeq })
      recordAuto(session, titleSeq)
    },
  })

  const userEvent = addEvent(s, userMessageEvent(1, { text: 'Fix tests' }))
  await fire(harness, 'session/event', s, userEvent)
  await timers.runAll()
  assert.equal(s.title.title, 'Generated title')
  assert.equal(autoWrites.length, 2)
  assert.deepEqual(autoWrites.at(-1), {
    session: s,
    titleSeq: s.appended.find(event => event.type === 'session/title' && event.data.title === 'Generated title').seq,
  })
})

test('installTitleSync 转发 writePinRecord：外部 user rename 后 queued 写 pin marker', async () => {
  const timers = createFakeTimers()
  const s = makeSession('s')
  const harness = createFakeCtx([s])
  const pinWrites = []
  let calls = 0
  const controller = await installTitleSync(harness.ctx, configWith(), {
    writeAutoRecord: recordAuto,
    execute: async () => {
      calls += 1
      return okResponse()
    },
    startupScan: false,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    writePinRecord: (session, titleSeq) => pinWrites.push({ session, titleSeq }),
  })

  const rename = s.append('session/title', { title: 'Renamed', messageSeqs: [], source: { kind: 'user' } })
  await fire(harness, 'session/event', s, rename)
  assert.equal(controller.stateOf(s)?.pinned, true)
  await flush()
  assert.deepEqual(pinWrites, [{ session: s, titleSeq: rename.seq }])

  const userEvent = addEvent(s, userMessageEvent(s.nextSeq, { text: 'More' }))
  await fire(harness, 'session/event', s, userEvent)
  const headerEvent = addEvent(s, requestHeaderEvent(s.nextSeq))
  await fire(harness, 'session/event', s, headerEvent)
  await timers.runAll()
  assert.equal(calls, 0)
  assert.equal(timers.size, 0)
})

test('installTitleSync 默认 writeStoredTitle 用 ctx.get("sessionPersistence") 写回已 dispose 会话', async () => {
  const timers = createFakeTimers()
  const pending = deferred()
  const persistence = createFakePersistence()
  const s = makeSession('s')
  const harness = createFakeCtx([s], { sessionPersistence: persistence })
  let calls = 0
  const controller = await installTitleSync(harness.ctx, configWith(), {
    writeAutoRecord: recordAuto,
    execute: () => {
      calls += 1
      return pending.promise
    },
    startupScan: false,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })

  const userEvent = addEvent(s, userMessageEvent(1, { text: 'Fix tests' }))
  await fire(harness, 'session/event', s, userEvent)
  const headerEvent = addEvent(s, requestHeaderEvent(2))
  await fire(harness, 'session/event', s, headerEvent)
  await timers.runAll()
  assert.equal(calls, 1)

  harness.state.sessions.splice(0, harness.state.sessions.length)
  await fire(harness, 'session/disposed', s)
  assert.equal(controller.stateOf(s)?.disposed, true)

  pending.resolve(okResponse('Stored title'))
  await flush()

  assert.deepEqual(persistence.calls.map(call => call.type), ['open', 'read', 'append', 'flush', 'close'])
  assert.deepEqual(persistence.calls[0], { type: 'open', id: 's', access: 'write' })
  const appended = persistence.calls[2].events
  assert.equal(appended.length, 2)
  // marker 先行，与 live 写回一致。
  assert.equal(appended[0].type, AUTO_RECORD)
  assert.equal(appended[0].seq, 0)
  assert.equal(appended[0].ignorable, true)
  assert.deepEqual(appended[0].data, { titleSeq: 1 })
  assert.equal(appended[1].type, 'session/title')
  assert.equal(appended[1].seq, 1)
  assert.equal(typeof appended[0].time, 'number')
  assert.equal(appended[1].data.title, 'Stored title')
  assert.deepEqual(appended[1].data.messageSeqs, [])
  assert.deepEqual(appended[1].data.source, { kind: 'user' })
  assert.equal(appended[0].data.titleSeq, appended[1].seq)
  assert.equal(controller.stateOf(s), undefined)
  assert.ok(!s.appended.some(event => event.data?.title === 'Stored title'))
  assert.equal(harness.warnings.length, 0)
})
