/**
 * 宿主半部行为测试：假 ctx / 假 Session 直接驱动 `agent/created`、
 * `agent/disposed` 与 `system-prompt/assemble`，覆盖策略恢复、提示词改写、
 * 父会话/用户显式策略的边界，以及异常不影响创建。
 *
 * 依赖 Node 22+ 的 Type Stripping 直接 import `.ts`。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply, inject, name } from '../index.ts'
import {
  APPROVAL_DELEGATION_CONTEXT_TEXT,
  DELEGATION_CONTEXT_NAME,
  DELEGATION_CONTEXT_TEXT,
} from '../src/host/policy.ts'

/** 一条 continuable（或 one-shot）子会话的 descriptor 事件。 */
function descriptor(mode = 'continuable') {
  return { type: 'subagent/descriptor', seq: 1, data: { version: 3, mode, provider: 'subagent', label: 'work' } }
}

/** 委派期写入的 `approval/policy: never`。 */
const delegatedNever = { type: 'approval/policy', seq: 2, data: { policy: 'never', source: 'delegation' } }
/** 用户（运行时）写下的 `approval/policy: never`：没有 source。 */
const userNever = { type: 'approval/policy', seq: 3, data: { policy: 'never' } }
/** 用户（运行时）写下的 `approval/policy: ask`：没有 source。 */
const userAsk = { type: 'approval/policy', seq: 3, data: { policy: 'ask' } }

/**
 * 造一个假 Session：`override` 就是假 approval.overrideOf 读的值；
 * `append` 会记到 `appended` 并同步更新 override。
 */
function makeSession(id, { header = {}, events = [], override } = {}) {
  const session = {
    id,
    header: { id, ...header },
    events: [...events],
    appended: [],
    override,
    reads: 0,
    async readEvents() {
      session.reads += 1
      return [...session.events]
    },
    append(type, data) {
      session.appended.push({ type, data })
      session.events.push({ type, data })
      if (type === 'approval/policy') session.override = data.policy
      return { type, data }
    },
  }
  return session
}

/** 装配假 ctx：on / agents.get / approval.overrideOf + config / logger.warn。 */
function createHarness({ approvalConfig = { policy: 'ask' }, logger = true } = {}) {
  const listeners = new Map()
  const warnings = []
  const agentById = new Map()
  const ctx = {
    agents: { get: id => agentById.get(id) },
    approval: {
      config: approvalConfig,
      overrideOf: session => session.override,
    },
    on(event, callback) {
      const list = listeners.get(event) ?? []
      list.push(callback)
      listeners.set(event, list)
      return () => {
        listeners.set(event, (listeners.get(event) ?? []).filter(candidate => candidate !== callback))
      }
    },
  }
  if (logger) ctx.logger = { warn: message => warnings.push(String(message)) }

  apply(ctx)
  return {
    ctx,
    listeners,
    warnings,
    agentById,
    /** 把假 Agent 登记为在线（`ctx.agents.get` 能查到）。 */
    add(agent) {
      agentById.set(agent.id, agent)
      return agent
    },
  }
}

/** 触发某个事件的所有监听器（按注册顺序 await）。 */
async function fire(harness, event, payload) {
  const callbacks = harness.listeners.get(event) ?? []
  assert.ok(callbacks.length > 0, `没有 ${event} 的监听器`)
  for (const callback of callbacks) await callback(payload)
}

/** 造一个在线的父会话 Agent（override 默认 ask）。 */
function makeParent(harness, id = 'parent', override = 'ask') {
  return harness.add({ id, session: makeSession(id, { header: { id }, override }) })
}

/** 造一个子会话 Agent（header 默认 subagent + parentSession='parent'）。 */
function makeChild(harness, id = 'child', { events = [], override = 'never', header = {}, parentId = 'parent' } = {}) {
  const session = makeSession(id, {
    header: { origin: 'subagent', parentSession: parentId, ...header },
    events,
    override,
  })
  return harness.add({ id, session })
}

/**
 * 走一遍 `system-prompt/assemble` 瀑布（假 next 返回同一份 assembly），
 * 返回原 assembly 与插件改写后的结果，方便验证不改原对象。
 */
