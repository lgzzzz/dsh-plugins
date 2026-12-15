/**
 * QA 独立验收：`/email-api` 各端点与 protocol.ts 的形状契约。
 *
 * 真实 `registerApi()` + 假 MailOperations：验证端点把请求映射到正确的
 * MailOperations 方法、参数解析正确、成功响应是 protocol.ts 定义的响应形状。
 * 这同时是 UI 依赖的对外契约（UI 只通过 fetch 调这些端点）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeMail, sampleDetail, sampleSummary } from './fake-mail.mjs'
import { startApiServer, request } from '../qa-fake-host.mjs'
import { API_PREFIX, API_ROUTES, INBOX_PATH } from '../../src/protocol.ts'
import { registerApi } from '../../src/host/http.ts'

async function setup(handlers) {
  const mail = createFakeMail(handlers ? { handlers } : {})
  const routes = []
  const webServer = {
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    },
  }
  const dispose = registerApi(webServer, mail, {})
  const server = await startApiServer(routes)
  return {
    mail,
    call: (path, options) => request(server.base, path.startsWith(API_PREFIX) ? path : `${API_PREFIX}${path}`, options),
    async close() {
      dispose()
      await server.close()
    },
  }
}

/** 校验 FolderInfo 形状。 */
function assertFolder(folder) {
  assert.equal(typeof folder.path, 'string')
  assert.equal(typeof folder.name, 'string')
  assert.ok(['inbox', 'drafts', 'sent', 'trash', 'junk', 'archive', 'other'].includes(folder.role), `未知 role ${folder.role}`)
  assert.equal(typeof folder.delimiter, 'string')
  assert.equal(typeof folder.unread, 'number')
  assert.equal(typeof folder.total, 'number')
}

/** 校验 MessageSummary 形状；`detail=true` 时允许正文 / HTML 字段。 */
function assertSummary(message, detail = false) {
  assert.equal(typeof message.uid, 'number')
  assert.equal(typeof message.folder, 'string')
  assert.equal(typeof message.subject, 'string')
  assert.ok(Array.isArray(message.from))
  for (const address of message.from) {
    assert.equal(typeof address.name, 'string')
    assert.equal(typeof address.address, 'string')
  }
  assert.ok(Array.isArray(message.to))
  assert.ok(message.date === null || typeof message.date === 'string')
  for (const field of ['seen', 'flagged', 'answered', 'hasAttachments']) assert.equal(typeof message[field], 'boolean', field)
  assert.ok(message.size === null || typeof message.size === 'number')
  if (!detail) {
    assert.ok(!Object.hasOwn(message, 'text'), '列表项不应包含正文')
    assert.ok(!Object.hasOwn(message, 'html'), '列表项不应包含 HTML')
  }
}

/** 校验 MessageDetail 形状。 */
function assertDetail(message) {
  assertSummary(message, true)
  for (const field of ['messageId', 'inReplyTo']) assert.ok(message[field] === null || typeof message[field] === 'string', field)
  assert.ok(Array.isArray(message.references))
  assert.ok(Array.isArray(message.cc))
  assert.ok(Array.isArray(message.bcc))
  assert.ok(Array.isArray(message.replyTo))
  assert.equal(typeof message.text, 'string')
  assert.ok(message.html === null || typeof message.html === 'string')
  assert.ok(Array.isArray(message.attachments))
  for (const attachment of message.attachments) {
    assert.equal(typeof attachment.index, 'number')
    assert.equal(typeof attachment.filename, 'string')
    assert.equal(typeof attachment.contentType, 'string')
    assert.equal(typeof attachment.size, 'number')
    assert.equal(typeof attachment.inline, 'boolean')
  }
}

test('GET /account → accountSummary；响应形状为 AccountResponse 且无授权码', async () => {
  const api = await setup()
  try {
    const response = await api.call(API_ROUTES.account)
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    const account = response.json.account
    assert.equal(typeof account.configured, 'boolean')
    assert.equal(typeof account.address, 'string')
    assert.equal(typeof account.displayName, 'string')
    assert.equal(typeof account.authCodeSet, 'boolean')
    assert.ok(['credentials', 'environment', 'none'].includes(account.source))
    assert.equal(account.imapHost, 'imap.qq.com')
    assert.equal(account.imapPort, 993)
    assert.equal(account.smtpHost, 'smtp.qq.com')
    assert.equal(account.smtpPort, 465)
    assert.ok(!Object.hasOwn(account, 'authCode'))
    assert.equal(api.mail.callsOf('accountSummary').length, 1)
    assert.deepEqual(api.mail.lastCall('accountSummary').args, [])
  } finally {
    await api.close()
  }
})

