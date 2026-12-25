/**
 * `/email-api` 同源路由：owner-only、跨站拒绝、请求体限制、错误信封、各端点形状与附件响应头。
 * 用真实的本地 HTTP 服务器 + 假 MailOperations 驱动，不依赖真实 QQ 或 DSH 进程。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { BODY_READ_TIMEOUT_MS, registerApi } from '../src/host/http.ts'
import { EmailError } from '../src/host/errors.ts'
import {
  API_PREFIX,
  API_ROUTES,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_PAGE_SIZE,
} from '../src/protocol.ts'

/* ------------------------------------------------------------- 夹具 */

const account = {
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

const clearedAccount = { ...account, configured: false, address: '', displayName: '', authCodeSet: false, source: 'none' }

const folders = [
  { path: 'INBOX', name: 'INBOX', role: 'inbox', delimiter: '/', unread: 1, total: 2 },
  { path: 'Drafts', name: 'Drafts', role: 'drafts', delimiter: '/', unread: 0, total: 1 },
  { path: 'Sent Messages', name: 'Sent Messages', role: 'sent', delimiter: '/', unread: 0, total: 5 },
  { path: 'Trash', name: 'Trash', role: 'trash', delimiter: '/', unread: 0, total: 0 },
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
  hasAttachments: false,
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
  text: '正文',
  html: '<p>正文</p>',
  attachments: [],
}

const listResult = { folder: 'INBOX', total: 2, matched: 1, offset: 0, limit: 25, messages: [summary] }

const draftContent = {
  draftUid: 7,
  folder: 'Drafts',
  to: 'rcpt@qq.com',
  subject: '草稿主题',
  text: '草稿正文',
  attachments: [],
  inReplyTo: '<m1@qq.com>',
  references: ['<m1@qq.com>'],
}

const prepared = {
  to: 'sender@qq.com',
  cc: 'cc@qq.com',
  subject: 'Re: 测试主题',
  text: '引用原文',
  inReplyTo: '<m1@qq.com>',
  references: ['<m0@qq.com>', '<m1@qq.com>'],
  source: { folder: 'INBOX', uid: 101, messageId: '<m1@qq.com>' },
}

const sendResult = {
  messageId: '<new@qq.com>',
  accepted: ['rcpt@qq.com'],
  rejected: [],
  response: '250 OK',
  savedToSent: true,
  sentFolder: 'Sent Messages',
  draftDeleted: true,
  warnings: [],
}

const secretAuthCode = 'qq-auth-code-secret-123'

/* ------------------------------------------------------------- 假服务 */

function createService(overrides = {}) {
  const calls = []
  const record = (name, args) => {
    calls.push({ name, args })
  }
  const base = {
    async accountSummary(...args) { record('accountSummary', args); return account },
    async saveAccount(...args) { record('saveAccount', args); return account },
    async clearAccount(...args) { record('clearAccount', args); return clearedAccount },
    async testConnection(...args) {
      record('testConnection', args)
      return { ok: true, imap: { ok: true, message: 'IMAP 连接成功' }, smtp: { ok: true, message: 'SMTP 连接成功' } }
    },
    async listFolders(...args) { record('listFolders', args); return folders },
    async listMessages(...args) { record('listMessages', args); return listResult },
    async readMessage(...args) { record('readMessage', args); return detail },
    async readAttachment(...args) {
      record('readAttachment', args)
      return { filename: '报表 2026.pdf', contentType: 'application/pdf', content: Buffer.from([0, 1, 2, 255, 10]) }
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
      return { uid: 77, folder: 'Drafts', replacedUid: input.draftUid ?? null, warnings: [] }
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

/* ------------------------------------------------------------- HTTP 辅助 */

const routePath = (route, query = '') => `${API_PREFIX}${route}${query}`

function request(base, path, { method = 'GET', body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } }
  if (body !== undefined) {
    if (!('content-type' in init.headers)) init.headers['content-type'] = 'application/json'
    init.body = typeof body === 'string' ? body : JSON.stringify(body)
  }
  return fetch(`${base}${path}`, init)
}

async function startApi(service, options = {}) {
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
  const errors = []
  const dispose = registerApi(webServer, service, {
    onError: (message, error) => errors.push([message, error]),
    ...options,
  })
  let peer = 'peer' in options ? options.peer : { principal: { kind: 'owner' } }
  const server = createServer((req, res) => {
    let pathname
    try {
      pathname = new URL(req.url, 'http://127.0.0.1').pathname
    } catch {
      res.statusCode = 400
      res.end()
      return
    }
    const route = routes.find(entry => (entry.kind === 'prefix'
      ? pathname === entry.path || pathname.startsWith(`${entry.path}/`)
      : pathname === entry.path))
    if (route === undefined) {
      res.statusCode = 404
      res.end('no route')
      return
    }
    Promise.resolve(route.handler(req, res, peer)).catch(() => {
      if (!res.headersSent) res.statusCode = 500
      res.end()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const base = `http://127.0.0.1:${address.port}`
  return {
    base,
    routes,
    errors,
    dispose,
    setPeer: (value) => { peer = value },
    request: (path, init) => request(base, path, init),
    close: () => new Promise(resolve => server.close(resolve)),
  }
}

function assertSecurityHeaders(response) {
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
}

async function expectFailure(response, status, code, pattern) {
  assert.equal(response.status, status)
  assertSecurityHeaders(response)
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.equal(body.error.code, code)
  assert.equal(typeof body.error.message, 'string')
  assert.ok(body.error.message.length > 0)
  assert.equal('stack' in body.error, false)
  if (pattern !== undefined) assert.match(body.error.message, pattern)
  return body
}

async function expectOkJson(response, status = 200) {
  assert.equal(response.status, status)
  assertSecurityHeaders(response)
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
  const body = await response.json()
  assert.equal(body.ok, true)
  return body
}

/* ------------------------------------------------------------- 注册与安全边界 */

test('registerApi 注册 prefix 路由 /email-api（auth required），返回可注销的 disposer', () => {
  const { service } = createService()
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
  const dispose = registerApi(webServer, service)
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, API_PREFIX)
  assert.equal(routes[0].auth, 'required')
  assert.equal(typeof routes[0].handler, 'function')
  assert.ok(BODY_READ_TIMEOUT_MS > 0)
  dispose()
  assert.equal(routes.length, 0)
})

test('owner-only：无 peer 或非 owner 一律 403，请求不进入服务', async () => {
  const { service, calls } = createService()
  const api = await startApi(service, { peer: null })
  try {
    await expectFailure(await api.request(routePath(API_ROUTES.account)), 403, 'FORBIDDEN')
    api.setPeer(undefined)
    await expectFailure(await api.request(routePath(API_ROUTES.account)), 403, 'FORBIDDEN')
    api.setPeer({ principal: { kind: 'viewer' } })
    await expectFailure(await api.request(routePath(API_ROUTES.account)), 403, 'FORBIDDEN')
    await expectFailure(
      await api.request(routePath(API_ROUTES.account), { method: 'POST', body: { address: 'x@qq.com' } }),
      403,
      'FORBIDDEN',
    )
    await expectFailure(await api.request(routePath(API_ROUTES.attachment) + '?folder=INBOX&uid=1&index=0'), 403, 'FORBIDDEN')
    assert.equal(calls.length, 0, '非 owner 请求不能触达邮件服务')

    api.setPeer({ principal: { kind: 'owner' } })
    const ok = await expectOkJson(await api.request(routePath(API_ROUTES.account)))
    assert.deepEqual(ok.account, account)
    assert.equal(calls.length, 1)
  } finally {
    api.dispose()
    await api.close()
  }
})

test('跨站防护：Sec-Fetch-Site 拒绝；缺失时 Origin/Referer 回退；同源与非浏览器缺省放行', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    for (const value of ['cross-site', 'same-site']) {
      const response = await api.request(routePath(API_ROUTES.folders), { headers: { 'sec-fetch-site': value } })
      await expectFailure(response, 403, 'FORBIDDEN')
    }
    for (const value of ['same-origin', 'none']) {
      const response = await api.request(routePath(API_ROUTES.folders), { headers: { 'sec-fetch-site': value } })
      await expectOkJson(response)
    }
    // 缺少 Sec-Fetch-Site 时：Origin / Referer 存在但跨源、null、畸形或 scheme 不同均拒绝。
    const origin = api.base
    const crossSiteHeaders = [
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { origin: `${origin}.evil.example` },
      { origin: origin.replace('127.0.0.1', 'localhost') },
      { origin: origin.replace(/^http:/, 'https:') },
      { origin: 'not a url' },
      { referer: 'https://evil.example/page' },
      { referer: 'null' },
      { referer: 'not a url' },
      { referer: origin.replace('127.0.0.1', 'localhost') + '/page' },
      { origin, referer: 'https://evil.example/page' },
      { origin: 'https://evil.example', referer: `${origin}/page` },
    ]
    for (const headers of crossSiteHeaders) {
      await expectFailure(
        await api.request(routePath(API_ROUTES.folders), { headers }),
        403,
        'FORBIDDEN',
      )
    }
    const callsBeforePost = calls.length
    await expectFailure(
      await api.request(routePath(API_ROUTES.accountClear), {
        method: 'POST',
        body: {},
        headers: { origin: 'https://evil.example' },
      }),
      403,
      'FORBIDDEN',
    )
    assert.equal(calls.length, callsBeforePost, '跨源 Origin 的 POST 不应触达服务')

    // 同源 Origin / Referer 放行；两者同时存在时以 Origin 为准。
    for (const headers of [
      { origin },
      { referer: `${origin}/panel` },
      { origin, referer: `${origin}/panel` },
    ]) {
      await expectOkJson(await api.request(routePath(API_ROUTES.folders), { headers }))
    }
    // 非浏览器客户端（Origin 与 Referer 都缺失）保持兼容。
    await expectOkJson(await api.request(routePath(API_ROUTES.folders)))
  } finally {
    api.dispose()
    await api.close()
  }
})

/* ------------------------------------------------------------- 账户端点 */

test('GET /account 返回账户安全视图（不含授权码字段）', async () => {
  const { service } = createService()
  const api = await startApi(service)
  try {
    const response = await api.request(routePath(API_ROUTES.account))
    const body = await expectOkJson(response)
    assert.deepEqual(body, { ok: true, account })
    assert.equal('authCode' in body.account, false)
  } finally {
    api.dispose()
    await api.close()
  }
})

test('POST /account 保存账户；authCode 省略/留空/传入都原样交给服务且不回显', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const first = await api.request(routePath(API_ROUTES.account), {
      method: 'POST',
      body: { address: 'me@qq.com', authCode: secretAuthCode, displayName: '我' },
    })
    const text = await first.clone().text()
    assert.ok(!text.includes(secretAuthCode), '响应不得回显授权码')
    await expectOkJson(first)
    assert.deepEqual(calls[0], {
      name: 'saveAccount',
      args: [{ address: 'me@qq.com', authCode: secretAuthCode, displayName: '我' }],
    })

    await expectOkJson(await api.request(routePath(API_ROUTES.account), {
      method: 'POST',
      body: { address: 'me@qq.com', authCode: '' },
    }))
    assert.deepEqual(calls[1], { name: 'saveAccount', args: [{ address: 'me@qq.com', authCode: '' }] })

    await expectOkJson(await api.request(routePath(API_ROUTES.account), {
      method: 'POST',
      body: { address: 'me@qq.com' },
    }))
    assert.deepEqual(calls[2], { name: 'saveAccount', args: [{ address: 'me@qq.com' }] })
  } finally {
    api.dispose()
    await api.close()
  }
})

test('POST /account 参数校验与非法 JSON', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    for (const body of [{}, { address: '' }, { address: '  ' }, { address: 123 }, { address: 'x@qq.com', authCode: 5 }, { address: 'x@qq.com', displayName: {} }]) {
      await expectFailure(
        await api.request(routePath(API_ROUTES.account), { method: 'POST', body }),
        400,
        'INVALID_INPUT',
      )
    }
    assert.equal(calls.length, 0)

    await expectFailure(
      await api.request(routePath(API_ROUTES.account), { method: 'POST', body: '{"address":' }),
      400,
      'INVALID_JSON',
    )
    await expectFailure(
      await api.request(routePath(API_ROUTES.account), { method: 'POST', body: '[]' }),
      400,
      'INVALID_INPUT',
    )
    assert.equal(calls.length, 0)
  } finally {
    api.dispose()
    await api.close()
  }
})

