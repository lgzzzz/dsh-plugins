/**
 * src/title-llm.ts 的 executeTitleLlm 单测：用假 slot / 假 ctx.llm / 假 Session
 * 验证辅助模型调用、输入校验与错误 finish 透传，并确认不写 session 事件
 * （尤其不写 v4 下不合法的 session/title-llm-request）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_TITLE_SYNC_CONFIG, resolveTitleSyncConfig } from '../src/config.ts'
import { SESSION_TITLE_TIMEOUT_CODE, executeTitleLlm } from '../src/title-llm.ts'
import { makeSession } from './helpers.mjs'

const configWith = (overrides = {}) =>
  resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, ...overrides })

const STOP_CHUNKS = [
  { type: 'block-start', index: 0, blockType: 'text' },
  { type: 'text-delta', index: 0, text: 'Fix ' },
  { type: 'text-delta', index: 0, text: 'tests' },
  { type: 'block-end', index: 0, block: { type: 'text', text: 'Fix tests' } },
  { type: 'finish', reason: { kind: 'stop' } },
]

/** 假 AuxiliarySlot：resolve 记录 primaryRoute/signal 并返回固定 route 与 configure。 */
function createFakeSlot(route = { provider: 'aux-provider', model: 'aux-model' }) {
  const configure = () => {}
  const calls = []
  return {
    calls,
    configure,
    async resolve(primaryRoute, signal) {
      calls.push({ primaryRoute, signal })
      return { route, configure }
    },
  }
}

/** 假 ctx.llm：prepareCall 返回 call.config 与一个流式 stream。 */
function createFakeLlm(chunks) {
  const prepareCalls = []
  const streamCalls = []
  const ctx = {
    llm: {
      async prepareCall(route, signal, configure) {
        prepareCalls.push({ route, signal, configure })
        return {
          config: { ...route, temperature: 0.25 },
          stream(options) {
            streamCalls.push(options)
            return (async function* () {
              for (const chunk of chunks) yield chunk
            })()
          },
        }
      },
    },
  }
  return { ctx, prepareCalls, streamCalls }
}

test('executeTitleLlm：slot 解析路由、ctx.llm 流式组装，返回 blocks/finish/route 且不写 session 事件', async () => {
  const session = makeSession('s')
  const slot = createFakeSlot()
  const { ctx, prepareCalls, streamCalls } = createFakeLlm(STOP_CHUNKS)
  const prepared = { system: 'SYS', input: 'Generate the title from INPUT', messageSeqs: [1] }
  const request = { session, messages: [], signal: new AbortController().signal }

  const response = await executeTitleLlm(
    ctx,
    configWith({ maxOutputTokens: 321 }),
    request,
    prepared,
    slot,
  )

  assert.equal(slot.calls.length, 1)
  assert.deepEqual(slot.calls[0].primaryRoute, { provider: 'main-provider', model: 'main-model' })
  assert.ok(slot.calls[0].signal instanceof AbortSignal)

  assert.equal(prepareCalls.length, 1)
  assert.deepEqual(prepareCalls[0].route, {
    provider: 'aux-provider',
    model: 'aux-model',
    maxTokens: 321,
  })
  assert.equal(prepareCalls[0].configure, slot.configure)
  assert.ok(prepareCalls[0].signal instanceof AbortSignal)

  assert.equal(streamCalls.length, 1)
  const options = streamCalls[0]
  assert.equal(options.system, prepared.system)
  assert.equal(options.sessionId, 's')
  assert.equal(options.purpose, 'session-title')
  assert.ok(options.signal instanceof AbortSignal)
  assert.equal(options.messages.length, 1)
  assert.equal(options.messages[0].role, 'user')
  assert.deepEqual(options.messages[0].source, { kind: 'dsh-session-title-llm' })
  assert.equal(options.messages[0].content[0].type, 'text')
  assert.equal(options.messages[0].content[0].text, prepared.input)

  assert.deepEqual(response.blocks, [{ type: 'text', text: 'Fix tests' }])
  assert.deepEqual(response.finish, { kind: 'stop' })
  assert.deepEqual(response.model, { provider: 'aux-provider', model: 'aux-model' })

  // 不写任何 session 事件（尤其不能写 session/title-llm-request）。
  assert.equal(session.appended.length, 0)
  assert.equal(session.events.length, 0)
  assert.equal(session.events.some(event => event.type === 'session/title-llm-request'), false)
})

