/**
 * 技能注册与工具门控：
 * - email 技能定义（name / source / invocation={modelInvocable:true,userInvocable:true} / marker / 触发词 / 正文）；
 * - 12 个 email_* 工具（7 邮件 + 5 联系人）初始对任何 Agent 都不可见，且没有直接挂进 ctx.tools 的旁路；
 * - 模型调用 skill 成功且结果带 marker 解锁全部 12 个；用户 `/email` 注入带唯一 marker 的正文也解锁；
 * - 加载失败 / 错技能名 / 同名影子技能（无 marker）/ 非 skill 工具 / 缺 Agent / 其它 Agent /
 *   非 user/message 事件都不解锁；
 * - resume / fork 靠 requestHeader 里的工具声明恢复；已有 Agent 在 start 时补应用；
 * - agent/disposed 清理内存标记；注销 disposer 收回 include、监听（含 tools/result、pre-execute）、技能。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EMAIL_TOOL_DESCRIPTIONS,
  installEmailTools,
  registerEmailTools,
} from '../src/host/tools.ts'
import { CONTACT_READ_TIMEOUT_MS, CONTACT_WRITE_TIMEOUT_MS } from '../src/host/contact-tools.ts'
import { createSkillGatedTools } from '../src/host/activation.ts'
import { EMAIL_SKILL_CONTENT, emailSkill } from '../src/host/skill.ts'
import { EMAIL_SKILL_MARKER, EMAIL_TOOL_NAMES, SKILL_NAME } from '../src/protocol.ts'

/* ------------------------------------------------------------- 替身 */