test('POST /account/test：省略 address 测试已保存账户；带 address 传 AccountInput；服务结果失败仍 200', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const empty = await expectOkJson(await api.request(routePath(API_ROUTES.accountTest), { method: 'POST', body: {} }))
    assert.equal(empty.result.ok, true)
    assert.equal(calls[0].name, 'testConnection')
    assert.equal(calls[0].args.length, 0, '空 body 传 undefined（不传参数）')

    const noBody = await expectOkJson(await api.request(routePath(API_ROUTES.accountTest), { method: 'POST' }))
    assert.equal(noBody.ok, true)
    assert.equal(calls[1].args.length, 0)

    await expectOkJson(await api.request(routePath(API_ROUTES.accountTest), {
      method: 'POST',
      body: { authCode: 'x', displayName: '显示名' },
    }))
    assert.equal(calls[2].args.length, 0, '只给 authCode/displayName 时按已保存账户处理')

    await expectOkJson(await api.request(routePath(API_ROUTES.accountTest), {
      method: 'POST',
      body: { address: '' },
    }))
    assert.equal(calls[3].args.length, 0, '空 address 按已保存账户处理')

    await expectOkJson(await api.request(routePath(API_ROUTES.accountTest), {
      method: 'POST',
      body: { address: 'new@qq.com' },
    }))
    assert.deepEqual(calls[4], { name: 'testConnection', args: [{ address: 'new@qq.com' }] })

    await expectOkJson(await api.request(routePath(API_ROUTES.accountTest), {
      method: 'POST',
      body: { address: 'new@qq.com', authCode: '', displayName: '新显示名' },
    }))
    assert.deepEqual(calls[5], {
      name: 'testConnection',
      args: [{ address: 'new@qq.com', authCode: '', displayName: '新显示名' }],
    })

    await expectFailure(
      await api.request(routePath(API_ROUTES.accountTest), { method: 'POST', body: { address: 123 } }),
      400,
      'INVALID_INPUT',
    )
    await expectFailure(
      await api.request(routePath(API_ROUTES.accountTest), { method: 'POST', body: { authCode: 123 } }),
      400,
      'INVALID_INPUT',
    )
    assert.equal(calls.length, 6)
  } finally {
    api.dispose()
    await api.close()
  }

  // 连接测试失败（result.ok=false）仍返回 200 + ConnectionTestResult。
  const failingResult = {
    ok: false,
    imap: { ok: true, message: 'IMAP 连接成功' },
    smtp: { ok: false, message: 'SMTP 登录失败：授权码无效' },
  }
  const failing = createService({ testConnection: () => failingResult })
  const failingApi = await startApi(failing.service)
  try {
    const body = await expectOkJson(await failingApi.request(routePath(API_ROUTES.accountTest), { method: 'POST', body: {} }))
    assert.deepEqual(body, { ok: true, result: failingResult })
  } finally {
    failingApi.dispose()
    await failingApi.close()
  }
})

