/**
 * 联系人 HTTP 端点（真实本地 HTTP + 假 ContactOperations）：
 *   - owner-only / CSRF / 方法 405 / 未知路径 404，复用 registerApi 安全边界；
 *   - GET /contacts 查询参数校验与转发、GET /contacts/detail 参数与错误映射；
 *   - POST /contacts、/contacts/update、/contacts/delete 字段白名单、类型/长度/控制字符/id/etag 校验；
 *   - 成功信封与错误映射（NOT_CONFIGURED / CONTACTS_UNAVAILABLE / CONTACT_NOT_FOUND / CONTACT_CONFLICT）；
 *   - 请求体上限；既有邮件路由不回归；只注册一个 `/email-api` prefix 路由。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { registerApi } from '../src/host/http.ts'
import { EmailError, statusForCode } from '../src/host/errors.ts'
import { API_PREFIX, API_ROUTES, MAX_CONTACT_PAGE_SIZE } from '../src/protocol.ts'
import { startApiServer, request } from './qa-fake-host.mjs'
import { createFakeContacts, createFakeMail, sampleContact } from './qa/fake-mail.mjs'

const CONTACT_ID = Buffer.from('11111111-1111-4111-8111-111111111111.vcf', 'utf8').toString('base64url')
const RECORD = sampleContact({ id: CONTACT_ID })

async function setup(options = {}) {
  const mail = createFakeMail()
  const contacts = options.contacts ?? createFakeContacts()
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
    onError: (message, error) => errors.push([message, error]),
    ...(options.apiOptions ?? {}),
    ...(options.noContacts ? {} : { contacts }),
  })
  const server = await startApiServer(routes)
  const call = (path, callOptions) => request(
    server.base,
    path.startsWith(API_PREFIX) ? path : `${API_PREFIX}${path}`,
    callOptions,
  )
  return {
    mail,
    contacts,
    routes,
    errors,
    call,
    async close() {
      dispose()
      await server.close()
    },
  }
}

function expectFailure(response, status, code, pattern) {
  assert.equal(response.status, status)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.match(response.headers.get('content-type') ?? '', /application\/json/)
  assert.equal(response.json.ok, false)
  assert.equal(response.json.error.code, code)
  assert.equal(typeof response.json.error.message, 'string')
  assert.ok(response.json.error.message.length > 0)
  assert.equal('stack' in response.json.error, false)
  if (pattern !== undefined) assert.match(response.json.error.message, pattern)
  return response.json
}

function expectOk(response, status = 200) {
  assert.equal(response.status, status)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(response.json.ok, true)
  return response.json
}

/* ------------------------------------------------------------------ 权限 / 方法 / 路由 */

