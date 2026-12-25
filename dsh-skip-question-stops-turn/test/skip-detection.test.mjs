/**
 * 判定的纯函数：跳过项、整批跳过、提问结果与迟到答案是否代表「拒绝回答」。
 */
import assert from 'node:assert/strict'
import {
  isRefusedOutcome, isSkippedAnswer, isSkippedReply, jsonObject, skippedEveryAnswer,
} from '../index.ts'
import { answered, skipped } from './helpers.mjs'

/** 把对象包成单文本块的内容。 */
function text(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
}

// 跳过项：空选择且没有自定义答案；空白自定义答案也算跳过。
{
  assert.equal(isSkippedAnswer(skipped()), true)
  assert.equal(isSkippedAnswer({ id: 'q1', selected: [], custom: '' }), true)
  assert.equal(isSkippedAnswer({ id: 'q1', selected: [], custom: '   ' }), true)
  assert.equal(isSkippedAnswer(answered()), false)
  assert.equal(isSkippedAnswer({ id: 'q1', selected: [], custom: '换个方案' }), false)
  assert.equal(isSkippedAnswer({ id: 'q1' }), false)
  assert.equal(isSkippedAnswer(null), false)
  assert.equal(isSkippedAnswer([]), false)
}

// 整批：空批不算跳过（服务保证每个问题恰好一条答案）。
{
  assert.equal(skippedEveryAnswer([skipped('a'), skipped('b')]), true)
  assert.equal(skippedEveryAnswer([skipped('a'), answered('b')]), false)
  assert.equal(skippedEveryAnswer([]), false)
  assert.equal(skippedEveryAnswer(undefined), false)
}

// 内容解析：恰好一个文本块、内容是 JSON 对象。
{
  assert.deepEqual(jsonObject(text({ answers: [] })), { answers: [] })
  assert.equal(jsonObject([]), null)
  assert.equal(jsonObject([{ type: 'text', text: '不是 JSON' }]), null)
  assert.equal(jsonObject([{ type: 'text', text: '1' }]), null)
  assert.equal(jsonObject([
    { type: 'text', text: '{}' },
    { type: 'text', text: '{}' },
  ]), null)
}

// 提问结果：整批跳过或用户取消才算拒绝。
{
  assert.equal(isRefusedOutcome({ content: text({ answers: [skipped()] }) }), true)
  assert.equal(isRefusedOutcome({ content: text({ answers: [skipped('a'), skipped('b')] }) }), true)
  assert.equal(isRefusedOutcome({ content: text({ answers: [answered()] }) }), false)
  assert.equal(isRefusedOutcome({ content: text({ answers: [skipped('a'), answered('b')] }) }), false)
  // 定时提问超时返回 pending：不是跳过。
  assert.equal(isRefusedOutcome({ content: text({ pending: true, callId: 'c1' }) }), false)
  // 用户关掉提问卡：取消码即拒绝。
  assert.equal(isRefusedOutcome({ content: text('Error: x'), isError: true, error: { code: 'ASK_CANCELLED' } }), true)
  // 中止与超时不是拒绝。
  assert.equal(isRefusedOutcome({ content: text('Error: x'), isError: true, error: { code: 'ASK_ABORTED' } }), false)
  assert.equal(isRefusedOutcome({ content: text('Error: x'), isError: true, error: { code: 'ASK_TIMED_OUT' } }), false)
  // 失败结果里即使有同形 JSON 也不算跳过。
  assert.equal(isRefusedOutcome({ content: text({ answers: [skipped()] }), isError: true }), false)
}

// 迟到答案：只看 user-question-reply 的 payload kind 与整批跳过。
{
  const reply = answers => text({ kind: 'answer_to_pending_question', callId: 'c1', answers })
  assert.equal(isSkippedReply(reply([skipped()])), true)
  assert.equal(isSkippedReply(reply([answered()])), false)
  assert.equal(isSkippedReply(reply([skipped('a'), answered('b')])), false)
  assert.equal(isSkippedReply(text({ kind: 'something-else', answers: [skipped()] })), false)
}
