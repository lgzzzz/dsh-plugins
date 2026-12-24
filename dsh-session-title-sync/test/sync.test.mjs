/**
 * 标题同步状态机单测（v4 语义）：本插件写的 session/title 一律 source.kind==='user'
 * + messageSeqs: []，pin 由继承前缀或 pin marker 判定；用 createTitleSync 注入假
 * execute / 假定时器 / 假 Session，覆盖触发、取代、pin、外部标题回触发、fallback、
 * 失败告警、清理与启动补查。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_TITLE_SYNC_CONFIG, resolveTitleSyncConfig } from '../src/config.ts'
import { LEGACY_SYNC_PROVIDER_ID } from '../src/ids.ts'
import { buildInput } from '../src/prompt.ts'
import {
  OUR_PROVIDER_ID,
  PIN_RECORD,
  SCHEDULE_DELAY_MS,
  collectPinnedTitleSeqs,
  createTitleSync,
  isPinnedTitle,
  latestTitleSnapshot,
} from '../src/sync.ts'
import {
  createFakeTimers,
  deferred,
  flush,
  makeSession,
  okResponse,
  pluginRecordEvent,
  requestHeaderEvent,
  textBlock,
  titleEvent,
  titleSnapshot,
  userMessageEvent,
} from './helpers.mjs'

/**
 * 装配状态机 + 假定时器 + 记录到的 execute / pin marker 调用。
 * getTitle 读 session.title（append session/title 会同步更新它），
 * isLive 读 session.live。execute 默认返回一个成功的 stop 响应。
 */
function createHarness(options = {}) {
  const timers = createFakeTimers()
  const warnings = []
  const calls = []
  const pinWrites = []
  const storedWrites = []
  const execute = options.execute ?? (async () => okResponse())
  const sync = createTitleSync({
    config: resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, ...(options.config ?? {}) }),
    execute: async (request, prepared) => {
      calls.push({ request, prepared })
      return await execute(request, prepared)
    },
    getTitle: session => session.title,
    isLive: session => session.live !== false,
    readEvents: session => session.readEvents(),
    warn: message => warnings.push(message),
    writePinRecord: (session, titleSeq) => {
      pinWrites.push({ session, titleSeq })
      options.writePinRecord?.(session, titleSeq)
    },
    writeStoredTitle: async (session, title) => {
      storedWrites.push({ session, title })
      await options.writeStoredTitle?.(session, title)
    },
    ...(options.delayMs === undefined ? {} : { delayMs: options.delayMs }),
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })
  function session(id, sessionOptions = {}) {
    const created = makeSession(id, sessionOptions)
    created.dispatch = event => sync.onSessionEvent(created, event)
    return created
  }
  function feed(sessionObject, event) {
    sessionObject.record(event)
    sync.onSessionEvent(sessionObject, event)
    return event
  }
  return { sync, timers, warnings, calls, pinWrites, storedWrites, session, feed }
}

/** 从 buildInput 的 JSON framing 里取 payload（跳过说明行）。 */
function payloadOf(input) {
  return JSON.parse(input.slice(input.indexOf('\n') + 1))
}

/** 一条合法的 pin marker 日志事件。 */
function pinRecord(seq, titleSeq) {
  return pluginRecordEvent(PIN_RECORD, seq, { titleSeq })
}

test('latestTitleSnapshot 从日志末尾取最新 session/title 并带 eventSeq/updatedAt', () => {
  const events = [
    userMessageEvent(1, { text: 'Old topic' }),
    titleEvent(2, { title: 'Old fallback', messageSeqs: [1], source: { kind: 'fallback' }, time: 111 }),
    titleEvent(5, { title: 'Auto title', messageSeqs: [], source: { kind: 'user' }, time: 555 }),
    { type: 'request/header', seq: 6, data: {} },
  ]
  assert.deepEqual(latestTitleSnapshot(events), {
    title: 'Auto title',
    messageSeqs: [],
    source: { kind: 'user' },
    eventSeq: 5,
    updatedAt: 555,
  })
  assert.equal(latestTitleSnapshot([userMessageEvent(1, { text: 'No title yet' })]), undefined)
  assert.equal(latestTitleSnapshot([]), undefined)
})

test('collectPinnedTitleSeqs 只接受 ignorable 的合法 pin marker（titleSeq 为安全整数）', () => {
  const events = [
    pinRecord(1, 10),
    pluginRecordEvent(PIN_RECORD, 2, { titleSeq: 11 }, { ignorable: false }), // 不是 ignorable 的记录
    { type: PIN_RECORD, seq: 3, time: 0, data: { titleSeq: 12 } }, // 缺 ignorable
    pluginRecordEvent(PIN_RECORD, 4, { titleSeq: '13' }),
    pluginRecordEvent(PIN_RECORD, 5, null),
    pluginRecordEvent(PIN_RECORD, 6, [13]),
    pluginRecordEvent(PIN_RECORD, 7, { titleSeq: 1.5 }),
    pluginRecordEvent('plugin:other/record', 8, { titleSeq: 14 }),
    pluginRecordEvent(PIN_RECORD, 9, { titleSeq: 15 }),
  ]
  assert.deepEqual([...collectPinnedTitleSeqs(events)].sort((a, b) => a - b), [10, 15])
  assert.equal(collectPinnedTitleSeqs([]).size, 0)
})

