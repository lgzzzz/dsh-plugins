/**
 * 5 个联系人工具：注册顺序与门控（12 个工具统一受 email 技能控制）、
 * JSON Schema 形状、参数校验、调用注入的 ContactOperations 与返回形状、错误传播。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { createFakeHost, fakeAgent } from './qa-fake-host.mjs'
import { createFakeContacts, createFakeMail, sampleContact } from './qa/fake-mail.mjs'
import {
  EMAIL_SKILL_MARKER,
  EMAIL_TOOL_NAMES,
  MAX_BATCH_ITEMS,
  MAX_CONTACT_PAGE_SIZE,
  SKILL_NAME,
} from '../src/protocol.ts'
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

  const viaModel = fakeAgent()
  host.emit(
    'tools/result',
    { name: 'skill', arguments: { name: SKILL_NAME }, agent: viaModel },
    { isError: false, content: [{ type: 'text', text: `<skill_content name="email">${EMAIL_SKILL_MARKER}</skill_content>` }] },
  )
  assert.equal(host.visible(viaModel).size, 12, '模型 skill 成功加载也解锁联系人工具')
  assert.equal(host.visible(fresh).size, 0, '其它 Agent 仍不可见')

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
    if (CONTACT_WRITE.has(name)) {
      assert.ok(definition.description.includes('不需要宿主审批'), `${name} 描述应说明不需要宿主审批`)
      assert.ok(!definition.description.includes('宿主会要求用户审批'), `${name} 不应声称会要求审批`)
    }
    const schema = definition.output.schema
    assert.ok(Array.isArray(schema.oneOf) && schema.oneOf.length === 2, `${name} 输出应为 oneOf 单条/批量`)
    const [singleSchema, batchSchema] = schema.oneOf
    assert.equal(singleSchema.type, 'object', `${name} 单条输出应为 object schema`)
    assert.ok(Object.keys(singleSchema.properties ?? {}).length > 0, `${name} 单条输出 schema 应有 properties`)
    assert.ok(Array.isArray(singleSchema.required) && singleSchema.required.length > 0, `${name} 单条输出 schema 应有 required`)
    assert.equal(batchSchema.type, 'object')
    assert.deepEqual(batchSchema.required, ['total', 'succeeded', 'failed', 'results'])
    assert.deepEqual(batchSchema.properties.results.items.required, ['index', 'ok'])
    const rendered = definition.output.render({}, { ok: true })
    assert.equal(rendered[0].type, 'text')
    assert.deepEqual(JSON.parse(rendered[0].text), { ok: true })
  }

  const list = definitions.get('email_list_contacts').parameters
  assert.equal(list.required, undefined)
  assert.deepEqual(Object.keys(list.properties).sort(), ['items', 'limit', 'offset', 'query'])
  assert.equal(list.properties.items.type, 'array')
  assert.equal(list.properties.items.items.type, 'object')
  assert.equal(list.properties.items.items.additionalProperties, false)
  assert.equal(list.properties.items.items.required, undefined)
  assert.deepEqual(Object.keys(list.properties.items.items.properties).sort(), ['limit', 'offset', 'query'])

  const get = definitions.get('email_get_contact').parameters
  assert.equal(get.required, undefined)
  assert.deepEqual(Object.keys(get.properties).sort(), ['id', 'items'])
  assert.deepEqual(get.properties.items.items.required, ['id'])
  assert.deepEqual(Object.keys(get.properties.items.items.properties), ['id'])

  const create = definitions.get('email_create_contact').parameters
  assert.equal(create.required, undefined)
  assert.deepEqual(Object.keys(create.properties).sort(), [
    'birthday', 'company', 'emails', 'firstName', 'items', 'lastName', 'name', 'note', 'phones', 'title',
  ])
  assert.equal(create.properties.emails.type, 'array')
  assert.equal(create.properties.emails.items.type, 'string')
  assert.deepEqual(create.properties.items.items.required, ['name'])

  const update = definitions.get('email_update_contact').parameters
  assert.equal(update.required, undefined)
  assert.deepEqual(Object.keys(update.properties).sort(), [
    'birthday', 'company', 'emails', 'etag', 'firstName', 'id', 'items', 'lastName', 'name', 'note', 'phones', 'title',
  ])
  assert.deepEqual(update.properties.items.items.required, ['id'])

  const del = definitions.get('email_delete_contact').parameters
  assert.equal(del.required, undefined)
  assert.deepEqual(Object.keys(del.properties).sort(), ['etag', 'id', 'items'])
  assert.deepEqual(del.properties.items.items.required, ['id'])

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

/* ------------------------------------------------------------- 批量处理 */

const OTHER_CONTACT_ID = Buffer.from('22222222-2222-4222-8222-222222222222.vcf', 'utf8').toString('base64url')

