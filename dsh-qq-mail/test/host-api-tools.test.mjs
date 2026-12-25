/**
 * 12 个工具（7 邮件 + 5 联系人）的逻辑：参数校验、结果整形、两步回复、发送的两种路径、共享服务实例。
 * 全部用假的 MailOperations 驱动，不连接真实 QQ 或 DSH。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EMAIL_APPROVAL_PROMPTS,
  EMAIL_APPROVAL_TOOLS,
  EMAIL_TOOL_DESCRIPTIONS,
  installEmailTools,
} from '../src/host/tools.ts'
import { CONTACT_READ_TIMEOUT_MS, CONTACT_WRITE_TIMEOUT_MS } from '../src/host/contact-tools.ts'
import { EmailError } from '../src/host/errors.ts'
import { createFakeContacts } from './qa/fake-mail.mjs'
import {
  EMAIL_TOOL_NAMES,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_BATCH_ITEMS,
  MAX_PAGE_SIZE,
  MAX_TOTAL_ATTACHMENT_BYTES,
  TOOL_BODY_CHAR_LIMIT,
} from '../src/protocol.ts'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'

/* ------------------------------------------------------------- 替身与夹具 */

function createFakeHost() {
  const listeners = new Map()
  const tools = new Map()
  const included = []
  const skills = []
  const agents = new Map()
  agents.list = () => [...agents.values()]
  const services = new Map()
  const ctx = {
    on(name, listener) {
      if (!listeners.has(name)) listeners.set(name, new Set())
      listeners.get(name).add(listener)
      return () => listeners.get(name)?.delete(listener)
    },
    get(name) {
      if (name === 'agents') return agents
      return services.get(name)
    },
    tools: {
      register() { throw new Error('本插件不应直接向 ctx.tools 注册工具') },
      include(registry) {
        included.push(registry)
        for (const definition of registry.getAll()) tools.set(definition.name, definition)
        return () => {
          for (const definition of registry.getAll()) tools.delete(definition.name)
          const index = included.indexOf(registry)
          if (index !== -1) included.splice(index, 1)
        }
      },
    },
    skills: {
      register() { return () => {} },
    },
  }
  return { ctx, tools, included, skills, listeners, services }
}

const accountSummary = {
  configured: true,
  address: 'me@qq.com',
  displayName: '我',
  authCodeSet: true,
  source: 'credentials',
  imapHost: 'imap.qq.com',
  imapPort: 993,
  smtpHost: 'smtp.qq.com',
  smtpPort: 465,
}

const folders = [
  { path: 'INBOX', name: 'INBOX', role: 'inbox', delimiter: '/', unread: 1, total: 2 },
  { path: 'Drafts', name: 'Drafts', role: 'drafts', delimiter: '/', unread: 0, total: 1 },
  { path: 'Sent Messages', name: 'Sent Messages', role: 'sent', delimiter: '/', unread: 0, total: 5 },
]

const summary = {
  uid: 101,
  folder: 'INBOX',
  subject: '测试主题',
  from: [{ name: '发件人', address: 'from@qq.com' }],
  to: [{ name: '', address: 'me@qq.com' }],
  date: '2026-12-15T01:02:03.000Z',
  seen: false,
  flagged: false,
  answered: false,
  hasAttachments: true,
  size: 1234,
}

const detail = {
  ...summary,
  cc: [{ name: '抄送人', address: 'cc@qq.com' }],
  bcc: [],
  replyTo: [],
  messageId: '<m1@qq.com>',
  inReplyTo: null,
  references: [],
  text: '正文正文',
  html: '<p>正文正文</p>',
  attachments: [
    { index: 0, filename: '报告.pdf', contentType: 'application/pdf', size: 100, inline: false },
    { index: 1, filename: 'logo.png', contentType: 'image/png', size: 50, inline: true },
    { index: 2, filename: 'a.txt', contentType: 'text/plain', size: 10, inline: false },
  ],
}

const listResult = {
  folder: 'INBOX',
  total: 2,
  matched: 1,
  offset: 0,
  limit: 25,
  messages: [summary],
}

const draftContent = {
  draftUid: 7,
  folder: 'Drafts',
  to: 'rcpt@qq.com',
  cc: 'cc@qq.com',
  subject: '草稿主题',
  text: '草稿正文',
  attachments: [{ filename: 'a.txt', contentType: 'text/plain', dataBase64: 'aGVsbG8=' }],
  inReplyTo: '<m1@qq.com>',
  references: ['<m1@qq.com>'],
}

const prepared = {
  to: 'sender@qq.com',
  cc: 'cc@qq.com',
  bcc: '',
  subject: 'Re: 原主题',
  text: '引用原文\n> 内容',
  inReplyTo: '<m1@qq.com>',
  references: ['<m0@qq.com>', '<m1@qq.com>'],
  source: { folder: 'INBOX', uid: 101, messageId: '<m1@qq.com>' },
}

const sendResult = {
  messageId: '<new@qq.com>',
  accepted: ['a@qq.com'],
  rejected: [],
  response: '250 OK',
  savedToSent: true,
  sentFolder: 'Sent Messages',
  draftDeleted: true,
  warnings: [],
}

function createFakeService(overrides = {}) {
  const calls = []
  const record = (name, args) => {
    calls.push({ name, args })
  }
  const base = {
    async accountSummary(...args) { record('accountSummary', args); return accountSummary },
    async saveAccount(...args) { record('saveAccount', args); return accountSummary },
    async clearAccount(...args) { record('clearAccount', args); return accountSummary },
    async testConnection(...args) {
      record('testConnection', args)
      return { ok: true, imap: { ok: true, message: 'ok' }, smtp: { ok: true, message: 'ok' } }
    },
    async listFolders(...args) { record('listFolders', args); return folders },
    async listMessages(...args) { record('listMessages', args); return listResult },
    async readMessage(...args) { record('readMessage', args); return detail },
    async readAttachment(...args) {
      record('readAttachment', args)
      return { filename: 'a.txt', contentType: 'text/plain', content: Buffer.from('x') }
    },
    async readDraft(...args) { record('readDraft', args); return draftContent },
    async prepareReply(...args) { record('prepareReply', args); return prepared },
    async createReplyDraft(...args) {
      record('createReplyDraft', args)
      return { uid: 1, folder: 'Drafts', replacedUid: null, warnings: [] }
    },
    async saveDraft(...args) {
      record('saveDraft', args)
      const input = args[0] ?? {}
      return { uid: 20, folder: 'Drafts', replacedUid: input.draftUid ?? null, warnings: [] }
    },
    async send(...args) { record('send', args); return sendResult },
    async updateMessage(...args) {
      record('updateMessage', args)
      const input = args[0]
      return {
        action: input.action,
        folder: input.action === 'move' && input.targetFolder !== undefined ? input.targetFolder : input.folder,
        uid: input.uid,
        movedTo: input.action === 'move' ? input.targetFolder ?? null : null,
        deleted: input.action === 'delete',
      }
    },
    async close(...args) { record('close', args) },
  }
  const service = { ...base }
  for (const [name, fn] of Object.entries(overrides)) {
    service[name] = async (...args) => {
      record(name, args)
      return fn(...args)
    }
  }
  return { service, calls }
}

function load(service, contacts = createFakeContacts()) {
  const host = createFakeHost()
  installEmailTools(host.ctx, service, contacts)
  // 单元测试用 resume/fork header 解锁门控；模型 skill 加载与用户 /email 路径由门控测试覆盖。
  const agent = {
    id: 'tools-test-agent',
    session: {
      id: 'tools-test-agent',
      requestHeader: () => ({
        config: {},
        tools: [{ name: 'email_list_folders', description: '', parameters: {} }],
      }),
    },
  }
  const call = (name, args) => {
    const definition = host.tools.get(name)
    assert.ok(definition !== undefined, `缺少工具 ${name}`)
    return definition.execute(args, { signal: new AbortController().signal, agent })
  }
  return { host, call, agent, contacts, registry: host.included[0] ?? host.registry }
}

const isInvalid = (pattern) => (error) => {
  assert.ok(error instanceof EmailError, `应是 EmailError，得到 ${error?.name}`)
  assert.equal(error.code, 'INVALID_INPUT')
  if (pattern !== undefined) assert.match(error.message, pattern)
  return true
}

/* ------------------------------------------------------------- 定义与 schema */

