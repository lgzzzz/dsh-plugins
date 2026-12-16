/**
 * QA 独立验收：浏览器侧 API 客户端 ↔ 真实 HTTP 宿主 ↔ 假 MailOperations 的契约一致性，
 * 以及客户端纯逻辑（HTML 隔离文档、草稿/发送入参、错误文案、词条）。
 *
 * 用真实 `registerApi()` 起 HTTP 服务，再让 `src/client/api.ts` 里的函数通过注入的
 * fetch（把相对 URL 补成真实地址）发请求：验证 UI 依赖的每个端点、信封与附件头都能对上。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ApiError,
  buildApiUrl,
  clearAccount,
  downloadAttachment,
  fetchAccount,
  fetchFolders,
  fetchMessages,
  parseContentDispositionFilename,
  prepareReply,
  readDraft,
  readMessage,
  requestJson,
  saveAccount,
  saveDraft,
  send,
  testAccount,
  updateMessage,
} from '../../src/client/api.ts'
import {
  buildHtmlDocument,
  hasExternalImages,
} from '../../src/client/html-doc.ts'
import {
  base64ByteLength,
  buildComposeFields,
  buildDraftInput,
  buildSendInput,
  checkAttachmentLimit,
  composerAttachmentToInput,
  parseRecipientTokens,
  stripDataUrlPrefix,
} from '../../src/client/compose.ts'
import { dictionaries, fill } from '../../src/client/locale.ts'
import { errorText } from '../../src/client/error-text.ts'
import {
  API_PREFIX,
  API_ROUTES,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from '../../src/protocol.ts'
import { EmailError } from '../../src/host/errors.ts'
import { registerApi } from '../../src/host/http.ts'
import { createFakeMail } from './fake-mail.mjs'
import { startApiServer } from '../qa-fake-host.mjs'

const realFetch = globalThis.fetch

/** 起真实 API 服务，并把浏览器 API 客户端的相对 URL fetch 接到它上面。 */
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
  const fetchCalls = []
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : String(input)
    fetchCalls.push({ url, init })
    const absolute = url.startsWith('/') ? `${server.base}${url}` : url
    return await realFetch(absolute, init)
  }
  return {
    mail,
    server,
    fetchCalls,
    async close() {
      globalThis.fetch = realFetch
      dispose()
      await server.close()
    },
  }
}