test('isPinnedTitle：只认 user 来源，且需继承前缀或 pin marker 命中', () => {
  const session = inheritedEventCount => ({ inheritedEventCount })
  const userTitle = eventSeq => titleSnapshot('Pinned', { kind: 'user' }, [], eventSeq)
  const fallbackTitle = titleSnapshot('Fallback', { kind: 'fallback' }, [], 2)
  const providerTitle = titleSnapshot('Provider', { kind: 'provider', provider: 'official' }, [], 2)

  assert.equal(isPinnedTitle(session(10), userTitle(2), new Set()), true)
  assert.equal(isPinnedTitle(session(2), userTitle(2), new Set()), false)
  assert.equal(isPinnedTitle(session(0), userTitle(2), new Set([2])), true)
  assert.equal(isPinnedTitle(session(0), userTitle(2), new Set([3])), false)
  assert.equal(isPinnedTitle(session(10), fallbackTitle, new Set([2])), false)
  assert.equal(isPinnedTitle(session(10), providerTitle, new Set([2])), false)
  assert.equal(isPinnedTitle(session(10), undefined, new Set([2])), false)
  // inheritedEventCount 不是 number（旧/假对象）时按 0 处理。
  assert.equal(isPinnedTitle({}, userTitle(2), new Set()), false)
  assert.equal(isPinnedTitle({ inheritedEventCount: undefined }, userTitle(2), new Set()), false)
})

test('只处理 header.origin === "subagent" 的会话', async () => {
  const h = createHarness()
  for (const origin of ['root', 'side', 'rewind']) {
    const s = h.session(`s-${origin}`, { origin })
    h.feed(s, userMessageEvent(1, { text: 'Fix tests' }))
    h.feed(s, requestHeaderEvent(2))
    assert.equal(h.sync.stateOf(s), undefined, origin)
  }
  assert.equal(h.timers.size, 0)
  await h.timers.runAll()
  assert.equal(h.calls.length, 0)

  const subagent = h.session('s-subagent')
  h.feed(subagent, userMessageEvent(1, { text: 'Fix tests' }))
  h.feed(subagent, requestHeaderEvent(2))
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
})

test('user/message 后直接按 75ms debounce 生成并写入 user/[] 标题（不需要 request/header）', async () => {
  const h = createHarness()
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'Fix the failing parser tests' }))

  let state = h.sync.stateOf(s)
  assert.ok(state)
  assert.equal(state.pending, false)
  assert.equal(state.pinned, false)
  assert.equal(state.scheduled, true)
  assert.equal(state.inFlight, false)
  assert.ok(state.generation >= 1)
  assert.equal(h.timers.size, 1)
  assert.equal(h.timers.delays.at(-1), SCHEDULE_DELAY_MS)
  assert.equal(SCHEDULE_DELAY_MS, 75)
  await h.timers.runAll()

  assert.equal(h.calls.length, 1)
  assert.equal(h.sync.stateOf(s).scheduled, false)
  assert.equal(h.sync.stateOf(s).inFlight, false)

  const call = h.calls[0]
  assert.equal(call.request.session, s)
  assert.deepEqual(call.request.route, { provider: 'main-provider', model: 'main-model' })
  assert.ok(call.request.signal instanceof AbortSignal)
  assert.equal(call.request.signal.aborted, false)
  assert.deepEqual(call.prepared.messageSeqs, [1])
  assert.ok(!call.prepared.system.includes('currentTitle'))
  assert.deepEqual(payloadOf(call.prepared.input), [
    { seq: 1, text: 'Fix the failing parser tests', sourceKind: 'agent-message' },
  ])
  // 首次（写 fallback 之前没有任何标题）：不锚定。
  assert.equal('currentTitle' in call.request, false)

  const titles = s.appended.filter(event => event.type === 'session/title')
  assert.equal(titles.length, 2)
  assert.deepEqual(titles[0].data, {
    title: 'Fix the failing parser tests',
    messageSeqs: [],
    source: { kind: 'user' },
  })
  assert.deepEqual(titles[1].data, {
    title: 'Fix failing tests',
    messageSeqs: [],
    source: { kind: 'user' },
  })
  assert.equal('provider' in titles[0].data.source, false)
  assert.equal('model' in titles[0].data.source, false)
  assert.equal('provider' in titles[1].data.source, false)
  assert.equal('model' in titles[1].data.source, false)
  assert.ok(titles[0].seq < titles[1].seq)
  assert.equal(s.title.title, 'Fix failing tests')
  assert.equal(s.title.source.kind, 'user')
  assert.equal(h.sync.stateOf(s).pinned, false)
  assert.equal(h.pinWrites.length, 0)
  assert.equal(h.warnings.length, 0)
  assert.equal(s.events.some(event => event.type === 'session/title-llm-request'), false)
})

test('回归：子智能体 user / agent-message 完全不喂 request/header 也 75ms 后生成；无路由仍成功', async () => {
  for (const source of ['user', 'agent-message']) {
    const h = createHarness()
    const s = h.session(`s-${source}`, { headerConfig: null })
    const text = source === 'agent-message'
      ? 'Agent lead sent a message: Fix the parser tests'
      : 'Fix the parser tests'
    h.feed(s, userMessageEvent(1, { source, text }))
    assert.equal(h.sync.stateOf(s)?.scheduled, true, source)
    assert.equal(h.timers.size, 1, source)
    assert.equal(h.calls.length, 0, source)

    await h.timers.runAll()
    assert.equal(h.calls.length, 1, source)
    assert.equal('route' in h.calls[0].request, false, source)
    assert.deepEqual(payloadOf(h.calls[0].prepared.input), [
      { seq: 1, text: 'Fix the parser tests', sourceKind: source },
    ])
    assert.equal(s.title.title, 'Fix failing tests', source)
    assert.deepEqual(s.title.source, { kind: 'user' }, source)
    assert.deepEqual(s.title.messageSeqs, [], source)
  }
})

