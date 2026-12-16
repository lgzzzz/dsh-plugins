/**
 * 5 个联系人工具：注册顺序与门控（12 个工具统一受 email 技能控制）、
 * JSON Schema 形状、参数校验、调用注入的 ContactOperations 与返回形状、错误传播。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeHost, fakeAgent } from './qa-fake-host.mjs'
import { createFakeContacts, createFakeMail, sampleContact } from './qa/fake-mail.mjs'
import { EMAIL_SKILL_MARKER, EMAIL_TOOL_NAMES, MAX_CONTACT_PAGE_SIZE, SKILL_NAME } from '../src/protocol.ts'
import {
  CONTACT_READ_TIMEOUT_MS,
  CONTACT_TOOL_DESCRIPTIONS,
  CONTACT_WRITE_TIMEOUT_MS,
} from '../src/host/contact-tools.ts'
import { EMAIL_TOOL_DESCRIPTIONS, installEmailTools } from '../src/host/tools.ts'
import { EmailError } from '../src/host/errors.ts'

const CONTACT_ID = Buffer.from('11111111-1111-4111-8111-111111111111.vcf', 'utf8').toString('base64url')
const RECORD = sampleContact({ id: CONTACT_ID })
const CONTACT_READ = new Set(['email_list_contacts', 'email_get_contact'])
const CONTACT_WRITE = new Set(['email_create_contact', 'email_update_contact', 'email_delete_contact'])

function setup(contactHandlers = {}) {
  const host = createFakeHost()
  const mail = createFakeMail()
  const contacts = createFakeContacts({ handlers: contactHandlers })
  installEmailTools(host.ctx, mail, contacts)
  const agent = fakeAgent()
  host.agents.set(agent.id, agent)
  host.emit('session/event', agent.session, {
    type: 'user/message',
    data: {
      id: 'm-skill',
      role: 'user',
      content: [{ type: 'text', text: `<skill_content name="email">${EMAIL_SKILL_MARKER}</skill_content>` }],
      source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' },
    },
  })
  const definitions = new Map(host.included[0].getAll(agent).map((definition) => [definition.name, definition]))
  const signal = new AbortController().signal
  const run = (name, args, exec = {}) => {
    const definition = definitions.get(name)
    assert.ok(definition !== undefined, `工具 ${name} 未注册`)
    return definition.execute(args, { signal, agent, ...exec })
  }
  return { host, mail, contacts, agent, definitions, run, signal }
}

async function rejectsWithCode(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof EmailError, `应抛出 EmailError，实得 ${error?.name}: ${error?.message}`)
    assert.equal(error.code, code)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  })
}

test('注册与门控：5 个联系人工具与 7 个邮件工具同受 email 技能门控，未加载对任何 Agent 不可见', () => {
  const host = createFakeHost()
  const mail = createFakeMail()
  const contacts = createFakeContacts()
  installEmailTools(host.ctx, mail, contacts)

  const fresh = fakeAgent()
  assert.equal(host.visible(fresh).size, 0, '未加载技能时看不到任何工具')
  for (const name of EMAIL_TOOL_NAMES) assert.ok(!host.visible(fresh).has(name))
  assert.equal(host.directTools.length, 0, '不得绕过门控直接注册工具')
  assert.equal(host.included.length, 1)

  const loaded = fakeAgent()
  host.agents.set(loaded.id, loaded)
  host.emit('session/event', loaded.session, {
    type: 'user/message',
    data: {
      id: 'm-loaded',
      role: 'user',
      content: [{ type: 'text', text: `<skill_content name="email">${EMAIL_SKILL_MARKER}</skill_content>` }],
      source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' },
    },
  })
  assert.deepEqual([...host.visible(loaded)].sort(), [...EMAIL_TOOL_NAMES].sort())
  assert.equal(host.visible(loaded).size, 12)
  for (const name of [...CONTACT_READ, ...CONTACT_WRITE]) assert.ok(host.visible(loaded).has(name), name)
  assert.equal(host.visible(fresh).size, 0, '其它 Agent 仍不可见')

  // 用户 /email 与 resume/fork header 同样解锁全部 12 个（含联系人）。
  const viaUser = fakeAgent()
  host.agents.set(viaUser.id, viaUser)
  host.emit('session/event', viaUser.session, {
    type: 'user/message',
    data: {
      id: 'm1',
      role: 'user',
      content: [{ type: 'text', text: EMAIL_SKILL_MARKER }],
      source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' },
    },
  })
  assert.equal(host.visible(viaUser).size, 12)
  const resumed = fakeAgent({ tools: ['email_list_contacts'] })
  host.emit('agent/created', { agent: resumed })
  assert.equal(host.visible(resumed).size, 12, 'header 声明过任一 email_* 工具（含联系人工具）即恢复全部 12 个')
})

test('联系人工具定义：顺序、描述、schema、超时与并发标记', () => {
  const { definitions, host } = setup()
  assert.deepEqual([...definitions.keys()], [...EMAIL_TOOL_NAMES])
  assert.equal(Object.keys(EMAIL_TOOL_DESCRIPTIONS).length, 12)
  for (const name of [...CONTACT_READ, ...CONTACT_WRITE]) {
    const definition = definitions.get(name)
    assert.equal(definition.description, CONTACT_TOOL_DESCRIPTIONS[name])
    assert.equal(EMAIL_TOOL_DESCRIPTIONS[name], definition.description)
    assert.ok(definition.description.length <= 400, `${name} 描述过长（${definition.description.length}）`)
    assert.equal(definition.parameters.type, 'object')
    assert.equal(definition.parameters.additionalProperties, false)
    assert.equal(definition.timeoutMs, CONTACT_READ.has(name) ? CONTACT_READ_TIMEOUT_MS : CONTACT_WRITE_TIMEOUT_MS)
    assert.equal(definition.isConcurrencySafe({}), CONTACT_READ.has(name), `${name} 并发标记`)
    if (CONTACT_WRITE.has(name)) assert.ok(definition.description.includes('审批'), `${name} 描述应说明宿主会要求用户审批`)
    const schema = definition.output.schema
    assert.equal(schema.type, 'object', `${name} 输出应为 object schema`)
    assert.ok(Object.keys(schema.properties ?? {}).length > 0, `${name} 输出 schema 应有 properties`)
    assert.ok(Array.isArray(schema.required) && schema.required.length > 0, `${name} 输出 schema 应有 required`)
    const rendered = definition.output.render({}, { ok: true })
    assert.equal(rendered[0].type, 'text')
    assert.deepEqual(JSON.parse(rendered[0].text), { ok: true })
  }

  const list = definitions.get('email_list_contacts').parameters
  assert.equal(list.required, undefined)
  assert.deepEqual(Object.keys(list.properties).sort(), ['limit', 'offset', 'query'])

  const get = definitions.get('email_get_contact').parameters
  assert.deepEqual(get.required, ['id'])
  assert.deepEqual(Object.keys(get.properties).sort(), ['id'])

  const create = definitions.get('email_create_contact').parameters
  assert.deepEqual(create.required, ['name'])
  assert.deepEqual(Object.keys(create.properties).sort(), [
    'birthday', 'company', 'emails', 'firstName', 'lastName', 'name', 'note', 'phones', 'title',
  ])
  assert.equal(create.properties.emails.type, 'array')
  assert.equal(create.properties.emails.items.type, 'string')

  const update = definitions.get('email_update_contact').parameters
  assert.deepEqual(update.required, ['id'])
  assert.deepEqual(Object.keys(update.properties).sort(), [
    'birthday', 'company', 'emails', 'etag', 'firstName', 'id', 'lastName', 'name', 'note', 'phones', 'title',
  ])

  const del = definitions.get('email_delete_contact').parameters
  assert.deepEqual(del.required, ['id'])
  assert.deepEqual(Object.keys(del.properties).sort(), ['etag', 'id'])

  // 没有注册任何绕过门控的直接工具。
  assert.equal(host.directTools.length, 0)
})

test('email_list_contacts：默认分页、query 归一、参数校验、调用服务与结果返回', async () => {
  const { contacts, run, signal } = setup()
  const result = await run('email_list_contacts', {})
  assert.deepEqual(contacts.lastCall('listContacts').args, [{ limit: 100, offset: 0 }, { signal }])
  assert.deepEqual(result, contacts.handlers.listContacts ? await contacts.handlers.listContacts({ limit: 100, offset: 0 }) : result)
  assert.equal(result.contacts[0].id, 'contact-1')

  contacts.reset()
  await run('email_list_contacts', { query: '  张 三 ', limit: MAX_CONTACT_PAGE_SIZE, offset: 5 })
  assert.deepEqual(contacts.lastCall('listContacts').args, [{ limit: MAX_CONTACT_PAGE_SIZE, offset: 5, query: '张 三' }, { signal }])

  contacts.reset()
  await run('email_list_contacts', { query: '   ' })
  assert.deepEqual(contacts.lastCall('listContacts').args, [{ limit: 100, offset: 0 }, { signal }])

  contacts.reset()
  for (const bad of [
    'nope',
    { limit: 0 },
    { limit: MAX_CONTACT_PAGE_SIZE + 1 },
    { limit: 1.5 },
    { limit: '10' },
    { offset: -1 },
    { offset: 1.5 },
    { offset: '0' },
    { query: 42 },
    { query: ['x'] },
  ]) {
    await rejectsWithCode(run('email_list_contacts', bad), 'INVALID_INPUT')
  }
  assert.equal(contacts.calls.length, 0, '校验失败不应调用联系人服务')
})

test('email_get_contact：id 必填/格式校验、调用服务与返回记录；错误透传', async () => {
  const { contacts, run, signal } = setup()
  const contact = await run('email_get_contact', { id: CONTACT_ID })
  assert.deepEqual(contacts.lastCall('getContact').args, [CONTACT_ID, { signal }])
  assert.deepEqual(contact, RECORD)

  contacts.reset()
  for (const bad of [
    undefined,
    {},
    { id: '' },
    { id: '   ' },
    { id: 123 },
    { id: 'not valid!' },
    { id: Buffer.from('../evil.vcf', 'utf8').toString('base64url') },
  ]) {
    await rejectsWithCode(run('email_get_contact', bad), 'INVALID_INPUT')
  }
  assert.equal(contacts.calls.length, 0)

  const notFound = setup({
    getContact: () => {
      throw new EmailError('CONTACT_NOT_FOUND', '找不到该联系人', 404)
    },
  })
  await rejectsWithCode(notFound.run('email_get_contact', { id: CONTACT_ID }), 'CONTACT_NOT_FOUND')
})

test('email_create_contact：字段校验/归一、调用服务与返回记录；服务错误透传', async () => {
  const { contacts, run, signal } = setup()
  const created = await run('email_create_contact', {
    name: '  李四  ',
    firstName: ' 四 ',
    lastName: ' 李 ',
    emails: [' lisi@example.com '],
    phones: [' 13800000000 '],
    company: ' 示例公司 ',
    title: ' 经理 ',
    note: ' 第一行\n第二行 ',
    birthday: ' 1990-01-01 ',
    unknown: 'ignored',
  })
  assert.deepEqual(contacts.lastCall('createContact').args, [{
    name: '李四',
    firstName: '四',
    lastName: '李',
    emails: ['lisi@example.com'],
    phones: ['13800000000'],
    company: '示例公司',
    title: '经理',
    note: '第一行\n第二行',
    birthday: '1990-01-01',
  }, { signal }])
  assert.equal(created.id, 'contact-new', '返回服务返回的记录')

  contacts.reset()
  const minimal = await run('email_create_contact', { name: '王五' })
  assert.deepEqual(contacts.lastCall('createContact').args, [{ name: '王五' }, { signal }])
  assert.equal(minimal.name, '王五')

  contacts.reset()
  for (const bad of [
    'nope',
    {},
    { name: '' },
    { name: '   ' },
    { name: 5 },
    { name: 'Evil\r\nX-EVIL: 1' },
    { name: 'A', emails: 'a@example.com' },
    { name: 'A', emails: ['bad email'] },
    { name: 'A', emails: Array.from({ length: 21 }, (_, i) => `u${i}@example.com`) },
    { name: 'A', phones: '123' },
    { name: 'A', phones: [5] },
    { name: 'A', company: 5 },
    { name: 'A', title: 'x\ny' },
    { name: 'A', note: 'x\u0000y' },
  ]) {
    await rejectsWithCode(run('email_create_contact', bad), 'INVALID_INPUT')
  }
  assert.equal(contacts.calls.length, 0)

  const conflict = setup({
    createContact: () => {
      throw new EmailError('CONTACT_CONFLICT', '联系人已被其它地方修改，请刷新后重试', 409)
    },
  })
  await rejectsWithCode(conflict.run('email_create_contact', { name: 'X' }), 'CONTACT_CONFLICT')
})

test('email_update_contact：部分更新/清空语义、name 非空、etag 校验与错误透传', async () => {
  const { contacts, run, signal } = setup()
  const updated = await run('email_update_contact', {
    id: CONTACT_ID,
    etag: ' "etag-1" ',
    name: ' 新名字 ',
    emails: [],
    phones: [' 123 '],
    company: '',
    note: '',
    ignored: true,
  })
  assert.deepEqual(contacts.lastCall('updateContact').args, [{
    id: CONTACT_ID,
    etag: '"etag-1"',
    name: '新名字',
    emails: [],
    phones: ['123'],
    company: '',
    note: '',
  }, { signal }])
  assert.equal(updated.name, '新名字')

  contacts.reset()
  await run('email_update_contact', { id: CONTACT_ID, title: '新职位' })
  assert.deepEqual(contacts.lastCall('updateContact').args, [{ id: CONTACT_ID, title: '新职位' }, { signal }])

  contacts.reset()
  for (const bad of [
    'nope',
    {},
    { name: 'X' },
    { id: '' },
    { id: 'not valid!' },
    { id: CONTACT_ID, name: '' },
    { id: CONTACT_ID, name: '   ' },
    { id: CONTACT_ID, etag: 5 },
    { id: CONTACT_ID, etag: 'bad\r\n' },
    { id: CONTACT_ID, emails: ['bad email'] },
    { id: CONTACT_ID, phones: 'x' },
    { id: CONTACT_ID, title: 'bad\nline' },
  ]) {
    await rejectsWithCode(run('email_update_contact', bad), 'INVALID_INPUT')
  }
  assert.equal(contacts.calls.length, 0)

  const conflict = setup({
    updateContact: () => {
      throw new EmailError('CONTACT_CONFLICT', '联系人已被其它地方修改，请刷新后重试', 409)
    },
  })
  await rejectsWithCode(conflict.run('email_update_contact', { id: CONTACT_ID, title: 'X' }), 'CONTACT_CONFLICT')
})

test('email_delete_contact：id 必填/格式校验、etag 可选、返回 {id}；错误透传', async () => {
  const { contacts, run, signal } = setup()
  const deleted = await run('email_delete_contact', { id: CONTACT_ID, etag: '"etag-1"' })
  assert.deepEqual(contacts.lastCall('deleteContact').args, [{ id: CONTACT_ID, etag: '"etag-1"' }, { signal }])
  assert.deepEqual(deleted, { id: CONTACT_ID })

  contacts.reset()
  await run('email_delete_contact', { id: CONTACT_ID })
  assert.deepEqual(contacts.lastCall('deleteContact').args, [{ id: CONTACT_ID }, { signal }])

  contacts.reset()
  for (const bad of [
    'nope',
    {},
    { id: '' },
    { id: 5 },
    { id: 'not valid!' },
    { id: CONTACT_ID, etag: 5 },
    { id: CONTACT_ID, etag: 'bad\r\n' },
  ]) {
    await rejectsWithCode(run('email_delete_contact', bad), 'INVALID_INPUT')
  }
  assert.equal(contacts.calls.length, 0)

  const conflict = setup({
    deleteContact: () => {
      throw new EmailError('CONTACT_CONFLICT', '联系人已被其它地方修改，请刷新后重试', 409)
    },
  })
  await rejectsWithCode(conflict.run('email_delete_contact', { id: CONTACT_ID, etag: 'old' }), 'CONTACT_CONFLICT')
})

test('联系人工具把 exec.signal 传给 ContactOperations；已取消 signal 在服务调用前拒绝', async () => {
  const { contacts, run } = setup()
  const aborted = new AbortController()
  aborted.abort()
  for (const [name, args] of [
    ['email_list_contacts', {}],
    ['email_get_contact', { id: CONTACT_ID }],
    ['email_create_contact', { name: 'X' }],
    ['email_update_contact', { id: CONTACT_ID, title: 'X' }],
    ['email_delete_contact', { id: CONTACT_ID }],
  ]) {
    await assert.rejects(
      run(name, args, { signal: aborted.signal }),
      (error) => error?.name === 'AbortError',
      name,
    )
  }
  assert.equal(contacts.calls.length, 0)
})