test('executeTitleLlm：requestHeader 无路由时 slot.resolve 收到 undefined', async () => {
  const session = makeSession('s', { headerConfig: null })
  const slot = createFakeSlot()
  const { ctx } = createFakeLlm(STOP_CHUNKS)
  await executeTitleLlm(
    ctx,
    configWith(),
    { session, messages: [], signal: new AbortController().signal },
    { system: 'SYS', input: 'INPUT', messageSeqs: [1] },
    slot,
  )
  assert.equal(slot.calls.length, 1)
  assert.equal(slot.calls[0].primaryRoute, undefined)
})

test('executeTitleLlm：request.route 优先于 session.requestHeader() 的配置', async () => {
  const session = makeSession('s', { headerConfig: { provider: 'header-provider', model: 'header-model' } })
  const slot = createFakeSlot()
  const { ctx } = createFakeLlm(STOP_CHUNKS)
  await executeTitleLlm(
    ctx,
    configWith(),
    {
      session,
      messages: [],
      route: { provider: 'scheduled-provider', model: 'scheduled-model' },
      signal: new AbortController().signal,
    },
    { system: 'SYS', input: 'INPUT', messageSeqs: [1] },
    slot,
  )
  assert.equal(slot.calls.length, 1)
  assert.deepEqual(slot.calls[0].primaryRoute, { provider: 'scheduled-provider', model: 'scheduled-model' })
})

test('executeTitleLlm：空 messageSeqs / 超 maxInputBytes / 已 abort 都拒绝，且不调模型', async () => {
  const session = makeSession('s')
  const slot = createFakeSlot()
  const { ctx, prepareCalls } = createFakeLlm(STOP_CHUNKS)
  const request = () => ({ session, messages: [], signal: new AbortController().signal })

  await assert.rejects(
    () => executeTitleLlm(ctx, configWith(), request(), { system: 'S', input: 'I', messageSeqs: [] }, slot),
    /at least one source message is required/,
  )
  await assert.rejects(
    () =>
      executeTitleLlm(
        ctx,
        configWith({ maxInputBytes: 3 }),
        request(),
        { system: 'S', input: 'too long', messageSeqs: [1] },
        slot,
      ),
    /exceeding maxInputBytes/,
  )

  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    () =>
      executeTitleLlm(
        ctx,
        configWith(),
        { session, messages: [], signal: aborted.signal },
        { system: 'S', input: 'I', messageSeqs: [1] },
        slot,
      ),
    error => error?.name === 'AbortError',
  )

  assert.equal(slot.calls.length, 0)
  assert.equal(prepareCalls.length, 0)
})

test('executeTitleLlm：error / aborted finish 原样返回（由 parseTitle 拒绝），仍不写事件', async () => {
  for (const kind of ['error', 'aborted']) {
    const failure = { message: `${kind} from provider`, code: 'PROVIDER' }
    const { ctx } = createFakeLlm([{ type: 'finish', reason: { kind, failure } }])
    const session = makeSession('s')
    const response = await executeTitleLlm(
      ctx,
      configWith(),
      { session, messages: [], signal: new AbortController().signal },
      { system: 'SYS', input: 'INPUT', messageSeqs: [1] },
      createFakeSlot(),
    )
    assert.equal(response.finish.kind, kind)
    assert.equal(response.finish.failure?.message, `${kind} from provider`)
    assert.deepEqual(response.blocks, [])
    assert.equal(session.appended.length, 0)
  }
})

test('SESSION_TITLE_TIMEOUT_CODE 与官方沿用值一致', () => {
  assert.equal(SESSION_TITLE_TIMEOUT_CODE, 'SESSION_TITLE_TIMEOUT')
})