async function assemble(harness, session) {
  const assembly = {
    sections: [],
    contexts: [
      { name: DELEGATION_CONTEXT_NAME, text: DELEGATION_CONTEXT_TEXT, interpolate: false },
      { name: 'other:context', text: 'untouched', interpolate: true },
    ],
    variables: { workspace: '/tmp' },
  }
  const listener = harness.listeners.get('system-prompt/assemble')?.[0]
  assert.equal(typeof listener, 'function', '没有注册 system-prompt/assemble 监听器')
  const context = session === undefined ? {} : { session }
  const output = await listener(assembly, context, async () => assembly)
  return { assembly, output }
}

/** 断言委派上下文未改写的组装结果。 */
function assertOriginalPrompt({ output }) {
  assert.equal(output.contexts[0].text, DELEGATION_CONTEXT_TEXT)
  assert.equal(output.contexts[0].name, DELEGATION_CONTEXT_NAME)
}

/** 断言委派上下文已按恢复后的文案改写，并且原对象没被改。 */
function assertRewrittenPrompt({ assembly, output }) {
  assert.equal(output.contexts[0].text, APPROVAL_DELEGATION_CONTEXT_TEXT)
  assert.notEqual(output.contexts[0].text, DELEGATION_CONTEXT_TEXT)
  assert.equal(output.contexts[0].interpolate, false, '改写必须保留 interpolate 等字段')
  assert.notEqual(output, assembly, '应返回新对象而不是原地修改')
  assert.equal(assembly.contexts[0].text, DELEGATION_CONTEXT_TEXT, '原 assembly 不能被改动')
  assert.deepEqual(output.contexts[1], assembly.contexts[1], '其它上下文原样保留')
  assert.equal(output.sections, assembly.sections)
  assert.deepEqual(output.variables, assembly.variables)
  // 保留消息归属说明，去掉「审批会被自动拒绝」。
  assert.match(output.contexts[0].text, /Messages from other agents begin with "Agent <name> sent a message:"\./)
  assert.match(output.contexts[0].text, /Other user messages come from the human user, who reads this conversation directly\./)
  assert.match(output.contexts[0].text, /You can still message other agents to coordinate, but answer the human user in your reply\./)
  assert.ok(output.contexts[0].text.includes('user approval cards'))
  assert.ok(output.contexts[0].text.includes('do not retry the operation'))
  assert.ok(output.contexts[0].text.includes('delegating agent'))
  assert.ok(!output.contexts[0].text.includes('rejected automatically'))
}

test('插件 id 与 inject 声明', () => {
  assert.equal(name, 'dsh-subagent-approval-routing')
  assert.deepEqual(inject, ['agents', 'approval'])
})

test('父 ask + 子委派 never → 追加 ask、纳入并改写提示词', async () => {
  const harness = createHarness()
  makeParent(harness)
  const child = makeChild(harness, 'child', { events: [descriptor(), delegatedNever] })

  await fire(harness, 'agent/created', { agent: child, signal: new AbortController().signal })

  assert.deepEqual(child.session.appended, [{ type: 'approval/policy', data: { policy: 'ask' } }])
  assert.equal(child.session.override, 'ask', '追加的策略事件应把 effective policy 变成 ask')
  assert.equal('source' in child.session.appended[0].data, false, '恢复写入不能带 source: delegation')

  assertRewrittenPrompt(await assemble(harness, child.session))
  // 根会话不是子会话：提示词不变。
  assertOriginalPrompt(await assemble(harness, harness.agentById.get('parent').session))
  // 有 session 但不在纳入集合里：提示词不变。
  const bystander = makeSession('bystander', { header: { id: 'bystander' }, override: 'ask' })
  assertOriginalPrompt(await assemble(harness, bystander))
  // 没有 session 的组装（诊断）：不变并且不抛。
  assertOriginalPrompt(await assemble(harness, undefined))
})

test('父会话是 never → 完全不动（override never 与配置默认 never 都一样）', async () => {
  for (const scenario of ['override', 'config']) {
    const harness = createHarness({ approvalConfig: { policy: scenario === 'config' ? 'never' : 'ask' } })
    // 该场景的父会话没有 override：config 默认值才生效（传 undefined 会落回 makeParent 的默认值）。
    const parent = makeParent(harness, 'parent', scenario === 'override' ? 'never' : 'ask')
    parent.session.override = scenario === 'override' ? 'never' : undefined
    const child = makeChild(harness, 'child', { events: [descriptor(), delegatedNever] })

    await fire(harness, 'agent/created', { agent: child })

    assert.equal(child.session.appended.length, 0, `${scenario}: 不该追加策略`)
    assert.equal(child.session.override, 'never')
    assertOriginalPrompt(await assemble(harness, child.session))
  }
})