test('联系人端点复用安全边界：仅 owner、CSRF 拒绝、方法 405、未知路径 404；仍只有一个 /email-api prefix', async () => {
  const app = await setup()
  try {
    assert.equal(app.routes.length, 1)
    assert.equal(app.routes[0].kind, 'prefix')
    assert.equal(app.routes[0].path, API_PREFIX)
    assert.equal(app.routes[0].auth, 'required')

    assert.equal(app.routes[0].handler.length, 3)

    // 非 owner / 无 peer / 跨站：403 且不触碰联系人服务。
    const endpoints = [
      [API_ROUTES.contacts, { method: 'GET' }],
      [API_ROUTES.contacts, { method: 'POST', body: { name: 'X' } }],
      [`${API_ROUTES.contactDetail}?id=${encodeURIComponent(CONTACT_ID)}`, { method: 'GET' }],
      [API_ROUTES.contactUpdate, { method: 'POST', body: { id: CONTACT_ID, name: 'X' } }],
      [API_ROUTES.contactDelete, { method: 'POST', body: { id: CONTACT_ID } }],
    ]
    for (const [path, options] of endpoints) {
      for (const peer of ['viewer', 'none']) {
        const response = await app.call(path, { ...options, peer })
        expectFailure(response, 403, 'FORBIDDEN')
      }
      for (const site of ['cross-site', 'same-site']) {
        const response = await app.call(path, { ...options, headers: { 'sec-fetch-site': site } })
        expectFailure(response, 403, 'FORBIDDEN')
      }
    }
    assert.equal(app.contacts.calls.length, 0, '被拒请求不应调用联系人服务')

    // 方法限制。
    const putContacts = await app.call(API_ROUTES.contacts, { method: 'PUT', body: {} })
    assert.equal(putContacts.headers.get('allow'), 'GET, POST')
    expectFailure(putContacts, 405, 'METHOD_NOT_ALLOWED')

    const postDetail = await app.call(`${API_ROUTES.contactDetail}?id=${encodeURIComponent(CONTACT_ID)}`, { method: 'POST', body: {} })
    assert.equal(postDetail.headers.get('allow'), 'GET')
    expectFailure(postDetail, 405, 'METHOD_NOT_ALLOWED')

    const getUpdate = await app.call(API_ROUTES.contactUpdate)
    assert.equal(getUpdate.headers.get('allow'), 'POST')
    expectFailure(getUpdate, 405, 'METHOD_NOT_ALLOWED')

    const getDelete = await app.call(API_ROUTES.contactDelete)
    assert.equal(getDelete.headers.get('allow'), 'POST')
    expectFailure(getDelete, 405, 'METHOD_NOT_ALLOWED')

    // 未知路径。
    for (const path of [`${API_ROUTES.contacts}/extra`, `${API_ROUTES.contactDetail}/extra`, `${API_ROUTES.contactUpdate}/extra`]) {
      expectFailure(await app.call(path), 404, 'NOT_FOUND')
    }
    assert.equal(app.contacts.calls.length, 0)

    // 既有邮件路由不回归。
    const account = await app.call(API_ROUTES.account)
    expectOk(account)
    assert.equal(account.json.account.configured, true)
    const folders = await app.call(API_ROUTES.folders)
    expectOk(folders)
  } finally {
    await app.close()
  }
})

/* ------------------------------------------------------------------ 列表 / 详情 */

test('GET /contacts：query/limit/offset 校验与转发；缺省不传多余字段', async () => {
  const app = await setup()
  try {
    const defaultList = await app.call(API_ROUTES.contacts)
    const defaultBody = expectOk(defaultList)
    assert.deepEqual(defaultBody.result.contacts, [sampleContact()])
    assert.deepEqual(app.contacts.lastCall('listContacts').args, [{}])

    const url = `${API_ROUTES.contacts}?query=${encodeURIComponent(' 张 三 ')}&limit=50&offset=25`
    const response = await app.call(url)
    expectOk(response)
    assert.deepEqual(app.contacts.lastCall('listContacts').args, [{ query: '张 三', limit: 50, offset: 25 }])

    const max = await app.call(`${API_ROUTES.contacts}?limit=${MAX_CONTACT_PAGE_SIZE}&query=%20%20`)
    expectOk(max)
    assert.deepEqual(app.contacts.lastCall('listContacts').args, [{ limit: MAX_CONTACT_PAGE_SIZE }])

    const callsBefore = app.contacts.calls.length
    for (const query of [
      '?limit=0',
      `?limit=${MAX_CONTACT_PAGE_SIZE + 1}`,
      '?limit=abc',
      '?limit=1.5',
      '?limit=-1',
      '?offset=-1',
      '?offset=abc',
      '?offset=1.5',
    ]) {
      expectFailure(await app.call(`${API_ROUTES.contacts}${query}`), 400, 'INVALID_INPUT')
    }
    assert.equal(app.contacts.calls.length, callsBefore, '非法查询参数不应调用联系人服务')
  } finally {
    await app.close()
  }
})

