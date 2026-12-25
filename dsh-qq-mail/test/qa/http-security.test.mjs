/**
 * QA 独立验收：`/email-api` 的安全边界。
 *
 * 只挂真实 `registerApi()`，业务侧注入假 MailOperations，HTTP 走真实 node:http：
 *   - 路由声明为 prefix /email-api、auth required；
 *   - 仅 owner：非 owner 与无 peer 一律 403 信封，且不触碰服务；
 *   - 跨站 Sec-Fetch-Site 拒绝，same-origin / none 放行；
 *   - 所有 JSON 响应 no-store + nosniff，错误信封不泄露堆栈 / 内部消息；
 *   - 请求体超限 413、非法 JSON 400、形状错误 400，均为 JSON 信封；
 *   - 不支持的方法 405 或 404；
 *   - 附件下载：正确字节、content-type、content-disposition（filename* 编码、不注入响应头）、no-store；
 *   - 授权码只进服务参数，不出现在响应/错误信息里。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createFakeMail } from './fake-mail.mjs'
import { startApiServer, request } from '../qa-fake-host.mjs'
import { API_PREFIX, API_ROUTES, MAX_API_BODY_BYTES } from '../../src/protocol.ts'
import { EmailError } from '../../src/host/errors.ts'
import { registerApi } from '../../src/host/http.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

/** 建立一个挂在真实 HTTP 服务上的邮箱 API。 */
async function setup(options = {}) {
  const mail = createFakeMail(options.handlers ? { handlers: options.handlers } : {})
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
  const dispose = registerApi(webServer, mail, {
    onError: (message, error) => errors.push({ message, error }),
    ...(options.apiOptions ?? {}),
  })
  const server = await startApiServer(routes)
  return {
    mail,
    routes,
    errors,
    dispose,
    server,
    call: (path, requestOptions) => request(server.base, path.startsWith(API_PREFIX) ? path : `${API_PREFIX}${path}`, requestOptions),
    async close() {
      dispose()
      await server.close()
    },
  }
}

/** 请求体读取超时：发一个永不结束的请求，看服务端是否在限定时间内回 JSON 信封。 */
function slowBodyRequest(base, path, holdMs) {
  return new Promise((resolveResult) => {
    const url = new URL(`${base}${path}`)
    let settled = false
    const settle = (value) => {
      if (settled) return
      settled = true
      resolveResult(value)
    }
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': '100' },
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          text += chunk
        })
        res.on('end', () => settle({ status: res.statusCode, headers: res.headers, text }))
      },
    )
    req.on('error', (error) => settle({ error }))
    req.write('{"address":"')
    // 不调用 req.end()：body 永远读不完。
    setTimeout(() => {
      req.destroy()
      settle({ timeoutWithoutResponse: true })
    }, holdMs).unref?.()
  })
}

test('路由声明：prefix /email-api、auth required，disposer 可撤销', async () => {
  const api = await setup()
  try {
    assert.equal(api.routes.length, 1)
    const route = api.routes[0]
    assert.equal(route.kind, 'prefix')
    assert.equal(route.path, API_PREFIX)
    assert.equal(route.path, '/email-api')
    assert.equal(route.auth, 'required')
    assert.equal(typeof route.handler, 'function')
  } finally {
    await api.close()
  }
  assert.equal(api.routes.length, 0, 'disposer 应撤销路由')
})

test('所有 JSON 成功响应都带 no-store / nosniff / application/json', async () => {
  const api = await setup()
  try {
    for (const path of [API_ROUTES.account, API_ROUTES.folders, API_ROUTES.messages]) {
      const response = await api.call(path)
      assert.equal(response.status, 200, path)
      assert.match(response.headers.get('content-type') ?? '', /application\/json/)
      assert.equal(response.headers.get('cache-control'), 'no-store', path)
      assert.equal(response.headers.get('x-content-type-options'), 'nosniff', path)
      assert.equal(response.json.ok, true, `${path} 应返回 ok:true 信封`)
      assert.equal(typeof response.json.error, 'undefined')
      assert.ok(!/"authCode"\s*:/.test(response.text), `${path} 响应不应出现 authCode 字段`)
    }
    // 成功信封形状与 protocol.ts 一致。
    assert.equal(typeof (await api.call(API_ROUTES.account)).json.account.address, 'string')
    assert.ok(Array.isArray((await api.call(API_ROUTES.folders)).json.folders))
    assert.ok(Array.isArray((await api.call(API_ROUTES.messages)).json.result.messages))
  } finally {
    await api.close()
  }
})

