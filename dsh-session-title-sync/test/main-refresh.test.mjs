/**
 * 主会话 agent-message 刷新桥单测：仅非 subagent；agent-message 只置 pending，
 * request/header 后 75ms 调 refresh；有效 human 取消 pending/timer、无效 human
 * 不清；用户改名（user title）跳过；按 lastAgentSeq 去重；refresh 串行且仅在新
 * agent-message 后 rerun；disposed/卸载清 timer；正常取消不 warn、非预期错误 warn。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  MAIN_REFRESH_DELAY_MS,
  createMainTitleRefresh,
  installMainTitleRefresh,
  isNormalRefreshCancellation,
} from '../src/main-refresh.ts'
import {
  createFakeTimers,
  deferred,
  flush,
  makeSession,
  requestHeaderEvent,
  textBlock,
  titleEvent,
  titleSnapshot,
  userMessageEvent,
} from './helpers.mjs'

function createHarness(options = {}) {
  const timers = createFakeTimers()
  const warnings = []
  const refreshes = []
  let active = 0
  let maxActive = 0
  const delayMs = options.delayMs
  const controller = createMainTitleRefresh({
    refresh: (session) => {
      refreshes.push(session)
      active += 1
      maxActive = Math.max(maxActive, active)
      let result
      try {
        result = options.refresh?.(session)
      } catch (error) {
        active -= 1
        throw error
      }
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        return Promise.resolve(result).finally(() => { active -= 1 })
      }
      active -= 1
      return result
    },
    getTitle: session => session.title,
    isLive: session => session.live !== false,
    warn: message => warnings.push(message),
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    ...(delayMs === undefined ? {} : { delayMs }),
  })
  return {
    controller,
    timers,
    warnings,
    refreshes,
    get active() { return active },
    get maxActive() { return maxActive },
  }
}

const rootSession = (id, options = {}) => makeSession(id, { origin: 'root', ...options })

/** stateOf 的完整期望形状。 */
const view = (overrides = {}) => ({
  pending: false,
  scheduled: false,
  inFlight: false,
  rerun: false,
  lastAgentSeq: undefined,
  ...overrides,
})

test('agent-message 后直接 75ms 调 refresh（不等 request/header）；有效 human user/message 取消 timer', async () => {
  assert.equal(MAIN_REFRESH_DELAY_MS, 75)
  const h = createHarness()
  const s = rootSession('s')

  h.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'Agent lead sent a message: Continue' }))
  assert.deepEqual(h.controller.stateOf(s), view({ scheduled: true, lastAgentSeq: 1 }))
  assert.equal(h.timers.size, 1)
  assert.equal(h.refreshes.length, 0)

  // request/header 只是可选二次触发：不再安排、不重置或增加已有 timer。
  h.controller.onSessionEvent(s, requestHeaderEvent(2))
  assert.deepEqual(h.controller.stateOf(s), view({ scheduled: true, lastAgentSeq: 1 }))
  assert.equal(h.timers.size, 1)
  assert.deepEqual(h.timers.delays, [75])
  await h.timers.runAll()
  assert.deepEqual(h.refreshes, [s])
  assert.equal(h.warnings.length, 0)
  assert.equal(h.timers.size, 0)
  assert.deepEqual(h.controller.stateOf(s), view({ lastAgentSeq: 1 }))

  // pending 期间收到合格 human user/message：清 pending，后续 request/header 不排期。
  const t = rootSession('t')
  h.controller.onSessionEvent(t, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  assert.equal(h.controller.stateOf(t)?.scheduled, true)
  h.controller.onSessionEvent(t, userMessageEvent(2, { source: 'user', text: 'Human prompt' }))
  assert.deepEqual(h.controller.stateOf(t), view({ lastAgentSeq: 1 }))
  assert.equal(h.timers.size, 0)
  h.controller.onSessionEvent(t, requestHeaderEvent(3))
  assert.equal(h.timers.size, 0)
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 1)

  // 已排期后收到合格 human：timer 被取消，不会 refresh。
  const u = rootSession('u')
  h.controller.onSessionEvent(u, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  h.controller.onSessionEvent(u, requestHeaderEvent(2))
  assert.equal(h.timers.size, 1)
  h.controller.onSessionEvent(u, userMessageEvent(3, { source: 'user', text: 'Human prompt' }))
  assert.equal(h.timers.size, 0)
  assert.deepEqual(h.controller.stateOf(u), view({ lastAgentSeq: 1 }))
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 1)
})