test('12 个工具按 EMAIL_TOOL_NAMES 顺序注册，schema / 描述 / 超时 / 并发标记正确', () => {
  const { service } = createFakeService()
  const { host, registry } = load(service)
  assert.deepEqual(registry.getAll().map(definition => definition.name), [...EMAIL_TOOL_NAMES])

  const readOnly = new Set(['email_list_folders', 'email_list_messages', 'email_read_message', 'email_list_contacts', 'email_get_contact'])
  const contactTools = new Set(['email_list_contacts', 'email_get_contact', 'email_create_contact', 'email_update_contact', 'email_delete_contact'])
  for (const definition of registry.getAll()) {
    assert.equal(definition.description, EMAIL_TOOL_DESCRIPTIONS[definition.name])
    assert.deepEqual(definition.parameters.type, 'object')
    assert.equal(definition.parameters.additionalProperties, false)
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
    const schema = definition.output.schema
    assert.ok(schema !== undefined && typeof schema === 'object', `${definition.name} 应有输出 schema`)
    if (definition.name === 'email_list_folders') {
      assert.equal(schema.type, 'array')
      assert.equal(schema.items.type, 'object')
      assert.ok(Array.isArray(schema.items.required) && schema.items.required.length > 0)
      assert.ok(Object.keys(schema.items.properties ?? {}).length > 0)
    } else {
      assert.ok(Array.isArray(schema.oneOf) && schema.oneOf.length === 2, `${definition.name} 输出 schema 应为 oneOf 单条/批量`)
      const [singleSchema, batchSchema] = schema.oneOf
      assert.equal(singleSchema.type, 'object', `${definition.name} 单条输出应为 object schema`)
      assert.ok(Object.keys(singleSchema.properties ?? {}).length > 0, `${definition.name} 单条输出 schema 应有 properties`)
      assert.ok(Array.isArray(singleSchema.required) && singleSchema.required.length > 0, `${definition.name} 单条输出 schema 应有 required`)
      assert.equal(batchSchema.type, 'object', `${definition.name} 批量输出应为 object schema`)
      assert.deepEqual(batchSchema.required, ['total', 'succeeded', 'failed', 'results'])
      assert.equal(batchSchema.additionalProperties, false)
      assert.deepEqual(batchSchema.properties.results.items.required, ['index', 'ok'])
      assert.ok(batchSchema.properties.results.items.properties.value !== undefined, `${definition.name} 批量项应带 value schema`)
      assert.deepEqual(batchSchema.properties.results.items.properties.error.required, ['code', 'message'])
    }
    const rendered = definition.output.render({}, { ok: true })
    assert.equal(rendered[0].type, 'text')
    assert.deepEqual(JSON.parse(rendered[0].text), { ok: true })
  }

  const get = name => host.tools.get(name)
  assert.deepEqual(Object.keys(get('email_list_folders').parameters.properties), [])

  const assertBatchInput = (name, singleKeys, requiredItemKeys) => {
    const parameters = get(name).parameters
    assert.equal(parameters.required, undefined, `${name} 支持批量时不能在顶层声明 required`)
    assert.deepEqual(Object.keys(parameters.properties).sort(), [...singleKeys, 'items'].sort())
    const items = parameters.properties.items
    assert.equal(items.type, 'array', `${name} items 应为数组`)
    assert.equal(items.items.type, 'object')
    assert.equal(items.items.additionalProperties, false)
    assert.deepEqual(Object.keys(items.items.properties).sort(), [...singleKeys].sort())
    if (requiredItemKeys === undefined) assert.equal(items.items.required, undefined)
    else assert.deepEqual(items.items.required, requiredItemKeys)
  }

  const listMessages = get('email_list_messages').parameters
  assertBatchInput('email_list_messages', ['folder', 'limit', 'offset', 'query', 'unreadOnly'])

  const readMessage = get('email_read_message').parameters
  assertBatchInput('email_read_message', ['folder', 'uid'], ['folder', 'uid'])

  const compose = get('email_compose').parameters
  assertBatchInput('email_compose', ['attachments', 'bcc', 'cc', 'draftUid', 'subject', 'text', 'to'], ['to'])
  assert.equal(compose.properties.attachments.items.additionalProperties, false)
  assert.deepEqual(compose.properties.attachments.items.required, ['filename', 'dataBase64'])

  const reply = get('email_reply').parameters
  assert.deepEqual(reply.properties.mode.enum, ['reply', 'replyAll', 'forward'])
  assertBatchInput(
    'email_reply',
    ['attachments', 'bcc', 'cc', 'draftUid', 'folder', 'mode', 'text', 'to', 'uid'],
    ['folder', 'uid', 'mode'],
  )

  const send = get('email_send').parameters
  assertBatchInput('email_send', ['attachments', 'bcc', 'cc', 'draftUid', 'subject', 'text', 'to'])

  const update = get('email_update_message').parameters
  assert.deepEqual(update.properties.action.enum, ['markRead', 'markUnread', 'flag', 'unflag', 'delete', 'move'])
  assertBatchInput('email_update_message', ['action', 'folder', 'targetFolder', 'uid'], ['folder', 'uid', 'action'])
})

/* ------------------------------------------------------------- list_folders / list_messages */

test('email_list_folders 无参数，调用 listFolders', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)
  const result = await call('email_list_folders', {})
  assert.deepEqual(result, folders)
  assert.deepEqual(calls, [{ name: 'listFolders', args: [] }])
  // 省略参数也可以。
  await call('email_list_folders', undefined)
  assert.equal(calls.length, 2)
})

test('email_list_messages：默认 INBOX/25/0/false，支持 folder/limit/offset/unreadOnly/query', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  const result = await call('email_list_messages', {})
  assert.deepEqual(result, listResult)
  assert.deepEqual(calls[0], {
    name: 'listMessages',
    args: [{ folder: 'INBOX', limit: 25, offset: 0, unreadOnly: false }],
  })

  await call('email_list_messages', {
    folder: 'Sent Messages',
    limit: MAX_PAGE_SIZE,
    offset: 10,
    unreadOnly: true,
    query: '  发票  ',
  })
  assert.deepEqual(calls[1], {
    name: 'listMessages',
    args: [{ folder: 'Sent Messages', limit: MAX_PAGE_SIZE, offset: 10, unreadOnly: true, query: '发票' }],
  })

  // 空 query 与空 folder 走默认值。
  await call('email_list_messages', { folder: '  ', query: '   ', unreadOnly: false })
  assert.deepEqual(calls[2].args[0], { folder: 'INBOX', limit: 25, offset: 0, unreadOnly: false })
})

test('email_list_messages 校验 limit / offset / unreadOnly / 类型', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  await assert.rejects(call('email_list_messages', { limit: MAX_PAGE_SIZE + 1 }), isInvalid(/limit/))
  await assert.rejects(call('email_list_messages', { limit: 0 }), isInvalid(/limit/))
  await assert.rejects(call('email_list_messages', { limit: 2.5 }), isInvalid(/limit/))
  await assert.rejects(call('email_list_messages', { limit: '10' }), isInvalid(/limit/))
  await assert.rejects(call('email_list_messages', { offset: -1 }), isInvalid(/offset/))
  await assert.rejects(call('email_list_messages', { offset: '3' }), isInvalid(/offset/))
  await assert.rejects(call('email_list_messages', { unreadOnly: 'yes' }), isInvalid(/unreadOnly/))
  await assert.rejects(call('email_list_messages', { folder: 123 }), isInvalid(/folder/))
  await assert.rejects(call('email_list_messages', { query: ['x'] }), isInvalid(/query/))
  await assert.rejects(call('email_list_messages', 'nope'), isInvalid(/对象/))
  assert.equal(calls.length, 0, '参数校验失败不应调用邮件服务')
})

/* ------------------------------------------------------------- read_message */

test('email_read_message：返回详情但不含 html；附件过滤 inline 并保留 index；正文截断信息正确', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  const result = await call('email_read_message', { folder: 'INBOX', uid: 101 })
  assert.deepEqual(calls[0], { name: 'readMessage', args: ['INBOX', 101, { markSeen: false }] }, '读取工具必须真正只读')
  assert.equal('html' in result, false, '工具结果不应包含 HTML')
  assert.equal(result.text, '正文正文')
  assert.equal(result.textTruncated, false)
  assert.equal(result.bodyLength, '正文正文'.length)
  assert.deepEqual(result.attachments, [
    { index: 0, filename: '报告.pdf', contentType: 'application/pdf', size: 100 },
    { index: 2, filename: 'a.txt', contentType: 'text/plain', size: 10 },
  ])
  assert.equal(result.messageId, '<m1@qq.com>')
  assert.equal(result.cc[0].address, 'cc@qq.com')
  assert.equal(result.uid, 101)
  assert.equal(result.seen, false)
})