test('UI API 客户端 ↔ 宿主端点：全部端点的成功信封与参数往返', async () => {
  const app = await setup()
  try {
    // 账户。
    const account = await fetchAccount()
    assert.equal(account.address, 'user@qq.com')
    assert.equal(typeof account.configured, 'boolean')
    assert.ok(!('authCode' in account))

    const saved = await saveAccount({ address: 'user@qq.com', authCode: 'secret-auth', displayName: '我' })
    assert.equal(saved.address, 'user@qq.com')
    assert.deepEqual(app.mail.lastCall('saveAccount').args[0], { address: 'user@qq.com', authCode: 'secret-auth', displayName: '我' })

    const tested = await testAccount()
    assert.equal(tested.ok, true)
    assert.equal(tested.imap.ok, true)
    assert.equal(tested.smtp.ok, true)
    const testedWithInput = await testAccount({ address: 'user@qq.com', authCode: 'secret-auth' })
    assert.equal(testedWithInput.ok, true)
    assert.equal(app.mail.lastCall('testConnection').args[0].address, 'user@qq.com')

    const cleared = await clearAccount()
    assert.equal(cleared.configured, false)

    // 文件夹。
    const folders = await fetchFolders()
    assert.equal(folders.length, 7)
    assert.equal(folders[0].role, 'inbox')

    // 列表：分页 / 未读 / 搜索。
    const list = await fetchMessages({ folder: 'Drafts', limit: 10, offset: 20, unreadOnly: true, query: '报价 单' })
    assert.equal(list.folder, 'Drafts')
    const listQuery = app.mail.lastCall('listMessages').args[0]
    assert.deepEqual(listQuery, { folder: 'Drafts', limit: 10, offset: 20, unreadOnly: true, query: '报价 单' })

    // 读取邮件（默认标已读 / markSeen=false）。
    const detail = await readMessage({ folder: 'INBOX', uid: 42 })
    assert.equal(detail.uid, 42)
    assert.equal(detail.seen, true)
    const noSeen = await readMessage({ folder: 'INBOX', uid: 42, markSeen: false })
    assert.equal(noSeen.seen, false)
    assert.deepEqual(app.mail.lastCall('readMessage').args[2], { markSeen: false })

    // 更新邮件。
    const moved = await updateMessage({ folder: 'INBOX', uid: 42, action: 'move', targetFolder: 'Archive' })
    assert.equal(moved.movedTo, 'Archive')
    assert.deepEqual(app.mail.lastCall('updateMessage').args[0], {
      folder: 'INBOX',
      uid: 42,
      action: 'move',
      targetFolder: 'Archive',
    })

    // 草稿：保存 / 更新 / 读取（省略 folder 走草稿箱）。
    const attachment = { filename: '测试附件.txt', contentType: 'text/plain', dataBase64: Buffer.from('hi').toString('base64') }
    const draftFields = {
      to: 'a@qq.com',
      cc: 'c@qq.com',
      bcc: 'd@qq.com',
      subject: '草稿主题',
      text: '正文',
      attachments: [attachment],
      inReplyTo: '<msg-1@qq.com>',
      references: ['<msg-1@qq.com>'],
    }
    const draftSaved = await saveDraft(draftFields)
    assert.equal(draftSaved.uid, 101)
    assert.equal(draftSaved.replacedUid, null)
    assert.deepEqual(app.mail.lastCall('saveDraft').args[0], draftFields)
    const draftUpdated = await saveDraft({ ...draftFields, draftUid: 88 })
    assert.equal(draftUpdated.replacedUid, 88)
    // 未写完的草稿可以没有收件人（to 省略 / 空串）。
    const unfinished = await saveDraft({ to: '', text: '先写正文' })
    assert.equal(unfinished.uid, 101)
    assert.equal(app.mail.lastCall('saveDraft').args[0].to, '')
    assert.equal(app.mail.lastCall('saveDraft').args[0].text, '先写正文')

    const draft = await readDraft({ folder: 'Drafts', uid: 7 })
    assert.equal(draft.draftUid, 7)
    assert.equal(typeof draft.to, 'string')
    const inferred = await readDraft({ uid: 8 })
    assert.equal(inferred.draftUid, 8)
    assert.deepEqual(app.mail.lastCall('readDraft').args, ['Drafts', 8])

    // 回复预填。
    const prepared = await prepareReply({ folder: 'INBOX', uid: 42, mode: 'replyAll', locale: 'en' })
    assert.equal(prepared.subject, 'Re: 测试邮件主题')
    assert.deepEqual(app.mail.lastCall('prepareReply').args[0], {
      folder: 'INBOX',
      uid: 42,
      mode: 'replyAll',
      locale: 'en',
    })

    // 发送。
    const sent = await send({ to: 'a@qq.com', subject: 'hi', text: 'hello', saveToSent: true })
    assert.equal(sent.messageId, '<sent-1@qq.com>')
    assert.equal(sent.savedToSent, true)
    assert.equal(app.mail.lastCall('send').args[0].saveToSent, true)
    const sentFromDraft = await send({ to: 'a@qq.com', text: 'hello', draftUid: 5 })
    assert.equal(sentFromDraft.draftDeleted, true)

    // 附件下载：Blob 内容与 filename* 解码。
    const downloaded = await downloadAttachment({ folder: 'INBOX', uid: 42, index: 1 }, 'fallback.pdf')
    assert.equal(downloaded.filename, '测试 附件.pdf', '应从 filename* 解出中文文件名')
    assert.equal(await downloaded.blob.text(), '%PDF-1.4 fake attachment')

    // 所有 fetch：相对 /email-api 路径 + credentials:'same-origin'。
    assert.ok(app.fetchCalls.length > 15)
    for (const call of app.fetchCalls) {
      assert.ok(call.url.startsWith(`${API_PREFIX}/`), `URL 应走同源 ${API_PREFIX}：${call.url}`)
      assert.equal(call.init?.credentials, 'same-origin', `${call.url} 应带 credentials:'same-origin'`)
    }
  } finally {
    await app.close()
  }
})

