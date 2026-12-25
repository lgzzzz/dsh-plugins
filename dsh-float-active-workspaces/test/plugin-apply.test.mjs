/**
 * 宿主挂载测试（假 ctx）：验证插件形状、会话活动上浮、等待用户的请求（工具审批、提问、
 * 计划确认）上浮且不吞掉 waterfall 请求、新会话落位后上浮、回合终态（任务完成 / 模型请求
 * 重试耗尽）上浮、拖拽与改名不被覆盖、注册表拒绝时的降级，以及卸载后停手。
 *
 * 运行：`node test/plugin-apply.test.mjs`。
 */
import assert from 'node:assert/strict'
import * as plugin from '../index.ts'
import { createHarness, sessionFixture, settle, ws } from './helpers.mjs'

/** 一条 `step/start`：回合真的开始跑模型。 */
const stepStart = (turn, step) => ({ type: 'step/start', data: { turn, step } })

/** 一条 `llm/retry`：模型请求失败后由 `llm-retry` 排定的一次重试。 */
const retryEvent = (turn, retry, maxRetries = 5, step = 1) => ({
  type: 'llm/retry',
  data: {
    retryId: 'r',
    turn,
    step,
    provider: 'deepseek',
    mode: 'normal',
    policyKey: 'k',
    retry,
    maxRetries,
    delayMs: 1,
    failure: { code: 'TIMEOUT', message: 'timed out' },
  },
})

/** 一条 `turn/end`。 */
const turnEnd = (turn, reason) => ({ type: 'turn/end', data: { turn, reason } })

const { apply, inject, name } = plugin

// 插件形状

assert.equal(name, 'dsh-float-active-workspaces', '导出 name 与包名一致')
assert.deepEqual(inject, ['workspaceRegistry'], '声明依赖 Workspace 注册表')
assert.equal(typeof apply, 'function', '导出 apply')
assert.equal(plugin.default.name, name, '默认导出的 name 与具名导出一致')
assert.equal(plugin.default.apply, apply, '默认导出的 apply 与具名导出一致')
assert.deepEqual(plugin.default.inject, inject, '默认导出带 inject')
assert.equal(plugin.Config, undefined, '没有配置项：策略只有「会话活跃即上浮」这一条')

// 会话活动让工作区上浮

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b']), ws('c', ['s-c'])] })
  harness.apply(plugin)
  await settle()
  assert.deepEqual(harness.registry.order, ['a', 'b', 'c'], '挂载本身不动顺序')
  assert.deepEqual(harness.registry.inserts, [], '挂载时不写盘')

  harness.activity('s-c')
  await settle()
  assert.deepEqual(harness.registry.order, ['c', 'a', 'b'], 'c 上浮到最前，其余相对顺序不变')
  assert.deepEqual(harness.registry.inserts, ['c→a前'], '一次上浮只写一次注册表')
  assert.ok(
    harness.logs.info.some((line) => line.includes('1 次移动')),
    '首次真实上浮打一条 info 日志',
  )
  assert.deepEqual(harness.logs.warn, [], '没有告警')
  harness.dispose()
}

// 已在最前 / Ungrouped 都不写盘

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  harness.activity('s-a')
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '已经在最前时一次写盘都不发生')

  harness.activity('s-ungrouped')
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '不属于任何工作区的会话（Ungrouped）没有可上浮的分组')
  assert.deepEqual(harness.logs.warn, [], '没有告警')
  harness.dispose()
}

// 只有第一次上浮报 info

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b']), ws('c', ['s-c'])] })
  harness.apply(plugin)
  await settle()
  harness.activity('s-c')
  await settle()
  harness.activity('s-a')
  await settle()
  assert.deepEqual(harness.registry.order, ['a', 'c', 'b'], '之后的活动继续上浮')
  assert.equal(harness.logs.info.length, 1, 'info 只报一次')
  assert.ok(harness.logs.debug.length >= 1, '之后的真实上浮降为 debug')
  harness.dispose()
}