test('POST /account/clear 调 clearAccount；GET 走 405', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const body = await expectOkJson(await api.request(routePath(API_ROUTES.accountClear), { method: 'POST', body: {} }))
    assert.deepEqual(body, { ok: true, account: clearedAccount })
    assert.deepEqual(calls, [{ name: 'clearAccount', args: [] }])

    const wrongMethod = await api.request(routePath(API_ROUTES.accountClear))
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.headers.get('allow'), 'POST')
    await expectFailure(wrongMethod, 405, 'METHOD_NOT_ALLOWED')
  } finally {
    api.dispose()
    await api.close()
  }
})

/* ------------------------------------------------------------- 文件夹 / 邮件列表与读取 */

test('GET /folders 返回文件夹列表', async () => {
  const { service } = createService()
  const api = await startApi(service)
  try {
    const body = await expectOkJson(await api.request(routePath(API_ROUTES.folders)))
    assert.deepEqual(body, { ok: true, folders })
  } finally {
    api.dispose()
    await api.close()
  }
})

test('GET /messages：校验并透传 folder/limit/offset/unreadOnly/query', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const body = await expectOkJson(await api.request(routePath(API_ROUTES.messages)))
    assert.deepEqual(body, { ok: true, result: listResult })
    assert.deepEqual(calls[0], { name: 'listMessages', args: [{}] })

    await expectOkJson(await api.request(
      routePath(API_ROUTES.messages, `?folder=Archive&limit=10&offset=5&unreadOnly=1&query=${encodeURIComponent('发票')}`),
    ))
    assert.deepEqual(calls[1], {
      name: 'listMessages',
      args: [{ folder: 'Archive', limit: 10, offset: 5, unreadOnly: true, query: '发票' }],
    })

    await expectOkJson(await api.request(routePath(API_ROUTES.messages, '?unreadOnly=0')))
    assert.deepEqual(calls[2], { name: 'listMessages', args: [{ unreadOnly: false }] })

    await expectOkJson(await api.request(routePath(API_ROUTES.messages, `?limit=${MAX_PAGE_SIZE}&unreadOnly=true&folder=&query=%20%20`)))
    assert.deepEqual(calls[3], { name: 'listMessages', args: [{ limit: MAX_PAGE_SIZE, unreadOnly: true }] })

    for (const query of ['?limit=0', `?limit=${MAX_PAGE_SIZE + 1}`, '?limit=abc', '?offset=-1', '?offset=abc', '?unreadOnly=maybe']) {
      await expectFailure(await api.request(routePath(API_ROUTES.messages, query)), 400, 'INVALID_INPUT')
    }
    assert.equal(calls.length, 4, '非法查询参数不调用邮件服务')
  } finally {
    api.dispose()
    await api.close()
  }
})

