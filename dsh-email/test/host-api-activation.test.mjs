/**
 * 技能注册与工具门控：
 * - email 技能定义（name / source / invocation / 触发词 / 正文）；
 * - 7 个 email_* 工具初始对任何 Agent 都不可见，且没有直接挂进 ctx.tools 的旁路；
 * - 只有成功加载 email 技能（模型 skill 调用或用户 /email 调用）才对该 Agent 解锁全部 7 个；
 * - 加载失败 / 其它技能 / 其它 Agent / 非 skill 工具调用都不解锁；
 * - resume / fork 靠 requestHeader 里的工具声明恢复；已有 Agent 在 start 时补应用；
 * - agent/disposed 清理内存标记；注销 disposer 收回 include、监听与技能。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EMAIL_TOOL_DESCRIPTIONS,
  SEND_TOOL_TIMEOUT_MS,
  TOOL_TIMEOUT_MS,
  WRITE_TOOL_TIMEOUT_MS,
  installEmailTools,
  registerEmailTools,
} from '../src/host/tools.ts'
import { createSkillGatedTools } from '../src/host/activation.ts'
import { EMAIL_SKILL_CONTENT, emailSkill } from '../src/host/skill.ts'
import { EMAIL_TOOL_NAMES, SKILL_NAME } from '../src/protocol.ts'

/* ------------------------------------------------------------- 替身 */

function createFakeHost() {
  const listeners = new Map()
  // 通过 ctx.tools.include(registry) 挂进来的工具（按 Agent 收窄）。
  const included = []
  // 直接 ctx.tools.register() 的工具：本插件不应该注册任何邮件工具。
  const direct = []
  const skills = []
  const order = []
  const agents = new Map()
  agents.list = () => [...agents.values()]

  const ctx = {
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
      return () => listeners.get(name)?.delete(listener)
    },
    get(name) {
      return name === 'agents' ? agents : undefined
    },
    tools: {
      register(definition) {
        direct.push(definition.name)
        return () => {}
      },
      include(registry) {
        order.push('include')
        included.push(registry)
        return () => {
          const index = included.indexOf(registry)
          if (index !== -1) included.splice(index, 1)
        }
      },
    },
    skills: {
      register(skill) {
        order.push('skill')
        skills.push(skill)
        return () => {
          const index = skills.indexOf(skill)
          if (index !== -1) skills.splice(index, 1)
        }
      },
    },
  }

  const emit = (name, ...args) => {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(...args)
  }
  const visible = (agent) => new Set(
    included.flatMap(registry => registry.getAll(agent).map(definition => definition.name)),
  )
  const listenerCount = () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0)

  return { ctx, included, direct, skills, order, agents, emit, visible, listenerCount, listeners }
}

let agentSeq = 0
function fakeAgent(options = {}) {
  const id = options.id ?? `sess-${++agentSeq}`
  const agent = {
    id,
    session: {
      id,
      requestHeader: () => (options.tools === undefined
        ? undefined
        : {
            config: {},
            tools: options.tools.map(name => ({ name, description: '', parameters: {} })),
          }),
    },
  }
  return agent
}

/** 一次 skill 工具调用结果事件。 */
function skillCall(agent, name, isError = false) {
  return [{ name: 'skill', arguments: { name }, agent }, { isError }]
}

function fakeService() {
  return {}
}

/* ------------------------------------------------------------- 技能定义 */

test('email 技能：name/source/invocation 正确，description 含触发词并说明加载后才出现工具', () => {
  assert.equal(SKILL_NAME, 'email')
  assert.equal(emailSkill.name, SKILL_NAME)
  assert.equal(emailSkill.source, 'runtime')
  assert.deepEqual(emailSkill.invocation, { modelInvocable: true, userInvocable: true })
  assert.equal(typeof emailSkill.description, 'string')
  assert.equal(typeof emailSkill.whenToUse, 'string')
  assert.equal(emailSkill.content, EMAIL_SKILL_CONTENT)

  for (const trigger of ['QQ 邮箱', '邮箱', '邮件', '收发邮件', '回复邮件', '查看邮件', '写信']) {
    assert.ok(emailSkill.description.includes(trigger), `description 应包含触发词「${trigger}」`)
  }
  assert.ok(emailSkill.description.includes('加载'), 'description 应说明需要加载技能')
  assert.ok(emailSkill.description.includes('不可见') || emailSkill.description.includes('才会'), 'description 应说明工具加载后才出现')
  for (const name of EMAIL_TOOL_NAMES) {
    assert.ok(emailSkill.description.includes(name), `description 应列出 ${name}`)
    assert.ok(EMAIL_SKILL_CONTENT.includes(name), `技能正文应列出 ${name}`)
  }
})

