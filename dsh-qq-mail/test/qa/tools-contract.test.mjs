/**
 * QA 独立验收：12 个工具（7 邮件 + 5 联系人）的行为契约。
 *
 * 真实 `installEmailTools()`（技能 + 门控 + 工具定义）+ 假 MailOperations：
 *   - 参数校验与错误码；
 *   - email_read_message 截断、不含 HTML、过滤内联附件；
 *   - email_reply 两步流程（prepareReply → saveDraft）；
 *   - email_send 直接发送与只给 draftUid 两种路径；
 *   - email_update_message 的 6 种 action；
 *   - 所有工具都调用同一个 MailOperations 实例，不重复实现业务。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFakeHost, fakeAgent } from '../qa-fake-host.mjs'
import { createFakeContacts, createFakeMail, sampleDetail } from './fake-mail.mjs'
import {
  EMAIL_SKILL_MARKER,
  EMAIL_TOOL_NAMES,
  MAX_ATTACHMENTS,
  MAX_TOTAL_ATTACHMENT_BYTES,
  SKILL_NAME,
  TOOL_BODY_CHAR_LIMIT,
} from '../../src/protocol.ts'
import { EmailError } from '../../src/host/errors.ts'
import { installEmailTools } from '../../src/host/tools.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const HELLO_B64 = Buffer.from('hello attachment').toString('base64')
const CONTACT_ID = Buffer.from('11111111-1111-4111-8111-111111111111.vcf', 'utf8').toString('base64url')

/** 建一个已解锁的宿主 + 假服务 + 12 个工具定义。 */
function setup(handlers = {}) {
  const host = createFakeHost()
  const mail = createFakeMail({ handlers })
  const contacts = createFakeContacts()
  installEmailTools(host.ctx, mail, contacts)
  const agent = fakeAgent()
  // 通过用户 /email 注入（带唯一 marker）解锁，确保工具真的在门控之后可用；模型 skill 加载路径由门控测试覆盖。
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
  const tools = new Map(host.visible(agent).size === 12 ? host.included[0].getAll(agent).map((d) => [d.name, d]) : [])
  const run = (name, args) => {
    const tool = tools.get(name)
    assert.ok(tool !== undefined, `工具 ${name} 未解锁 / 未注册`)
    return tool.execute(args, { signal: new AbortController().signal, agent })
  }
  return { host, mail, contacts, agent, tools, run }
}

/** 断言 promise 以带指定 code 的 EmailError 拒绝。 */
async function rejectsWithCode(promise, code, message) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof EmailError, `${message ?? ''} 应抛出 EmailError，实得 ${error?.name}: ${error?.message}`)
    assert.equal(error.code, code, `${message ?? ''} 错误码`)
    assert.ok(typeof error.message === 'string' && error.message.length > 0, '错误应有可读消息')
    assert.ok(!/authCode|授权码[：:]\s*\S{8,}/.test(error.message), '错误消息不应包含授权码')
    return true
  })
}

test('全部 12 个工具都调用注入的同一个服务实例（不重复实现业务）', async () => {
  const { mail, contacts, run } = setup()
  await run('email_list_folders', {})
  await run('email_list_messages', {})
  await run('email_read_message', { folder: 'INBOX', uid: 42 })
  await run('email_reply', { folder: 'INBOX', uid: 42, mode: 'reply', text: '好的' })
  await run('email_compose', { to: 'a@qq.com', text: 'hi' })
  await run('email_send', { to: 'a@qq.com', text: 'hi' })
  await run('email_update_message', { folder: 'INBOX', uid: 42, action: 'flag' })
  await run('email_list_contacts', {})
  await run('email_get_contact', { id: CONTACT_ID })
  await run('email_create_contact', { name: '新联系人' })
  await run('email_update_contact', { id: CONTACT_ID, title: '新职位' })
  await run('email_delete_contact', { id: CONTACT_ID })

  const called = new Set(mail.calls.map((call) => call.method))
  for (const method of ['listFolders', 'listMessages', 'readMessage', 'prepareReply', 'saveDraft', 'send', 'updateMessage']) {
    assert.ok(called.has(method), `应调用同一服务实例的 ${method}()`)
  }
  const contactCalled = new Set(contacts.calls.map((call) => call.method))
  for (const method of ['listContacts', 'getContact', 'createContact', 'updateContact', 'deleteContact']) {
    assert.ok(contactCalled.has(method), `应调用同一 ContactOperations 实例的 ${method}()`)
  }
  // 写入类工具没有绕过服务直接读写存储 / 网络：源码里不应有 IMAP/SMTP/MIME 依赖。
  const source = readFileSync(resolve(ROOT, 'src/host/tools.ts'), 'utf8')
  for (const forbidden of ['imapflow', 'nodemailer', 'mailparser', 'sanitize-html', 'node:fs', 'node:child_process', 'node:net', 'node:tls']) {
    assert.ok(!source.includes(forbidden), `tools.ts 不应直接依赖 ${forbidden}（业务应在 MailOperations 里）`)
  }
})

