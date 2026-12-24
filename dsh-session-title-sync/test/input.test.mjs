/**
 * 标题输入的判定、清洗与收集：所有会话都收 user / agent-message 的拷贝，统一成
 * 人类消息形态 `{ seq, text }`（无 sourceKind）；去掉 relay 前缀与结果投递引导块，
 * 按 seq 排序并跳过空文本。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  TITLE_INPUT_SOURCE_KINDS,
  cleanMessageContent,
  collectTitleMessages,
  hasTitleInput,
  isTitleInputSource,
} from '../src/input.ts'
import { textBlock, userMessageEvent } from './helpers.mjs'

test('isTitleInputSource 只认 user 与 agent-message', () => {
  assert.deepEqual([...TITLE_INPUT_SOURCE_KINDS], ['user', 'agent-message'])
  for (const source of [
    'user',
    'agent-message',
    { kind: 'user' },
    { kind: 'agent-message' },
    { kind: 'agent-message', name: 'lead', form: 'relay' },
  ]) {
    assert.equal(isTitleInputSource(source), true, JSON.stringify(source))
  }
  for (const source of [
    'agent-instructions',
    'runtime-context',
    'skill-catalog',
    'time-context',
    'system',
    '',
    { kind: 'user-ish' },
    { kind: 42 },
    {},
    undefined,
    null,
  ]) {
    assert.equal(isTitleInputSource(source), false, JSON.stringify(source))
  }
})

test('cleanMessageContent 剥掉 agent-message 的前缀块并保留正文', () => {
  assert.equal(
    cleanMessageContent([textBlock('Agent lead sent a message: Fix the failing tests')], { kind: 'agent-message' }),
    'Fix the failing tests',
  )
  assert.equal(
    cleanMessageContent(
      [textBlock('Agent lead sent a message: '), textBlock('Fix the failing tests')],
      'agent-message',
    ),
    'Fix the failing tests',
  )
  // user 来源不剥 Agent 前缀。
  assert.equal(
    cleanMessageContent([textBlock('Agent lead sent a message: Fix the failing tests')], 'user'),
    'Agent lead sent a message: Fix the failing tests',
  )
  // 只剥第一个匹配的前缀块，后面的文本原样保留。
  assert.equal(
    cleanMessageContent(
      [
        textBlock('Agent lead sent a message: First part'),
        textBlock('Agent other sent a message: Second part'),
      ],
      'agent-message',
    ),
    'First part\nAgent other sent a message: Second part',
  )
  // 字符串形态（测试便利）也支持同样的前缀剥离。
  assert.equal(cleanMessageContent('  Agent lead sent a message: Fix tests  ', 'agent-message'), 'Fix tests')
  assert.equal(cleanMessageContent('Agent lead sent a message: Fix tests', 'user'), 'Agent lead sent a message: Fix tests')
})

test('cleanMessageContent 丢弃 "Your final answer..." 引导块并保留其它文本块', () => {
  const guidance = 'Your final answer is delivered automatically if your parent is still online. Mention the task.'
  assert.equal(
    cleanMessageContent([textBlock('Do the work.'), textBlock(guidance)], 'user'),
    'Do the work.',
  )
  assert.equal(cleanMessageContent([textBlock('   ' + guidance + ' extra')], 'user'), '')
  // 与前缀块挤在同一个块里时，前缀去掉后仍按引导块丢掉。
  assert.equal(
    cleanMessageContent(
      [textBlock('Agent lead sent a message: ' + guidance)],
      'agent-message',
    ),
    '',
  )

  assert.equal(cleanMessageContent(['Do the work.', '', guidance, 'Then more'].join('\n'), 'user'), 'Do the work.')
  assert.equal(
    cleanMessageContent('Do the work.\n' + guidance + '\nThen more', 'user'),
    'Do the work.',
  )
})

test('cleanMessageContent 按 \\n 连接多个 text 块、忽略非 text 块并 trim', () => {
  assert.equal(
    cleanMessageContent(
      [
        { type: 'reasoning', text: 'internal reasoning' },
        textBlock('  Line one  '),
        { type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' },
        textBlock('Line two'),
      ],
      'user',
    ),
    'Line one  \nLine two',
  )
  assert.equal(cleanMessageContent([], 'user'), '')
  assert.equal(cleanMessageContent([textBlock('   ')], 'user'), '')
  assert.equal(cleanMessageContent([textBlock('Agent lead sent a message: ')], 'agent-message'), '')
})

test('collectTitleMessages 按 seq 排序并只保留 user/agent-message 来源', () => {
  const events = [
    userMessageEvent(9, { source: 'user', text: 'Latest user message' }),
    userMessageEvent(1, { source: 'agent-message', text: 'Agent lead sent a message: Old relay' }),
    userMessageEvent(4, { source: 'agent-instructions', text: 'Instructions ignored' }),
    userMessageEvent(5, { source: 'runtime-context', text: 'Runtime ignored' }),
    userMessageEvent(6, { source: 'skill-catalog', text: 'Skill ignored' }),
    userMessageEvent(7, { source: 'time-context', text: 'Time ignored' }),
    { type: 'assistant/message', seq: 8, data: { source: { kind: 'model' }, content: [textBlock('Assistant ignored')] } },
    userMessageEvent(3, { source: 'agent-message', text: 'Agent lead sent a message: Second relay' }),
  ]
  assert.deepEqual(collectTitleMessages(events), [
    { seq: 1, text: 'Old relay' },
    { seq: 3, text: 'Second relay' },
    { seq: 9, text: 'Latest user message' },
  ])
  for (const message of collectTitleMessages(events)) {
    assert.deepEqual(Object.keys(message).sort(), ['seq', 'text'])
    assert.equal('sourceKind' in message, false)
  }
})

test('collectTitleMessages：user 与 agent-message 都产出统一人类消息拷贝，清洗正确且不含 sourceKind', () => {
  const events = [
    userMessageEvent(1, { source: 'user', text: 'Human question about parser' }),
    userMessageEvent(2, { source: 'agent-message', text: 'Agent lead sent a message: Relay about parser' }),
    userMessageEvent(3, { source: 'agent-message', content: [textBlock('Agent teammate sent a message: '), textBlock('Second relay')] }),
  ]
  const messages = collectTitleMessages(events)
  assert.deepEqual(messages, [
    { seq: 1, text: 'Human question about parser' },
    { seq: 2, text: 'Relay about parser' },
    { seq: 3, text: 'Second relay' },
  ])
  assert.equal(JSON.stringify(messages).includes('sourceKind'), false)
  assert.equal(JSON.stringify(messages).includes('agent-message'), false)
  // 原始事件不被修改，source 仍在日志里。
  assert.equal(events[1].data.source.kind, 'agent-message')
  assert.equal(events[0].data.source.kind, 'user')
})

test('collectTitleMessages 计入 fork/seeded 历史，并支持包含式 throughSeq 上界', () => {
  const events = [
    userMessageEvent(0, { source: 'agent-message', text: 'Agent lead sent a message: Inherited from the fork parent' }),
    userMessageEvent(1, { source: 'user', text: 'Own prompt' }),
    userMessageEvent(5, { source: 'user', text: 'Later prompt' }),
  ]
  assert.deepEqual(collectTitleMessages(events), [
    { seq: 0, text: 'Inherited from the fork parent' },
    { seq: 1, text: 'Own prompt' },
    { seq: 5, text: 'Later prompt' },
  ])
  assert.deepEqual(collectTitleMessages(events, 1), [
    { seq: 0, text: 'Inherited from the fork parent' },
    { seq: 1, text: 'Own prompt' },
  ])
  assert.deepEqual(collectTitleMessages(events, 0), [
    { seq: 0, text: 'Inherited from the fork parent' },
  ])
})

test('collectTitleMessages 跳过清洗后为空的消息，且 hasTitleInput 反映是否有合格输入', () => {
  const events = [
    userMessageEvent(1, { source: 'user', content: [textBlock('   ')] }),
    userMessageEvent(2, { source: 'agent-message', content: [textBlock('Agent lead sent a message: ')] }),
    userMessageEvent(3, { source: 'user', content: [textBlock('Your final answer is delivered automatically if your parent is still online.')] }),
    userMessageEvent(4, { source: 'user', content: [textBlock('\u0000\u200b')] }),
    userMessageEvent(5, { source: 'agent-message', content: [textBlock('Agent lead sent a message: Real title input')] }),
  ]
  assert.deepEqual(collectTitleMessages(events), [
    { seq: 5, text: 'Real title input' },
  ])
  assert.equal(hasTitleInput(events), true)
  assert.equal(hasTitleInput(events.slice(0, 4)), false)
  assert.deepEqual(collectTitleMessages([]), [])
  assert.equal(hasTitleInput([]), false)
})