test('用户显式把子会话设成 never（最后一条策略没有 source）→ 尊重，不改写', async () => {
  const harness = createHarness()
  makeParent(harness)
  const child = makeChild(harness, 'child', {
    events: [descriptor(), delegatedNever, userNever],
    override: 'never',
  })

  await fire(harness, 'agent/created', { agent: child })

  assert.equal(child.session.appended.length, 0)
  assert.equal(child.session.override, 'never')
  assertOriginalPrompt(await assemble(harness, child.session))
})

test('子会话已 ask（恢复或用户改过）→ 只纳入提示词改写，不再追加日志', async () => {
  for (const events of [[descriptor(), userAsk], [descriptor(), delegatedNever, userAsk]]) {
    const harness = createHarness()
    makeParent(harness)
    const child = makeChild(harness, 'child', { events, override: 'ask' })

    await fire(harness, 'agent/created', { agent: child })

    assert.equal(child.session.appended.length, 0, '已经是 ask 就不该再写 approval/policy')
    assertRewrittenPrompt(await assemble(harness, child.session))
  }
})

test('父会话不在线（独立恢复）→ 跳过', async () => {
  const harness = createHarness()
  const child = makeChild(harness, 'child', { events: [descriptor(), delegatedNever] })

  await fire(harness, 'agent/created', { agent: child })

  assert.equal(child.session.appended.length, 0)
  assertOriginalPrompt(await assemble(harness, child.session))
})

test('重复且并发的 agent/created 幂等：只追加一次', async () => {
  const harness = createHarness()
  makeParent(harness)
  const child = makeChild(harness, 'child', { events: [descriptor(), delegatedNever] })

  await Promise.all([
    fire(harness, 'agent/created', { agent: child }),
    fire(harness, 'agent/created', { agent: child }),
  ])
  await fire(harness, 'agent/created', { agent: child })

  assert.equal(child.session.appended.length, 1, '重复 created 只能有一条恢复事件')
  assert.deepEqual(child.session.appended, [{ type: 'approval/policy', data: { policy: 'ask' } }])
  assertRewrittenPrompt(await assemble(harness, child.session))
})

test('agent/disposed 后移出集合，不再改写提示词；再次 created 可重新纳入', async () => {
  const harness = createHarness()
  makeParent(harness)
  const child = makeChild(harness, 'child', { events: [descriptor(), delegatedNever] })

  await fire(harness, 'agent/created', { agent: child })
  assertRewrittenPrompt(await assemble(harness, child.session))

  await fire(harness, 'agent/disposed', { agent: child })
  assertOriginalPrompt(await assemble(harness, child.session))

  // 恢复路径：同一个会话再来一次 created 时 effective 已是 ask，只重新纳入。
  await fire(harness, 'agent/created', { agent: child })
  assert.equal(child.session.appended.length, 1, '已经是 ask 时不能重复追加')
  assertRewrittenPrompt(await assemble(harness, child.session))
})

test('signal 已 abort → 跳过（读取前与读取后都检查）', async () => {
  // 读取前已经 abort：连日志都不读。
  const h1 = createHarness()
  makeParent(h1)
  const child1 = makeChild(h1, 'child', { events: [descriptor(), delegatedNever] })
  const aborted = new AbortController()
  aborted.abort()
  await fire(h1, 'agent/created', { agent: child1, signal: aborted.signal })
  assert.equal(child1.session.reads, 0)
  assert.equal(child1.session.appended.length, 0)
  assertOriginalPrompt(await assemble(h1, child1.session))

  // 读取过程中 abort：读完发现 signal 已 abort，不能写事件也不能纳入。
  const h2 = createHarness()
  makeParent(h2)
  const child2 = makeChild(h2, 'child', { events: [descriptor(), delegatedNever] })
  const controller = new AbortController()
  child2.session.readEvents = async () => {
    child2.session.reads += 1
    controller.abort()
    return [...child2.session.events]
  }
  await fire(h2, 'agent/created', { agent: child2, signal: controller.signal })
  assert.equal(child2.session.reads, 1)
  assert.equal(child2.session.appended.length, 0)
  assertOriginalPrompt(await assemble(h2, child2.session))
})