test('email_list_folders：返回服务结果，参数必须是对象', async () => {
  const { mail, run } = setup()
  const folders = await run('email_list_folders', {})
  assert.ok(Array.isArray(folders))
  assert.equal(folders.length, 7)
  assert.equal(folders[0].role, 'inbox')
  assert.equal(mail.callsOf('listFolders').length, 1)

  await rejectsWithCode(run('email_list_folders', 'nope'), 'INVALID_INPUT')
  assert.equal(mail.callsOf('listFolders').length, 1, '参数非法不应调用服务')
})

test('email_list_messages：默认值与范围校验、参数传入服务', async () => {
  const { mail, run } = setup()
  await run('email_list_messages', {})
  const defaults = mail.lastCall('listMessages').args[0]
  assert.deepEqual(defaults, { folder: 'INBOX', limit: 25, offset: 0, unreadOnly: false })

  mail.reset()
  const result = await run('email_list_messages', {
    folder: 'Drafts',
    limit: 100,
    offset: 0,
    unreadOnly: true,
    query: '  报价  ',
  })
  assert.equal(result.folder, 'Drafts')
  assert.equal(result.limit, 100)
  assert.deepEqual(mail.lastCall('listMessages').args[0], {
    folder: 'Drafts',
    limit: 100,
    offset: 0,
    unreadOnly: true,
    query: '报价',
  })

  // 空 folder / 空 query 归一为默认值。
  mail.reset()
  await run('email_list_messages', { folder: '  ', query: '   ' })
  const normalized = mail.lastCall('listMessages').args[0]
  assert.equal(normalized.folder, 'INBOX')
  assert.equal(Object.hasOwn(normalized, 'query'), false)

  for (const bad of [
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { limit: '10' },
    { offset: -1 },
    { offset: 'x' },
    { unreadOnly: 'yes' },
    { folder: 42 },
    { query: 42 },
  ]) {
    mail.reset()
    await rejectsWithCode(run('email_list_messages', bad), 'INVALID_INPUT', JSON.stringify(bad))
    assert.equal(mail.callsOf('listMessages').length, 0, `${JSON.stringify(bad)} 不应调用服务`)
  }
})