test('回归：主会话只有 agent-message、完全没有 request/header，也会在 75ms 后 refresh', async () => {
  const h = createHarness()
  const s = rootSession('s')
  h.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'Relay without header' }))
  assert.deepEqual(h.controller.stateOf(s), view({ scheduled: true, lastAgentSeq: 1 }))
  assert.equal(h.timers.size, 1)
  assert.equal(h.timers.delays.at(-1), 75)

  await h.timers.runAll()
  assert.deepEqual(h.refreshes, [s])
  assert.equal(h.warnings.length, 0)
  assert.deepEqual(h.controller.stateOf(s), view({ lastAgentSeq: 1 }))
  assert.equal(h.timers.size, 0)
})

test('human user/message 只有经共享清洗后非空才清 pending/timer；空、纯空白、不可见、纯引导块都不清', async () => {
  const h = createHarness()
  const s = rootSession('s')
  h.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  const before = view({ scheduled: true, lastAgentSeq: 1 })

  const invalidHumans = [
    { seq: 2, content: [] },
    { seq: 3, content: [textBlock('   ')] },
    { seq: 4, content: [textBlock('\u0000\u200b')] },
    { seq: 5, content: [textBlock('Your final answer is delivered automatically if your parent is still online.')] },
    { seq: 6, content: [{ type: 'image', attachmentId: 'img-1' }] },
  ]
  for (const invalid of invalidHumans) {
    h.controller.onSessionEvent(s, userMessageEvent(invalid.seq, {
      source: 'user',
      content: invalid.content,
    }))
    assert.deepEqual(h.controller.stateOf(s), before, `invalid human seq=${invalid.seq}`)
  }

  // 已排期 timer 也不被无效 human 清掉，到点仍 refresh。
  h.controller.onSessionEvent(s, requestHeaderEvent(7))
  assert.equal(h.timers.size, 1)
  h.controller.onSessionEvent(s, userMessageEvent(8, { source: 'user', content: [] }))
  assert.equal(h.timers.size, 1)
  assert.equal(h.controller.stateOf(s)?.scheduled, true)
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 1)
  assert.equal(h.warnings.length, 0)
})

test('其它来源的 user/message 被忽略；没有 pending 的 request/header 不排期', async () => {
  const h = createHarness()
  const s = rootSession('s')
  for (const source of ['runtime-context', 'agent-instructions', 'skill-catalog', 'time-context']) {
    h.controller.onSessionEvent(s, userMessageEvent(1, { source, text: 'Ignored' }))
    assert.equal(h.controller.stateOf(s), undefined, source)
  }
  h.controller.onSessionEvent(s, requestHeaderEvent(2))
  assert.equal(h.controller.stateOf(s), undefined)
  assert.equal(h.timers.size, 0)
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 0)
})