test('agent-message 与 user 两种来源都能触发，agent-message 清洗后进入 input', async () => {
  for (const source of ['agent-message', 'user']) {
    const h = createHarness()
    const s = h.session(`s-${source}`)
    const content = source === 'agent-message'
      ? [textBlock('Agent lead sent a message: Fix the parser tests')]
      : [textBlock('Fix the parser tests')]
    h.feed(s, userMessageEvent(1, { source, content }))
    h.feed(s, requestHeaderEvent(2))
    await h.timers.runAll()
    assert.equal(h.calls.length, 1, source)
    assert.deepEqual(h.calls[0].prepared.messageSeqs, [1])
    assert.deepEqual(payloadOf(h.calls[0].prepared.input), [
      { seq: 1, text: 'Fix the parser tests', sourceKind: source },
    ])
    assert.equal(s.title.title, 'Fix failing tests')
    assert.deepEqual(s.title.source, { kind: 'user' })
    assert.deepEqual(s.title.messageSeqs, [])
  }
})

test('session.requestHeader() 没有路由时，request 里省略 route', async () => {
  const h = createHarness()
  const s = h.session('s', { headerConfig: null })
  h.feed(s, userMessageEvent(1, { text: 'Fix tests' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  assert.equal('route' in h.calls[0].request, false)
})

test('没有 pending 的 request/header 不排期，也不重复生成', async () => {
  const h = createHarness()
  const s = h.session('s')
  h.feed(s, requestHeaderEvent(1))
  assert.equal(h.sync.stateOf(s), undefined)
  assert.equal(h.timers.size, 0)
  await h.timers.runAll()
  assert.equal(h.calls.length, 0)

  h.feed(s, userMessageEvent(2, { text: 'Fix tests' }))
  h.feed(s, requestHeaderEvent(3))
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  h.feed(s, requestHeaderEvent(4))
  assert.equal(h.timers.size, 0)
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
})

test('debounce 期间的新输入重置 generation 并替换旧定时器（debounce 合并）', async () => {
  const h = createHarness()
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'First input' }))
  const before = h.sync.stateOf(s).generation
  assert.equal(h.timers.size, 1)

  h.feed(s, userMessageEvent(3, { text: 'Second input' }))
  const state = h.sync.stateOf(s)
  assert.equal(state.pending, false)
  assert.equal(state.scheduled, true)
  assert.ok(state.generation > before)
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.calls[0].prepared.messageSeqs, [1, 3])
  assert.deepEqual(payloadOf(h.calls[0].prepared.input).map(message => message.text), ['First input', 'Second input'])
})

test('已有 user 自动标题（非 pin）时把 currentTitle 与稳定性指令锚定进 prompt', async () => {
  let round = 0
  const h = createHarness({
    execute: async () => okResponse(round++ === 0 ? 'Initial title' : 'Updated title'),
  })
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'First topic' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  assert.equal(s.title.title, 'Initial title')
  assert.equal(s.title.source.kind, 'user')
  assert.equal(h.sync.stateOf(s).pinned, false)

  h.feed(s, userMessageEvent(3, { text: 'Follow-up details' }))
  h.feed(s, requestHeaderEvent(4))
  await h.timers.runAll()
  assert.equal(h.calls.length, 2)

  const call = h.calls[1]
  assert.match(call.prepared.system, /currentTitle/)
  assert.match(call.prepared.system, /If it still accurately describes/)
  assert.match(call.prepared.system, /Do not reword/)
  assert.equal(call.request.currentTitle?.title, 'Initial title')
  assert.equal(call.request.currentTitle?.source.kind, 'user')
  assert.deepEqual(payloadOf(call.prepared.input), {
    currentTitle: 'Initial title',
    messages: [
      { seq: 1, text: 'First topic', sourceKind: 'agent-message' },
      { seq: 3, text: 'Follow-up details', sourceKind: 'agent-message' },
    ],
  })
  assert.deepEqual(call.prepared.messageSeqs, [1, 3])

  const titles = s.appended.filter(event => event.type === 'session/title')
  assert.equal(titles.length, 3)
  assert.equal(titles.at(-1).data.title, 'Updated title')
  assert.equal(titles.at(-1).data.source.kind, 'user')
  assert.deepEqual(titles.at(-1).data.messageSeqs, [])
})

test('新输入作废旧代数并 abort 在途请求；旧 execute 迟到 resolve 不写入', async () => {
  const first = deferred()
  const second = deferred()
  let callCount = 0
  const h = createHarness({
    execute: () => {
      callCount += 1
      return callCount === 1 ? first.promise : second.promise
    },
  })
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'First topic' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  assert.equal(h.sync.stateOf(s).inFlight, true)
  const firstSignal = h.calls[0].request.signal
  assert.equal(firstSignal.aborted, false)
  const generationBefore = h.sync.stateOf(s).generation

  h.feed(s, userMessageEvent(3, { text: 'Second topic' }))
  const state = h.sync.stateOf(s)
  assert.equal(firstSignal.aborted, true)
  assert.equal(state.inFlight, false)
  assert.equal(state.pending, false)
  assert.equal(state.scheduled, true)
  assert.ok(state.generation > generationBefore)
  assert.equal(h.timers.size, 1)

  await h.timers.runAll()
  assert.equal(h.calls.length, 2)
  assert.equal(h.calls[1].request.signal.aborted, false)

  first.resolve(okResponse('Stale title'))
  await flush()
  assert.ok(!s.appended.some(event => event.data?.title === 'Stale title'))

  second.resolve(okResponse('Fresh title'))
  await flush()
  const last = s.appended.at(-1)
  assert.equal(last.type, 'session/title')
  assert.equal(last.data.title, 'Fresh title')
  assert.deepEqual(last.data.messageSeqs, [])
  assert.deepEqual(last.data.source, { kind: 'user' })
  assert.equal(s.title.title, 'Fresh title')
})