test('技能正文覆盖配置步骤、推荐流程、已读/附件/恢复说明与安全注意', () => {
  const content = EMAIL_SKILL_CONTENT
  assert.ok(content.includes('7 个'))
  assert.ok(content.includes('左侧栏'))
  assert.ok(content.includes('设置'))
  assert.ok(content.includes('授权码'))
  assert.ok(content.includes('不是') && content.includes('QQ 密码'), '应说明授权码不是 QQ 密码')
  assert.ok(content.includes('设置 → 账户'), '应给出 QQ 邮箱网页版开启 IMAP/SMTP 的路径')
  assert.ok(content.includes('IMAP/SMTP'))
  assert.ok(content.includes('email_list_folders'))
  assert.ok(content.includes('email_read_message'))
  assert.ok(content.includes('email_reply'))
  assert.ok(content.includes('email_compose'))
  assert.ok(content.includes('email_send'))
  assert.ok(content.includes('email_update_message'))
  assert.ok(content.includes('确认'), '应要求发信前向用户确认')
  assert.ok(content.includes('标记为已读') || content.includes('标为已读'), '应说明读取会标为已读')
  assert.ok(content.includes('base64'), '应说明附件使用 base64')
  assert.ok(content.includes('重新加载'), '应说明恢复/分叉后重新加载技能')
  assert.ok(content.includes('不要') || content.includes('绝不'), '应有安全注意')
  assert.ok(content.includes('授权码写进邮件'), '应提醒不要把授权码写进邮件/聊天/文件')
  assert.ok(content.includes('未经用户明确确认'), '应禁止发送未经确认的邮件')
})

/* ------------------------------------------------------------- 初始不可见 / 无旁路 */

test('installEmailTools：先注册技能；7 个工具全部进私有注册表，没有任何工具直接注册进 ctx.tools', () => {
  const host = createFakeHost()
  const dispose = installEmailTools(host.ctx, fakeService())

  assert.equal(host.skills.length, 1)
  assert.equal(host.skills[0], emailSkill)
  assert.deepEqual(host.order, ['skill', 'include'], '技能注册必须先于 include / 解锁监听')
  assert.equal(host.included.length, 1, '只挂一个按 Agent 的注册表')
  assert.equal(host.direct.length, 0, '不能绕过门控直接把邮件工具注册进 ctx.tools')

  const registry = host.included[0]
  assert.deepEqual(
    registry.getAll().map(definition => definition.name),
    [...EMAIL_TOOL_NAMES],
    '注册表里的工具顺序与 EMAIL_TOOL_NAMES 一致',
  )
  assert.equal(host.visible(fakeAgent()).size, 0, '新 Agent 初始看不到任何邮件工具')
  for (const name of EMAIL_TOOL_NAMES) {
    assert.ok(registry.getAll().some(definition => definition.name === name), `${name} 在门控注册表里`)
  }

  dispose()
  assert.equal(host.included.length, 0, 'disposer 收回 include')
  assert.equal(host.skills.length, 0, 'disposer 收回技能')
  assert.equal(host.listenerCount(), 0, 'disposer 收回全部事件监听')
  assert.equal(host.direct.length, 0)
})

test('失败加载、其它技能、非 skill 调用都不解锁', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService())
  const agent = fakeAgent()

  host.emit('tools/result', ...skillCall(agent, 'office'))
  assert.equal(host.visible(agent).size, 0, '加载别的技能不解锁')

  host.emit('tools/result', ...skillCall(agent, SKILL_NAME, true))
  assert.equal(host.visible(agent).size, 0, '失败的 skill 加载不解锁')

  host.emit('tools/result', { name: 'email_list_folders', arguments: { name: SKILL_NAME }, agent }, { isError: false })
  assert.equal(host.visible(agent).size, 0, '不是 skill 工具的调用不解锁')

  host.emit('tools/result', { name: 'skill', arguments: { name: SKILL_NAME } }, { isError: false })
  assert.equal(host.visible(agent).size, 0, '没有 agent 的调用不解锁任何 Agent')

  host.emit('tools/result', { name: 'skill', arguments: { name: ' email ' }, agent }, { isError: false })
  assert.equal(host.visible(agent).size, 0, '技能名必须精确匹配')
})

/* ------------------------------------------------------------- 解锁来源 */

test('模型成功加载 email 技能后只对该 Agent 解锁全部 7 个工具', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService())
  const loaded = fakeAgent()
  const bystander = fakeAgent()

  host.emit('tools/result', ...skillCall(loaded, SKILL_NAME))
  assert.deepEqual([...host.visible(loaded)].sort(), [...EMAIL_TOOL_NAMES].sort(), '加载成功后 7 个工具全部可见')
  assert.equal(host.visible(bystander).size, 0, '另一个 Agent 仍看不到任何邮件工具')

  host.emit('tools/result', ...skillCall(bystander, 'office'))
  assert.equal(host.visible(bystander).size, 0)
  assert.equal(host.visible(loaded).size, 7, '已解锁的 Agent 不受影响')
})