test('UI API 客户端：错误信封 → ApiError（code / status / message）；网络错误与坏响应', async () => {
  const app = await setup({
    saveAccount: async () => {
      throw new EmailError('INVALID_INPUT', '邮箱地址格式不正确')
    },
    listFolders: async () => {
      throw new Error('unexpected internal detail')
    },
    readAttachment: async () => {
      throw new EmailError('NOT_FOUND', '找不到该附件')
    },
  })
  try {
    await assert.rejects(saveAccount({ address: 'bad' }), (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, 'INVALID_INPUT')
      assert.equal(error.status, 400)
      assert.equal(error.message, '邮箱地址格式不正确')
      return true
    })

    await assert.rejects(fetchFolders(), (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, 'INTERNAL')
      assert.equal(error.status, 500)
      assert.ok(!error.message.includes('unexpected internal detail'), '客户端不应拿到内部错误细节')
      assert.equal(error.message, '邮箱服务内部错误，请稍后重试')
      return true
    })

    // 附件下载的 JSON 错误信封同样转成 ApiError（code / status / message）。
    await assert.rejects(downloadAttachment({ folder: 'INBOX', uid: 1, index: 0 }), (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, 'NOT_FOUND')
      assert.equal(error.status, 404)
      assert.equal(error.message, '找不到该附件')
      return true
    })
  } finally {
    await app.close()
  }

  // 网络失败：fetch 抛 TypeError → ApiError NETWORK。
  const original = globalThis.fetch
  globalThis.fetch = async () => {
    throw new TypeError('fetch failed')
  }
  try {
    await assert.rejects(fetchAccount(), (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, 'NETWORK')
      assert.equal(error.status, 0)
      return true
    })
    // 2xx 但不是 JSON → BAD_RESPONSE。
    globalThis.fetch = async () => new Response('<html>not json</html>', { status: 200 })
    await assert.rejects(fetchFolders(), (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, 'BAD_RESPONSE')
      return true
    })
    // 403 且无 JSON 信封 → HTTP_ERROR，保留状态码。
    globalThis.fetch = async () => new Response('no', { status: 403 })
    await assert.rejects(requestJson(API_ROUTES.account, { method: 'GET' }), (error) => {
      assert.ok(error instanceof ApiError)
      assert.equal(error.code, 'HTTP_ERROR')
      assert.equal(error.status, 403)
      return true
    })
  } finally {
    globalThis.fetch = original
  }
})

test('buildApiUrl / parseContentDispositionFilename：编码与文件名解析与宿主输出一致', () => {
  assert.equal(buildApiUrl(API_ROUTES.account), '/email-api/account')
  const url = buildApiUrl(API_ROUTES.messages, { folder: '草稿箱/测试', limit: 25, unreadOnly: true, offset: 0, query: undefined, empty: '' })
  assert.ok(url.startsWith('/email-api/messages?'))
  const params = new URLSearchParams(url.slice(url.indexOf('?') + 1))
  assert.equal(params.get('folder'), '草稿箱/测试')
  assert.equal(params.get('limit'), '25')
  assert.equal(params.get('offset'), '0')
  assert.equal(params.get('unreadOnly'), 'true')
  assert.equal(params.has('query'), false)
  assert.equal(params.has('empty'), false)
  assert.ok(!url.includes('草稿箱'), '中文应被 URL 编码')

  // 与宿主 contentDisposition 输出一致（中文 + 空格 + 引号）。
  const header = `attachment; filename="___.pdf"; filename*=UTF-8''%E6%B5%8B%E8%AF%95%20%E9%99%84%E4%BB%B6.pdf`
  assert.equal(parseContentDispositionFilename(header), '测试 附件.pdf')
  assert.equal(parseContentDispositionFilename('attachment; filename="report.pdf"'), 'report.pdf')
  assert.equal(parseContentDispositionFilename('attachment; filename=report.pdf'), 'report.pdf')
  assert.equal(parseContentDispositionFilename('attachment; filename="a\\"b.pdf"'), 'a"b.pdf')
  assert.equal(parseContentDispositionFilename(''), null)
  assert.equal(parseContentDispositionFilename('inline'), null)
})