test('被取代的 execute 之后 reject 也是静默 abort（不 warn）', async () => {
  const first = deferred()
  const h = createHarness({ execute: () => first.promise })
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'First' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)

  h.feed(s, userMessageEvent(3, { text: 'Second' }))
  first.reject(new Error('cancelled'))
  await flush()
  assert.equal(h.warnings.length, 0)
  const titles = s.appended.filter(event => event.type === 'session/title')
  assert.equal(titles.length, 1)
  assert.equal(titles[0].data.title, 'First')
  assert.equal(titles[0].data.source.kind, 'user')
  assert.deepEqual(titles[0].data.messageSeqs, [])
})

test('外部 user rename：pinned、abort 在途、queueMicrotask 写 pin marker，之后不再生成', async () => {
  const pending = deferred()
  const h = createHarness({
    execute: () => pending.promise,
    writePinRecord: (session, titleSeq) => {
      // 模拟真实实现的 appendPluginRecord：把 pin marker 记到日志里。
      session.record(pluginRecordEvent(PIN_RECORD, session.nextSeq, { titleSeq }))
    },
  })
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'First topic' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  const signal = h.calls[0].request.signal

  const rename = s.append('session/title', { title: 'Pinned title', messageSeqs: [], source: { kind: 'user' } })
  const state = h.sync.stateOf(s)
  assert.equal(signal.aborted, true)
  assert.equal(state.pinned, true)
  assert.equal(state.pending, false)
  assert.equal(state.inFlight, false)
  assert.equal(h.timers.size, 0)
  // pin marker 要等 microtask 才写（不能在 append 的发布窗口里重入）。
  assert.equal(h.pinWrites.length, 0)
  await flush()
  assert.deepEqual(h.pinWrites, [{ session: s, titleSeq: rename.seq }])
  assert.equal(collectPinnedTitleSeqs(s.events).has(rename.seq), true)

  pending.resolve(okResponse('Stale generated title'))
  await flush()
  assert.ok(!s.appended.some(event => event.data?.title === 'Stale generated title'))

  // pin 后的 user/message 不再置 pending，也不再排期。
  h.feed(s, userMessageEvent(s.nextSeq, { text: 'Another request' }))
  h.feed(s, requestHeaderEvent(s.nextSeq))
  assert.equal(h.sync.stateOf(s)?.pending, false)
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  assert.equal(h.timers.size, 0)
  assert.equal(s.title.title, 'Pinned title')
})

test('外部 user rename 取消已排期定时器并 pin 住', async () => {
  const h = createHarness()
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'Do something' }))
  h.feed(s, requestHeaderEvent(2))
  assert.equal(h.timers.size, 1)

  const rename = s.append('session/title', { title: 'Pinned title', messageSeqs: [], source: { kind: 'user' } })
  assert.equal(h.timers.size, 0)
  assert.equal(h.sync.stateOf(s)?.pinned, true)
  await flush()
  assert.deepEqual(h.pinWrites, [{ session: s, titleSeq: rename.seq }])
  await h.timers.runAll()
  assert.equal(h.calls.length, 0)
  assert.equal(s.title.title, 'Pinned title')
})

test('writePinRecord 抛错只 warn，不向会话抛', async () => {
  const h = createHarness({
    writePinRecord: () => {
      throw new Error('pin write failed')
    },
  })
  const s = h.session('s')
  const rename = s.append('session/title', { title: 'Pinned title', messageSeqs: [], source: { kind: 'user' } })
  assert.equal(rename.type, 'session/title')
  assert.equal(h.sync.stateOf(s)?.pinned, true)
  await flush()
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /title pin record write failed/)
  assert.match(h.warnings[0], /pin write failed/)
})

test('继承前缀里的 user 标题按 pin 处理：scan 后 user/message 不再排期', async () => {
  const h = createHarness()
  const s = h.session('s', {
    events: [userMessageEvent(0, { text: 'Old inherited message' })],
    inheritedEventCount: 10,
    title: titleSnapshot('Inherited pin', { kind: 'user' }, [], 2),
  })
  await h.sync.scanLiveSessions([s])
  assert.equal(h.sync.stateOf(s)?.pinned, true)
  assert.equal(h.timers.size, 0)

  h.feed(s, userMessageEvent(1, { text: 'New prompt' }))
  assert.equal(h.sync.stateOf(s)?.pending, false)
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.calls.length, 0)
  assert.equal(h.timers.size, 0)
})