test('email_read_message：正文截断、bodyLength/textTruncated、不返回 HTML、过滤内联附件', async () => {
  const longText = '正文'.repeat(TOOL_BODY_CHAR_LIMIT) + '尾部'
  const { mail, run } = setup({
    readMessage: async (folder, uid) => sampleDetail({ folder, uid, text: longText }),
  })
  const result = await run('email_read_message', { folder: 'INBOX', uid: 42 })

  assert.equal(result.uid, 42)
  assert.equal(result.folder, 'INBOX')
  assert.equal(result.subject, '测试邮件主题')
  assert.equal(result.text.length, TOOL_BODY_CHAR_LIMIT)
  assert.equal(result.bodyLength, longText.length)
  assert.equal(result.bodyLength, '正文'.repeat(TOOL_BODY_CHAR_LIMIT).length + 2)
  assert.equal(result.textTruncated, true)
  assert.ok(!result.text.endsWith('尾部'))
  assert.equal(Object.hasOwn(result, 'html'), false, '工具结果不应包含 HTML 字段')
  assert.ok(!JSON.stringify(result).includes('<script>'), '工具结果不应泄露 HTML')
  assert.deepEqual(result.attachments, [
    { index: 1, filename: '测试 附件.pdf', contentType: 'application/pdf', size: 20 },
  ])
  assert.equal(result.attachments.some((a) => a.inline === true), false, '内联附件应被过滤')

  // 服务调用：显式 markSeen:false，读取工具必须真正只读。
  const call = mail.lastCall('readMessage')
  assert.equal(call.args.length, 3)
  assert.equal(call.args[0], 'INBOX')
  assert.equal(call.args[1], 42)
  assert.deepEqual(call.args[2], { markSeen: false })

  // 未超限：不截断，textTruncated=false。
  const short = setup({ readMessage: async (folder, uid) => sampleDetail({ folder, uid, text: '短正文' }) })
  const small = await short.run('email_read_message', { folder: 'INBOX', uid: 7 })
  assert.equal(small.text, '短正文')
  assert.equal(small.bodyLength, 3)
  assert.equal(small.textTruncated, false)

  // 恰好等于上限：不截断。
  const exactText = 'a'.repeat(TOOL_BODY_CHAR_LIMIT)
  const exact = setup({ readMessage: async (folder, uid) => sampleDetail({ folder, uid, text: exactText }) })
  const boundary = await exact.run('email_read_message', { folder: 'INBOX', uid: 8 })
  assert.equal(boundary.text.length, TOOL_BODY_CHAR_LIMIT)
  assert.equal(boundary.textTruncated, false)
  assert.equal(boundary.bodyLength, TOOL_BODY_CHAR_LIMIT)

  // 参数校验。
  for (const bad of [{}, { folder: 'INBOX' }, { uid: 1 }, { folder: 'INBOX', uid: 0 }, { folder: 'INBOX', uid: -3 }, { folder: 'INBOX', uid: 1.5 }, { folder: ' ', uid: 1 }]) {
    await rejectsWithCode(run('email_read_message', bad), 'INVALID_INPUT', JSON.stringify(bad))
  }
  assert.equal(mail.callsOf('readMessage').length, 1, '参数非法不应调用服务')
})

test('email_read_message：附件为空时返回空数组，服务错误（NOT_FOUND）透传', async () => {
  const { run } = setup({
    readMessage: async () => sampleDetail({ attachments: [], hasAttachments: false }),
  })
  const result = await run('email_read_message', { folder: 'INBOX', uid: 1 })
  assert.deepEqual(result.attachments, [])
  assert.equal(result.hasAttachments, false)

  const failing = setup({
    readMessage: async () => {
      throw new EmailError('NOT_FOUND', '找不到这封邮件')
    },
  })
  await rejectsWithCode(failing.run('email_read_message', { folder: 'INBOX', uid: 999 }), 'NOT_FOUND')
})

test('email_reply：两步流程 prepareReply → saveDraft，返回草稿 uid/收件人/主题', async () => {
  const { mail, run } = setup()
  const result = await run('email_reply', { folder: 'INBOX', uid: 42, mode: 'reply', text: '收到，谢谢！' })

  // 顺序：先 prepareReply，再 saveDraft，且不调用 createReplyDraft。
  const sequence = mail.calls.map((call) => call.method)
  assert.deepEqual(sequence, ['prepareReply', 'saveDraft'], 'reply 应是两步流程且顺序正确')
  assert.equal(mail.callsOf('createReplyDraft').length, 0)

  const prepareInput = mail.callsOf('prepareReply')[0].args[0]
  assert.deepEqual(prepareInput, { folder: 'INBOX', uid: 42, mode: 'reply' })

  const saveInput = mail.callsOf('saveDraft')[0].args[0]
  assert.equal(saveInput.to, 'sender@qq.com')
  assert.equal(saveInput.subject, 'Re: 测试邮件主题')
  assert.equal(saveInput.inReplyTo, '<msg-42@qq.com>')
  assert.deepEqual(saveInput.references, ['<msg-42@qq.com>'])
  assert.equal(saveInput.text, '收到，谢谢！\n\n\n\n--- 原始邮件 ---\n> 正文第一行', '用户 text 应拼在引用原文之前')
  assert.equal(Object.hasOwn(saveInput, 'draftUid'), false)

  assert.equal(result.uid, 101)
  assert.equal(result.folder, 'Drafts')
  assert.equal(result.replacedUid, null)
  assert.ok(Array.isArray(result.warnings))
  assert.equal(result.to, 'sender@qq.com')
  assert.equal(result.subject, 'Re: 测试邮件主题')
  assert.equal(result.inReplyTo, '<msg-42@qq.com>')
  assert.deepEqual(result.references, ['<msg-42@qq.com>'])
})