// 等待用户的请求（工具审批 / 提问 / 计划确认）让工作区上浮

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  const answered = []
  // 下游应答者：注册得比插件晚，观察者调用 next() 之后才轮到它
  harness.ctx.on('approval/request', (request) => {
    answered.push(request.agent.session.id)
    return 'allowed-once'
  })
  const outcome = await harness.approval(sessionFixture('s-b'))
  await settle()
  assert.equal(outcome, 'allowed-once', '观察者原样把请求交给应答者，不吞掉审批')
  assert.deepEqual(answered, ['s-b'], '下游应答者照常收到请求')
  assert.deepEqual(harness.registry.order, ['b', 'a'], '审批请求让所属工作区上浮')
  assert.deepEqual(harness.registry.inserts, ['b→a前'], '一次请求只写一次注册表')
  assert.deepEqual(harness.logs.warn, [], '没有告警')
  harness.dispose()
}

// 观察者排在应答者前面：先注册的应答者不能把它短路掉

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  // 先注册的应答者（模拟早于插件挂载的上游应答链）命中后不再调用 next()
  harness.ctx.on('approval/request', () => 'rejected')
  harness.apply(plugin)
  await settle()
  const outcome = await harness.approval(sessionFixture('s-b'))
  await settle()
  assert.equal(outcome, 'rejected', '早注册的应答者仍然命中并决定结果')
  assert.deepEqual(harness.registry.order, ['b', 'a'], 'prepend 让观察者不会被早注册的应答者短路')
  harness.dispose()
}

// 没有应答者时仍落到链尾兜底

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  const outcome = await harness.approval(sessionFixture('s-b'))
  await settle()
  assert.equal(outcome, 'unavailable', '没有应答者时按上游兜底 fail closed')
  assert.deepEqual(harness.registry.order, ['b', 'a'], '兜底请求同样让所属工作区上浮')
  harness.dispose()
}

// 提问与计划确认走同一条 waterfall

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b']), ws('c', ['s-c'])] })
  harness.apply(plugin)
  await settle()
  const answer = { answers: [{ id: 'q', selected: ['ok'] }] }
  const asked = await harness.question(sessionFixture('s-b'), { fallback: async () => answer })
  await settle()
  assert.deepEqual(asked, answer, '提问照常交给下游应答者')
  assert.deepEqual(harness.registry.order, ['b', 'a', 'c'], '提问让所属工作区上浮')

  const planQuestions = [{
    id: 'plan-review',
    question: 'Approve the plan?',
    intent: { kind: 'plan-review', approve: 'Approve' },
  }]
  const reviewed = await harness.question(sessionFixture('s-c'), {
    questions: planQuestions,
    fallback: async () => answer,
  })
  await settle()
  assert.deepEqual(reviewed, answer, '计划确认照常交给下游应答者')
  assert.deepEqual(harness.registry.order, ['c', 'b', 'a'], '计划确认同样让所属工作区上浮')
  assert.deepEqual(harness.logs.warn, [], '没有告警')
  harness.dispose()
}

// 阻塞提问的 timeout 分支（0.3 起 AskUserQuestionRequestEvent 联合类型）：照常上浮并原样交还

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  const timeout = { id: 'timeout-1' }
  const asked = await harness.question(sessionFixture('s-b'), {
    timeout,
    fallback: async () => 'timed-out',
  })
  await settle()
  assert.equal(asked, 'timed-out', 'timeout 分支请求原样交还下游应答者')
  assert.deepEqual(harness.registry.order, ['b', 'a'], '阻塞提问等待期间所属工作区上浮')
  assert.deepEqual(harness.registry.inserts, ['b→a前'], '带超时的提问只写一次注册表')
  assert.deepEqual(harness.logs.warn, [], '没有告警')
  harness.dispose()
}

// 已在最前 / subagent / Ungrouped / 没有 agent 的请求都不写盘

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  await harness.approval(sessionFixture('s-a'))
  await harness.question(sessionFixture('s-child', { origin: 'subagent' }), {
    fallback: async () => ({ answers: [] }),
  })
  await harness.question(sessionFixture('s-ungrouped'), { fallback: async () => ({ answers: [] }) })
  const outcome = await harness.waterfall('user-questions/request', {}, async () => 'late')
  await settle()
  assert.equal(outcome, 'late', '没有 agent 的提问照常放行')
  assert.deepEqual(harness.registry.inserts, [], '已在最前、subagent、Ungrouped、无 agent 都不上浮')
  assert.deepEqual(harness.registry.order, ['a', 'b'])
  assert.deepEqual(harness.logs.warn, [], '没有告警')
  harness.dispose()
}