test('run 在 readEvents 后也会识别继承 pin 并放弃生成', async () => {
  const h = createHarness()
  const s = h.session('s', {
    events: [userMessageEvent(0, { text: 'Old inherited message' })],
    inheritedEventCount: 10,
    title: titleSnapshot('Inherited pin', { kind: 'user' }, [], 2),
  })
  h.feed(s, userMessageEvent(1, { text: 'New prompt' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.calls.length, 0)
  assert.equal(h.sync.stateOf(s)?.pinned, true)
  assert.equal(h.sync.stateOf(s)?.pending, false)
})

test('外部 fallback session/title 落地后回触发一次；自写 user 标题不回流当 rename', async () => {
  const h = createHarness({ execute: async () => okResponse('Regenerated title') })
  const s = h.session('s')
  s.record(userMessageEvent(1, { text: 'Investigate the flaky test' }))
  s.append('session/title', { title: 'Investigate', messageSeqs: [1], source: { kind: 'fallback' } })
  assert.equal(h.timers.size, 1)
  assert.equal(h.sync.stateOf(s)?.scheduled, true)

  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  assert.equal(h.timers.size, 0)
  assert.equal(s.title.title, 'Regenerated title')
  assert.equal(s.title.source.kind, 'user')
  assert.equal(h.sync.stateOf(s).pinned, false)
  assert.equal(h.pinWrites.length, 0)
  // fallback 不锚定。
  assert.equal(h.calls[0].prepared.system.includes('currentTitle'), false)
  assert.ok(Array.isArray(payloadOf(h.calls[0].prepared.input)))
  // 自写的 user 标题没有再次触发一轮，也没有被误当 rename pin。
  assert.equal(
    s.appended.filter(event => event.type === 'session/title' && event.data.source.kind === 'user').length,
    1,
  )
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)

  // 其它 source（provider）的标题会清 pinned 并回触发一次。
  s.append('session/title', {
    title: 'Official title',
    messageSeqs: [1],
    source: { kind: 'provider', provider: 'official-all-prompts', model: { provider: 'aux-provider', model: 'aux-model' } },
  })
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.equal(h.calls.length, 2)
})

test('外部 provider 标题回触发时以它为 currentTitle 锚点', async () => {
  const h = createHarness({ execute: async () => okResponse('Better title') })
  const s = h.session('s')
  s.record(userMessageEvent(1, { text: 'Old topic' }))
  s.append('session/title', {
    title: 'Official title',
    messageSeqs: [1],
    source: { kind: 'provider', provider: 'official-all-prompts', model: { provider: 'aux-provider', model: 'aux-model' } },
  })
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  assert.match(h.calls[0].prepared.system, /currentTitle/)
  assert.deepEqual(payloadOf(h.calls[0].prepared.input), {
    currentTitle: 'Official title',
    messages: [{ seq: 1, text: 'Old topic', sourceKind: 'agent-message' }],
  })
  assert.equal(s.title.title, 'Better title')
  assert.deepEqual(s.title.source, { kind: 'user' })
  assert.deepEqual(s.title.messageSeqs, [])
})

test('其它 source 的 session/title 会清 pinned 并回触发一次', async () => {
  const h = createHarness()
  const s = h.session('s', {
    events: [userMessageEvent(1, { text: 'Original topic' })],
    inheritedEventCount: 10,
    title: titleSnapshot('Pinned title', { kind: 'user' }, [], 2),
  })
  await h.sync.scanLiveSessions([s])
  assert.equal(h.sync.stateOf(s)?.pinned, true)
  assert.equal(h.timers.size, 0)

  s.append('session/title', {
    title: 'Official title',
    messageSeqs: [1],
    source: { kind: 'provider', provider: 'official-all-prompts', model: { provider: 'aux-provider', model: 'aux-model' } },
  })
  assert.equal(h.sync.stateOf(s)?.pinned, false)
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0].prepared.system.includes('currentTitle'), true)
  assert.equal(s.title.title, 'Fix failing tests')
  assert.deepEqual(s.title.source, { kind: 'user' })
})

test('外部 session/title 落地时已有直接排期（无需 request/header），最终只生成一次', async () => {
  const h = createHarness()
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'Do something' }))
  assert.equal(h.sync.stateOf(s).scheduled, true)
  assert.equal(h.timers.size, 1)

  s.append('session/title', { title: 'External fallback', messageSeqs: [1], source: { kind: 'fallback' } })
  assert.equal(h.sync.stateOf(s).scheduled, true)
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
})

test('没有合格输入时不生成（来源被过滤或清洗后为空）', async () => {
  const h = createHarness()
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { source: 'agent-instructions', text: 'Rules only' }))
  assert.equal(h.sync.stateOf(s), undefined)
  h.feed(s, userMessageEvent(2, {
    content: [textBlock('Your final answer is delivered automatically if your parent is still online.')],
  }))
  assert.equal(h.sync.stateOf(s).scheduled, true)
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.equal(h.calls.length, 0)
  assert.equal(s.appended.length, 0)
})

test('外部标题落地但没有合格输入时不调模型', async () => {
  const h = createHarness()
  const s = h.session('s', {
    events: [userMessageEvent(1, { source: 'runtime-context', text: 'Context only' })],
  })
  s.append('session/title', { title: 'External', messageSeqs: [], source: { kind: 'fallback' } })
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.equal(h.calls.length, 0)
  assert.equal(s.appended.length, 1)
})

test('首标题先写 fallback（source user, messageSeqs []），再写模型标题；此时不锚', async () => {
  let titlesAtExecute
  let s
  const h = createHarness({
    config: { fallbackMaxWords: 2 },
    execute: async () => {
      titlesAtExecute = s.appended
        .filter(event => event.type === 'session/title')
        .map(event => ({ ...event.data }))
      return okResponse('Generated title')
    },
  })
  s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'Investigate parser failure details' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()

  assert.deepEqual(titlesAtExecute, [{
    title: 'Investigate parser',
    messageSeqs: [],
    source: { kind: 'user' },
  }])
  const titles = s.appended.filter(event => event.type === 'session/title')
  assert.equal(titles.length, 2)
  assert.deepEqual(titles.map(event => event.data.source), [{ kind: 'user' }, { kind: 'user' }])
  assert.equal(titles[0].data.title, 'Investigate parser')
  assert.deepEqual(titles[0].data.messageSeqs, [])
  assert.equal(titles[1].data.title, 'Generated title')
  assert.deepEqual(titles[1].data.messageSeqs, [])
  assert.equal(h.calls[0].prepared.system.includes('currentTitle'), false)
  assert.equal('currentTitle' in h.calls[0].request, false)
  assert.equal(s.title.title, 'Generated title')
  assert.equal(h.sync.stateOf(s).pinned, false)
})