test('当前标题是用户显式改名（user 来源）时跳过 refresh；session/title user 清 pending/timer', async () => {
  const h = createHarness()
  const pinned = rootSession('pinned', { title: titleSnapshot('Pinned title', { kind: 'user' }, [], 2) })
  h.controller.onSessionEvent(pinned, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  h.controller.onSessionEvent(pinned, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 0)
  assert.equal(h.warnings.length, 0)
  assert.deepEqual(h.controller.stateOf(pinned), view({ lastAgentSeq: 1 }))

  const cleared = rootSession('cleared')
  h.controller.onSessionEvent(cleared, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  assert.equal(h.controller.stateOf(cleared)?.scheduled, true)
  h.controller.onSessionEvent(cleared, titleEvent(2, { title: 'Renamed', source: { kind: 'user' } }))
  assert.deepEqual(h.controller.stateOf(cleared), view({ lastAgentSeq: 1 }))

  h.controller.onSessionEvent(cleared, userMessageEvent(3, { source: 'agent-message', text: 'Relay' }))
  h.controller.onSessionEvent(cleared, requestHeaderEvent(4))
  assert.equal(h.timers.size, 1)
  h.controller.onSessionEvent(cleared, titleEvent(5, { title: 'Renamed', source: { kind: 'user' } }))
  assert.equal(h.timers.size, 0)
  assert.deepEqual(h.controller.stateOf(cleared), view({ lastAgentSeq: 3 }))
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 0)
})

test('非 user 的 session/title 不清 timer：即使标题 event.seq > lastAgentSeq 到点仍 refresh', async () => {
  const h = createHarness()

  // 标题事件 seq 6 > lastAgentSeq 5，但它可能在读取 seq5 快照前生成，不能证明包含它。
  const s = rootSession('s')
  h.controller.onSessionEvent(s, userMessageEvent(5, { source: 'agent-message', text: 'Relay' }))
  assert.deepEqual(h.controller.stateOf(s), view({ scheduled: true, lastAgentSeq: 5 }))
  h.controller.onSessionEvent(s, titleEvent(6, {
    title: 'Older generation provider title',
    messageSeqs: [1],
    source: { kind: 'provider', provider: 'official-all-prompts' },
  }))
  assert.deepEqual(h.controller.stateOf(s), view({ scheduled: true, lastAgentSeq: 5 }))
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.deepEqual(h.refreshes, [s])
  assert.equal(h.warnings.length, 0)
})

test('回归：agent-message seq5 已到 → seq6 提交非 user 标题 → 75ms 后仍调用 refresh', async () => {
  const h = createHarness()
  const s = rootSession('s')
  h.controller.onSessionEvent(s, userMessageEvent(5, { source: 'agent-message', text: 'Agent message just arrived' }))
  // 旧生成在读取日志快照后提交了一个 provider 来源标题（seq 6），内容不含 seq5；
  // 这不是 user pin，不能据此跳过 refresh。
  h.controller.onSessionEvent(s, titleEvent(6, {
    title: 'Generated before agent message was included',
    messageSeqs: [1],
    source: { kind: 'provider', provider: 'dsh-session-title-sync' },
  }))
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 1)
  assert.equal(h.warnings.length, 0)
})

test('timer fire 时当前标题 eventSeq 更大（非 user 来源）也不能跳过 refresh', async () => {
  const h = createHarness()
  const s = rootSession('s', {
    title: titleSnapshot('Bigger seq title', { kind: 'provider', provider: 'other' }, [1], 5),
  })
  h.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  assert.equal(h.timers.size, 1)
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 1)
  assert.equal(h.warnings.length, 0)
  assert.deepEqual(h.controller.stateOf(s), view({ lastAgentSeq: 1 }))
})

test('subagent 会话完全忽略（incoming agent-message/request/header 不排期也不 refresh）', async () => {
  const h = createHarness()
  const s = makeSession('sub', { origin: 'subagent' })
  h.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  h.controller.onSessionEvent(s, requestHeaderEvent(2))
  assert.equal(h.controller.stateOf(s), undefined)
  assert.equal(h.timers.size, 0)
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 0)
})

test('fire 时会话非 live 则跳过 refresh', async () => {
  const h = createHarness()
  const s = rootSession('s')
  h.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  h.controller.onSessionEvent(s, requestHeaderEvent(2))
  s.live = false
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 0)
  assert.equal(h.warnings.length, 0)
  assert.deepEqual(h.controller.stateOf(s), view({ lastAgentSeq: 1 }))
})

test('refresh 同步抛错 / rejection 都只 warn，不向会话抛，也不会无限重跑', async () => {
  for (const mode of ['reject', 'throw']) {
    const h = createHarness({
      refresh: mode === 'reject'
        ? async () => { throw new Error('refresh exploded') }
        : () => { throw new Error('refresh exploded sync') },
    })
    const s = rootSession(`s-${mode}`)
    h.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
    h.controller.onSessionEvent(s, requestHeaderEvent(2))
    await h.timers.runAll()
    await flush()
    assert.equal(h.refreshes.length, 1, mode)
    assert.equal(h.warnings.length, 1, mode)
    assert.match(h.warnings[0], /main title refresh failed/)
    assert.match(h.warnings[0], /refresh exploded/, mode)
    assert.equal(h.controller.stateOf(s)?.inFlight, false)
  }
})

