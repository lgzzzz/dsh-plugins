/**
 * QA 独立验收：`MailService`（真实实现）在内存假 IMAP/SMTP 上的行为。
 *
 * 覆盖不依赖真实 QQ 的关键承诺：
 *   - 固定服务器配置（imap.qq.com:993 / smtp.qq.com:465 TLS，user=地址、pass=授权码）；
 *   - 文件夹用途与排序、列表分页/未读/搜索（含搜索不可用降级）、不拉正文；
 *   - 读取 MIME、附件、默认标已读与 markSeen=false；错误码；
 *   - 草稿新建/更新（先追加后删旧、失败 warning）、readDraft 还原附件与引用头；
 *   - 回复两步（prepareReply / saveDraft）；
 *   - 发送：Bcc 只进信封、Sent 追加同一份 MIME 带 \Seen、失败 warning、草稿删除与失败、
 *     SMTP 失败脱敏；
 *   - 更新邮件 6 种 action；连接复用/空闲断开/重连/保存账户关闭旧连接；
 *   - 任何错误消息 / warnings 都不含授权码。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { buildMimeMessage, parseRawMail } from '../../src/host/mime.ts'
import { createMailService } from '../../src/host/mail-service.ts'
import { EmailError } from '../../src/host/errors.ts'
import { ACCOUNT_RECORD_KEY, MAX_PAGE_SIZE } from '../../src/protocol.ts'
import { createFakeServer, createMemoryCredentials } from './fake-imap.mjs'

const SECRET = 'qq-auth-code-SECRET-9f3a'
const ACCOUNT = { address: 'user@qq.com', authCode: SECRET, displayName: '用户' }

/** 建一个已配置账户的服务 + 默认文件夹。 */
function setup(options = {}) {
  const server = createFakeServer()
  server.addFolder('INBOX', { name: '收件箱' })
  server.addFolder('Drafts', { name: '草稿箱' })
  server.addFolder('Sent', { name: '已发送' })
  server.addFolder('Trash', { name: '已删除' })
  server.addFolder('Junk', { name: '垃圾邮件' })
  server.addFolder('Archive', { name: '归档' })
  server.addFolder('Custom', { name: '自定义文件夹' })

  const credentials = options.credentials ?? createMemoryCredentials({
    [ACCOUNT_RECORD_KEY]: {
      kind: 'grant',
      payload: { ...ACCOUNT, updatedAt: '2026-12-15T00:00:00.000Z' },
    },
  })
  const warnings = []
  const service = createMailService({
    credentials,
    env: {},
    now: () => new Date('2026-12-15T08:00:00.000Z'),
    onWarn: (message) => warnings.push(message),
    imapFactory: server.createImapFactory(),
    smtpFactory: server.createSmtpFactory(),
    idleTimeoutMs: 0,
    ...(options.serviceOptions ?? {}),
  })
  return { service, server, credentials, warnings }
}

/** 用真实 MIME 构造器生成 raw，并给出与它一致的 IMAP 摘要函数。 */
async function makeRaw(fields = {}) {
  const built = await buildMimeMessage({
    account: { address: fields.from ?? 'sender@qq.com', displayName: fields.fromName ?? '发件人' },
    to: fields.to ?? [{ name: '', address: 'user@qq.com' }],
    cc: fields.cc ?? [],
    bcc: fields.bcc ?? [],
    subject: fields.subject ?? '主题',
    text: fields.text ?? '正文',
    attachments: fields.attachments ?? [],
    date: fields.date ?? new Date('2026-12-15T08:00:00.000Z'),
    inReplyTo: fields.inReplyTo,
    references: fields.references,
    messageId: fields.messageId,
  })
  return built.raw
}

/** 往文件夹加一封邮件，并附上 IMAP 摘要所需的 envelope / bodyStructure / flags。 */
async function addMail(server, folder, fields = {}) {
  const source = fields.source ?? await makeRaw(fields)
  const seen = fields.seen ?? false
  const flagged = fields.flagged ?? false
  const attachments = fields.attachments ?? []
  const envelope = {
    date: fields.date ?? new Date('2026-12-15T08:00:00.000Z'),
    subject: fields.subject ?? '主题',
    messageId: fields.messageId,
    inReplyTo: fields.inReplyTo,
    from: fields.envelopeFrom ?? [{ name: fields.fromName ?? '发件人', address: fields.from ?? 'sender@qq.com' }],
    to: fields.envelopeTo ?? [{ name: '', address: 'user@qq.com' }],
    cc: fields.envelopeCc ?? [],
  }
  const bodyStructure = attachments.length > 0
    ? {
        type: 'multipart/mixed',
        childNodes: [
          { type: 'text/plain' },
          {
            type: 'application/pdf',
            disposition: 'attachment',
            dispositionParameters: { filename: attachments[0].filename },
          },
        ],
      }
    : { type: 'text/plain' }
  return server.addMessage(folder, {
    uid: fields.uid,
    flags: [...(seen ? ['\\Seen'] : []), ...(flagged ? ['\\Flagged'] : [])],
    envelope,
    internalDate: fields.date ?? new Date('2026-12-15T08:00:00.000Z'),
    size: source.length,
    bodyStructure,
    source,
  })
}

function assertNoSecret(value, label = 'value') {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  assert.ok(!text.includes(SECRET), `${label} 不得包含授权码`)
}

/* ------------------------------------------------------------------ 账户与连接 */

test('固定连接参数（QQ TLS 服务器）；未配置时 NOT_CONFIGURED 且不建连接', async () => {
  const empty = setup({ credentials: createMemoryCredentials() })
  assert.equal((await empty.service.accountSummary()).configured, false)
  await assert.rejects(empty.service.listFolders(), (error) => {
    assert.ok(error instanceof EmailError)
    assert.equal(error.code, 'NOT_CONFIGURED')
    return true
  })
  assert.equal(empty.server.connections.length, 0, '未配置账户不应建立 IMAP 连接')
  const tested = await empty.service.testConnection()
  assert.equal(tested.ok, false)
  assert.equal(tested.imap.ok, false)
  assert.equal(tested.smtp.ok, false)
  assert.equal(empty.server.connections.length, 0, '未配置账户的 testConnection 不建连接')

  const app = setup()
  await app.service.listFolders()
  assert.equal(app.server.connections.length, 1)
  assert.deepEqual(app.server.configs.imap[0], {
    host: 'imap.qq.com',
    port: 993,
    secure: true,
    user: ACCOUNT.address,
    pass: SECRET,
  })
  // 摘要永不包含授权码。
  const summary = await app.service.accountSummary()
  assert.equal(summary.configured, true)
  assert.equal(summary.address, ACCOUNT.address)
  assert.equal(summary.authCodeSet, true)
  assert.equal(summary.source, 'credentials')
  assert.equal(Object.hasOwn(summary, 'authCode'), false)
  assertNoSecret(summary, 'accountSummary')
})