test('email_reply：replyAll / forward、无新文本、更新已有草稿与附件', async () => {
  const { mail, run } = setup()

  // replyAll：带上 prepared.cc。
  await run('email_reply', { folder: 'INBOX', uid: 42, mode: 'replyAll' })
  const allPrepare = mail.callsOf('prepareReply')[0].args[0]
  assert.equal(allPrepare.mode, 'replyAll')
  const allSave = mail.callsOf('saveDraft')[0].args[0]
  assert.equal(allSave.cc, 'other@qq.com')
  assert.equal(allSave.text, '\n\n--- 原始邮件 ---\n> 正文第一行', '没写新内容时直接用引用原文')

  // forward：无 text、带 draftUid 与附件。
  mail.reset()
  const attachment = { filename: '说明 文档.txt', contentType: 'text/plain', dataBase64: HELLO_B64 }
  await run('email_reply', {
    folder: 'INBOX',
    uid: 43,
    mode: 'forward',
    to: 'target@qq.com',
    cc: 'cc@qq.com',
    bcc: 'bcc@qq.com',
    draftUid: 77,
    attachments: [attachment],
  })
  const forwarded = mail.callsOf('saveDraft')[0].args[0]
  assert.equal(forwarded.to, 'target@qq.com')
  assert.equal(forwarded.cc, 'cc@qq.com')
  assert.equal(forwarded.bcc, 'bcc@qq.com')
  assert.equal(forwarded.draftUid, 77)
  assert.equal(forwarded.subject, 'Fwd: 测试邮件主题')
  assert.deepEqual(forwarded.attachments, [attachment])

  // 参数校验。
  mail.reset()
  for (const bad of [
    { folder: 'INBOX', uid: 42, mode: 'bogus' },
    { folder: 'INBOX', uid: 42 },
    { folder: 'INBOX', mode: 'reply' },
    { folder: 'INBOX', uid: 0, mode: 'reply' },
    { folder: 'INBOX', uid: 42, mode: 'reply', text: 42 },
    { folder: 'INBOX', uid: 42, mode: 'reply', attachments: 'not-array' },
  ]) {
    await rejectsWithCode(run('email_reply', bad), 'INVALID_INPUT', JSON.stringify(bad))
  }
  assert.equal(mail.callsOf('prepareReply').length, 0, '参数非法不应先调用 prepareReply')
  assert.equal(mail.callsOf('saveDraft').length, 0)
})

test('email_reply：prepareReply 失败时不保存草稿；saveDraft 失败时错误透传', async () => {
  const first = setup({
    prepareReply: async () => {
      throw new EmailError('NOT_FOUND', '找不到这封邮件')
    },
  })
  await rejectsWithCode(
    first.run('email_reply', { folder: 'INBOX', uid: 999, mode: 'reply', text: 'hi' }),
    'NOT_FOUND',
  )
  assert.equal(first.mail.callsOf('saveDraft').length, 0, '第一步失败不应保存草稿')

  const second = setup({
    saveDraft: async () => {
      throw new EmailError('IMAP_ERROR', '保存草稿失败')
    },
  })
  await rejectsWithCode(
    second.run('email_reply', { folder: 'INBOX', uid: 42, mode: 'reply', text: 'hi' }),
    'IMAP_ERROR',
  )
})