test('POST /account → saveAccount；authCode 原样传服务但不回显', async () => {
  const api = await setup()
  try {
    const response = await api.call(API_ROUTES.account, {
      method: 'POST',
      body: { address: 'user@qq.com', authCode: 'auth-secret', displayName: '显示名' },
    })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.equal(response.json.account.address, 'user@qq.com')
    assert.equal(response.json.account.displayName, '显示名')
    assert.equal(typeof response.json.account.authCodeSet, 'boolean')
    assert.ok(!response.text.includes('auth-secret'))
    const call = api.mail.lastCall('saveAccount')
    assert.deepEqual(call.args[0], { address: 'user@qq.com', authCode: 'auth-secret', displayName: '显示名' })
  } finally {
    await api.close()
  }
})

test('POST /account/test → testConnection；始终 200 返回 ConnectionTestResult', async () => {
  const api = await setup({
    testConnection: async () => ({
      ok: false,
      imap: { ok: true, message: 'IMAP 登录成功' },
      smtp: { ok: false, message: 'SMTP 认证失败' },
    }),
  })
  try {
    const withInput = await api.call(API_ROUTES.accountTest, {
      method: 'POST',
      body: { address: 'user@qq.com', authCode: 'auth-secret' },
    })
    assert.equal(withInput.status, 200, '连接测试失败时 HTTP 仍应 200')
    assert.equal(withInput.json.ok, true, '外层信封 ok:true，结果在 result 里')
    assert.equal(withInput.json.result.ok, false)
    assert.equal(withInput.json.result.imap.ok, true)
    assert.equal(withInput.json.result.imap.message, 'IMAP 登录成功')
    assert.equal(withInput.json.result.smtp.ok, false)
    assert.equal(withInput.json.result.smtp.message, 'SMTP 认证失败')
    assert.ok(!withInput.text.includes('auth-secret'))
    assert.deepEqual(api.mail.lastCall('testConnection').args[0], { address: 'user@qq.com', authCode: 'auth-secret' })

    // 不带输入：用已保存 / 环境变量账户。
    const withoutInput = await api.call(API_ROUTES.accountTest, { method: 'POST', body: {} })
    assert.equal(withoutInput.status, 200)
    assert.equal(withoutInput.json.ok, true)
    const args = api.mail.lastCall('testConnection').args
    assert.ok(args.length === 0 || args[0] === undefined, '空 body 应调用 testConnection() 使用当前账户')

    // 参数校验失败 → 400 信封。
    const invalid = await api.call(API_ROUTES.accountTest, { method: 'POST', body: { address: 42 } })
    assert.equal(invalid.status, 400)
    assert.equal(invalid.json.ok, false)
    assert.equal(invalid.json.error.code, 'INVALID_INPUT')
  } finally {
    await api.close()
  }
})

test('POST /account/clear → clearAccount，仅 POST 允许', async () => {
  const api = await setup()
  try {
    const cleared = await api.call(API_ROUTES.accountClear, { method: 'POST', body: {} })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.ok, true)
    assert.equal(cleared.json.account.configured, false)
    assert.equal(cleared.json.account.source, 'none')
    assert.equal(api.mail.callsOf('clearAccount').length, 1)

    const get = await api.call(API_ROUTES.accountClear)
    assert.ok([404, 405].includes(get.status))
    assert.equal(get.json?.ok, false)
  } finally {
    await api.close()
  }
})

test('GET /folders → listFolders；响应形状为 FoldersResponse', async () => {
  const api = await setup()
  try {
    const response = await api.call(API_ROUTES.folders)
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    assert.ok(Array.isArray(response.json.folders))
    assert.equal(response.json.folders.length, 7)
    for (const folder of response.json.folders) assertFolder(folder)
    assert.equal(api.mail.callsOf('listFolders').length, 1)
  } finally {
    await api.close()
  }
})

