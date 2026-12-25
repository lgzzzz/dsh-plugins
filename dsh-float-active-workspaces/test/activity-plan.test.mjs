/**
 * 纯函数测试：「这一拍里哪些会话刚有活动」的判定，以及会话目录快照到事实表的投影。
 *
 * 覆盖：用户消息（活动时间前进）、回合结束（运行中转空闲）、开始等用户（待答交互表里该会话
 * 的值换了一份）；新出现的行、消失的行、活动时间没变、开始运行都不算。
 *
 * 运行：`node test/activity-plan.test.mjs`。
 */
import assert from 'node:assert/strict'
import { activitySessions, arrivedInteractions, sessionFacts } from '../src/activity.ts'

// 目录快照 → 字符串键事实表

{
  const facts = sessionFacts({
    phase: 'ready',
    ids: ['s-a'],
    byId: {
      's-a': { sessionId: 's-a', updatedAt: 120, running: true },
      's-b': { sessionId: 's-b', updatedAt: 0, running: false },
    },
  })
  assert.equal(facts.size, 2, '每一行都进事实表')
  assert.deepEqual(facts.get('s-a'), { updatedAt: 120, running: true }, '取活动时间与运行状态')
  assert.deepEqual(facts.get('s-b'), { updatedAt: 0, running: false }, '没有活动时间的行也投影（用于基线）')
}

// 用户消息：活动时间前进才算

{
  const before = new Map([['s-a', { updatedAt: 100, running: false }]])
  assert.deepEqual(
    activitySessions(before, new Map([['s-a', { updatedAt: 200, running: false }]])),
    ['s-a'],
    '活动时间前进是活动',
  )
  assert.deepEqual(
    activitySessions(before, new Map([['s-a', { updatedAt: 100, running: false }]])),
    [],
    '活动时间没变不是活动',
  )
}

// 回合结束：运行中回到空闲才算

{
  const before = new Map([['s-a', { updatedAt: 100, running: true }]])
  assert.deepEqual(
    activitySessions(before, new Map([['s-a', { updatedAt: 100, running: false }]])),
    ['s-a'],
    '运行中回到空闲是活动',
  )
  assert.deepEqual(
    activitySessions(new Map([['s-a', { updatedAt: 100, running: false }]]),
      new Map([['s-a', { updatedAt: 100, running: true }]])),
    [],
    '开始运行不是上浮触发',
  )
}

// 新出现的行与消失的行都不算

{
  const empty = new Map()
  assert.deepEqual(
    activitySessions(empty, new Map([['s-a', { updatedAt: 500, running: false }]])),
    [],
    '新出现的行没有前值，不当作活动',
  )
  assert.deepEqual(
    activitySessions(new Map([['s-a', { updatedAt: 500, running: false }]]), empty),
    [],
    '消失的行不当作活动',
  )
}

// 多个会话：按快照顺序给出

{
  const before = new Map([
    ['s-a', { updatedAt: 100, running: false }],
    ['s-b', { updatedAt: 100, running: true }],
    ['s-c', { updatedAt: 100, running: false }],
  ])
  const next = new Map([
    ['s-a', { updatedAt: 100, running: false }],
    ['s-b', { updatedAt: 100, running: false }],
    ['s-c', { updatedAt: 300, running: false }],
  ])
  assert.deepEqual(activitySessions(before, next), ['s-b', 's-c'], '回合结束与用户消息都能认出来')
}

// 待答交互：值换了一份才算

{
  const approval = { key: 'a:1', kind: 'approval', sessionId: 's-a' }
  const question = { key: 'a:2', kind: 'question', sessionId: 's-a' }
  assert.deepEqual(
    arrivedInteractions(new Map(), new Map([['s-a', approval]])),
    ['s-a'],
    '首次出现是「开始等用户」',
  )
  assert.deepEqual(
    arrivedInteractions(new Map([['s-a', approval]]), new Map([['s-a', approval]])),
    [],
    '仍是同一条请求不是新活动',
  )
  assert.deepEqual(
    arrivedInteractions(new Map([['s-a', approval]]), new Map([['s-a', question]])),
    ['s-a'],
    '换成另一条请求是新的「开始等用户」',
  )
  assert.deepEqual(
    arrivedInteractions(new Map([['s-a', approval]]), new Map()),
    [],
    '作答（交互消失）不是活动',
  )
}

console.log('activity-plan: 全部通过')
