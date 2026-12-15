/**
 * QA 独立验收：技能注册 + 7 个工具的技能门控。
 *
 * 用自建替身宿主（test/qa-fake-host.mjs）直接驱动真实实现：
 *   1. 初始对任何 Agent 都不可见，且没有绕过门控的注册路径（无 `always` / 直接注册）；
 *   2. 技能成功加载（tools/result, isError=false, skill=email）才解锁该 Agent 的全部 7 个工具；
 *   3. 失败加载 / 加载别的技能 / 非 skill 工具调用都不解锁；
 *   4. 用户 /email 显式调用（session/event 的 skill-invocation）解锁；
 *   5. resume / fork：requestHeader().tools 声明过任一 email_* 工具即恢复解锁；
 *   6. agent/disposed 清理标记，重新创建后不自动解锁；disposer 撤销 include 与监听。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFakeHost, fakeAgent } from '../qa-fake-host.mjs'
import { createFakeMail } from './fake-mail.mjs'
import { EMAIL_TOOL_NAMES, SKILL_NAME } from '../../src/protocol.ts'
import { emailSkill, EMAIL_SKILL_CONTENT } from '../../src/host/skill.ts'
import { installEmailTools, EMAIL_TOOL_DESCRIPTIONS } from '../../src/host/tools.ts'
import { createSkillGatedTools } from '../../src/host/activation.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const READ_ONLY_TOOLS = new Set(['email_list_folders', 'email_list_messages', 'email_read_message'])

/** 一次成功的 skill 工具调用事件。 */
function skillLoaded(agent, name = SKILL_NAME, isError = false) {
  return [{ name: 'skill', arguments: { name }, agent }, { isError }]
}

/** 建一套装好邮箱工具的门控宿主。 */
function setup() {
  const host = createFakeHost()
  const mail = createFakeMail()
  const dispose = installEmailTools(host.ctx, mail)
  return { host, mail, dispose }
}

test('技能注册：名称、来源、调用入口与正文覆盖必要信息', () => {
  assert.equal(emailSkill.name, SKILL_NAME)
  assert.equal(emailSkill.name, 'email')
  assert.equal(emailSkill.source, 'runtime')
  assert.deepEqual(emailSkill.invocation, { modelInvocable: true, userInvocable: true })

  // description 含触发词并说明加载后才出现工具。
  const description = emailSkill.description
  for (const word of ['QQ 邮箱', '邮件', '回复', '写信']) {
    assert.ok(description.includes(word), `技能 description 应含触发词「${word}」`)
  }
  assert.match(description, /加载|解锁|出现/, '技能 description 应说明加载后才出现工具')

  // 正文：全部 7 个工具名、授权码获取步骤、推荐流程与安全注意。
  assert.equal(emailSkill.content, EMAIL_SKILL_CONTENT)
  for (const name of EMAIL_TOOL_NAMES) {
    assert.ok(EMAIL_SKILL_CONTENT.includes(name), `技能正文应列出工具 ${name}`)
  }
  for (const phrase of ['授权码', 'IMAP', 'SMTP', '设置', '账户']) {
    assert.ok(EMAIL_SKILL_CONTENT.includes(phrase), `技能正文应说明 QQ 邮箱配置（缺「${phrase}」）`)
  }
  assert.match(EMAIL_SKILL_CONTENT, /不是[\s*_`]*QQ[\s*_`]*密码|并非[\s*_`]*QQ[\s*_`]*密码/, '技能正文应说明授权码不是 QQ 密码')
  assert.match(EMAIL_SKILL_CONTENT, /确认/, '技能正文应要求发信前向用户确认')
  assert.match(EMAIL_SKILL_CONTENT, /已读/, '技能正文应说明读邮件会把未读标为已读')
  assert.match(EMAIL_SKILL_CONTENT, /base64|Base64/i, '技能正文应说明附件用 base64')
  assert.match(EMAIL_SKILL_CONTENT, /恢复|分叉|resume|fork/i, '技能正文应提醒恢复/分叉后重新加载技能')
  assert.match(EMAIL_SKILL_CONTENT, /不要.*授权码|授权码.*不要|勿.*授权码|不要把授权码/, '技能正文应有授权码安全注意')
})