test('POST /messages/read：默认与显式 markSeen；参数校验', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const body = await expectOkJson(await api.request(routePath(API_ROUTES.messageRead), {
      method: 'POST',
      body: { folder: 'INBOX', uid: 101 },
    }))
    assert.deepEqual(body, { ok: true, message: detail })
    assert.deepEqual(calls[0], { name: 'readMessage', args: ['INBOX', 101] })

    await expectOkJson(await api.request(routePath(API_ROUTES.messageRead), {
      method: 'POST',
      body: { folder: 'INBOX', uid: 101, markSeen: false },
    }))
    assert.deepEqual(calls[1], { name: 'readMessage', args: ['INBOX', 101, { markSeen: false }] })

    for (const body of [
      {},
      { folder: '', uid: 101 },
      { folder: 'INBOX' },
      { folder: 'INBOX', uid: 0 },
      { folder: 'INBOX', uid: '101' },
      { folder: 'INBOX', uid: 101, markSeen: 'no' },
    ]) {
      await expectFailure(
        await api.request(routePath(API_ROUTES.messageRead), { method: 'POST', body }),
        400,
        'INVALID_INPUT',
      )
    }
    assert.equal(calls.length, 2)
  } finally {
    api.dispose()
    await api.close()
  }
})

test('POST /messages/update：6 个动作；move 需要 targetFolder；参数校验', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const body = await expectOkJson(await api.request(routePath(API_ROUTES.messageUpdate), {
      method: 'POST',
      body: { folder: 'INBOX', uid: 101, action: 'markRead' },
    }))
    assert.deepEqual(body.result, { action: 'markRead', folder: 'INBOX', uid: 101, movedTo: null, deleted: false })
    assert.deepEqual(calls[0], { name: 'updateMessage', args: [{ folder: 'INBOX', uid: 101, action: 'markRead' }] })

    const moved = await expectOkJson(await api.request(routePath(API_ROUTES.messageUpdate), {
      method: 'POST',
      body: { folder: 'INBOX', uid: 101, action: 'move', targetFolder: 'Archive' },
    }))
    assert.equal(moved.result.movedTo, 'Archive')
    assert.deepEqual(calls[1], {
      name: 'updateMessage',
      args: [{ folder: 'INBOX', uid: 101, action: 'move', targetFolder: 'Archive' }],
    })

    const deleted = await expectOkJson(await api.request(routePath(API_ROUTES.messageUpdate), {
      method: 'POST',
      body: { folder: 'Trash', uid: 101, action: 'delete', targetFolder: 'ignored' },
    }))
    assert.equal(deleted.result.deleted, true)
    assert.deepEqual(calls[2], { name: 'updateMessage', args: [{ folder: 'Trash', uid: 101, action: 'delete' }] })

    for (const body of [
      { folder: 'INBOX', uid: 101, action: 'move' },
      { folder: 'INBOX', uid: 101, action: 'move', targetFolder: '  ' },
      { folder: 'INBOX', uid: 101, action: 'archive' },
      { folder: 'INBOX', uid: 101 },
      { folder: 'INBOX', action: 'flag' },
      { uid: 101, action: 'flag' },
    ]) {
      await expectFailure(
        await api.request(routePath(API_ROUTES.messageUpdate), { method: 'POST', body }),
        400,
        'INVALID_INPUT',
      )
    }
    assert.equal(calls.length, 3)
  } finally {
    api.dispose()
    await api.close()
  }
})

/* ------------------------------------------------------------- 附件 */

test('GET /attachment：二进制内容与响应头（含中文 filename*、no-store、nosniff）', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const response = await api.request(routePath(API_ROUTES.attachment, '?folder=INBOX&uid=101&index=0'))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/pdf')
    const disposition = response.headers.get('content-disposition')
    assert.match(disposition, /^attachment; filename="/)
    assert.ok(
      disposition.includes(`filename*=UTF-8''%E6%8A%A5%E8%A1%A8%202026.pdf`),
      `content-disposition 应带 RFC 5987 filename*：${disposition}`,
    )
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(response.headers.get('content-length'), '5')
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.deepEqual([...bytes], [0, 1, 2, 255, 10])
    assert.deepEqual(calls[0], { name: 'readAttachment', args: ['INBOX', 101, 0] })
  } finally {
    api.dispose()
    await api.close()
  }
})

test('GET /attachment：参数校验、NOT_FOUND 错误信封与响应头注入防护', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    for (const query of ['', '?uid=101&index=0', '?folder=INBOX&index=0', '?folder=INBOX&uid=101', '?folder=INBOX&uid=abc&index=0', '?folder=INBOX&uid=0&index=0', '?folder=INBOX&uid=101&index=-1']) {
      await expectFailure(await api.request(routePath(API_ROUTES.attachment, query)), 400, 'INVALID_INPUT')
    }
    assert.equal(calls.length, 0)

    const wrongMethod = await api.request(routePath(API_ROUTES.attachment, '?folder=INBOX&uid=101&index=0'), { method: 'POST', body: {} })
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.headers.get('allow'), 'GET')
    await expectFailure(wrongMethod, 405, 'METHOD_NOT_ALLOWED')
  } finally {
    api.dispose()
    await api.close()
  }

  const missing = createService({
    readAttachment: () => {
      throw new EmailError('NOT_FOUND', '找不到这封邮件')
    },
  })
  const missingApi = await startApi(missing.service)
  try {
    const response = await missingApi.request(routePath(API_ROUTES.attachment, '?folder=INBOX&uid=9&index=0'))
    await expectFailure(response, 404, 'NOT_FOUND', /找不到这封邮件/)
  } finally {
    missingApi.dispose()
    await missingApi.close()
  }

  // 恶意文件名不能注入响应头；空 contentType 回退到 octet-stream。
  const hostile = createService({
    readAttachment: () => ({
      filename: 'evil"\r\nX-Injected: yes.txt',
      contentType: '',
      content: Buffer.from('ok'),
    }),
  })
  const hostileApi = await startApi(hostile.service)
  try {
    const response = await hostileApi.request(routePath(API_ROUTES.attachment, '?folder=INBOX&uid=1&index=0'))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('x-injected'), null)
    assert.equal(response.headers.get('content-type'), 'application/octet-stream')
    const disposition = response.headers.get('content-disposition')
    assert.ok(!disposition.includes('\r') && !disposition.includes('\n'))
    assert.ok(disposition.includes('filename="evil_'))
    assert.ok(disposition.includes("filename*=UTF-8''evil___X-Injected%3A%20yes.txt"))
  } finally {
    hostileApi.dispose()
    await hostileApi.close()
  }
})