test('email_list_contacts 批量查询：逐项校验/分页归一，部分失败不丢失其它项', async () => {
  const { contacts, definitions, run } = setup()
  const result = await run('email_list_contacts', {
    items: [
      {},
      { query: ' 张 ', limit: 5, offset: 10 },
      { limit: MAX_CONTACT_PAGE_SIZE + 1 },
      'bad',
    ],
  })
  assert.equal(result.total, 4)
  assert.equal(result.succeeded, 2)
  assert.equal(result.failed, 2)
  assert.deepEqual(result.results.map(entry => [entry.index, entry.ok]), [
    [0, true], [1, true], [2, false], [3, false],
  ])
  assert.equal(result.results[0].value.contacts[0].id, 'contact-1')
  assert.equal(result.results[2].error.code, 'INVALID_INPUT')
  assert.match(result.results[2].error.message, /limit/)
  assert.equal(result.results[3].error.code, 'INVALID_INPUT')
  assert.match(result.results[3].error.message, /items\[3\]/)
  assert.equal(contacts.callsOf('listContacts').length, 2)
  const calls = contacts.callsOf('listContacts')
  assert.deepEqual(calls[0].args[0], { limit: 100, offset: 0 })
  assert.deepEqual(calls[1].args[0], { limit: 5, offset: 10, query: '张' })
  assert.deepEqual(validateJsonSchemaValue(definitions.get('email_list_contacts').output.schema, result, 'value'), [])

  for (const bad of [
    { items: [] },
    { items: 'x' },
    { items: null },
    { query: '张', items: [{}] },
    { items: Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => ({})) },
  ]) {
    await rejectsWithCode(run('email_list_contacts', bad), 'INVALID_INPUT', /items/)
  }
  assert.equal(contacts.callsOf('listContacts').length, 2, '非法批量入参不应调用服务')
})

test('email_get_contact 批量：合法项读取、非法 id 与空项逐项报错', async () => {
  const { contacts, definitions, run } = setup()
  const result = await run('email_get_contact', {
    items: [
      { id: CONTACT_ID },
      { id: 'bad!' },
      { id: OTHER_CONTACT_ID },
      null,
    ],
  })
  assert.equal(result.total, 4)
  assert.equal(result.succeeded, 2)
  assert.equal(result.failed, 2)
  assert.equal(result.results[0].value.id, CONTACT_ID)
  assert.equal(result.results[2].value.id, OTHER_CONTACT_ID)
  assert.equal(result.results[1].error.code, 'INVALID_INPUT')
  assert.equal(result.results[3].error.code, 'INVALID_INPUT')
  assert.match(result.results[3].error.message, /items\[3\]/)
  const calls = contacts.callsOf('getContact')
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].args[0], CONTACT_ID)
  assert.deepEqual(calls[1].args[0], OTHER_CONTACT_ID)
  assert.deepEqual(validateJsonSchemaValue(definitions.get('email_get_contact').output.schema, result, 'value'), [])
  await rejectsWithCode(run('email_get_contact', { id: CONTACT_ID, items: [{ id: CONTACT_ID }] }), 'INVALID_INPUT', /items/)
})

test('email_create_contact 批量：逐项校验/归一，部分失败带错误信息', async () => {
  const { contacts, definitions, run } = setup()
  const result = await run('email_create_contact', {
    items: [
      { name: ' 李四 ', emails: ['a@example.com'], company: ' 示例 ' },
      { name: '' },
      { name: '王五' },
      { name: 'X', emails: ['bad email'] },
    ],
  })
  assert.equal(result.total, 4)
  assert.equal(result.succeeded, 2)
  assert.equal(result.failed, 2)
  assert.equal(result.results[0].value.id, 'contact-new')
  assert.equal(result.results[0].value.name, '李四')
  assert.equal(result.results[0].value.emails[0], 'a@example.com')
  assert.equal(result.results[1].error.code, 'INVALID_INPUT')
  assert.match(result.results[1].error.message, /name/)
  assert.equal(result.results[2].value.name, '王五')
  assert.equal(result.results[3].error.code, 'INVALID_INPUT')
  const calls = contacts.callsOf('createContact')
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].args[0], { name: '李四', emails: ['a@example.com'], company: '示例' })
  assert.deepEqual(calls[1].args[0], { name: '王五' })
  assert.deepEqual(validateJsonSchemaValue(definitions.get('email_create_contact').output.schema, result, 'value'), [])
})

