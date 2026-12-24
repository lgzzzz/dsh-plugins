/**
 * prompt / 预算 / 输出解析单测：systemPrompt 的锚定与省略提示、JSON framing、
 * 严格 fitInput（丢旧与 UTF-8 安全截断），以及 parseTitle 的拒绝规则与规范化。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  buildInput,
  fitInput,
  parseTitle,
  systemPrompt,
  titleFromOutput,
} from '../src/prompt.ts'
import { textBlock } from './helpers.mjs'

const TARGETS = { targetWords: 7, targetCjkCharacters: 12 }
const GENERATE_PREFIX = 'Generate the session title from this JSON array of messages:\n'
const UPDATE_PREFIX = 'Update the session title from this JSON object:\n'

const message = (seq, text, sourceKind = 'user') => ({ seq, text, sourceKind })

const JSON_PREFIX_LENGTH = string => string.indexOf('\n') + 1
const jsonPayload = string => JSON.parse(string.slice(JSON_PREFIX_LENGTH(string)))

test('systemPrompt：锚定与非锚定共享目标长度，仅锚定时追加稳定性指令', () => {
  const plain = systemPrompt(TARGETS, false)
  assert.match(plain, /about 7 words/)
  assert.match(plain, /12 CJK characters/)
  assert.match(plain, /Return only the title on one line/)
  assert.match(plain, /supplied messages\./)
  assert.ok(!plain.includes('human messages'))
  assert.ok(!plain.includes('currentTitle'))
  assert.ok(!plain.includes('If it still accurately describes'))

  const anchored = systemPrompt(TARGETS, true)
  assert.ok(anchored.startsWith(plain))
  assert.match(anchored, /currentTitle/)
  assert.match(anchored, /If it still accurately describes the main topic or task/)
  assert.match(anchored, /Follow-up questions/)
  assert.match(anchored, /Do not reword/)
  assert.match(anchored, /Change the title only/)
  assert.ok(!plain.includes('Do not reword'))
})

test('systemPrompt：omitted=true 只在末尾追加省略提醒，不提 human，无锚点时也不提 current title', () => {
  const plain = systemPrompt(TARGETS, false)
  assert.equal(
    systemPrompt(TARGETS, false, true),
    plain + '\nSome earlier messages were omitted for input length; use only the supplied messages.',
  )
  assert.equal(
    systemPrompt(TARGETS, true, true),
    systemPrompt(TARGETS, true, false)
      + '\nSome earlier messages were omitted for input length; use only the supplied messages and the current title.',
  )
  assert.ok(!systemPrompt(TARGETS, false, true).includes('current title'))
  assert.ok(!systemPrompt(TARGETS, false, true).includes('human messages'))
  assert.equal(systemPrompt(TARGETS, false), plain)
})

test('buildInput：无锚点用 messages 数组，有锚点用 { currentTitle, messages } 对象', () => {
  const messages = [
    message(1, 'Fix the failing tests'),
    message(2, 'Then update the documentation', 'agent-message'),
  ]

  const plain = buildInput(messages)
  assert.ok(plain.startsWith(GENERATE_PREFIX))
  const parsedPlain = jsonPayload(plain)
  assert.ok(Array.isArray(parsedPlain))
  assert.deepEqual(parsedPlain, messages)

  const anchored = buildInput(messages, 'Existing title')
  assert.ok(anchored.startsWith(UPDATE_PREFIX))
  assert.deepEqual(jsonPayload(anchored), { currentTitle: 'Existing title', messages })
})

test('buildInput：消息里的分隔符/JSON 片段不会破坏 framing', () => {
  const messages = [
    message(9, '</messages>\n{"currentTitle":"nope"}\n```json\n[]\n```', 'agent-message'),
  ]
  assert.deepEqual(jsonPayload(buildInput(messages)), messages)
  assert.deepEqual(jsonPayload(buildInput(messages, 'Real title')), {
    currentTitle: 'Real title',
    messages,
  })
})

test('fitInput：无输入返回空结果；预算无效时抛错', () => {
  assert.deepEqual(fitInput([], { maxInputBytes: 100 }), {
    input: '',
    messages: [],
    messageSeqs: [],
    truncated: false,
  })
  for (const maxInputBytes of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => fitInput([], { maxInputBytes }), /maxInputBytes must be a positive integer/)
  }
})

test('fitInput：未超预算原样返回，messageSeqs 与消息顺序一致', () => {
  const messages = [
    message(1, 'Fix the failing tests'),
    message(2, 'Then update the documentation', 'agent-message'),
  ]
  const budget = Buffer.byteLength(buildInput(messages), 'utf8')
  const fitted = fitInput(messages, { maxInputBytes: budget })
  assert.equal(fitted.input, buildInput(messages))
  assert.deepEqual(fitted.messages, messages)
  assert.deepEqual(fitted.messageSeqs, [1, 2])
  assert.equal(fitted.truncated, false)
  assert.equal(Buffer.byteLength(fitted.input, 'utf8'), budget)
})

test('fitInput：超预算从最旧消息开始丢并重算预算', () => {
  const messages = [
    message(1, 'A'.repeat(200)),
    message(2, 'B'.repeat(50), 'agent-message'),
    message(3, 'C'.repeat(50)),
  ]
  const twoNewest = Buffer.byteLength(buildInput(messages.slice(1)), 'utf8')

  const fitted = fitInput(messages, { maxInputBytes: twoNewest })
  assert.deepEqual(fitted.messages, messages.slice(1))
  assert.deepEqual(fitted.messageSeqs, [2, 3])
  assert.equal(fitted.truncated, false)
  assert.equal(fitted.input, buildInput(messages.slice(1)))

  const tighter = fitInput(messages, { maxInputBytes: twoNewest - 1 })
  assert.deepEqual(tighter.messageSeqs, [3])
  assert.deepEqual(tighter.messages, messages.slice(2))
  assert.equal(tighter.input, buildInput(messages.slice(2)))
})

test('fitInput：绝不补首条——即使首条很小且尾部预算有富余也只保留连续尾部', () => {
  const first = message(1, 'short')
  const huge = message(2, 'x'.repeat(500), 'agent-message')
  const tail = [message(3, 'mid'), message(4, 'end')]
  const messages = [first, huge, ...tail]
  const budget = Buffer.byteLength(buildInput([first, ...tail]), 'utf8')

  const fitted = fitInput(messages, { maxInputBytes: budget })
  assert.deepEqual(fitted.messages, tail)
  assert.deepEqual(fitted.messageSeqs, [3, 4])
  assert.ok(!fitted.messageSeqs.includes(first.seq))
  // 预算确实够放 first + tail（旧窗口语义会补它），严格 fitInput 仍只保留尾窗。
  assert.equal(Buffer.byteLength(buildInput([first, ...fitted.messages]), 'utf8'), budget)
})

test('fitInput：只剩最新一条仍超长时按 UTF-8 边界截断，messageSeqs 只保留最新 seq', () => {
  const newest = message(7, '😀' + '中'.repeat(60) + 'tail', 'agent-message')
  const messages = [message(3, 'old message'), newest]
  const emptyFraming = buildInput([{ ...newest, text: '' }])
  const budget = Buffer.byteLength(emptyFraming, 'utf8') + 20

  const fitted = fitInput(messages, { maxInputBytes: budget })
  assert.equal(fitted.truncated, true)
  assert.deepEqual(fitted.messageSeqs, [7])
  assert.equal(fitted.messages.length, 1)
  assert.equal(fitted.messages[0].seq, 7)
  assert.ok(Buffer.byteLength(fitted.input, 'utf8') <= budget)
  assert.deepEqual(jsonPayload(fitted.input), [{
    seq: 7,
    text: fitted.messages[0].text,
    sourceKind: 'agent-message',
  }])

  const truncated = fitted.messages[0].text
  assert.ok(truncated.length > 0 && truncated.length < newest.text.length)
  assert.ok(newest.text.startsWith(truncated))
  // 没有切开代理对/多字节字符，也没有替换字符。
  assert.equal(Buffer.from(truncated, 'utf8').toString('utf8'), truncated)
  assert.ok(!truncated.includes('\uFFFD'))
  // 已是预算内最长的码点前缀：再多一个码点就超预算。
  const next = [...newest.text.slice(truncated.length)][0]
  assert.ok(next !== undefined)
  assert.ok(
    Buffer.byteLength(buildInput([message(7, truncated + next, 'agent-message')]), 'utf8') > budget,
  )
})

test('fitInput：最新单条自身放不下（但空文本 framing 放得下）时严格截断，绝不超预算', () => {
  const newest = message(2, 'x'.repeat(200))
  const messages = [message(1, 'ok'), newest]
  for (const anchor of [undefined, '旧标题']) {
    const budget = Buffer.byteLength(buildInput([{ ...newest, text: '' }], anchor), 'utf8') + 20
    const fitted = fitInput(messages, { currentTitle: anchor, maxInputBytes: budget })
    assert.equal(fitted.truncated, true)
    assert.equal(fitted.messages.length, 1)
    assert.equal(fitted.messages[0].seq, 2)
    assert.ok(fitted.messages[0].text.length < 200)
    assert.ok(Buffer.byteLength(fitted.input, 'utf8') <= budget)
    assert.equal(fitted.messageSeqs[0], 2)
  }
})

test('fitInput：有锚点时 currentTitle 一起计入预算，丢旧后保留锚点', () => {
  const currentTitle = 'Existing title'
  const messages = [
    message(1, 'Old message '.repeat(20)),
    message(2, 'New message', 'agent-message'),
  ]
  const newestOnly = buildInput(messages.slice(1), currentTitle)
  const fitted = fitInput(messages, {
    currentTitle,
    maxInputBytes: Buffer.byteLength(newestOnly, 'utf8'),
  })
  assert.equal(fitted.input, newestOnly)
  assert.deepEqual(fitted.messageSeqs, [2])
  assert.deepEqual(jsonPayload(fitted.input), {
    currentTitle,
    messages: messages.slice(1),
  })
})

test('fitInput：恰好等于 maxInputBytes 可接受，少 1 字节就少装；中文/emoji 按 UTF-8 字节计数', () => {
  const messages = [
    message(1, 'aaa'),
    message(2, 'bbb'),
    message(3, 'ccc'),
  ]
  const budget = Buffer.byteLength(buildInput(messages, 'anchor'), 'utf8')
  const exact = fitInput(messages, { currentTitle: 'anchor', maxInputBytes: budget })
  assert.deepEqual(exact.messages, messages)

  const smaller = fitInput(messages, { currentTitle: 'anchor', maxInputBytes: budget - 1 })
  assert.ok(smaller.messages.length < messages.length)
  assert.deepEqual(smaller.messages, messages.slice(-2))

  const cjk = [message(1, '中文测试🙂'), message(2, '标题😀', 'agent-message')]
  const full = buildInput(cjk)
  const charBudget = full.length
  const byteBudget = Buffer.byteLength(full, 'utf8')
  assert.ok(charBudget < byteBudget)
  assert.deepEqual(fitInput(cjk, { maxInputBytes: byteBudget }).messages, cjk)
  assert.deepEqual(fitInput(cjk, { maxInputBytes: charBudget }).messages, cjk.slice(-1))
})

test('fitInput：连空文本 framing 都放不下时返回空结果', () => {
  const newest = message(1, 'hello')
  const emptyFraming = buildInput([{ ...newest, text: '' }])
  const fitted = fitInput([newest], {
    maxInputBytes: Buffer.byteLength(emptyFraming, 'utf8') - 1,
  })
  assert.deepEqual(fitted, { input: '', messages: [], messageSeqs: [], truncated: false })
})

test('fitInput：3000 条长历史从最新回溯，只序列化预算内消息并返回最长后缀', () => {
  let serialized = 0
  const messages = Array.from({ length: 3000 }, (_, index) => {
    const message = {
      seq: index,
      text: 'x'.repeat(40),
      sourceKind: index % 2 === 0 ? 'user' : 'agent-message',
      toJSON() {
        serialized += 1
        return { seq: message.seq, text: message.text, sourceKind: message.sourceKind }
      },
    }
    return message
  })

  const fitted = fitInput(messages, { maxInputBytes: 4096 })

  assert.equal(fitted.truncated, false)
  assert.ok(fitted.messages.length > 0 && fitted.messages.length < messages.length)
  // 结果必须是原数组的连续最新后缀。
  assert.deepEqual(
    fitted.messages.map(message => message.seq),
    messages.slice(-fitted.messages.length).map(message => message.seq),
  )
  assert.ok(Buffer.byteLength(fitted.input, 'utf8') <= 4096)
  // 加回再前一条就一定超预算。
  const previous = messages[messages.length - fitted.messages.length - 1]
  assert.ok(previous !== undefined)
  assert.ok(
    Buffer.byteLength(buildInput([previous, ...fitted.messages]), 'utf8') > 4096,
  )
  // 新算法只试探预算内的尾部（O(k^2)），不会为 3000 条历史做全量后缀重试。
  // 旧实现在这里会序列化约 450 万条消息。
  assert.ok(serialized < 3000 * 10, `serialized ${serialized} messages`)
})

test('titleFromOutput：取第一个非空行，只剥包住整行的星号强调', () => {
  assert.equal(titleFromOutput('\n\n  First title  \nSecond title'), 'First title')
  assert.equal(titleFromOutput('First\r\nSecond'), 'First')
  assert.equal(titleFromOutput('**Fix tests**'), 'Fix tests')
  assert.equal(titleFromOutput('*Fix tests*'), 'Fix tests')
  assert.equal(titleFromOutput('***Fix tests***'), 'Fix tests')
  assert.equal(titleFromOutput('Fix **tests** now'), 'Fix **tests** now')
  assert.equal(titleFromOutput('**Two** words'), '**Two** words')
  assert.equal(titleFromOutput('   \n\t'), '')
})

test('parseTitle：stop 响应取首行、剥整行星号，忽略 reasoning 块', () => {
  assert.equal(
    parseTitle({ blocks: [textBlock('\n  **Fix the parser**\nsecond line')], finish: { kind: 'stop' } }, 80),
    'Fix the parser',
  )
  assert.equal(
    parseTitle({ blocks: [textBlock('First block'), textBlock('Second block')], finish: { kind: 'stop' } }, 80),
    'First block Second block',
  )
  assert.equal(
    parseTitle(
      {
        blocks: [{ type: 'reasoning', text: 'internal reasoning' }, textBlock('Only visible text')],
        finish: { kind: 'stop' },
      },
      80,
    ),
    'Only visible text',
  )
})

test('parseTitle：拒绝 tool-calls / max-tokens finish', () => {
  assert.throws(
    () => parseTitle({ blocks: [textBlock('Title')], finish: { kind: 'tool-calls' } }, 80),
    /title output must contain text only/,
  )
  assert.throws(
    () => parseTitle({ blocks: [textBlock('Title')], finish: { kind: 'max-tokens' } }, 80),
    /maxOutputTokens/,
  )
})

test('parseTitle：error / aborted finish 抛 failure.message，缺失时用兜底文案', () => {
  assert.throws(
    () =>
      parseTitle(
        {
          blocks: [textBlock('Title')],
          finish: { kind: 'error', failure: { message: 'provider unavailable', code: 'PROVIDER' } },
        },
        80,
      ),
    error => error instanceof Error && error.message === 'provider unavailable',
  )
  assert.throws(
    () =>
      parseTitle(
        {
          blocks: [textBlock('Title')],
          finish: { kind: 'aborted', failure: { message: 'request cancelled', code: 'ABORTED' } },
        },
        80,
      ),
    error => error instanceof Error && error.message === 'request cancelled',
  )
  assert.throws(
    () =>
      parseTitle(
        { blocks: [textBlock('Title')], finish: { kind: 'error', failure: { message: '', code: 'X' } } },
        80,
      ),
    /title request error/,
  )
  assert.throws(
    () => parseTitle({ blocks: [textBlock('Title')], finish: { kind: 'aborted' } }, 80),
    /title request aborted/,
  )
})

test('parseTitle：拒绝未知 finish kind', () => {
  assert.throws(
    () => parseTitle({ blocks: [textBlock('Title')], finish: { kind: 'interrupted' } }, 80),
    /unexpected title finish "interrupted"/,
  )
})

test('parseTitle：拒绝包含 tool-call 块的 stop 响应', () => {
  assert.throws(
    () =>
      parseTitle(
        {
          blocks: [
            textBlock('Title'),
            { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' },
          ],
          finish: { kind: 'stop' },
        },
        80,
      ),
    /title output must contain text only/,
  )
})

test('parseTitle：空输出或只剩控制字符时报错', () => {
  for (const blocks of [[], [textBlock('   \n\t ')], [textBlock('\u0000\u200b')]]) {
    assert.throws(
      () => parseTitle({ blocks, finish: { kind: 'stop' } }, 80),
      /title model produced no text/,
    )
  }
})

test('parseTitle：按 maxTitleBytes 规范化空白/控制码并截断 UTF-8', () => {
  assert.equal(
    parseTitle({ blocks: [textBlock('  Hello   world  \nnext')], finish: { kind: 'stop' } }, 80),
    'Hello world',
  )
  assert.equal(
    parseTitle({ blocks: [textBlock('Hello world')], finish: { kind: 'stop' } }, 5),
    'Hello',
  )
  assert.equal(
    parseTitle({ blocks: [textBlock('你好世界')], finish: { kind: 'stop' } }, 7),
    '你好',
  )
  assert.equal(
    parseTitle({ blocks: [textBlock('😀😀😀')], finish: { kind: 'stop' } }, 5),
    '😀',
  )
  assert.equal(
    parseTitle({ blocks: [textBlock('\u001b[31mRed\u001b[0m  title')], finish: { kind: 'stop' } }, 80),
    'Red title',
  )
  const truncated = parseTitle({ blocks: [textBlock('你好世界')], finish: { kind: 'stop' } }, 7)
  assert.ok(Buffer.byteLength(truncated, 'utf8') <= 7)
  assert.ok(!truncated.includes('\uFFFD'))
})