test('refresh 正常取消（AbortError / superseded / disposed / state changed）不 warn；普通 aborted 等非预期错误仍 warn', async () => {
  const cancellations = [
    () => Object.assign(new Error('request stopped'), { name: 'AbortError' }),
    () => new Error('title refresh superseded by newer title input'),
    () => new Error('session disposed during title generation'),
    () => new Error('session title generation state changed'),
    () => new Error('title generation state changed'),
  ]
  for (const makeError of cancellations) {
    assert.equal(isNormalRefreshCancellation(makeError()), true, makeError().message)
    const h = createHarness({ refresh: () => { throw makeError() } })
    const s = rootSession('s')
    h.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
    h.controller.onSessionEvent(s, requestHeaderEvent(2))
    await h.timers.runAll()
    await flush()
    assert.equal(h.refreshes.length, 1, makeError().message)
    assert.equal(h.warnings.length, 0, makeError().message)
    assert.equal(h.controller.stateOf(s)?.inFlight, false)
  }
  assert.equal(isNormalRefreshCancellation(new Error('service offline')), false)
  const unexpected = createHarness({ refresh: async () => { throw new Error('service offline') } })
  const s = rootSession('s')
  unexpected.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  unexpected.controller.onSessionEvent(s, requestHeaderEvent(2))
  await unexpected.timers.runAll()
  await flush()
  assert.equal(unexpected.warnings.length, 1)
  assert.match(unexpected.warnings[0], /service offline/)

  // 普通 provider 的 "aborted" 错误不是可识别的 supersede/dispose 取消，照常 warn。
  assert.equal(isNormalRefreshCancellation(new Error('request aborted while reading title input')), false)
  assert.equal(isNormalRefreshCancellation(new Error('title refresh cancelled')), false)
})

test('每会话至多一个 refresh 在途；在途时新 agent-message 只在 settle 后因新 seq 重跑一次', async () => {
  const pending = []
  const h = createHarness({
    refresh: () => {
      const run = deferred()
      pending.push(run)
      return run.promise
    },
  })
  const s = rootSession('s')
  h.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'First' }))
  h.controller.onSessionEvent(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 1)
  assert.equal(pending.length, 1)
  assert.equal(h.controller.stateOf(s)?.inFlight, true)
  assert.equal(h.controller.stateOf(s)?.rerun, false)

  // 第一轮未结束时又收到新 agent-message + request/header：timer 只能记 rerun，不重叠调用。
  h.controller.onSessionEvent(s, userMessageEvent(3, { source: 'agent-message', text: 'Second' }))
  h.controller.onSessionEvent(s, requestHeaderEvent(4))
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 1)
  assert.equal(pending.length, 1)
  assert.equal(h.maxActive, 1)
  assert.deepEqual(h.controller.stateOf(s), view({
    inFlight: true,
    rerun: true,
    lastAgentSeq: 3,
  }))

  // 第一轮 settle 后 lastAgentSeq 增长，串行开始第二轮。
  pending[0].resolve(undefined)
  await flush()
  assert.equal(h.refreshes.length, 2)
  assert.equal(pending.length, 2)
  assert.equal(h.maxActive, 1)
  assert.equal(h.controller.stateOf(s)?.inFlight, true)
  assert.equal(h.controller.stateOf(s)?.rerun, false)

  // 第二轮没有新 agent-message：settle 后停止，不再重跑。
  pending[1].resolve(undefined)
  await flush()
  await flush()
  assert.equal(h.refreshes.length, 2)
  assert.equal(h.maxActive, 1)
  assert.equal(h.controller.stateOf(s)?.inFlight, false)
  assert.equal(h.controller.stateOf(s)?.rerun, false)
  assert.equal(h.timers.size, 0)
})