test('email_compose：保存/更新草稿与附件上限/格式校验', async () => {
  const { mail, run } = setup()
  const attachment = { filename: '中文 附件.txt', contentType: 'text/plain', dataBase64: HELLO_B64 }
  const result = await run('email_compose', {
    to: 'a@qq.com, b@qq.com',
    cc: 'c@qq.com',
    bcc: 'd@qq.com',
    subject: '报价单',
    text: '请查收',
    attachments: [attachment],
  })
  assert.equal(result.uid, 101)
  assert.equal(result.folder, 'Drafts')
  assert.equal(result.replacedUid, null)
  assert.deepEqual(mail.lastCall('saveDraft').args[0], {
    to: 'a@qq.com, b@qq.com',
    text: '请查收',
    cc: 'c@qq.com',
    bcc: 'd@qq.com',
    subject: '报价单',
    attachments: [attachment],
  })

  // 更新已有草稿；省略 text / subject 时：text 为空串、subject 不传。
  mail.reset()
  await run('email_compose', { to: 'a@qq.com', draftUid: 55 })
  const updated = mail.lastCall('saveDraft').args[0]
  assert.equal(updated.to, 'a@qq.com')
  assert.equal(updated.text, '')
  assert.equal(updated.draftUid, 55)
  assert.equal(Object.hasOwn(updated, 'subject'), false)
  assert.equal(Object.hasOwn(updated, 'attachments'), false)

  // 最多 MAX_ATTACHMENTS 个：正好上限通过，多一个拒绝。
  mail.reset()
  const many = Array.from({ length: MAX_ATTACHMENTS }, (_, i) => ({
    filename: `附件${i}.txt`,
    dataBase64: HELLO_B64,
  }))
  await run('email_compose', { to: 'a@qq.com', text: 'x', attachments: many })
  assert.equal(mail.lastCall('saveDraft').args[0].attachments.length, MAX_ATTACHMENTS)

  mail.reset()
  await rejectsWithCode(
    run('email_compose', {
      to: 'a@qq.com',
      text: 'x',
      attachments: Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => ({ filename: `附件${i}.txt`, dataBase64: HELLO_B64 })),
    }),
    'INVALID_INPUT',
    '超过附件数量上限',
  )

  // 附件格式与必填校验。
  const badAttachments = [
    [{ filename: 'x.txt', dataBase64: `data:text/plain;base64,${HELLO_B64}` }],
    [{ filename: 'x.txt', dataBase64: 'not base64 @@@' }],
    [{ filename: 'x.txt', dataBase64: 'aGk' }],
    [{ filename: 'x.txt', dataBase64: 'aGk==' }],
    [{ filename: 'x.txt', dataBase64: 'a=Gk' }],
    [{ filename: 'x.txt', contentType: null, dataBase64: HELLO_B64 }],
    [{ filename: '', dataBase64: HELLO_B64 }],
    [{ dataBase64: HELLO_B64 }],
    [{ filename: 'x.txt' }],
    ['string'],
    [undefined],
  ]
  for (const attachments of badAttachments) {
    mail.reset()
    await rejectsWithCode(
      run('email_compose', { to: 'a@qq.com', text: 'x', attachments }),
      'INVALID_INPUT',
      JSON.stringify(attachments).slice(0, 120),
    )
    assert.equal(mail.callsOf('saveDraft').length, 0)
  }

  // contentType 清洗与合法 base64（含填充）通过：非法/控制字符值不写入服务附件。
  mail.reset()
  await run('email_compose', {
    to: 'a@qq.com',
    text: 'x',
    attachments: [
      { filename: 'a.txt', contentType: ' text/plain ', dataBase64: 'aGk=' },
      { filename: 'b.txt', contentType: 'text/plain\r\nX-Injected: 1', dataBase64: 'aGk=' },
    ],
  })
  assert.deepEqual(mail.lastCall('saveDraft').args[0].attachments, [
    { filename: 'a.txt', contentType: 'text/plain', dataBase64: 'aGk=' },
    { filename: 'b.txt', dataBase64: 'aGk=' },
  ])

  // 缺 to / 非法 draftUid / 非字符串字段。
  for (const bad of [
    { text: 'x' },
    { to: '   ', text: 'x' },
    { to: 'a@qq.com', draftUid: 0 },
    { to: 'a@qq.com', draftUid: 'x' },
    { to: 'a@qq.com', text: 42 },
    { to: 'a@qq.com', cc: 42 },
  ]) {
    mail.reset()
    await rejectsWithCode(run('email_compose', bad), 'INVALID_INPUT', JSON.stringify(bad))
    assert.equal(mail.callsOf('saveDraft').length, 0)
  }
  assert.ok(MAX_TOTAL_ATTACHMENT_BYTES > 0)
})