function createFakeHost() {
  const listeners = new Map()
  const included = []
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
  return {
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
}

/** 一次模型 skill 工具调用结果事件（默认成功并带本插件技能正文 marker）。 */
function skillCall(agent, name = SKILL_NAME, isError = false, options = {}) {
  const text = options.marker === false
    ? `<skill_content name="${name}">shadow skill</skill_content>`
    : `<skill_content name="${name}">\n${EMAIL_SKILL_MARKER}\n</skill_content>`
  const exec = {
    name: options.tool ?? 'skill',
    arguments: 'arguments' in options ? options.arguments : { name },
    ...(agent === undefined ? {} : { agent }),
  }
  return [exec, { isError, content: [{ type: 'text', text }] }]
}

/** 模拟用户显式 `/email` 注入的 user/message。 */
function userInvoke(host, agent, options = {}) {
  const name = options.name ?? SKILL_NAME
  const text = options.marker === false
    ? `<skill_content name="${name}">shadow skill</skill_content>`
    : `<skill_content name="${name}">\n${EMAIL_SKILL_MARKER}\n</skill_content>`
  helperSet(host, agent)
  host.emit('session/event', agent.session, {
    type: 'user/message',
    data: {
      id: options.id ?? `m-${++agentSeq}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'skill-invocation', name, form: 'instructions' },
    },
  })
}
function helperSet(host, agent) {
  host.agents.set(agent.id, agent)
}

function fakeService() {
  return {}
}

function fakeContacts() {
  return {
    async listContacts() { return { contacts: [], total: 0, offset: 0, limit: 100, hasMore: false } },
    async getContact() { return {} },
    async createContact() { return {} },
    async updateContact() { return {} },
    async deleteContact(input) { return { id: input.id } },
  }
}

/* ------------------------------------------------------------- 技能定义 */

test('email 技能：模型可发现并自行加载、modelInvocable=true、marker 与触发词正确', () => {
  assert.equal(SKILL_NAME, 'email')
  assert.equal(emailSkill.name, SKILL_NAME)
  assert.equal(emailSkill.source, 'runtime')
  assert.deepEqual(emailSkill.invocation, { modelInvocable: true, userInvocable: true })
  assert.equal(typeof emailSkill.description, 'string')
  assert.equal(typeof emailSkill.whenToUse, 'string')
  assert.equal(emailSkill.content, EMAIL_SKILL_CONTENT)
  assert.ok(EMAIL_SKILL_CONTENT.includes(EMAIL_SKILL_MARKER), '正文必须带唯一 marker')
  assert.ok(emailSkill.description.length <= 500, `description 不得超过 500 字符（实为 ${emailSkill.description.length}）`)

  for (const trigger of ['QQ 邮箱', '邮箱', '邮件', '收发邮件', '回复邮件', '查看邮件', '写信']) {
    assert.ok(emailSkill.description.includes(trigger), `description 应包含触发词「${trigger}」`)
  }
  for (const trigger of ['联系人', '通讯录', '查看联系人', '搜索联系人', '新增联系人', '修改联系人', '删除联系人']) {
    assert.ok(emailSkill.description.includes(trigger), `description 应包含联系人触发词「${trigger}」`)
  }
  assert.ok(emailSkill.description.includes('skill'), 'description 应说明模型可用 skill 工具加载')
  assert.ok(emailSkill.description.includes('/email'), 'description 应说明用户也可 /email 调用')
  assert.ok(!emailSkill.description.includes('模型不能自行加载'), 'description 不应再声称模型不能自行加载')
  assert.ok(emailSkill.description.includes('加载'), 'description 应说明需要加载技能')
  assert.ok(emailSkill.description.includes('不可见') || emailSkill.description.includes('才会'), 'description 应说明工具加载后才出现')
  assert.ok(emailSkill.whenToUse.includes('skill'), 'whenToUse 应说明模型可用 skill 工具加载')
  assert.ok(!emailSkill.whenToUse.includes('模型不能自行加载'), 'whenToUse 不应再声称模型不能自行加载')
  for (const name of EMAIL_TOOL_NAMES) {
    assert.ok(emailSkill.description.includes(name), `description 应列出 ${name}`)
    assert.ok(EMAIL_SKILL_CONTENT.includes(name), `技能正文应列出 ${name}`)
  }
})

test('技能正文覆盖配置步骤、只读/审批/转发、恢复说明与安全注意', () => {
  const content = EMAIL_SKILL_CONTENT
  assert.ok(content.includes('12 个'))
  for (const contactTool of ['email_list_contacts', 'email_get_contact', 'email_create_contact', 'email_update_contact', 'email_delete_contact']) {
    assert.ok(content.includes(contactTool), `技能正文应列出联系人工具 ${contactTool}`)
  }
  assert.ok(content.includes('CardDAV'), '技能正文应说明通讯录使用 CardDAV')
  assert.ok(content.includes('不可撤销'), '技能正文应提醒删除联系人不可撤销')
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
  assert.ok(content.includes('确认'), '应要求写操作前向用户确认')
  assert.ok(content.includes('只读') && content.includes('不会把邮件标记为已读'), '应说明读取工具真正只读')
  assert.ok(content.includes('宿主') && content.includes('审批'), '应说明写操作会触发宿主审批')
  assert.ok(content.includes('/email'), '应说明用户也可 /email 调用')
  assert.ok(content.includes('`skill`'), '应说明模型可用 skill 工具加载')
  assert.ok(!content.includes('只能由用户显式输入') && !content.includes('模型不能自行加载'), '不应保留仅用户可调用的旧文案')
  assert.ok(content.includes('转发') && content.includes('to'), '应说明转发收件人 to')
  assert.ok(content.includes('base64'), '应说明附件使用 base64')
  assert.ok(content.includes('重新加载'), '应说明恢复/分叉后重新加载技能')
  assert.ok(content.includes('不要') || content.includes('绝不'), '应有安全注意')
  assert.ok(content.includes('授权码写进邮件'), '应提醒不要把授权码写进邮件/聊天/文件')
  assert.ok(content.includes('未经用户明确确认'), '应禁止发送未经确认的邮件')
})

/* ------------------------------------------------------------- 初始不可见 / 无旁路 */

test('installEmailTools：先注册技能与审批监听；12 个工具全部进私有注册表，没有直接注册进 ctx.tools', () => {
  const host = createFakeHost()
  const dispose = installEmailTools(host.ctx, fakeService(), fakeContacts())

  assert.equal(host.skills.length, 1)
  assert.equal(host.skills[0], emailSkill)
  assert.deepEqual(host.order, ['skill', 'include'], '技能注册必须先于 include / 解锁监听')
  assert.equal(host.included.length, 1, '只挂一个按 Agent 的注册表')
  assert.equal(host.direct.length, 0, '不能绕过门控直接把邮件工具注册进 ctx.tools')
  assert.equal(host.listeners.get('tools/pre-execute')?.size, 1, '应注册宿主审批 pre-execute 监听')
  assert.equal(host.listeners.get('tools/result')?.size, 1, '应由 tools/result 监听模型 skill 成功加载解锁')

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
  assert.equal(host.listeners.get('tools/result')?.size ?? 0, 0, 'disposer 收回 tools/result 监听')
  assert.equal(host.listenerCount(), 0, 'disposer 收回全部事件监听（含审批）')
  assert.equal(host.direct.length, 0)
  const afterDispose = fakeAgent()
  host.emit('tools/result', ...skillCall(afterDispose))
  assert.equal(host.visible(afterDispose).size, 0, 'dispose 后模型 skill 成功加载不再解锁')
})

test('模型通过 skill 工具成功加载 email（结果带 marker）解锁当前 Agent 的 12 个工具，不影响其它 Agent', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService(), fakeContacts())
  const agent = fakeAgent()
  const bystander = fakeAgent()

  host.emit('tools/result', ...skillCall(agent, SKILL_NAME))
  assert.deepEqual([...host.visible(agent)].sort(), [...EMAIL_TOOL_NAMES].sort(), '模型 skill 成功加载后解锁全部 12 个工具')
  assert.equal(host.visible(bystander).size, 0, '另一个 Agent 仍看不到任何邮件工具')

  // result.content 是纯字符串且含 marker 时同样识别。
  const stringContent = fakeAgent()
  host.emit(
    'tools/result',
    { name: 'skill', arguments: { name: SKILL_NAME }, agent: stringContent },
    { isError: false, content: `<skill_content name="${SKILL_NAME}">${EMAIL_SKILL_MARKER}</skill_content>` },
  )
  assert.deepEqual([...host.visible(stringContent)].sort(), [...EMAIL_TOOL_NAMES].sort(), '字符串 content 带 marker 也解锁')
})

test('skill 失败、错技能名、缺 marker（影子技能）、非 skill 工具、缺 Agent、参数畸形都不解锁', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService(), fakeContacts())
  const cases = [
    ['失败结果', fakeAgent(), SKILL_NAME, true, {}],
    ['别的技能', fakeAgent(), 'office', false, {}],
    ['技能名带空格', fakeAgent(), ` ${SKILL_NAME} `, false, {}],
    ['缺 marker 的同名影子技能', fakeAgent(), SKILL_NAME, false, { marker: false }],
    ['非 skill 工具', fakeAgent(), SKILL_NAME, false, { tool: 'email_list_folders' }],
    ['arguments 不是对象', fakeAgent(), SKILL_NAME, false, { arguments: 'email' }],
    ['arguments 为 null', fakeAgent(), SKILL_NAME, false, { arguments: null }],
    ['没有 agent 的调用', undefined, SKILL_NAME, false, {}],
  ]
  for (const [label, agent, name, isError, options] of cases) {
    host.emit('tools/result', ...skillCall(agent, name, isError, options))
    if (agent !== undefined) assert.equal(host.visible(agent).size, 0, `${label} 不得解锁`)
  }
  assert.equal(host.visible(fakeAgent()).size, 0, '没有 agent 的调用不解锁任何 Agent')
})

/* ------------------------------------------------------------- 解锁来源 */

test('用户 /email 注入带 marker 的正文后只对该 Agent 解锁全部 12 个工具；影子技能不解锁', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService(), fakeContacts())
  const invoked = fakeAgent()
  const bystander = fakeAgent()
  const shadow = fakeAgent()
  const otherSkill = fakeAgent()
  const nonUser = fakeAgent()

  userInvoke(host, invoked)
  assert.deepEqual([...host.visible(invoked)].sort(), [...EMAIL_TOOL_NAMES].sort(), '/email 调用后解锁全部 12 个工具')
  assert.equal(host.visible(bystander).size, 0, '另一个 Agent 仍看不到任何邮件工具')

  userInvoke(host, shadow, { marker: false })
  assert.equal(host.visible(shadow).size, 0, '同名影子技能（无 marker）不得解锁')

  userInvoke(host, otherSkill, { name: 'office' })
  assert.equal(host.visible(otherSkill).size, 0, '别的技能即使有 marker 也不解锁')

  host.agents.set(nonUser.id, nonUser)
  host.emit('session/event', nonUser.session, {
    type: 'assistant/message',
    data: { content: [{ type: 'text', text: EMAIL_SKILL_MARKER }], source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' } },
  })
  assert.equal(host.visible(nonUser).size, 0, '非 user/message 事件不解锁')

  // 没有挂 Agent 注册表时不生效也不抛错。
  const orphanHost = createFakeHost()
  installEmailTools(orphanHost.ctx, fakeService(), fakeContacts())
  orphanHost.emit('session/event', fakeAgent().session, {
    type: 'user/message',
    data: { id: 'm-orphan', role: 'user', content: [{ type: 'text', text: EMAIL_SKILL_MARKER }], source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' } },
  })
  assert.equal(orphanHost.included[0].getAll().length, 12)
})

test('resume / fork：requestHeader 里声明过任一 email_* 工具即恢复解锁；只有 run_code 不解锁', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService(), fakeContacts())

  const resumed = fakeAgent({ tools: ['email_send'] })
  host.emit('agent/created', { agent: resumed })
  assert.deepEqual([...host.visible(resumed)].sort(), [...EMAIL_TOOL_NAMES].sort(), 'header 声明过一个 email_* 工具就恢复全部 12 个')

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

  installEmailTools(host.ctx, fakeService(), fakeContacts())
  assert.equal(host.visible(existingResumed).size, 12, '已有 Agent 的 header 声明过邮件工具则恢复')
  assert.equal(host.visible(existingFresh).size, 0, '已有 Agent 没有 header 则保持锁定')
})

test('agent/disposed 清理内存标记；同一对象重新创建不会自动解锁', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService(), fakeContacts())
  const agent = fakeAgent()

  userInvoke(host, agent)
  assert.equal(host.visible(agent).size, 12, '释放前已解锁')

  host.emit('agent/disposed', { agent })
  host.emit('agent/created', { agent })
  assert.equal(host.visible(agent).size, 0, '释放后内存标记清掉，重新创建时不再自动解锁')

  host.emit('tools/result', ...skillCall(agent, SKILL_NAME))
  assert.equal(host.visible(agent).size, 12, '再次由模型 skill 成功加载可重新解锁')
  host.emit('agent/disposed', { agent })
  host.emit('agent/created', { agent })
  assert.equal(host.visible(agent).size, 0)

  userInvoke(host, agent)
  assert.equal(host.visible(agent).size, 12, '再次由用户显式 /email 调用可重新解锁')
})

/* ------------------------------------------------------------- 没有 always 旁路 */

test('createSkillGatedTools 没有 exposure / always 参数；暴露 isUnlocked 且缺工具的门控名单被拒绝', () => {
  const host = createFakeHost()
  const gate = createSkillGatedTools(host.ctx, { skill: SKILL_NAME, tools: EMAIL_TOOL_NAMES })
  assert.deepEqual(Object.keys(gate).sort(), ['isUnlocked', 'names', 'registry', 'start'], '门控句柄应有 registry / names / isUnlocked / start')
  assert.equal('exposure' in gate, false)
  assert.deepEqual(gate.names, [...EMAIL_TOOL_NAMES])
  assert.equal(gate.isUnlocked(fakeAgent()), false)
  const resumed = fakeAgent({ tools: ['email_list_folders'] })
  assert.equal(gate.isUnlocked(resumed), true, 'header 恢复的 Agent 应查询为已解锁')

  const partial = createSkillGatedTools(createFakeHost().ctx, { skill: SKILL_NAME, tools: EMAIL_TOOL_NAMES.slice(0, 6) })
  assert.throws(
    () => registerEmailTools(host.ctx, fakeService(), fakeContacts(), partial),
    /门控名单缺少工具/,
  )
  assert.equal(partial.registry.getAll().length, 0, '失败时不应残留任何已注册工具')
})

test('每个工具都声明了描述、输出 schema、并发标记与合理的超时声明', () => {
  const host = createFakeHost()
  installEmailTools(host.ctx, fakeService(), fakeContacts())
  const registry = host.included[0]
  const readOnly = new Set(['email_list_folders', 'email_list_messages', 'email_read_message', 'email_list_contacts', 'email_get_contact'])
  const contactTools = new Set(['email_list_contacts', 'email_get_contact', 'email_create_contact', 'email_update_contact', 'email_delete_contact'])
  for (const definition of registry.getAll()) {
    assert.equal(definition.description, EMAIL_TOOL_DESCRIPTIONS[definition.name], `${definition.name} 描述一致`)
    assert.equal(definition.parameters.additionalProperties, false, `${definition.name} additionalProperties:false`)
    assert.equal(definition.isConcurrencySafe({}), readOnly.has(definition.name), `${definition.name} 并发标记`)
    if (contactTools.has(definition.name)) {
      assert.equal(
        definition.timeoutMs,
        readOnly.has(definition.name) ? CONTACT_READ_TIMEOUT_MS : CONTACT_WRITE_TIMEOUT_MS,
        `${definition.name} 联系人工具超时`,
      )
    } else {
      assert.equal(definition.timeoutMs, undefined, `${definition.name} 邮件工具不应声明虚假 timeoutMs`)
    }
    assert.ok(definition.output?.schema !== undefined, `${definition.name} 应有输出 schema`)
  }
})