test('文件夹：特殊用途/名称识别、固定排序、计数；LIST-STATUS 不支持时退回 STATUS', async () => {
  const app = setup()
  const { server } = app
  await addMail(server, 'INBOX', { uid: 1, seen: false, subject: '未读一' })
  await addMail(server, 'INBOX', { uid: 2, seen: true, subject: '已读二' })
  await addMail(server, 'Drafts', { uid: 3, seen: false })
  await addMail(server, 'Custom', { uid: 4, seen: false })

  // 换成特殊用途标记而不是中文名，验证 specialUse 路径。
  server.folderOf('Sent').specialUse = '\\Sent'
  server.folderOf('Trash').flags = ['\\Trash']
  server.folderOf('Junk').specialUse = '\\Junk'
  server.folderOf('Archive').flags = ['\\Archive']
  server.folderOf('Drafts').name = 'Drafts'
  server.folderOf('Drafts').specialUse = '\\Drafts'
  server.folderOf('INBOX').name = 'INBOX'
  server.folderOf('Custom').name = '我的文件夹'

  const folders = await app.service.listFolders()
  assert.deepEqual(folders.map((folder) => folder.path), ['INBOX', 'Drafts', 'Sent', 'Trash', 'Junk', 'Archive', 'Custom'])
  assert.deepEqual(folders.map((folder) => folder.role), ['inbox', 'drafts', 'sent', 'trash', 'junk', 'archive', 'other'])
  const inbox = folders[0]
  assert.equal(inbox.total, 2)
  assert.equal(inbox.unread, 1)
  assert.equal(folders[1].total, 1)
  assert.equal(folders[1].unread, 1)
  assert.equal(folders[6].name, '我的文件夹')
  assert.equal(folders[6].delimiter, '/')

  // 正常路径用 LIST + statusQuery。
  assert.ok(server.imapCalls.some((call) => call.method === 'list' && call.withStatus === true))
  assert.equal(server.imapCalls.some((call) => call.method === 'status'), false)

  // LIST-STATUS 不可用：退回 list() + 逐文件夹 status()。
  const fallback = setup()
  fallback.server.state.listStatusUnsupported = true
  await addMail(fallback.server, 'INBOX', { uid: 1, seen: false })
  await addMail(fallback.server, 'INBOX', { uid: 2, seen: true })
  const fallbackFolders = await fallback.service.listFolders()
  assert.equal(fallbackFolders.length, 7)
  assert.equal(fallbackFolders[0].path, 'INBOX')
  assert.equal(fallbackFolders[0].total, 2)
  assert.equal(fallbackFolders[0].unread, 1)
  assert.ok(fallback.server.imapCalls.some((call) => call.method === 'list' && call.withStatus === false))
  assert.equal(fallback.server.imapCalls.filter((call) => call.method === 'status').length, 7)
})

test('错误归一与脱敏：IMAP 登录/操作失败都不泄露授权码', async () => {
  const app = setup()
  // 登录失败（上游错误消息里故意带授权码）。
  app.server.state.connectError = Object.assign(new Error(`LOGIN failed for password ${SECRET}`), {
    code: 'EAUTH',
    authenticationFailed: true,
  })
  await assert.rejects(app.service.listFolders(), (error) => {
    assert.ok(error instanceof EmailError)
    assert.equal(error.code, 'IMAP_ERROR')
    assert.match(error.message, /IMAP 登录失败/)
    assert.match(error.message, /授权码不是 QQ 密码/)
    assertNoSecret(error.message, 'IMAP 登录错误')
    return true
  })

  // 连接测试分别报告 IMAP / SMTP，错误消息脱敏。
  app.server.state.smtpVerifyError = Object.assign(new Error(`SMTP AUTH failed: ${SECRET}`), { code: 'EAUTH' })
  const tested = await app.service.testConnection({ address: 'user@qq.com', authCode: SECRET })
  assert.equal(tested.ok, false)
  assert.equal(tested.imap.ok, false)
  assert.equal(tested.smtp.ok, false)
  assert.match(tested.imap.message, /IMAP 登录失败/)
  assert.match(tested.smtp.message, /SMTP 登录失败/)
  assertNoSecret(tested, 'testConnection 结果')

  // 连接建立后的普通操作失败：消息里的授权码被替换成 ***。
  const app2 = setup()
  await addMail(app2.server, 'INBOX', { uid: 1, subject: '触发抓取' })
  await app2.service.listFolders()
  app2.server.state.connectError = null
  app2.server.state.fetchError = new Error(`server exploded while using ${SECRET}`)
  await assert.rejects(app2.service.listMessages({ folder: 'INBOX' }), (error) => {
    assert.ok(error instanceof EmailError)
    assert.equal(error.code, 'IMAP_ERROR')
    assert.match(error.message, /IMAP 操作失败/)
    assert.ok(!error.message.includes(SECRET), 'IMAP 操作错误不得包含授权码')
    return true
  })
  assertNoSecret(app2.warnings, 'warnings')
})

test('连接测试成功路径：IMAP connect/logout/close，SMTP verify/close', async () => {
  const app = setup()
  const tested = await app.service.testConnection({
    address: 'user@qq.com',
    authCode: SECRET,
  })
  assert.deepEqual(tested, {
    ok: true,
    imap: { ok: true, message: 'IMAP 连接与认证成功' },
    smtp: { ok: true, message: 'SMTP 连接与认证成功' },
  })
  assert.ok(app.server.imapCalls.some((call) => call.method === 'connect'))
  assert.ok(app.server.imapCalls.some((call) => call.method === 'logout'))
  assert.ok(app.server.imapCalls.some((call) => call.method === 'close'))
  assert.ok(app.server.smtpCalls.some((call) => call.method === 'verify'))
  assert.ok(app.server.smtpCalls.some((call) => call.method === 'close'))
  assert.deepEqual(app.server.configs.smtp[0], {
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    user: ACCOUNT.address,
    pass: SECRET,
  })

  // 未配置时即使传了地址缺授权码 → INVALID_INPUT。
  const empty = setup({ credentials: createMemoryCredentials() })
  await assert.rejects(
    empty.service.testConnection({ address: 'user@qq.com' }),
    (error) => error instanceof EmailError && error.code === 'INVALID_INPUT',
  )
})

/* ------------------------------------------------------------------ 列表 */