test('HTML 隔离文档：默认仅 data: 图片、放开外图后仍禁脚本；CSP 与外部图片检测', () => {
  const blocked = buildHtmlDocument('<p>正文</p><img src="https://evil.example/x.png">', { allowExternalImages: false })
  assert.match(blocked, /<meta http-equiv="Content-Security-Policy"/)
  assert.match(blocked, /default-src 'none'/)
  assert.match(blocked, /script-src 'none'/)
  assert.match(blocked, /object-src 'none'/)
  assert.match(blocked, /frame-src 'none'/)
  assert.match(blocked, /form-action 'none'/)
  assert.match(blocked, /base-uri 'none'/)
  assert.match(blocked, /connect-src 'none'/)
  assert.match(blocked, /img-src data:;/)
  assert.ok(!/allow-scripts/.test(blocked), '文档里不应允许脚本')
  assert.ok(blocked.includes('<p>正文</p>'), '正文应原样嵌入')

  const allowed = buildHtmlDocument('<img src="https://example.com/a.png">', { allowExternalImages: true })
  assert.match(allowed, /img-src data: https: http:;/)
  assert.match(allowed, /script-src 'none'/, '允许外图后脚本仍禁止')
  assert.match(allowed, /default-src 'none'/)

  assert.equal(hasExternalImages('<img src="data:image/png;base64,AAAA">'), false)
  assert.equal(hasExternalImages('<img src="https://example.com/x.png">'), true)
  assert.equal(hasExternalImages('<img src="//cdn.example.com/x.png">'), true)
  assert.equal(hasExternalImages('<img srcset="https://example.com/x.png 2x">'), true)
  assert.equal(hasExternalImages('<div style="background:url(https://example.com/x.png)"></div>'), true)
  assert.equal(hasExternalImages('<p>纯文本</p>'), false)
  assert.equal(hasExternalImages(''), false)
})