test('仅 owner：非 owner 与无 peer 一律 403 信封，且不调用服务', async () => {
  const api = await setup()
  try {
    const probes = [
      ['GET', API_ROUTES.account, undefined],
      ['POST', API_ROUTES.account, { address: 'user@qq.com', authCode: 'secret-auth-code' }],
      ['POST', API_ROUTES.accountTest, {}],
      ['POST', API_ROUTES.accountClear, {}],
      ['GET', API_ROUTES.folders, undefined],
      ['GET', `${API_ROUTES.messages}?folder=INBOX`, undefined],
      ['POST', API_ROUTES.messageRead, { folder: 'INBOX', uid: 42 }],
      ['POST', API_ROUTES.messageUpdate, { folder: 'INBOX', uid: 42, action: 'flag' }],
      ['GET', `${API_ROUTES.attachment}?folder=INBOX&uid=42&index=1`, undefined],
      ['POST', API_ROUTES.drafts, { to: 'a@qq.com', text: 'hi' }],
      ['POST', API_ROUTES.draftRead, { folder: 'Drafts', uid: 7 }],
      ['POST', API_ROUTES.replyPrepare, { folder: 'INBOX', uid: 42, mode: 'reply' }],
      ['POST', API_ROUTES.send, { to: 'a@qq.com', text: 'hi' }],
    ]
    for (const peer of ['viewer', 'none']) {
      for (const [method, path, body] of probes) {
        const response = await api.call(path, { method, body, peer })
        assert.equal(response.status, 403, `${peer} ${method} ${path}`)
        assert.match(response.headers.get('content-type') ?? '', /application\/json/)
        assert.equal(response.headers.get('cache-control'), 'no-store')
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
        assert.equal(response.json?.ok, false, `${peer} ${method} ${path} 应返回失败信封`)
        assert.equal(typeof response.json?.error?.code, 'string')
        assert.equal(typeof response.json?.error?.message, 'string')
        assert.ok(response.json.error.message.length > 0)
        assert.ok(!Object.hasOwn(response.json.error, 'stack'), '错误信封不含 stack')
      }
    }
    assert.equal(api.mail.calls.length, 0, '被拒绝的请求不应调用任何 MailOperations 方法')
  } finally {
    await api.close()
  }
})