test('listMessages：默认最新在前、分页、不拉正文、limit 上限截断', async () => {
  const app = setup()
  const { server } = app
  await addMail(server, 'INBOX', { uid: 1, subject: '普通邮件 1', seen: true, text: 'hello one' })
  await addMail(server, 'INBOX', { uid: 2, subject: '未读邮件', seen: false, text: '正文包含 报价 关键词', from: 'b@qq.com' })
  await addMail(server, 'INBOX', { uid: 3, subject: '报价单 2026', seen: true, text: 'see attached', flagged: true })
  await addMail(server, 'INBOX', { uid: 4, subject: '发票', seen: false, text: 'invoice', from: 'd@qq.com' })
  await addMail(server, 'INBOX', { uid: 5, subject: '欢迎', seen: true, text: 'welcome' })

  server.imapCalls.length = 0
  const first = await app.service.listMessages({})
  assert.equal(first.folder, 'INBOX')
  assert.equal(first.total, 5)
  assert.equal(first.matched, 5)
  assert.equal(first.offset, 0)
  assert.equal(first.limit, 25)
  assert.deepEqual(first.messages.map((message) => message.uid), [5, 4, 3, 2, 1], '最新（UID 最大）在前')
  assert.equal(first.messages[3].seen, false)
  assert.equal(first.messages[2].flagged, true)
  assert.equal(first.messages[0].subject, '欢迎')
  assert.equal(first.messages[0].folder, 'INBOX')
  assert.deepEqual(first.messages[0].from, [{ name: '发件人', address: 'sender@qq.com' }])
  assert.equal(typeof first.messages[0].size, 'number')
  assert.ok(first.messages[0].date === null || typeof first.messages[0].date === 'string')
  assert.ok(!Object.hasOwn(first.messages[0], 'text'), '列表项不含正文')
  // 普通列表不拉 source。
  const listFetches = server.imapCalls.filter((call) => call.method === 'fetch')
  assert.ok(listFetches.length > 0)
  for (const call of listFetches) {
    assert.equal(call.query.source, undefined, '普通列表 FETCH 不应请求 source（正文）')
    assert.equal(call.query.envelope, true)
    assert.equal(call.query.bodyStructure, true)
  }

  // 分页：limit=2 offset=1 → 第 4、3 新（UID 4,3）。
  const page = await app.service.listMessages({ folder: 'INBOX', limit: 2, offset: 1 })
  assert.deepEqual(page.messages.map((message) => message.uid), [4, 3])
  assert.equal(page.offset, 1)
  assert.equal(page.limit, 2)
  assert.equal(page.total, 5)
  assert.equal(page.matched, 5)

  const beyond = await app.service.listMessages({ folder: 'INBOX', limit: 2, offset: 10 })
  assert.deepEqual(beyond.messages, [])
  assert.equal(beyond.total, 5)

  const clamped = await app.service.listMessages({ folder: 'INBOX', limit: 1000 })
  assert.equal(clamped.limit, MAX_PAGE_SIZE, '服务把 limit 截断到最大页大小')
  assert.equal(clamped.messages.length, 5)

  await assert.rejects(app.service.listMessages({ folder: 'INBOX', limit: 0 }), (error) => error.code === 'INVALID_INPUT')
  await assert.rejects(app.service.listMessages({ folder: 'INBOX', offset: -1 }), (error) => error.code === 'INVALID_INPUT')
  await assert.rejects(app.service.listMessages({ folder: 'Missing' }), (error) => error.code === 'FOLDER_NOT_FOUND')
})

test('listMessages：unreadOnly 与搜索走 IMAP SEARCH；matched 是筛选后总数', async () => {
  const app = setup()
  const { server } = app
  await addMail(server, 'INBOX', { uid: 1, subject: '普通邮件 1', seen: true, text: 'hello one' })
  await addMail(server, 'INBOX', { uid: 2, subject: '未读邮件', seen: false, text: '正文包含 报价 关键词', from: 'b@qq.com' })
  await addMail(server, 'INBOX', { uid: 3, subject: '报价单 2026', seen: true, text: 'see attached' })
  await addMail(server, 'INBOX', { uid: 4, subject: '发票', seen: false, text: 'invoice', from: 'd@qq.com' })

  // unreadOnly：SEARCH seen=false → UID 2、4。
  server.imapCalls.length = 0
  const unread = await app.service.listMessages({ folder: 'INBOX', unreadOnly: true })
  assert.equal(unread.total, 4)
  assert.equal(unread.matched, 2)
  assert.deepEqual(unread.messages.map((message) => message.uid), [4, 2])
  const searchCall = server.imapCalls.find((call) => call.method === 'search')
  assert.deepEqual(searchCall.query, { seen: false })
  assert.equal(searchCall.uid, true)
  // 取摘要用 uid 集合拉，且不拉正文。
  const fetchCalls = server.imapCalls.filter((call) => call.method === 'fetch')
  assert.ok(fetchCalls.some((call) => call.uid === true && call.range === '2,4'))
  assert.ok(fetchCalls.every((call) => call.query.source === undefined))

  // 搜索：主题命中 3，正文命中 2；分页后 matched 仍为 2。
  server.imapCalls.length = 0
  const searched = await app.service.listMessages({ folder: 'INBOX', query: '报价', limit: 1, offset: 0 })
  assert.equal(searched.matched, 2, 'matched 应是筛选后的总数，不是本页条数')
  assert.deepEqual(searched.messages.map((message) => message.uid), [3])
  const searchTextCall = server.imapCalls.find((call) => call.method === 'search')
  assert.deepEqual(searchTextCall.query, {
    or: [{ subject: '报价' }, { from: '报价' }, { body: '报价' }],
  })

  // unreadOnly + query：只有 UID 2。
  const combined = await app.service.listMessages({ folder: 'INBOX', unreadOnly: true, query: '报价' })
  assert.equal(combined.matched, 1)
  assert.deepEqual(combined.messages.map((message) => message.uid), [2])

  // 无匹配。
  const none = await app.service.listMessages({ folder: 'INBOX', query: '不存在的词' })
  assert.equal(none.matched, 0)
  assert.deepEqual(none.messages, [])
})