test('GET /contacts/detail：id 校验、成功信封与 NOT_FOUND / UNAVAILABLE 错误映射', async () => {
  const app = await setup()
  try {
    const ok = await app.call(`${API_ROUTES.contactDetail}?id=${encodeURIComponent(CONTACT_ID)}`)
    const body = expectOk(ok)
    assert.deepEqual(body.contact, RECORD)
    assert.deepEqual(app.contacts.lastCall('getContact').args, [CONTACT_ID])

    const callsBefore = app.contacts.calls.length
    for (const query of ['', '?id=', '?id=%20%20', '?id=not%20valid!', '?id=..', `?id=${encodeURIComponent(Buffer.from('../x.vcf').toString('base64url'))}`]) {
      expectFailure(await app.call(`${API_ROUTES.contactDetail}${query}`), 400, 'INVALID_INPUT')
    }
    assert.equal(app.contacts.calls.length, callsBefore, '非法 id 不应调用联系人服务')
  } finally {
    await app.close()
  }

  const notFound = await setup({
    contacts: createFakeContacts({
      handlers: {
        getContact: () => {
          throw new EmailError('CONTACT_NOT_FOUND', '找不到该联系人', 404)
        },
      },
    }),
  })
  try {
    const response = await notFound.call(`${API_ROUTES.contactDetail}?id=${encodeURIComponent(CONTACT_ID)}`)
    expectFailure(response, 404, 'CONTACT_NOT_FOUND', /找不到该联系人/)
  } finally {
    await notFound.close()
  }

  const unavailable = await setup({
    contacts: createFakeContacts({
      handlers: {
        getContact: () => {
          throw new EmailError('CONTACTS_UNAVAILABLE', '通讯录服务暂时不可用（HTTP 503）', 502)
        },
      },
    }),
  })
  try {
    const response = await unavailable.call(`${API_ROUTES.contactDetail}?id=${encodeURIComponent(CONTACT_ID)}`)
    const body = expectFailure(response, 502, 'CONTACTS_UNAVAILABLE', /通讯录服务暂时不可用/)
    assert.ok(!JSON.stringify(body).includes('dav.qq.com'))
    assert.ok(!JSON.stringify(body).includes('authCode'))
  } finally {
    await unavailable.close()
  }
})

/* ------------------------------------------------------------------ 创建 / 更新 / 删除 */

test('POST /contacts：字段白名单与归一后传给服务；成功返回 {ok,contact}；冲突/参数错误映射', async () => {
  const app = await setup()
  try {
    const payload = {
      name: '  李四  ',
      firstName: ' 四 ',
      lastName: ' 李 ',
      emails: [' lisi@example.com '],
      phones: [' 13800000000 '],
      company: ' 示例公司 ',
      title: ' 经理 ',
      note: ' 第一行\n第二行 ',
      birthday: ' 1990-01-01 ',
      unknownField: 'should-be-ignored',
    }
    const response = await app.call(API_ROUTES.contacts, { method: 'POST', body: payload })
    const body = expectOk(response)
    assert.equal(body.contact.id, 'contact-new')
    assert.equal(body.contact.name, '李四')
    assert.deepEqual(body.contact.emails, ['lisi@example.com'])
    assert.deepEqual(app.contacts.lastCall('createContact').args, [{
      name: '李四',
      firstName: '四',
      lastName: '李',
      emails: ['lisi@example.com'],
      phones: ['13800000000'],
      company: '示例公司',
      title: '经理',
      note: '第一行\n第二行',
      birthday: '1990-01-01',
    }])

    // 最小新建：只传 name。
    const minimal = await app.call(API_ROUTES.contacts, { method: 'POST', body: { name: '王五' } })
    expectOk(minimal)
    assert.deepEqual(app.contacts.lastCall('createContact').args, [{ name: '王五' }])

    // 冲突与未找到映射。
    const conflict = await setup({
      contacts: createFakeContacts({
        handlers: {
          createContact: () => {
            throw new EmailError('CONTACT_CONFLICT', '联系人已被其它地方修改，请刷新后重试', 409)
          },
        },
      }),
    })
    try {
      expectFailure(
        await conflict.call(API_ROUTES.contacts, { method: 'POST', body: { name: 'X' } }),
        409,
        'CONTACT_CONFLICT',
      )
    } finally {
      await conflict.close()
    }
  } finally {
    await app.close()
  }
})