test('GET /messages：分页 / 筛选 / 搜索参数解析并传给 listMessages', async () => {
  const api = await setup()
  try {
    const response = await api.call(
      `${API_ROUTES.messages}?folder=Drafts&limit=10&offset=5&unreadOnly=1&query=${encodeURIComponent('测试 主题')}`,
    )
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    const result = response.json.result
    assert.equal(result.folder, 'Drafts')
    for (const field of ['total', 'matched', 'offset', 'limit']) assert.equal(typeof result[field], 'number', field)
    assert.ok(Array.isArray(result.messages))
    assert.equal(api.mail.callsOf('listMessages').length, 1)
    const query = api.mail.lastCall('listMessages').args[0]
    assert.equal(query.folder, 'Drafts')
    assert.equal(query.limit, 10)
    assert.equal(query.offset, 5)
    assert.equal(query.unreadOnly, true)
    assert.equal(query.query, '测试 主题')

    // 不传 folder 时用默认收件箱（或交给服务默认，结果 folder 为 INBOX）。
    api.mail.reset()
    const defaults = await api.call(API_ROUTES.messages)
    assert.equal(defaults.status, 200)
    const defaultQuery = api.mail.lastCall('listMessages').args[0]
    assert.ok(defaultQuery.folder === undefined || defaultQuery.folder === INBOX_PATH)
    assert.equal(defaultQuery.unreadOnly, undefined)
    assert.equal(defaultQuery.limit, undefined)
    assert.equal(defaultQuery.offset, undefined)
    assert.equal(defaultQuery.query, undefined)

    // unreadOnly=0 表示不筛选。
    api.mail.reset()
    const all = await api.call(`${API_ROUTES.messages}?unreadOnly=0`)
    assert.equal(all.status, 200)
    const allQuery = api.mail.lastCall('listMessages').args[0]
    assert.ok(allQuery.unreadOnly === false || allQuery.unreadOnly === undefined)

    // 非法数值参数 → 400 INVALID_INPUT（不把 NaN 传给服务）。
    for (const bad of ['limit=abc', 'limit=-1', 'offset=abc', 'offset=-5', 'limit=1.5']) {
      api.mail.reset()
      const invalid = await api.call(`${API_ROUTES.messages}?${bad}`)
      assert.equal(invalid.status, 400, bad)
      assert.equal(invalid.json.ok, false, bad)
      assert.equal(invalid.json.error.code, 'INVALID_INPUT', bad)
      assert.equal(api.mail.callsOf('listMessages').length, 0, `${bad} 不应调用服务`)
    }
  } finally {
    await api.close()
  }
})

test('POST /messages/read → readMessage；markSeen 可选', async () => {
  const api = await setup()
  try {
    const read = await api.call(API_ROUTES.messageRead, { method: 'POST', body: { folder: 'INBOX', uid: 42 } })
    assert.equal(read.status, 200)
    assert.equal(read.json.ok, true)
    assertDetail(read.json.message)
    const call = api.mail.lastCall('readMessage')
    assert.equal(call.args[0], 'INBOX')
    assert.equal(call.args[1], 42)
    assert.ok(call.args.length === 2 || call.args[2] === undefined, '未传 markSeen 时不应擅自传 false')

    const notSeen = await api.call(API_ROUTES.messageRead, {
      method: 'POST',
      body: { folder: 'INBOX', uid: 42, markSeen: false },
    })
    assert.equal(notSeen.status, 200)
    assert.equal(notSeen.json.message.seen, false)
    assert.deepEqual(api.mail.lastCall('readMessage').args[2], { markSeen: false })

    // 参数校验。
    for (const body of [{}, { folder: 'INBOX' }, { uid: 42 }, { folder: 'INBOX', uid: 'x' }, { folder: 'INBOX', uid: 1, markSeen: 'no' }]) {
      const invalid = await api.call(API_ROUTES.messageRead, { method: 'POST', body })
      assert.equal(invalid.status, 400, JSON.stringify(body))
      assert.equal(invalid.json.ok, false)
      assert.equal(invalid.json.error.code, 'INVALID_INPUT')
    }
  } finally {
    await api.close()
  }
})

