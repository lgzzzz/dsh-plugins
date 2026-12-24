/**
 * 主会话 provider 单测：输入来自完整日志（含 agent-message），messageSeqs 只从
 * request.messages 的合法 human seq 里取；锚点 provider-only、预算/omitted、
 * subagent 不调模型、空输入与空 framing 抛错。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  DEFAULT_TITLE_SYNC_CONFIG,
  resolveTitleSyncConfig,
} from '../src/config.ts'
import { collectTitleMessages } from '../src/input.ts'
import { createMainTitleProvider } from '../src/provider.ts'
import { buildInput, fitInput } from '../src/prompt.ts'
import { fallbackSessionTitle } from '@deepseek-ai/dsh-session-title'
import { makeSession, okResponse, userMessageEvent } from './helpers.mjs'

const configWith = (overrides = {}) =>
  resolveTitleSyncConfig({ ...DEFAULT_TITLE_SYNC_CONFIG, ...overrides })

const payloadOf = input => JSON.parse(input.slice(input.indexOf('\n') + 1))

function makeProvider(overrides = {}, response = okResponse('Unified title')) {
  const calls = []
  const provider = createMainTitleProvider(configWith(overrides), {
    execute: async (request, prepared) => {
      calls.push({ request, prepared })
      return typeof response === 'function' ? response(request, prepared) : response
    },
  })
  return { provider, calls }
}

const snapshot = (title, source, messageSeqs = [1]) => ({
  title,
  messageSeqs,
  source,
  eventSeq: 100,
  updatedAt: 0,
})

const requestFor = (session, messages, extra = {}) => ({
  session,
  messages,
  signal: new AbortController().signal,
  ...extra,
})

test('provider 元数据：id 为 dsh-session-title-sync，automatic 为 all-prompts', () => {
  const { provider } = makeProvider()
  assert.equal(provider.id, 'dsh-session-title-sync')
  assert.equal(provider.automatic, 'all-prompts')
})

test('generate：用 readEvents 从完整日志收集 user + agent-message，request.messages 只用来筛 messageSeqs', async () => {
  const events = [
    userMessageEvent(1, { source: 'user', text: 'First human question' }),
    userMessageEvent(2, { source: 'agent-message', text: 'Agent lead sent a message: Relay about parser' }),
    userMessageEvent(3, { source: 'user', text: 'Second human question' }),
    userMessageEvent(4, { source: 'agent-message', text: 'Agent teammate sent a message: Additional relay' }),
    userMessageEvent(5, { source: 'runtime-context', text: 'Runtime context ignored' }),
  ]
  const session = makeSession('main', { origin: 'root', events })
  session.snapshotEvents = () => { throw new Error('snapshotEvents must not be called') }
  // 官方 request.messages 只有 human 消息；agent-message 不在其中。
  const humanMessages = [
    { seq: 1, text: 'First human question' },
    { seq: 3, text: 'Second human question' },
  ]
  const { provider, calls } = makeProvider()
  const request = requestFor(session, humanMessages, {
    route: { provider: 'main-provider', model: 'main-model' },
  })

  const result = await provider.generate(request)

  assert.equal(calls.length, 1)
  assert.equal(calls[0].request, request)
  assert.equal(session.reads, 1)
  const { prepared } = calls[0]
  assert.deepEqual(payloadOf(prepared.input), [
    { seq: 1, text: 'First human question', sourceKind: 'user' },
    { seq: 2, text: 'Relay about parser', sourceKind: 'agent-message' },
    { seq: 3, text: 'Second human question', sourceKind: 'user' },
    { seq: 4, text: 'Additional relay', sourceKind: 'agent-message' },
  ])
  assert.deepEqual(prepared.messageSeqs, [1, 3])
  assert.deepEqual(result.messageSeqs, [1, 3])
  assert.equal(result.title, 'Unified title')
  assert.deepEqual(result.model, okResponse().model)
  assert.ok(!prepared.system.includes('currentTitle'))
  assert.ok(!prepared.system.includes('Some earlier messages were omitted'))
  // provider 不直接写日志：session/title 由官方 service 接受后写入。
  assert.equal(session.appended.length, 0)
  assert.equal(session.events.some(event => event.type === 'session/title-llm-request'), false)
})

test('generate：窗口只剩 agent-message 时用最后一条人类消息单独重新 fitInput，messageSeqs 即该 human seq', async () => {
  const events = [
    userMessageEvent(1, { source: 'agent-message', text: 'Agent lead sent a message: Relay only' }),
    userMessageEvent(2, { source: 'agent-message', text: 'Agent teammate sent a message: More relay' }),
  ]
  const session = makeSession('main', { origin: 'root', events })
  const humanMessages = [{ seq: 99, text: 'Latest human prompt observed by the service' }]
  const { provider, calls } = makeProvider()

  const result = await provider.generate(requestFor(session, humanMessages))

  assert.equal(calls.length, 1)
  assert.deepEqual(payloadOf(calls[0].prepared.input), [{
    seq: 99,
    text: 'Latest human prompt observed by the service',
    sourceKind: 'user',
  }])
  assert.ok(!calls[0].prepared.input.includes('agent-message'))
  assert.deepEqual(calls[0].prepared.messageSeqs, [99])
  assert.deepEqual(result.messageSeqs, [99])
  // 原全量窗口里的 agent-message 被替换掉，因此带 omitted 提示。
  assert.match(calls[0].prepared.system, /Some earlier messages were omitted for input length; use only the supplied messages\./)
})

test('generate：全量 fitInput 为空但最后一条人类消息单独放得下时，仍只用该人类消息生成', async () => {
  const session = makeSession('main', {
    origin: 'root',
    events: [userMessageEvent(2, { source: 'agent-message', text: 'Agent lead sent a message: ' + 'x'.repeat(200) })],
  })
  const human = { seq: 1, text: 'hi' }
  const emptyHumanFraming = buildInput([{ seq: 1, text: '', sourceKind: 'user' }])
  const budget = Buffer.byteLength(emptyHumanFraming, 'utf8') + 5
  // 对 agent-message 空文本 framing（比 user 多 9 字节）都放不下，全量 fitInput 为空；
  // 但 user "hi" 单独用时 +2 字节，能放下。
  assert.equal(fitInput(collectTitleMessages(session.events), { maxInputBytes: budget }).messages.length, 0)
  assert.equal(
    fitInput([{ seq: 1, text: 'hi', sourceKind: 'user' }], { maxInputBytes: budget }).messages.length,
    1,
  )

  const { provider, calls } = makeProvider({ maxInputBytes: budget })
  const result = await provider.generate(requestFor(session, [human]))

  assert.equal(calls.length, 1)
  assert.deepEqual(payloadOf(calls[0].prepared.input), [{ seq: 1, text: 'hi', sourceKind: 'user' }])
  assert.deepEqual(calls[0].prepared.messageSeqs, [1])
  assert.deepEqual(result.messageSeqs, [1])
})

test('generate：只有 provider 来源的 currentTitle 才锚定（附带稳定性指令与对象 framing）', async () => {
  const events = [userMessageEvent(1, { source: 'user', text: 'Anchor test' })]
  const session = makeSession('main', { origin: 'root', events })
  const humanMessages = [{ seq: 1, text: 'Anchor test' }]

  for (const [label, currentTitle, anchored] of [
    ['provider', snapshot('Existing provider title', { kind: 'provider', provider: 'old-provider', model: { provider: 'aux', model: 'm' } }), true],
    ['fallback', snapshot('Fallback title', { kind: 'fallback' }), false],
    ['user', snapshot('User rename', { kind: 'user' }, []), false],
  ]) {
    const { provider, calls } = makeProvider()
    const result = await provider.generate(requestFor(session, humanMessages, { currentTitle }))
    const { prepared } = calls[0]
    if (anchored) {
      assert.match(prepared.system, /currentTitle/, label)
      assert.match(prepared.system, /If it still accurately describes/, label)
      assert.ok(prepared.input.startsWith('Update the session title from this JSON object:\n'), label)
      assert.deepEqual(payloadOf(prepared.input), {
        currentTitle: 'Existing provider title',
        messages: [{ seq: 1, text: 'Anchor test', sourceKind: 'user' }],
      })
    } else {
      assert.ok(!prepared.system.includes('currentTitle'), label)
      assert.ok(prepared.input.startsWith('Generate the session title from this JSON array of messages:\n'), label)
      assert.ok(Array.isArray(payloadOf(prepared.input)), label)
    }
    assert.deepEqual(result.messageSeqs, [1], label)
  }
})

test('generate：严格预算裁剪输入，omitted 提示在丢旧后出现；messageSeqs 只含仍在窗口内的合法 human seq', async () => {
  const events = Array.from({ length: 6 }, (_, index) => userMessageEvent(index + 1, {
    source: index % 2 === 0 ? 'user' : 'agent-message',
    text: `${index % 2 === 0 ? 'Human' : 'Agent lead sent a message: Relay'} ${'x'.repeat(40)}`,
  }))
  const session = makeSession('main', { origin: 'root', events })
  const humanMessages = events
    .filter(event => event.data.source.kind === 'user')
    .map(event => ({ seq: event.seq, text: 'placeholder' }))
  const budget = 250
  const messages = collectTitleMessages(events)
  const expected = fitInput(messages, { maxInputBytes: budget })
  assert.ok(expected.messages.length > 0 && expected.messages.length < messages.length)
  assert.ok(expected.messageSeqs.some(seq => humanMessages.some(message => message.seq === seq)))

  const { provider, calls } = makeProvider({ maxInputBytes: budget })
  const result = await provider.generate(requestFor(session, humanMessages))
  const { prepared } = calls[0]

  assert.equal(prepared.input, expected.input)
  assert.ok(Buffer.byteLength(prepared.input, 'utf8') <= budget)
  assert.match(prepared.system, /Some earlier messages were omitted for input length; use only the supplied messages\./)
  assert.ok(!prepared.system.includes('current title'))
  const expectedHumanSeqs = expected.messages
    .filter(message => message.sourceKind === 'user')
    .map(message => message.seq)
  assert.deepEqual(prepared.messageSeqs, expectedHumanSeqs)
  assert.deepEqual(result.messageSeqs, expectedHumanSeqs)
  assert.ok(prepared.messageSeqs.every(seq => humanMessages.some(message => message.seq === seq)))
  assert.ok(!prepared.input.includes('Agent lead sent a message:'))
})

test('generate：最新消息被 UTF-8 截断（truncated）也计入 omitted 提示', async () => {
  const text = 'H'.repeat(200)
  const session = makeSession('main', {
    origin: 'root',
    events: [userMessageEvent(1, { source: 'user', text })],
  })
  const emptyFraming = buildInput([{ seq: 1, text: '', sourceKind: 'user' }])
  const budget = Buffer.byteLength(emptyFraming, 'utf8') + 20
  const { provider, calls } = makeProvider({ maxInputBytes: budget })

  const result = await provider.generate(requestFor(session, [{ seq: 1, text }]))

  assert.equal(calls.length, 1)
  assert.ok(Buffer.byteLength(calls[0].prepared.input, 'utf8') <= budget)
  assert.ok(payloadOf(calls[0].prepared.input)[0].text.length < text.length)
  assert.match(calls[0].prepared.system, /Some earlier messages were omitted for input length; use only the supplied messages\./)
  assert.deepEqual(result.messageSeqs, [1])
})

test('generate：subagent 请求不调模型；有 currentTitle 返回它，否则返回确定性 fallback + request.messages seqs', async () => {
  const events = [userMessageEvent(1, { source: 'user', text: 'Subagent human prompt' })]
  const session = makeSession('sub', { origin: 'subagent', events })
  let readCalls = 0
  const originalRead = session.readEvents.bind(session)
  session.readEvents = async () => {
    readCalls += 1
    return originalRead()
  }
  session.snapshotEvents = () => { throw new Error('snapshotEvents must not be called') }
  const humanMessages = [
    { seq: 1, text: 'Subagent human prompt' },
    { seq: 2, text: 'Another human prompt' },
  ]

  const existing = makeProvider()
  const title = snapshot('Existing sub title', { kind: 'provider', provider: 'old-provider' })
  const withTitle = await existing.provider.generate(requestFor(session, humanMessages, { currentTitle: title }))
  assert.equal(existing.calls.length, 0)
  assert.deepEqual(withTitle, { title: 'Existing sub title', messageSeqs: [1, 2] })

  const fallback = makeProvider()
  const withoutTitle = await fallback.provider.generate(requestFor(session, humanMessages))
  assert.equal(fallback.calls.length, 0)
  assert.equal(
    withoutTitle.title,
    fallbackSessionTitle('Subagent human prompt', DEFAULT_TITLE_SYNC_CONFIG.fallbackMaxWords, DEFAULT_TITLE_SYNC_CONFIG.fallbackMaxBytes),
  )
  assert.deepEqual(withoutTitle.messageSeqs, [1, 2])
  assert.equal('model' in withoutTitle, false)
  assert.equal(readCalls, 0)
})

test('generate：request.messages 为空时对主会话与 subagent 都抛错且不调模型', async () => {
  for (const origin of ['root', 'subagent']) {
    const session = makeSession(`s-${origin}`, { origin, events: [] })
    const { provider, calls } = makeProvider()
    await assert.rejects(
      () => provider.generate(requestFor(session, [])),
      /no human messages/,
      origin,
    )
    assert.equal(calls.length, 0, origin)
  }
})

test('generate：最后一条人类消息单独也放不进预算时抛错且不调模型', async () => {
  const session = makeSession('main', {
    origin: 'root',
    events: [userMessageEvent(1, { source: 'user', text: 'Cannot fit' })],
  })
  const { provider, calls } = makeProvider({ maxInputBytes: 1 })
  await assert.rejects(
    () => provider.generate(requestFor(session, [{ seq: 1, text: 'Cannot fit' }])),
    /last human message does not fit maxInputBytes/,
  )
  assert.equal(calls.length, 0)
})

test('generate：parseTitle 拒绝不可接受的 finish（max-tokens），不写标题', async () => {
  const session = makeSession('main', {
    origin: 'root',
    events: [userMessageEvent(1, { source: 'user', text: 'Fix tests' })],
  })
  const bad = okResponse('Truncated title')
  bad.finish = { kind: 'max-tokens' }
  const { provider, calls } = makeProvider({}, bad)
  await assert.rejects(
    () => provider.generate(requestFor(session, [{ seq: 1, text: 'Fix tests' }])),
    /maxOutputTokens/,
  )
  assert.equal(calls.length, 1)
  assert.equal(session.appended.length, 0)
})