// 卸载后审批请求不再上浮

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  harness.dispose()
  const outcome = await harness.approval(sessionFixture('s-b'))
  await settle()
  assert.equal(outcome, 'unavailable', '卸载后请求照常落到兜底')
  assert.deepEqual(harness.registry.inserts, [], '卸载后审批请求不再触发上浮')
  assert.deepEqual(harness.registry.order, ['a', 'b'])
}

// 新会话落位才上浮

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', [])] })
  harness.apply(plugin)
  await settle()
  harness.created(sessionFixture('s-new'))
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '此刻注册表还没把新会话记到工作区账下，不上浮')

  harness.registry.attach('b', 's-new')
  await settle()
  assert.deepEqual(harness.registry.order, ['b', 'a'], '新会话落位后，它所属的工作区上浮')
  assert.deepEqual(harness.registry.inserts, ['b→a前'])
  assert.deepEqual(harness.logs.warn, [], '没有告警')
  harness.dispose()
}

// 重新打开旧会话（resume）不是新建

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-old']), ws('c', ['s-c'])] })
  harness.apply(plugin)
  await settle()
  harness.created(sessionFixture('s-old'))
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '打开旧会话不会让它所属的工作区上浮')

  harness.activity('s-c')
  await settle()
  assert.deepEqual(harness.registry.order, ['c', 'a', 'b'], '随后的活动仍然只上浮真正活跃的工作区')
  harness.dispose()
}

// 任务完成：回合跑过 step 且正常答完

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  const session = sessionFixture('s-b')
  harness.event(session, stepStart(1, 1))
  harness.event(session, turnEnd(1, { kind: 'completed' }))
  await settle()
  assert.deepEqual(harness.registry.order, ['b', 'a'], '任务完成让所属工作区上浮')
  assert.deepEqual(harness.registry.inserts, ['b→a前'], '完成只写一次注册表')
  harness.dispose()
}

// 没跑过 step 的空回合不算完成

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  harness.event(sessionFixture('s-b'), turnEnd(1, { kind: 'completed' }))
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '没有最终回复的回合不上浮')
  harness.dispose()
}

// 模型请求重试耗尽：算报错

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  const session = sessionFixture('s-b')
  harness.event(session, stepStart(1, 1))
  for (const retry of [1, 2, 3, 4, 5]) harness.event(session, retryEvent(1, retry))
  harness.event(session, turnEnd(1, { kind: 'error', error: { code: 'TIMEOUT', message: 'timed out' } }))
  await settle()
  assert.deepEqual(harness.registry.order, ['b', 'a'], '重试到上限后失败，所属工作区上浮')
  harness.dispose()
}

// 重试还没到上限：不算报错

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  const session = sessionFixture('s-b')
  harness.event(session, stepStart(1, 1))
  harness.event(session, retryEvent(1, 2))
  harness.event(session, turnEnd(1, { kind: 'error', error: { code: 'TIMEOUT', message: 'timed out' } }))
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '没到重试上限的失败不上浮')
  harness.dispose()
}

// 工具失败（合成码）不算模型请求报错

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  const session = sessionFixture('s-b')
  harness.event(session, stepStart(1, 1))
  for (const retry of [1, 2, 3, 4, 5]) harness.event(session, retryEvent(1, retry))
  harness.event(session, turnEnd(1, { kind: 'error', error: { code: 'TOOL_ACTIVATION_FAILED', message: 'no tool' } }))
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '重试记录还在，但错误不是模型请求失败')
  harness.dispose()
}

// 重试记录按 step 隔离：上一 step 的重试不替下一 step 作证

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  const session = sessionFixture('s-b')
  harness.event(session, stepStart(1, 1))
  for (const retry of [1, 2, 3, 4, 5]) harness.event(session, retryEvent(1, retry))
  harness.event(session, stepStart(1, 2))
  harness.event(session, turnEnd(1, { kind: 'error', error: { code: 'TIMEOUT', message: 'timed out' } }))
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '新 step 没有重试，失败不是重试耗尽')
  harness.dispose()
}

