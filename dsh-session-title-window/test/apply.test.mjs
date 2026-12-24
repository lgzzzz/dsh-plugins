/**
 * index.ts 的 apply 接线测试：mock 共享 title-llm 执行器（不调用真实 LLM），
 * 验证 provider 注册、锚点规则、窗口 messageSeqs 与 omitted 系统提示。
 */
import assert from 'node:assert/strict'
import { mock, test } from 'node:test'

import { systemPrompt } from '../src/prompt.ts'
import { frameMessages, windowMessages } from '../src/window.ts'

const LLM_MODULE = '@deepseek-ai/dsh-session-title-llm'
const realLlm = await import(LLM_MODULE)

const executed = []
const bindings = []
const FAKE_SLOT = { fakeSlot: true }
let nextResponse = null

mock.module(LLM_MODULE, {
  exports: {
    ...realLlm,
    bindSessionTitleModel(ctx, page) {
      bindings.push([ctx, page])
      return FAKE_SLOT
    },
    async executeSessionTitleLlm(...args) {
      executed.push(args)
      return nextResponse
    },
  },
})

const plugin = await import('../index.ts')

const CONFIG = {
  targetWords: 5,
  targetCjkCharacters: 10,
  maxInputBytes: 280,
  maxOutputTokens: 4096,
  timeoutMs: 60000,
}

const MESSAGES = Array.from({ length: 6 }, (_, index) => ({
  seq: (index + 1) * 10,
  text: 'x'.repeat(40),
}))

const ANCHOR = '旧标题'

const makeResponse = (text = '窗口标题') => ({
  blocks: [{ type: 'text', text }],
  finish: { kind: 'stop' },
  model: { provider: 'aux-provider', model: 'aux-model' },
})

function makeCtx() {
  const registered = []
  const ctx = {
    sessionTitle: {
      register(provider) {
        registered.push(provider)
        return () => {}
      },
    },
    llm: {},
    sessions: {},
  }
  return { ctx, registered }
}

const requestFor = (currentTitle) => ({
  messages: MESSAGES,
  ...(currentTitle === undefined ? {} : { currentTitle }),
  signal: new AbortController().signal,
  route: { provider: 'main-provider', model: 'main-model' },
})

test('apply：校验配置、绑定 bundle 槽并注册 dsh-session-title-window provider', () => {
  bindings.length = 0
  const { ctx, registered } = makeCtx()
  nextResponse = makeResponse()

  plugin.apply(ctx, CONFIG)

  assert.equal(bindings.length, 1)
  assert.equal(bindings[0][0], ctx)
  assert.equal(bindings[0][1], 'bundle')
  assert.equal(registered.length, 1)
  assert.equal(registered[0].id, 'dsh-session-title-window')
  assert.equal(registered[0].automatic, 'all-prompts')
  assert.equal(typeof registered[0].generate, 'function')
})

test('generate：以 provider 标题为锚点时用窗口 messageSeqs 和 omitted 提示', async () => {
  executed.length = 0
  const { ctx, registered } = makeCtx()
  nextResponse = makeResponse('窗口标题')
  plugin.apply(ctx, CONFIG)

  const expected = windowMessages(MESSAGES, ANCHOR, CONFIG.maxInputBytes)
  assert.ok(expected.length > 0 && expected.length < MESSAGES.length)
  const expectedSeqs = expected.map(message => message.seq)

  const request = requestFor({ title: ANCHOR, source: { kind: 'provider', provider: 'old-provider' } })
  const result = await registered[0].generate(request)

  assert.equal(executed.length, 1)
  const [passedCtx, passedConfig, passedRequest, passedProviderId, prepared] = executed[0]
  assert.equal(passedCtx, ctx)
  assert.equal(passedRequest, request)
  assert.equal(passedProviderId, 'dsh-session-title-window')
  assert.equal(passedConfig.maxInputBytes, CONFIG.maxInputBytes)
  assert.ok(Buffer.byteLength(prepared.input, 'utf8') <= CONFIG.maxInputBytes)
  assert.equal(passedConfig.targetWords, CONFIG.targetWords)
  assert.equal(passedConfig.targetCjkCharacters, CONFIG.targetCjkCharacters)
  assert.deepEqual(prepared.messageSeqs, expectedSeqs)
  assert.equal(prepared.input, frameMessages(expected, ANCHOR))
  assert.equal(prepared.system, systemPrompt(CONFIG, true, true))
  assert.match(prepared.system, /Some earlier human messages were omitted for input length/)
  assert.equal(prepared.slot, FAKE_SLOT)
  assert.deepEqual(result.messageSeqs, expectedSeqs)
  assert.equal(result.title, '窗口标题')
  assert.deepEqual(result.model, nextResponse.model)
})