test('email_send：直接发送字段原样传给 send()', async () => {
  const { mail, run } = setup()
  const attachment = { filename: '报告.pdf', dataBase64: HELLO_B64 }
  const result = await run('email_send', {
    to: 'a@qq.com',
    cc: 'c@qq.com',
    bcc: 'd@qq.com',
    subject: '主题',
    text: '正文',
    attachments: [attachment],
  })
  assert.equal(result.messageId, '<sent-1@qq.com>')
  assert.equal(result.savedToSent, true)
  assert.equal(result.draftDeleted, false)
  assert.deepEqual(result.accepted, ['sender@qq.com'])
  assert.ok(Array.isArray(result.warnings))

  const input = mail.lastCall('send').args[0]
  assert.deepEqual(input, {
    to: 'a@qq.com',
    text: '正文',
    cc: 'c@qq.com',
    bcc: 'd@qq.com',
    subject: '主题',
    attachments: [attachment],
  })
  assert.equal(mail.callsOf('listFolders').length, 0, '直接发送不应读取草稿箱')
  assert.equal(mail.callsOf('readDraft').length, 0)

  // 带 draftUid 但也给了 to/text：直接路径，draftUid 一起传去删除旧草稿。
  mail.reset()
  await run('email_send', { to: 'a@qq.com', text: 'hi', draftUid: 9 })
  const withUid = mail.lastCall('send').args[0]
  assert.equal(withUid.draftUid, 9)
  assert.equal(mail.callsOf('listFolders').length, 0)
  assert.equal(mail.callsOf('readDraft').length, 0)

  // 校验：缺 to / text、空 to、类型错误。
  mail.reset()
  for (const bad of [
    {},
    { to: 'a@qq.com' },
    { text: 'hi' },
    { to: '', text: 'hi' },
    { to: 'a@qq.com', text: 42 },
    { to: 'a@qq.com', text: 'hi', draftUid: 0 },
  ]) {
    await rejectsWithCode(run('email_send', bad), 'INVALID_INPUT', JSON.stringify(bad))
  }
  assert.equal(mail.callsOf('send').length, 0)
})

test('email_send：只给 draftUid 时读取草稿箱草稿再发送并删除草稿', async () => {
  const { mail, run } = setup()
  const result = await run('email_send', { draftUid: 5 })
  assert.equal(result.draftDeleted, true)

  assert.deepEqual(
    mail.calls.map((call) => call.method),
    ['listFolders', 'readDraft', 'send'],
    '只给 draftUid 应先定位草稿箱、读草稿、再发送',
  )
  assert.deepEqual(mail.callsOf('readDraft')[0].args, ['Drafts', 5])
  const input = mail.lastCall('send').args[0]
  assert.equal(input.draftUid, 5)
  assert.equal(input.to, 'user@qq.com')
  assert.equal(input.text, '草稿正文')
  assert.equal(input.subject, '草稿主题')
  assert.equal(input.cc, '')
  assert.equal(input.bcc, '')
  const draftAttachmentB64 = Buffer.from('%PDF-1.4 fake attachment').toString('base64')
  assert.deepEqual(input.attachments, [
    { filename: '测试 附件.pdf', contentType: 'application/pdf', dataBase64: draftAttachmentB64 },
  ])
  assert.equal(Object.hasOwn(input, 'inReplyTo'), true, '草稿的 inReplyTo/references 应一并带上')
  assert.equal(input.inReplyTo, null)
  assert.deepEqual(input.references, [])

  // 可覆盖 subject / cc 等字段，draftUid 仍在。
  mail.reset()
  await run('email_send', { draftUid: 5, subject: '改过的主题', cc: 'cc@qq.com' })
  const overridden = mail.lastCall('send').args[0]
  assert.equal(overridden.subject, '改过的主题')
  assert.equal(overridden.cc, 'cc@qq.com')
  assert.equal(overridden.to, 'user@qq.com')
  assert.equal(overridden.text, '草稿正文')
  assert.equal(overridden.draftUid, 5)
})