test('用户 /email 显式调用（session/event skill-invocation）解锁该 Agent', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService())
  const invoked = fakeAgent()
  const other = fakeAgent()
  host.agents.set(invoked.id, invoked)
  host.agents.set(other.id, other)

  host.emit('session/event', invoked.session, {
    type: 'user/message',
    data: { id: 'm1', role: 'user', content: [], source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' } },
  })
  assert.deepEqual([...host.visible(invoked)].sort(), [...EMAIL_TOOL_NAMES].sort(), '/email 调用后解锁全部 7 个工具')
  assert.equal(host.visible(other).size, 0, '其他 Agent 不解锁')

  host.emit('session/event', other.session, {
    type: 'user/message',
    data: { id: 'm2', role: 'user', content: [], source: { kind: 'skill-invocation', name: 'office', form: 'instructions' } },
  })
  assert.equal(host.visible(other).size, 0, '别的技能调用不解锁')

  host.emit('session/event', other.session, { type: 'assistant/message', data: { source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' } } })
  assert.equal(host.visible(other).size, 0, '非 user/message 事件不解锁')

  // 没有挂 Agent 注册表时这条入口不生效，也不应抛错。
  host.emit('session/event', fakeAgent().session, {
    type: 'user/message',
    data: { id: 'm3', role: 'user', content: [], source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' } },
  })
  assert.equal(host.visible(other).size, 0)
})

test('resume / fork：requestHeader 里声明过任一 email_* 工具即恢复解锁；只有 run_code 不解锁', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService())

  const resumed = fakeAgent({ tools: ['email_send'] })
  host.emit('agent/created', { agent: resumed })
  assert.deepEqual([...host.visible(resumed)].sort(), [...EMAIL_TOOL_NAMES].sort(), 'header 声明过一个 email_* 工具就恢复全部 7 个')

  const ptc = fakeAgent({ tools: ['run_code'] })
  host.emit('agent/created', { agent: ptc })
  assert.equal(host.visible(ptc).size, 0, 'PTC 的 header 只有 run_code，不解锁')

  const fresh = fakeAgent()
  host.emit('agent/created', { agent: fresh })
  assert.equal(host.visible(fresh).size, 0, '没有历史 header 的新 Agent 不解锁')

  host.emit('agent/created', { agent: fakeAgent({ tools: ['email_list_folders', 'email_update_message'] }) })
})

test('插件在已有 Agent 上加载：start 时按 header 补应用，其它已有 Agent 保持锁定', () => {
  const host = createFakeHost()
  const existingResumed = fakeAgent({ id: 'existing-resumed', tools: ['email_read_message'] })
  const existingFresh = fakeAgent({ id: 'existing-fresh' })
  host.agents.set(existingResumed.id, existingResumed)
  host.agents.set(existingFresh.id, existingFresh)

  installEmailTools(host.ctx, fakeService())
  assert.equal(host.visible(existingResumed).size, 7, '已有 Agent 的 header 声明过邮件工具则恢复')
  assert.equal(host.visible(existingFresh).size, 0, '已有 Agent 没有 header 则保持锁定')
})

test('agent/disposed 清理内存标记；同一对象重新创建不会自动解锁', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService())
  const agent = fakeAgent()

  host.emit('tools/result', ...skillCall(agent, SKILL_NAME))
  assert.equal(host.visible(agent).size, 7, '释放前已解锁')

  host.emit('agent/disposed', { agent })
  host.emit('agent/created', { agent })
  assert.equal(host.visible(agent).size, 0, '释放后内存标记清掉，重新创建时不再自动解锁')
})

/* ------------------------------------------------------------- 没有 always 旁路 */

test('createSkillGatedTools 没有 exposure / always 参数；缺工具的门控名单被拒绝', () => {
  const host = createFakeHost()
  const gate = createSkillGatedTools(host.ctx, { skill: SKILL_NAME, tools: EMAIL_TOOL_NAMES })
  assert.deepEqual(Object.keys(gate).sort(), ['names', 'registry', 'start'], '门控句柄只有 registry / names / start')
  assert.equal('exposure' in gate, false)
  assert.deepEqual(gate.names, [...EMAIL_TOOL_NAMES])

  // 试图用只覆盖部分工具的名单绕过门控：注册直接失败，且一个工具都不会进注册表。
  const partial = createSkillGatedTools(createFakeHost().ctx, { skill: SKILL_NAME, tools: EMAIL_TOOL_NAMES.slice(0, 6) })
  assert.throws(
    () => registerEmailTools(host.ctx, fakeService(), partial),
    /门控名单缺少邮件工具/,
  )
  assert.equal(partial.registry.getAll().length, 0, '失败时不应残留任何已注册工具')
})

test('每个工具都同时声明了描述、超时与并发标记', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService())
  const registry = host.included[0]
  const readOnly = new Set(['email_list_folders', 'email_list_messages', 'email_read_message'])
  for (const definition of registry.getAll()) {
    assert.equal(definition.description, EMAIL_TOOL_DESCRIPTIONS[definition.name], `${definition.name} 描述一致`)
    assert.equal(definition.parameters.additionalProperties, false, `${definition.name} additionalProperties:false`)
    assert.equal(definition.isConcurrencySafe({}), readOnly.has(definition.name), `${definition.name} 并发标记`)
    if (definition.name === 'email_send') assert.equal(definition.timeoutMs, SEND_TOOL_TIMEOUT_MS)
    else if (readOnly.has(definition.name)) assert.equal(definition.timeoutMs, TOOL_TIMEOUT_MS)
    else assert.equal(definition.timeoutMs, WRITE_TOOL_TIMEOUT_MS)
  }
})
