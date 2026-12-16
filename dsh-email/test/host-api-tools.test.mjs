/**
 * 12 个工具（7 邮件 + 5 联系人）的逻辑：参数校验、结果整形、两步回复、发送的两种路径、共享服务实例。
 * 全部用假的 MailOperations 驱动，不连接真实 QQ 或 DSH。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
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
  MAX_PAGE_SIZE,
  MAX_TOTAL_ATTACHMENT_BYTES,
  TOOL_BODY_CHAR_LIMIT,
} from '../src/protocol.ts'

/* ------------------------------------------------------------- 替身与夹具 */

function createFakeHost() {
  const listeners = new Map()
  const tools = new Map()
  const included = []
  const skills = []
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
  return { ctx, tools, included, skills, listeners }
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
  // 单元测试用 resume/fork header 解锁门控；用户 /email 注入路径由门控测试覆盖。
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
      assert.equal(schema.type, 'object', `${definition.name} 输出应为 object schema`)
      assert.ok(Object.keys(schema.properties ?? {}).length > 0, `${definition.name} 输出 schema 应有 properties`)
      assert.ok(Array.isArray(schema.required) && schema.required.length > 0, `${definition.name} 输出 schema 应有 required`)
    }
    const rendered = definition.output.render({}, { ok: true })
    assert.equal(rendered[0].type, 'text')
    assert.deepEqual(JSON.parse(rendered[0].text), { ok: true })
  }

  const get = name => host.tools.get(name)
  assert.deepEqual(Object.keys(get('email_list_folders').parameters.properties), [])

  const listMessages = get('email_list_messages').parameters
  assert.deepEqual(Object.keys(listMessages.properties).sort(), ['folder', 'limit', 'offset', 'query', 'unreadOnly'])
  assert.equal(listMessages.required, undefined)

  const readMessage = get('email_read_message').parameters
  assert.deepEqual(readMessage.required, ['folder', 'uid'])
  assert.deepEqual(Object.keys(readMessage.properties).sort(), ['folder', 'uid'])

  const compose = get('email_compose').parameters
  assert.deepEqual(compose.required, ['to'])
  assert.deepEqual(Object.keys(compose.properties).sort(), ['attachments', 'bcc', 'cc', 'draftUid', 'subject', 'text', 'to'])
  assert.equal(compose.properties.attachments.items.additionalProperties, false)
  assert.deepEqual(compose.properties.attachments.items.required, ['filename', 'dataBase64'])

  const reply = get('email_reply').parameters
  assert.deepEqual(reply.required, ['folder', 'uid', 'mode'])
  assert.deepEqual(reply.properties.mode.enum, ['reply', 'replyAll', 'forward'])
  assert.deepEqual(
    Object.keys(reply.properties).sort(),
    ['attachments', 'bcc', 'cc', 'draftUid', 'folder', 'mode', 'text', 'to', 'uid'],
  )

  const send = get('email_send').parameters
  assert.equal(send.required, undefined, 'send 允许只给 draftUid 或直接给字段，必填性在 execute 里按路径校验')
  assert.deepEqual(Object.keys(send.properties).sort(), ['attachments', 'bcc', 'cc', 'draftUid', 'subject', 'text', 'to'])

  const update = get('email_update_message').parameters
  assert.deepEqual(update.required, ['folder', 'uid', 'action'])
  assert.deepEqual(update.properties.action.enum, ['markRead', 'markUnread', 'flag', 'unflag', 'delete', 'move'])
  assert.deepEqual(Object.keys(update.properties).sort(), ['action', 'folder', 'targetFolder', 'uid'])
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