test('POST /messages/update → updateMessage；action 校验与 targetFolder', async () => {
  const api = await setup()
  try {
    const flagged = await api.call(API_ROUTES.messageUpdate, {
      method: 'POST',
      body: { folder: 'INBOX', uid: 42, action: 'flag' },
    })
    assert.equal(flagged.status, 200)
    assert.equal(flagged.json.ok, true)
    assert.deepEqual(flagged.json.result, {
      action: 'flag',
      folder: 'INBOX',
      uid: 42,
      movedTo: null,
      deleted: false,
    })
    assert.deepEqual(api.mail.lastCall('updateMessage').args[0], { folder: 'INBOX', uid: 42, action: 'flag' })

    const moved = await api.call(API_ROUTES.messageUpdate, {
      method: 'POST',
      body: { folder: 'INBOX', uid: 42, action: 'move', targetFolder: 'Archive' },
    })
    assert.equal(moved.status, 200)
    assert.equal(moved.json.result.folder, 'Archive')
    assert.equal(moved.json.result.movedTo, 'Archive')
    assert.deepEqual(api.mail.lastCall('updateMessage').args[0], {
      folder: 'INBOX',
      uid: 42,
      action: 'move',
      targetFolder: 'Archive',
    })

    const deleted = await api.call(API_ROUTES.messageUpdate, {
      method: 'POST',
      body: { folder: 'INBOX', uid: 42, action: 'delete' },
    })
    assert.equal(deleted.status, 200)
    assert.equal(deleted.json.result.deleted, true)

    for (const body of [
      { folder: 'INBOX', uid: 42, action: 'explode' },
      { folder: 'INBOX', uid: 42, action: 'move' },
      { folder: 'INBOX', uid: 'x', action: 'flag' },
      { folder: '', uid: 1, action: 'flag' },
    ]) {
      const invalid = await api.call(API_ROUTES.messageUpdate, { method: 'POST', body })
      assert.equal(invalid.status, 400, JSON.stringify(body))
      assert.equal(invalid.json.ok, false)
      assert.equal(invalid.json.error.code, 'INVALID_INPUT')
    }
  } finally {
    await api.close()
  }
})

test('POST /drafts → saveDraft；草稿字段与 draftUid 原样传服务', async () => {
  const api = await setup()
  try {
    const body = {
      to: 'a@qq.com, b@qq.com',
      cc: 'c@qq.com',
      bcc: 'd@qq.com',
      subject: '草稿主题',
      text: '正文',
      inReplyTo: '<msg-1@qq.com>',
      references: ['<msg-1@qq.com>'],
      attachments: [{ filename: '测试.txt', contentType: 'text/plain', dataBase64: Buffer.from('hello').toString('base64') }],
    }
    const created = await api.call(API_ROUTES.drafts, { method: 'POST', body })
    assert.equal(created.status, 200)
    assert.equal(created.json.ok, true)
    assert.equal(created.json.result.uid, 101)
    assert.equal(created.json.result.folder, 'Drafts')
    assert.equal(created.json.result.replacedUid, null)
    assert.ok(Array.isArray(created.json.result.warnings))
    assert.deepEqual(api.mail.lastCall('saveDraft').args[0], body)

    const updated = await api.call(API_ROUTES.drafts, { method: 'POST', body: { ...body, draftUid: 88 } })
    assert.equal(updated.status, 200)
    assert.equal(updated.json.result.replacedUid, 88)
    assert.equal(api.mail.lastCall('saveDraft').args[0].draftUid, 88)

    // 契约：草稿允许暂不填收件人（to 省略 / 空串 / 空白都成功），未写完的草稿也能保存。
    for (const body of [
      { text: '先写正文' },
      { to: '', text: '先写正文' },
      { to: '   ', text: '先写正文' },
      { text: '' },
    ]) {
      api.mail.reset()
      const incomplete = await api.call(API_ROUTES.drafts, { method: 'POST', body })
      assert.equal(incomplete.status, 200, JSON.stringify(body))
      assert.equal(incomplete.json.ok, true, JSON.stringify(body))
      assert.equal(incomplete.json.result.uid, 101)
      const call = api.mail.lastCall('saveDraft')
      assert.equal(call.args[0].text, body.text)
      assert.ok(
        call.args[0].to === undefined || call.args[0].to.trim() === '',
        `空收件人不应被改写：${JSON.stringify(call.args[0].to)}`,
      )
    }

    // 其余校验不变：缺 text（不是字符串）或字段类型错误 → 400，且不调用服务。
    api.mail.reset()
    for (const bad of [
      {},
      { to: 'a@qq.com' },
      { to: 42, text: 'hi' },
      { to: 'a@qq.com', text: 42 },
      { to: 'a@qq.com', text: 'hi', attachments: 'not-array' },
    ]) {
      const invalid = await api.call(API_ROUTES.drafts, { method: 'POST', body: bad })
      assert.equal(invalid.status, 400, JSON.stringify(bad))
      assert.equal(invalid.json.ok, false)
      assert.equal(invalid.json.error.code, 'INVALID_INPUT')
    }
    assert.equal(api.mail.callsOf('saveDraft').length, 0, '非法草稿请求不应调用服务')
  } finally {
    await api.close()
  }
})