test('email_read_message：正文超过上限时截断并带 textTruncated/bodyLength', async () => {
  const long = 'x'.repeat(TOOL_BODY_CHAR_LIMIT + 123)
  const { service } = createFakeService({
    readMessage: () => ({ ...detail, text: long }),
  })
  const { call } = load(service)
  const result = await call('email_read_message', { folder: 'INBOX', uid: 101 })
  assert.equal(result.text.length, TOOL_BODY_CHAR_LIMIT)
  assert.equal(result.textTruncated, true)
  assert.equal(result.bodyLength, TOOL_BODY_CHAR_LIMIT + 123)
  assert.equal('html' in result, false)

  const exact = createFakeService({ readMessage: () => ({ ...detail, text: 'y'.repeat(TOOL_BODY_CHAR_LIMIT) }) })
  const exactResult = await load(exact.service).call('email_read_message', { folder: 'INBOX', uid: 101 })
  assert.equal(exactResult.text.length, TOOL_BODY_CHAR_LIMIT)
  assert.equal(exactResult.textTruncated, false)
  assert.equal(exactResult.bodyLength, TOOL_BODY_CHAR_LIMIT)

  const empty = createFakeService({ readMessage: () => ({ ...detail, text: '' }) })
  const emptyResult = await load(empty.service).call('email_read_message', { folder: 'INBOX', uid: 101 })
  assert.equal(emptyResult.text, '')
  assert.equal(emptyResult.textTruncated, false)
  assert.equal(emptyResult.bodyLength, 0)
})

test('email_read_message 参数校验：folder 非空、uid 正整数', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)
  await assert.rejects(call('email_read_message', {}), isInvalid(/folder/))
  await assert.rejects(call('email_read_message', { folder: '', uid: 101 }), isInvalid(/folder/))
  await assert.rejects(call('email_read_message', { folder: 'INBOX' }), isInvalid(/uid/))
  await assert.rejects(call('email_read_message', { folder: 'INBOX', uid: 0 }), isInvalid(/uid/))
  await assert.rejects(call('email_read_message', { folder: 'INBOX', uid: '101' }), isInvalid(/uid/))
  await assert.rejects(call('email_read_message', { folder: 'INBOX', uid: 1.5 }), isInvalid(/uid/))
  assert.equal(calls.length, 0)
})

/* ------------------------------------------------------------- compose / 附件 */

test('email_compose：保存草稿字段齐全，draftUid 用于更新，text 可省略', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)
  const base64 = Buffer.from('hello').toString('base64')

  const result = await call('email_compose', {
    to: 'a@qq.com',
    cc: 'b@qq.com',
    bcc: 'c@qq.com',
    subject: '主题',
    text: '正文',
    attachments: [{ filename: 'a.txt', contentType: 'text/plain', dataBase64: base64 }],
  })
  assert.deepEqual(result, { uid: 20, folder: 'Drafts', replacedUid: null, warnings: [] })
  assert.deepEqual(calls[0], {
    name: 'saveDraft',
    args: [{
      to: 'a@qq.com',
      cc: 'b@qq.com',
      bcc: 'c@qq.com',
      subject: '主题',
      text: '正文',
      attachments: [{ filename: 'a.txt', contentType: 'text/plain', dataBase64: base64 }],
    }],
  })

  const updated = await call('email_compose', { to: 'a@qq.com', text: '改', draftUid: 5 })
  assert.equal(updated.replacedUid, 5)
  assert.equal(calls[1].args[0].draftUid, 5)

  await call('email_compose', { to: 'a@qq.com' })
  assert.deepEqual(calls[2].args[0], { to: 'a@qq.com', text: '' }, '省略 text 时按空正文保存')
})

test('email_compose 参数与附件校验：to 必填、base64 合法、数量与大小上限', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  await assert.rejects(call('email_compose', {}), isInvalid(/to/))
  await assert.rejects(call('email_compose', { to: '   ' }), isInvalid(/to/))
  await assert.rejects(call('email_compose', { to: 'a@qq.com', text: 42 }), isInvalid(/text/))
  await assert.rejects(call('email_compose', { to: 'a@qq.com', draftUid: 0 }), isInvalid(/draftUid/))
  await assert.rejects(call('email_compose', { to: 'a@qq.com', attachments: 'x' }), isInvalid(/attachments/))
  await assert.rejects(
    call('email_compose', { to: 'a@qq.com', attachments: [{ filename: 'a.txt' }] }),
    isInvalid(/dataBase64/),
  )
  await assert.rejects(
    call('email_compose', { to: 'a@qq.com', attachments: [{ filename: 'a.txt', dataBase64: 'data:text/plain;base64,aGk=' }] }),
    isInvalid(/data:/),
  )
  await assert.rejects(
    call('email_compose', { to: 'a@qq.com', attachments: [{ filename: 'a.txt', dataBase64: '!!!!' }] }),
    isInvalid(/base64/),
  )
  await assert.rejects(
    call('email_compose', { to: 'a@qq.com', attachments: [{ filename: '', dataBase64: 'aGk=' }] }),
    isInvalid(/filename/),
  )
  await assert.rejects(
    call('email_compose', { to: 'a@qq.com', attachments: [{ filename: 'a.txt', contentType: null, dataBase64: 'aGk=' }] }),
    isInvalid(/contentType/),
    'contentType:null 应与 HTTP 一致被拒绝',
  )
  assert.equal(calls.length, 0, '参数校验失败不应保存草稿')

  // 空白会被剥掉后再传给服务。
  await call('email_compose', {
    to: 'a@qq.com',
    attachments: [{ filename: 'a.txt', dataBase64: ' aGVs bG8= \n' }],
  })
  assert.equal(calls[0].args[0].attachments[0].dataBase64, 'aGVsbG8=')

  const small = Buffer.from('x').toString('base64')
  const tooMany = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, index) => ({ filename: `${index}.txt`, dataBase64: small }))
  await assert.rejects(call('email_compose', { to: 'a@qq.com', attachments: tooMany }), isInvalid(/最多/))

  const tooBig = { filename: 'big.bin', dataBase64: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString('base64') }
  await assert.rejects(call('email_compose', { to: 'a@qq.com', attachments: [tooBig] }), isInvalid(/单个附件上限/))

  const half = Buffer.alloc(Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES / 2) + 1024).toString('base64')
  await assert.rejects(
    call('email_compose', { to: 'a@qq.com', attachments: [{ filename: 'a.bin', dataBase64: half }, { filename: 'b.bin', dataBase64: half }] }),
    isInvalid(/总大小/),
  )
  assert.equal(calls.length, 1, '只有空白剥离那次成功保存')
})

test('附件统一校验：拒绝 data:/非 4 倍数/非法字符/错误填充；合法 base64 与 contentType 清洗通过', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  const invalidBase64 = [
    ['data:text/plain;base64,aGk=', /data:/],
    ['  data:text/plain;base64,aGk=', /data:/],
    ['aGk', /base64/], // 非 4 倍数
    ['aGk==', /base64/], // 长度非 4 倍数
    ['a===', /base64/], // 错误填充
    ['a=Gk', /base64/], // 填充不在末尾
    ['aGk*', /base64/], // 非法字符
    ['***', /base64/],
    ['aGk=AAA', /base64/],
  ]
  for (const [dataBase64, pattern] of invalidBase64) {
    await assert.rejects(
      call('email_compose', { to: 'a@qq.com', attachments: [{ filename: 'x.txt', dataBase64 }] }),
      isInvalid(pattern),
      dataBase64,
    )
  }
  assert.equal(calls.length, 0, 'base64 非法时不得调用服务')

  await call('email_compose', {
    to: 'a@qq.com',
    attachments: [
      { filename: 'a.txt', contentType: ' text/plain ', dataBase64: 'aGk=' },
      { filename: 'b.txt', dataBase64: 'aGVs bG8=\n' },
      { filename: 'c.txt', contentType: 'text/plain\r\nX-Injected: 1', dataBase64: 'aGk=' },
      { filename: 'd.txt', contentType: 'not a mime type', dataBase64: 'aGk=' },
    ],
  })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args[0].attachments, [
    { filename: 'a.txt', contentType: 'text/plain', dataBase64: 'aGk=' },
    { filename: 'b.txt', dataBase64: 'aGVsbG8=' },
    { filename: 'c.txt', dataBase64: 'aGk=' },
    { filename: 'd.txt', dataBase64: 'aGk=' },
  ], '合法 contentType 去空白保留；控制字符/非法 MIME 与 MailOperations 一样省略')
})

/* ------------------------------------------------------------- reply */

test('email_reply：先 prepareReply 再 saveDraft（用户 text 拼在引用原文前），不调用 createReplyDraft', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  const result = await call('email_reply', { folder: 'INBOX', uid: 101, mode: 'reply', text: '我的回复' })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0], {
    name: 'prepareReply',
    args: [{ folder: 'INBOX', uid: 101, mode: 'reply' }],
  })
  assert.deepEqual(calls[1], {
    name: 'saveDraft',
    args: [{
      to: 'sender@qq.com',
      cc: 'cc@qq.com',
      bcc: '',
      subject: 'Re: 原主题',
      text: '我的回复\n\n引用原文\n> 内容',
      inReplyTo: '<m1@qq.com>',
      references: ['<m0@qq.com>', '<m1@qq.com>'],
    }],
  })
  assert.deepEqual(result, {
    uid: 20,
    folder: 'Drafts',
    replacedUid: null,
    warnings: [],
    to: 'sender@qq.com',
    cc: 'cc@qq.com',
    bcc: '',
    subject: 'Re: 原主题',
    inReplyTo: '<m1@qq.com>',
    references: ['<m0@qq.com>', '<m1@qq.com>'],
  })
  assert.equal(calls.some(entry => entry.name === 'createReplyDraft'), false, '不应只调 createReplyDraft 一步')
})