test('POST /contacts/update：部分更新与清空语义透传；etag/id 校验；错误映射', async () => {
  const app = await setup()
  try {
    const payload = {
      id: CONTACT_ID,
      etag: ' "etag-1" ',
      name: ' 新名字 ',
      emails: [],
      phones: [' 123 '],
      company: '',
      note: '',
      ignored: true,
    }
    const response = await app.call(API_ROUTES.contactUpdate, { method: 'POST', body: payload })
    expectOk(response)
    assert.deepEqual(app.contacts.lastCall('updateContact').args, [{
      id: CONTACT_ID,
      etag: '"etag-1"',
      name: '新名字',
      emails: [],
      phones: ['123'],
      company: '',
      note: '',
    }])

    const conflict = await setup({
      contacts: createFakeContacts({
        handlers: {
          updateContact: () => {
            // 不显式传 status：HTTP 映射应回退到 statusForCode(CONTACT_CONFLICT) = 409。
            throw new EmailError('CONTACT_CONFLICT', '无法确认联系人当前版本，请刷新后重试')
          },
        },
      }),
    })
    try {
      const res = await conflict.call(API_ROUTES.contactUpdate, { method: 'POST', body: { id: CONTACT_ID, title: 'X' } })
      expectFailure(res, 409, 'CONTACT_CONFLICT', /无法确认联系人当前版本/)
    } finally {
      await conflict.close()
    }

    const notFound = await setup({
      contacts: createFakeContacts({
        handlers: {
          updateContact: () => {
            throw new EmailError('CONTACT_NOT_FOUND', '找不到该联系人', 404)
          },
        },
      }),
    })
    try {
      expectFailure(
        await notFound.call(API_ROUTES.contactUpdate, { method: 'POST', body: { id: CONTACT_ID, title: 'X' } }),
        404,
        'CONTACT_NOT_FOUND',
      )
    } finally {
      await notFound.close()
    }
  } finally {
    await app.close()
  }
})

test('POST /contacts/delete：id/etag 透传、返回 {id}；冲突/未找到映射', async () => {
  const app = await setup()
  try {
    const response = await app.call(API_ROUTES.contactDelete, { method: 'POST', body: { id: CONTACT_ID, etag: '"etag-1"' } })
    const body = expectOk(response)
    assert.deepEqual(body.result, { id: CONTACT_ID })
    assert.deepEqual(app.contacts.lastCall('deleteContact').args, [{ id: CONTACT_ID, etag: '"etag-1"' }])

    const withoutEtag = await app.call(API_ROUTES.contactDelete, { method: 'POST', body: { id: CONTACT_ID } })
    expectOk(withoutEtag)
    assert.deepEqual(app.contacts.lastCall('deleteContact').args, [{ id: CONTACT_ID }])
  } finally {
    await app.close()
  }

  const conflict = await setup({
    contacts: createFakeContacts({
      handlers: {
        deleteContact: () => {
          throw new EmailError('CONTACT_CONFLICT', '联系人已被其它地方修改，请刷新后重试', 409)
        },
      },
    }),
  })
  try {
    expectFailure(
      await conflict.call(API_ROUTES.contactDelete, { method: 'POST', body: { id: CONTACT_ID, etag: 'old' } }),
      409,
      'CONTACT_CONFLICT',
    )
  } finally {
    await conflict.close()
  }
})

/* ------------------------------------------------------------------ 参数校验 / 请求体 */