test('POST /drafts/read → readDraft；响应为 DraftReadResponse', async () => {
  const api = await setup()
  try {
    const response = await api.call(API_ROUTES.draftRead, { method: 'POST', body: { folder: 'Drafts', uid: 7 } })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    const draft = response.json.draft
    assert.equal(draft.draftUid, 7)
    assert.equal(draft.folder, 'Drafts')
    assert.equal(typeof draft.to, 'string')
    assert.equal(typeof draft.text, 'string')
    assert.ok(Array.isArray(draft.attachments))
    for (const attachment of draft.attachments) {
      assert.equal(typeof attachment.filename, 'string')
      assert.equal(typeof attachment.dataBase64, 'string')
    }
    assert.ok(Array.isArray(draft.references))
    assert.deepEqual(api.mail.lastCall('readDraft').args, ['Drafts', 7])

    // 省略 folder：通过 listFolders 找到草稿箱 role=drafts 再读。
    const inferred = await api.call(API_ROUTES.draftRead, { method: 'POST', body: { uid: 8 } })
    assert.equal(inferred.status, 200)
    assert.equal(inferred.json.ok, true)
    assert.deepEqual(api.mail.lastCall('readDraft').args, ['Drafts', 8])
    assert.equal(api.mail.callsOf('listFolders').length, 1)

    // 找不到草稿箱：FOLDER_NOT_FOUND 信封。
    api.mail.handlers.listFolders = async () => [{ path: 'INBOX', name: '收件箱', role: 'inbox', delimiter: '/', unread: 0, total: 0 }]
    const noDrafts = await api.call(API_ROUTES.draftRead, { method: 'POST', body: { uid: 8 } })
    assert.equal(noDrafts.status, 400)
    assert.equal(noDrafts.json.ok, false)
    assert.equal(noDrafts.json.error.code, 'FOLDER_NOT_FOUND')

    for (const bad of [{}, { folder: 'Drafts' }, { folder: 'Drafts', uid: 'x' }, { folder: 'Drafts', uid: 0 }]) {
      const invalid = await api.call(API_ROUTES.draftRead, { method: 'POST', body: bad })
      assert.equal(invalid.status, 400, JSON.stringify(bad))
      assert.equal(invalid.json.error.code, 'INVALID_INPUT')
    }
  } finally {
    await api.close()
  }
})

