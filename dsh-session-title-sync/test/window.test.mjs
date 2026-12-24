/**
 * 旧 dsh-session-title-window 的窗口单测迁移：统一成严格 fitInput 语义。
 * framing 前缀改成 "messages"（含来源种类），超预算丢最旧并重算；最新单条仍
 * 放不下时 UTF-8 安全截断（绝不超预算、也不放宽 maxInputBytes）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildInput, fitInput } from '../src/prompt.ts'

const GENERATE_PREFIX = 'Generate the session title from this JSON array of messages:\n'
const UPDATE_PREFIX = 'Update the session title from this JSON object:\n'

const msg = (seq, text, sourceKind = 'user') => ({ seq, text, sourceKind })
const bytes = (messages, currentTitle) => Buffer.byteLength(buildInput(messages, currentTitle), 'utf8')
const seqs = messages => messages.map(message => message.seq)

test('buildInput：无锚点使用数组前缀与紧凑 JSON 数组（带 sourceKind）', () => {
  const messages = [msg(3, 'Fix failing tests'), msg(8, 'Add docs', 'agent-message')]

  const input = buildInput(messages)
  assert.equal(
    input,
    GENERATE_PREFIX
      + '[{"seq":3,"text":"Fix failing tests","sourceKind":"user"},{"seq":8,"text":"Add docs","sourceKind":"agent-message"}]',
  )
  assert.equal(input, GENERATE_PREFIX + JSON.stringify(messages))
  assert.deepEqual(JSON.parse(input.slice(GENERATE_PREFIX.length)), messages)
})

test('buildInput：有锚点使用对象前缀与 { currentTitle, messages } 结构', () => {
  const messages = [msg(3, 'Fix failing tests')]

  const input = buildInput(messages, 'Existing title')
  assert.equal(input, UPDATE_PREFIX + JSON.stringify({ currentTitle: 'Existing title', messages }))
  const parsed = JSON.parse(input.slice(UPDATE_PREFIX.length))
  assert.deepEqual(Object.keys(parsed), ['currentTitle', 'messages'])
  assert.equal(parsed.currentTitle, 'Existing title')
  assert.deepEqual(parsed.messages, messages)
})

test('buildInput：undefined 才无锚点；空字符串仍走锚点对象', () => {
  assert.equal(buildInput([], undefined), GENERATE_PREFIX + '[]')
  assert.equal(buildInput([], ''), UPDATE_PREFIX + '{"currentTitle":"","messages":[]}')
})

test('fitInput：空输入返回 []', () => {
  assert.deepEqual(fitInput([], { maxInputBytes: 1 }), {
    input: '',
    messages: [],
    messageSeqs: [],
    truncated: false,
  })
  assert.deepEqual(fitInput([], { currentTitle: 'Existing title', maxInputBytes: 10_000 }), {
    input: '',
    messages: [],
    messageSeqs: [],
    truncated: false,
  })
})

test('fitInput：全量能放下时返回全部消息，顺序与对象内容一致', () => {
  const messages = [msg(11, 'First question'), msg(22, 'Second question'), msg(33, 'Third question')]
  const fitted = fitInput(messages, { maxInputBytes: bytes(messages) })

  assert.deepEqual(fitted.messages, messages)
  assert.deepEqual(seqs(fitted.messages), [11, 22, 33])
  assert.equal(new Set(seqs(fitted.messages)).size, fitted.messages.length)
})

test('fitInput：超预算时丢掉最旧消息，保留连续的最新后缀', () => {
  const messages = Array.from({ length: 6 }, (_, index) => msg(index + 1, 'x'.repeat(30)))
  const budget = bytes(messages.slice(-3))
  const fitted = fitInput(messages, { maxInputBytes: budget })

  assert.deepEqual(fitted.messages, messages.slice(-3))
  assert.deepEqual(seqs(fitted.messages), [4, 5, 6])
  assert.ok(bytes(fitted.messages) <= budget)
  // 加回下一条（被丢掉的最旧消息）就超预算。
  assert.ok(bytes([messages[2], ...fitted.messages]) > budget)
})

test('fitInput：当前标题计入预算（同样消息集，带锚点时窗口更小）', () => {
  const messages = Array.from({ length: 6 }, (_, index) => msg(index + 1, 'x'.repeat(40)))
  const budget = bytes(messages.slice(-2))

  const plain = fitInput(messages, { maxInputBytes: budget })
  const anchored = fitInput(messages, { currentTitle: 'anchored title', maxInputBytes: budget })
  assert.equal(plain.messages.length, 2)
  assert.ok(anchored.messages.length < plain.messages.length)
  assert.deepEqual(anchored.messages, messages.slice(-1))
  assert.ok(bytes(anchored.messages, 'anchored title') <= budget)
  assert.ok(bytes(anchored.messages, undefined) <= budget)
})

test('fitInput：恰好等于 maxInputBytes 时仍可接受；少 1 字节就少装', () => {
  const messages = [msg(1, 'aaa'), msg(2, 'bbb'), msg(3, 'ccc')]
  const budget = bytes(messages, 'anchor')

  const exact = fitInput(messages, { currentTitle: 'anchor', maxInputBytes: budget })
  assert.deepEqual(exact.messages, messages)
  assert.equal(bytes(exact.messages, 'anchor'), budget)

  const smaller = fitInput(messages, { currentTitle: 'anchor', maxInputBytes: budget - 1 })
  assert.ok(smaller.messages.length < messages.length)
  assert.deepEqual(smaller.messages, messages.slice(-2))
})

test('fitInput：中文/emoji 按 UTF-8 字节计数，而不是字符串长度', () => {
  const messages = [msg(1, '中文测试🙂'), msg(2, '标题😀')]
  const full = buildInput(messages)
  const charBudget = full.length
  const byteBudget = Buffer.byteLength(full, 'utf8')

  assert.ok(charBudget < byteBudget)
  assert.deepEqual(fitInput(messages, { maxInputBytes: byteBudget }).messages, messages)
  assert.deepEqual(fitInput(messages, { maxInputBytes: charBudget }).messages, messages.slice(-1))
})

test('fitInput：最新单条自身放不下时截断文本（UTF-8 安全、不超预算、不放宽上限）', () => {
  const newest = msg(2, 'x'.repeat(200))
  const messages = [msg(1, 'ok'), newest]
  for (const anchor of [undefined, '旧标题']) {
    const budget = Buffer.byteLength(buildInput([{ ...newest, text: '' }], anchor), 'utf8') + 20
    const fitted = fitInput(messages, { currentTitle: anchor, maxInputBytes: budget })
    assert.deepEqual(seqs(fitted.messages), [2])
    assert.ok(fitted.messages[0].text.length < 200)
    assert.ok(fitted.messages[0].text.length > 0)
    const encoded = Buffer.byteLength(fitted.input, 'utf8')
    assert.ok(encoded <= budget)
    assert.ok(!fitted.input.includes('\uFFFD'))
  }
})

test('fitInput：maxInputBytes 必须是正整数', () => {
  const messages = [msg(1, 'x')]
  for (const maxInputBytes of [0, -1, 1.5, Number.NaN]) {
    assert.throws(
      () => fitInput(messages, { maxInputBytes }),
      /maxInputBytes must be a positive integer/,
      `maxInputBytes=${String(maxInputBytes)}`,
    )
  }
})