test('GET /attachment：Content-Type 仅保留合法 MIME type/subtype，异常值回退 octet-stream 且不 500', async () => {
  let current
  const { service } = createService({
    readAttachment: () => ({
      filename: 'a.bin',
      contentType: current,
      content: Buffer.from('ok'),
    }),
  })
  const api = await startApi(service)
  try {
    const valid = [
      'application/pdf',
      'image/png',
      'image/jpeg',
      'IMAGE/WEBP',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      '  application/octet-stream  ',
    ]
    for (const raw of valid) {
      current = raw
      const response = await api.request(routePath(API_ROUTES.attachment, '?folder=INBOX&uid=1&index=0'))
      assert.equal(response.status, 200, raw)
      assert.equal(response.headers.get('content-type'), raw.trim(), raw)
      assert.equal(response.headers.get('x-injected'), null, raw)
      assert.equal(response.headers.get('cache-control'), 'no-store', raw)
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff', raw)
      assert.equal(await response.text(), 'ok', raw)
    }

    const invalid = [
      '',
      '   ',
      'text/plain; charset=utf-8',
      'text/html\r\nX-Injected: yes',
      'application/pdf\n',
      'text/plain\u0000',
      'text',
      'text/',
      '/plain',
      'text/pl ain',
      'text/plain, text/html',
      'text/plain"quoted"',
      'text/plain\\evil',
      `${'a'.repeat(256)}/plain`,
      null,
      undefined,
      42,
    ]
    for (const raw of invalid) {
      current = raw
      const response = await api.request(routePath(API_ROUTES.attachment, '?folder=INBOX&uid=1&index=0'))
      assert.equal(response.status, 200, `应回退而不是 500：${String(raw)}`)
      assert.equal(response.headers.get('content-type'), 'application/octet-stream', String(raw))
      assert.equal(response.headers.get('x-injected'), null, String(raw))
      assert.equal(await response.text(), 'ok', String(raw))
    }
  } finally {
    api.dispose()
    await api.close()
  }
})

/* ------------------------------------------------------------- 草稿 / 回复 / 发送 */

test('POST /drafts：保存草稿字段透传、draftUid 更新、校验与附件结构', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const payload = {
      to: 'rcpt@qq.com',
      cc: 'cc@qq.com',
      bcc: 'bcc@qq.com',
      subject: '主题',
      text: '正文',
      attachments: [{ filename: 'a.txt', contentType: 'text/plain', dataBase64: 'aGVsbG8=' }],
      inReplyTo: '<m1@qq.com>',
      references: ['<m0@qq.com>'],
      draftUid: 12,
      ignored: 'x',
    }
    const body = await expectOkJson(await api.request(routePath(API_ROUTES.drafts), { method: 'POST', body: payload }))
    assert.deepEqual(body, { ok: true, result: { uid: 77, folder: 'Drafts', replacedUid: 12, warnings: [] } })
    assert.deepEqual(calls[0], {
      name: 'saveDraft',
      args: [{
        to: 'rcpt@qq.com',
        cc: 'cc@qq.com',
        bcc: 'bcc@qq.com',
        subject: '主题',
        text: '正文',
        attachments: [{ filename: 'a.txt', contentType: 'text/plain', dataBase64: 'aGVsbG8=' }],
        inReplyTo: '<m1@qq.com>',
        references: ['<m0@qq.com>'],
        draftUid: 12,
      }],
    })

    const minimal = await expectOkJson(await api.request(routePath(API_ROUTES.drafts), {
      method: 'POST',
      body: { to: 'rcpt@qq.com', text: '', inReplyTo: null },
    }))
    assert.equal(minimal.result.replacedUid, null)
    assert.deepEqual(calls[1], {
      name: 'saveDraft',
      args: [{ to: 'rcpt@qq.com', text: '', inReplyTo: null }],
    })

    // 未写完的草稿：省略 to 或 to 为空串都可以保存（to 按 '' 传给服务）。
    const withoutTo = await expectOkJson(await api.request(routePath(API_ROUTES.drafts), {
      method: 'POST',
      body: { text: '未写完的草稿' },
    }))
    assert.equal(withoutTo.result.replacedUid, null)
    assert.deepEqual(calls[2], {
      name: 'saveDraft',
      args: [{ to: '', text: '未写完的草稿' }],
    })

    await expectOkJson(await api.request(routePath(API_ROUTES.drafts), {
      method: 'POST',
      body: { to: '', text: '', subject: '空收件人草稿' },
    }))
    assert.deepEqual(calls[3], {
      name: 'saveDraft',
      args: [{ to: '', text: '', subject: '空收件人草稿' }],
    })

    for (const body of [
      {}, // 缺 text 仍失败
      { to: 'a@qq.com' }, // 缺 text 仍失败（to 可以没有，但 text 不行）
      { to: 5, text: 'x' }, // to 类型非字符串仍失败
      { to: null, text: 'x' },
      { to: 'a@qq.com', text: 5 },
      { to: 'a@qq.com', text: 'x', attachments: 'nope' },
      { to: 'a@qq.com', text: 'x', attachments: [{ filename: 'a.txt' }] },
      { to: 'a@qq.com', text: 'x', attachments: [{ filename: 'a.txt', dataBase64: 'data:text/plain;base64,aGk=' }] },
      { to: 'a@qq.com', text: 'x', attachments: [{ filename: '', dataBase64: 'aGk=' }] },
      { to: 'a@qq.com', text: 'x', draftUid: 0 },
      { to: 'a@qq.com', text: 'x', references: 'nope' },
      { to: 'a@qq.com', text: 'x', inReplyTo: 5 },
    ]) {
      await expectFailure(
        await api.request(routePath(API_ROUTES.drafts), { method: 'POST', body }),
        400,
        'INVALID_INPUT',
      )
    }
    assert.equal(calls.length, 4)
  } finally {
    api.dispose()
    await api.close()
  }
})

