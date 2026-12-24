/**
 * src/prompt.ts 单测：官方对齐的 systemPrompt（锚点/省略差异）、titleFromOutput
 * 的首行/星号规则，以及 titleFromResponse 的拒绝与规范化。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { systemPrompt, titleFromOutput, titleFromResponse } from '../src/prompt.ts'

const OFFICIAL_BASE_LINES = [
  'Create a concise title for an AI coding-assistant session from the supplied human messages.',
  'Return only the title on one line, **in plain text of natural language**, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.',
  'Use the language of the messages.',
  'Aim for about 5 words in non-CJK languages or 10 CJK characters.',
  'If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.',
]

const OFFICIAL_ANCHOR_LINES = [
  'An existing title is supplied as currentTitle. If it still accurately describes the main topic or task, return it exactly unchanged.',
  'Follow-up questions, additional details within the same topic, acknowledgements such as "thanks", and requests to continue do not by themselves justify a title change.',
  'Do not reword, polish, shorten, or replace synonyms in an adequate title. Keeping its exact wording takes priority over the target length.',
  'Change the title only when the messages materially change or expand the main topic or task so that the existing title is no longer accurate.',
]

const OMITTED_LINE = 'Some earlier human messages were omitted for input length; use only the supplied messages and the current title.'
const OMITTED_LINE_PLAIN = 'Some earlier human messages were omitted for input length; use only the supplied messages.'

const TARGETS = { targetWords: 5, targetCjkCharacters: 10 }

const response = (blocks, finish = { kind: 'stop' }) => ({
  blocks,
  finish,
  model: { provider: 'aux-provider', model: 'aux-model' },
})

test('systemPrompt：无锚点且 omitted=false 与官方 all-prompts 逐字一致', () => {
  assert.equal(systemPrompt(TARGETS, false), OFFICIAL_BASE_LINES.join('\n'))
  assert.equal(systemPrompt(TARGETS, false, false), OFFICIAL_BASE_LINES.join('\n'))
  assert.ok(!systemPrompt(TARGETS, false).includes('currentTitle'))
})

test('systemPrompt：hasCurrentTitle=true 追加官方稳定性段落，其余不变', () => {
  const plain = systemPrompt(TARGETS, false)
  const anchored = systemPrompt(TARGETS, true)

  assert.equal(anchored, [...OFFICIAL_BASE_LINES, ...OFFICIAL_ANCHOR_LINES].join('\n'))
  assert.ok(anchored.startsWith(plain + '\n'))
  assert.match(anchored, /If it still accurately describes the main topic or task/)
  assert.match(anchored, /Follow-up questions/)
  assert.match(anchored, /Do not reword/)
  assert.match(anchored, /Change the title only/)
})

test('systemPrompt：targetWords / targetCjkCharacters 的数字进入提示', () => {
  const prompt = systemPrompt({ targetWords: 7, targetCjkCharacters: 12 }, false)
  assert.match(prompt, /Aim for about 7 words in non-CJK languages or 12 CJK characters\./)
  assert.ok(!prompt.includes('about 5 words'))
})

test('systemPrompt：omitted=true 只在末尾追加省略提醒，无锚点时不提 current title', () => {
  const plain = systemPrompt(TARGETS, false)
  assert.equal(systemPrompt(TARGETS, false, true), plain + '\n' + OMITTED_LINE_PLAIN)
  assert.equal(
    systemPrompt(TARGETS, true, true),
    systemPrompt(TARGETS, true, false) + '\n' + OMITTED_LINE,
  )
  assert.ok(!systemPrompt(TARGETS, false, true).includes('current title'))
  assert.match(systemPrompt(TARGETS, true, true), /omitted for input length/)
  // 默认值仍是 omitted=false。
  assert.equal(systemPrompt(TARGETS, false), plain)
})

test('titleFromOutput：取第一个非空 trim 行，忽略 CRLF 与前后空行', () => {
  assert.equal(titleFromOutput('\n  \n  First title  \nSecond line'), 'First title')
  assert.equal(titleFromOutput('   \r\n\tSecond title\r\nThird'), 'Second title')
  assert.equal(titleFromOutput(''), '')
  assert.equal(titleFromOutput('  \n\t\n'), '')
})

test('titleFromOutput：剥掉包住整行的 1–3 个星号，内部星号不剥', () => {
  assert.equal(titleFromOutput('**标题**'), '标题')
  assert.equal(titleFromOutput('***x***'), 'x')
  assert.equal(titleFromOutput('*one*'), 'one')
  assert.equal(titleFromOutput('  **Title**  '), 'Title')
  assert.equal(titleFromOutput('**a*b**'), 'a*b')
  assert.equal(titleFromOutput('*a*b*'), '*a*b*')
  assert.equal(titleFromOutput('some *emphasis* text'), 'some *emphasis* text')
})

test('titleFromResponse：stop 时取首行、trim 并剥整行星号', () => {
  const res = response([{ type: 'text', text: '\n  **My Title**  \nignored line' }])
  assert.equal(titleFromResponse(res), 'My Title')
})

test('titleFromResponse：多个 text block 以空格拼接后再解析', () => {
  const res = response([
    { type: 'text', text: '**My' },
    { type: 'text', text: 'Title**' },
  ])
  assert.equal(titleFromResponse(res), 'My Title')
})

test('titleFromResponse：normalize 生效（控制字符清除、空白折叠）', () => {
  const res = response([
    { type: 'text', text: '\u001b[31m  Hello\u001b[0m   \u0007  World  \u200b ' },
  ])
  assert.equal(titleFromResponse(res), 'Hello World')

  const tabs = response([{ type: 'text', text: 'First\t  Title' }])
  assert.equal(titleFromResponse(tabs), 'First Title')
})

test('titleFromResponse：非 stop 的 finish 抛错', () => {
  const blocks = [{ type: 'text', text: 'Some title' }]
  assert.throws(
    () => titleFromResponse(response(blocks, { kind: 'tool-calls' })),
    /title output must contain text only/,
  )
  assert.throws(
    () => titleFromResponse(response(blocks, { kind: 'max-tokens' })),
    /title output reached maxOutputTokens/,
  )
  assert.throws(
    () => titleFromResponse(response(blocks, { kind: 'length' })),
    /unexpected title finish/,
  )
})

test('titleFromResponse：响应含 tool-call block 时抛错', () => {
  const res = response([
    { type: 'text', text: 'Some title' },
    { type: 'tool-call', id: 'call-1' },
  ])
  assert.throws(() => titleFromResponse(res), /title output must contain text only/)
})

test('titleFromResponse：空文本 / 无文本块抛错', () => {
  assert.throws(
    () => titleFromResponse(response([])),
    /title model produced no text/,
  )
  assert.throws(
    () => titleFromResponse(response([{ type: 'text', text: '   \n   ' }])),
    /title model produced no text/,
  )
  assert.throws(
    () => titleFromResponse(response([{ type: 'reasoning', text: 'ignored' }])),
    /title model produced no text/,
  )
})