test('listMessages：IMAP 搜索不可用（BAD / false）时本地降级，matched 与分页仍准确', async () => {
  for (const mode of ['searchUnsupported', 'searchReturnsFalse']) {
    const app = setup()
    const { server } = app
    server.state[mode] = true
    await addMail(server, 'INBOX', { uid: 1, subject: '普通邮件 1', seen: true, text: 'hello one' })
    await addMail(server, 'INBOX', { uid: 2, subject: '未读邮件', seen: false, text: '正文包含 报价 关键词', from: 'b@qq.com' })
    await addMail(server, 'INBOX', { uid: 3, subject: '报价单 2026', seen: true, text: 'see attached' })
    await addMail(server, 'INBOX', { uid: 4, subject: '发票', seen: false, text: 'invoice', from: 'd@qq.com' })

    server.imapCalls.length = 0
    const searched = await app.service.listMessages({ folder: 'INBOX', query: '报价', limit: 1 })
    assert.equal(searched.total, 4, mode)
    assert.equal(searched.matched, 2, `${mode}：正文命中 + 主题命中，matched 应准确`)
    assert.deepEqual(searched.messages.map((message) => message.uid), [3], `${mode}：最新在前并分页`)
    const fetchCalls = server.imapCalls.filter((call) => call.method === 'fetch')
    assert.ok(
      fetchCalls.some((call) => call.range === '1:*' && call.query.source === undefined),
      `${mode}：降级先流式取摘要（不拉正文）`,
    )
    assert.ok(
      fetchCalls.some((call) => call.query.source === true && call.uid === true),
      `${mode}：正文候选按 UID 分批拉 source 扫描全文`,
    )

    // unreadOnly + query 降级：只剩 UID 2。
    const unreadOnly = await app.service.listMessages({ folder: 'INBOX', unreadOnly: true, query: '报价' })
    assert.equal(unreadOnly.matched, 1, mode)
    assert.deepEqual(unreadOnly.messages.map((message) => message.uid), [2], mode)

    // 仅 unreadOnly 降级：不拉 source。
    server.imapCalls.length = 0
    const onlyUnread = await app.service.listMessages({ folder: 'INBOX', unreadOnly: true })
    assert.equal(onlyUnread.matched, 2, mode)
    assert.deepEqual(onlyUnread.messages.map((message) => message.uid), [4, 2], mode)
    const unreadFetch = server.imapCalls.filter((call) => call.method === 'fetch')
    assert.ok(unreadFetch.every((call) => call.query.source === undefined), `${mode}：纯未读筛选不需正文`)
  }
})

/* ------------------------------------------------------------------ 读取 */

test('readMessage：解析主题/正文/附件、默认标已读、markSeen=false、NOT_FOUND/FOLDER_NOT_FOUND', async () => {
  const app = setup()
  const { server } = app
  const pdfBytes = Buffer.from('%PDF-1.4 qa bytes')
  const built = await buildMimeMessage({
    account: { address: 'sender@qq.com', displayName: '发件人' },
    to: [{ name: '', address: 'user@qq.com' }],
    cc: [{ name: '', address: 'cc@qq.com' }],
    bcc: [],
    subject: '测试邮件主题',
    text: '正文第一行\n第二行',
    attachments: [{ filename: '测试 附件.pdf', contentType: 'application/pdf', content: pdfBytes }],
    date: new Date('2026-12-15T08:00:00.000Z'),
    inReplyTo: '<prev@qq.com>',
    references: ['<root@qq.com>', '<prev@qq.com>'],
  })
  server.addMessage('INBOX', {
    uid: 42,
    flags: [],
    envelope: {
      date: new Date('2026-12-15T08:00:00.000Z'),
      subject: '测试邮件主题',
      messageId: built.messageId,
      from: [{ name: '发件人', address: 'sender@qq.com' }],
      to: [{ name: '', address: 'user@qq.com' }],
    },
    size: built.raw.length,
    bodyStructure: {
      type: 'multipart/mixed',
      childNodes: [{ type: 'text/plain' }, { type: 'application/pdf', disposition: 'attachment' }],
    },
    source: built.raw,
  })
  await addMail(server, 'INBOX', { uid: 43, subject: '第二封', seen: false, text: '第二封正文' })

  const detail = await app.service.readMessage('INBOX', 42)
  assert.equal(detail.uid, 42)
  assert.equal(detail.folder, 'INBOX')
  assert.equal(detail.subject, '测试邮件主题')
  assert.deepEqual(detail.from, [{ name: '发件人', address: 'sender@qq.com' }])
  assert.deepEqual(detail.to, [{ name: '', address: 'user@qq.com' }])
  assert.deepEqual(detail.cc, [{ name: '', address: 'cc@qq.com' }])
  assert.equal(detail.text.replace(/\r\n/g, '\n').trim(), '正文第一行\n第二行')
  assert.equal(detail.html, null)
  assert.equal(detail.messageId, built.messageId)
  assert.equal(detail.inReplyTo, '<prev@qq.com>')
  assert.deepEqual(detail.references, ['<root@qq.com>', '<prev@qq.com>'])
  assert.equal(detail.hasAttachments, true)
  assert.equal(detail.attachments.length, 1)
  assert.deepEqual(detail.attachments[0], {
    index: 0,
    filename: '测试 附件.pdf',
    contentType: 'application/pdf',
    size: pdfBytes.length,
    inline: false,
  })
  assert.equal(detail.seen, true, '默认读取后标记为已读')
  const addCall = server.imapCalls.filter((call) => call.method === 'messageFlagsAdd')
  assert.equal(addCall.length, 1)
  assert.deepEqual(addCall[0].flags, ['\\Seen'])
  assert.equal(addCall[0].uid, true)
  assert.equal(server.messagesOf('INBOX').find((message) => message.uid === 42).flags.has('\\Seen'), true)

  // markSeen=false：不标已读、不调用 messageFlagsAdd。
  server.imapCalls.length = 0
  const unmarked = await app.service.readMessage('INBOX', 43, { markSeen: false })
  assert.equal(unmarked.seen, false)
  assert.equal(server.imapCalls.filter((call) => call.method === 'messageFlagsAdd').length, 0)
  assert.equal(server.messagesOf('INBOX').find((message) => message.uid === 43).flags.has('\\Seen'), false)

  // 已读邮件再次读取不重复标记。
  const again = await app.service.readMessage('INBOX', 42)
  assert.equal(again.seen, true)
  assert.equal(server.imapCalls.filter((call) => call.method === 'messageFlagsAdd').length, 0)

  await assert.rejects(app.service.readMessage('INBOX', 999), (error) => {
    assert.ok(error instanceof EmailError)
    assert.equal(error.code, 'NOT_FOUND')
    return true
  })
  await assert.rejects(app.service.readMessage('NoSuchFolder', 1), (error) => {
    assert.ok(error instanceof EmailError)
    assert.equal(error.code, 'FOLDER_NOT_FOUND')
    return true
  })

  // 附件按 index 重新拉取并返回字节。
  const download = await app.service.readAttachment('INBOX', 42, 0)
  assert.equal(download.filename, '测试 附件.pdf')
  assert.equal(download.contentType, 'application/pdf')
  assert.deepEqual(download.content, pdfBytes)
  await assert.rejects(app.service.readAttachment('INBOX', 42, 5), (error) => error.code === 'NOT_FOUND')
  await assert.rejects(app.service.readAttachment('INBOX', 999, 0), (error) => error.code === 'NOT_FOUND')
})