test('跨站 Sec-Fetch-Site 拒绝；缺失时 Origin/Referer 回退；same-origin / none / 无头放行', async () => {
  const api = await setup()
  try {
    for (const value of ['cross-site', 'same-site']) {
      const response = await api.call(API_ROUTES.account, { headers: { 'sec-fetch-site': value } })
      assert.equal(response.status, 403, value)
      assert.equal(response.json?.ok, false)
      assert.equal(response.headers.get('cache-control'), 'no-store')
    }
    assert.equal(api.mail.calls.length, 0, '跨站请求不应调用服务')

    const base = api.server.base
    for (const headers of [
      { origin: 'https://evil.example' },
      { origin: 'null' },
      { origin: `${base}.evil.example` },
      { referer: 'https://evil.example/page' },
      { referer: 'null' },
      { referer: 'not a url' },
      { origin: base.replace(/^http:/, 'https:') },
    ]) {
      const response = await api.call(API_ROUTES.account, { headers })
      assert.equal(response.status, 403, JSON.stringify(headers))
      assert.equal(response.json?.ok, false)
      assert.equal(response.json?.error?.code, 'FORBIDDEN')
      assert.equal(response.headers.get('cache-control'), 'no-store')
    }
    assert.equal(api.mail.calls.length, 0, '跨源 Origin / Referer 不应调用服务')

    for (const value of ['same-origin', 'none']) {
      const response = await api.call(API_ROUTES.account, { headers: { 'sec-fetch-site': value } })
      assert.equal(response.status, 200, value)
      assert.equal(response.json?.ok, true)
    }
    for (const headers of [
      { origin: base },
      { referer: `${base}/index.html` },
    ]) {
      const response = await api.call(API_ROUTES.account, { headers })
      assert.equal(response.status, 200, JSON.stringify(headers))
      assert.equal(response.json?.ok, true)
    }
    // POST 同样受跨站保护。
    const post = await api.call(API_ROUTES.accountClear, { method: 'POST', body: {}, headers: { 'sec-fetch-site': 'cross-site' } })
    assert.equal(post.status, 403)
    const postOrigin = await api.call(API_ROUTES.accountClear, { method: 'POST', body: {}, headers: { origin: 'https://evil.example' } })
    assert.equal(postOrigin.status, 403)
    const postReferer = await api.call(API_ROUTES.accountClear, { method: 'POST', body: {}, headers: { referer: 'https://evil.example/' } })
    assert.equal(postReferer.status, 403)
  } finally {
    await api.close()
  }
})

test('错误信封：EmailError 按 status 映射，未知错误 500 且不回显内部细节/堆栈', async () => {
  const api = await setup({
    handlers: {
      accountSummary: async () => {
        throw new EmailError('NOT_CONFIGURED', '尚未配置邮箱账户，请先到设置里填写 QQ 邮箱地址与授权码。')
      },
      listFolders: async () => {
        throw new EmailError('IMAP_ERROR', 'IMAP 连接失败，请检查授权码或网络。')
      },
      listMessages: async () => {
        throw new Error('boom: internal-secret-token-xyz at /home/secret.ts:12')
      },
      readAttachment: async () => {
        throw new EmailError('NOT_FOUND', '找不到这封邮件')
      },
      saveAccount: async () => {
        throw new EmailError('CONTACT_CONFLICT', '联系人冲突')
      },
    },
  })
  try {
    const notConfigured = await api.call(API_ROUTES.account)
    assert.equal(notConfigured.status, 400)
    assert.deepEqual(notConfigured.json, {
      ok: false,
      error: { code: 'NOT_CONFIGURED', message: '尚未配置邮箱账户，请先到设置里填写 QQ 邮箱地址与授权码。' },
    })
    assert.equal(notConfigured.headers.get('cache-control'), 'no-store')
    assert.equal(notConfigured.headers.get('x-content-type-options'), 'nosniff')

    const imap = await api.call(API_ROUTES.folders)
    assert.equal(imap.status, 502)
    assert.equal(imap.json.ok, false)
    assert.equal(imap.json.error.code, 'IMAP_ERROR')
    assert.equal(imap.json.error.message, 'IMAP 连接失败，请检查授权码或网络。')

    const conflict = await api.call(API_ROUTES.account, { method: 'POST', body: { address: 'a@qq.com' } })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.json.error.code, 'CONTACT_CONFLICT')

    const attachmentMissing = await api.call(`${API_ROUTES.attachment}?folder=INBOX&uid=1&index=0`)
    assert.equal(attachmentMissing.status, 404)
    assert.match(attachmentMissing.headers.get('content-type') ?? '', /application\/json/)
    assert.equal(attachmentMissing.json.ok, false)
    assert.equal(attachmentMissing.json.error.code, 'NOT_FOUND')

    const internal = await api.call(API_ROUTES.messages)
    assert.equal(internal.status, 500)
    assert.equal(internal.json.ok, false)
    assert.equal(internal.json.error.code, 'INTERNAL')
    assert.ok(!internal.text.includes('boom'), '响应不应泄露内部错误消息')
    assert.ok(!internal.text.includes('internal-secret-token-xyz'), '响应不应泄露内部秘密')
    assert.ok(!internal.text.includes('secret.ts'), '响应不应泄露内部路径')
    assert.equal(Object.hasOwn(internal.json.error, 'stack'), false, '响应不应含 stack')
    assert.equal(api.errors.length, 1, '未知错误应交给 onError 记录诊断')
    assert.equal(typeof api.errors[0].message, 'string')
    assert.ok(!api.errors[0].message.includes('internal-secret-token-xyz'), '诊断消息不应包含内部错误详情')
  } finally {
    await api.close()
  }
})

