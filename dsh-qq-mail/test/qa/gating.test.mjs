/**
 * QA 独立验收：技能注册 + 12 个工具的门控 + 宿主审批。
 *
 * 用自建替身宿主（test/qa-fake-host.mjs）直接驱动真实实现：
 *   1. `email` 技能 modelInvocable:true / userInvocable:true；正文带唯一 marker；
 *   2. 初始 12 个工具对任何 Agent 不可见，且没有 always / 直接注册旁路；
 *   3. 模型调用 `skill` 成功且结果带 marker 解锁；失败 / 错技能名 / 缺 marker（影子技能）/
 *      非 skill 工具 / 缺 Agent 都不解锁；用户 `/email` 注入消息含 marker 也解锁；
 *      只有当前 Agent 受影响；
 *   4. resume/fork 的 requestHeader 恢复解锁；
 *   5. execute 二次校验：无 Agent / 未解锁 / 跨 Agent 拒绝；signal 取消在调用前生效；
 *   6. `tools/pre-execute`：敏感写工具返回 ask（reason + 双语 displayReason），只读/其它放行；
 *   7. agent/disposed 清理；disposer 撤销 include、技能、tools/result 与审批监听。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFakeHost, fakeAgent } from '../qa-fake-host.mjs'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { createFakeContacts, createFakeMail } from './fake-mail.mjs'
import { EMAIL_SKILL_MARKER, EMAIL_TOOL_NAMES, SKILL_NAME } from '../../src/protocol.ts'
import { emailSkill, EMAIL_SKILL_CONTENT } from '../../src/host/skill.ts'
import {
  EMAIL_APPROVAL_PROMPTS,
  EMAIL_APPROVAL_TOOLS,
  EMAIL_TOOL_DESCRIPTIONS,
  installEmailTools,
} from '../../src/host/tools.ts'
import { CONTACT_READ_TIMEOUT_MS, CONTACT_WRITE_TIMEOUT_MS } from '../../src/host/contact-tools.ts'
import { createSkillGatedTools } from '../../src/host/activation.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const READ_ONLY_TOOLS = new Set(['email_list_folders', 'email_list_messages', 'email_read_message', 'email_list_contacts', 'email_get_contact'])
const CONTACT_TOOLS = new Set(['email_list_contacts', 'email_get_contact', 'email_create_contact', 'email_update_contact', 'email_delete_contact'])
const APPROVAL_TOOLS = ['email_send', 'email_update_message']
const NON_APPROVAL_TOOLS = [
  'email_list_folders', 'email_list_messages', 'email_read_message', 'email_reply', 'email_compose',
  'email_list_contacts', 'email_get_contact', 'email_create_contact', 'email_update_contact', 'email_delete_contact',
]

/** 一次模型 skill 工具调用结果事件（默认成功并带本插件技能正文 marker）。 */
function skillLoaded(agent, options = {}) {
  const name = options.name ?? SKILL_NAME
  const text = options.marker === false
    ? `<skill_content name="${name}">\n# shadow skill without the plugin marker\n</skill_content>`
    : `<skill_content name="${name}">\n${EMAIL_SKILL_MARKER}\n</skill_content>`
  const exec = {
    name: options.tool ?? 'skill',
    arguments: 'arguments' in options ? options.arguments : { name },
    ...(agent === undefined ? {} : { agent }),
  }
  return [exec, { isError: options.isError ?? false, content: [{ type: 'text', text }] }]
}

/** 模拟用户显式 `/email` 注入的 user/message（可控制 marker/技能名）。 */
function userInvoke(host, agent, options = {}) {
  const name = options.name ?? SKILL_NAME
  const text = options.marker === false
    ? `<skill_content name="${name}">\n# shadow skill without the plugin marker\n</skill_content>`
    : `<skill_content name="${name}">\n${EMAIL_SKILL_MARKER}\n</skill_content>`
  host.agents.set(agent.id, agent)
  host.emit('session/event', agent.session, {
    type: 'user/message',
    data: {
      id: options.id ?? `m-${Math.random().toString(36).slice(2)}`,
      role: 'user',
      content: [{ type: 'text', text }],
      source: { kind: 'skill-invocation', name, form: 'instructions' },
    },
  })
}