test('POST /reply/prepare → prepareReply；响应为 ReplyPrepareResponse', async () => {
  const api = await setup()
  try {
    const response = await api.call(API_ROUTES.replyPrepare, {
      method: 'POST',
      body: { folder: 'INBOX', uid: 42, mode: 'replyAll', locale: 'en' },
    })
    assert.equal(response.status, 200)
    assert.equal(response.json.ok, true)
    const draft = response.json.draft
    assert.equal(typeof draft.to, 'string')
    assert.equal(typeof draft.subject, 'string')
    assert.equal(typeof draft.text, 'string')
    assert.ok(draft.inReplyTo === null || typeof draft.inReplyTo === 'string')
    assert.ok(Array.isArray(draft.references))
    assert.deepEqual(draft.source, { folder: 'INBOX', uid: 42, messageId: '<msg-42@qq.com>' })
    assert.deepEqual(api.mail.lastCall('prepareReply').args[0], {
      folder: 'INBOX',
      uid: 42,
      mode: 'replyAll',
      locale: 'en',
    })

    for (const bad of [
      { folder: 'INBOX', uid: 42, mode: 'bogus' },
      { folder: 'INBOX', uid: 'x', mode: 'reply' },
      { folder: 'INBOX', mode: 'reply' },
      { uid: 42, mode: 'reply' },
      { folder: 'INBOX', uid: 42, mode: 'reply', locale: 'fr' },
    ]) {
      const invalid = await api.call(API_ROUTES.replyPrepare, { method: 'POST', body: bad })
      assert.equal(invalid.status, 400, JSON.stringify(bad))
      assert.equal(invalid.json.ok, false)
      assert.equal(invalid.json.error.code, 'INVALID_INPUT')
    }
  } finally {
    await api.close()
  }
})

test('POST /send → send；响应为 SendResponse（含 warnings / draftDeleted / savedToSent）', async () => {
  const api = await setup({
    send: async (input) => ({
      messageId: '<sent@qq.com>',
      accepted: [input.to],
      rejected: [],
      response: '250 OK',
      savedToSent: true,
      sentFolder: 'Sent',
      draftDeleted: input.draftUid === 5,
      warnings: input.draftUid === 5 ? [] : ['append to Sent failed'],
    }),
  })
  try {
    const sent = await api.call(API_ROUTES.send, {
      method: 'POST',
      body: { to: 'a@qq.com', subject: 'hi', text: 'hello' },
    })
    assert.equal(sent.status, 200)
    assert.equal(sent.json.ok, true)
    assert.equal(sent.json.result.messageId, '<sent@qq.com>')
    assert.deepEqual(sent.json.result.accepted, ['a@qq.com'])
    assert.deepEqual(sent.json.result.rejected, [])
    assert.equal(sent.json.result.savedToSent, true)
    assert.equal(sent.json.result.sentFolder, 'Sent')
    assert.equal(sent.json.result.draftDeleted, false)
    assert.deepEqual(sent.json.result.warnings, ['append to Sent failed'])
    assert.deepEqual(api.mail.lastCall('send').args[0], { to: 'a@qq.com', subject: 'hi', text: 'hello' })

    const fromDraft = await api.call(API_ROUTES.send, {
      method: 'POST',
      body: { to: 'a@qq.com', text: 'hello', draftUid: 5 },
    })
    assert.equal(fromDraft.status, 200)
    assert.equal(fromDraft.json.result.draftDeleted, true)
    assert.equal(api.mail.lastCall('send').args[0].draftUid, 5)

    // HTTP /send 始终要求 to 非空 + text 字符串（不会替调用方 readDraft）。
    for (const bad of [{ text: 'hi' }, { to: 'a@qq.com' }, { to: '', text: 'hi' }, { to: '   ', text: 'hi' }, { to: 'a@qq.com', text: 42 }, { to: 'a@qq.com', text: 'hi', draftUid: 'x' }]) {
      const invalid = await api.call(API_ROUTES.send, { method: 'POST', body: bad })
      assert.equal(invalid.status, 400, JSON.stringify(bad))
      assert.equal(invalid.json.error.code, 'INVALID_INPUT')
    }
    assert.equal(api.mail.callsOf('readDraft').length, 0, 'HTTP /send 不应自行 readDraft')
  } finally {
    await api.close()
  }
})

test('未知 /email-api 子路径返回 404 JSON 信封', async () => {
  const api = await setup()
  try {
    for (const [method, path] of [['GET', `${API_ROUTES.account}/extra`], ['POST', '/email-api/unknown'], ['GET', '/email-api']]) {
      const response = await api.call(path, { method, body: method === 'GET' ? undefined : {} })
      assert.equal(response.status, 404, `${method} ${path}`)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(response.json?.ok, false)
      assert.equal(typeof response.json?.error?.code, 'string')
    }
    assert.equal(api.mail.calls.length, 0)
    assert.ok(API_PREFIX === '/email-api')
  } finally {
    await api.close()
  }
})