test('readEvents 抛错：监听器不抛（不让创建失败），记告警，保持原样', async () => {
  const harness = createHarness()
  makeParent(harness)
  const child = makeChild(harness, 'child', { events: [descriptor(), delegatedNever] })
  child.session.readEvents = async () => {
    throw new Error('read boom')
  }

  await assert.doesNotReject(fire(harness, 'agent/created', { agent: child }))
  assert.equal(harness.warnings.length, 1)
  assert.match(harness.warnings[0], /dsh-subagent-approval-routing/)
  assert.match(harness.warnings[0], /read boom/)
  assert.equal(child.session.appended.length, 0)
  assertOriginalPrompt(await assemble(harness, child.session))
})

test('append 抛错：监听器不抛，记告警，且不纳入提示词改写', async () => {
  const harness = createHarness()
  makeParent(harness)
  const child = makeChild(harness, 'child', { events: [descriptor(), delegatedNever] })
  child.session.append = () => {
    throw new Error('append boom')
  }

  await assert.doesNotReject(fire(harness, 'agent/created', { agent: child }))
  assert.equal(harness.warnings.length, 1)
  assert.match(harness.warnings[0], /append boom/)
  assert.equal(child.session.override, 'never')
  assertOriginalPrompt(await assemble(harness, child.session))
})

test('agents.get 抛错、logger 缺失：都不影响创建，也不把异常外泄', async () => {
  const h1 = createHarness()
  const child1 = makeChild(h1, 'child', { events: [descriptor(), delegatedNever] })
  h1.ctx.agents.get = () => {
    throw new Error('registry down')
  }
  await assert.doesNotReject(fire(h1, 'agent/created', { agent: child1 }))
  assert.equal(h1.warnings.length, 1)
  assert.match(h1.warnings[0], /registry down/)
  assert.equal(child1.session.appended.length, 0)

  const h2 = createHarness({ logger: false })
  makeParent(h2)
  const child2 = makeChild(h2, 'child', { events: [descriptor(), delegatedNever] })
  child2.session.readEvents = async () => {
    throw new Error('read boom without logger')
  }
  await assert.doesNotReject(fire(h2, 'agent/created', { agent: child2 }))
  assert.equal(child2.session.appended.length, 0)
})

test('非 subagent / 缺 parentSession / side 等 origin → 跳过（且不读日志）', async () => {
  const cases = [
    { header: { origin: undefined, parentSession: 'parent' }, label: '普通会话' },
    { header: { origin: 'subagent', parentSession: undefined }, label: '缺 parentSession' },
    { header: { origin: 'side', parentSession: 'parent' }, label: 'side 会话' },
    { header: { origin: 'rewind', parentSession: 'parent' }, label: 'rewind 会话' },
  ]
  for (const { header, label } of cases) {
    const harness = createHarness()
    makeParent(harness)
    const child = makeChild(harness, 'child', { events: [descriptor(), delegatedNever], header })

    await fire(harness, 'agent/created', { agent: child })

    assert.equal(child.session.reads, 0, `${label}: 不该读子日志`)
    assert.equal(child.session.appended.length, 0, `${label}: 不该写策略`)
    assertOriginalPrompt(await assemble(harness, child.session))
  }
})

test('one-shot 或没有 descriptor 的子会话 → 跳过', async () => {
  const cases = [
    { events: [descriptor('one-shot'), delegatedNever], label: 'one-shot' },
    { events: [delegatedNever], label: '缺 descriptor' },
    { events: [], label: '空日志' },
  ]
  for (const { events, label } of cases) {
    const harness = createHarness()
    makeParent(harness)
    const child = makeChild(harness, 'child', { events })

    await fire(harness, 'agent/created', { agent: child })

    assert.equal(child.session.appended.length, 0, `${label}: 不该写策略`)
    assertOriginalPrompt(await assemble(harness, child.session))
  }
})

test('提示词改写缺少 subagent:delegation 上下文时原样返回，不抛', async () => {
  const harness = createHarness()
  makeParent(harness)
  const child = makeChild(harness, 'child', { events: [descriptor(), delegatedNever] })
  await fire(harness, 'agent/created', { agent: child })

  const listener = harness.listeners.get('system-prompt/assemble')[0]
  const assembly = { sections: [], contexts: [{ name: 'other', text: 'keep' }], variables: {} }
  const output = await listener(assembly, { session: child.session }, async () => assembly)
  assert.deepEqual(output.contexts, [{ name: 'other', text: 'keep' }])
})