test('请求体：非法 JSON 400、非对象 400、字段校验 400，均为 JSON 信封且不调用服务', async () => {
  const api = await setup()
  try {
    const badJson = await api.call(API_ROUTES.account, {
      method: 'POST',
      body: '{"address": ',
      headers: { 'content-type': 'application/json' },
    })
    assert.equal(badJson.status, 400)
    assert.equal(badJson.json.ok, false)
    assert.equal(typeof badJson.json.error.code, 'string')
    assert.equal(typeof badJson.json.error.message, 'string')
    assert.equal(badJson.headers.get('cache-control'), 'no-store')

    const arrayBody = await api.call(API_ROUTES.account, {
      method: 'POST',
      body: '[]',
      headers: { 'content-type': 'application/json' },
    })
    assert.equal(arrayBody.status, 400)
    assert.equal(arrayBody.json.ok, false)

    const emptyBody = await api.call(API_ROUTES.account, { method: 'POST', body: '{}' })
    assert.equal(emptyBody.status, 400)
    assert.equal(emptyBody.json.ok, false)
    assert.equal(emptyBody.json.error.code, 'INVALID_INPUT')

    const nullBody = await api.call(API_ROUTES.account, { method: 'POST', body: 'null' })
    assert.equal(nullBody.status, 400)
    assert.equal(nullBody.json.ok, false)

    const badSend = await api.call(API_ROUTES.send, { method: 'POST', body: { to: '', text: 'hi' } })
    assert.equal(badSend.status, 400)
    assert.equal(badSend.json.error.code, 'INVALID_INPUT')

    assert.equal(api.mail.calls.length, 0, '请求体非法时不应调用服务')
  } finally {
    await api.close()
  }
})

test('请求体：超过上限返回 413 JSON 信封，不调用服务', async () => {
  const api = await setup({ apiOptions: { maxBodyBytes: 512 } })
  try {
    const big = JSON.stringify({ address: 'user@qq.com', authCode: 'x'.repeat(2000), displayName: '测试' })
    const response = await api.call(API_ROUTES.account, {
      method: 'POST',
      body: big,
      headers: { 'content-type': 'application/json' },
    })
    assert.equal(response.status, 413)
    assert.equal(response.json?.ok, false)
    assert.equal(typeof response.json?.error?.code, 'string')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(api.mail.calls.length, 0, '超限请求不应调用服务')
  } finally {
    await api.close()
  }
})

test('请求体：读取超时返回 JSON 信封（400/408）', async () => {
  const api = await setup({ apiOptions: { bodyReadTimeoutMs: 150 } })
  try {
    const result = await slowBodyRequest(api.server.base, `${API_PREFIX}${API_ROUTES.account}`, 1500)
    assert.equal(result.timeoutWithoutResponse, undefined, '读取超时应在 hold 窗口内返回响应，而不是挂死/断开连接')
    assert.ok([400, 408].includes(result.status), `超时状态码应为 400 或 408，实得 ${result.status}`)
    const parsed = JSON.parse(result.text)
    assert.equal(parsed.ok, false)
    assert.equal(typeof parsed.error.code, 'string')
    assert.equal(api.mail.calls.length, 0)
  } finally {
    await api.close()
  }
})

