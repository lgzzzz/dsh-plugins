/** 账本纯状态机：启动、结算、冻结、父会话确认清理、已处理判定与文本截断。 */
import assert from 'node:assert/strict'
import {
  MAX_FINAL_TEXT_CHARS,
  acknowledgeTurn,
  boundFinalText,
  dropFrozenRoot,
  freezeEntries,
  reconcileSettled,
  recordEnd,
  recordStart,
} from '../src/ledger.ts'

const start = (entries, child, parent = 'parent', root = parent, local = true, now = 1) => recordStart(entries, {
  childSessionId: child, rootSessionId: root, parentSessionId: parent, local, now,
})

// 启动 -> 结算不删除；只有父会话回合结束才清理 settled，active 保留。
{
  const entries = new Map()
  start(entries, 'child-1')
  start(entries, 'child-2', 'parent', 'parent', true, 2)
  const ended = recordEnd(entries, {
    childSessionId: 'child-1', stopReason: 'completed', finalText: 'done', rootSeq: 7, now: 3,
  })
  assert.equal(ended.state, 'settled')
  assert.equal(ended.stopReason, 'completed')
  assert.equal(ended.finalText, 'done')
  assert.equal(ended.rootSeqAtSettle, 7)
  assert.equal(entries.size, 2, '结算不能删除条目')

  assert.deepEqual(acknowledgeTurn(entries, 'other-parent'), [])
  assert.deepEqual(acknowledgeTurn(entries, 'parent'), ['child-1'])
  assert.equal(entries.has('child-1'), false)
  assert.equal(entries.get('child-2')?.state, 'active', 'active 条目不能因父回合结束被清掉')
}

// 同一子会话冷恢复再次启动：覆盖旧状态为 active，并清掉 settled 字段。
{
  const entries = new Map()
  start(entries, 'child')
  recordEnd(entries, { childSessionId: 'child', stopReason: 'aborted', finalText: 'partial', rootSeq: 9, now: 2 })
  assert.equal(entries.get('child').state, 'settled')
  start(entries, 'child', 'parent', 'parent', true, 3)
  const fresh = entries.get('child')
  assert.equal(fresh.state, 'active')
  assert.equal(fresh.stopReason, undefined)
  assert.equal(fresh.finalText, undefined)
  assert.equal(fresh.frozen, undefined)
}

// 启动冻结：冻结条目由树根回合清理，非冻结 settled 由直属父会话清理。
{
  const entries = new Map()
  start(entries, 'frozen-active', 'parent', 'root')
  start(entries, 'frozen-settled', 'parent', 'root')
  recordEnd(entries, { childSessionId: 'frozen-settled', stopReason: 'completed', now: 2 })
  start(entries, 'live-active', 'root', 'root')
  start(entries, 'live-settled', 'root', 'root')
  recordEnd(entries, { childSessionId: 'live-settled', stopReason: 'completed', now: 3 })
  assert.deepEqual(freezeEntries(entries, ['frozen-active', 'frozen-settled']), ['frozen-active', 'frozen-settled'])
  assert.deepEqual(freezeEntries(entries, ['frozen-active']), [], '重复冻结应为空操作')
  assert.deepEqual(acknowledgeTurn(entries, 'root'), ['frozen-active', 'frozen-settled', 'live-settled'])
  assert.equal(entries.has('live-active'), true)
}

// settled 冻结条目：根会话在结算之后又结束过回合，视为已处理。
{
  const entries = new Map()
  start(entries, 'done', 'root', 'root', true, 1)
  recordEnd(entries, { childSessionId: 'done', stopReason: 'completed', rootSeq: 10, now: 2 })
  start(entries, 'running', 'root', 'root', true, 1)
  start(entries, 'no-seq', 'root', 'root', true, 1)
  recordEnd(entries, { childSessionId: 'no-seq', stopReason: 'completed', now: 2 })
  freezeEntries(entries, ['done', 'running', 'no-seq'])
  assert.deepEqual(reconcileSettled(entries, 'root', null), [])
  assert.deepEqual(reconcileSettled(entries, 'root', 10), [], '同一个回合结束 seq 不晚于结算 seq 时不清')
  assert.deepEqual(reconcileSettled(entries, 'root', 11), ['done'])
  assert.equal(entries.has('running'), true, 'running 条目不受父会话已结束回合影响')
  assert.equal(entries.has('no-seq'), true, '没有 seq 的旧条目保守保留')
  assert.deepEqual(dropFrozenRoot(entries, 'root'), ['running', 'no-seq'])
  assert.equal(entries.size, 0)
}

// 结束事件只作用于 active 条目；未知/重复结束忽略。
{
  const entries = new Map()
  assert.equal(recordEnd(entries, { childSessionId: 'missing', stopReason: 'completed', now: 1 }), undefined)
  start(entries, 'child')
  assert.ok(recordEnd(entries, { childSessionId: 'child', stopReason: 'completed', finalText: 'first', now: 2 }))
  assert.equal(recordEnd(entries, { childSessionId: 'child', stopReason: 'error', finalText: 'second', now: 3 }), undefined)
  assert.equal(entries.get('child').finalText, 'first')
}

// 最终文本有界。
assert.equal(boundFinalText(undefined), undefined)
assert.equal(boundFinalText('   \n  '), undefined)
assert.equal(boundFinalText('  hi  '), 'hi')
const long = boundFinalText('x'.repeat(MAX_FINAL_TEXT_CHARS + 50))
assert.equal(long.length, MAX_FINAL_TEXT_CHARS)
assert.ok(long.endsWith('…'))

console.log('ledger checks passed')