test('POST /drafts 与 /send：附件 base64 走 mime 统一校验器，数量/大小上限与 contentType 清洗生效', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    // 合法 base64（含空白）归一化后通过；合法 contentType 保留，非法 contentType 省略。
    const payload = {
      to: '',
      text: 'x',
      attachments: [
        { filename: 'a.txt', contentType: ' text/plain ', dataBase64: 'aGVs\nbG8=' },
        { filename: 'b.png', contentType: 'image/png; name="a.png"', dataBase64: 'aGk=' },
        { filename: 'c.bin', contentType: 'text/plain\r\nX-Injected: 1', dataBase64: 'aGVsbG8=' },
      ],
    }
    await expectOkJson(await api.request(routePath(API_ROUTES.drafts), { method: 'POST', body: payload }))
    assert.deepEqual(calls.at(-1).args[0].attachments, [
      { filename: 'a.txt', contentType: 'text/plain', dataBase64: 'aGVsbG8=' },
      { filename: 'b.png', contentType: 'image/png; name="a.png"', dataBase64: 'aGk=' },
      { filename: 'c.bin', dataBase64: 'aGVsbG8=' },
    ])

    // data: 前缀、非 4 倍数、非法字符、错误填充：/drafts 与 /send 都在 HTTP 层 400 INVALID_INPUT，不调用服务。
    const badBase64 = [
      ['data: 前缀', 'data:text/plain;base64,aGk='],
      ['非 4 倍数', 'aGVsbG8'],
      ['非法字符', 'aGVsbG8*'],
      ['非法填充位置', 'aGk=AA=='],
      ['全等号填充', '===='],
    ]
    for (const [label, dataBase64] of badBase64) {
      const before = calls.length
      for (const route of [API_ROUTES.drafts, API_ROUTES.send]) {
        const body = route === API_ROUTES.drafts
          ? { to: '', text: 'x', attachments: [{ filename: 'a.txt', dataBase64 }] }
          : { to: 'a@qq.com', text: 'x', attachments: [{ filename: 'a.txt', dataBase64 }] }
        const failure = await expectFailure(
          await api.request(routePath(route), { method: 'POST', body }),
          400,
          'INVALID_INPUT',
        )
        assert.match(failure.error.message, /base64|data:/, `${label}（${route}）`)
      }
      assert.equal(calls.length, before, `非法 base64 不应调用服务：${label}`)
    }

    // 数量上限：超过 MAX_ATTACHMENTS 在 HTTP 层拒绝，不调用服务。
    const tooMany = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, index) => ({
      filename: `f${index}.txt`,
      dataBase64: 'aGk=',
    }))
    const beforeCount = calls.length
    await expectFailure(
      await api.request(routePath(API_ROUTES.drafts), {
        method: 'POST',
        body: { to: '', text: 'x', attachments: tooMany },
      }),
      400,
      'INVALID_INPUT',
      /附件/,
    )
    assert.equal(calls.length, beforeCount, '超过附件数量上限不应调用服务')

    // 单附件大小上限：合法 base64 但解码后 20 MiB + 4 字节，HTTP 层拒绝且不调用服务。
    const oversized = 'A'.repeat(27_962_032)
    assert.ok(Buffer.from(oversized, 'base64').length > MAX_ATTACHMENT_BYTES)
    const beforeSize = calls.length
    await expectFailure(
      await api.request(routePath(API_ROUTES.drafts), {
        method: 'POST',
        body: { to: '', text: 'x', attachments: [{ filename: 'big.bin', dataBase64: oversized }] },
      }),
      400,
      'INVALID_INPUT',
      /上限/,
    )
    assert.equal(calls.length, beforeSize, '超过单附件大小上限不应调用服务')

    // 合计大小上限：两个各 10.5 MB（未超过单件上限）合计超过 20 MiB，HTTP 层拒绝。
    const halfish = 'A'.repeat(14_000_000)
    assert.equal(Buffer.from(halfish, 'base64').length, 10_500_000)
    const beforeTotal = calls.length
    await expectFailure(
      await api.request(routePath(API_ROUTES.drafts), {
        method: 'POST',
        body: {
          to: '',
          text: 'x',
          attachments: [
            { filename: 'p1.bin', dataBase64: halfish },
            { filename: 'p2.bin', dataBase64: halfish },
          ],
        },
      }),
      400,
      'INVALID_INPUT',
      /总大小|上限/,
    )
    assert.equal(calls.length, beforeTotal, '超过附件合计大小上限不应调用服务')
  } finally {
    api.dispose()
    await api.close()
  }
})

test('POST /drafts/read：带 folder 或默认按 role=drafts 找草稿箱', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const withFolder = await expectOkJson(await api.request(routePath(API_ROUTES.draftRead), {
      method: 'POST',
      body: { folder: 'Drafts', uid: 7 },
    }))
    assert.deepEqual(withFolder, { ok: true, draft: draftContent })
    assert.deepEqual(calls[0], { name: 'readDraft', args: ['Drafts', 7] })

    const withoutFolder = await expectOkJson(await api.request(routePath(API_ROUTES.draftRead), {
      method: 'POST',
      body: { uid: 7 },
    }))
    assert.deepEqual(withoutFolder, { ok: true, draft: draftContent })
    assert.deepEqual(calls.slice(1), [
      { name: 'listFolders', args: [] },
      { name: 'readDraft', args: ['Drafts', 7] },
    ])

    await expectFailure(await api.request(routePath(API_ROUTES.draftRead), { method: 'POST', body: {} }), 400, 'INVALID_INPUT')
    await expectFailure(await api.request(routePath(API_ROUTES.draftRead), { method: 'POST', body: { uid: 0 } }), 400, 'INVALID_INPUT')
  } finally {
    api.dispose()
    await api.close()
  }

  const noDrafts = createService({ listFolders: () => folders.filter(folder => folder.role !== 'drafts') })
  const noDraftsApi = await startApi(noDrafts.service)
  try {
    const failure = await expectFailure(
      await noDraftsApi.request(routePath(API_ROUTES.draftRead), { method: 'POST', body: { uid: 7 } }),
      400,
      'FOLDER_NOT_FOUND',
    )
    assert.match(failure.error.message, /草稿箱/)
    assert.deepEqual(noDrafts.calls.map(entry => entry.name), ['listFolders'])
  } finally {
    noDraftsApi.dispose()
    await noDraftsApi.close()
  }
})