test('在途 refresh 期间收到新的 provider/fallback 标题不清 rerun 意图：settle 后仍串行重跑', async () => {
  const pending = []
  const h = createHarness({
    refresh: () => {
      const run = deferred()
      pending.push(run)
      return run.promise
    },
  })
  const s = rootSession('s')
  h.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'First' }))
  h.controller.onSessionEvent(s, requestHeaderEvent(2))
  await h.timers.runAll()
  assert.equal(pending.length, 1)

  h.controller.onSessionEvent(s, userMessageEvent(3, { source: 'agent-message', text: 'Second' }))
  h.controller.onSessionEvent(s, requestHeaderEvent(4))
  await h.timers.runAll()
  assert.equal(h.controller.stateOf(s)?.rerun, true)
  assert.equal(h.controller.stateOf(s)?.lastAgentSeq, 3)

  // 标题事件 seq 7 > lastAgentSeq 3 不能证明内容包含 seq3；rerun 意图必须保留。
  h.controller.onSessionEvent(s, titleEvent(7, {
    title: 'Previously generated provider title',
    messageSeqs: [1],
    source: { kind: 'provider', provider: 'official-all-prompts' },
  }))
  assert.equal(h.controller.stateOf(s)?.rerun, true)

  pending[0].resolve(undefined)
  await flush()
  await flush()
  assert.equal(h.refreshes.length, 2)
  assert.equal(pending.length, 2)
  assert.equal(h.controller.stateOf(s)?.inFlight, true)
  assert.equal(h.controller.stateOf(s)?.rerun, false)

  pending[1].resolve(undefined)
  await flush()
  await flush()
  assert.equal(h.controller.stateOf(s)?.inFlight, false)
  assert.equal(h.controller.stateOf(s)?.rerun, false)
  assert.equal(h.refreshes.length, 2)
})

test('refresh 无结果且没有新 agent-message 时不会无限重跑', async () => {
  const h = createHarness()
  const s = rootSession('s')
  h.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  h.controller.onSessionEvent(s, requestHeaderEvent(2))
  await h.timers.runAll()
  await flush()
  await flush()
  assert.equal(h.refreshes.length, 1)
  assert.equal(h.controller.stateOf(s)?.inFlight, false)
  assert.equal(h.controller.stateOf(s)?.rerun, false)
  assert.equal(h.timers.size, 0)
})

