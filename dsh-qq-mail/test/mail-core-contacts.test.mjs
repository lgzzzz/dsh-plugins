/**
 * 联系人核心：CardDAV 适配层 + ContactService，用本地 mock HTTP CardDAV 验证。
 *
 * 真实 QQ 服务器只用只读 PROPFIND/REPORT 探测过；本文件所有 CRUD 都打在本地 mock 上，
 * 不连接真实 QQ、不写真实通讯录、不打印真实授权码或联系人。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { createContactService } from '../src/host/contacts.ts'
import {
  CardDavClient,
  QQ_CARDDAV_BASE_PATH,
  QQ_CARDDAV_ORIGIN,
  escapeVCardText,
  parseVCard,
  parseXmlStrict,
  updateVCard,
} from '../src/host/carddav.ts'
import {
  ACCOUNT_RECORD_KEY,
  DEFAULT_CONTACT_PAGE_SIZE,
  MAX_CONTACT_PAGE_SIZE,
} from '../src/protocol.ts'
import { createMemoryCredentials } from './qa/fake-imap.mjs'

const SECRET = 'qq-auth-code-CONTACTS-secret-9a3f'
const ADDRESS = 'user@qq.com'

const xmlEscape = (value) => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const xmlVcard = (value) => xmlEscape(value).replace(/\r/g, '&#x0D;').replace(/\n/g, '&#x0A;')
const XDECL = '<?xml version="1.0" encoding="utf-8"?>'
const msResponse = (href, propXml, status = 200) =>
  `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>${propXml}</D:prop><D:status>HTTP/1.1 ${status} OK</D:status></D:propstat></D:response>`
const multistatus = (responses) =>
  `${XDECL}<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${responses.join('')}</D:multistatus>`

function makeVCard(fields) {
  const lines = [
    'BEGIN:VCARD',
    `VERSION:${fields.version ?? '3.0'}`,
    `N:${escapeVCardText(fields.lastName ?? '')};${escapeVCardText(fields.firstName ?? '')};;;`,
    `FN:${escapeVCardText(fields.name)}`,
  ]
  for (const email of fields.emails ?? []) lines.push(`EMAIL;TYPE=INTERNET:${escapeVCardText(email)}`)
  for (const phone of fields.phones ?? []) lines.push(`TEL;TYPE=CELL:${escapeVCardText(phone)}`)
  if (fields.company) lines.push(`ORG:${escapeVCardText(fields.company)}`)
  if (fields.title) lines.push(`TITLE:${escapeVCardText(fields.title)}`)
  if (fields.note) lines.push(`NOTE:${escapeVCardText(fields.note)}`)
  if (fields.birthday) lines.push(`BDAY;VALUE=text:${escapeVCardText(fields.birthday)}`)
  for (const extra of fields.extras ?? []) lines.push(extra)
  if (fields.uid) lines.push(`UID:${fields.uid}`)
  lines.push('END:VCARD')
  return `${lines.join('\r\n')}\r\n`
}

const ALICE_REL = '11111111-1111-4111-8111-111111111111.vcf'
const BOB_REL = '22222222-2222-4222-8222-222222222222.vcf'
const CAROL_REL = '33333333-3333-4333-8333-333333333333.vcf'
const DAVE_REL = '44444444-4444-4444-8444-444444444444.vcf'
const ZHANG_REL = '55555555-5555-4555-8555-555555555555.vcf'

function aliceVCard() {
  return [
    'BEGIN:VCARD',
    'VERSION:3.0',
    'N:Zhang;Alice;;;',
    'FN:Alice Zhang',
    'item0.BDAY;VALUE=text:1990-01-02',
    'item0.X-ABLabel:Birthday',
    'item1.EMAIL;TYPE=pref:alice@example.com',
    'item1.X-ABLabel:Work',
    'TEL;TYPE=CELL:+86 138 0000 0001',
    'ORG:Acme Corp',
    'TITLE:Engineer',
    'NOTE:Line1\\nLine2',
    'ADR;TYPE=HOME:;;1 Main St;City;;12345;Country',
    'X-CUSTOM:keep-me',
    'UID:11111111-1111-4111-8111-111111111111',
    'END:VCARD',
    '',
  ].join('\r\n')
}

function defaultCards() {
  return [
    { rel: ALICE_REL, vcard: aliceVCard(), etag: 'etag-alice-1' },
    {
      rel: BOB_REL,
      etag: 'etag-bob-1',
      vcard: [
        'BEGIN:VCARD',
        'VERSION:3.0',
        'N:Li;Bob;;;',
        'FN:Bob Li',
        'EMAIL;TYPE=INTERNET:bob@example.com',
        'EMAIL;TYPE=INTERNET:bob.work@example.com',
        'TEL;TYPE=CELL:13900000002',
        'TEL;TYPE=CELL:010-12345678',
        'ORG:Beta LLC',
        'UID:22222222-2222-4222-8222-222222222222',
        'END:VCARD',
        '',
      ].join('\r\n'),
    },
    {
      rel: CAROL_REL,
      etag: 'etag-carol-1',
      vcard: makeVCard({
        name: 'Carol Wang', firstName: 'Carol', lastName: 'Wang',
        emails: ['carol@example.com'], company: 'Acme Corp',
        uid: '33333333-3333-4333-8333-333333333333',
      }),
    },
    {
      rel: DAVE_REL,
      etag: 'etag-dave-1',
      vcard: makeVCard({
        name: 'Dave', firstName: 'Dave', lastName: '',
        emails: ['dave@example.com'], company: 'Gamma', title: 'Designer',
        uid: '44444444-4444-4444-8444-444444444444',
      }),
    },
    {
      rel: ZHANG_REL,
      etag: 'etag-zhang-1',
      vcard: makeVCard({
        name: '张三', firstName: '三', lastName: '张',
        emails: ['zhangsan@example.com'], phones: ['13700000004'],
        company: 'QQ Mail', uid: '55555555-5555-4555-8555-555555555555',
      }),
    },
  ]
}

function parseRequestHrefs(body) {
  const matches = [...body.matchAll(/<(?:[A-Za-z0-9_-]+:)?href\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?href>/gi)]
  return matches.map((match) => match[1]
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .trim())
}

/**
 * 本地 mock CardDAV 服务器 + 注入到 ContactService 的 fetchImpl。
 * fetchImpl 始终要求客户端请求 `https://dav.qq.com/card/…`，再改写到本地 mock。
 */