test('POST /reply/prepare：传入 folder/uid/mode/locale；模式与 locale 校验', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const body = await expectOkJson(await api.request(routePath(API_ROUTES.replyPrepare), {
      method: 'POST',
      body: { folder: 'INBOX', uid: 101, mode: 'reply' },
    }))
    assert.deepEqual(body, { ok: true, draft: prepared })
    assert.deepEqual(calls[0], { name: 'prepareReply', args: [{ folder: 'INBOX', uid: 101, mode: 'reply' }] })

    await expectOkJson(await api.request(routePath(API_ROUTES.replyPrepare), {
      method: 'POST',
      body: { folder: 'INBOX', uid: 101, mode: 'replyAll', locale: 'zh' },
    }))
    assert.deepEqual(calls[1], { name: 'prepareReply', args: [{ folder: 'INBOX', uid: 101, mode: 'replyAll', locale: 'zh' }] })

    await expectOkJson(await api.request(routePath(API_ROUTES.replyPrepare), {
      method: 'POST',
      body: { folder: 'INBOX', uid: 101, mode: 'forward', locale: 'en' },
    }))
    assert.deepEqual(calls[2], { name: 'prepareReply', args: [{ folder: 'INBOX', uid: 101, mode: 'forward', locale: 'en' }] })

    for (const body of [
      { folder: 'INBOX', uid: 101, mode: 'nope' },
      { folder: 'INBOX', uid: 101 },
      { folder: 'INBOX', uid: 101, mode: 'reply', locale: 'fr' },
      { folder: 'INBOX', uid: 101, mode: 'reply', locale: 5 },
      { folder: 'INBOX', uid: 0, mode: 'reply' },
      { uid: 101, mode: 'reply' },
    ]) {
      await expectFailure(
        await api.request(routePath(API_ROUTES.replyPrepare), { method: 'POST', body }),
        400,
        'INVALID_INPUT',
      )
    }
    assert.equal(calls.length, 3)
    assert.equal(calls.some(entry => entry.name === 'createReplyDraft'), false)
  } finally {
    api.dispose()
    await api.close()
  }
})

test('POST /send：透传 ComposeFields + draftUid/saveToSent；只给 draftUid 不符合 HTTP 契约', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const payload = {
      to: 'rcpt@qq.com',
      cc: 'cc@qq.com',
      bcc: 'bcc@qq.com',
      subject: '主题',
      text: '正文',
      attachments: [{ filename: 'a.txt', dataBase64: 'aGVsbG8=' }],
      inReplyTo: '<m1@qq.com>',
      references: ['<m1@qq.com>'],
      draftUid: 7,
      saveToSent: false,
    }
    const body = await expectOkJson(await api.request(routePath(API_ROUTES.send), { method: 'POST', body: payload }))
    assert.deepEqual(body, { ok: true, result: sendResult })
    assert.deepEqual(calls[0], {
      name: 'send',
      args: [{
        to: 'rcpt@qq.com',
        cc: 'cc@qq.com',
        bcc: 'bcc@qq.com',
        subject: '主题',
        text: '正文',
        attachments: [{ filename: 'a.txt', dataBase64: 'aGVsbG8=' }],
        inReplyTo: '<m1@qq.com>',
        references: ['<m1@qq.com>'],
        draftUid: 7,
        saveToSent: false,
      }],
    })

    await expectOkJson(await api.request(routePath(API_ROUTES.send), {
      method: 'POST',
      body: { to: 'rcpt@qq.com', text: '' },
    }))
    assert.deepEqual(calls[1], { name: 'send', args: [{ to: 'rcpt@qq.com', text: '' }] })

    for (const body of [
      {},
      { draftUid: 7 },
      { to: '', text: 'x' },
      { to: '   ', text: 'x' },
      { to: 'a@qq.com' },
      { to: 'a@qq.com', text: 5 },
      { to: 'a@qq.com', text: 'x', draftUid: 0 },
      { to: 'a@qq.com', text: 'x', saveToSent: 'yes' },
      { to: 'a@qq.com', text: 'x', attachments: 'nope' },
    ]) {
      await expectFailure(
        await api.request(routePath(API_ROUTES.send), { method: 'POST', body }),
        400,
        'INVALID_INPUT',
      )
    }
    assert.equal(calls.length, 2, 'HTTP /send 始终要求 to + text，且不读取草稿')
    assert.equal(calls.some(entry => entry.name === 'listFolders' || entry.name === 'readDraft'), false)

    // 服务返回的 warnings / savedToSent / draftDeleted 原样透出，不把已发送说成失败。
    const warned = { ...sendResult, savedToSent: false, draftDeleted: false, warnings: ['已发送副本保存失败', '删除草稿失败'] }
    const warnedService = createService({ send: () => warned })
    const warnedApi = await startApi(warnedService.service)
    try {
      const warnedBody = await expectOkJson(await warnedApi.request(routePath(API_ROUTES.send), {
        method: 'POST',
        body: { to: 'a@qq.com', text: 'x' },
      }))
      assert.deepEqual(warnedBody.result, warned)
    } finally {
      warnedApi.dispose()
      await warnedApi.close()
    }
  } finally {
    api.dispose()
    await api.close()
  }
})

/* ------------------------------------------------------------- 错误映射 */