/* ------------------------------------------------------------------ 草稿与回复 */

test('草稿：saveDraft 新建/更新（追加后删旧、失败 warning）；readDraft 还原附件与引用头', async () => {
  const app = setup()
  const { server } = app
  const pdfBytes = Buffer.from('%PDF-1.4 draft attachment')
  const attachment = { filename: '测试 附件.pdf', contentType: 'application/pdf', dataBase64: pdfBytes.toString('base64') }
  const input = {
    to: 'a@qq.com',
    cc: 'c@qq.com',
    bcc: 'bcc@qq.com',
    subject: '草稿主题',
    text: '草稿正文\n第二行',
    attachments: [attachment],
    inReplyTo: '<prev@qq.com>',
    references: ['<prev@qq.com>', '<root@qq.com>'],
  }

  const saved = await app.service.saveDraft(input)
  assert.equal(saved.folder, 'Drafts')
  assert.equal(saved.replacedUid, null)
  assert.deepEqual(saved.warnings, [])
  assert.equal(typeof saved.uid, 'number')
  const appendCalls = server.imapCalls.filter((call) => call.method === 'append')
  assert.equal(appendCalls.length, 1)
  assert.equal(appendCalls[0].path, 'Drafts')
  assert.deepEqual(appendCalls[0].flags, ['\\Draft', '\\Seen'])
  assert.equal(server.smtpCalls.length, 0, '保存草稿不应走 SMTP')

  // 草稿留在服务器上：保留 Bcc 头以便再次编辑；附件中文名正确。
  const appended = server.messagesOf('Drafts').find((message) => message.uid === saved.uid)
  assert.ok(appended !== undefined)
  assert.equal(appended.flags.has('\\Draft'), true)
  assert.equal(appended.flags.has('\\Seen'), true)
  const parsedRaw = await parseRawMail(appended.source)
  assert.equal(parsedRaw.subject, '草稿主题')
  assert.deepEqual(parsedRaw.bcc, [{ name: '', address: 'bcc@qq.com' }])
  assert.equal(parsedRaw.attachments[0].filename, '测试 附件.pdf')
  assert.deepEqual(parsedRaw.attachments[0].content, pdfBytes)

  // readDraft：带回完整 base64 附件与引用头。
  const draft = await app.service.readDraft('Drafts', saved.uid)
  assert.equal(draft.draftUid, saved.uid)
  assert.equal(draft.folder, 'Drafts')
  assert.equal(draft.to, 'a@qq.com')
  assert.equal(draft.cc, 'c@qq.com')
  assert.equal(draft.bcc, 'bcc@qq.com')
  assert.equal(draft.subject, '草稿主题')
  assert.equal(draft.text.replace(/\r\n/g, '\n').trim(), '草稿正文\n第二行')
  assert.deepEqual(draft.attachments, [{ filename: '测试 附件.pdf', contentType: 'application/pdf', dataBase64: attachment.dataBase64 }])
  assert.equal(draft.inReplyTo, '<prev@qq.com>')
  assert.deepEqual(draft.references, ['<prev@qq.com>', '<root@qq.com>'])

  // 省略 folder 时按 role=drafts 找草稿箱。
  const inferred = await app.service.readDraft('', saved.uid)
  assert.equal(inferred.draftUid, saved.uid)
  assert.equal(inferred.folder, 'Drafts')

  // 更新草稿：先追加新副本，再删除旧 UID，返回 replacedUid。
  const updated = await app.service.saveDraft({ ...input, subject: '改过的草稿', draftUid: saved.uid })
  assert.equal(updated.replacedUid, saved.uid)
  assert.notEqual(updated.uid, saved.uid)
  assert.deepEqual(updated.warnings, [])
  assert.equal(server.messagesOf('Drafts').some((message) => message.uid === saved.uid), false, '旧草稿应被删除')
  assert.equal(server.messagesOf('Drafts').some((message) => message.uid === updated.uid), true)
  assert.equal(server.imapCalls.filter((call) => call.method === 'messageDelete').length, 1)

  // 旧草稿删除失败：新草稿仍保存成功，只记 warning，replacedUid=null。
  server.state.deleteShouldFail = true
  const keptBoth = await app.service.saveDraft({ ...input, subject: '第三版', draftUid: updated.uid })
  server.state.deleteShouldFail = false
  assert.equal(keptBoth.replacedUid, null)
  assert.equal(keptBoth.warnings.length, 1)
  assert.match(keptBoth.warnings[0], /旧草稿/)
  assert.ok(server.messagesOf('Drafts').some((message) => message.uid === updated.uid), '旧草稿仍在（删除失败）')
  assert.ok(server.messagesOf('Drafts').some((message) => message.uid === keptBoth.uid), '新草稿已保存')
  assertNoSecret(keptBoth.warnings, 'warnings')

  // 没有草稿箱文件夹 → FOLDER_NOT_FOUND。
  const noDrafts = setup()
  noDrafts.server.folders.delete('Drafts')
  await assert.rejects(noDrafts.service.saveDraft(input), (error) => {
    assert.ok(error instanceof EmailError)
    assert.equal(error.code, 'FOLDER_NOT_FOUND')
    return true
  })

  // 无收件人的草稿允许保存（发送时才要求收件人）。
  const bare = await app.service.saveDraft({ to: '', text: '没有收件人' })
  assert.equal(typeof bare.uid, 'number')
})