test('email_reply：空 / 空白 text 直接用引用原文；不产生开头空行', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  await call('email_reply', { folder: 'INBOX', uid: 101, mode: 'forward' })
  assert.equal(calls[1].args[0].text, prepared.text)
  assert.equal(calls[1].args[0].subject, 'Re: 原主题')

  await call('email_reply', { folder: 'INBOX', uid: 101, mode: 'forward', text: '  \n\t ' })
  assert.equal(calls[3].args[0].text, prepared.text)

  await call('email_reply', { folder: 'INBOX', uid: 101, mode: 'reply', text: '好的\n\n' })
  assert.equal(calls[5].args[0].text, `好的\n\n${prepared.text}`)
})

test('email_reply：attachments 与 draftUid 透传给 saveDraft，且返回 replacedUid；校验 mode/uid', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)
  const attachments = [{ filename: '报告.pdf', contentType: 'application/pdf', dataBase64: 'aGVsbG8=' }]

  const result = await call('email_reply', {
    folder: 'INBOX',
    uid: 101,
    mode: 'replyAll',
    text: '收到',
    attachments,
    draftUid: 5,
  })
  assert.deepEqual(calls[0], { name: 'prepareReply', args: [{ folder: 'INBOX', uid: 101, mode: 'replyAll' }] })
  const saved = calls[1].args[0]
  assert.equal(saved.draftUid, 5)
  assert.deepEqual(saved.attachments, attachments)
  assert.equal(result.replacedUid, 5)

  // 附件非法时在调用 prepareReply 之前就失败。
  const before = calls.length
  await assert.rejects(
    call('email_reply', { folder: 'INBOX', uid: 101, mode: 'reply', attachments: [{ filename: 'a.txt', dataBase64: 'data:x' }] }),
    isInvalid(/data:/),
  )
  assert.equal(calls.length, before)

  await assert.rejects(call('email_reply', { folder: 'INBOX', uid: 101 }), isInvalid(/mode/))
  await assert.rejects(call('email_reply', { folder: 'INBOX', uid: 101, mode: 'all' }), isInvalid(/mode/))
  await assert.rejects(call('email_reply', { folder: 'INBOX', mode: 'reply' }), isInvalid(/uid/))
  await assert.rejects(call('email_reply', { uid: 101, mode: 'reply' }), isInvalid(/folder/))
  assert.equal(calls.length, before, '只有 mode=replyAll 那次成功，失败的校验不调用邮件服务')
})

test('email_reply(forward) 可指定 to/cc/bcc，随后 email_send({draftUid}) 使用该草稿收件人发送', async () => {
  const drafts = new Map()
  let nextDraftUid = 60
  const { service, calls } = createFakeService({
    prepareReply: (input) => ({
      to: '',
      cc: '',
      bcc: '',
      subject: 'Fwd: 原主题',
      text: '引用原文\n> 内容',
      inReplyTo: null,
      references: [],
      source: { folder: input.folder, uid: input.uid, messageId: '<m1@qq.com>' },
    }),
    saveDraft: (input) => {
      const uid = nextDraftUid++
      drafts.set(uid, { ...input, draftUid: uid, folder: 'Drafts', attachments: input.attachments ?? [] })
      return { uid, folder: 'Drafts', replacedUid: null, warnings: [] }
    },
    readDraft: (folder, uid) => {
      const draft = drafts.get(uid)
      assert.ok(draft !== undefined, '应能读回刚保存的草稿')
      return { ...draft, folder }
    },
  })
  const { call } = load(service)

  const forwarded = await call('email_reply', {
    folder: 'INBOX',
    uid: 101,
    mode: 'forward',
    to: 'target@qq.com',
    cc: 'cc@qq.com',
    bcc: 'bcc@qq.com',
    text: '请转阅',
  })
  assert.equal(forwarded.to, 'target@qq.com')
  assert.equal(forwarded.cc, 'cc@qq.com')
  assert.equal(forwarded.bcc, 'bcc@qq.com')
  const saved = calls.find((entry) => entry.name === 'saveDraft').args[0]
  assert.equal(saved.to, 'target@qq.com')
  assert.equal(saved.cc, 'cc@qq.com')
  assert.equal(saved.bcc, 'bcc@qq.com')

  const sent = await call('email_send', { draftUid: forwarded.uid })
  const sendCall = calls.find((entry) => entry.name === 'send')
  assert.equal(sendCall.args[0].to, 'target@qq.com')
  assert.equal(sendCall.args[0].cc, 'cc@qq.com')
  assert.equal(sendCall.args[0].bcc, 'bcc@qq.com')
  assert.equal(sendCall.args[0].draftUid, forwarded.uid)
  assert.equal(sent.messageId, sendResult.messageId)
})

/* ------------------------------------------------------------- send */

test('email_send：直接发送字段；带 draftUid 时仍用传入字段并交给 service 删除草稿', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  const result = await call('email_send', { to: 'a@qq.com', subject: 'Hi', text: 'Body' })
  assert.deepEqual(result, sendResult)
  assert.deepEqual(calls[0], {
    name: 'send',
    args: [{ to: 'a@qq.com', subject: 'Hi', text: 'Body' }],
  })

  await call('email_send', { to: 'a@qq.com', text: 'Body', draftUid: 3 })
  assert.deepEqual(calls[1], {
    name: 'send',
    args: [{ to: 'a@qq.com', text: 'Body', draftUid: 3 }],
  })
  assert.equal(calls.length, 2, '传入 to/text 时不应读取草稿')

  await call('email_send', { to: 'a@qq.com', text: '' })
  assert.deepEqual(calls[2].args[0], { to: 'a@qq.com', text: '' }, '空正文允许传给服务判断')
})

test('email_send：只给 draftUid 时读取草稿内容再发送，草稿不存在抛 NOT_FOUND', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  const result = await call('email_send', { draftUid: 7 })
  assert.deepEqual(result, sendResult)
  assert.deepEqual(calls.map(entry => entry.name), ['listFolders', 'readDraft', 'send'])
  assert.deepEqual(calls[1], { name: 'readDraft', args: ['Drafts', 7] })
  assert.deepEqual(calls[2].args[0], {
    to: 'rcpt@qq.com',
    cc: 'cc@qq.com',
    subject: '草稿主题',
    text: '草稿正文',
    attachments: draftContent.attachments,
    inReplyTo: '<m1@qq.com>',
    references: ['<m1@qq.com>'],
    draftUid: 7,
  })

  // 显式覆盖 subject / attachments。
  await call('email_send', { draftUid: 7, subject: '新主题', attachments: [] })
  assert.equal(calls[5].args[0].subject, '新主题')
  assert.deepEqual(calls[5].args[0].attachments, [])
  assert.equal(calls[5].args[0].to, 'rcpt@qq.com')

  // 草稿箱缺失。
  const noDrafts = createFakeService({ listFolders: () => [folders[0]] })
  await assert.rejects(
    load(noDrafts.service).call('email_send', { draftUid: 7 }),
    error => error instanceof EmailError && error.code === 'FOLDER_NOT_FOUND',
  )
  assert.deepEqual(noDrafts.calls.map(entry => entry.name), ['listFolders'])

  // 草稿已不存在：NOT_FOUND 原样冒出来，不静默发送空邮件。
  const missing = createFakeService({
    readDraft: () => {
      throw new EmailError('NOT_FOUND', '找不到这封草稿')
    },
  })
  await assert.rejects(
    load(missing.service).call('email_send', { draftUid: 7 }),
    error => error instanceof EmailError && error.code === 'NOT_FOUND' && error.message === '找不到这封草稿',
  )
  assert.deepEqual(missing.calls.map(entry => entry.name), ['listFolders', 'readDraft'])

  // 草稿的 to 为空但抄送里有收件人：允许发送。
  const ccOnly = createFakeService({ readDraft: () => ({ ...draftContent, to: '   ', cc: 'cc@qq.com' }) })
  await load(ccOnly.service).call('email_send', { draftUid: 7 })
  assert.equal(ccOnly.calls.at(-1).name, 'send')
  assert.equal(ccOnly.calls.at(-1).args[0].to, '   ')
  assert.equal(ccOnly.calls.at(-1).args[0].cc, 'cc@qq.com')

  // 草稿的收件人 / 抄送 / 密送全为空。
  const emptyTo = createFakeService({ readDraft: () => ({ ...draftContent, to: '   ', cc: '', bcc: '' }) })
  await assert.rejects(
    load(emptyTo.service).call('email_send', { draftUid: 7 }),
    isInvalid(/收件人/),
  )
  assert.deepEqual(emptyTo.calls.map(entry => entry.name), ['listFolders', 'readDraft'])
})

