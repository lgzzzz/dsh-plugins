/** 启动规划与唤醒通知：跳过条件、排序、名称、列表上限、整体截断与操作指引。 */
import assert from 'node:assert/strict'
import {
  MAX_LISTED_CHILDREN,
  MAX_WAKE_MESSAGE_CHARS,
  buildWakeMessage,
  shouldSkipWake,
} from '../src/recovery.ts'

const item = (childSessionId, entry = {}) => ({
  childSessionId,
  entry: {
    rootSessionId: 'root',
    parentSessionId: 'root',
    local: true,
    state: 'active',
    updatedAt: 1,
    ...entry,
  },
})

// 只有中断/未结束回合跳过；正常结束或从未开始都可以唤醒。
assert.equal(shouldSkipWake({ latestTurn: 'open', lastTurnEndSeq: null }), true)
assert.equal(shouldSkipWake({ latestTurn: 'interrupted', lastTurnEndSeq: 2 }), true)
assert.equal(shouldSkipWake({ latestTurn: 'ended', lastTurnEndSeq: 2 }), false)
assert.equal(shouldSkipWake({ latestTurn: 'none', lastTurnEndSeq: null }), false)

// 活跃条目排在已结算之前；名称、本地/外部、最终文本和指引都出现。
const names = new Map([['c-active', 'reviewer'], ['c-done', 'researcher']])
const message = buildWakeMessage([
  item('c-done', { state: 'settled', stopReason: 'completed', finalText: 'found it', updatedAt: 2 }),
  item('c-active', { updatedAt: 3 }),
  item('c-ext', { local: false, updatedAt: 4 }),
  item('c-settled-ext', { local: false, state: 'settled', stopReason: 'error', updatedAt: 5 }),
], names)
assert.match(message, /restarted while background subagents/)
assert.match(message, /list_agents/)
assert.match(message, /send_message\(\{ agent: "<name or session id>"/)
const activeIdx = message.indexOf('- reviewer (session c-active): was still running')
const doneIdx = message.indexOf('- researcher (session c-done): finished or stopped')
assert.ok(activeIdx > 0 && doneIdx > activeIdx, '活跃条目应排在已结算之前')
assert.ok(message.includes('closing message: found it'))
assert.ok(message.includes('- session c-ext: external execution was still running'))
assert.ok(message.includes('- session c-settled-ext: finished or stopped before the restart (error)'))
assert.ok(message.includes('no closing message was captured'))

// 超过列表上限：只列前 MAX 个，并说明剩余数量。
const many = Array.from({ length: MAX_LISTED_CHILDREN + 3 }, (_, i) => item(`child-${String(i).padStart(2, '0')}`))
const manyMessage = buildWakeMessage(many)
assert.ok(manyMessage.includes('... and 3 more pending subagent(s); use list_agents to see them.'))
const listedLines = manyMessage.split('\n').filter(line => line.startsWith('- session child-'))
assert.equal(listedLines.length, MAX_LISTED_CHILDREN)

// 整体截断不截掉前面的操作指引，只截列表尾部。
const huge = Array.from({ length: MAX_LISTED_CHILDREN }, (_, i) => item(`huge-${i}`, {
  state: 'settled', stopReason: 'completed', finalText: 'y'.repeat(1200), updatedAt: i,
}))
const hugeMessage = buildWakeMessage(huge)
assert.ok(hugeMessage.length <= MAX_WAKE_MESSAGE_CHARS)
assert.ok(hugeMessage.startsWith('The Harness was restarted'))
assert.ok(hugeMessage.includes('send_message({ agent: "<name or session id>"'))
assert.ok(hugeMessage.endsWith('…'))

console.log('recovery checks passed')