test('EmailError 按 status 返回错误信封；未知错误 500 且不回显内部细节与堆栈', async () => {
  const cases = [
    [new EmailError('NOT_CONFIGURED', '尚未配置 QQ 邮箱，请先在面板里保存账户'), 400, 'NOT_CONFIGURED'],
    [new EmailError('IMAP_ERROR', 'IMAP 连接失败：认证失败'), 502, 'IMAP_ERROR'],
    [new EmailError('SMTP_ERROR', 'SMTP 发送失败：连接超时'), 502, 'SMTP_ERROR'],
    [new EmailError('NOT_FOUND', '找不到这封邮件'), 404, 'NOT_FOUND'],
    [new EmailError('FOLDER_NOT_FOUND', '找不到文件夹'), 400, 'FOLDER_NOT_FOUND'],
    [new EmailError('CONTACT_CONFLICT', '联系人冲突'), 409, 'CONTACT_CONFLICT'],
    [new EmailError('INVALID_INPUT', '输入不合法', 422), 422, 'INVALID_INPUT'],
  ]
  for (const [error, status, code] of cases) {
    const { service } = createService({
      accountSummary: () => {
        throw error
      },
    })
    const api = await startApi(service)
    try {
      const failure = await expectFailure(await api.request(routePath(API_ROUTES.account)), status, code)
      assert.equal(failure.error.message, error.message)
    } finally {
      api.dispose()
      await api.close()
    }
  }

  const internal = new Error('boom: secret-auth-code-stack')
  const { service } = createService({
    accountSummary: () => {
      throw internal
    },
  })
  const api = await startApi(service)
  try {
    const response = await api.request(routePath(API_ROUTES.account))
    assert.equal(response.status, 500)
    assertSecurityHeaders(response)
    const text = await response.text()
    assert.ok(!text.includes('boom'), '响应不得包含内部错误消息')
    assert.ok(!text.includes('secret-auth-code-stack'), '响应不得包含内部细节或凭据')
    assert.ok(!text.includes('at '), '响应不得包含堆栈')
    const body = JSON.parse(text)
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'INTERNAL')
    assert.equal(typeof body.error.message, 'string')
    assert.equal(api.errors.length, 1, '未知错误应写入宿主日志出口')
    assert.match(api.errors[0][0], /GET \/account/)
    assert.equal(api.errors[0][1], internal)
    assert.equal(api.errors[0][1].message, internal.message)
  } finally {
    api.dispose()
    await api.close()
  }
})

/* ------------------------------------------------------------- 请求体 / 方法 / 未知端点 */

test('请求体上限：超过 maxBodyBytes 返回 413 信封且不调用服务；小请求正常', async () => {
  const { service, calls } = createService()
  const api = await startApi(service, { maxBodyBytes: 1024 })
  try {
    const small = await expectOkJson(await api.request(routePath(API_ROUTES.account), {
      method: 'POST',
      body: { address: 'a@qq.com' },
    }))
    assert.equal(small.ok, true)
    assert.equal(calls.length, 1)

    const oversized = await api.request(routePath(API_ROUTES.account), {
      method: 'POST',
      body: { address: 'a@qq.com', displayName: 'x'.repeat(4000) },
    })
    await expectFailure(oversized, 413, 'PAYLOAD_TOO_LARGE')
    assert.equal(calls.length, 1, '超限请求不调用服务')
  } finally {
    api.dispose()
    await api.close()
  }
})

test('请求体读取超时返回 408 信封', async () => {
  const { service, calls } = createService()
  const api = await startApi(service, { bodyReadTimeoutMs: 60 })
  try {
    const url = `${api.base}${routePath(API_ROUTES.account)}`
    const result = await new Promise((resolve, reject) => {
      const client = httpRequest(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      })
      const timer = setTimeout(() => {
        client.destroy()
        reject(new Error('等待 408 响应超时'))
      }, 3000)
      client.on('response', (response) => {
        const chunks = []
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => {
          clearTimeout(timer)
          client.destroy()
          resolve({
            status: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      })
      client.on('error', () => {})
      // 故意只写一半请求体且不 end()，让服务端读超时。
      client.write('{"address":"slow@qq.com"')
    })
    assert.equal(result.status, 408)
    assert.equal(result.headers['cache-control'], 'no-store')
    assert.equal(result.headers['x-content-type-options'], 'nosniff')
    const payload = JSON.parse(result.body)
    assert.equal(payload.ok, false)
    assert.equal(payload.error.code, 'REQUEST_TIMEOUT')
    assert.equal(calls.length, 0)
  } finally {
    api.dispose()
    await api.close()
  }
})

test('方法不匹配 405（允许方法正确并带 Allow）与未知端点 404；尾斜杠归一化', async () => {
  const { service, calls } = createService()
  const api = await startApi(service)
  try {
    const putAccount = await api.request(routePath(API_ROUTES.account), { method: 'PUT', body: {} })
    assert.equal(putAccount.status, 405)
    assert.equal(putAccount.headers.get('allow'), 'GET, POST')
    await expectFailure(putAccount, 405, 'METHOD_NOT_ALLOWED')

    const deleteMessages = await api.request(routePath(API_ROUTES.messages), { method: 'DELETE' })
    assert.equal(deleteMessages.headers.get('allow'), 'GET')
    await expectFailure(deleteMessages, 405, 'METHOD_NOT_ALLOWED')

    const getSend = await api.request(routePath(API_ROUTES.send))
    assert.equal(getSend.headers.get('allow'), 'POST')
    await expectFailure(getSend, 405, 'METHOD_NOT_ALLOWED')

    const patchDrafts = await api.request(routePath(API_ROUTES.drafts), { method: 'PATCH', body: {} })
    assert.equal(patchDrafts.headers.get('allow'), 'POST')
    await expectFailure(patchDrafts, 405, 'METHOD_NOT_ALLOWED')

    const getClear = await api.request(routePath(API_ROUTES.accountClear))
    await expectFailure(getClear, 405, 'METHOD_NOT_ALLOWED')

    await expectFailure(await api.request(routePath('/unknown')), 404, 'NOT_FOUND')
    await expectFailure(await api.request(API_PREFIX), 404, 'NOT_FOUND')
    await expectFailure(await api.request(`${API_PREFIX}/`), 404, 'NOT_FOUND')

    // 尾斜杠归一化到同一路由。
    await expectOkJson(await api.request(`${API_PREFIX}${API_ROUTES.folders}/`))
    assert.equal(calls.filter(entry => entry.name === 'listFolders').length, 1)
  } finally {
    api.dispose()
    await api.close()
  }
})