test('方法限制：PATCH / PUT / DELETE / 错配方法返回 405 或 404 信封', async () => {
  const api = await setup()
  try {
    const probes = [
      ['PATCH', API_ROUTES.account],
      ['PUT', API_ROUTES.account],
      ['DELETE', API_ROUTES.messages],
      ['GET', API_ROUTES.send],
      ['GET', API_ROUTES.drafts],
      ['POST', API_ROUTES.folders],
      ['POST', API_ROUTES.messages],
      ['GET', API_ROUTES.messageRead],
      ['POST', API_ROUTES.attachment],
    ]
    for (const [method, path] of probes) {
      const response = await api.call(path, { method, body: method === 'GET' ? undefined : {} })
      assert.ok([404, 405].includes(response.status), `${method} ${path} 应为 405 或 404，实得 ${response.status}`)
      assert.equal(response.json?.ok, false, `${method} ${path} 应返回 JSON 错误信封`)
      assert.equal(typeof response.json?.error?.code, 'string')
      assert.equal(response.headers.get('cache-control'), 'no-store')
    }
    assert.equal(api.mail.calls.length, 0, '方法不匹配不应调用服务')
  } finally {
    await api.close()
  }
})

test('附件下载：字节、content-type、filename*、no-store；错误为 JSON 信封', async () => {
  const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0xff, 0x0a])
  const api = await setup({
    handlers: {
      readAttachment: async (folder, uid, index) => ({
        filename: '测试 附件.pdf',
        contentType: 'application/pdf',
        content: bytes,
      }),
    },
  })
  try {
    const response = await fetch(`${api.server.base}${API_PREFIX}${API_ROUTES.attachment}?folder=INBOX&uid=42&index=1`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/pdf')
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    const disposition = response.headers.get('content-disposition') ?? ''
    assert.match(disposition, /^attachment/i)
    assert.match(disposition, /filename\*=UTF-8''%E6%B5%8B%E8%AF%95%20%E9%99%84%E4%BB%B6\.pdf/i, '应使用 RFC 5987 编码中文文件名')
    const buffer = Buffer.from(await response.arrayBuffer())
    assert.deepEqual(buffer, bytes, '返回的二进制应与服务内容一致')

    const [call] = api.mail.callsOf('readAttachment')
    assert.deepEqual(call.args, ['INBOX', 42, 1], '附件参数应原样传给服务')

    // 查询参数非法 → JSON 错误信封（而不是二进制或挂死）。
    for (const query of ['', '?folder=INBOX&uid=42', '?folder=INBOX&uid=abc&index=0', '?folder=INBOX&uid=42&index=abc', '?folder=INBOX&uid=42&index=-1']) {
      const bad = await api.call(`${API_ROUTES.attachment}${query}`)
      assert.ok([400, 404].includes(bad.status), `${query || '(无参数)'} 应为 400/404，实得 ${bad.status}`)
      assert.ok(bad.json !== undefined && bad.json.ok === false, `${query || '(无参数)'} 应返回 JSON 失败信封`)
      assert.equal(typeof bad.json.error.code, 'string')
    }
  } finally {
    await api.close()
  }
})

test('附件下载：恶意文件名不会注入响应头（CRLF / 引号）', async () => {
  const api = await setup({
    handlers: {
      readAttachment: async () => ({
        filename: '报告"报价".pdf\r\nX-Injected: yes',
        contentType: 'application/pdf',
        content: Buffer.from('pdf'),
      }),
    },
  })
  try {
    const response = await fetch(`${api.server.base}${API_PREFIX}${API_ROUTES.attachment}?folder=INBOX&uid=42&index=0`)
    assert.equal(response.status, 200, '恶意文件名不应导致 500')
    assert.equal(response.headers.get('x-injected'), null, '不得注入新响应头')
    const disposition = response.headers.get('content-disposition') ?? ''
    assert.ok(!disposition.includes('\r') && !disposition.includes('\n'), 'Content-Disposition 不应含裸 CR/LF')
    assert.match(disposition, /filename\*=UTF-8''/i)
  } finally {
    await api.close()
  }
})