test('execute 失败只 warn，不抛给会话并保留旧标题', async () => {
  const h = createHarness({ execute: async () => { throw new Error('title model unavailable') } })
  const s = h.session('s', {
    title: titleSnapshot('Old title', { kind: 'fallback' }, [1]),
  })
  h.feed(s, userMessageEvent(1, { text: 'Fix tests' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()

  assert.equal(h.calls.length, 1)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /title sync generation failed/)
  assert.match(h.warnings[0], /title model unavailable/)
  assert.equal(s.title.title, 'Old title')
  assert.equal(s.appended.length, 0)
  assert.equal(h.sync.stateOf(s).inFlight, false)
  assert.equal(h.timers.size, 0)
})

test('模型 finish 不可接受（max-tokens）也只 warn，不写新标题', async () => {
  const h = createHarness({
    execute: async () => ({
      blocks: [textBlock('Truncated title')],
      finish: { kind: 'max-tokens' },
      model: { provider: 'aux-provider', model: 'aux-model' },
    }),
  })
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'Fix tests' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /maxOutputTokens/)
  assert.equal(s.appended.length, 1)
  assert.deepEqual(s.appended[0].data, {
    title: 'Fix tests',
    messageSeqs: [],
    source: { kind: 'user' },
  })
  assert.equal(s.title.title, 'Fix tests')
})

test('模型 finish 为 error 时也走 warn 而不写标题', async () => {
  const h = createHarness({
    execute: async () => ({
      blocks: [],
      finish: { kind: 'error', failure: { message: 'provider exploded', code: 'PROVIDER' } },
      model: { provider: 'aux-provider', model: 'aux-model' },
    }),
  })
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'Fix tests' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /provider exploded/)
  assert.equal(s.appended.length, 1)
  assert.equal(s.title.title, 'Fix tests')
})

test('session disposed（有在途）：不 abort、state.disposed，resolve 后 writeStoredTitle 写回并清状态', async () => {
  const pending = deferred()
  const h = createHarness({ execute: () => pending.promise })
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'Fix tests' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  const signal = h.calls[0].request.signal
  const generationBefore = h.sync.stateOf(s).generation
  const appendedBefore = s.appended.length
  assert.equal(h.sync.stateOf(s).disposed, false)

  s.live = false
  h.sync.onSessionDisposed(s)
  const state = h.sync.stateOf(s)
  assert.ok(state)
  assert.equal(signal.aborted, false)
  assert.equal(state.disposed, true)
  assert.equal(state.pending, false)
  assert.equal(state.scheduled, false)
  assert.equal(state.inFlight, true)
  assert.equal(state.generation, generationBefore)
  assert.equal(h.timers.size, 0)

  pending.resolve(okResponse('**Stored title**\nignored second line'))
  await flush()
  assert.deepEqual(h.storedWrites, [{ session: s, title: 'Stored title' }])
  assert.equal(h.sync.stateOf(s), undefined)
  assert.equal(s.appended.length, appendedBefore)
  assert.ok(!s.appended.some(event => event.data?.title === 'Stored title'))
  assert.equal(h.warnings.length, 0)
})

test('readEvents 期间 session disposed（无在途 controller）：删 state，之后不生成也不持久化', async () => {
  const gate = deferred()
  const h = createHarness()
  const s = h.session('s')
  const originalRead = s.readEvents.bind(s)
  s.readEvents = async () => {
    await gate.promise
    return originalRead()
  }

  h.feed(s, userMessageEvent(1, { text: 'Fix tests' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.calls.length, 0)
  assert.equal(h.sync.stateOf(s)?.inFlight, false)

  s.live = false
  h.sync.onSessionDisposed(s)
  assert.equal(h.sync.stateOf(s), undefined)

  gate.resolve()
  await flush()
  assert.equal(h.calls.length, 0)
  assert.equal(h.storedWrites.length, 0)
  assert.equal(s.appended.length, 0)
  assert.equal(h.warnings.length, 0)
})

test('writeStoredTitle 抛错只 warn，state 仍被清且不 append 模型标题', async () => {
  const pending = deferred()
  const h = createHarness({
    execute: () => pending.promise,
    writeStoredTitle: async () => {
      throw new Error('storage offline')
    },
  })
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'Fix tests' }))
  h.feed(s, requestHeaderEvent(2))
  await h.timers.runAll()

  s.live = false
  h.sync.onSessionDisposed(s)
  pending.resolve(okResponse('Stored title'))
  await flush()

  assert.equal(h.storedWrites.length, 1)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /title sync generation failed/)
  assert.match(h.warnings[0], /storage offline/)
  assert.equal(h.sync.stateOf(s), undefined)
  assert.equal(s.appended.length, 1)
  assert.ok(!s.appended.some(event => event.data?.title === 'Stored title'))
})

test('session disposed 取消已排期的定时器', async () => {
  const h = createHarness()
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'Fix tests' }))
  h.feed(s, requestHeaderEvent(2))
  assert.equal(h.timers.size, 1)

  h.sync.onSessionDisposed(s)
  assert.equal(h.timers.size, 0)
  assert.equal(h.sync.stateOf(s), undefined)
  await h.timers.runAll()
  assert.equal(h.calls.length, 0)
})

