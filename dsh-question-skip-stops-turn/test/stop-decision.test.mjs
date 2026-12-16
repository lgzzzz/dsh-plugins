/**
 * 装配测试：只有「提问调用 + 用户拒绝 + 结果已定局」才在微任务后停回合。
 */
import assert from 'node:assert/strict'
import {
  createHarness, call, result, failure, answers, skipped, answered, reply, turnEnd, flushMicrotasks,
} from './helpers.mjs'

/**
 * 把一条会话事件喂给插件的 session/event 监听。
 * @param harness - createHarness() 的结果。
 * @param sessionId - 事件所属会话。
 * @param event - 已提交的事件。
 */
function feed(harness, sessionId, event) {
  harness.listener('session/event').callback({ id: sessionId }, event)
}

// 整批跳过 → 停一次回合，走用户取消、保留排队消息。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', call('c1'))
  feed(harness, 's1', result('c1', answers(skipped())))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 1)
  assert.deepEqual(agent.calls[0], { cause: { kind: 'user' }, options: { keepInbox: true } })
}

// 多问一答、其余跳过：有问题被作答，不停回合。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', call('c1'))
  feed(harness, 's1', result('c1', answers(skipped('a'), answered('b'))))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0)
}

// 真实作答：不停回合，记录被消费。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', call('c1'))
  feed(harness, 's1', result('c1', answers(answered())))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0)
  // 同一条调用再来一条结果也不会被认领（记录已消费）。
  feed(harness, 's1', result('c1', answers(skipped())))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0)
}

// 用户关掉提问卡（ASK_CANCELLED）→ 停回合。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', call('c1'))
  feed(harness, 's1', failure('c1', 'ASK_CANCELLED'))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 1)
}

// 中止、超时都不停回合。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', call('c1'))
  feed(harness, 's1', failure('c1', 'ASK_ABORTED'))
  feed(harness, 's1', call('c2'))
  feed(harness, 's1', result('c2', { pending: true, callId: 'c2' }))
  feed(harness, 's1', call('c3'))
  feed(harness, 's1', failure('c3', 'ASK_TIMED_OUT'))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0)
}

// 阻塞提问的 Host 超时（ASK_TIMED_OUT）不是用户跳过或取消，不停回合。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', call('c-timeout'))
  feed(harness, 's1', failure('c-timeout', 'ASK_TIMED_OUT'))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0, '阻塞提问超时不停回合')
}

// 别的工具的结果即使同形也不停回合。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', call('c1', 'bash'))
  feed(harness, 's1', result('c1', answers(skipped())))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0)
}

// 记录的调用只消费一次。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', call('c1'))
  feed(harness, 's1', result('c1', answers(skipped())))
  feed(harness, 's1', result('c1', answers(skipped())))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 1)
}

// 回合结束时清掉残留记录：迟到的跳过结果不再停。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', call('c1'))
  feed(harness, 's1', turnEnd())
  feed(harness, 's1', result('c1', answers(skipped())))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0)
}

// 会话互不影响。
{
  const harness = createHarness()
  const first = harness.agent('s1')
  const second = harness.agent('s2')
  feed(harness, 's1', call('c1'))
  feed(harness, 's2', result('c1', answers(skipped())))
  await flushMicrotasks()
  assert.equal(first.calls.length, 0)
  assert.equal(second.calls.length, 0)
}

// 定时提问的迟到答案整批跳过 → 停回合。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', reply([skipped()]))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 1)
}

// 迟到答案里有一个问题被作答 → 不停。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', reply([skipped('a'), answered('b')]))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0)
}

// 普通用户消息不受影响。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', {
    type: 'user/message',
    data: { id: 'm2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] },
  })
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0)
}

// 会话没有 Agent（已被回收）→ 安静跳过，不抛错、不告警。
{
  const harness = createHarness()
  feed(harness, 'ghost', call('c1'))
  feed(harness, 'ghost', result('c1', answers(skipped())))
  await flushMicrotasks()
  assert.equal(harness.warnings.length, 0)
}