test('email_send：draftUid 路径的失败与边界（无草稿箱 / 草稿无收件人 / 草稿不存在）', async () => {
  // 没有 role=drafts 的文件夹 → FOLDER_NOT_FOUND，不读草稿、不发送。
  const noDrafts = setup({
    listFolders: async () => [{ path: 'INBOX', name: '收件箱', role: 'inbox', delimiter: '/', unread: 0, total: 0 }],
  })
  await rejectsWithCode(noDrafts.run('email_send', { draftUid: 5 }), 'FOLDER_NOT_FOUND')
  assert.equal(noDrafts.mail.callsOf('readDraft').length, 0)
  assert.equal(noDrafts.mail.callsOf('send').length, 0)

  // 草稿没有收件人 → INVALID_INPUT，不发送。
  const noRecipient = setup({
    readDraft: async (folder, uid) => ({
      draftUid: uid,
      folder,
      to: '  ',
      cc: '',
      bcc: '',
      subject: '无收件人',
      text: '正文',
      attachments: [],
      inReplyTo: null,
      references: [],
    }),
  })
  await rejectsWithCode(noRecipient.run('email_send', { draftUid: 5 }), 'INVALID_INPUT')
  assert.equal(noRecipient.mail.callsOf('send').length, 0)

  // 草稿不存在 → readDraft 抛 NOT_FOUND 透传。
  const missing = setup({
    readDraft: async () => {
      throw new EmailError('NOT_FOUND', '找不到这封草稿')
    },
  })
  await rejectsWithCode(missing.run('email_send', { draftUid: 404 }), 'NOT_FOUND')
  assert.equal(missing.mail.callsOf('send').length, 0)

  // 发送失败 → SMTP_ERROR 透传。
  const smtpFailure = setup({
    send: async () => {
      throw new EmailError('SMTP_ERROR', 'SMTP 发送失败，请检查授权码或网络')
    },
  })
  await rejectsWithCode(smtpFailure.run('email_send', { to: 'a@qq.com', text: 'hi' }), 'SMTP_ERROR')
})

test('email_update_message：6 种 action 与 targetFolder 校验', async () => {
  const { mail, run } = setup()
  for (const action of ['markRead', 'markUnread', 'flag', 'unflag', 'delete']) {
    mail.reset()
    const result = await run('email_update_message', { folder: 'INBOX', uid: 42, action, targetFolder: 'Archive' })
    assert.equal(result.action, action)
    assert.equal(result.uid, 42)
    const input = mail.lastCall('updateMessage').args[0]
    assert.deepEqual(input, { folder: 'INBOX', uid: 42, action }, `${action} 不应带上无关的 targetFolder`)
  }

  mail.reset()
  const moved = await run('email_update_message', {
    folder: 'Junk',
    uid: 8,
    action: 'move',
    targetFolder: 'Archive',
  })
  assert.equal(moved.folder, 'Archive')
  assert.equal(moved.movedTo, 'Archive')
  assert.equal(moved.deleted, false)
  assert.deepEqual(mail.lastCall('updateMessage').args[0], {
    folder: 'Junk',
    uid: 8,
    action: 'move',
    targetFolder: 'Archive',
  })

  mail.reset()
  for (const bad of [
    { folder: 'INBOX', uid: 42, action: 'move' },
    { folder: 'INBOX', uid: 42, action: 'move', targetFolder: '   ' },
    { folder: 'INBOX', uid: 42, action: 'unknown' },
    { folder: 'INBOX', uid: 42 },
    { folder: 'INBOX', uid: 0, action: 'flag' },
    { folder: 'INBOX', uid: 42, action: 'flag', targetFolder: 42 },
    { folder: '', uid: 42, action: 'flag' },
  ]) {
    await rejectsWithCode(run('email_update_message', bad), 'INVALID_INPUT', JSON.stringify(bad))
  }
  assert.equal(mail.callsOf('updateMessage').length, 0)
})

test('工具名覆盖完整：解锁后正好 12 个 email_* 工具', () => {
  const { tools } = setup()
  assert.deepEqual([...tools.keys()].sort(), [...EMAIL_TOOL_NAMES].sort())
  assert.equal(tools.size, 12)
})