/** 建一套装好邮箱工具的门控宿主。 */
function setup() {
  const host = createFakeHost()
  const mail = createFakeMail()
  const contacts = createFakeContacts()
  const dispose = installEmailTools(host.ctx, mail, contacts)
  return { host, mail, contacts, dispose }
}

test('技能注册：名称、来源、调用入口、marker 与正文覆盖必要信息', () => {
  assert.equal(emailSkill.name, SKILL_NAME)
  assert.equal(emailSkill.name, 'email')
  assert.equal(emailSkill.source, 'runtime')
  assert.deepEqual(emailSkill.invocation, { modelInvocable: true, userInvocable: true }, '模型可从技能目录发现并加载，用户也可 /email 调用')
  assert.ok(EMAIL_SKILL_CONTENT.includes(EMAIL_SKILL_MARKER), '正文必须包含唯一 marker')

  const description = emailSkill.description
  for (const word of ['QQ 邮箱', '邮件', '回复', '写信', '联系人', '通讯录', '查看联系人', '搜索联系人', '新增联系人', '修改联系人', '删除联系人']) {
    assert.ok(description.includes(word), `技能 description 应含触发词「${word}」`)
  }
  assert.ok(description.length <= 500, `description 不得超过 500 字符（实为 ${description.length}）`)
  assert.ok(description.includes('skill'), 'description 应说明模型可用 skill 工具加载')
  assert.ok(description.includes('/email'), 'description 应说明用户也可 /email 调用')
  assert.ok(!description.includes('模型不能自行加载'), 'description 不应再声称模型不能自行加载')
  assert.ok(description.indexOf('查看邮件') <= 20 && description.indexOf('QQ 邮箱') <= 20, '关键触发词应在 description 前部')
  assert.match(description, /12 个工具/)

  assert.equal(emailSkill.content, EMAIL_SKILL_CONTENT)
  for (const name of EMAIL_TOOL_NAMES) {
    assert.ok(EMAIL_SKILL_CONTENT.includes(name), `技能正文应列出工具 ${name}`)
  }
  for (const phrase of ['授权码', 'IMAP', 'SMTP', '设置', '账户', 'CardDAV', 'dav.qq.com', '通讯录', '联系人']) {
    assert.ok(EMAIL_SKILL_CONTENT.includes(phrase), `技能正文应说明 QQ 邮箱配置（缺「${phrase}」）`)
  }
  assert.match(EMAIL_SKILL_CONTENT, /不是[\s*_`]*QQ[\s*_`]*密码|并非[\s*_`]*QQ[\s*_`]*密码/, '技能正文应说明授权码不是 QQ 密码')
  assert.match(EMAIL_SKILL_CONTENT, /确认/, '技能正文应要求写操作前向用户确认')
  assert.match(EMAIL_SKILL_CONTENT, /不会把邮件标记为已读|只读/, '技能正文应说明 email_read_message 只读')
  assert.match(EMAIL_SKILL_CONTENT, /base64|Base64/i, '技能正文应说明附件用 base64')
  assert.match(EMAIL_SKILL_CONTENT, /恢复|分叉|resume|fork/i, '技能正文应提醒恢复/分叉后重新加载技能')
  assert.match(EMAIL_SKILL_CONTENT, /不要.*授权码|授权码.*不要|勿.*授权码|不要把授权码/, '技能正文应有授权码安全注意')
  assert.match(EMAIL_SKILL_CONTENT, /不可撤销/, '技能正文应提醒删除联系人不可撤销')
  assert.match(EMAIL_SKILL_CONTENT, /宿主会要求用户审批|宿主.*审批/, '技能正文应说明写操作会触发宿主审批')
  assert.match(EMAIL_SKILL_CONTENT, /\/email/, '技能正文应说明用户也可 /email 调用')
  assert.ok(EMAIL_SKILL_CONTENT.includes('`skill`'), '技能正文应说明模型可用 skill 工具加载')
  assert.doesNotMatch(EMAIL_SKILL_CONTENT, /只能由用户显式输入|模型不能自行加载/, '技能正文不应保留仅用户可调用的旧文案')
  assert.match(EMAIL_SKILL_CONTENT, /转发.*to|forward.*to|提供 `to`|提供 to/s, '技能正文应说明转发可填收件人')
})