test('回复：prepareReply 不保存/不标已读；prepareReply + saveDraft 把用户 text 拼在引用前并保存草稿', async () => {
  const app = setup()
  const { server } = app
  await addMail(server, 'INBOX', {
    uid: 42,
    subject: '季度 报告',
    from: 'sender@qq.com',
    fromName: '发件人',
    envelopeFrom: [{ name: '发件人', address: 'sender@qq.com' }],
    envelopeTo: [
      { name: '', address: 'user@qq.com' },
      { name: '', address: 'other@qq.com' },
    ],
    envelopeCc: [{ name: '', address: 'cc@qq.com' }],
    to: [
      { name: '', address: 'user@qq.com' },
      { name: '', address: 'other@qq.com' },
    ],
    cc: [{ name: '', address: 'cc@qq.com' }],
    text: '原文第一行\n原文第二行',
    seen: false,
    inReplyTo: '<root@qq.com>',
    references: ['<root@qq.com>'],
  })
  const messageId = (await app.service.readMessage('INBOX', 42, { markSeen: false })).messageId
  assert.ok(messageId !== null)

  server.imapCalls.length = 0
  const prepared = await app.service.prepareReply({ folder: 'INBOX', uid: 42, mode: 'replyAll', locale: 'en' })
  assert.equal(prepared.to, '发件人 <sender@qq.com>')
  assert.equal(prepared.cc, 'other@qq.com, cc@qq.com')
  assert.equal(prepared.subject, 'Re: 季度 报告')
  assert.equal(prepared.inReplyTo, messageId)
  assert.deepEqual(prepared.references, ['<root@qq.com>', messageId])
  assert.ok(prepared.text.includes('Original Message'))
  assert.ok(prepared.text.includes('From: 发件人 <sender@qq.com>'))
  assert.ok(prepared.text.includes('> 原文第一行'))
  assert.equal(server.imapCalls.filter((call) => call.method === 'append').length, 0, 'prepareReply 不保存草稿')
  assert.equal(server.imapCalls.filter((call) => call.method === 'messageFlagsAdd').length, 0, 'prepareReply 不应标记已读')

  // prepareReply + saveDraft 两步：用户新写内容在引用前，附件一起进草稿。
  const attachment = { filename: '说明.txt', contentType: 'text/plain', dataBase64: Buffer.from('reply file').toString('base64') }
  const replyPrepared = await app.service.prepareReply({
    folder: 'INBOX',
    uid: 42,
    mode: 'reply',
    text: '收到，马上处理。',
    locale: 'zh',
  })
  const saved = await app.service.saveDraft({
    to: replyPrepared.to,
    cc: replyPrepared.cc,
    bcc: replyPrepared.bcc,
    subject: replyPrepared.subject,
    text: replyPrepared.text,
    attachments: [attachment],
    inReplyTo: replyPrepared.inReplyTo,
    references: replyPrepared.references,
  })
  assert.equal(saved.folder, 'Drafts')
  assert.equal(saved.replacedUid, null)
  assert.equal(server.imapCalls.filter((call) => call.method === 'messageFlagsAdd').length, 0)
  const draftMessage = server.messagesOf('Drafts').find((message) => message.uid === saved.uid)
  assert.ok(draftMessage !== undefined)
  const parsed = await parseRawMail(draftMessage.source)
  assert.equal(parsed.subject, 'Re: 季度 报告')
  assert.ok(parsed.text.startsWith('收到，马上处理。\n\n'), '用户新写内容在引用之前')
  assert.ok(parsed.text.includes('原始邮件'))
  assert.ok(parsed.text.includes('> 原文第一行'))
  assert.equal(parsed.attachments.length, 1)
  assert.equal(parsed.attachments[0].filename, '说明.txt')
  assert.equal(parsed.inReplyTo, messageId)

  // 更新已有回复草稿：draftUid 生效。
  const forwardPrepared = await app.service.prepareReply({
    folder: 'INBOX',
    uid: 42,
    mode: 'forward',
    text: 'FYI',
  })
  const replaced = await app.service.saveDraft({
    to: forwardPrepared.to,
    cc: forwardPrepared.cc,
    bcc: forwardPrepared.bcc,
    subject: forwardPrepared.subject,
    text: forwardPrepared.text,
    attachments: forwardPrepared.attachments,
    inReplyTo: forwardPrepared.inReplyTo,
    references: forwardPrepared.references,
    draftUid: saved.uid,
  })
  assert.equal(replaced.replacedUid, saved.uid)
  assert.equal(server.messagesOf('Drafts').some((message) => message.uid === saved.uid), false)
})

/* ------------------------------------------------------------------ 发送 */

test('发送：Bcc 只进 SMTP 信封；Sent 追加同一份 MIME 带 \\Seen；返回完整 SendResult', async () => {
  const app = setup()
  const { server } = app
  const result = await app.service.send({
    to: 'a@qq.com',
    cc: 'c@qq.com',
    bcc: 'bcc@qq.com',
    subject: '发送主题 测试',
    text: '发送正文',
  })
  assert.match(result.messageId, /^<[^<>@]+@qq\.com>$/)
  assert.deepEqual([...result.accepted].sort(), ['a@qq.com', 'bcc@qq.com', 'c@qq.com'])
  assert.deepEqual(result.rejected, [])
  assert.equal(result.response, '250 OK')
  assert.equal(result.savedToSent, true)
  assert.equal(result.sentFolder, 'Sent')
  assert.equal(result.draftDeleted, false)
  assert.deepEqual(result.warnings, [])

  // SMTP 信封包含密送，邮件头不含。
  const sendMail = server.smtpCalls.find((call) => call.method === 'sendMail')
  assert.ok(sendMail !== undefined)
  assert.equal(sendMail.envelope.from, 'user@qq.com')
  assert.deepEqual([...sendMail.envelope.to].sort(), ['a@qq.com', 'bcc@qq.com', 'c@qq.com'])
  const rawText = sendMail.raw.toString('utf8')
  assert.equal(/^bcc:/im.test(rawText), false, '发送的邮件头不应出现 Bcc')
  assert.ok(!rawText.includes('bcc@qq.com'), 'Bcc 地址不应出现在原始 MIME 中')
  assert.match(rawText, /^To:.*a@qq\.com/m)
  assert.match(rawText, /^Cc:.*c@qq\.com/m)
  const parsed = await parseRawMail(sendMail.raw)
  assert.equal(parsed.subject, '发送主题 测试')
  assert.ok(parsed.text.includes('发送正文'))
  assert.deepEqual(parsed.bcc, [])

  // SMTP 配置固定、TLS；密码是授权码但不该出现在任何输出里。
  assert.deepEqual(server.configs.smtp[0], {
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    user: 'user@qq.com',
    pass: SECRET,
  })
  assertNoSecret(result, 'send 结果')

  // 已发送副本：append 到 Sent、带 \Seen、内容与发送的 raw 完全一致。
  const sentAppends = server.imapCalls.filter((call) => call.method === 'append' && call.path === 'Sent')
  assert.equal(sentAppends.length, 1)
  assert.deepEqual(sentAppends[0].flags, ['\\Seen'])
  const sentMessage = server.messagesOf('Sent')[0]
  assert.ok(sentMessage !== undefined)
  assert.equal(sentMessage.flags.has('\\Seen'), true)
  assert.deepEqual(sentMessage.source, sendMail.raw, '追加到已发送的必须是发送的同一份 MIME')
  const sentParsed = await parseRawMail(sentMessage.source)
  assert.ok(sentParsed.text.includes('发送正文'), '发送副本可解析回正文（与发送的 MIME 一致）')
  assert.equal(sentParsed.subject, '发送主题 测试')
})