test('联系人 POST 参数校验：字段类型/长度/控制字符/id/etag 不合法时 400 且不调用服务', async () => {
  const app = await setup()
  try {
    const before = app.contacts.calls.length
    const badCreate = [
      {},
      { name: '' },
      { name: '   ' },
      { name: 5 },
      { name: 'A', emails: 'a@example.com' },
      { name: 'A', emails: ['not-an-email'] },
      { name: 'A', emails: Array.from({ length: 21 }, (_, i) => `u${i}@example.com`) },
      { name: 'A', phones: '123' },
      { name: 'A', phones: [5] },
      { name: 'A', phones: ['123\r\nX-EVIL: 1'] },
      { name: 'A', company: 5 },
      { name: 'A', title: 'x\ny' },
      { name: 'A', note: 'ok\u0000bad' },
      { name: 'A', firstName: 'x'.repeat(101) },
      { name: 'A', birthday: 'x'.repeat(101) },
      { name: 'A', note: 'x'.repeat(5001) },
      { name: 'Evil\r\nX-EVIL: 1' },
    ]
    for (const body of badCreate) {
      expectFailure(await app.call(API_ROUTES.contacts, { method: 'POST', body }), 400, 'INVALID_INPUT')
    }

    const badUpdate = [
      {},
      { name: 'A' },
      { id: 'not valid!' },
      { id: CONTACT_ID, name: '' },
      { id: CONTACT_ID, name: '   ' },
      { id: CONTACT_ID, etag: 5 },
      { id: CONTACT_ID, etag: 'bad\r\netag' },
      { id: CONTACT_ID, emails: ['bad email'] },
      { id: CONTACT_ID, emails: 'x' },
      { id: CONTACT_ID, title: 'bad\nline' },
    ]
    for (const body of badUpdate) {
      expectFailure(await app.call(API_ROUTES.contactUpdate, { method: 'POST', body }), 400, 'INVALID_INPUT')
    }

    const badDelete = [
      {},
      { id: '' },
      { id: 'not valid!' },
      { id: CONTACT_ID, etag: 5 },
      { id: CONTACT_ID, etag: 'bad\r\n' },
    ]
    for (const body of badDelete) {
      expectFailure(await app.call(API_ROUTES.contactDelete, { method: 'POST', body }), 400, 'INVALID_INPUT')
    }
    assert.equal(app.contacts.calls.length, before, '校验失败不应调用联系人服务')

    // 非法 JSON / 非对象请求体。
    expectFailure(await app.call(API_ROUTES.contacts, { method: 'POST', body: '{"name":' }), 400, 'INVALID_JSON')
    expectFailure(await app.call(API_ROUTES.contacts, { method: 'POST', body: '[]' }), 400, 'INVALID_INPUT')
    expectFailure(await app.call(API_ROUTES.contactUpdate, { method: 'POST', body: '"str"' }), 400, 'INVALID_INPUT')
    assert.equal(app.contacts.calls.length, before)
  } finally {
    await app.close()
  }

  // 请求体上限复用 readJsonBody。
  const small = await setup({ apiOptions: { maxBodyBytes: 256 } })
  try {
    expectFailure(
      await small.call(API_ROUTES.contacts, { method: 'POST', body: { name: 'A', note: 'x'.repeat(1000) } }),
      413,
      'PAYLOAD_TOO_LARGE',
    )
    assert.equal(small.contacts.calls.length, 0)
  } finally {
    await small.close()
  }
})

test('未知错误 500 不回显内部细节；未注入联系人服务时返回 CONTACTS_UNAVAILABLE', async () => {
  const boom = new Error('boom /card/addressbook/secret.vcf authCode=xxx')
  const app = await setup({
    contacts: createFakeContacts({
      handlers: {
        listContacts: () => {
          throw boom
        },
      },
    }),
  })
  try {
    const response = await app.call(API_ROUTES.contacts)
    assert.equal(response.status, 500)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    const body = response.json
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'INTERNAL')
    assert.ok(!response.text.includes('boom'))
    assert.ok(!response.text.includes('/card/'))
    assert.ok(!response.text.includes('authCode'))
    assert.ok(!response.text.includes('at '))
    assert.equal(app.errors.length, 1)
    assert.match(app.errors[0][0], /GET \/contacts/)
  } finally {
    await app.close()
  }

  const missing = await setup({ noContacts: true })
  try {
    expectFailure(await missing.call(API_ROUTES.contacts), 502, 'CONTACTS_UNAVAILABLE', /联系人服务未启用/)
  } finally {
    await missing.close()
  }
})

test('statusForCode：联系人错误码默认映射 NOT_FOUND 404 / CONFLICT 409 / UNAVAILABLE 502', () => {
  assert.equal(statusForCode('CONTACT_NOT_FOUND'), 404)
  assert.equal(statusForCode('CONTACT_CONFLICT'), 409)
  assert.equal(statusForCode('CONTACTS_UNAVAILABLE'), 502)
  assert.equal(new EmailError('CONTACT_NOT_FOUND', '找不到该联系人').status, 404)
  assert.equal(new EmailError('CONTACT_CONFLICT', '冲突').status, 409)
  assert.equal(new EmailError('CONTACTS_UNAVAILABLE', '不可用').status, 502)
  assert.equal(statusForCode('NOT_FOUND'), 404)
  assert.equal(statusForCode('IMAP_ERROR'), 502)
})