async function createHarness(options = {}) {
  const account = options.account ?? { address: ADDRESS, authCode: SECRET, displayName: '测试用户' }
  const mockAuthCode = options.mockAuthCode ?? account.authCode
  const expectedAuth = `Basic ${Buffer.from(`${account.address}:${mockAuthCode}`, 'utf8').toString('base64')}`
  const cards = new Map()
  let nextEtag = 10
  for (const card of options.cards ?? defaultCards()) {
    cards.set(card.rel, { vcard: card.vcard, etag: card.etag ?? `etag-${nextEtag++}` })
  }
  const state = {
    delayMs: 0,
    redirect: null,
    intercept: null,
    getSupport: false,
    disableMultiget: false,
    enforceIfMatch: true,
    keepEtag: false,
    putStatus: null,
    deleteStatus: null,
    missingAs404: false,
    badVCard: null,
    etagOverride: null,
    requireIfMatch: true,
    omitGetEtag: false,
    ...(options.state ?? {}),
  }
  const etagOf = (card) => (state.etagOverride !== null ? state.etagOverride : card.etag)
  const serverRequests = []
  const sendRaw = (res, response) => {
    if (res.destroyed || res.writableEnded) return
    const headers = { 'content-type': 'application/xml; charset=utf-8', ...(response.headers ?? {}) }
    res.writeHead(response.status ?? 200, headers)
    res.end(response.body ?? '')
  }
  const sendXml = (res, status, xml) => sendRaw(res, { status, body: xml })

  async function handle(req, res) {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const path = url.pathname
      const headers = req.headers
      serverRequests.push({ method: req.method, path, headers: { ...headers }, body })
      if (state.delayMs > 0) {
        await delay(state.delayMs)
        if (res.destroyed) return
      }
      if (state.redirect !== null) {
        res.writeHead(302, { location: state.redirect })
        res.end('')
        return
      }
      if (headers.authorization !== expectedAuth) {
        res.writeHead(401, { 'content-type': 'application/xml; charset=utf-8' })
        res.end('')
        return
      }
      const ctx = {
        method: req.method,
        path,
        headers,
        body,
        cards,
        respond: (response) => sendRaw(res, response),
        xml: (status, xml) => sendXml(res, status, xml),
      }
      if (typeof state.intercept === 'function') {
        const handled = await state.intercept(ctx)
        if (handled === true) return
        if (handled !== null && handled !== undefined) {
          if (typeof handled.raw === 'function') {
            handled.raw(res)
            return
          }
          sendRaw(res, handled)
          return
        }
      }
      route(ctx, res)
    } catch {
      if (!res.headersSent) res.writeHead(500)
      if (!res.writableEnded) res.end()
    }
  }

  function route(ctx, res) {
    const { method, path, headers, body } = ctx
    const principalPath = `/card/${encodeURIComponent(account.address)}`
    if (method === 'PROPFIND') {
      const depth = String(headers.depth ?? '0')
      if (path === QQ_CARDDAV_BASE_PATH && depth === '0') {
        sendXml(res, 207, multistatus([
          msResponse(QQ_CARDDAV_BASE_PATH, `<D:current-user-principal><D:href>${xmlEscape(principalPath)}</D:href></D:current-user-principal>`),
        ]))
        return
      }
      if (path === principalPath && depth === '0') {
        sendXml(res, 207, multistatus([
          msResponse(principalPath, '<C:addressbook-home-set><D:href>/card/</D:href></C:addressbook-home-set>'),
        ]))
        return
      }
      if (path === QQ_CARDDAV_BASE_PATH && depth === '1') {
        sendXml(res, 207, multistatus([
          msResponse('/card/', '<D:resourcetype><D:collection/></D:resourcetype>'),
          msResponse('/card/addressbook/', '<D:resourcetype><D:collection/><C:addressbook/></D:resourcetype><D:displayname>Contacts</D:displayname>'),
          // QQ 把 principal 也标成 addressbook（且为空），且这里故意用未编码的地址，验证发现会排除它。
          msResponse(`/card/${account.address}`, '<D:resourcetype><D:collection/><C:addressbook/></D:resourcetype><D:displayname>Principal</D:displayname>'),
          msResponse('/card/other/', '<D:resourcetype><D:collection/></D:resourcetype>'),
        ]))
        return
      }
      if (path === '/card/addressbook/' && depth === '1') {
        const responses = [
          msResponse('/card/addressbook/', '<D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>'),
        ]
        for (const [rel, card] of cards) {
          responses.push(msResponse(`/card/addressbook/${rel}`, `<D:getetag>${xmlEscape(etagOf(card))}</D:getetag><D:getcontenttype>text/vcard;charset=utf-8</D:getcontenttype>`))
        }
        sendXml(res, 207, multistatus(responses))
        return
      }
      if (path.startsWith('/card/addressbook/') && depth === '0') {
        const rel = path.slice('/card/addressbook/'.length)
        const card = cards.get(rel)
        if (card === undefined) {
          sendXml(res, 404, `${XDECL}<D:error xmlns:D="DAV:"><D:responsedescription>not found</D:responsedescription></D:error>`)
          return
        }
        sendXml(res, 207, multistatus([
          msResponse(path, `<D:getetag>${xmlEscape(etagOf(card))}</D:getetag><D:getcontenttype>text/vcard;charset=utf-8</D:getcontenttype>`),
        ]))
        return
      }
      sendXml(res, 404, `${XDECL}<D:error xmlns:D="DAV:"><D:responsedescription>not found</D:responsedescription></D:error>`)
      return
    }

    if (method === 'REPORT' && path === '/card/addressbook/') {
      if (state.disableMultiget) {
        sendXml(res, 404, `${XDECL}<D:error xmlns:D="DAV:"><D:responsedescription>invalid request parameter</D:responsedescription></D:error>`)
        return
      }
      const requested = parseRequestHrefs(body)
      const responses = []
      for (const href of requested) {
        const rel = href.startsWith('/card/addressbook/') ? href.slice('/card/addressbook/'.length) : ''
        const card = cards.get(rel)
        if (card === undefined) {
          if (state.missingAs404) {
            responses.push(`<D:response><D:href>${xmlEscape(href)}</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`)
          }
          continue
        }
        const vcard = state.badVCard ?? card.vcard
        responses.push(
          `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop><D:getetag>${xmlEscape(etagOf(card))}</D:getetag><C:address-data>${xmlVcard(vcard)}</C:address-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
        )
      }
      sendXml(res, 207, multistatus(responses))
      return
    }

    if ((method === 'GET' || method === 'HEAD') && path.startsWith('/card/addressbook/')) {
      const rel = path.slice('/card/addressbook/'.length)
      const card = cards.get(rel)
      if (!state.getSupport || card === undefined) {
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' })
        res.end('')
        return
      }
      const headers = { 'content-type': 'text/vcard; charset=utf-8' }
      if (!state.omitGetEtag) headers.etag = etagOf(card)
      res.writeHead(200, headers)
      res.end(method === 'HEAD' ? undefined : card.vcard)
      return
    }

    if (method === 'PUT' && path.startsWith('/card/addressbook/')) {
      if (state.putStatus !== null) {
        sendRaw(res, { status: state.putStatus, body: '' })
        return
      }
      const rel = path.slice('/card/addressbook/'.length)
      if (rel === '' || rel.includes('/')) {
        sendRaw(res, { status: 404, body: '' })
        return
      }
      const existing = cards.get(rel)
      if (headers['if-none-match'] === '*' && existing !== undefined) {
        sendRaw(res, { status: 412, body: '' })
        return
      }
      if (existing !== undefined) {
        const ifMatch = headers['if-match']
        if (state.requireIfMatch && (ifMatch === undefined || ifMatch === '')) {
          sendRaw(res, { status: 428, body: '' })
          return
        }
        if (state.enforceIfMatch && ifMatch !== undefined && ifMatch !== existing.etag) {
          sendRaw(res, { status: 412, body: '' })
          return
        }
        const etag = state.keepEtag ? existing.etag : `etag-${nextEtag++}`
        cards.set(rel, { vcard: body, etag })
        sendRaw(res, { status: 204, headers: { etag } })
        return
      }
      const etag = `etag-${nextEtag++}`
      cards.set(rel, { vcard: body, etag })
      sendRaw(res, { status: 201, headers: { etag } })
      return
    }

    if (method === 'DELETE' && path.startsWith('/card/addressbook/')) {
      if (state.deleteStatus !== null) {
        sendRaw(res, { status: state.deleteStatus, body: '' })
        return
      }
      const rel = path.slice('/card/addressbook/'.length)
      const existing = cards.get(rel)
      if (existing === undefined) {
        sendRaw(res, { status: 404, body: '' })
        return
      }
      const ifMatch = headers['if-match']
      if (state.requireIfMatch && (ifMatch === undefined || ifMatch === '')) {
        sendRaw(res, { status: 428, body: '' })
        return
      }
      if (ifMatch !== undefined && ifMatch !== existing.etag) {
        sendRaw(res, { status: 412, body: '' })
        return
      }
      cards.delete(rel)
      sendRaw(res, { status: 204, body: '' })
    }
  }

  const server = createServer((req, res) => { void handle(req, res) })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  const base = `http://127.0.0.1:${port}`

  const credentials = options.credentials ?? createMemoryCredentials({
    [ACCOUNT_RECORD_KEY]: {
      kind: 'grant',
      payload: { ...account, updatedAt: '2026-12-15T00:00:00.000Z' },
    },
  })
  const clientRequests = []
  const baseFetchImpl = async (url, init = {}) => {
    clientRequests.push({
      url,
      method: init.method ?? 'GET',
      headers: { ...(init.headers ?? {}) },
      body: typeof init.body === 'string' ? init.body : undefined,
    })
    if (!url.startsWith(`${QQ_CARDDAV_ORIGIN}${QQ_CARDDAV_BASE_PATH}`)) {
      throw new Error(`客户端请求了非 QQ CardDAV 地址：${url}`)
    }
    const target = `${base}${url.slice(QQ_CARDDAV_ORIGIN.length)}`
    return await fetch(target, init)
  }
  const fetchImpl = options.wrapFetch === undefined ? baseFetchImpl : options.wrapFetch(baseFetchImpl)
  const service = createContactService({
    credentials,
    env: options.env ?? {},
    fetchImpl,
    ...(options.serviceOptions ?? {}),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes }),
    ...(options.maxVCardBytes === undefined ? {} : { maxVCardBytes: options.maxVCardBytes }),
    ...(options.maxXmlDepth === undefined ? {} : { maxXmlDepth: options.maxXmlDepth }),
  })
  return {
    service,
    cards,
    state,
    serverRequests,
    clientRequests,
    credentials,
    fetchImpl,
    async close() {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function expectError(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.name, 'EmailError')
    assert.equal(error.code, code)
    if (pattern !== undefined) assert.match(error.message, pattern)
    return true
  })
}

function assertNoSecret(text, label = '输出') {
  assert.ok(!String(text).includes(SECRET), `${label} 不得包含授权码`)
}

/* ------------------------------------------------------------------ 发现与列表 */

test('发现与列表：固定 QQ CardDAV 路径、Basic 认证、排除 principal 伪地址簿、字段完整映射', async () => {
  const app = await createHarness()
  try {
    const result = await app.service.listContacts({})
    assert.equal(result.total, 5)
    assert.equal(result.offset, 0)
    assert.equal(result.limit, DEFAULT_CONTACT_PAGE_SIZE)
    assert.equal(result.hasMore, false)
    assert.equal(result.contacts.length, 5)

    const alice = result.contacts.find((contact) => contact.name === 'Alice Zhang')
    assert.ok(alice !== undefined)
    assert.deepEqual(Object.keys(alice).sort(), [
      'birthday', 'company', 'emails', 'etag', 'firstName', 'id', 'lastName', 'name', 'note', 'phones', 'title',
    ])
    assert.equal(alice.id, Buffer.from(ALICE_REL, 'utf8').toString('base64url'))
    assert.match(alice.id, /^[A-Za-z0-9_-]+$/)
    assert.equal(alice.firstName, 'Alice')
    assert.equal(alice.lastName, 'Zhang')
    assert.deepEqual(alice.emails, ['alice@example.com'])
    assert.deepEqual(alice.phones, ['+86 138 0000 0001'])
    assert.equal(alice.company, 'Acme Corp')
    assert.equal(alice.title, 'Engineer')
    assert.equal(alice.note, 'Line1\nLine2')
    assert.equal(alice.birthday, '1990-01-02')
    assert.equal(alice.etag, 'etag-alice-1')

    const bob = result.contacts.find((contact) => contact.name === 'Bob Li')
    assert.ok(bob !== undefined)
    assert.deepEqual(bob.emails, ['bob@example.com', 'bob.work@example.com'])
    assert.deepEqual(bob.phones, ['13900000002', '010-12345678'])
    assert.equal(bob.company, 'Beta LLC')

    // 请求始终命中固定 QQ 域名与 /card/ 基础路径，并用 Basic 认证。
    const expectedAuth = `Basic ${Buffer.from(`${ADDRESS}:${SECRET}`, 'utf8').toString('base64')}`
    assert.ok(app.clientRequests.length >= 5)
    for (const request of app.clientRequests) {
      assert.ok(request.url.startsWith(`${QQ_CARDDAV_ORIGIN}${QQ_CARDDAV_BASE_PATH}`), request.url)
      assert.equal(request.headers.authorization, expectedAuth)
      assert.equal(request.headers['user-agent'], 'dsh-qq-mail/0.1.0')
    }
    assert.equal(app.clientRequests[0].method, 'PROPFIND')
    assert.equal(app.clientRequests[0].url, `${QQ_CARDDAV_ORIGIN}/card/`)
    assert.equal(app.clientRequests[0].headers.depth, '0')
    assert.match(app.clientRequests[0].body, /current-user-principal/)
    assert.equal(app.clientRequests[1].url, `${QQ_CARDDAV_ORIGIN}/card/${encodeURIComponent(ADDRESS)}`)
    assert.equal(app.clientRequests[2].url, `${QQ_CARDDAV_ORIGIN}/card/`)
    assert.equal(app.clientRequests[2].headers.depth, '1')
    assert.ok(app.clientRequests.some((request) => request.url === `${QQ_CARDDAV_ORIGIN}/card/addressbook/` && request.method === 'REPORT'))
    // 不得访问 principal 伪地址簿（未编码 email 路径）或非地址簿集合。
    assert.equal(app.clientRequests.some((request) => request.url === `${QQ_CARDDAV_ORIGIN}/card/${ADDRESS}`), false)
    assert.equal(app.clientRequests.some((request) => request.url.includes('/card/other/')), false)
    // 真实 QQ 的单条 GET 是 404，列表走 multiget，不发 GET。
    assert.equal(app.clientRequests.some((request) => request.method === 'GET'), false)
    assertNoSecret(JSON.stringify(result), 'listContacts 结果')
  } finally {
    await app.close()
  }
})

test('搜索与分页：大小写不敏感、覆盖 name/emails/phones/company/title/note；limit/offset/hasMore', async () => {
  const app = await createHarness()
  try {
    const byCompany = await app.service.listContacts({ query: 'ACME' })
    assert.equal(byCompany.total, 2)
    assert.deepEqual(byCompany.contacts.map((contact) => contact.name).sort(), ['Alice Zhang', 'Carol Wang'])

    const byEmail = await app.service.listContacts({ query: 'BOB.WORK' })
    assert.equal(byEmail.total, 1)
    assert.equal(byEmail.contacts[0].name, 'Bob Li')

    const byPhone = await app.service.listContacts({ query: '138' })
    assert.equal(byPhone.total, 1)
    assert.equal(byPhone.contacts[0].name, 'Alice Zhang')

    const byTitle = await app.service.listContacts({ query: 'designer' })
    assert.equal(byTitle.total, 1)
    assert.equal(byTitle.contacts[0].name, 'Dave')

    const byNote = await app.service.listContacts({ query: 'LINE2' })
    assert.equal(byNote.total, 1)
    assert.equal(byNote.contacts[0].name, 'Alice Zhang')

    const byChineseName = await app.service.listContacts({ query: '三' })
    assert.equal(byChineseName.total, 1)
    assert.equal(byChineseName.contacts[0].name, '张三')

    // birthday 不在搜索契约内：不参与匹配。
    const byBirthday = await app.service.listContacts({ query: '1990-01-02' })
    assert.equal(byBirthday.total, 0)

    const none = await app.service.listContacts({ query: '不存在的关键词' })
    assert.equal(none.total, 0)
    assert.deepEqual(none.contacts, [])
    assert.equal(none.hasMore, false)

    const firstPage = await app.service.listContacts({ limit: 2, offset: 0 })
    assert.equal(firstPage.total, 5)
    assert.equal(firstPage.contacts.length, 2)
    assert.equal(firstPage.offset, 0)
    assert.equal(firstPage.limit, 2)
    assert.equal(firstPage.hasMore, true)

    const lastPage = await app.service.listContacts({ limit: 2, offset: 4 })
    assert.equal(lastPage.total, 5)
    assert.equal(lastPage.contacts.length, 1)
    assert.equal(lastPage.hasMore, false)

    const beyond = await app.service.listContacts({ limit: 2, offset: 10 })
    assert.equal(beyond.total, 5)
    assert.deepEqual(beyond.contacts, [])
    assert.equal(beyond.hasMore, false)

    const clamped = await app.service.listContacts({ limit: 999 })
    assert.equal(clamped.limit, MAX_CONTACT_PAGE_SIZE)
    assert.equal(clamped.contacts.length, 5)
    assert.ok(DEFAULT_CONTACT_PAGE_SIZE <= MAX_CONTACT_PAGE_SIZE)

    const before = app.clientRequests.length
    for (const bad of [
      { limit: 0 },
      { limit: -1 },
      { limit: 1.5 },
      { limit: '2' },
      { offset: -1 },
      { offset: 1.2 },
      { offset: '0' },
      { query: 5 },
      { query: 'x', limit: 0 },
    ]) {
      await expectError(app.service.listContacts(bad), 'INVALID_INPUT')
    }
    await expectError(app.service.listContacts(null), 'INVALID_INPUT')
    assert.equal(app.clientRequests.length, before, '非法查询参数不应访问 CardDAV')
  } finally {
    await app.close()
  }
})

/* ------------------------------------------------------------------ 单个联系人 */

test('getContact：multiget 单条读取（适配 QQ GET 404）、缺失 NOT_FOUND、非法 id INVALID_INPUT', async () => {
  const app = await createHarness()
  try {
    const listed = await app.service.listContacts({ query: 'Alice Zhang' })
    const alice = listed.contacts[0]
    const before = app.clientRequests.length
    const fetched = await app.service.getContact(alice.id)
    assert.deepEqual(fetched, alice)
    const newRequests = app.clientRequests.slice(before)
    assert.ok(newRequests.some((request) => request.method === 'REPORT' && request.body.includes(`/card/addressbook/${ALICE_REL}`)))
    assert.equal(newRequests.some((request) => request.method === 'GET'), false, 'QQ GET 404，单条读取应优先走 multiget')

    const missingId = Buffer.from('99999999-9999-4999-8999-999999999999.vcf', 'utf8').toString('base64url')
    await expectError(app.service.getContact(missingId), 'CONTACT_NOT_FOUND')

    const afterMissing = app.clientRequests.length
    for (const badId of [
      '',
      ' ',
      'not valid!',
      '%',
      Buffer.from('../evil.vcf', 'utf8').toString('base64url'),
      Buffer.from('a/b.vcf', 'utf8').toString('base64url'),
      Buffer.from('..', 'utf8').toString('base64url'),
      'A'.repeat(600),
    ]) {
      await expectError(app.service.getContact(badId), 'INVALID_INPUT')
    }
    assert.equal(app.clientRequests.length, afterMissing, '非法 id 不应访问 CardDAV')
  } finally {
    await app.close()
  }
})

/* ------------------------------------------------------------------ 新建 */

test('createContact：PUT 新资源 If-None-Match:*、vCard 3.0 转义与字段、回读；412 映射 CONTACT_CONFLICT', async () => {
  const app = await createHarness()
  try {
    const input = {
      name: 'Jane Doe',
      firstName: 'Jane',
      lastName: 'Doe',
      emails: ['jane@example.com', 'jane.work@example.com'],
      phones: ['+1 555 0100'],
      company: 'Doe & Co',
      title: 'Manager',
      note: 'line1\nline2',
      birthday: '1985-05-06',
    }
    const created = await app.service.createContact(input)
    assert.equal(created.name, 'Jane Doe')
    assert.equal(created.firstName, 'Jane')
    assert.equal(created.lastName, 'Doe')
    assert.deepEqual(created.emails, ['jane@example.com', 'jane.work@example.com'])
    assert.deepEqual(created.phones, ['+1 555 0100'])
    assert.equal(created.company, 'Doe & Co')
    assert.equal(created.title, 'Manager')
    assert.equal(created.note, 'line1\nline2')
    assert.equal(created.birthday, '1985-05-06')
    assert.equal(typeof created.etag, 'string')
    assert.ok(created.etag.length > 0)
    assert.match(created.id, /^[A-Za-z0-9_-]+$/)
    const rel = Buffer.from(created.id, 'base64url').toString('utf8')
    assert.match(rel, /^[0-9a-f-]{36}\.vcf$/)
    assert.equal(app.cards.has(rel), true)

    const puts = app.clientRequests.filter((request) => request.method === 'PUT')
    assert.equal(puts.length, 1)
    const put = puts[0]
    assert.equal(put.url, `${QQ_CARDDAV_ORIGIN}/card/addressbook/${rel}`)
    assert.equal(put.headers.authorization, `Basic ${Buffer.from(`${ADDRESS}:${SECRET}`, 'utf8').toString('base64')}`)
    assert.equal(put.headers['if-none-match'], '*')
    assert.equal(put.headers['content-type'], 'text/vcard; charset=utf-8')
    const body = put.body
    assert.ok(body.startsWith('BEGIN:VCARD\r\nVERSION:3.0\r\n'))
    assert.ok(body.endsWith('END:VCARD\r\n'))
    assert.ok(body.includes('\r\nN:Doe;Jane;;;\r\n'))
    assert.ok(body.includes('\r\nFN:Jane Doe\r\n'))
    assert.ok(body.includes('\r\nEMAIL;TYPE=INTERNET:jane@example.com\r\n'))
    assert.ok(body.includes('\r\nEMAIL;TYPE=INTERNET:jane.work@example.com\r\n'))
    assert.ok(body.includes('\r\nTEL;TYPE=CELL:+1 555 0100\r\n'))
    assert.ok(body.includes('\r\nORG:Doe & Co\r\n'))
    assert.ok(body.includes('\r\nTITLE:Manager\r\n'))
    assert.ok(body.includes('\r\nNOTE:line1\\nline2\r\n'))
    assert.ok(body.includes('\r\nBDAY;VALUE=text:1985-05-06\r\n'))
    assert.match(body, /\r\nUID:[0-9A-F-]{36}\r\n/)
    assert.equal(body.includes('\n\n'), false)
    assert.equal(body.replace(/\r\n/g, '').includes('\n'), false, 'vCard 只能使用 CRLF 换行')

    // 创建后列表包含新记录。
    const afterList = await app.service.listContacts({})
    assert.equal(afterList.total, 6)
    assert.ok(afterList.contacts.some((contact) => contact.id === created.id))

    // 新建冲突：PUT 返回 412 -> CONTACT_CONFLICT，不写入。
    app.state.putStatus = 412
    await expectError(app.service.createContact({ name: 'Conflict Person' }), 'CONTACT_CONFLICT')
    app.state.putStatus = null
    assert.equal(app.cards.size, 6)

    // 输入中的 ; , \ 被正确转义并可回读；CRLF 注入在 Service 层被拒绝。
    const trickyName = 'Smith; Jr, \\ Test'
    const tricky = await app.service.createContact({ name: trickyName })
    assert.equal(tricky.name, trickyName)
    const trickyPut = app.clientRequests.filter((request) => request.method === 'PUT').at(-1)
    assert.ok(trickyPut.body.includes('\r\nFN:Smith\\; Jr\\, \\\\ Test\r\n'))

    const putsBefore = app.clientRequests.filter((request) => request.method === 'PUT').length
    await expectError(app.service.createContact({ name: 'Evil\r\nX-EVIL: 1' }), 'INVALID_INPUT')
    await expectError(app.service.createContact({ name: 'Evil\nX' }), 'INVALID_INPUT')
    assert.equal(app.clientRequests.filter((request) => request.method === 'PUT').length, putsBefore)
  } finally {
    await app.close()
  }
})

/* ------------------------------------------------------------------ 更新 */

test('updateContact：部分更新、保留未知属性/分组标签、清空字段、etag 预检与 412', async () => {
  const app = await createHarness()
  try {
    const alice = await app.service.getContact(Buffer.from(ALICE_REL, 'utf8').toString('base64url'))
    assert.equal(alice.etag, 'etag-alice-1')

    // 1) 只改 name：未知属性、分组标签、UID、ADR 全部保留，其他字段不变。
    const renamed = await app.service.updateContact({ id: alice.id, etag: alice.etag, name: 'Alice Zhang-Updated' })
    assert.equal(renamed.name, 'Alice Zhang-Updated')
    assert.equal(renamed.firstName, 'Alice')
    assert.equal(renamed.lastName, 'Zhang')
    assert.deepEqual(renamed.emails, ['alice@example.com'])
    assert.equal(renamed.birthday, '1990-01-02')
    assert.notEqual(renamed.etag, alice.etag)
    let put = app.clientRequests.filter((request) => request.method === 'PUT').at(-1)
    assert.equal(put.url, `${QQ_CARDDAV_ORIGIN}/card/addressbook/${ALICE_REL}`)
    assert.equal(put.headers['if-match'], 'etag-alice-1')
    assert.ok(put.body.includes('\r\nFN:Alice Zhang-Updated\r\n'))
    assert.equal(put.body.includes('\r\nFN:Alice Zhang\r\n'), false)
    assert.ok(put.body.includes('\r\nN:Zhang;Alice;;;\r\n'))
    assert.ok(put.body.includes('\r\nitem1.EMAIL;TYPE=pref:alice@example.com\r\n'))
    assert.ok(put.body.includes('\r\nitem1.X-ABLabel:Work\r\n'))
    assert.ok(put.body.includes('\r\nitem0.BDAY;VALUE=text:1990-01-02\r\n'))
    assert.ok(put.body.includes('\r\nitem0.X-ABLabel:Birthday\r\n'))
    assert.ok(put.body.includes('\r\nADR;TYPE=HOME:;;1 Main St;City;;12345;Country\r\n'))
    assert.ok(put.body.includes('\r\nX-CUSTOM:keep-me\r\n'))
    assert.ok(put.body.includes('\r\nUID:11111111-1111-4111-8111-111111111111\r\n'))
    assert.ok(put.body.includes('\r\nVERSION:3.0\r\n'))

    // 2) 清空 emails/company/title/note/birthday，替换 phones；孤立的分组标签一并移除，未知属性仍保留。
    const cleared = await app.service.updateContact({
      id: alice.id,
      etag: renamed.etag,
      emails: [],
      phones: ['+86 999'],
      company: '',
      title: '',
      note: '',
      birthday: '',
    })
    assert.deepEqual(cleared.emails, [])
    assert.deepEqual(cleared.phones, ['+86 999'])
    assert.equal(cleared.company, '')
    assert.equal(cleared.title, '')
    assert.equal(cleared.note, '')
    assert.equal(cleared.birthday, '')
    assert.equal(cleared.name, 'Alice Zhang-Updated')
    assert.notEqual(cleared.etag, renamed.etag)
    put = app.clientRequests.filter((request) => request.method === 'PUT').at(-1)
    assert.equal(put.headers['if-match'], renamed.etag)
    for (const gone of ['EMAIL', 'item1.X-ABLabel', 'item0.X-ABLabel', 'ORG:', 'TITLE:', 'NOTE:', 'BDAY']) {
      assert.equal(put.body.includes(gone), false, `${gone} 应被移除`)
    }
    assert.ok(put.body.includes('\r\nTEL;TYPE=CELL:+86 999\r\n'))
    assert.ok(put.body.includes('\r\nX-CUSTOM:keep-me\r\n'))
    assert.ok(put.body.includes('\r\nADR;TYPE=HOME:;;1 Main St;City;;12345;Country\r\n'))
    assert.ok(put.body.includes('\r\nUID:11111111-1111-4111-8111-111111111111\r\n'))

    // 3) 只改 firstName：N 更新，FN/name 不变；未提供 etag 时发送刚读到的 etag 作为 If-Match。
    const renamedFirst = await app.service.updateContact({ id: alice.id, firstName: 'Alicia' })
    assert.equal(renamedFirst.firstName, 'Alicia')
    assert.equal(renamedFirst.name, 'Alice Zhang-Updated')
    put = app.clientRequests.filter((request) => request.method === 'PUT').at(-1)
    assert.equal(put.headers['if-match'], cleared.etag)
    assert.ok(put.body.includes('\r\nN:Zhang;Alicia;;;\r\n'))
    assert.ok(put.body.includes('\r\nFN:Alice Zhang-Updated\r\n'))

    // 4) etag 预检不一致：直接 CONTACT_CONFLICT，不发送 PUT。
    const putsBefore = app.clientRequests.filter((request) => request.method === 'PUT').length
    await expectError(
      app.service.updateContact({ id: alice.id, etag: 'etag-alice-1', title: 'Should Not Apply' }),
      'CONTACT_CONFLICT',
    )
    assert.equal(app.clientRequests.filter((request) => request.method === 'PUT').length, putsBefore)
    assert.equal(app.cards.get(ALICE_REL).vcard.includes('Should Not Apply'), false)

    // 5) 服务端 412：传入最新 etag 通过预检，但 PUT 返回 412 -> CONTACT_CONFLICT。
    app.state.putStatus = 412
    await expectError(
      app.service.updateContact({ id: alice.id, etag: renamedFirst.etag, title: 'Server 412' }),
      'CONTACT_CONFLICT',
    )
    app.state.putStatus = null
    assert.equal(app.cards.get(ALICE_REL).vcard.includes('Server 412'), false)

    // 6) 不存在 / 非法输入。
    const missingId = Buffer.from('99999999-9999-4999-8999-999999999999.vcf', 'utf8').toString('base64url')
    await expectError(app.service.updateContact({ id: missingId, name: 'Nobody' }), 'CONTACT_NOT_FOUND')
    const putsBeforeInvalid = app.clientRequests.filter((request) => request.method === 'PUT').length
    await expectError(app.service.updateContact({ id: alice.id, name: '   ' }), 'INVALID_INPUT')
    await expectError(app.service.updateContact({ id: alice.id, name: '' }), 'INVALID_INPUT')
    await expectError(app.service.updateContact({ id: alice.id, title: 'bad\r\nX:1' }), 'INVALID_INPUT')
    await expectError(app.service.updateContact({ id: 'bad id', name: 'X' }), 'INVALID_INPUT')
    assert.equal(app.clientRequests.filter((request) => request.method === 'PUT').length, putsBeforeInvalid)
  } finally {
    await app.close()
  }
})

/* ------------------------------------------------------------------ 删除 */

test('deleteContact：先读当前卡并带当前 If-Match；客户端 etag 预检、412/404、返回 { id }', async () => {
  const app = await createHarness()
  try {
    const bob = (await app.service.listContacts({ query: 'Bob Li' })).contacts[0]
    const deleted = await app.service.deleteContact({ id: bob.id, etag: bob.etag })
    assert.deepEqual(deleted, { id: bob.id })
    assert.equal(app.cards.has(BOB_REL), false)
    const deleteRequest = app.clientRequests.filter((request) => request.method === 'DELETE').at(-1)
    assert.equal(deleteRequest.url, `${QQ_CARDDAV_ORIGIN}/card/addressbook/${BOB_REL}`)
    assert.equal(deleteRequest.headers['if-match'], bob.etag)
    assert.equal((await app.service.listContacts({})).total, 4)

    // 再次删除 -> CONTACT_NOT_FOUND。
    await expectError(app.service.deleteContact({ id: bob.id }), 'CONTACT_NOT_FOUND')

    // 带错误 etag -> 与当前 etag 比对失败 -> CONTACT_CONFLICT，不发送 DELETE，记录仍在。
    const carol = (await app.service.listContacts({ query: 'Carol Wang' })).contacts[0]
    const deletesBeforeWrongEtag = app.clientRequests.filter((request) => request.method === 'DELETE').length
    await expectError(app.service.deleteContact({ id: carol.id, etag: 'wrong-etag' }), 'CONTACT_CONFLICT')
    assert.equal(app.cards.has(CAROL_REL), true)
    assert.equal(app.clientRequests.filter((request) => request.method === 'DELETE').length, deletesBeforeWrongEtag)

    // 不带 etag 删除：先读取当前卡，再用服务端当前 etag 作为 If-Match。
    const deletedCarol = await app.service.deleteContact({ id: carol.id })
    assert.deepEqual(deletedCarol, { id: carol.id })
    const lastDelete = app.clientRequests.filter((request) => request.method === 'DELETE').at(-1)
    assert.equal(lastDelete.headers['if-match'], carol.etag)
    assert.ok(app.clientRequests.some((request) => request.method === 'REPORT'), '删除前应读取当前卡')
    assert.equal(app.cards.has(CAROL_REL), false)
    assert.equal((await app.service.listContacts({})).total, 3)

    const before = app.clientRequests.length
    await expectError(app.service.deleteContact({ id: 'not-valid-id!' }), 'INVALID_INPUT')
    assert.equal(app.clientRequests.length, before)
  } finally {
    await app.close()
  }
})

test('写入并发保护：当前 etag 为空/畸形拒绝写；客户端 etag 校验；409/412 冲突、404 映射', async () => {
  const app = await createHarness()
  try {
    const alice = await app.service.getContact(Buffer.from(ALICE_REL, 'utf8').toString('base64url'))
    const bob = (await app.service.listContacts({ query: 'Bob Li' })).contacts[0]
    const count = (method) => app.clientRequests.filter((request) => request.method === method).length

    // 当前服务端 etag 为空：update 与 delete 都必须拒绝，且不发送 PUT / DELETE。
    app.state.etagOverride = ''
    const putsBefore = count('PUT')
    const deletesBefore = count('DELETE')
    await expectError(
      app.service.updateContact({ id: alice.id, title: 'Should Not Apply' }),
      'CONTACT_CONFLICT',
      /无法确认联系人当前版本/,
    )
    await expectError(
      app.service.deleteContact({ id: alice.id }),
      'CONTACT_CONFLICT',
      /无法确认联系人当前版本/,
    )
    assert.equal(count('PUT'), putsBefore, '当前 etag 为空时不得 PUT')
    assert.equal(count('DELETE'), deletesBefore, '当前 etag 为空时不得 DELETE')
    assert.equal(app.cards.get(ALICE_REL).vcard.includes('Should Not Apply'), false)
    assert.equal(app.cards.has(ALICE_REL), true)

    // 当前服务端 etag 畸形（控制字符 / 超过 1024 字节）：同样拒绝无条件写。
    for (const badEtag of ['bad\netag', 'x'.repeat(1025)]) {
      app.state.etagOverride = badEtag
      await expectError(
        app.service.updateContact({ id: alice.id, title: 'Should Not Apply' }),
        'CONTACT_CONFLICT',
        /无法确认联系人当前版本/,
      )
      await expectError(
        app.service.deleteContact({ id: alice.id }),
        'CONTACT_CONFLICT',
        /无法确认联系人当前版本/,
      )
    }
    assert.equal(count('PUT'), putsBefore)
    assert.equal(count('DELETE'), deletesBefore)

    // 客户端提供的 etag 畸形/超长：INVALID_INPUT，且在校验阶段就失败，不访问网络。
    app.state.etagOverride = null
    const requestsBeforeInvalid = app.clientRequests.length
    await expectError(app.service.updateContact({ id: alice.id, etag: 'bad\r\nX:1', title: 'x' }), 'INVALID_INPUT')
    await expectError(app.service.updateContact({ id: alice.id, etag: 'x'.repeat(1025), title: 'x' }), 'INVALID_INPUT')
    await expectError(app.service.deleteContact({ id: alice.id, etag: 'bad\r\n' }), 'INVALID_INPUT')
    await expectError(app.service.deleteContact({ id: alice.id, etag: 'x'.repeat(1025) }), 'INVALID_INPUT')
    assert.equal(app.clientRequests.length, requestsBeforeInvalid)

    // 客户端 etag 与当前不一致：CONTACT_CONFLICT，不发送写请求。
    await expectError(
      app.service.updateContact({ id: alice.id, etag: 'etag-stale', title: 'Should Not Apply' }),
      'CONTACT_CONFLICT',
    )
    await expectError(
      app.service.deleteContact({ id: alice.id, etag: 'etag-stale' }),
      'CONTACT_CONFLICT',
    )
    assert.equal(count('PUT'), putsBefore)
    assert.equal(count('DELETE'), deletesBefore)

    // 未提供客户端 etag：update / delete 都读取当前服务端 etag 并作为 If-Match。
    app.cards.get(ALICE_REL).etag = 'etag-alice-server-2'
    const updated = await app.service.updateContact({ id: alice.id, title: 'Fresh Title' })
    assert.equal(updated.title, 'Fresh Title')
    assert.notEqual(updated.etag, 'etag-alice-server-2', '更新后应返回最新 etag')
    const put = app.clientRequests.filter((request) => request.method === 'PUT').at(-1)
    assert.equal(put.headers['if-match'], 'etag-alice-server-2')

    app.cards.get(BOB_REL).etag = 'etag-bob-server-2'
    await app.service.deleteContact({ id: bob.id })
    const del = app.clientRequests.filter((request) => request.method === 'DELETE').at(-1)
    assert.equal(del.headers['if-match'], 'etag-bob-server-2')

    // 服务端 409 与 412 都映射 CONTACT_CONFLICT；404 映射 CONTACT_NOT_FOUND。
    for (const status of [409, 412]) {
      app.state.putStatus = status
      await expectError(app.service.updateContact({ id: alice.id, title: 'Conflict' }), 'CONTACT_CONFLICT')
      app.state.deleteStatus = status
      await expectError(app.service.deleteContact({ id: alice.id }), 'CONTACT_CONFLICT')
    }
    app.state.putStatus = 404
    await expectError(app.service.updateContact({ id: alice.id, title: 'Missing' }), 'CONTACT_NOT_FOUND')
    app.state.deleteStatus = 404
    await expectError(app.service.deleteContact({ id: alice.id }), 'CONTACT_NOT_FOUND')
    app.state.putStatus = null
    app.state.deleteStatus = null
    assert.equal(app.cards.has(ALICE_REL), true)
  } finally {
    await app.close()
  }
})

test('propfind/multiget 的 etag 读取错误不吞；单条 getetag 缺失时不无条件写', async () => {
  const aliceId = Buffer.from(ALICE_REL, 'utf8').toString('base64url')
  const fallback = await createHarness({
    state: { disableMultiget: true, getSupport: true, omitGetEtag: true },
  })
  try {
    const base = await fallback.service.getContact(aliceId)
    assert.equal(base.etag, 'etag-alice-1', 'GET 无 ETag 时应通过 PROPFIND 取 etag')

    for (const [label, handled, pattern] of [
      ['403', { status: 403, body: '' }, /拒绝访问/],
      ['500', { status: 500, body: '' }, /暂时不可用/],
      ['parse', { status: 207, body: '<D:multistatus' }, /无法解析/],
    ]) {
      fallback.state.intercept = ({ method, path }) => (
        method === 'PROPFIND' && path === `/card/addressbook/${ALICE_REL}` ? handled : null
      )
      await expectError(fallback.service.getContact(aliceId), 'CONTACTS_UNAVAILABLE', pattern)
      assert.ok(label.length > 0)
    }

    // 合法 207 但缺 getetag：读取可返回 etag=''，但 update/delete 必须拒绝且不发写请求。
    fallback.state.intercept = ({ method, path }) => (
      method === 'PROPFIND' && path === `/card/addressbook/${ALICE_REL}`
        ? {
          status: 207,
          body: multistatus([
            msResponse(path, '<D:getcontenttype>text/vcard;charset=utf-8</D:getcontenttype>'),
          ]),
        }
        : null
    )
    const missingEtag = await fallback.service.getContact(aliceId)
    assert.equal(missingEtag.etag, '')
    const writesBefore = fallback.clientRequests.filter((request) => request.method === 'PUT' || request.method === 'DELETE').length
    await expectError(
      fallback.service.updateContact({ id: aliceId, title: 'Should Not Apply' }),
      'CONTACT_CONFLICT',
      /无法确认联系人当前版本/,
    )
    await expectError(
      fallback.service.deleteContact({ id: aliceId }),
      'CONTACT_CONFLICT',
      /无法确认联系人当前版本/,
    )
    assert.equal(
      fallback.clientRequests.filter((request) => request.method === 'PUT' || request.method === 'DELETE').length,
      writesBefore,
    )
    fallback.state.intercept = null
  } finally {
    await fallback.close()
  }

  // propfindEtag 的网络错误也不能被吞掉。
  const network = await createHarness({
    state: { disableMultiget: true, getSupport: true, omitGetEtag: true },
    wrapFetch: (base) => async (url, init = {}) => {
      if (init.method === 'PROPFIND' && new URL(url).pathname === `/card/addressbook/${ALICE_REL}`) {
        throw new Error('network down')
      }
      return await base(url, init)
    },
  })
  try {
    await expectError(network.service.getContact(aliceId), 'CONTACTS_UNAVAILABLE', /network down/)
  } finally {
    await network.close()
  }

  // multiget 的 etag / XML 解析错误同样向上传播。
  const multi = await createHarness()
  try {
    multi.state.intercept = ({ method, path }) => (
      method === 'REPORT' && path === '/card/addressbook/' ? { status: 207, body: '<D:multistatus' } : null
    )
    await expectError(multi.service.getContact(aliceId), 'CONTACTS_UNAVAILABLE', /无法解析/)

    // multiget 返回畸形 getetag：写入时同样按 CONTACT_CONFLICT 拒绝。
    const malformed = await createHarness()
    try {
      malformed.state.etagOverride = 'bad\netag'
      await expectError(
        malformed.service.updateContact({ id: aliceId, title: 'x' }),
        'CONTACT_CONFLICT',
        /无法确认联系人当前版本/,
      )
    } finally {
      await malformed.close()
    }
  } finally {
    await multi.close()
  }
})

test('CardDAV 底层写入防线：缺失/空/畸形 etag 直接拒绝；服务端 409 映射 CONTACT_CONFLICT', async () => {
  const app = await createHarness()
  try {
    const client = new CardDavClient({ address: ADDRESS, authCode: SECRET, fetchImpl: app.fetchImpl })
    const location = await client.discover()
    const vcard = aliceVCard()
    const putsBefore = app.clientRequests.filter((request) => request.method === 'PUT').length
    const deletesBefore = app.clientRequests.filter((request) => request.method === 'DELETE').length
    for (const badEtag of [undefined, '', 'bad\r\n', 'x'.repeat(1025)]) {
      await expectError(client.updateCard(location, ALICE_REL, vcard, badEtag), 'INVALID_INPUT')
      await expectError(client.deleteCard(location, ALICE_REL, badEtag), 'INVALID_INPUT')
    }
    assert.equal(app.clientRequests.filter((request) => request.method === 'PUT').length, putsBefore)
    assert.equal(app.clientRequests.filter((request) => request.method === 'DELETE').length, deletesBefore)

    app.state.putStatus = 409
    await expectError(client.updateCard(location, ALICE_REL, vcard, 'etag-alice-1'), 'CONTACT_CONFLICT')
    app.state.putStatus = null
    app.state.deleteStatus = 409
    await expectError(client.deleteCard(location, ALICE_REL, 'etag-alice-1'), 'CONTACT_CONFLICT')
    app.state.deleteStatus = null
    assert.equal(app.cards.has(ALICE_REL), true)
  } finally {
    await app.close()
  }
})

/* ------------------------------------------------------------------ 输入校验 */

test('输入校验：必填/类型/邮箱格式/数量/控制字符全拒绝，且不触发网络请求', async () => {
  const app = await createHarness()
  try {
    const before = app.clientRequests.length
    const badInputs = [
      {},
      { name: '   ' },
      { name: 5 },
      { name: 'A', emails: 'a@example.com' },
      { name: 'A', emails: ['not-an-email'] },
      { name: 'A', emails: Array.from({ length: 21 }, (_, i) => `u${i}@example.com`) },
      { name: 'A', phones: '123' },
      { name: 'A', phones: ['123\r\nX-EVIL: 1'] },
      { name: 'A', phones: Array.from({ length: 21 }, (_, i) => `1${i}`) },
      { name: 'A', company: 5 },
      { name: 'A', title: 'x\ny' },
      { name: 'A', note: 'ok\u0000bad' },
      { name: 'A', firstName: 'a\tb' },
    ]
    for (const input of badInputs) {
      await expectError(app.service.createContact(input), 'INVALID_INPUT')
    }
    await expectError(app.service.createContact(null), 'INVALID_INPUT')
    await expectError(app.service.updateContact({ id: Buffer.from(ALICE_REL).toString('base64url'), emails: ['bad email'] }), 'INVALID_INPUT')
    await expectError(app.service.updateContact({ id: Buffer.from(ALICE_REL).toString('base64url'), phones: 'x' }), 'INVALID_INPUT')
    await expectError(app.service.updateContact({ id: Buffer.from(ALICE_REL).toString('base64url'), etag: 5 }), 'INVALID_INPUT')
    await expectError(app.service.deleteContact(null), 'INVALID_INPUT')
    assert.equal(app.clientRequests.length, before, '校验失败不应访问 CardDAV')

    // 直接验证 vCard 转义与解析（防 CRLF / 头部注入）。
    assert.equal(escapeVCardText('a\r\nb;c,d\\e'), 'a\\nb\\;c\\,d\\\\e')
    const parsed = parseVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nN:;A\\;B;;;\r\nFN:A\\, B\r\nNOTE:x\\ny\r\nEND:VCARD\r\n')
  assert.equal(parseVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nN:;OnlyN;;;\r\nEND:VCARD\r\n').fields.name, 'OnlyN')
    assert.equal(parsed.fields.name, 'A, B')
    assert.equal(parsed.fields.firstName, 'A;B')
    assert.equal(parsed.fields.note, 'x\ny')
    const updated = updateVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Old\r\nN:;Old;;;\r\nX-KEEP:1\r\nEND:VCARD\r\n', { name: 'New\r\nInjected' })
    assert.ok(updated.includes('\r\nFN:New\\nInjected\r\n'))
    assert.ok(updated.includes('\r\nX-KEEP:1\r\n'))
    assert.equal(updated.split('\r\n').filter((line) => line.includes('Injected')).length, 1)
  } finally {
    await app.close()
  }
})

/* ------------------------------------------------------------------ 错误与安全 */

test('未配置账户 / 401 / 403 / 5xx：错误清晰且不泄露授权码；未配置不发起请求', async () => {
  const empty = await createHarness({ credentials: createMemoryCredentials(), env: {} })
  try {
    const id = Buffer.from(ALICE_REL, 'utf8').toString('base64url')
    await expectError(empty.service.listContacts({}), 'NOT_CONFIGURED')
    await expectError(empty.service.getContact(id), 'NOT_CONFIGURED')
    await expectError(empty.service.createContact({ name: 'X' }), 'NOT_CONFIGURED')
    await expectError(empty.service.updateContact({ id, name: 'Y' }), 'NOT_CONFIGURED')
    await expectError(empty.service.deleteContact({ id }), 'NOT_CONFIGURED')
    assert.equal(empty.clientRequests.length, 0, '未配置账户不应访问 CardDAV')
  } finally {
    await empty.close()
  }

  const wrongSecret = 'wrong-auth-code-401'
  const unauthorized = await createHarness({
    account: { address: ADDRESS, authCode: wrongSecret, displayName: '测试' },
    mockAuthCode: SECRET,
  })
  try {
    const error = await unauthorized.service.listContacts({}).catch((caught) => caught)
    assert.equal(error.name, 'EmailError')
    assert.equal(error.code, 'CONTACTS_UNAVAILABLE')
    assert.match(error.message, /登录失败/)
    assert.ok(!error.message.includes(wrongSecret), '错误消息不得包含授权码')
    assert.ok(!error.message.includes(SECRET))
    assert.equal(unauthorized.clientRequests.length, 1)
  } finally {
    await unauthorized.close()
  }

  const forbidden = await createHarness({ state: { intercept: () => ({ status: 403, body: '' }) } })
  try {
    const error = await forbidden.service.listContacts({}).catch((caught) => caught)
    assert.equal(error.code, 'CONTACTS_UNAVAILABLE')
    assert.match(error.message, /权限/)
    assertNoSecret(error.message, '403 错误')
  } finally {
    await forbidden.close()
  }

  const upstream = await createHarness({ state: { intercept: () => ({ status: 503, body: 'secret server detail' }) } })
  try {
    const error = await upstream.service.listContacts({}).catch((caught) => caught)
    assert.equal(error.code, 'CONTACTS_UNAVAILABLE')
    assert.match(error.message, /暂时不可用（HTTP 503）/)
    assert.ok(!error.message.includes('secret server detail'), '错误消息不得回显上游响应体')
  } finally {
    await upstream.close()
  }
})

test('超时、外部取消与超大响应（含 chunked）都归一 CONTACTS_UNAVAILABLE', async () => {
  const timed = await createHarness({ timeoutMs: 40, state: { delayMs: 250 } })
  try {
    const started = Date.now()
    await expectError(timed.service.listContacts({}), 'CONTACTS_UNAVAILABLE', /超时/)
    assert.ok(Date.now() - started < 1500, '超时后应及时返回')
  } finally {
    await timed.close()
  }

  const aborted = await createHarness({ timeoutMs: 2_000, state: { delayMs: 250 } })
  try {
    const controller = new AbortController()
    const pending = aborted.service.listContacts({}, { signal: controller.signal })
    await delay(20)
    controller.abort()
    await expectError(pending, 'CONTACTS_UNAVAILABLE', /取消/)
  } finally {
    await aborted.close()
  }

  const sized = await createHarness({ maxResponseBytes: 500 })
  try {
    sized.state.intercept = ({ method, path }) => (method === 'PROPFIND' && path === '/card/'
      ? { status: 200, body: `<D:multistatus>${'x'.repeat(4000)}</D:multistatus>` }
      : null)
    await expectError(sized.service.listContacts({}), 'CONTACTS_UNAVAILABLE', /响应过大/)

    // 不带 Content-Length 的分块响应同样在读取流时被上限截断。
    sized.state.intercept = ({ method, path }) => (method === 'PROPFIND' && path === '/card/'
      ? {
          raw: (res) => {
            res.writeHead(200, { 'content-type': 'application/xml; charset=utf-8' })
            res.write('<D:multistatus>')
            res.write('y'.repeat(4000))
            res.end('</D:multistatus>')
          },
        }
      : null)
    await expectError(sized.service.listContacts({}), 'CONTACTS_UNAVAILABLE', /响应过大/)
  } finally {
    await sized.close()
  }
})

test('安全解析：坏 XML/DTD/XXE/未知实体/深层嵌套/坏 vCard 一律拒绝且不回显细节', async () => {
  const app = await createHarness()
  try {
    const malformedXml = [
      'not-xml <<<',
      `${XDECL}<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><D:multistatus xmlns:D="DAV:"><D:response><D:href>&xxe;</D:href></D:response></D:multistatus>`,
      `${XDECL}<D:multistatus xmlns:D="DAV:"><D:response><D:href>&unknown;</D:href></D:response></D:multistatus>`,
      `${'<a>'.repeat(60)}${'</a>'.repeat(60)}`,
      '<D:multistatus><D:response></D:multistatus>',
      '',
    ]
    for (const xml of malformedXml) {
      app.state.intercept = ({ method, path }) => (method === 'PROPFIND' && path === '/card/' ? { status: 207, body: xml } : null)
      const error = await app.service.listContacts({}).catch((caught) => caught)
      assert.equal(error.name, 'EmailError')
      assert.equal(error.code, 'CONTACTS_UNAVAILABLE')
      assert.match(error.message, /无法解析/)
      assert.ok(!error.message.includes('/etc/passwd'))
      assertNoSecret(error.message, '坏 XML 错误')
    }
    app.state.intercept = null

    const badVcards = [
      'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Broken\r\n', // 缺 END
      'BEGIN:VCARD\r\nVERSION:2.1\r\nFN:Old\r\nN:;Old;;;\r\nEND:VCARD\r\n', // 不支持版本
      'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:NoColonLine\r\nBROKEN LINE\r\nN:;X;;;\r\nEND:VCARD\r\n',
      'not a vcard at all',
    ]
    for (const vcard of badVcards) {
      app.state.badVCard = vcard
      await expectError(app.service.listContacts({}), 'CONTACTS_UNAVAILABLE', /无法解析/)
    }
    app.state.badVCard = null
  } finally {
    await app.close()
  }

  // 单张 vCard 超过上限同样拒绝。
  const small = await createHarness({ maxVCardBytes: 60 })
  try {
    await expectError(small.service.listContacts({}), 'CONTACTS_UNAVAILABLE', /无法解析/)
  } finally {
    await small.close()
  }
})

test('恶意 href / 重定向：跨源、越界、路径穿越、查询串全部拒绝且不发起外部请求', async () => {
  const app = await createHarness()
  try {
    app.state.redirect = 'https://evil.example/steal'
    await expectError(app.service.listContacts({}), 'CONTACTS_UNAVAILABLE', /重定向/)
    assert.equal(app.clientRequests.length, 1, '不得跟随重定向')
    assert.equal(app.serverRequests.length, 1)
    app.state.redirect = null

    const maliciousHrefs = [
      'https://evil.example/card/addressbook/x.vcf',
      '//evil.example/card/addressbook/x.vcf',
      '/card/addressbook/../secret.vcf',
      '/card/other/x.vcf',
      '/card/addressbook/a/b.vcf',
      '/card/addressbook/%2e%2e%2fsecret.vcf',
      '/card/addressbook/x.vcf?token=1',
      '/card/addressbook/x.vcf#frag',
    ]
    for (const href of maliciousHrefs) {
      const before = app.clientRequests.length
      app.state.intercept = ({ method, path }) => {
        if (method !== 'PROPFIND' || path !== '/card/addressbook/') return null
        return {
          status: 207,
          body: multistatus([
            msResponse('/card/addressbook/', '<D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>'),
            msResponse(href, '<D:getetag>e1</D:getetag>'),
          ]),
        }
      }
      await expectError(app.service.listContacts({}), 'CONTACTS_UNAVAILABLE')
      const fresh = app.clientRequests.slice(before)
      assert.ok(fresh.every((request) => request.url.startsWith(`${QQ_CARDDAV_ORIGIN}${QQ_CARDDAV_BASE_PATH}`)), href)
      assert.equal(fresh.some((request) => request.method === 'REPORT'), false, `${href} 应在列表阶段被拒绝`)
    }
    app.state.intercept = null

    // 发现阶段返回跨源 principal / home / 地址簿集合都要拒绝。
    for (const stage of ['root', 'principal', 'home']) {
      const before = app.clientRequests.length
      app.state.intercept = ({ method, path }) => {
        if (method !== 'PROPFIND') return null
        if (stage === 'root' && path === '/card/') {
          return { status: 207, body: multistatus([msResponse('/card/', '<D:current-user-principal><D:href>https://evil.example/card/x</D:href></D:current-user-principal>')]) }
        }
        if (stage === 'principal' && path === `/card/${encodeURIComponent(ADDRESS)}`) {
          return { status: 207, body: multistatus([msResponse(path, '<C:addressbook-home-set><D:href>https://evil.example/card/</D:href></C:addressbook-home-set>')]) }
        }
        if (stage === 'home' && path === '/card/') {
          return { status: 207, body: multistatus([msResponse('/card/', '<D:resourcetype><D:collection/></D:resourcetype>'), msResponse('https://evil.example/card/addressbook/', '<D:resourcetype><D:collection/><C:addressbook/></D:resourcetype>')]) }
        }
        return null
      }
      await expectError(app.service.listContacts({}), 'CONTACTS_UNAVAILABLE')
      const fresh = app.clientRequests.slice(before)
      assert.ok(fresh.every((request) => request.url.startsWith(`${QQ_CARDDAV_ORIGIN}${QQ_CARDDAV_BASE_PATH}`)), stage)
      assert.equal(fresh.some((request) => request.url.includes('evil.example')), false)
    }
    app.state.intercept = null

    // multiget 返回未请求的（但形式合法的）联系人 href 也要拒绝。
    app.state.intercept = ({ method, path }) => {
      if (method !== 'REPORT' || path !== '/card/addressbook/') return null
      return {
        status: 207,
        body: multistatus([
          `<D:response><D:href>/card/addressbook/other.vcf</D:href><D:propstat><D:prop><D:getetag>e</D:getetag><C:address-data>${xmlVcard(aliceVCard())}</C:address-data></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
        ]),
      }
    }
    const aliceId = Buffer.from(ALICE_REL, 'utf8').toString('base64url')
    await expectError(app.service.getContact(aliceId), 'CONTACTS_UNAVAILABLE', /未请求/)
    app.state.intercept = null
    assert.equal(app.cards.size, 5)
  } finally {
    await app.close()
  }
})

/* ------------------------------------------------------------------ vCard 4.0 / GET 回退 / 环境变量 */

test('vCard 4.0 读取兼容与折行：mailto/tel 前缀、更新保留 VERSION:4.0', async () => {
  const rel = '66666666-6666-4666-8666-666666666666.vcf'
  const vcard4 = [
    'BEGIN:VCARD',
    'VERSION:4.0',
    'FN:Long',
    '  Name',
    'N:;Long Name;;;',
    'EMAIL:mailto:four@example.com',
    'TEL;TYPE=cell;VALUE=uri:tel:+86-123',
    'BDAY:19900101',
    'UID:66666666-6666-4666-8666-666666666666',
    'END:VCARD',
    '',
  ].join('\r\n')
  const app = await createHarness({ cards: [{ rel, vcard: vcard4, etag: 'etag-4' }] })
  try {
    const listed = await app.service.listContacts({})
    assert.equal(listed.total, 1)
    const contact = listed.contacts[0]
    assert.equal(contact.name, 'Long Name')
    assert.equal(contact.firstName, 'Long Name')
    assert.equal(contact.lastName, '')
    assert.deepEqual(contact.emails, ['four@example.com'])
    assert.deepEqual(contact.phones, ['+86-123'])
    assert.equal(contact.birthday, '19900101')
    assert.equal(contact.etag, 'etag-4')

    const updated = await app.service.updateContact({ id: contact.id, note: 'hello' })
    assert.equal(updated.note, 'hello')
    assert.equal(updated.name, 'Long Name')
    const put = app.clientRequests.filter((request) => request.method === 'PUT').at(-1)
    assert.ok(put.body.includes('\r\nVERSION:4.0\r\n'), '更新已有 vCard 应保留原版本')
    assert.ok(put.body.includes('\r\nNOTE:hello\r\n'))
    assert.ok(put.body.includes('\r\nUID:66666666-6666-4666-8666-666666666666\r\n'))
    assert.ok(put.body.includes('FN:Long Name') || put.body.includes('FN:Long\r\n  Name'), '更新后 FN 仍可展开为 Long Name')
  } finally {
    await app.close()
  }
})

test('multiget 不可用时回退 GET：列表、单条与更新仍可用（标准服务器兼容）', async () => {
  const app = await createHarness({ state: { disableMultiget: true, getSupport: true } })
  try {
    const listed = await app.service.listContacts({})
    assert.equal(listed.total, 5)
    assert.ok(app.clientRequests.filter((request) => request.method === 'GET').length >= 5)
    const alice = listed.contacts.find((contact) => contact.name === 'Alice Zhang')
    assert.ok(alice !== undefined)
    assert.equal(alice.etag, 'etag-alice-1')
    assert.equal(alice.note, 'Line1\nLine2')

    const fetched = await app.service.getContact(alice.id)
    assert.equal(fetched.name, 'Alice Zhang')

    const updated = await app.service.updateContact({ id: alice.id, note: 'get-mode' })
    assert.equal(updated.note, 'get-mode')
    assert.equal(updated.name, 'Alice Zhang')
    const put = app.clientRequests.filter((request) => request.method === 'PUT').at(-1)
    assert.equal(put.headers['if-match'], 'etag-alice-1')
    assert.ok(put.body.includes('\r\nNOTE:get-mode\r\n'))
  } finally {
    await app.close()
  }
})

test('真实 QQ 读取路径参数：环境变量账户解析、固定 https://dav.qq.com/card/、Basic 头与 XML 请求头', async () => {
  const envAddress = 'env-user@qq.com'
  const envSecret = 'env-auth-code-CONTACTS-77'
  const app = await createHarness({
    account: { address: envAddress, authCode: envSecret, displayName: '' },
    credentials: createMemoryCredentials(),
    env: {
      DSH_EMAIL_ADDRESS: envAddress,
      DSH_EMAIL_AUTH_CODE: envSecret,
      DSH_EMAIL_DISPLAY_NAME: '环境用户',
    },
  })
  try {
    const result = await app.service.listContacts({ query: 'Alice' })
    assert.equal(result.total, 1)
    const expectedAuth = `Basic ${Buffer.from(`${envAddress}:${envSecret}`, 'utf8').toString('base64')}`
    for (const request of app.clientRequests) {
      assert.ok(request.url.startsWith(`${QQ_CARDDAV_ORIGIN}${QQ_CARDDAV_BASE_PATH}`))
      assert.equal(request.headers.authorization, expectedAuth)
    }
    const root = app.clientRequests[0]
    assert.equal(root.url, 'https://dav.qq.com/card/')
    assert.equal(root.method, 'PROPFIND')
    assert.equal(root.headers.depth, '0')
    assert.equal(root.headers['content-type'], 'application/xml; charset=utf-8')
    assert.ok(root.body.includes('current-user-principal'))
    assert.equal(app.clientRequests[1].url, `https://dav.qq.com/card/${encodeURIComponent(envAddress)}`)
    assert.equal(app.clientRequests[2].url, 'https://dav.qq.com/card/')
    assert.equal(app.clientRequests[2].headers.depth, '1')
    assert.ok(app.clientRequests.some((request) => request.method === 'REPORT' && request.headers.depth === '1'))
    assertNoSecret(JSON.stringify(result), '环境变量账户结果')
  } finally {
    await app.close()
  }
})

/* ------------------------------------------------------------------ 解析器单元测试 */

test('XML 严格解析与 vCard 解析：拒绝 DTD/未知实体/深层嵌套，正确解码字符引用与 CDATA', () => {
  assert.throws(() => parseXmlStrict('<!DOCTYPE x><a/>'), /dtd not allowed/i)
  assert.throws(() => parseXmlStrict('<a>&unknown;</a>'), /unknown entity/i)
  assert.throws(() => parseXmlStrict(`${'<a>'.repeat(60)}${'</a>'.repeat(60)}`), /too deep/i)
  assert.throws(() => parseXmlStrict('<a></b>'), /mismatched closing tag/i)
  assert.throws(() => parseXmlStrict('<a/><b/>'), /multiple roots/i)
  assert.throws(() => parseXmlStrict('<a>'), /unclosed element/i)
  const root = parseXmlStrict('<D:ms xmlns:D="DAV:"><D:data>line1&#x0D;&#x0A;line2&amp;&lt;<![CDATA[<raw>]]></D:data></D:ms>')
  assert.equal(root.local, 'ms')
  assert.equal(root.children[0].local, 'data')
  assert.equal(root.children[0].text, 'line1\r\nline2&<<raw>')
  assert.throws(() => parseVCard('BEGIN:VCARD\r\nVERSION:2.1\r\nFN:x\r\nN:;x;;;\r\nEND:VCARD\r\n'), /unsupported vcard version/i)
  assert.throws(() => parseVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:x\r\n'), /boundary missing/i)
  assert.throws(() => parseVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nFN:x\r\nN:;x;;;\r\nEND:VCARD\r\n', { maxBytes: 10 }), /too large/i)
  assert.throws(() => parseVCard('BEGIN:VCARD\r\nVERSION:3.0\r\nno colon line\r\nEND:VCARD\r\n'), /malformed property line/i)
})