test('QA 批量：列表/读取/跨文件夹更新/发送/联系人批量与部分失败，逐项结果通过 output.schema', async () => {
  const { mail, contacts, tools, run } = setup({
    send: async (input) => {
      if (input.to === 'bad@qq.com') throw new EmailError('SMTP_ERROR', 'SMTP 发送失败')
      return {
        messageId: '<sent-x@qq.com>',
        accepted: ['a@qq.com'],
        rejected: [],
        response: '250 OK',
        savedToSent: true,
        sentFolder: 'Sent',
        draftDeleted: input.draftUid !== undefined,
        warnings: [],
      }
    },
  })
  const checkSchema = (name, value) => {
    assert.deepEqual(
      validateJsonSchemaValue(tools.get(name).output.schema, value, 'value'),
      [],
      `${name} 输出应通过 output.schema`,
    )
  }

  const listed = await run('email_list_messages', {
    items: [{ folder: 'INBOX' }, { folder: 'Drafts', limit: 5 }, { limit: 101 }],
  })
  assert.equal(listed.total, 3)
  assert.equal(listed.succeeded, 2)
  assert.equal(listed.failed, 1)
  assert.equal(listed.results[1].value.folder, 'Drafts')
  assert.equal(listed.results[2].error.code, 'INVALID_INPUT')
  assert.equal(mail.callsOf('listMessages').length, 2)
  checkSchema('email_list_messages', listed)

  const read = await run('email_read_message', {
    items: [{ folder: 'INBOX', uid: 42 }, { folder: 'Archive', uid: 42 }, { folder: 'INBOX', uid: 0 }],
  })
  assert.equal(read.total, 3)
  assert.equal(read.succeeded, 2)
  assert.equal(read.failed, 1)
  assert.equal(read.results[0].value.uid, 42)
  assert.equal(read.results[1].value.folder, 'Archive')
  assert.equal('html' in read.results[0].value, false, '批量读取也不返回 HTML')
  assert.equal(read.results[2].error.code, 'INVALID_INPUT')
  checkSchema('email_read_message', read)

  const updated = await run('email_update_message', {
    items: [
      { folder: 'INBOX', uid: 42, action: 'markRead' },
      { folder: 'Junk', uid: 7, action: 'move', targetFolder: 'Archive' },
      { folder: 'Archive', uid: 8, action: 'delete' },
      { folder: 'INBOX', uid: 9, action: 'move' },
    ],
  })
  assert.equal(updated.total, 4)
  assert.equal(updated.succeeded, 3)
  assert.equal(updated.failed, 1)
  assert.equal(updated.results[0].value.action, 'markRead')
  assert.equal(updated.results[1].value.movedTo, 'Archive')
  assert.equal(updated.results[2].value.deleted, true)
  assert.equal(updated.results[3].error.code, 'INVALID_INPUT')
  assert.equal(mail.callsOf('updateMessage').length, 3)
  checkSchema('email_update_message', updated)

  const sent = await run('email_send', {
    items: [{ to: 'a@qq.com', text: '1' }, { to: 'bad@qq.com', text: '2' }, { draftUid: 5 }],
  })
  assert.equal(sent.total, 3)
  assert.equal(sent.succeeded, 2)
  assert.equal(sent.failed, 1)
  assert.equal(sent.results[1].error.code, 'SMTP_ERROR')
  assert.equal(sent.results[2].value.draftDeleted, true)
  assert.equal(mail.callsOf('send').length, 3)
  checkSchema('email_send', sent)

  const created = await run('email_create_contact', {
    items: [{ name: '甲' }, { name: '' }, { name: '乙' }],
  })
  assert.equal(created.total, 3)
  assert.equal(created.succeeded, 2)
  assert.equal(created.failed, 1)
  assert.equal(created.results[0].value.name, '甲')
  assert.equal(created.results[1].error.code, 'INVALID_INPUT')
  assert.equal(contacts.callsOf('createContact').length, 2)
  checkSchema('email_create_contact', created)

  const deleted = await run('email_delete_contact', {
    items: [{ id: CONTACT_ID }, { id: 'bad!' }, { id: CONTACT_ID }],
  })
  assert.equal(deleted.total, 3)
  assert.equal(deleted.succeeded, 2)
  assert.equal(deleted.failed, 1)
  assert.equal(deleted.results[0].value.id, CONTACT_ID)
  assert.equal(deleted.results[1].error.code, 'INVALID_INPUT')
  assert.equal(contacts.callsOf('deleteContact').length, 2)
  checkSchema('email_delete_contact', deleted)
})
