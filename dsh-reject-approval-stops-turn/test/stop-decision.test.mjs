/**
 * 装配测试：包装监听原样交还应答链，只有「用户亲手拒绝 + 结果已定局」才在微任务后停回合。
 */
import assert from 'node:assert/strict'
import { createHarness, decided, flushMicrotasks, turnEnd } from './helpers.mjs'

/**
 * 走一遍插件的审批包装监听。
 * @param harness - createHarness() 的结果。
 * @param sessionId - 请求审批的会话。
 * @param outcome - 应答链给出的结果。
 * @returns 包装监听的返回值。
 */
function throughApproval(harness, sessionId, outcome) {
  const { callback } = harness.listener('approval/request')
  return callback({ agent: { session: { id: sessionId } } }, async () => outcome)
}

/**
 * 把一条会话事件喂给插件的 session/event 监听。
 * @param harness - createHarness() 的结果。
 * @param sessionId - 事件所属会话。
 * @param event - 已提交的事件。
 */
function feed(harness, sessionId, event) {
  harness.listener('session/event').callback({ id: sessionId }, event)
}

// 审批包装必须排在应答链最前面，并且原样返回结果（不改写允许 / 不可用）。
{
  const harness = createHarness()
  const { options } = harness.listener('approval/request')
  assert.deepEqual(options, { prepend: true })
  assert.equal(await throughApproval(harness, 's1', 'allowed-once'), 'allowed-once')
  assert.equal(await throughApproval(harness, 's1', 'unavailable'), 'unavailable')
  assert.equal(await throughApproval(harness, 's1', 'rejected'), 'rejected')
}

// 拒绝 + 已定局 → 停一次回合，走用户取消、保留排队消息。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  await throughApproval(harness, 's1', 'rejected')
  feed(harness, 's1', decided('rejected'))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 1)
  assert.deepEqual(agent.calls[0], { cause: { kind: 'user' }, options: { keepInbox: true } })
}

// 策略自动拒绝（approval: 'never' 在分发前拒绝，不经过应答链）→ 不停回合。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  feed(harness, 's1', decided('rejected'))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0)
}

// 允许 / 取消 / 无应答者都不停回合。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  await throughApproval(harness, 's1', 'allowed-once')
  feed(harness, 's1', decided('allowed-once'))
  feed(harness, 's1', decided('cancelled'))
  feed(harness, 's1', decided('unavailable'))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0)
}

// 一次拒绝只消费一次：第二条 rejected 不再停。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  await throughApproval(harness, 's1', 'rejected')
  feed(harness, 's1', decided('rejected'))
  feed(harness, 's1', decided('rejected'))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 1)
}

// 并行的两次拒绝各自消费一条记录，两条 decided 各停一次（真实 cancel 幂等）。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  await throughApproval(harness, 's1', 'rejected')
  await throughApproval(harness, 's1', 'rejected')
  feed(harness, 's1', decided('rejected'))
  feed(harness, 's1', decided('rejected'))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 2)
}

// 回合结束时清掉残留记录：之后迟到的 rejected 不再停。
{
  const harness = createHarness()
  const agent = harness.agent('s1')
  await throughApproval(harness, 's1', 'rejected')
  feed(harness, 's1', turnEnd())
  feed(harness, 's1', decided('rejected'))
  await flushMicrotasks()
  assert.equal(agent.calls.length, 0)
}

// 会话没有 Agent（已被回收）→ 安静跳过，不抛错、不告警。
{
  const harness = createHarness()
  await throughApproval(harness, 'ghost', 'rejected')
  feed(harness, 'ghost', decided('rejected'))
  await flushMicrotasks()
  assert.equal(harness.warnings.length, 0)
}