test('授权码只进服务参数：保存账户/测试连接/通知错误都不回显', async () => {
  const secret = 'qq-auth-code-SECRET-12345'
  const api = await setup()
  try {
    const saved = await api.call(API_ROUTES.account, {
      method: 'POST',
      body: { address: 'user@qq.com', authCode: secret, displayName: '我' },
    })
    assert.equal(saved.status, 200)
    assert.ok(!saved.text.includes(secret), '保存账户响应不得回显授权码')
    assert.ok(!/"authCode"\s*:/.test(saved.text), '响应不含 authCode 字段')
    assert.equal(Object.hasOwn(saved.json.account, 'authCode'), false)
    const saveCall = api.mail.lastCall('saveAccount')
    assert.equal(saveCall.args[0].authCode, secret, '授权码应原样传给服务')
    assert.equal(saveCall.args[0].address, 'user@qq.com')

    const tested = await api.call(API_ROUTES.accountTest, {
      method: 'POST',
      body: { address: 'user@qq.com', authCode: secret },
    })
    assert.equal(tested.status, 200)
    assert.ok(!tested.text.includes(secret), '测试连接响应不得回显授权码')
    assert.equal(api.mail.lastCall('testConnection').args[0].authCode, secret)

    // 服务抛错时，错误消息可能包含上游原因，但 HTTP 层不能把请求体里的授权码塞进去。
    api.mail.handlers.saveAccount = async () => {
      throw new EmailError('SMTP_ERROR', 'SMTP 认证失败，请检查授权码')
    }
    const failed = await api.call(API_ROUTES.account, {
      method: 'POST',
      body: { address: 'user@qq.com', authCode: secret },
    })
    assert.equal(failed.status, 502)
    assert.ok(!failed.text.includes(secret), '失败响应不得包含授权码')
    assert.equal(failed.json.error.code, 'SMTP_ERROR')
  } finally {
    await api.close()
  }
})

test('HTTP 层默认引用 MAX_API_BODY_BYTES，不以更小上限误伤合法附件请求', () => {
  const source = readFileSync(resolve(ROOT, 'src/host/http.ts'), 'utf8')
  assert.ok(source.includes('MAX_API_BODY_BYTES'), 'http.ts 应使用协议里的 MAX_API_BODY_BYTES 作为默认上限')
  assert.ok(MAX_API_BODY_BYTES >= 30 * 1024 * 1024, '协议上限应足够容纳 20 MiB 附件的 base64')
  // 不走 options.maxBodyBytes 时的默认值：静态读取不可避免，但真实行为已由小上限测试覆盖。
})

test('HTTP 附件 base64 统一校验：data: 前缀/非 4 倍数/非法字符/错误填充 400，合法值归一空白后透传', async () => {
  const api = await setup()
  try {
    for (const dataBase64 of [
      'data:text/plain;base64,aGk=',
      'aGVsbG8',
      'aGVsbG8*',
      'aGk=AA==',
      '====',
    ]) {
      const response = await api.call(API_ROUTES.drafts, {
        method: 'POST',
        body: { to: '', text: 'x', attachments: [{ filename: 'a.txt', dataBase64 }] },
      })
      assert.equal(response.status, 400, dataBase64)
      assert.equal(response.json?.ok, false, dataBase64)
      assert.equal(response.json?.error?.code, 'INVALID_INPUT', dataBase64)
    }
    assert.equal(api.mail.calls.length, 0, '非法 base64 在 HTTP 层拒绝，不应调用服务')

    const accepted = await api.call(API_ROUTES.drafts, {
      method: 'POST',
      body: {
        to: '',
        text: 'x',
        attachments: [{ filename: 'a.txt', contentType: 'text/plain', dataBase64: 'aGVs\nbG8=' }],
      },
    })
    assert.equal(accepted.status, 200)
    const call = api.mail.lastCall('saveDraft')
    assert.deepEqual(call.args[0].attachments, [
      { filename: 'a.txt', contentType: 'text/plain', dataBase64: 'aGVsbG8=' },
    ])
  } finally {
    await api.close()
  }
})