test('dispose()：abort 全部在途、清全部定时器与状态，之后事件被忽略', async () => {
  const pending = deferred()
  const h = createHarness({ execute: () => pending.promise })
  const a = h.session('a')
  const b = h.session('b')
  h.feed(a, userMessageEvent(1, { text: 'First' }))
  h.feed(a, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  const signal = h.calls[0].request.signal

  h.feed(b, userMessageEvent(1, { text: 'Second' }))
  h.feed(b, requestHeaderEvent(2))
  assert.equal(h.timers.size, 1)

  h.sync.dispose()
  assert.equal(signal.aborted, true)
  assert.equal(h.timers.size, 0)
  assert.equal(h.sync.stateOf(a), undefined)
  assert.equal(h.sync.stateOf(b), undefined)

  pending.resolve(okResponse('After dispose'))
  await flush()
  assert.ok(!a.appended.some(event => event.data?.title === 'After dispose'))
  assert.equal(h.storedWrites.length, 0)
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)

  h.feed(a, userMessageEvent(a.nextSeq, { text: 'More' }))
  h.feed(a, requestHeaderEvent(a.nextSeq))
  assert.equal(h.sync.stateOf(a), undefined)
  assert.equal(h.timers.size, 0)
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
})

test('scanLiveSessions：missing/provider/fallback 排期；非 pinned user 标题不排期；pinned 不排期', async () => {
  const h = createHarness()
  const input = [userMessageEvent(1, { text: 'Fix the parser' })]
  const eligible = h.session('eligible', { events: input })
  const fallbackTitled = h.session('fallback-titled', {
    events: input,
    title: titleSnapshot('Old fallback', { kind: 'fallback' }, [1]),
  })
  const providerTitled = h.session('provider-titled', {
    events: input,
    title: titleSnapshot('Official title', { kind: 'provider', provider: 'official-all-prompts' }, [1]),
  })
  const userAuto = h.session('user-auto', {
    events: input,
    title: titleSnapshot('Our auto title', { kind: 'user' }, []),
  })
  const inheritedPin = h.session('inherited-pin', {
    events: input,
    inheritedEventCount: 10,
    title: titleSnapshot('Inherited pin', { kind: 'user' }, [], 2),
  })
  const markerPin = h.session('marker-pin', {
    events: [...input, pinRecord(6, 5)],
    title: titleSnapshot('Marked pin', { kind: 'user' }, [], 5),
  })
  const snapshotFallback = h.session('snapshot-fallback', {
    events: [
      ...input,
      titleEvent(2, { title: 'Snapshot fallback', messageSeqs: [1], source: { kind: 'fallback' }, time: 500 }),
    ],
  })
  const root = h.session('root', { origin: 'root', events: input })
  const offline = h.session('offline', { events: input, live: false })
  const noInput = h.session('no-input', {
    events: [userMessageEvent(1, { source: 'agent-instructions', text: 'Rules' })],
  })
  const emptyCleaned = h.session('empty-cleaned', {
    events: [userMessageEvent(1, { text: '   ' })],
  })

  const all = [
    eligible, fallbackTitled, providerTitled, userAuto, inheritedPin, markerPin,
    snapshotFallback, root, offline, noInput, emptyCleaned,
  ]
  await h.sync.scanLiveSessions(all)

  assert.equal(h.timers.size, 4)
  assert.equal(h.calls.length, 0)
  for (const s of [eligible, fallbackTitled, providerTitled, snapshotFallback]) {
    assert.equal(h.sync.stateOf(s)?.scheduled, true, s.id)
  }
  for (const s of [userAuto, root, offline, noInput, emptyCleaned]) {
    assert.equal(h.sync.stateOf(s), undefined, s.id)
  }
  assert.equal(h.sync.stateOf(inheritedPin)?.pinned, true)
  assert.equal(h.sync.stateOf(inheritedPin)?.scheduled, false)
  assert.equal(h.sync.stateOf(markerPin)?.pinned, true)
  assert.equal(h.sync.stateOf(markerPin)?.scheduled, false)

  await h.timers.runAll()
  assert.equal(h.calls.length, 4)
  assert.deepEqual(
    h.calls.map(call => call.request.session.id).sort(),
    ['eligible', 'fallback-titled', 'provider-titled', 'snapshot-fallback'],
  )
  assert.deepEqual(eligible.appended.map(event => event.data.source), [
    { kind: 'user' },
    { kind: 'user' },
  ])
  assert.deepEqual(eligible.appended[0].data.messageSeqs, [])
  assert.deepEqual(fallbackTitled.appended.map(event => event.data.source), [{ kind: 'user' }])
  assert.deepEqual(providerTitled.appended.map(event => event.data.source), [{ kind: 'user' }])
  assert.deepEqual(snapshotFallback.appended.map(event => event.data.source), [{ kind: 'user' }])

  const callFor = id => h.calls.find(call => call.request.session.id === id)
  assert.ok(!callFor('eligible').prepared.system.includes('currentTitle'))
  assert.ok(!callFor('fallback-titled').prepared.system.includes('currentTitle'))
  assert.match(callFor('provider-titled').prepared.system, /currentTitle/)
  assert.ok(!callFor('snapshot-fallback').prepared.system.includes('currentTitle'))
  assert.equal(h.pinWrites.length, 0)
  for (const s of [userAuto, root, offline, noInput, emptyCleaned]) {
    assert.equal(s.appended.length, 0, s.id)
  }

  // scan 把继承 pin 记进 state 后，后续 user/message 也不再排期。
  h.feed(inheritedPin, userMessageEvent(inheritedPin.nextSeq, { text: 'More input' }))
  h.feed(inheritedPin, requestHeaderEvent(inheritedPin.nextSeq))
  assert.equal(h.sync.stateOf(inheritedPin)?.pending, false)
  await h.timers.runAll()
  assert.equal(h.calls.length, 4)
})