test('草稿/发送入参纯逻辑：地址拆分、附件限制、字段构造与协议一致', () => {
  assert.deepEqual(parseRecipientTokens('a@qq.com, b@qq.com;c@qq.com；'), ['a@qq.com', 'b@qq.com', 'c@qq.com'])
  assert.deepEqual(
    parseRecipientTokens('a@qq.com，b@qq.com；c@qq.com、d@qq.com\ne@qq.com'),
    ['a@qq.com', 'b@qq.com', 'c@qq.com', 'd@qq.com', 'e@qq.com'],
  )

  assert.equal(checkAttachmentLimit([], 10), null)
  assert.deepEqual(checkAttachmentLimit(Array.from({ length: MAX_ATTACHMENTS }, () => 1), 1), {
    reason: 'count',
    limit: MAX_ATTACHMENTS,
  })
  assert.deepEqual(checkAttachmentLimit([], MAX_ATTACHMENT_BYTES + 1), {
    reason: 'single',
    limit: MAX_ATTACHMENT_BYTES,
  })
  assert.deepEqual(checkAttachmentLimit([MAX_TOTAL_ATTACHMENT_BYTES - 5], 10), {
    reason: 'total',
    limit: MAX_TOTAL_ATTACHMENT_BYTES,
  })
  assert.equal(checkAttachmentLimit([], MAX_ATTACHMENT_BYTES), null)

  assert.equal(base64ByteLength(Buffer.from('hello').toString('base64')), 5)
  assert.equal(base64ByteLength(''), 0)
  assert.equal(stripDataUrlPrefix('data:text/plain;base64,aGk='), 'aGk=')
  assert.equal(stripDataUrlPrefix('aGk='), 'aGk=')

  const form = {
    to: '  a@qq.com, b@qq.com ',
    cc: '  ',
    bcc: ' bcc@qq.com ',
    subject: ' 主题 ',
    text: '正文\n第二行 ',
    attachments: [{ filename: 'a.txt', contentType: 'text/plain', dataBase64: 'aGk=', size: 2 }],
    inReplyTo: '<msg@qq.com>',
    references: ['<msg@qq.com>'],
    draftUid: 12,
  }
  const fields = buildComposeFields(form)
  assert.deepEqual(fields, {
    to: 'a@qq.com, b@qq.com',
    subject: '主题',
    text: '正文\n第二行 ',
    attachments: [{ filename: 'a.txt', contentType: 'text/plain', dataBase64: 'aGk=' }],
    inReplyTo: '<msg@qq.com>',
    references: ['<msg@qq.com>'],
    bcc: 'bcc@qq.com',
  })
  assert.equal(Object.hasOwn(fields, 'cc'), false, '空 cc 应省略')
  assert.deepEqual(buildDraftInput(form), { ...fields, draftUid: 12 })
  assert.equal(Object.hasOwn(buildDraftInput({ ...form, draftUid: undefined }), 'draftUid'), false)
  assert.equal(buildSendInput(form).saveToSent, true)
  assert.equal(buildSendInput(form, false).saveToSent, false)
  assert.deepEqual(composerAttachmentToInput(form.attachments[0]), {
    filename: 'a.txt',
    contentType: 'text/plain',
    dataBase64: 'aGk=',
  })
})

test('词条与错误文案：中英键集合一致、fill 占位符、错误按状态/码本地化', () => {
  const { zh, en } = dictionaries()
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort(), '中英词条键集合应完全一致')
  for (const [key, value] of Object.entries(zh)) {
    assert.equal(typeof value, 'string', key)
    assert.ok(value.length > 0, key)
  }
  for (const [key, value] of Object.entries(en)) {
    assert.equal(typeof value, 'string', key)
    assert.ok(value.length > 0, key)
  }
  assert.equal(zh.panel, '邮箱')
  assert.equal(en.panel, 'Mail')
  assert.equal(fill('第 {start}–{end} 封，共 {total} 封', { start: '1', end: '25', total: '100' }), '第 1–25 封，共 100 封')
  assert.equal(fill('缺 {missing}', {}), '缺 {missing}')

  const t = (key) => `t:${key}`
  const apiError = (code, status, message = '') => new ApiError(code, status, message)
  assert.equal(errorText(apiError('NETWORK', 0), t), 't:error.network')
  assert.equal(errorText(apiError('BAD_RESPONSE', 200), t), 't:error.badResponse')
  assert.equal(errorText(apiError('FORBIDDEN', 403, '需要邮箱所有者权限'), t), 't:error.forbidden', '403 应提示权限问题')
  assert.equal(errorText(apiError('UNAUTHORIZED', 401), t), 't:error.unauthorized')
  assert.equal(errorText(apiError('UNAVAILABLE', 503), t), 't:error.unavailable')
  assert.equal(errorText(apiError('HTTP_ERROR', 500), t), 't:error.http', 'HTTP_ERROR 走模板，占位符未填时保留')
  assert.equal(errorText(apiError('INVALID_INPUT', 400, '请输入授权码'), t), '请输入授权码', '业务错误保留宿主可读消息')
  assert.equal(errorText(new Error('something failed'), t), 'something failed')
  assert.equal(errorText('weird', t), 't:error.generic')
  // fill 由调用方提供，errorText 直接返回带占位符的模板（调用方需要 fill）；此处只验证分支。
})