// 其余终止原因都不算任务终点

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  const session = sessionFixture('s-b')
  harness.event(session, stepStart(1, 1))
  for (const retry of [1, 2, 3, 4, 5]) harness.event(session, retryEvent(1, retry))
  for (const reason of [
    { kind: 'aborted', reason: { kind: 'user' } },
    { kind: 'blocked' },
    { kind: 'max-tokens' },
  ]) {
    harness.event(session, turnEnd(1, reason))
  }
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '用户取消、策略阻断、token 上限都不上浮')
  harness.dispose()
}

// subagent 子会话的任务终点不参与

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', [])] })
  harness.apply(plugin)
  await settle()
  const child = sessionFixture('s-child', { origin: 'subagent' })
  harness.event(child, stepStart(1, 1))
  harness.event(child, turnEnd(1, { kind: 'completed' }))
  await settle()
  assert.deepEqual(harness.registry.inserts, [], 'subagent 子会话不上浮')
  harness.dispose()
}

// 没有工作区归属的会话完成任务：没有可上浮的分组

{
  const harness = createHarness({ entities: [ws('a', ['s-a'])] })
  harness.apply(plugin)
  await settle()
  const ungrouped = sessionFixture('s-ungrouped')
  harness.event(ungrouped, stepStart(1, 1))
  harness.event(ungrouped, turnEnd(1, { kind: 'completed' }))
  await settle()
  assert.deepEqual(harness.registry.inserts, [], 'Ungrouped 会话没有可上浮的分组')
  harness.dispose()
}

// subagent 子会话不参与

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', [])] })
  harness.apply(plugin)
  await settle()
  harness.created(sessionFixture('s-child', { origin: 'subagent' }))
  harness.registry.attach('b', 's-child')
  await settle()
  assert.deepEqual(harness.registry.inserts, [], 'subagent 子会话既不算新建也不上浮')
  harness.dispose()
}

// 手动拖拽被保留到下一次活动

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b']), ws('c', ['s-c'])] })
  harness.apply(plugin)
  await settle()
  await harness.registry.drag('a', undefined) // 用户把 a 拖到末尾
  await settle()
  assert.deepEqual(harness.registry.order, ['b', 'c', 'a'], '平时不动手动顺序')
  assert.deepEqual(harness.registry.inserts, ['a→末尾'], '只发生拖拽自己那一次写入')

  harness.activity('s-a')
  await settle()
  assert.deepEqual(harness.registry.order, ['a', 'b', 'c'], '下一次活动把活跃的工作区拉回最前')
  harness.dispose()
}

// 改名、新建 / 删除工作区都不重排

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  harness.registry.rename('b', 'renamed')
  await settle()
  assert.deepEqual(harness.registry.order, ['a', 'b'], '改名不是会话活动，不重排')
  assert.deepEqual(harness.registry.inserts, [], '改名不触发任何写入')

  harness.registry.add(ws('c', ['s-c']))
  await settle()
  assert.deepEqual(harness.registry.order, ['c', 'a', 'b'], '新建工作区保持注册表自己的落位')
  harness.dispose()
}

// 突发活动：最后一次停在最前，写入次数等于上浮次数

{
  const harness = createHarness({
    entities: [ws('a', ['s-a']), ws('b', ['s-b']), ws('c', ['s-c']), ws('d', ['s-d'])],
  })
  harness.apply(plugin)
  await settle()
  harness.activity('s-b')
  harness.activity('s-c')
  harness.activity('s-d')
  await settle()
  assert.deepEqual(harness.registry.order, ['d', 'c', 'b', 'a'], '同一批活动按到达顺序逐个上浮')
  assert.equal(harness.registry.inserts.length, 3, '三次上浮三次写入，没有额外放大')
  assert.deepEqual(harness.logs.warn, [], '没有告警')
  harness.dispose()
}