test('email_update_contact 批量：部分更新逐项执行，name 为空/非法项失败不影响其它项', async () => {
  const { contacts, definitions, run } = setup()
  const result = await run('email_update_contact', {
    items: [
      { id: CONTACT_ID, name: '新名字', company: '' },
      { id: CONTACT_ID, name: '   ' },
      { id: CONTACT_ID, title: '新职位' },
      { id: 'bad!', title: 'X' },
    ],
  })
  assert.equal(result.total, 4)
  assert.equal(result.succeeded, 2)
  assert.equal(result.failed, 2)
  assert.equal(result.results[0].value.name, '新名字')
  assert.equal(result.results[1].error.code, 'INVALID_INPUT')
  assert.match(result.results[1].error.message, /name/)
  assert.equal(result.results[2].value.title, '新职位')
  assert.equal(result.results[3].error.code, 'INVALID_INPUT')
  const calls = contacts.callsOf('updateContact')
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].args[0], { id: CONTACT_ID, name: '新名字', company: '' })
  assert.deepEqual(calls[1].args[0], { id: CONTACT_ID, title: '新职位' })
  assert.deepEqual(validateJsonSchemaValue(definitions.get('email_update_contact').output.schema, result, 'value'), [])
})

test('email_delete_contact 批量：逐项删除，服务端错误按项记录并继续后续项', async () => {
  const { contacts, definitions, run } = setup({
    deleteContact: (input) => {
      if (input.id === OTHER_CONTACT_ID) throw new EmailError('CONTACT_NOT_FOUND', '找不到该联系人', 404)
      return { id: input.id }
    },
  })
  const result = await run('email_delete_contact', {
    items: [
      { id: CONTACT_ID },
      { id: OTHER_CONTACT_ID },
      { id: 'bad!' },
      { id: CONTACT_ID, etag: '"etag-1"' },
    ],
  })
  assert.equal(result.total, 4)
  assert.equal(result.succeeded, 2)
  assert.equal(result.failed, 2)
  assert.deepEqual(result.results[0].value, { id: CONTACT_ID })
  assert.equal(result.results[1].error.code, 'CONTACT_NOT_FOUND')
  assert.equal(result.results[1].error.message, '找不到该联系人')
  assert.equal(result.results[2].error.code, 'INVALID_INPUT')
  assert.deepEqual(result.results[3].value, { id: CONTACT_ID })
  const calls = contacts.callsOf('deleteContact')
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0].args[0], { id: CONTACT_ID })
  assert.deepEqual(calls[1].args[0], { id: OTHER_CONTACT_ID })
  assert.deepEqual(calls[2].args[0], { id: CONTACT_ID, etag: '"etag-1"' })
  assert.deepEqual(validateJsonSchemaValue(definitions.get('email_delete_contact').output.schema, result, 'value'), [])
  await rejectsWithCode(
    run('email_delete_contact', { items: Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => ({ id: CONTACT_ID })) }),
    'INVALID_INPUT',
    /items/,
  )
})

test('联系人批量调用被取消时停止并抛出取消错误，不把未执行项记为失败', async () => {
  const controller = new AbortController()
  const { contacts, run } = setup({
    getContact: (id) => {
      controller.abort()
      return sampleContact({ id })
    },
  })
  await assert.rejects(
    run('email_get_contact', { items: [{ id: CONTACT_ID }, { id: OTHER_CONTACT_ID }] }, { signal: controller.signal }),
    error => error?.name === 'AbortError',
  )
  assert.equal(contacts.callsOf('getContact').length, 1)
})

test('联系人工具单条与批量返回都通过 output.schema 校验', async () => {
  const { definitions, run } = setup()
  const cases = {
    email_list_contacts: [{}, { items: [{}, { query: '张' }] }],
    email_get_contact: [{ id: CONTACT_ID }, { items: [{ id: CONTACT_ID }, { id: 'bad!' }] }],
    email_create_contact: [{ name: '李四' }, { items: [{ name: '李四' }, { name: '' }] }],
    email_update_contact: [{ id: CONTACT_ID, title: 'X' }, { items: [{ id: CONTACT_ID, title: 'X' }] }],
    email_delete_contact: [{ id: CONTACT_ID }, { items: [{ id: CONTACT_ID }] }],
  }
  for (const [name, [singleArgs, batchArgs]] of Object.entries(cases)) {
    const schema = definitions.get(name).output.schema
    assert.deepEqual(validateJsonSchemaValue(schema, await run(name, singleArgs), 'value'), [], `${name} 单条输出`)
    assert.deepEqual(validateJsonSchemaValue(schema, await run(name, batchArgs), 'value'), [], `${name} 批量输出`)
  }
})

test('联系人工具不进入审批：pre-execute 对 5 个联系人工具直接放行', async () => {
  const { host } = setup()
  const listeners = [...(host.listeners.get('tools/pre-execute') ?? [])]
  assert.equal(listeners.length, 1)
  let nextCalls = 0
  const next = async () => {
    nextCalls += 1
    return { kind: 'allow' }
  }
  for (const name of [...CONTACT_READ, ...CONTACT_WRITE]) {
    for (const args of [{}, { items: [{ name: 'X', id: CONTACT_ID }] }]) {
      const decision = await listeners[0]({ name, arguments: args }, next)
      assert.deepEqual(decision, { kind: 'allow' }, name)
    }
  }
  assert.equal(nextCalls, 10)
})