test('发送：saveToSent=false 不追加；Sent 追加失败只 warning；部分拒绝保存在 rejected', async () => {
  const app = setup()
  const { server } = app

  const noCopy = await app.service.send({ to: 'a@qq.com', text: 'hi', saveToSent: false })
  assert.equal(noCopy.savedToSent, false)
  assert.equal(noCopy.sentFolder, null)
  assert.equal(server.imapCalls.filter((call) => call.method === 'append' && call.path === 'Sent').length, 0)
  assert.equal(server.messagesOf('Sent').length, 0)

  // Sent 追加失败：邮件已发送，只记 warning，绝不抛错/说成失败。
  server.state.appendShouldFailFor = 'Sent'
  const failedCopy = await app.service.send({ to: 'a@qq.com', text: 'hi again' })
  server.state.appendShouldFailFor = null
  assert.equal(failedCopy.savedToSent, false)
  assert.equal(failedCopy.sentFolder, null)
  assert.equal(failedCopy.warnings.length, 1)
  assert.match(failedCopy.warnings[0], /已发送/)
  assert.match(failedCopy.warnings[0], /已发送文件夹|APPEND/)
  assert.match(failedCopy.messageId, /^</)
  assert.deepEqual(failedCopy.rejected, [])
  assert.ok(app.warnings.length >= 1, 'onWarn 应收到告警')

  // 部分收件人被拒：发送仍算成功，rejected 如实返回。
  server.state.smtpSendResult = { accepted: ['a@qq.com'], rejected: ['bad@qq.com'], response: '250 partial' }
  const partial = await app.service.send({ to: 'a@qq.com, bad@qq.com', text: 'partial' })
  server.state.smtpSendResult = null
  assert.deepEqual(partial.accepted, ['a@qq.com'])
  assert.deepEqual(partial.rejected, ['bad@qq.com'])

  // 所有收件人被拒：SMTP_ERROR，不追加已发送。
  server.state.smtpSendResult = { accepted: [], rejected: ['bad@qq.com'], response: '550' }
  const sentBefore = server.imapCalls.filter((call) => call.method === 'append' && call.path === 'Sent').length
  await assert.rejects(app.service.send({ to: 'bad@qq.com', text: 'nope' }), (error) => {
    assert.ok(error instanceof EmailError)
    assert.equal(error.code, 'SMTP_ERROR')
    return true
  })
  server.state.smtpSendResult = null
  assert.equal(
    server.imapCalls.filter((call) => call.method === 'append' && call.path === 'Sent').length,
    sentBefore,
    '未发送成功不应追加已发送',
  )
})

test('发送草稿：发送成功后删除草稿；删除失败只 warning、draftDeleted=false；草稿路径 Bcc 仍只进信封', async () => {
  const app = setup()
  const { server } = app
  const saved = await app.service.saveDraft({
    to: 'a@qq.com',
    bcc: 'hidden@qq.com',
    subject: '草稿转发送',
    text: '来自草稿的正文',
  })
  assert.ok(server.messagesOf('Drafts').some((message) => message.uid === saved.uid))

  // 只给 draftUid：服务从草稿箱读回字段再发送，Bcc 只在信封、草稿被删除。
  const result = await app.service.send({ draftUid: saved.uid })
  assert.equal(result.draftDeleted, true)
  assert.equal(result.savedToSent, true)
  assert.deepEqual(result.warnings, [])
  assert.equal(server.messagesOf('Drafts').some((message) => message.uid === saved.uid), false, '发送后草稿应删除')
  const sendMail = server.smtpCalls.filter((call) => call.method === 'sendMail').at(-1)
  assert.ok(sendMail.envelope.to.includes('hidden@qq.com'), 'Bcc 地址应进 SMTP 信封')
  assert.ok(!sendMail.raw.toString('utf8').includes('hidden@qq.com'), 'Bcc 不得进入发送邮件头')
  const parsed = await parseRawMail(sendMail.raw)
  assert.equal(parsed.subject, '草稿转发送')
  assert.ok(parsed.text.includes('来自草稿的正文'))

  // 删除草稿失败：已发送成功，只记 warning，draftDeleted=false。
  const second = await app.service.saveDraft({ to: 'b@qq.com', subject: '第二封草稿', text: '正文' })
  server.state.deleteShouldFail = true
  const kept = await app.service.send({ draftUid: second.uid, to: 'b@qq.com', text: '正文（改写）' })
  server.state.deleteShouldFail = false
  assert.equal(kept.draftDeleted, false)
  assert.equal(kept.savedToSent, true)
  assert.ok(kept.warnings.some((warning) => /草稿/.test(warning)))
  assert.ok(server.messagesOf('Drafts').some((message) => message.uid === second.uid), '删除失败时草稿仍在')
  assertNoSecret(kept.warnings, 'warnings')
})

test('发送失败：SMTP_ERROR 且错误消息脱敏授权码；不追加已发送、不删除草稿', async () => {
  const app = setup()
  const { server } = app
  const saved = await app.service.saveDraft({ to: 'a@qq.com', subject: '草稿', text: '正文' })

  server.state.smtpSendError = Object.assign(new Error(`535 5.7.8 authentication failed for ${SECRET}`), {
    code: 'EAUTH',
    authenticationFailed: true,
  })
  await assert.rejects(app.service.send({ draftUid: saved.uid, to: 'a@qq.com', text: '正文' }), (error) => {
    assert.ok(error instanceof EmailError)
    assert.equal(error.code, 'SMTP_ERROR')
    assert.match(error.message, /SMTP 登录失败/)
    assert.match(error.message, /授权码不是 QQ 密码/)
    assertNoSecret(error.message, 'SMTP 认证错误')
    return true
  })
  assert.equal(server.imapCalls.filter((call) => call.method === 'append' && call.path === 'Sent').length, 0)
  assert.ok(server.messagesOf('Drafts').some((message) => message.uid === saved.uid), '发送失败不应删除草稿')

  // 非认证类 SMTP 错误里带授权码：同样脱敏。
  server.state.smtpSendError = new Error(`relay said: bad token ${SECRET} rejected`)
  await assert.rejects(app.service.send({ to: 'a@qq.com', text: 'hi' }), (error) => {
    assert.ok(error instanceof EmailError)
    assert.equal(error.code, 'SMTP_ERROR')
    assert.match(error.message, /发送邮件失败/)
    assert.ok(!error.message.includes(SECRET), 'SMTP 错误不得包含授权码')
    return true
  })
  assertNoSecret(app.warnings, 'warnings')
})

/* ------------------------------------------------------------------ 更新 */