// 新会话落位与活动同一轮：较晚的活动停在最前

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', [])] })
  harness.apply(plugin)
  await settle()
  harness.created(sessionFixture('s-new-b'))
  harness.registry.attach('b', 's-new-b')
  harness.activity('s-a')
  await settle()
  assert.deepEqual(harness.registry.order, ['a', 'b'], '同一轮里较晚的会话活动压过新会话落位')
  harness.dispose()
}

// 两个新会话：登记更晚的停在最前

{
  const harness = createHarness({ entities: [ws('a', []), ws('b', []), ws('c', [])] })
  harness.apply(plugin)
  await settle()
  harness.created(sessionFixture('s-1'))
  harness.created(sessionFixture('s-2'))
  harness.registry.attach('b', 's-1')
  harness.registry.attach('c', 's-2')
  await settle()
  assert.deepEqual(harness.registry.order, ['c', 'b', 'a'], '后登记的新会话停得更前')
  harness.dispose()
}

// 一直不落位的登记会到点放弃

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', [])] })
  harness.apply(plugin)
  await settle()
  const realNow = Date.now
  let clock = realNow()
  Date.now = () => clock
  try {
    harness.created(sessionFixture('s-orphan'))
    await settle()
    clock += 60_000
    harness.activity('s-a') // 触发一轮：过期的登记在这里被丢掉
    await settle()
    assert.deepEqual(harness.registry.inserts, [], '没有归属的新会话到点后被放弃，也不上浮')

    harness.registry.attach('b', 's-orphan')
    await settle()
    assert.deepEqual(harness.registry.inserts, [], '放弃之后即使落位也不再补一次上浮')
    assert.deepEqual(harness.registry.order, ['a', 'b'])
  } finally {
    Date.now = realNow
  }
  harness.dispose()
}

// 会话被销毁：登记一并作废

{
  const harness = createHarness({ entities: [ws('a', []), ws('b', [])] })
  harness.apply(plugin)
  await settle()
  const orphan = sessionFixture('s-orphan')
  harness.created(orphan)
  harness.disposed(orphan)
  harness.registry.attach('b', 's-orphan')
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '已销毁的会话不再参与上浮')
  harness.dispose()
}

// 注册表拒绝重排：告警但不崩，之后仍能工作

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])], insertFails: true })
  harness.apply(plugin)
  await settle()
  harness.activity('s-b')
  await settle()
  assert.ok(
    harness.logs.warn.some((line) => line.includes('上浮失败')),
    '注册表拒绝时记一条告警',
  )
  assert.deepEqual(harness.registry.order, ['a', 'b'], '失败时顺序保持原样')

  harness.registry.failInserts = false
  harness.activity('s-b')
  await settle()
  assert.deepEqual(harness.registry.order, ['b', 'a'], '恢复后下一次活动照常上浮')
  harness.dispose()
}

// 一批里只有个别工作区被拒绝：其余照常上浮

{
  const harness = createHarness({
    entities: [ws('a', ['s-a']), ws('b', ['s-b']), ws('c', ['s-c'])],
    insertFails: ['c'],
  })
  harness.apply(plugin)
  await settle()
  harness.activity('s-c')
  harness.activity('s-b')
  await settle()
  assert.deepEqual(harness.registry.order, ['b', 'a', 'c'], '被拒绝的工作区只丢它自己那一次上浮')
  assert.ok(
    harness.logs.warn.some((line) => line.includes('上浮失败（c）')),
    '告警点名是哪个工作区',
  )
  harness.dispose()
}

// 卸载后停手

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  harness.dispose()
  harness.activity('s-b')
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '卸载后不再写入注册表')
  assert.deepEqual(harness.registry.order, ['a', 'b'], '卸载后顺序保持不变')
}

{
  const harness = createHarness({ entities: [ws('a', ['s-a']), ws('b', ['s-b'])] })
  harness.apply(plugin)
  await settle()
  harness.activity('s-b')
  harness.dispose() // 已经排队但还没跑的那一轮
  await settle()
  assert.deepEqual(harness.registry.inserts, [], '卸载会取消已经排队的一轮')
  assert.deepEqual(harness.registry.order, ['a', 'b'])
}

console.log('plugin-apply checks passed')