test('门控：初始任何 Agent 都看不到 12 个工具，且没有 always / 直接注册旁路', () => {
  const { host } = setup()

  assert.equal(host.skills.length, 1)
  assert.equal(host.skills[0].name, SKILL_NAME)
  assert.equal(host.included.length, 1, '应通过一个 AgentToolRegistry include 挂载')
  assert.equal(host.directTools.length, 0, '不应通过 ctx.tools.register 直接注册任何工具（旁路）')
  const registered = host.included[0].getAll().map((definition) => definition.name)
  assert.deepEqual(registered, [...EMAIL_TOOL_NAMES], '注册的 12 个工具名与顺序应与协议一致')
  assert.equal(host.toolRegistrations.filter((name) => name.startsWith('email_')).length, 0)

  const fresh = fakeAgent()
  assert.equal(host.visible(fresh).size, 0, '初始可见工具应为空')
  for (const name of EMAIL_TOOL_NAMES) assert.ok(!host.visible(fresh).has(name))

  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const activationSource = stripComments(readFileSync(resolve(ROOT, 'src/host/activation.ts'), 'utf8'))
  assert.ok(!/exposure\s*[:=]\s*['"]always['"]/.test(activationSource), 'activation.ts 不应支持 always 暴露策略')
  assert.ok(!/\bexposure\b/.test(activationSource), 'activation.ts 不应有 exposure 开关')
  assert.ok(!/['"]always['"]/.test(activationSource), 'activation.ts 不应出现 always 策略字面量')
  assert.ok(/tools\/result/.test(activationSource), 'activation.ts 应监听 tools/result 由模型 skill 成功加载解锁')
  assert.equal(host.listeners.get('tools/result')?.size, 1, '应只注册一个 tools/result 解锁监听')

  const toolsSource = stripComments(readFileSync(resolve(ROOT, 'src/host/tools.ts'), 'utf8'))
  assert.ok(!/ctx\.tools\.register\s*\(/.test(toolsSource), 'tools.ts 不应直接调用 ctx.tools.register 注册邮件工具')
  assert.ok(!/['"]always['"]/.test(toolsSource), 'tools.ts 不应出现 always 旁路字面量')
})

test('门控：模型 skill 成功加载（结果带 marker）只解锁当前 Agent 的 12 个工具', () => {
  const { host } = setup()
  const a = fakeAgent()
  const b = fakeAgent()
  assert.equal(host.visible(a).size, 0, '初始不可见')

  host.emit('tools/result', ...skillLoaded(a))
  assert.deepEqual([...host.visible(a)].sort(), [...EMAIL_TOOL_NAMES].sort(), '模型 skill 成功加载后解锁全部 12 个工具')
  assert.equal(host.visible(b).size, 0, '另一个 Agent 不受影响')

  // 重复成功结果幂等。
  host.emit('tools/result', ...skillLoaded(a))
  assert.equal(host.visible(a).size, 12)
})

test('门控：skill 失败、错技能名、缺 marker（影子技能）、非 skill 工具、缺 Agent 都不解锁', () => {
  const { host } = setup()
  const cases = [
    ['失败结果', fakeAgent(), { isError: true }],
    ['别的技能', fakeAgent(), { name: 'office' }],
    ['技能名带空格', fakeAgent(), { name: ` ${SKILL_NAME} ` }],
    ['缺 marker 的同名影子技能', fakeAgent(), { marker: false }],
    ['非 skill 工具', fakeAgent(), { tool: 'email_list_folders' }],
    ['arguments 不是对象', fakeAgent(), { arguments: 'email' }],
    ['arguments 为 null', fakeAgent(), { arguments: null }],
    ['缺 Agent', undefined, {}],
  ]
  for (const [label, agent, options] of cases) {
    host.emit('tools/result', ...skillLoaded(agent, options))
    if (agent !== undefined) assert.equal(host.visible(agent).size, 0, `${label} 不得解锁`)
  }
  assert.equal(host.visible(fakeAgent()).size, 0, '缺 Agent 的事件不得解锁任何 Agent')
})

test('门控：用户 /email 注入含 marker 的正文仍解锁该 Agent；影子技能不解锁', () => {
  const { host } = setup()
  const a = fakeAgent()
  const b = fakeAgent()

  userInvoke(host, a)
  assert.deepEqual([...host.visible(a)].sort(), [...EMAIL_TOOL_NAMES].sort(), '用户 /email 注入含 marker 才解锁全部 12 个工具')
  assert.equal(host.visible(b).size, 0, '另一个 Agent 不受影响')

  // 重复用户调用幂等。
  userInvoke(host, a)
  assert.equal(host.visible(a).size, 12)

  // 同名影子技能：source.name=email 但注入内容没有 marker，不得解锁。
  const shadow = fakeAgent()
  userInvoke(host, shadow, { marker: false })
  assert.equal(host.visible(shadow).size, 0, '无 marker 的同名影子技能不得解锁')

  // 别的技能名即使带 marker 也不解锁。
  const otherName = fakeAgent()
  userInvoke(host, otherName, { name: 'office' })
  assert.equal(host.visible(otherName).size, 0)

  // 非 user/message 事件不解锁。
  const other = fakeAgent()
  host.agents.set(other.id, other)
  host.emit('session/event', other.session, {
    type: 'assistant/message',
    data: { content: [{ type: 'text', text: EMAIL_SKILL_MARKER }], source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' } },
  })
  assert.equal(host.visible(other).size, 0)

  // 没有挂 Agent 注册表时不抛错也不解锁。
  const orphan = createFakeHost()
  installEmailTools(orphan.ctx, createFakeMail(), createFakeContacts())
  const ghost = fakeAgent()
  orphan.emit('session/event', ghost.session, {
    type: 'user/message',
    data: { id: 'm-orphan', role: 'user', content: [{ type: 'text', text: EMAIL_SKILL_MARKER }], source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' } },
  })
  assert.equal(orphan.visible(ghost).size, 0)
})

test('门控：resume / fork 靠请求头里出现过的 email_* 工具恢复解锁', () => {
  const { host } = setup()
  const resumed = fakeAgent({ tools: ['email_read_message', 'email_send'] })
  host.emit('agent/created', { agent: resumed })
  assert.deepEqual([...host.visible(resumed)].sort(), [...EMAIL_TOOL_NAMES].sort(), '请求头声明过任一 email_* 工具应恢复全部 12 个')

  const ptc = fakeAgent({ tools: ['run_code', 'bash'] })
  host.emit('agent/created', { agent: ptc })
  assert.equal(host.visible(ptc).size, 0, '请求头没有 email_* 工具时不恢复')

  const noHeader = fakeAgent()
  host.emit('agent/created', { agent: noHeader })
  assert.equal(host.visible(noHeader).size, 0, '没有历史请求头时不恢复')

  const priorHost = createFakeHost()
  const prior = fakeAgent({ tools: ['email_list_folders'] })
  priorHost.agents.set(prior.id, prior)
  installEmailTools(priorHost.ctx, createFakeMail(), createFakeContacts())
  assert.equal(priorHost.visible(prior).size, 12, '已有 Agent 若请求头声明过 email_* 工具应立即恢复')
})

test('门控：agent/disposed 清理标记，重建后不自动解锁；disposer 撤销技能、include、审批监听', () => {
  const { host, dispose } = setup()
  const agent = fakeAgent()
  userInvoke(host, agent)
  assert.equal(host.visible(agent).size, 12)
  assert.equal(host.listeners.get('tools/result')?.size, 1, '应注册 tools/result 解锁监听')

  host.emit('agent/disposed', { agent })
  host.emit('agent/created', { agent })
  assert.equal(host.visible(agent).size, 0, '释放后标记应清除')

  userInvoke(host, agent)
  assert.equal(host.visible(agent).size, 12, '重新由用户 /email 调用还能再次解锁')

  const listenerCount = () => [...host.listeners.values()].reduce((sum, set) => sum + set.size, 0)
  assert.ok(listenerCount() > 0)
  dispose()
  assert.equal(host.included.length, 0, 'disposer 应撤销 include')
  assert.equal(host.skills.length, 0, 'disposer 应撤销技能注册')
  assert.equal(host.listeners.get('tools/result')?.size ?? 0, 0, 'disposer 应撤销 tools/result 监听')
  assert.equal(listenerCount(), 0, 'disposer 应撤销全部监听（含 pre-execute 审批）')

  const afterDispose = fakeAgent()
  userInvoke(host, afterDispose)
  assert.equal(host.visible(afterDispose).size, 0)
  const afterDisposeModel = fakeAgent()
  host.emit('tools/result', ...skillLoaded(afterDisposeModel))
  assert.equal(host.visible(afterDisposeModel).size, 0, 'dispose 后模型 skill 成功加载也不再解锁')
})

test('门控：直接建 gate 暴露 isUnlocked 且默认拒绝；模型 / 用户加载后只暴露已注册的 12 个工具，stop 后移除监听', () => {
  const host = createFakeHost()
  const gate = createSkillGatedTools(host.ctx, { skill: SKILL_NAME, tools: EMAIL_TOOL_NAMES })
  assert.ok(gate !== undefined)
  assert.deepEqual([...gate.names], [...EMAIL_TOOL_NAMES])
  assert.equal(typeof gate.start, 'function')
  assert.equal(typeof gate.isUnlocked, 'function')
  for (const name of EMAIL_TOOL_NAMES) {
    gate.registry.register({
      name,
      description: `dummy ${name}`,
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    })
  }
  const stop = gate.start()
  const agent = fakeAgent()
  assert.equal(host.visible(agent).size, 0, 'start() 之后初始仍为空集合')
  assert.equal(gate.isUnlocked(agent), false)
  host.emit('tools/result', ...skillLoaded(agent))
  assert.equal(gate.isUnlocked(agent), true, '模型 skill 成功加载后解锁')
  assert.deepEqual([...host.visible(agent)].sort(), [...EMAIL_TOOL_NAMES].sort())
  const viaUser = fakeAgent()
  userInvoke(host, viaUser)
  assert.equal(gate.isUnlocked(viaUser), true, '用户 /email 注入仍解锁')
  assert.deepEqual([...host.visible(viaUser)].sort(), [...EMAIL_TOOL_NAMES].sort())
  stop()
  assert.equal(host.included.length, 0)
  const afterStop = fakeAgent()
  host.emit('tools/result', ...skillLoaded(afterStop))
  assert.equal(gate.isUnlocked(afterStop), false, 'stop() 后 tools/result 监听已移除')
})

test('宿主审批：仅发送/删除邮件 pre-execute 返回 ask；完全权限放行；其它工具/动作放行', async () => {
  const { host } = setup()
  const listeners = [...(host.listeners.get('tools/pre-execute') ?? [])]
  assert.equal(listeners.length, 1, '安装时注册且只注册一个 tools/pre-execute 监听')
  const listener = listeners[0]
  assert.deepEqual([...EMAIL_APPROVAL_TOOLS].sort(), [...APPROVAL_TOOLS].sort())
  const allowed = { kind: 'allow' }
  let nextCalls = 0
  const next = async () => {
    nextCalls += 1
    return allowed
  }
  for (const [name, args] of [
    ['email_send', { to: 'a@qq.com', text: 'hi' }],
    ['email_update_message', { folder: 'INBOX', uid: 1, action: 'delete' }],
  ]) {
    const decision = await listener({ name, arguments: args }, next)
    assert.equal(decision.kind, 'ask', `${name} 必须返回 ask`)
    assert.equal(typeof decision.reason, 'string')
    assert.ok(decision.reason.length > 0 && decision.reason.includes(name), `${name} reason 应可审计`)
    assert.equal(typeof decision.displayReason?.en, 'string')
    assert.equal(typeof decision.displayReason?.zh, 'string')
    assert.ok(decision.displayReason.en.length > 0 && decision.displayReason.zh.length > 0)
    assert.ok(decision.displayReason.en.includes(name) && decision.displayReason.zh.includes(name))
    assert.equal(EMAIL_APPROVAL_PROMPTS[name].reason, decision.reason)
  }
  assert.equal(nextCalls, 0, '需要审批的工具不应调用 next()')
  // 批量：一次审批覆盖整批并说明数量/影响范围。
  const batchSend = await listener(
    { name: 'email_send', arguments: { items: [{ to: 'a@qq.com', text: '1' }, { to: 'b@qq.com', text: '2' }] } },
    next,
  )
  assert.equal(batchSend.kind, 'ask')
  assert.match(batchSend.reason, /2 item\(s\)/)
  assert.match(batchSend.displayReason.zh, /2 项/)
  const batchDelete = await listener(
    {
      name: 'email_update_message',
      arguments: {
        items: [
          { folder: 'INBOX', uid: 1, action: 'delete' },
          { folder: 'INBOX', uid: 2, action: 'markRead' },
          { folder: 'Junk', uid: 3, action: 'delete' },
        ],
      },
    },
    next,
  )
  assert.equal(batchDelete.kind, 'ask')
  assert.match(batchDelete.reason, /2 delete action\(s\) among 3 item\(s\)/)
  assert.equal(nextCalls, 0)

  // 非 delete 的 update_message 与其它所有工具直接放行。
  for (const [name, args] of [
    ['email_update_message', { folder: 'INBOX', uid: 1, action: 'markRead' }],
    ['email_update_message', { folder: 'INBOX', uid: 1, action: 'move', targetFolder: 'Archive' }],
    ['email_update_message', { items: [{ folder: 'INBOX', uid: 1, action: 'markRead' }] }],
    ...NON_APPROVAL_TOOLS.filter(name => name !== 'email_update_message').map(name => [name, {}]),
    ['other_tool', {}],
  ]) {
    const decision = await listener({ name, arguments: args }, next)
    assert.equal(decision, allowed, `${name} 应放行`)
  }
  assert.equal(nextCalls, 14)
  assert.ok(!('email_read_message' in EMAIL_APPROVAL_PROMPTS), '只读工具不应要求审批')
  assert.ok(!('email_reply' in EMAIL_APPROVAL_PROMPTS), '保存草稿不再需要审批')
  assert.ok(!('email_delete_contact' in EMAIL_APPROVAL_PROMPTS), '删除联系人不再需要审批')

  // 完全权限（sandbox danger-full-access + approval never）下发送/删除也免审批。
  host.services.set('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) })
  host.services.set('approval', { config: { policy: 'ask' }, overrideOf: () => 'never' })
  const agent = fakeAgent()
  for (const [name, args] of [
    ['email_send', { to: 'a@qq.com', text: 'hi' }],
    ['email_update_message', { folder: 'INBOX', uid: 1, action: 'delete' }],
  ]) {
    const decision = await listener({ name, arguments: args, agent }, next)
    assert.equal(decision, allowed, `${name} 完全权限应放行`)
  }
  assert.equal(nextCalls, 16)
})

test('工具 execute 二次校验：无 Agent/未解锁/跨 Agent 拒绝；取消信号在调用前生效', async () => {
  const { host, mail } = setup()
  const registry = host.included[0]
  const listFolders = registry.getAll().find((definition) => definition.name === 'email_list_folders')
  const readMessage = registry.getAll().find((definition) => definition.name === 'email_read_message')
  assert.ok(listFolders !== undefined && readMessage !== undefined)
  const signal = new AbortController().signal
  const locked = fakeAgent()
  const unlockedByHeader = fakeAgent({ tools: ['email_list_folders'] })
  const unlockedByUser = fakeAgent()
  userInvoke(host, unlockedByUser)

  await assert.rejects(listFolders.execute({}, { signal, agent: locked, callId: 'c1', rootCallId: 'c1' }), /未解锁/)
  // 没有 Agent（其余身份字段齐全以证明拒绝原因不是缺 callId）。
  await assert.rejects(listFolders.execute({}, { signal, callId: 'c2', rootCallId: 'c2' }), /未解锁/)
  // 跨 Agent：A 被用户解锁，B 仍锁定，同一个定义用 B 调用必须被拒绝。
  await assert.rejects(listFolders.execute({}, { signal, agent: fakeAgent(), callId: 'c3', rootCallId: 'c3' }), /未解锁/)
  assert.equal(mail.calls.length, 0, '未解锁/无 Agent 时不得调用服务')

  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    listFolders.execute({}, { signal: aborted.signal, agent: unlockedByHeader, callId: 'c4', rootCallId: 'c4' }),
    (error) => error?.name === 'AbortError',
  )
  assert.equal(mail.calls.length, 0, '已取消 signal 不应调用服务')

  await listFolders.execute({}, { signal, agent: unlockedByUser, callId: 'c5', rootCallId: 'c5' })
  assert.equal(mail.callsOf('listFolders').length, 1, '已解锁 Agent 可正常调用')

  await readMessage.execute(
    { folder: 'INBOX', uid: 42 },
    { signal, agent: unlockedByHeader, callId: 'c6', rootCallId: 'c6' },
  )
  assert.deepEqual(mail.lastCall('readMessage').args, ['INBOX', 42, { markSeen: false }])
})

test('工具定义：12 个工具定义完整、描述准确、输出 schema 有结构、超时/并发声明合理', () => {
  const { host } = setup()
  const definitions = host.included[0].getAll()
  assert.deepEqual(definitions.map((d) => d.name), [...EMAIL_TOOL_NAMES], '工具注册顺序与 EMAIL_TOOL_NAMES 一致')

  for (const definition of definitions) {
    assert.equal(typeof definition.description, 'string')
    assert.ok(definition.description.length > 0, `${definition.name} 缺少描述`)
    assert.ok(definition.description.length <= 400, `${definition.name} 描述过长（${definition.description.length}）`)
    assert.equal(EMAIL_TOOL_DESCRIPTIONS[definition.name], definition.description, `${definition.name} 描述应与导出的映射一致`)
    assert.equal(definition.parameters?.type, 'object', `${definition.name} 参数应为 object schema`)
    assert.equal(definition.parameters?.additionalProperties, false, `${definition.name} 应 additionalProperties:false`)
    if (CONTACT_TOOLS.has(definition.name)) {
      assert.equal(
        definition.timeoutMs,
        READ_ONLY_TOOLS.has(definition.name) ? CONTACT_READ_TIMEOUT_MS : CONTACT_WRITE_TIMEOUT_MS,
        `${definition.name} 联系人工具协作式超时`,
      )
    } else {
      assert.equal(definition.timeoutMs, undefined, `${definition.name} 不应声明未生效的 timeoutMs`)
    }
    const output = definition.output
    assert.ok(output !== undefined && typeof output.render === 'function')
    assert.ok(output.schema !== undefined && typeof output.schema === 'object', `${definition.name} 缺少输出 schema`)
    if (definition.name === 'email_list_folders') {
      assert.equal(output.schema.type, 'array')
      assert.equal(output.schema.items.type, 'object')
      assert.ok(Array.isArray(output.schema.items.required) && output.schema.items.required.length > 0)
      assert.ok(Object.keys(output.schema.items.properties ?? {}).length > 0)
    } else {
      assert.ok(Array.isArray(output.schema.oneOf) && output.schema.oneOf.length === 2, `${definition.name} 输出应为 oneOf 单条/批量`)
      const [singleSchema, batchSchema] = output.schema.oneOf
      assert.equal(singleSchema.type, 'object', `${definition.name} 单条输出应为 object schema`)
      assert.ok(Object.keys(singleSchema.properties ?? {}).length > 0, `${definition.name} 单条输出 schema 应有 properties`)
      assert.ok(Array.isArray(singleSchema.required) && singleSchema.required.length > 0, `${definition.name} 单条输出 schema 应有 required`)
      assert.equal(batchSchema.type, 'object')
      assert.deepEqual(batchSchema.required, ['total', 'succeeded', 'failed', 'results'])
    }
    assert.equal(typeof definition.isConcurrencySafe, 'function')
    const expectedSafe = READ_ONLY_TOOLS.has(definition.name)
    assert.equal(definition.isConcurrencySafe({}), expectedSafe, `${definition.name} isConcurrencySafe 应为 ${expectedSafe}`)
    assert.equal(typeof definition.execute, 'function')
  }
  assert.equal(Object.keys(EMAIL_TOOL_DESCRIPTIONS).length, EMAIL_TOOL_NAMES.length)
  assert.ok(!EMAIL_TOOL_DESCRIPTIONS.email_read_message.includes('标记为已读'), '只读工具描述不应声称读了会标为已读')
  for (const name of APPROVAL_TOOLS) {
    assert.ok(EMAIL_TOOL_DESCRIPTIONS[name].includes('审批'), `${name} 描述应说明发送/删除需要审批`)
    assert.ok(EMAIL_TOOL_DESCRIPTIONS[name].includes('完全权限'), `${name} 描述应说明完全权限免审批`)
  }
  for (const name of ['email_reply', 'email_compose', 'email_create_contact', 'email_update_contact', 'email_delete_contact']) {
    assert.ok(EMAIL_TOOL_DESCRIPTIONS[name].includes('不需要'), `${name} 描述应说明不需要审批`)
    assert.ok(!EMAIL_TOOL_DESCRIPTIONS[name].includes('宿主会要求用户审批'), `${name} 不应声称会要求审批`)
  }
})

test('输出 schema 在 dsh-tools 校验器下接受 12 个工具的真实返回形状', async () => {
  const { host } = setup()
  const agent = fakeAgent()
  userInvoke(host, agent)
  const definitions = new Map(host.included[0].getAll(agent).map((definition) => [definition.name, definition]))
  const contactId = Buffer.from('11111111-1111-4111-8111-111111111111.vcf', 'utf8').toString('base64url')
  const calls = {
    email_list_folders: {},
    email_list_messages: {},
    email_read_message: { folder: 'INBOX', uid: 42 },
    email_reply: { folder: 'INBOX', uid: 42, mode: 'reply', text: '好的' },
    email_compose: { to: 'a@qq.com', text: '正文' },
    email_send: { to: 'a@qq.com', text: '正文' },
    email_update_message: { folder: 'INBOX', uid: 42, action: 'flag' },
    email_list_contacts: {},
    email_get_contact: { id: contactId },
    email_create_contact: { name: '新联系人' },
    email_update_contact: { id: contactId, title: '新职位' },
    email_delete_contact: { id: contactId },
  }
  for (const name of EMAIL_TOOL_NAMES) {
    const definition = definitions.get(name)
    assert.ok(definition !== undefined, `${name} 未注册`)
    const value = await definition.execute(calls[name], { signal: new AbortController().signal, agent })
    const violations = validateJsonSchemaValue(definition.output.schema, value, 'value')
    assert.deepEqual(violations, [], `${name} 输出应通过 output.schema 校验：${violations.join('; ')}`)
  }
})