test('email_send 参数校验：直接发送需要 to 与 text；draftUid 单独使用时不接受只给其一', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  await assert.rejects(call('email_send', {}), isInvalid(/to/))
  await assert.rejects(call('email_send', { text: 'x' }), isInvalid(/to/))
  await assert.rejects(call('email_send', { to: 'a@qq.com' }), isInvalid(/text/))
  await assert.rejects(call('email_send', { draftUid: 7, text: 'x' }), isInvalid(/to/))
  await assert.rejects(call('email_send', { draftUid: 7, to: 'a@qq.com' }), isInvalid(/text/))
  await assert.rejects(call('email_send', { draftUid: 0, to: 'a@qq.com', text: 'x' }), isInvalid(/draftUid/))
  await assert.rejects(call('email_send', { to: 'a@qq.com', text: 'x', attachments: [{ filename: 'a.txt', dataBase64: '!!!' }] }), isInvalid(/base64/))
  assert.equal(calls.length, 0)
})

/* ------------------------------------------------------------- update_message */

test('email_update_message：6 个动作；move 需要 targetFolder；非 move 忽略 targetFolder', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  for (const action of ['markRead', 'markUnread', 'flag', 'unflag', 'delete']) {
    const result = await call('email_update_message', { folder: 'INBOX', uid: 101, action })
    const input = calls.at(-1).args[0]
    assert.deepEqual(input, { folder: 'INBOX', uid: 101, action })
    assert.equal(result.action, action)
    assert.equal(result.uid, 101)
  }

  const moved = await call('email_update_message', { folder: 'INBOX', uid: 101, action: 'move', targetFolder: 'Archive' })
  assert.deepEqual(calls.at(-1).args[0], { folder: 'INBOX', uid: 101, action: 'move', targetFolder: 'Archive' })
  assert.equal(moved.movedTo, 'Archive')

  await call('email_update_message', { folder: 'INBOX', uid: 101, action: 'markRead', targetFolder: 'Archive' })
  assert.equal('targetFolder' in calls.at(-1).args[0], false, '非 move 不传 targetFolder')

  const before = calls.length
  await assert.rejects(call('email_update_message', { folder: 'INBOX', uid: 101, action: 'move' }), isInvalid(/targetFolder/))
  await assert.rejects(call('email_update_message', { folder: 'INBOX', uid: 101, action: 'move', targetFolder: '  ' }), isInvalid(/targetFolder/))
  await assert.rejects(call('email_update_message', { folder: 'INBOX', uid: 101, action: 'archive' }), isInvalid(/action/))
  await assert.rejects(call('email_update_message', { folder: 'INBOX', uid: 101 }), isInvalid(/action/))
  await assert.rejects(call('email_update_message', { folder: 'INBOX', action: 'flag' }), isInvalid(/uid/))
  await assert.rejects(call('email_update_message', { uid: 101, action: 'flag' }), isInvalid(/folder/))
  assert.equal(calls.length, before)
})

/* ------------------------------------------------------------- 共享实现与错误 */

test('7 个工具都调用同一个 MailOperations 实例，错误原样传播', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)

  await call('email_list_folders', {})
  await call('email_list_messages', {})
  await call('email_read_message', { folder: 'INBOX', uid: 101 })
  await call('email_reply', { folder: 'INBOX', uid: 101, mode: 'reply', text: 'hi' })
  await call('email_compose', { to: 'a@qq.com', text: 'hi' })
  await call('email_send', { to: 'a@qq.com', text: 'hi' })
  await call('email_update_message', { folder: 'INBOX', uid: 101, action: 'markRead' })

  assert.deepEqual(
    calls.map(entry => entry.name),
    ['listFolders', 'listMessages', 'readMessage', 'prepareReply', 'saveDraft', 'saveDraft', 'send', 'updateMessage'],
    '每次工具调用都落在同一个假 MailOperations 实例上',
  )

  const failing = createFakeService({
    listFolders: () => {
      throw new EmailError('NOT_CONFIGURED', '尚未配置 QQ 邮箱，请在邮箱面板设置里填写地址与授权码')
    },
  })
  await assert.rejects(
    load(failing.service).call('email_list_folders', {}),
    error => error instanceof EmailError
      && error.code === 'NOT_CONFIGURED'
      && error.message === '尚未配置 QQ 邮箱，请在邮箱面板设置里填写地址与授权码',
  )
})

test('execute 二次校验：无 Agent/未解锁/其它 Agent 拒绝；已取消的 signal 在服务调用前生效', async () => {
  const { service, calls } = createFakeService()
  const host = createFakeHost()
  installEmailTools(host.ctx, service, createFakeContacts())
  const definition = host.tools.get('email_list_folders')
  assert.ok(definition !== undefined)
  const locked = {
    id: 'locked-agent',
    session: { id: 'locked-agent', requestHeader: () => undefined },
  }
  const unlocked = {
    id: 'unlocked-agent',
    session: {
      id: 'unlocked-agent',
      requestHeader: () => ({
        config: {},
        tools: [{ name: 'email_list_folders', description: '', parameters: {} }],
      }),
    },
  }
  const signal = new AbortController().signal
  await assert.rejects(definition.execute({}, { signal }), /未解锁/)
  await assert.rejects(definition.execute({}, { signal, agent: locked }), /未解锁/)
  assert.equal(calls.length, 0, '未解锁或缺少 Agent 时不得调用服务')

  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    definition.execute({}, { signal: aborted.signal, agent: unlocked }),
    (error) => error?.name === 'AbortError',
  )
  assert.equal(calls.length, 0, '已取消的 signal 不应调用服务')
  await definition.execute({}, { signal, agent: unlocked })
  assert.equal(calls.length, 1)
})

/* ------------------------------------------------------------- 批量处理 */

const CONTACT_ID = Buffer.from('11111111-1111-4111-8111-111111111111.vcf', 'utf8').toString('base64url')

test('email_list_messages 批量：多个查询逐项返回，非法项不丢失其它项，参数校验在调用前', async () => {
  const { service, calls } = createFakeService()
  const { call, host } = load(service)
  const result = await call('email_list_messages', {
    items: [
      { folder: 'Sent Messages' },
      { folder: 'INBOX', limit: 10, offset: 5, unreadOnly: true, query: ' 发票 ' },
      { limit: MAX_PAGE_SIZE + 1 },
      'bad',
    ],
  })
  assert.equal(result.total, 4)
  assert.equal(result.succeeded, 2)
  assert.equal(result.failed, 2)
  assert.deepEqual(result.results.map(entry => [entry.index, entry.ok]), [
    [0, true], [1, true], [2, false], [3, false],
  ])
  assert.deepEqual(result.results[0].value, listResult)
  assert.deepEqual(result.results[1].value, listResult)
  assert.equal(result.results[2].error.code, 'INVALID_INPUT')
  assert.match(result.results[2].error.message, /limit/)
  assert.equal(result.results[3].error.code, 'INVALID_INPUT')
  assert.match(result.results[3].error.message, /items\[3\]/)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].args[0], { folder: 'Sent Messages', limit: 25, offset: 0, unreadOnly: false })
  assert.deepEqual(calls[1].args[0], {
    folder: 'INBOX', limit: 10, offset: 5, unreadOnly: true, query: '发票',
  })
  const schema = host.tools.get('email_list_messages').output.schema
  assert.deepEqual(validateJsonSchemaValue(schema, result, 'value'), [])

  for (const bad of [
    { items: [] },
    { items: 'x' },
    { items: null },
    { folder: 'INBOX', items: [{ folder: 'Sent' }] },
    { items: Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => ({})) },
  ]) {
    await assert.rejects(call('email_list_messages', bad), isInvalid(/items/), JSON.stringify(bad).slice(0, 120))
  }
  assert.equal(calls.length, 2, '非法批量入参不应调用服务')
})

test('email_read_message 批量：跨文件夹逐项读取；无效项返回错误且不中止后续项', async () => {
  const { service, calls } = createFakeService({
    readMessage: (folder, uid) => ({ ...detail, folder, uid, subject: `主题-${uid}` }),
  })
  const { call, host } = load(service)
  const result = await call('email_read_message', {
    items: [
      { folder: 'INBOX', uid: 101 },
      { folder: 'Archive', uid: 101 },
      { folder: 'INBOX', uid: 0 },
      null,
    ],
  })
  assert.equal(result.total, 4)
  assert.equal(result.succeeded, 2)
  assert.equal(result.failed, 2)
  assert.equal(result.results[0].ok, true)
  assert.equal(result.results[0].value.subject, '主题-101')
  assert.equal(result.results[0].value.folder, 'INBOX')
  assert.equal(result.results[1].value.folder, 'Archive')
  assert.equal(result.results[0].value.attachments.length, 2, '内联附件仍被过滤')
  assert.equal(result.results[2].error.code, 'INVALID_INPUT')
  assert.match(result.results[2].error.message, /uid/)
  assert.equal(result.results[3].error.code, 'INVALID_INPUT')
  assert.match(result.results[3].error.message, /items\[3\]/)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].args, ['INBOX', 101, { markSeen: false }])
  assert.deepEqual(calls[1].args, ['Archive', 101, { markSeen: false }])

  await assert.rejects(call('email_read_message', { folder: 'INBOX', items: [{ folder: 'INBOX', uid: 1 }] }), isInvalid(/items/))
  await assert.rejects(call('email_read_message', { items: 'x' }), isInvalid(/items/))
  assert.equal(calls.length, 2)
  const outputSchema = host.tools.get('email_read_message').output.schema
  assert.deepEqual(validateJsonSchemaValue(outputSchema, result, 'value'), [])
  assert.deepEqual(validateJsonSchemaValue(outputSchema, await call('email_read_message', { folder: 'INBOX', uid: 101 }), 'value'), [])
})