test('generate：fallback 标题不锚定，全量放得下时使用 Generate 数组 framing', async () => {
  executed.length = 0
  const { ctx, registered } = makeCtx()
  const bigConfig = { ...CONFIG, maxInputBytes: 4096 }
  nextResponse = makeResponse('新窗口标题')
  plugin.apply(ctx, bigConfig)

  const request = requestFor({ title: 'fallback 标题', source: { kind: 'fallback' } })
  await registered[0].generate(request)

  const [, passedConfig, , , prepared] = executed[0]
  const expected = windowMessages(MESSAGES, undefined, bigConfig.maxInputBytes)
  assert.deepEqual(expected, MESSAGES)
  assert.equal(passedConfig.maxInputBytes, bigConfig.maxInputBytes)
  assert.deepEqual(prepared.messageSeqs, MESSAGES.map(message => message.seq))
  assert.equal(prepared.input, frameMessages(expected, undefined))
  assert.equal(prepared.input.startsWith('Generate the session title from this JSON array of human messages:\n'), true)
  assert.equal(prepared.system, systemPrompt(bigConfig, false, false))
  assert.ok(!prepared.system.includes('Some earlier human messages were omitted'))
})

test('apply：无效配置在绑定/注册之前抛错', () => {
  bindings.length = 0
  const { ctx, registered } = makeCtx()
  assert.throws(
    () => plugin.apply(ctx, { ...CONFIG, targetWords: 0 }),
    /targetWords must be a positive integer/,
  )
  assert.equal(registered.length, 0)
  assert.equal(bindings.length, 0)

  assert.throws(
    () => plugin.apply(ctx, { ...CONFIG, maxInputBytes: 0 }),
    /maxInputBytes must be a positive integer/,
  )
  assert.equal(registered.length, 0)
})

test('generate：最新单条超预算时仍成功，只带最新 seq 并临时放大 effectiveConfig.maxInputBytes', async () => {
  executed.length = 0
  const { ctx, registered } = makeCtx()
  plugin.apply(ctx, { ...CONFIG, maxInputBytes: 20 })
  nextResponse = makeResponse('兜底标题')

  const result = await registered[0].generate(requestFor(undefined))

  assert.equal(executed.length, 1)
  const [, passedConfig, , , prepared] = executed[0]
  const inputBytes = Buffer.byteLength(prepared.input, 'utf8')
  assert.equal(passedConfig.maxInputBytes, inputBytes)
  assert.ok(passedConfig.maxInputBytes > 20)
  assert.deepEqual(prepared.messageSeqs, [MESSAGES.at(-1).seq])
  assert.deepEqual(result.messageSeqs, [MESSAGES.at(-1).seq])
  assert.equal(prepared.input, frameMessages([MESSAGES.at(-1)], undefined))
  assert.match(prepared.system, /Some earlier human messages were omitted for input length/)
  assert.equal(result.title, '兜底标题')
})

test('apply：maxInputBytes 超过 4096 硬上限时在 bind/register 之前抛错', () => {
  bindings.length = 0
  const { ctx, registered } = makeCtx()
  for (const maxInputBytes of [4097, 32768]) {
    assert.throws(
      () => plugin.apply(ctx, { ...CONFIG, maxInputBytes }),
      /must not exceed|max/i,
    )
  }
  assert.equal(registered.length, 0)
  assert.equal(bindings.length, 0)
})