test('门控：初始任何 Agent 都看不到 7 个工具，且没有 always / 直接注册旁路', () => {
  const { host } = setup()

  // 技能先注册，且只注册一个技能。
  assert.equal(host.skills.length, 1)
  assert.equal(host.skills[0].name, SKILL_NAME)

  // 全部 7 个工具只存在于一个按 Agent 收窄的注册表里。
  assert.equal(host.included.length, 1, '应通过一个 AgentToolRegistry include 挂载')
  assert.equal(host.directTools.length, 0, '不应通过 ctx.tools.register 直接注册任何工具（旁路）')
  const registered = host.included[0].getAll().map((definition) => definition.name)
  assert.deepEqual(registered, [...EMAIL_TOOL_NAMES], '注册的 7 个工具名与顺序应与协议一致')
  assert.equal(host.toolRegistrations.filter((name) => name.startsWith('email_')).length, 0)

  // 未加载技能的 Agent 一个都看不到。
  const fresh = fakeAgent()
  assert.equal(host.visible(fresh).size, 0, '初始可见工具应为空')
  for (const name of EMAIL_TOOL_NAMES) assert.ok(!host.visible(fresh).has(name))

  // 源码里不应存在 exposure / always 旁路（activation 刻意不接受该选项）。
  // 先去掉注释再检查，注释里解释「没有 always」不算旁路。
  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const activationSource = stripComments(readFileSync(resolve(ROOT, 'src/host/activation.ts'), 'utf8'))
  assert.ok(!/exposure\s*[:=]\s*['"]always['"]/.test(activationSource), 'activation.ts 不应支持 always 暴露策略')
  assert.ok(!/\bexposure\b/.test(activationSource), 'activation.ts 不应有 exposure 开关')
  assert.ok(!/['"]always['"]/.test(activationSource), 'activation.ts 不应出现 always 策略字面量')

  // 工具注册模块也不应提供绕过门控直接注册进 ctx.tools 的常驻路径。
  const toolsSource = stripComments(readFileSync(resolve(ROOT, 'src/host/tools.ts'), 'utf8'))
  assert.ok(!/ctx\.tools\.register\s*\(/.test(toolsSource), 'tools.ts 不应直接调用 ctx.tools.register 注册邮件工具')
  assert.ok(!/['"]always['"]/.test(toolsSource), 'tools.ts 不应出现 always 旁路字面量')
})

test('门控：技能成功加载后仅解锁该 Agent 的全部 7 个工具', () => {
  const { host } = setup()
  const a = fakeAgent()
  const b = fakeAgent()

  host.emit('tools/result', ...skillLoaded(a))
  assert.deepEqual([...host.visible(a)].sort(), [...EMAIL_TOOL_NAMES].sort(), '加载成功应解锁全部 7 个工具')
  assert.equal(host.visible(b).size, 0, '另一个 Agent 不受影响')

  // 重复加载幂等。
  host.emit('tools/result', ...skillLoaded(a))
  assert.equal(host.visible(a).size, 7)
})

test('门控：加载失败、别的技能、非 skill 调用都不解锁', () => {
  const { host } = setup()
  const failed = fakeAgent()
  host.emit('tools/result', ...skillLoaded(failed, SKILL_NAME, true))
  assert.equal(host.visible(failed).size, 0, 'isError=true 不解锁')

  const otherSkill = fakeAgent()
  host.emit('tools/result', ...skillLoaded(otherSkill, 'office'))
  assert.equal(host.visible(otherSkill).size, 0, '别的技能不解锁')

  const otherTool = fakeAgent()
  host.emit('tools/result', { name: 'some_tool', arguments: { name: SKILL_NAME }, agent: otherTool }, { isError: false })
  assert.equal(host.visible(otherTool).size, 0, '非 skill 工具调用不解锁')

  const weirdArgs = fakeAgent()
  host.emit('tools/result', { name: 'skill', arguments: { name: 123 }, agent: weirdArgs }, { isError: false })
  assert.equal(host.visible(weirdArgs).size, 0, '参数不是字符串不解锁')

  const noAgent = createFakeHost()
  const mail = createFakeMail()
  installEmailTools(noAgent.ctx, mail)
  noAgent.emit('tools/result', { name: 'skill', arguments: { name: SKILL_NAME } }, { isError: false })
  // 没有 agent 的事件不应抛错。
})

test('门控：用户 /email 显式调用解锁对应 Agent', () => {
  const { host } = setup()
  const invoked = fakeAgent()
  host.agents.set(invoked.id, invoked)
  host.emit('session/event', invoked.session, {
    type: 'user/message',
    data: {
      id: 'm1',
      role: 'user',
      content: [],
      source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' },
    },
  })
  assert.deepEqual([...host.visible(invoked)].sort(), [...EMAIL_TOOL_NAMES].sort(), '用户入口应解锁全部 7 个工具')

  // 别的 Agent 仍未解锁。
  const bystander = fakeAgent()
  host.agents.set(bystander.id, bystander)
  assert.equal(host.visible(bystander).size, 0)

  // 别的技能的显式调用不解锁。
  host.emit('session/event', bystander.session, {
    type: 'user/message',
    data: { id: 'm2', role: 'user', content: [], source: { kind: 'skill-invocation', name: 'office', form: 'instructions' } },
  })
  assert.equal(host.visible(bystander).size, 0)

  // 非 user/message 事件不解锁。
  const other = fakeAgent()
  host.agents.set(other.id, other)
  host.emit('session/event', other.session, {
    type: 'assistant/message',
    data: { source: { kind: 'skill-invocation', name: SKILL_NAME } },
  })
  assert.equal(host.visible(other).size, 0)
})

test('门控：resume / fork 靠请求头里出现过的 email_* 工具恢复解锁', () => {
  const { host } = setup()
  const resumed = fakeAgent({ tools: ['email_read_message', 'email_send'] })
  host.emit('agent/created', { agent: resumed })
  assert.deepEqual([...host.visible(resumed)].sort(), [...EMAIL_TOOL_NAMES].sort(), '请求头声明过任一 email_* 工具应恢复全部 7 个')

  const ptc = fakeAgent({ tools: ['run_code', 'bash'] })
  host.emit('agent/created', { agent: ptc })
  assert.equal(host.visible(ptc).size, 0, '请求头没有 email_* 工具时不恢复')

  const noHeader = fakeAgent()
  host.emit('agent/created', { agent: noHeader })
  assert.equal(host.visible(noHeader).size, 0, '没有历史请求头时不恢复')

  // 在插件加载前已存在的 Agent：安装时按请求头应用一次。
  const priorHost = createFakeHost()
  const prior = fakeAgent({ tools: ['email_list_folders'] })
  priorHost.agents.set(prior.id, prior)
  installEmailTools(priorHost.ctx, createFakeMail())
  assert.equal(priorHost.visible(prior).size, 7, '已有 Agent 若请求头声明过 email_* 工具应立即恢复')
})

test('门控：agent/disposed 清理标记，重建后不自动解锁；disposer 撤销全部注册', () => {
  const { host, dispose } = setup()
  const agent = fakeAgent()
  host.emit('tools/result', ...skillLoaded(agent))
  assert.equal(host.visible(agent).size, 7)

  host.emit('agent/disposed', { agent })
  // 真实宿主里 Agent 对象随释放消失；同对象重建（无请求头）不应再解锁。
  host.emit('agent/created', { agent })
  assert.equal(host.visible(agent).size, 0, '释放后标记应清除')

  // 重新加载技能还能再次解锁。
  host.emit('tools/result', ...skillLoaded(agent))
  assert.equal(host.visible(agent).size, 7)

  // 撤销：include 与监听都移除。
  dispose()
  assert.equal(host.included.length, 0, 'disposer 应撤销 include')
  assert.equal(host.skills.length, 0, 'disposer 应撤销技能注册')
  const afterDispose = fakeAgent()
  host.emit('tools/result', ...skillLoaded(afterDispose))
  assert.equal(host.visible(afterDispose).size, 0)
})

test('门控：直接建 gate 同样默认拒绝，解锁后只暴露已注册的 7 个工具', () => {
  const host = createFakeHost()
  const gate = createSkillGatedTools(host.ctx, { skill: SKILL_NAME, tools: EMAIL_TOOL_NAMES })
  assert.ok(gate !== undefined)
  assert.deepEqual([...gate.names], [...EMAIL_TOOL_NAMES])
  assert.equal(typeof gate.start, 'function')
  // 与真实 installEmailTools 一样：先把工具注册进私有注册表，再 start() 挂载。
  for (const name of EMAIL_TOOL_NAMES) {
    gate.registry.register({
      name,
      description: `dummy ${name}`,
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: { schema: {}, render: () => [] },
      execute: async () => ({}),
    })
  }
  const stop = gate.start()
  const agent = fakeAgent()
  assert.equal(host.visible(agent).size, 0, 'start() 之后初始仍为空集合')
  host.emit('tools/result', ...skillLoaded(agent))
  assert.deepEqual([...host.visible(agent)].sort(), [...EMAIL_TOOL_NAMES].sort())
  stop()
  assert.equal(host.included.length, 0)
})

test('工具定义：7 个工具定义完整、描述准确简短、schema 封闭、并发/超时声明合理', () => {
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
    assert.equal(typeof definition.timeoutMs, 'number')
    assert.ok(definition.timeoutMs > 0 && definition.timeoutMs <= 180_000, `${definition.name} timeoutMs 应在合理范围`)
    assert.equal(typeof definition.isConcurrencySafe, 'function')
    const expectedSafe = READ_ONLY_TOOLS.has(definition.name)
    assert.equal(definition.isConcurrencySafe({}), expectedSafe, `${definition.name} isConcurrencySafe 应为 ${expectedSafe}`)
    assert.equal(typeof definition.execute, 'function')
  }
  assert.equal(Object.keys(EMAIL_TOOL_DESCRIPTIONS).length, EMAIL_TOOL_NAMES.length)
})