test('email_reply 批量：逐项 prepareReply → saveDraft；非法项和其它项互不影响', async () => {
  const { service, calls } = createFakeService({
    prepareReply: input => ({ ...prepared, subject: input.mode === 'forward' ? 'Fwd: 原主题' : 'Re: 原主题' }),
    saveDraft: (input) => {
      if (input.text.includes('FAIL')) throw new EmailError('IMAP_ERROR', '保存草稿失败')
      return { uid: input.draftUid ?? 30, folder: 'Drafts', replacedUid: input.draftUid ?? null, warnings: [] }
    },
  })
  const { call, host } = load(service)
  const result = await call('email_reply', {
    items: [
      { folder: 'INBOX', uid: 101, mode: 'reply', text: '好的' },
      { folder: 'INBOX', uid: 101, mode: 'bogus', text: 'x' },
      { folder: 'INBOX', uid: 101, mode: 'forward', to: 'target@qq.com', text: 'FAIL' },
      { folder: 'INBOX', uid: 102, mode: 'replyAll', draftUid: 8 },
    ],
  })
  assert.equal(result.total, 4)
  assert.equal(result.succeeded, 2)
  assert.equal(result.failed, 2)
  assert.deepEqual(result.results.map(entry => [entry.index, entry.ok]), [
    [0, true], [1, false], [2, false], [3, true],
  ])
  assert.equal(result.results[0].value.uid, 30)
  assert.equal(result.results[0].value.to, 'sender@qq.com')
  assert.equal(result.results[1].error.code, 'INVALID_INPUT')
  assert.match(result.results[1].error.message, /mode/)
  assert.equal(result.results[2].error.code, 'IMAP_ERROR')
  assert.equal(result.results[2].error.message, '保存草稿失败')
  assert.equal(result.results[3].value.replacedUid, 8)
  assert.deepEqual(
    calls.map(entry => entry.name),
    ['prepareReply', 'saveDraft', 'prepareReply', 'saveDraft', 'prepareReply', 'saveDraft'],
    '每项仍保持两步流程，非法项不调用服务',
  )
  assert.deepEqual(validateJsonSchemaValue(host.tools.get('email_reply').output.schema, result, 'value'), [])
})

test('email_compose 批量：逐项保存草稿，附件/必填校验逐项独立，部分失败带错误信息', async () => {
  const { service, calls } = createFakeService()
  const { call } = load(service)
  const result = await call('email_compose', {
    items: [
      { to: 'a@qq.com', subject: 'A', text: '1' },
      { to: '' },
      { to: 'b@qq.com', attachments: [{ filename: 'a.txt', dataBase64: 'bad!' }] },
      { to: 'c@qq.com', draftUid: 5 },
    ],
  })
  assert.equal(result.total, 4)
  assert.equal(result.succeeded, 2)
  assert.equal(result.failed, 2)
  assert.equal(result.results[0].value.uid, 20)
  assert.equal(result.results[1].error.code, 'INVALID_INPUT')
  assert.match(result.results[1].error.message, /to/)
  assert.equal(result.results[2].error.code, 'INVALID_INPUT')
  assert.match(result.results[2].error.message, /base64/)
  assert.equal(result.results[3].value.replacedUid, 5)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].args[0].to, 'a@qq.com')
  assert.equal(calls[1].args[0].draftUid, 5)
  const invalidItem = await call('email_compose', { items: [{ text: 'no to' }] })
  assert.equal(invalidItem.total, 1)
  assert.equal(invalidItem.succeeded, 0)
  assert.equal(invalidItem.failed, 1)
  assert.equal(invalidItem.results[0].error.code, 'INVALID_INPUT')
  assert.match(invalidItem.results[0].error.message, /to/)
  await assert.rejects(call('email_compose', { to: 'a@qq.com', items: [{ to: 'b@qq.com' }] }), isInvalid(/items/))
})

test('email_send 批量：直接发送与发送草稿混合，逐项顺序执行，单项失败不影响后续发送', async () => {
  const { service, calls } = createFakeService({
    send: (input) => {
      if (input.to.includes('reject')) throw new EmailError('SMTP_ERROR', 'SMTP 发送失败')
      return { ...sendResult, messageId: `<sent-${input.draftUid ?? 'direct'}@qq.com>` }
    },
  })
  const { call, host } = load(service)
  const result = await call('email_send', {
    items: [
      { to: 'a@qq.com', subject: 'A', text: '1' },
      { draftUid: 7 },
      { to: 'b@qq.com' },
      { to: 'reject@qq.com', text: '2' },
      { to: 'c@qq.com', text: '3', draftUid: 3 },
    ],
  })
  assert.equal(result.total, 5)
  assert.equal(result.succeeded, 3)
  assert.equal(result.failed, 2)
  assert.equal(result.results[0].ok, true)
  assert.equal(result.results[0].value.messageId, '<sent-direct@qq.com>')
  assert.equal(result.results[1].value.messageId, '<sent-7@qq.com>')
  assert.equal(result.results[1].value.draftDeleted, true)
  assert.equal(result.results[2].error.code, 'INVALID_INPUT')
  assert.match(result.results[2].error.message, /text/)
  assert.equal(result.results[3].error.code, 'SMTP_ERROR')
  assert.equal(result.results[4].value.messageId, '<sent-3@qq.com>')
  assert.deepEqual(
    calls.map(entry => entry.name),
    ['send', 'listFolders', 'readDraft', 'send', 'send', 'send'],
    '逐项顺序执行；只给 draftUid 的项读取草稿一次，失败项不阻止后续项',
  )
  assert.deepEqual(validateJsonSchemaValue(host.tools.get('email_send').output.schema, result, 'value'), [])
  await assert.rejects(call('email_send', { items: 'x' }), isInvalid(/items/))
})

test('email_update_message 批量：可跨文件夹混合动作；move 校验 targetFolder；部分失败不丢失结果', async () => {
  const { service, calls } = createFakeService()
  const { call, host } = load(service)
  const result = await call('email_update_message', {
    items: [
      { folder: 'INBOX', uid: 1, action: 'markRead' },
      { folder: 'Junk', uid: 2, action: 'move', targetFolder: 'Archive' },
      { folder: 'Archive', uid: 3, action: 'delete' },
      { folder: 'INBOX', uid: 4, action: 'flag', targetFolder: 'ignored' },
      { folder: 'INBOX', uid: 5, action: 'move' },
      { folder: 'INBOX', uid: 6, action: 'archive' },
    ],
  })
  assert.equal(result.total, 6)
  assert.equal(result.succeeded, 4)
  assert.equal(result.failed, 2)
  assert.deepEqual(result.results.map(entry => [entry.index, entry.ok]), [
    [0, true], [1, true], [2, true], [3, true], [4, false], [5, false],
  ])
  assert.equal(result.results[0].value.action, 'markRead')
  assert.equal(result.results[1].value.movedTo, 'Archive')
  assert.equal(result.results[2].value.deleted, true)
  assert.equal(result.results[4].error.code, 'INVALID_INPUT')
  assert.match(result.results[4].error.message, /targetFolder/)
  assert.equal(result.results[5].error.code, 'INVALID_INPUT')
  assert.match(result.results[5].error.message, /action/)
  assert.equal(calls.length, 4)
  assert.deepEqual(calls[0].args[0], { folder: 'INBOX', uid: 1, action: 'markRead' })
  assert.deepEqual(calls[1].args[0], { folder: 'Junk', uid: 2, action: 'move', targetFolder: 'Archive' })
  assert.deepEqual(calls[2].args[0], { folder: 'Archive', uid: 3, action: 'delete' })
  assert.deepEqual(calls[3].args[0], { folder: 'INBOX', uid: 4, action: 'flag' })
  assert.deepEqual(validateJsonSchemaValue(host.tools.get('email_update_message').output.schema, result, 'value'), [])
  await assert.rejects(
    call('email_update_message', { folder: 'INBOX', uid: 1, action: 'delete', items: [] }),
    isInvalid(/items/),
  )
})