test('updateMessage：markRead/markUnread/flag/unflag、move、delete 移入垃圾箱与已在垃圾箱永久删除', async () => {
  const app = setup()
  const { server } = app
  await addMail(server, 'INBOX', { uid: 10, seen: false, subject: '操作对象' })
  await addMail(server, 'INBOX', { uid: 11, seen: false, subject: '移动对象' })

  const read = await app.service.updateMessage({ folder: 'INBOX', uid: 10, action: 'markRead' })
  assert.deepEqual(read, { action: 'markRead', folder: 'INBOX', uid: 10, movedTo: null, deleted: false })
  assert.equal(server.messagesOf('INBOX').find((message) => message.uid === 10).flags.has('\\Seen'), true)
  const unread = await app.service.updateMessage({ folder: 'INBOX', uid: 10, action: 'markUnread' })
  assert.equal(unread.action, 'markUnread')
  assert.equal(server.messagesOf('INBOX').find((message) => message.uid === 10).flags.has('\\Seen'), false)
  const flagged = await app.service.updateMessage({ folder: 'INBOX', uid: 10, action: 'flag' })
  assert.equal(flagged.action, 'flag')
  assert.equal(server.messagesOf('INBOX').find((message) => message.uid === 10).flags.has('\\Flagged'), true)
  await app.service.updateMessage({ folder: 'INBOX', uid: 10, action: 'unflag' })
  assert.equal(server.messagesOf('INBOX').find((message) => message.uid === 10).flags.has('\\Flagged'), false)

  // delete：优先移入垃圾箱。
  const deleted = await app.service.updateMessage({ folder: 'INBOX', uid: 10, action: 'delete' })
  assert.equal(deleted.action, 'delete')
  assert.equal(deleted.folder, 'Trash')
  assert.equal(deleted.movedTo, 'Trash')
  assert.equal(deleted.deleted, false)
  assert.equal(server.messagesOf('INBOX').some((message) => message.uid === 10), false)
  assert.ok(server.messagesOf('Trash').some((message) => message.uid === deleted.uid), '邮件应在垃圾箱')

  // 已在垃圾箱：永久删除。
  const permanent = await app.service.updateMessage({ folder: 'Trash', uid: deleted.uid, action: 'delete' })
  assert.equal(permanent.deleted, true)
  assert.equal(permanent.movedTo, null)
  assert.equal(permanent.folder, 'Trash')
  assert.equal(server.messagesOf('Trash').some((message) => message.uid === deleted.uid), false)

  // move：目标文件夹与结果 uid。
  const moved = await app.service.updateMessage({ folder: 'INBOX', uid: 11, action: 'move', targetFolder: 'Archive' })
  assert.equal(moved.action, 'move')
  assert.equal(moved.folder, 'Archive')
  assert.equal(moved.movedTo, 'Archive')
  assert.equal(moved.deleted, false)
  assert.ok(server.messagesOf('Archive').some((message) => message.uid === moved.uid))

  // 移到不存在的文件夹 → FOLDER_NOT_FOUND；参数校验。
  await addMail(server, 'INBOX', { uid: 12, subject: '再移动' })
  await assert.rejects(
    app.service.updateMessage({ folder: 'INBOX', uid: 12, action: 'move', targetFolder: 'NoSuch' }),
    (error) => error instanceof EmailError && error.code === 'FOLDER_NOT_FOUND',
  )
  await assert.rejects(
    app.service.updateMessage({ folder: 'INBOX', uid: 12, action: 'move' }),
    (error) => error instanceof EmailError && error.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    app.service.updateMessage({ folder: 'INBOX', uid: 12, action: 'explode' }),
    (error) => error instanceof EmailError && error.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    app.service.updateMessage({ folder: 'INBOX', uid: 999, action: 'flag' }),
    (error) => error instanceof EmailError && error.code === 'NOT_FOUND',
  )
})

/* ------------------------------------------------------------------ 连接管理 */

test('连接管理：复用、串行化、空闲自动断开后重连；保存/清除账户关闭旧连接', async () => {
  const server = createFakeServer()
  server.addFolder('INBOX', { name: '收件箱' })
  server.addFolder('Drafts', { name: '草稿箱' })
  const credentials = createMemoryCredentials({
    [ACCOUNT_RECORD_KEY]: {
      kind: 'grant',
      payload: { ...ACCOUNT, updatedAt: '2026-12-15T00:00:00.000Z' },
    },
  })
  const service = createMailService({
    credentials,
    env: {},
    imapFactory: server.createImapFactory(),
    smtpFactory: server.createSmtpFactory(),
    idleTimeoutMs: 40,
  })
  try {
    // 并发调用复用同一连接。
    await Promise.all([service.listFolders(), service.listFolders(), service.listMessages({ folder: 'INBOX' })])
    assert.equal(server.connections.length, 1, '并发调用只应建立一条 IMAP 连接')
    assert.equal(server.imapCalls.filter((call) => call.method === 'connect').length, 1)
    assert.equal(server.connections[0].usable, true)

    // 空闲自动断开。
    await delay(120)
    assert.equal(server.connections[0].usable, false, '空闲超时后应断开 IMAP')
    assert.ok(server.imapCalls.some((call) => call.method === 'logout'))

    // 下次操作自动重连。
    await service.listFolders()
    assert.equal(server.connections.length, 2, '断开后下次操作应重连')

    // 保存账户：写入新凭据并关闭旧连接；下一次用新凭据连接。
    const saved = await service.saveAccount({ address: 'other@qq.com', authCode: 'new-secret-code', displayName: '新用户' })
    assert.equal(saved.address, 'other@qq.com')
    assert.equal(saved.authCodeSet, true)
    assert.equal(server.connections[1].usable, false, '保存账户后旧 IMAP 连接应关闭')
    assertNoSecret(saved, '保存后摘要')
    assert.ok(!JSON.stringify(saved).includes('new-secret-code'))

    await service.listFolders()
    assert.equal(server.connections.length, 3)
    assert.equal(server.configs.imap[2].user, 'other@qq.com')
    assert.equal(server.configs.imap[2].pass, 'new-secret-code')

    // 清除账户：删除凭据记录、关闭连接；未配置再次操作 → NOT_CONFIGURED。
    const cleared = await service.clearAccount()
    assert.equal(cleared.configured, false)
    assert.equal(credentials.records.size, 0)
    assert.equal(server.connections[2].usable, false)
    await assert.rejects(service.listFolders(), (error) => error instanceof EmailError && error.code === 'NOT_CONFIGURED')
  } finally {
    await service.close()
  }

  // close 幂等且关闭 SMTP。
  const app = setup()
  await app.service.testConnection()
  await app.service.close()
  await app.service.close()
  assert.ok(app.server.smtpCalls.some((call) => call.method === 'close'))
})