test('scanLiveSessions 不重复排期已经直接排期的会话（只保留一个 75ms timer）', async () => {
  const h = createHarness()
  const s = h.session('s', { events: [userMessageEvent(1, { text: 'Waiting' })] })
  h.feed(s, userMessageEvent(2, { text: 'More input' }))
  assert.equal(h.sync.stateOf(s)?.scheduled, true)
  assert.equal(h.timers.size, 1)

  await h.sync.scanLiveSessions([s])
  assert.equal(h.timers.size, 1)
  assert.equal(h.calls.length, 0)

  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  assert.deepEqual(h.calls[0].prepared.messageSeqs, [1, 2])
})

test('本插件 provider id 的 provider 标题被直写控制器完全忽略：不排期、不改 pending/timer/pinned', async () => {
  const h = createHarness({ execute: async () => okResponse('Direct title') })
  assert.equal(OUR_PROVIDER_ID, 'dsh-session-title-sync')
  const ownTitle = {
    title: 'Main provider title',
    messageSeqs: [1],
    source: { kind: 'provider', provider: OUR_PROVIDER_ID, model: { provider: 'aux-provider', model: 'aux-model' } },
  }

  // 已有 timer 与状态原样保留，之后仍由直写控制器生成真正标题。
  const pending = h.session('pending')
  h.feed(pending, userMessageEvent(1, { text: 'Work item' }))
  assert.equal(h.sync.stateOf(pending)?.pending, false)
  assert.equal(h.sync.stateOf(pending)?.scheduled, true)
  assert.equal(h.timers.size, 1)
  pending.append('session/title', ownTitle)
  assert.equal(h.sync.stateOf(pending)?.pending, false)
  assert.equal(h.sync.stateOf(pending)?.scheduled, true)
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  assert.equal(pending.title.title, 'Direct title')

  // 无状态会话上的本插件 provider 标题不创建状态、不排期。
  const untouched = h.session('untouched', { events: [userMessageEvent(1, { text: 'Old' })] })
  untouched.append('session/title', ownTitle)
  assert.equal(h.sync.stateOf(untouched), undefined)
  assert.equal(h.timers.size, 0)

  // pinned 状态不被清除，也不排期。
  const pinned = h.session('pinned', {
    events: [userMessageEvent(1, { text: 'Inherited topic' })],
    inheritedEventCount: 10,
    title: titleSnapshot('Pinned title', { kind: 'user' }, [], 2),
  })
  await h.sync.scanLiveSessions([pinned])
  assert.equal(h.sync.stateOf(pinned)?.pinned, true)
  pinned.append('session/title', ownTitle)
  assert.equal(h.sync.stateOf(pinned)?.pinned, true)
  assert.equal(h.sync.stateOf(pinned)?.scheduled, false)
  assert.equal(h.timers.size, 0)
})

test('旧 dsh-subagent-title-sync provider id 的 provider 标题也被直写控制器忽略', async () => {
  const h = createHarness({ execute: async () => okResponse('Direct title') })
  assert.equal(LEGACY_SYNC_PROVIDER_ID, 'dsh-subagent-title-sync')
  const s = h.session('s')
  h.feed(s, userMessageEvent(1, { text: 'Work item' }))
  s.append('session/title', {
    title: 'Legacy provider title',
    messageSeqs: [1],
    source: { kind: 'provider', provider: LEGACY_SYNC_PROVIDER_ID },
  })
  assert.equal(h.sync.stateOf(s)?.pending, false)
  assert.equal(h.sync.stateOf(s)?.scheduled, true)
  assert.equal(h.timers.size, 1)

  await h.timers.runAll()
  assert.equal(h.calls.length, 1)
  assert.equal(h.timers.size, 0)
  assert.equal(s.title.title, 'Direct title')
})

test('子智能体直写：丢旧消息和 UTF-8 截断都会把 omitted 传给 systemPrompt', async () => {
  // 丢旧：预算只够最新一条。
  const dropped = createHarness({
    config: { maxInputBytes: 150 },
    execute: async () => okResponse('Generated title'),
  })
  const s = dropped.session('s')
  dropped.feed(s, userMessageEvent(1, { text: 'Old context '.repeat(20) }))
  dropped.feed(s, userMessageEvent(2, { text: 'Fix the parser' }))
  dropped.feed(s, requestHeaderEvent(3))
  await dropped.timers.runAll()
  assert.equal(dropped.calls.length, 1)
  assert.match(
    dropped.calls[0].prepared.system,
    /Some earlier messages were omitted for input length; use only the supplied messages\./,
  )
  assert.deepEqual(dropped.calls[0].prepared.messageSeqs, [2])

  // 截断：只剩最新一条仍超长，truncated=true 也要带 omitted。
  const newestText = 'Fix '.repeat(60)
  const budget = Buffer.byteLength(
    buildInput([{ seq: 1, text: '', sourceKind: 'agent-message' }]),
    'utf8',
  ) + 20
  const truncated = createHarness({
    config: { maxInputBytes: budget },
    execute: async () => okResponse('Generated title'),
  })
  const t = truncated.session('s')
  truncated.feed(t, userMessageEvent(1, { text: newestText }))
  truncated.feed(t, requestHeaderEvent(2))
  await truncated.timers.runAll()
  assert.equal(truncated.calls.length, 1)
  const prepared = truncated.calls[0].prepared
  assert.ok(Buffer.byteLength(prepared.input, 'utf8') <= budget)
  assert.ok(prepared.input.length < buildInput([{ seq: 1, text: newestText, sourceKind: 'agent-message' }]).length)
  assert.match(
    prepared.system,
    /Some earlier messages were omitted for input length; use only the supplied messages\./,
  )
  assert.deepEqual(prepared.messageSeqs, [1])
})
