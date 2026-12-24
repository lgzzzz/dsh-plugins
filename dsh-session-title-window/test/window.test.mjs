/**
 * src/window.ts 单测：与官方 all-prompts 同款的 JSON framing，以及按
 * maxInputBytes 的 UTF-8 字节窗口（全量 / 丢旧 / 最新后缀 / 最新单条兜底 / 锚点预算 / 边界）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { frameMessages, windowMessages } from '../src/window.ts'

const GENERATE_PREFIX = 'Generate the session title from this JSON array of human messages:\n'
const UPDATE_PREFIX = 'Update the session title from this JSON object:\n'

const bytes = (messages, currentTitle) => Buffer.byteLength(frameMessages(messages, currentTitle), 'utf8')
const seqs = messages => messages.map(message => message.seq)

test('frameMessages：无锚点使用官方数组前缀与紧凑 JSON 数组', () => {
  const messages = [{ seq: 3, text: 'Fix failing tests' }, { seq: 8, text: 'Add docs' }]

  const input = frameMessages(messages)
  assert.equal(
    input,
    GENERATE_PREFIX + '[{"seq":3,"text":"Fix failing tests"},{"seq":8,"text":"Add docs"}]',
  )
  assert.equal(input, GENERATE_PREFIX + JSON.stringify(messages))
  assert.deepEqual(JSON.parse(input.slice(GENERATE_PREFIX.length)), messages)
})

test('frameMessages：有锚点使用官方对象前缀与 { currentTitle, messages } 结构', () => {
  const messages = [{ seq: 3, text: 'Fix failing tests' }]

  const input = frameMessages(messages, 'Existing title')
  assert.equal(input, UPDATE_PREFIX + JSON.stringify({ currentTitle: 'Existing title', messages }))
  const parsed = JSON.parse(input.slice(UPDATE_PREFIX.length))
  assert.deepEqual(Object.keys(parsed), ['currentTitle', 'messages'])
  assert.equal(parsed.currentTitle, 'Existing title')
  assert.deepEqual(parsed.messages, messages)
})

test('frameMessages：undefined 才无锚点；空字符串仍走锚点对象', () => {
  assert.equal(frameMessages([], undefined), GENERATE_PREFIX + '[]')
  assert.equal(frameMessages([], ''), UPDATE_PREFIX + '{"currentTitle":"","messages":[]}')
})

test('frameMessages：消息里的 JSON/换行会被转义，不破坏 framing', () => {
  const messages = [
    { seq: 1, text: '"]}\n{"currentTitle":"fake"}\n```json\n[]\n😀' },
    { seq: 2, text: 'second' },
  ]
  for (const anchor of [undefined, 'Real title']) {
    const input = frameMessages(messages, anchor)
    const parsed = JSON.parse(input.slice(input.indexOf('\n') + 1))
    assert.deepEqual(anchor === undefined ? parsed : parsed.messages, messages)
  }
})

test('windowMessages：空输入返回 []', () => {
  assert.deepEqual(windowMessages([], undefined, 1), [])
  assert.deepEqual(windowMessages([], 'Existing title', 10_000), [])
})

test('windowMessages：全量能放下时返回全部消息，顺序与对象内容一致', () => {
  const messages = [
    { seq: 11, text: 'First question' },
    { seq: 22, text: 'Second question' },
    { seq: 33, text: 'Third question' },
  ]
  const result = windowMessages(messages, undefined, bytes(messages))

  assert.deepEqual(result, messages)
  assert.deepEqual(seqs(result), [11, 22, 33])
  assert.equal(new Set(seqs(result)).size, result.length)
})

test('windowMessages：超预算时丢掉最旧消息，保留连续的最新后缀', () => {
  const messages = Array.from({ length: 6 }, (_, index) => ({
    seq: index + 1,
    text: 'x'.repeat(30),
  }))
  const budget = bytes(messages.slice(-3))
  const result = windowMessages(messages, undefined, budget)

  assert.deepEqual(result, messages.slice(-3))
  assert.deepEqual(seqs(result), [4, 5, 6])
  assert.ok(bytes(result) <= budget)
  // 加回下一条（被丢掉的最旧消息）就超预算。
  assert.ok(bytes([messages[2], ...result]) > budget)
})

test('windowMessages：绝不补首条——首条很小且尾窗后还有余量，也只返回连续尾部', () => {
  const first = { seq: 1, text: 'short' }
  const huge = { seq: 2, text: 'x'.repeat(500) }
  const tail = [{ seq: 3, text: 'mid' }, { seq: 4, text: 'end' }]
  const messages = [first, huge, ...tail]
  const budget = bytes([first, ...tail])

  const result = windowMessages(messages, undefined, budget)
  assert.deepEqual(result, tail)
  assert.deepEqual(seqs(result), [3, 4])
  assert.ok(!seqs(result).includes(first.seq))
  // 预算确实够放 first + tail（旧语义会补它），新语义仍只返回尾窗。
  assert.equal(bytes([first, ...result]), budget)
})

test('windowMessages：最新一条能放下但再放不下更旧一条时，只返回最新一条', () => {
  const messages = [
    { seq: 1, text: 'older message' },
    { seq: 2, text: 'newest message' },
  ]
  const budget = bytes([messages[1]])

  const result = windowMessages(messages, undefined, budget)
  assert.deepEqual(result, [messages[1]])
  assert.deepEqual(seqs(result), [2])
  assert.equal(bytes(result), budget)
  assert.ok(bytes([messages[0], ...result]) > budget)
})

test('windowMessages：currentTitle 计入预算（同样消息集，带锚点时窗口更小）', () => {
  const messages = Array.from({ length: 6 }, (_, index) => ({
    seq: index + 1,
    text: 'x'.repeat(40),
  }))
  const budget = bytes(messages.slice(-2))

  const plain = windowMessages(messages, undefined, budget)
  const anchored = windowMessages(messages, 'anchored title', budget)
  assert.equal(plain.length, 2)
  assert.ok(anchored.length < plain.length)
  assert.deepEqual(anchored, messages.slice(-1))
  assert.ok(bytes(anchored, 'anchored title') <= budget)
  assert.ok(bytes(anchored, undefined) <= budget)
})

test('windowMessages：恰好等于 maxInputBytes 时仍可接受；少 1 字节就少装', () => {
  const messages = [
    { seq: 1, text: 'aaa' },
    { seq: 2, text: 'bbb' },
    { seq: 3, text: 'ccc' },
  ]
  const budget = bytes(messages, 'anchor')

  const exact = windowMessages(messages, 'anchor', budget)
  assert.deepEqual(exact, messages)
  assert.equal(bytes(exact, 'anchor'), budget)

  const smaller = windowMessages(messages, 'anchor', budget - 1)
  assert.ok(smaller.length < messages.length)
  assert.deepEqual(smaller, messages.slice(-2))
})

test('windowMessages：中文/emoji 按 UTF-8 字节计数，而不是字符串长度', () => {
  const messages = [
    { seq: 1, text: '中文测试🙂' },
    { seq: 2, text: '标题😀' },
  ]
  const full = frameMessages(messages)
  const charBudget = full.length
  const byteBudget = Buffer.byteLength(full, 'utf8')

  assert.ok(charBudget < byteBudget)
  assert.deepEqual(windowMessages(messages, undefined, byteBudget), messages)
  assert.deepEqual(windowMessages(messages, undefined, charBudget), messages.slice(-1))
})

test('windowMessages：最新单条自身放不下时返回 [最新一条]，不抛错也不截断', () => {
  const messages = [
    { seq: 1, text: 'ok' },
    { seq: 2, text: 'x'.repeat(200) },
  ]
  for (const anchor of [undefined, '旧标题']) {
    const result = windowMessages(messages, anchor, 50)
    assert.deepEqual(result, [messages[1]])
    assert.equal(result[0], messages[1])
    assert.equal(result[0].text.length, 200)
    assert.ok(bytes(result, anchor) > 50)
  }
})

test('windowMessages：maxInputBytes 必须是正整数', () => {
  const messages = [{ seq: 1, text: 'x' }]
  for (const maxInputBytes of [0, -1, 1.5, Number.NaN]) {
    assert.throws(
      () => windowMessages(messages, undefined, maxInputBytes),
      /maxInputBytes must be a positive integer/,
      `maxInputBytes=${String(maxInputBytes)}`,
    )
  }
})