test('批量调用被取消时中途停止并抛出取消错误，而不是把剩余项记为失败', async () => {
  const controller = new AbortController()
  const { service, calls } = createFakeService({
    readMessage: (folder, uid) => {
      controller.abort()
      return { ...detail, folder, uid }
    },
  })
  const { host, agent } = load(service)
  const definition = host.tools.get('email_read_message')
  await assert.rejects(
    definition.execute(
      { items: [{ folder: 'INBOX', uid: 1 }, { folder: 'INBOX', uid: 2 }] },
      { signal: controller.signal, agent },
    ),
    error => error?.name === 'AbortError',
  )
  assert.equal(calls.length, 1, '取消后不应继续执行后续项')
})

/* ------------------------------------------------------------- 审批范围 */

test('审批范围：只有发送邮件与删除邮件（含批量）需要审批，其它工具/动作直接放行', async () => {
  const { service } = createFakeService()
  const { host } = load(service)
  const listeners = [...(host.listeners.get('tools/pre-execute') ?? [])]
  assert.equal(listeners.length, 1)
  const listener = listeners[0]
  assert.deepEqual([...EMAIL_APPROVAL_TOOLS].sort(), ['email_send', 'email_update_message'])
  assert.deepEqual(Object.keys(EMAIL_APPROVAL_PROMPTS).sort(), ['email_send', 'email_update_message'])

  let nextCalls = 0
  const next = async () => {
    nextCalls += 1
    return { kind: 'allow' }
  }

  const singleSend = await listener(
    { name: 'email_send', arguments: { to: 'a@qq.com', text: 'hi' } },
    next,
  )
  assert.equal(singleSend.kind, 'ask')
  assert.equal(singleSend.reason, EMAIL_APPROVAL_PROMPTS.email_send.reason)
  assert.equal(singleSend.displayReason.en, EMAIL_APPROVAL_PROMPTS.email_send.displayReason.en)
  assert.equal(singleSend.displayReason.zh, EMAIL_APPROVAL_PROMPTS.email_send.displayReason.zh)
  assert.equal(nextCalls, 0)

  const batchSend = await listener(
    { name: 'email_send', arguments: { items: [{ to: 'a@qq.com', text: '1' }, { to: 'b@qq.com', text: '2' }] } },
    next,
  )
  assert.equal(batchSend.kind, 'ask')
  assert.match(batchSend.reason, /batch/)
  assert.match(batchSend.reason, /2/)
  assert.match(batchSend.displayReason.en, /2 item/)
  assert.match(batchSend.displayReason.zh, /共 2 项/)
  assert.equal(nextCalls, 0)

  const singleDelete = await listener(
    { name: 'email_update_message', arguments: { folder: 'INBOX', uid: 1, action: 'delete' } },
    next,
  )
  assert.equal(singleDelete.kind, 'ask')
  assert.equal(singleDelete.reason, EMAIL_APPROVAL_PROMPTS.email_update_message.reason)
  assert.match(singleDelete.reason, /delete/)
  assert.match(singleDelete.displayReason.en, /email_update_message/)
  assert.match(singleDelete.displayReason.zh, /email_update_message/)
  assert.equal(nextCalls, 0)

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
  assert.match(batchDelete.displayReason.en, /2 email\(s\) among 3 item\(s\)/)
  assert.match(batchDelete.displayReason.zh, /共 3 项/)
  assert.match(batchDelete.displayReason.zh, /2 项为删除/)
  assert.equal(nextCalls, 0)

  // 非 delete 的 update_message（单条与批量）不需要审批。
  for (const args of [
    { folder: 'INBOX', uid: 1, action: 'markRead' },
    { folder: 'INBOX', uid: 1, action: 'markUnread' },
    { folder: 'INBOX', uid: 1, action: 'flag' },
    { folder: 'INBOX', uid: 1, action: 'unflag' },
    { folder: 'INBOX', uid: 1, action: 'move', targetFolder: 'Archive' },
    { items: [{ folder: 'INBOX', uid: 1, action: 'markRead' }, { folder: 'INBOX', uid: 2, action: 'move', targetFolder: 'Archive' }] },
    {},
  ]) {
    const decision = await listener({ name: 'email_update_message', arguments: args }, next)
    assert.deepEqual(decision, { kind: 'allow' }, JSON.stringify(args))
  }

  // 其它工具一律直接交还 next()，不再要求审批。
  for (const name of [
    'email_list_folders', 'email_list_messages', 'email_read_message', 'email_reply', 'email_compose',
    'email_list_contacts', 'email_get_contact', 'email_create_contact', 'email_update_contact', 'email_delete_contact',
    'email_create_contact_missing', 'other_tool',
  ]) {
    const decision = await listener({ name, arguments: {} }, next)
    assert.deepEqual(decision, { kind: 'allow' }, name)
  }
  for (const name of ['email_reply', 'email_compose', 'email_create_contact', 'email_update_contact', 'email_delete_contact', 'email_read_message']) {
    assert.equal(EMAIL_APPROVAL_PROMPTS[name], undefined, `${name} 不应出现在审批文案表`)
  }
  assert.equal(nextCalls, 19)

  // 放行交给下一次 waterfall（不覆盖其它插件的 deny/ask）。
  const otherDecision = await listener(
    { name: 'email_reply', arguments: {} },
    async () => ({ kind: 'deny', reason: 'other guard' }),
  )
  assert.deepEqual(otherDecision, { kind: 'deny', reason: 'other guard' })
})

/** 给假宿主安装 sandboxPolicy / approval 服务；可配置各返回值是否抛错。 */
function installPermissionServices(host, options = {}) {
  const seen = { resolve: [], override: [] }
  const resolveMode = Object.hasOwn(options, 'resolveMode') ? options.resolveMode : 'danger-full-access'
  const override = Object.hasOwn(options, 'override') ? options.override : 'never'
  const configPolicy = Object.hasOwn(options, 'configPolicy') ? options.configPolicy : 'ask'
  const resolveThrows = options.resolveThrows === true
  const overrideThrows = options.overrideThrows === true
  host.services.set('sandboxPolicy', {
    resolve(request) {
      seen.resolve.push(request?.session)
      if (resolveThrows) throw new Error('resolve exploded')
      const mode = typeof resolveMode === 'function' ? resolveMode(request?.session) : resolveMode
      return { mode, workspaceRoot: '/tmp/workspace' }
    },
  })
  host.services.set('approval', {
    config: configPolicy === undefined ? {} : { policy: configPolicy },
    overrideOf(session) {
      seen.override.push(session)
      if (overrideThrows) throw new Error('override exploded')
      return typeof override === 'function' ? override(session) : override
    },
  })
  return seen
}

test('完全权限免审批：sandbox danger-full-access 且审批策略 never 时发送/删除直接放行', async () => {
  const { service } = createFakeService()
  const { host, agent } = load(service)
  const listener = [...host.listeners.get('tools/pre-execute')][0]
  const next = async () => ({ kind: 'allow' })

  const first = installPermissionServices(host)
  for (const [name, args] of [
    ['email_send', { to: 'a@qq.com', text: 'hi' }],
    ['email_send', { items: [{ to: 'a@qq.com', text: '1' }, { to: 'b@qq.com', text: '2' }] }],
    ['email_update_message', { folder: 'INBOX', uid: 1, action: 'delete' }],
    ['email_update_message', { items: [{ folder: 'Junk', uid: 1, action: 'delete' }] }],
  ]) {
    const decision = await listener({ name, arguments: args, agent }, next)
    assert.deepEqual(decision, { kind: 'allow' }, `${name} 完全权限应放行`)
  }
  assert.equal(first.resolve.length, 4, '每次审批候选都解析本次调用所属 session 的沙箱模式')
  assert.equal(first.override.length, 4)
  assert.ok(first.resolve.every(session => session === agent.session), 'resolve 收到调用 Agent 的会话')
  assert.ok(first.override.every(session => session === agent.session), 'overrideOf 收到调用 Agent 的会话')

  // 未在会话上写 override、由部署配置的 approval policy=never 也算生效的 never。
  installPermissionServices(host, { override: undefined, configPolicy: 'never' })
  assert.deepEqual(
    await listener({ name: 'email_send', arguments: { to: 'a@qq.com', text: 'hi' }, agent }, next),
    { kind: 'allow' },
  )
  // 会话 override 为 never，解析出的沙箱为 danger-full-access（即使 resolve 由默认值提供）。
  installPermissionServices(host, { resolveMode: session => (session === agent.session ? 'danger-full-access' : 'read-only') })
  assert.deepEqual(
    await listener({ name: 'email_update_message', arguments: { folder: 'INBOX', uid: 1, action: 'delete' }, agent }, next),
    { kind: 'allow' },
  )
  // 非审批工具不会读取权限服务。
  const seen = installPermissionServices(host)
  await listener({ name: 'email_reply', arguments: {}, agent }, next)
  await listener({ name: 'email_update_message', arguments: { folder: 'INBOX', uid: 1, action: 'markRead' }, agent }, next)
  assert.equal(seen.resolve.length, 0)
  assert.equal(seen.override.length, 0)
})