test('session/disposed 清 pending/timer；dispose() 清所有状态，之后事件被忽略；卸载后 refresh rejection 静默', async () => {
  const h = createHarness()
  const a = rootSession('a')
  const b = rootSession('b')
  h.controller.onSessionEvent(a, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  h.controller.onSessionEvent(b, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  assert.equal(h.timers.size, 2)

  h.controller.onSessionDisposed(a)
  assert.equal(h.timers.size, 1)
  assert.equal(h.controller.stateOf(a), undefined)

  h.controller.dispose()
  assert.equal(h.timers.size, 0)
  assert.equal(h.controller.stateOf(b), undefined)

  h.controller.onSessionEvent(a, userMessageEvent(3, { source: 'agent-message', text: 'After dispose' }))
  assert.equal(h.controller.stateOf(a), undefined)
  assert.equal(h.timers.size, 0)
  await h.timers.runAll()
  assert.equal(h.refreshes.length, 0)

  // 在途 refresh 在 dispose 后 reject：不再 warn。
  const pending = []
  const d = createHarness({
    refresh: () => {
      const run = deferred()
      pending.push(run)
      return run.promise
    },
  })
  const s = rootSession('s')
  d.controller.onSessionEvent(s, userMessageEvent(1, { source: 'agent-message', text: 'Relay' }))
  d.controller.onSessionEvent(s, requestHeaderEvent(2))
  await d.timers.runAll()
  assert.equal(d.controller.stateOf(s)?.inFlight, true)
  d.controller.dispose()
  pending[0].reject(new Error('network exploded'))
  await flush()
  assert.equal(d.warnings.length, 0)
  assert.equal(d.refreshes.length, 1)
})

/** 假 Cordis Context：on / effect / sessions / sessionTitle / logger。 */
function createFakeCtx(sessions = []) {
  const listeners = new Map()
  const effects = []
  const warnings = []
  const ctx = {
    on(event, callback) {
      const list = listeners.get(event) ?? []
      list.push(callback)
      listeners.set(event, list)
      return () => {}
    },
    effect(callback, label) {
      const cleanup = callback()
      effects.push({ label, cleanup })
      return cleanup
    },
    sessions: {
      get(id) {
        return sessions.find(session => session.id === id)
      },
    },
    sessionTitle: {
      get: session => session.title,
      refresh: async () => undefined,
    },
    logger: { warn: message => warnings.push(String(message)) },
  }
  return { ctx, listeners, effects, warnings }
}

async function fire(harness, event, ...args) {
  for (const callback of harness.listeners.get(event) ?? []) await callback(...args)
}

test('installMainTitleRefresh：注册监听与 effect；默认 refresh/getTitle/isLive 走 ctx 服务，卸载清 timer', async () => {
  const timers = createFakeTimers()
  const s = rootSession('s')
  const harness = createFakeCtx([s])
  let refreshed = 0
  harness.ctx.sessionTitle.refresh = async () => { refreshed += 1 }
  const controller = installMainTitleRefresh(harness.ctx, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })
  assert.equal(harness.listeners.get('session/event')?.length, 1)
  assert.equal(harness.listeners.get('session/disposed')?.length, 1)
  assert.equal(harness.effects.length, 1)
  assert.equal(harness.effects[0].label, 'dsh-session-title-sync main refresh lifecycle')

  const relay = userMessageEvent(1, { source: 'agent-message', text: 'Relay' })
  s.record(relay)
  await fire(harness, 'session/event', s, relay)
  assert.equal(controller.stateOf(s)?.scheduled, true)
  assert.equal(timers.size, 1)
  const header = requestHeaderEvent(2)
  s.record(header)
  await fire(harness, 'session/event', s, header)
  assert.equal(timers.size, 1)
  await timers.runAll()
  assert.equal(refreshed, 1)
  assert.equal(harness.warnings.length, 0)
  assert.equal(controller.stateOf(s)?.inFlight, false)

  // 新的 timer 在卸载时被清掉，之后事件不再处理。
  const relay2 = userMessageEvent(3, { source: 'agent-message', text: 'Relay again' })
  s.record(relay2)
  await fire(harness, 'session/event', s, relay2)
  const header2 = requestHeaderEvent(4)
  s.record(header2)
  await fire(harness, 'session/event', s, header2)
  assert.equal(timers.size, 1)
  harness.effects[0].cleanup()
  assert.equal(timers.size, 0)
  assert.equal(controller.stateOf(s), undefined)
  await timers.runAll()
  assert.equal(refreshed, 1)

  const after = userMessageEvent(5, { source: 'agent-message', text: 'After dispose' })
  await fire(harness, 'session/event', s, after)
  assert.equal(controller.stateOf(s), undefined)
  assert.equal(timers.size, 0)
})

test('installMainTitleRefresh：默认 refresh rejection 走 ctx.logger.warn 且带插件前缀（非预期错误）', async () => {
  const timers = createFakeTimers()
  const s = rootSession('s')
  const harness = createFakeCtx([s])
  harness.ctx.sessionTitle.refresh = async () => { throw new Error('service offline') }
  installMainTitleRefresh(harness.ctx, {
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })
  const relay = userMessageEvent(1, { source: 'agent-message', text: 'Relay' })
  await fire(harness, 'session/event', s, relay)
  const header = requestHeaderEvent(2)
  await fire(harness, 'session/event', s, header)
  await timers.runAll()
  assert.equal(harness.warnings.length, 1)
  assert.match(harness.warnings[0], /^\[dsh-session-title-sync\] /)
  assert.match(harness.warnings[0], /service offline/)
})

test('installMainTitleRefresh：默认 isLive 要求 ctx.sessions.get(session.id) === session', async () => {
  const timers = createFakeTimers()
  const s = rootSession('s')
  const harness = createFakeCtx([]) // s 不在 store：默认 isLive=false
  let refreshed = 0
  const controller = installMainTitleRefresh(harness.ctx, {
    refresh: async () => { refreshed += 1 },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
  })
  const relay = userMessageEvent(1, { source: 'agent-message', text: 'Relay' })
  await fire(harness, 'session/event', s, relay)
  const header = requestHeaderEvent(2)
  await fire(harness, 'session/event', s, header)
  await timers.runAll()
  assert.equal(refreshed, 0)
  assert.equal(controller.stateOf(s)?.scheduled, false)
})