test('非完全权限仍 ask：沙箱/审批任一不满足、服务缺席或抛错时 fail-closed', async () => {
  const { service } = createFakeService()
  const { host, agent } = load(service)
  const listener = [...host.listeners.get('tools/pre-execute')][0]
  let nextCalls = 0
  const next = async () => {
    nextCalls += 1
    return { kind: 'allow' }
  }
  const sendArgs = { to: 'a@qq.com', text: 'hi' }
  const deleteArgs = { folder: 'INBOX', uid: 1, action: 'delete' }

  // 沙箱不是 danger-full-access。
  for (const mode of ['workspace-write', 'read-only', undefined]) {
    installPermissionServices(host, { resolveMode: mode })
    const decision = await listener({ name: 'email_send', arguments: sendArgs, agent }, next)
    assert.equal(decision.kind, 'ask', `mode=${String(mode)} 仍应 ask`)
  }

  // 审批策略不是 never（override 覆盖 config；缺省回退 'ask'）。
  installPermissionServices(host, { override: 'ask', configPolicy: 'never' })
  assert.equal((await listener({ name: 'email_send', arguments: sendArgs, agent }, next)).kind, 'ask')
  installPermissionServices(host, { override: undefined, configPolicy: 'ask' })
  assert.equal((await listener({ name: 'email_update_message', arguments: deleteArgs, agent }, next)).kind, 'ask')
  installPermissionServices(host, { override: undefined, configPolicy: undefined })
  assert.equal((await listener({ name: 'email_send', arguments: sendArgs, agent }, next)).kind, 'ask')

  // 服务缺席 / 缺方法 / 抛错都按非完全权限处理。
  host.services.delete('approval')
  assert.equal((await listener({ name: 'email_send', arguments: sendArgs, agent }, next)).kind, 'ask')
  host.services.delete('sandboxPolicy')
  assert.equal((await listener({ name: 'email_send', arguments: sendArgs, agent }, next)).kind, 'ask')
  host.services.set('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) })
  host.services.set('approval', { config: { policy: 'never' } })
  assert.equal((await listener({ name: 'email_send', arguments: sendArgs, agent }, next)).kind, 'ask')
  installPermissionServices(host, { resolveThrows: true })
  assert.equal((await listener({ name: 'email_send', arguments: sendArgs, agent }, next)).kind, 'ask')
  installPermissionServices(host, { overrideThrows: true })
  assert.equal((await listener({ name: 'email_update_message', arguments: deleteArgs, agent }, next)).kind, 'ask')
  assert.equal(nextCalls, 0, '所有需要审批的 ask 情况均不应调用 next()')
})

test('无 Agent 仍 ask，且不读取权限服务；缺失 session 的 Agent 也不放行', async () => {
  const { service } = createFakeService()
  const { host, agent } = load(service)
  const listener = [...host.listeners.get('tools/pre-execute')][0]
  let nextCalls = 0
  const next = async () => {
    nextCalls += 1
    return { kind: 'allow' }
  }
  const seen = installPermissionServices(host)
  for (const [name, args] of [
    ['email_send', { to: 'a@qq.com', text: 'hi' }],
    ['email_send', { items: [{ to: 'a@qq.com', text: '1' }] }],
    ['email_update_message', { folder: 'INBOX', uid: 1, action: 'delete' }],
    ['email_update_message', { items: [{ folder: 'INBOX', uid: 1, action: 'delete' }] }],
  ]) {
    const decision = await listener({ name, arguments: args }, next)
    assert.equal(decision.kind, 'ask', `${name} 无 Agent 仍应 ask`)
  }
  assert.equal(seen.resolve.length, 0, '无 Agent 时不得解析沙箱权限')
  assert.equal(seen.override.length, 0, '无 Agent 时不得读取审批策略')
  assert.equal(nextCalls, 0)

  const noSession = { id: 'agent-without-session', session: undefined }
  assert.equal(
    (await listener({ name: 'email_send', arguments: { to: 'a@qq.com', text: 'hi' }, agent: noSession }, next)).kind,
    'ask',
  )
  // 有 Agent 时仍按该 Agent 的 session 判定（完全权限放行）。
  assert.deepEqual(
    await listener({ name: 'email_send', arguments: { to: 'a@qq.com', text: 'hi' }, agent }, next),
    { kind: 'allow' },
  )
  assert.equal(nextCalls, 1)
})

/* ------------------------------------------------------------- 描述与契约 */

test('工具描述与审批契约：只有发送/删除说明审批，其它写操作明确不需要审批且不超 400 字', async () => {
  const { service } = createFakeService()
  const { registry } = load(service)
  const byName = new Map(registry.getAll().map(definition => [definition.name, definition]))
  for (const definition of registry.getAll()) {
    assert.ok(definition.description.length <= 400, `${definition.name} 描述过长（${definition.description.length}）`)
    if (definition.name === 'email_list_folders') continue
    assert.ok(definition.description.includes('items'), `${definition.name} 描述应说明批量 items`)
    assert.ok(definition.description.includes('批量'), `${definition.name} 描述应说明批量能力`)
    assert.ok(definition.parameters.properties.items !== undefined, `${definition.name} 参数应有 items`)
  }
  assert.match(byName.get('email_send').description, /宿主审批/)
  assert.match(byName.get('email_send').description, /完全权限/)
  assert.match(byName.get('email_send').description, /一次审批/)
  assert.match(byName.get('email_update_message').description, /只有删除/)
  assert.match(byName.get('email_update_message').description, /完全权限/)
  assert.match(byName.get('email_update_message').description, /其它动作不需要审批/)
  for (const name of [
    'email_reply', 'email_compose', 'email_create_contact', 'email_update_contact', 'email_delete_contact',
  ]) {
    const description = byName.get(name).description
    assert.ok(!description.includes('宿主会要求用户审批'), `${name} 不应再声称所有写操作都审批`)
    assert.ok(description.includes('不需要'), `${name} 应明确说明不需要审批`)
  }
})

test('12 个工具的单条与批量返回都通过 output.schema（dsh-tools 校验器）', async () => {
  const { service } = createFakeService()
  const { call, host } = load(service)
  const singleArgs = {
    email_list_folders: {},
    email_list_messages: {},
    email_read_message: { folder: 'INBOX', uid: 101 },
    email_reply: { folder: 'INBOX', uid: 101, mode: 'reply', text: '好的' },
    email_compose: { to: 'a@qq.com', text: 'hi' },
    email_send: { to: 'a@qq.com', text: 'hi' },
    email_update_message: { folder: 'INBOX', uid: 101, action: 'flag' },
    email_list_contacts: {},
    email_get_contact: { id: CONTACT_ID },
    email_create_contact: { name: '张三' },
    email_update_contact: { id: CONTACT_ID, title: '新职位' },
    email_delete_contact: { id: CONTACT_ID },
  }
  const batchArgs = {
    email_list_messages: { items: [{ folder: 'INBOX' }, { folder: 'Sent Messages', limit: 5 }] },
    email_read_message: { items: [{ folder: 'INBOX', uid: 101 }] },
    email_reply: { items: [{ folder: 'INBOX', uid: 101, mode: 'forward', to: 'x@qq.com' }] },
    email_compose: { items: [{ to: 'a@qq.com' }] },
    email_send: { items: [{ to: 'a@qq.com', text: 'hi' }, { to: 'bad@qq.com' }] },
    email_update_message: { items: [{ folder: 'INBOX', uid: 101, action: 'delete' }] },
    email_list_contacts: { items: [{ query: '张' }, { limit: 1, offset: 1 }] },
    email_get_contact: { items: [{ id: CONTACT_ID }, { id: 'bad!' }] },
    email_create_contact: { items: [{ name: '李四' }, { name: '' }] },
    email_update_contact: { items: [{ id: CONTACT_ID, title: 'X' }] },
    email_delete_contact: { items: [{ id: CONTACT_ID }] },
  }
  for (const name of EMAIL_TOOL_NAMES) {
    const definition = host.tools.get(name)
    assert.ok(definition !== undefined)
    const singleValue = await call(name, singleArgs[name])
    assert.deepEqual(
      validateJsonSchemaValue(definition.output.schema, singleValue, 'value'),
      [],
      `${name} 单条输出应通过 schema`,
    )
    if (name === 'email_list_folders') continue
    const batchValue = await call(name, batchArgs[name])
    assert.ok(Array.isArray(batchValue.results), `${name} 批量输出应含 results`)
    assert.deepEqual(
      validateJsonSchemaValue(definition.output.schema, batchValue, 'value'),
      [],
      `${name} 批量输出应通过 schema`,
    )
  }
})
