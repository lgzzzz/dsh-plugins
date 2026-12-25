/**
 * task-24 客户端早期 P2/P3 清理回归：
 * i18n（错误码 / 宿主 warnings / 连接测试）、空页分页、listbox 键盘、收件人拆分与校验、
 * 初始附件 / 草稿内联附件、API 形状校验与超时/取消、附件文件名兜底、静态可访问性结构。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  API_PREFIX,
  API_ROUTES,
  DEFAULT_PAGE_SIZE,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from '../src/protocol.ts'
import {
  ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
  ApiError,
  CONNECTION_TEST_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DRAFT_SAVE_TIMEOUT_MS,
  READ_DRAFT_TIMEOUT_MS,
  SEND_TIMEOUT_MS,
  downloadAttachment,
  fetchAccount,
  fetchContacts,
  fetchFolders,
  fetchMessages,
  requestJson,
  send,
  testAccount,
} from '../src/client/api.ts'
import {
  buildComposeFields,
  checkInitialAttachments,
  draftAttachmentsWithoutInline,
  emptyComposerInitial,
  isValidRecipientToken,
  normalizeRecipientField,
  parseRecipientTokens,
  recipientAddressOf,
  shouldRestoreConfirmFocus,
  validateComposeRecipients,
} from '../src/client/compose.ts'
import { errorText } from '../src/client/error-text.ts'
import { clampPageOffset, isEmailAddress } from '../src/client/format.ts'
import {
  localizeConnectionMessage,
  localizeHostWarning,
  localizeHostWarnings,
} from '../src/client/host-messages.ts'
import {
  dictionaries,
  fill,
} from '../src/client/locale.ts'
import {
  isListSelectKey,
  moveListOption,
} from '../src/client/list-nav.ts'

const CLIENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client')
const ZH = dictionaries().zh
const EN = dictionaries().en
const tZh = key => ZH[key] ?? key
const tEn = key => EN[key] ?? key
const HAS_CJK = /[\u3400-\u9fff\uf900-\ufaff]/

/** 拦截全局 fetch，记录请求并交给 handler。 */
async function withFetch(handler, run) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return handler(String(input), init ?? {})
  }
  try {
    await run(calls)
  } finally {
    globalThis.fetch = original
  }
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function readClient(name) {
  return readFileSync(join(CLIENT_DIR, name), 'utf8')
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

test('errorText：所有已知错误码与网络/超时/取消状态在 zh/en 下稳定本地化，未知详情英文不泄漏中文', () => {
  const known = [
    ['NOT_CONFIGURED', 'error.notConfigured'],
    ['INVALID_INPUT', 'error.invalidInput'],
    ['NOT_FOUND', 'error.notFound'],
    ['FOLDER_NOT_FOUND', 'error.folderNotFound'],
    ['CONTACTS_UNAVAILABLE', 'error.contactsUnavailable'],
    ['CONTACT_NOT_FOUND', 'error.contactNotFound'],
    ['CONTACT_CONFLICT', 'error.contactConflict'],
    ['IMAP_ERROR', 'error.imap'],
    ['SMTP_ERROR', 'error.smtp'],
    ['STORAGE_ERROR', 'error.storage'],
    ['INTERNAL', 'error.internal'],
  ]
  for (const [code, key] of known) {
    assert.equal(errorText(new ApiError(code, 400, ''), tZh, 'zh'), ZH[key], `${code} zh`)
    assert.equal(errorText(new ApiError(code, 400, ''), tEn, 'en'), EN[key], `${code} en`)
    assert.equal(errorText(new ApiError(code, 400, '中文服务端详情'), tEn, 'en'), EN[key], `${code} en 忽略中文详情`)
    assert.notEqual(ZH[key], EN[key], `${key} 应有中英区分`)
    assert.ok(!HAS_CJK.test(EN[key]), `${key} 英文不含中文`)
  }
  // 中文界面可保留 INVALID_INPUT 的具体服务端详情；英文界面用稳定文案。
  assert.equal(errorText(new ApiError('INVALID_INPUT', 400, '请输入授权码'), tZh, 'zh'), '请输入授权码')
  assert.equal(errorText(new ApiError('INVALID_INPUT', 400, '请输入授权码'), tEn, 'en'), EN['error.invalidInput'])

  assert.equal(errorText(new ApiError('NETWORK', 0), tEn, 'en'), EN['error.network'])
  assert.equal(errorText(new ApiError('BAD_RESPONSE', 200), tEn, 'en'), EN['error.badResponse'])
  assert.equal(errorText(new ApiError('TIMEOUT', 0), tZh, 'zh'), ZH['error.timeout'])
  assert.equal(errorText(new ApiError('TIMEOUT', 0), tEn, 'en'), EN['error.timeout'])
  assert.equal(errorText(new ApiError('ABORTED', 0), tZh, 'zh'), ZH['error.aborted'])
  assert.equal(errorText(new ApiError('ABORTED', 0), tEn, 'en'), EN['error.aborted'])
  assert.equal(errorText(new ApiError('UNAUTHORIZED', 401), tEn, 'en'), EN['error.unauthorized'])
  assert.equal(errorText(new ApiError('FORBIDDEN', 403), tEn, 'en'), EN['error.forbidden'])
  assert.equal(errorText(new ApiError('UNAVAILABLE', 503), tEn, 'en'), EN['error.unavailable'])
  assert.equal(errorText(new ApiError('HTTP_ERROR', 502), tEn, 'en'), fill(EN['error.http'], { status: '502' }))

  const unknownZh = errorText(new ApiError('WEIRD_NEW_CODE', 400, '未知的中文服务端错误'), tZh, 'zh')
  assert.equal(unknownZh, '未知的中文服务端错误')
  const unknownEn = errorText(new ApiError('WEIRD_NEW_CODE', 400, '未知的中文服务端错误'), tEn, 'en')
  assert.ok(!HAS_CJK.test(unknownEn), '英文界面不得原样展示中文未知错误')
  assert.equal(unknownEn, fill(EN['error.http'], { status: '400' }))
  assert.equal(errorText(new Error('boom'), tZh, 'zh'), 'boom')
  assert.equal(errorText('weird', tEn, 'en'), EN['error.generic'])
})

test('host-messages：连接测试消息与宿主 warnings 映射为本地化文本（含 UID 占位与未知详情英文兜底）', () => {
  assert.equal(localizeConnectionMessage('尚未配置邮箱账户，请先填写邮箱地址与授权码', tZh, 'zh'), ZH['settings.testNotConfigured'])
  assert.equal(localizeConnectionMessage('IMAP 连接与认证成功', tEn, 'en'), EN['settings.testImapOk'])
  assert.equal(localizeConnectionMessage('SMTP 连接与认证成功', tZh, 'zh'), ZH['settings.testSmtpOk'])
  assert.equal(
    localizeConnectionMessage('SMTP 连接与认证失败，请检查邮箱地址与授权码', tEn, 'en'),
    EN['settings.testSmtpVerifyFailed'],
  )
  assert.equal(
    localizeConnectionMessage('IMAP 登录失败，请检查邮箱地址与授权码（授权码不是 QQ 密码）', tEn, 'en'),
    fill(EN['settings.testLoginFailed'], { protocol: 'IMAP' }),
  )
  assert.equal(
    localizeConnectionMessage('SMTP 连接失败，请稍后重试', tZh, 'zh'),
    fill(ZH['settings.testConnectFailed'], { protocol: 'SMTP' }),
  )
  assert.equal(
    localizeConnectionMessage('IMAP 连接失败：ECONNREFUSED', tEn, 'en'),
    fill(EN['settings.testConnectDetail'], { protocol: 'IMAP', detail: 'ECONNREFUSED' }),
  )
  const chineseDetailEn = localizeConnectionMessage('IMAP 连接失败：服务器拒绝连接', tEn, 'en')
  assert.ok(!HAS_CJK.test(chineseDetailEn))
  assert.equal(chineseDetailEn, fill(EN['settings.testConnectFailed'], { protocol: 'IMAP' }))
  assert.equal(localizeConnectionMessage('IMAP 连接失败：服务器拒绝连接', tZh, 'zh'), 'IMAP 连接失败：服务器拒绝连接')
  assert.equal(localizeConnectionMessage('未知连接问题', tZh, 'zh'), '未知连接问题')
  assert.equal(localizeConnectionMessage('未知连接问题', tEn, 'en'), EN['settings.testUnknown'])
  assert.equal(localizeConnectionMessage('  ', tEn, 'en'), '')

  const cases = [
    ['新旧草稿 UID 相同（101），已跳过旧草稿删除', 'compose.warning.draftSameUid', { uid: '101' }],
    ['新草稿已保存，但未找到草稿箱，旧草稿（UID 77）未能删除', 'compose.warning.draftOldNoDraftsFolder', { uid: '77' }],
    ['新草稿已保存，但旧草稿（UID 78）已不存在，无需删除', 'compose.warning.draftOldMissing', { uid: '78' }],
    ['新草稿已保存，但旧草稿（UID 79）未带 \\Draft 标记，已跳过删除以防误删', 'compose.warning.draftOldNotDraft', { uid: '79' }],
    ['新草稿已保存，但旧草稿（UID 99）未能删除，请手动清理', 'compose.warning.draftOldNotDeleted', { uid: '99' }],
    ['新草稿已保存，但旧草稿（UID 99）删除失败：boom', 'compose.warning.draftOldDeleteFailed', { uid: '99', detail: 'boom' }],
    ['未找到已发送文件夹，邮件已发送但未保存发送副本', 'compose.warning.sentFolderMissing', {}],
    ['邮件已发送，但保存到已发送文件夹失败：服务器拒绝了 APPEND 请求', 'compose.warning.sentAppendRejected', {}],
    ['邮件已发送，但保存到已发送文件夹失败：boom', 'compose.warning.sentAppendFailed', { detail: 'boom' }],
    ['邮件已发送，但未找到草稿箱，未能删除草稿（UID 42）', 'compose.warning.sentNoDraftsFolder', { uid: '42' }],
    ['邮件已发送，但服务器草稿未能删除（UID 42），请手动清理', 'compose.warning.sentDraftNotDeleted', { uid: '42' }],
    ['邮件已发送，但删除服务器草稿失败：boom', 'compose.warning.sentDraftDeleteFailed', { detail: 'boom' }],
  ]
  for (const [source, key, values] of cases) {
    assert.equal(localizeHostWarning(source, tZh, 'zh'), fill(ZH[key], values), `zh ${source}`)
    assert.equal(localizeHostWarning(source, tEn, 'en'), fill(EN[key], values), `en ${source}`)
    assert.ok(!HAS_CJK.test(localizeHostWarning(source, tEn, 'en')))
  }
  // 新增草稿警告的中文界面保留原始模板文本。
  assert.equal(
    localizeHostWarning('新草稿已保存，但未找到草稿箱，旧草稿（UID 77）未能删除', tZh, 'zh'),
    '新草稿已保存，但未找到草稿箱，旧草稿（UID 77）未能删除',
  )
  assert.equal(
    localizeHostWarning('新草稿已保存，但旧草稿（UID 78）已不存在，无需删除', tZh, 'zh'),
    '新草稿已保存，但旧草稿（UID 78）已不存在，无需删除',
  )
  assert.equal(
    localizeHostWarning('新草稿已保存，但旧草稿（UID 79）未带 \\Draft 标记，已跳过删除以防误删', tZh, 'zh'),
    '新草稿已保存，但旧草稿（UID 79）未带 \\Draft 标记，已跳过删除以防误删',
  )
  // 英文界面遇到中文详情时改给无详情的通用文案。
  const oldDraftChineseDetail = localizeHostWarning('新草稿已保存，但旧草稿（UID 99）删除失败：服务器拒绝', tEn, 'en')
  assert.equal(oldDraftChineseDetail, fill(EN['compose.warning.draftOldDeleteFailedGeneric'], { uid: '99' }))
  const sentAppendChineseDetail = localizeHostWarning('邮件已发送，但保存到已发送文件夹失败：服务器拒绝', tEn, 'en')
  assert.equal(sentAppendChineseDetail, EN['compose.warning.sentAppendFailedGeneric'])
  const sentDraftChineseDetail = localizeHostWarning('邮件已发送，但删除服务器草稿失败：服务器拒绝', tEn, 'en')
  assert.equal(sentDraftChineseDetail, EN['compose.warning.sentDraftDeleteFailedGeneric'])
  assert.equal(localizeHostWarning('无法识别的警告', tZh, 'zh'), '无法识别的警告')
  assert.equal(localizeHostWarning('无法识别的警告', tEn, 'en'), EN['compose.warning.unknown'])

  const deduped = localizeHostWarnings(
    ['未找到已发送文件夹，邮件已发送但未保存发送副本', '未知警告', '未知警告', ''],
    tEn,
    'en',
  )
  assert.equal(deduped.length, 2)
  assert.equal(deduped[0], EN['compose.warning.sentFolderMissing'])
  assert.equal(deduped[1], EN['compose.warning.unknown'])
})

test('收件人：拆分全角/换行、保留引号展示名、校验 To/Cc/Bcc 并归一为宿主可解析格式', () => {
  assert.deepEqual(
    parseRecipientTokens('a@x.com，b@y.com；c@z.com、d@w.com\ne@v.com\r\nf@u.com'),
    ['a@x.com', 'b@y.com', 'c@z.com', 'd@w.com', 'e@v.com', 'f@u.com'],
  )
  assert.deepEqual(
    parseRecipientTokens('"Doe, John" <john@x.com>, Alice <alice@x.com>; bob@x.com'),
    ['"Doe, John" <john@x.com>', 'Alice <alice@x.com>', 'bob@x.com'],
  )
  assert.deepEqual(parseRecipientTokens('  ,；、\n '), [])
  assert.equal(recipientAddressOf('Alice <alice@x.com>'), 'alice@x.com')
  assert.equal(recipientAddressOf('bob@x.com'), 'bob@x.com')
  assert.equal(isValidRecipientToken('Alice <alice@x.com>'), true)
  assert.equal(isValidRecipientToken('alice@x.com'), true)
  assert.equal(isValidRecipientToken('alice@x'), false)
  assert.equal(isValidRecipientToken('用户 <alice@x.com>'), true)
  assert.equal(isValidRecipientToken('not-an-address'), false)
  // 收件人校验与宿主一致：ASCII、长度 <= 254。
  assert.equal(isValidRecipientToken(`${'a'.repeat(245)}@x.com`), true)
  assert.equal(isValidRecipientToken(`${'a'.repeat(250)}@x.com`), false)
  assert.equal(isValidRecipientToken('用户@x.com'), false)

  const validTo = validateComposeRecipients('a@x.com，b@y.com', '', '')
  assert.deepEqual(validTo, { toInvalid: false, ccInvalid: false, bccInvalid: false, hasRecipient: true, valid: true })
  // 只有 Cc/Bcc 也算有收件人（与宿主一致）。
  assert.equal(validateComposeRecipients('', 'cc@x.com', '').valid, true)
  assert.equal(validateComposeRecipients('', '', 'bcc@x.com').valid, true)
  assert.deepEqual(validateComposeRecipients('', '', ''), {
    toInvalid: false, ccInvalid: false, bccInvalid: false, hasRecipient: false, valid: false,
  })
  assert.equal(validateComposeRecipients('bad', '', '').toInvalid, true)
  assert.equal(validateComposeRecipients('a@x.com', 'bad', '').ccInvalid, true)
  assert.equal(validateComposeRecipients('a@x.com', '', 'bad').bccInvalid, true)
  assert.equal(validateComposeRecipients('Alice <alice@x.com>', 'cc@x.com', 'bcc@x.com').valid, true)

  assert.equal(normalizeRecipientField(' a@x.com，b@y.com；c@z.com '), 'a@x.com, b@y.com, c@z.com')
  assert.equal(normalizeRecipientField('  '), '')
  assert.equal(normalizeRecipientField('"Doe, John" <john@x.com>，bob@x.com'), '"Doe, John" <john@x.com>, bob@x.com')

  const form = {
    ...emptyComposerInitial(),
    to: ' a@x.com，b@y.com\n',
    cc: 'cc@x.com；cc2@x.com',
    bcc: '  ',
    subject: ' 主题 ',
    text: '正文',
    attachments: [],
  }
  const fields = buildComposeFields(form)
  assert.equal(fields.to, 'a@x.com, b@y.com')
  assert.equal(fields.cc, 'cc@x.com, cc2@x.com')
  assert.equal('bcc' in fields, false)
  assert.equal(fields.subject, '主题')
  assert.equal(isEmailAddress('a@qq.com'), true)
  assert.equal(isEmailAddress('not-an-email'), false)
})

test('附件：初始附件上限预检查与草稿内联附件过滤', () => {
  const make = (size, index = 0) => ({
    filename: `f${index}.bin`,
    contentType: 'application/octet-stream',
    dataBase64: 'YQ==',
    size,
  })
  assert.deepEqual(checkInitialAttachments([]), { accepted: [], dropped: 0 })
  const tooMany = Array.from({ length: MAX_ATTACHMENTS + 2 }, (_, index) => make(1, index))
  const countChecked = checkInitialAttachments(tooMany)
  assert.equal(countChecked.accepted.length, MAX_ATTACHMENTS)
  assert.equal(countChecked.dropped, 2)
  const large = [make(MAX_ATTACHMENT_BYTES + 1), make(1, 1)]
  const largeChecked = checkInitialAttachments(large)
  assert.deepEqual(largeChecked.accepted.map(item => item.filename), ['f1.bin'])
  assert.equal(largeChecked.dropped, 1)
  const total = [make(MAX_TOTAL_ATTACHMENT_BYTES), make(1, 1)]
  const totalChecked = checkInitialAttachments(total)
  assert.equal(totalChecked.accepted.length, 1)
  assert.equal(totalChecked.dropped, 1)

  const draftAttachments = [
    { filename: 'inline.png', contentType: 'image/png', dataBase64: 'aa==' },
    { filename: 'plain.pdf', contentType: 'application/pdf', dataBase64: 'bb==' },
    { filename: 'inline2.png', contentType: 'image/png', dataBase64: 'cc==' },
  ]
  assert.deepEqual(
    draftAttachmentsWithoutInline(draftAttachments, [0, 2]).map(item => item.filename),
    ['plain.pdf'],
  )
  assert.deepEqual(draftAttachmentsWithoutInline(draftAttachments, []).map(item => item.filename), [
    'inline.png', 'plain.pdf', 'inline2.png',
  ])
  // 原数组不被修改。
  draftAttachmentsWithoutInline(draftAttachments, [1])
  assert.equal(draftAttachments.length, 3)
})

test('分页与列表键盘：空页 offset 钳制、方向键/Home/End 与激活键纯逻辑', () => {
  assert.equal(clampPageOffset(0, 0, DEFAULT_PAGE_SIZE), 0)
  assert.equal(clampPageOffset(100, 0, 25), 0)
  assert.equal(clampPageOffset(25, 25, 25), 0)
  assert.equal(clampPageOffset(25, 26, 25), 25)
  assert.equal(clampPageOffset(100, 100, 25), 75)
  assert.equal(clampPageOffset(50, 100, 25), 50)
  assert.equal(clampPageOffset(75, 100, 25), 75)
  assert.equal(clampPageOffset(20, 50, 25), 20)
  assert.equal(clampPageOffset(-5, 50, 25), 0)
  assert.equal(clampPageOffset(10, 100, 0), 10)
  assert.equal(clampPageOffset(100, 100, 0), DEFAULT_PAGE_SIZE * 3)

  assert.equal(moveListOption('ArrowDown', 0, 3), 1)
  assert.equal(moveListOption('ArrowDown', 2, 3), 2)
  assert.equal(moveListOption('ArrowUp', 2, 3), 1)
  assert.equal(moveListOption('ArrowUp', 0, 3), 0)
  assert.equal(moveListOption('Home', 2, 3), 0)
  assert.equal(moveListOption('End', 0, 3), 2)
  assert.equal(moveListOption('ArrowDown', 0, 0), null)
  assert.equal(moveListOption('Enter', 0, 3), null)
  assert.equal(isListSelectKey('Enter'), true)
  assert.equal(isListSelectKey(' '), true)
  assert.equal(isListSelectKey('ArrowDown'), false)
})

test('API：响应形状校验失败抛 BAD_RESPONSE（账户/文件夹/列表/联系人/发送）', async () => {
  await withFetch(() => jsonResponse({ ok: true, account: { address: 'a@qq.com' } }), async () => {
    await assert.rejects(
      () => fetchAccount(),
      error => error instanceof ApiError && error.code === 'BAD_RESPONSE',
    )
  })
  await withFetch(() => jsonResponse({ ok: true }), async () => {
    await assert.rejects(
      () => fetchFolders(),
      error => error instanceof ApiError && error.code === 'BAD_RESPONSE',
    )
  })
  await withFetch(() => jsonResponse({ ok: true, folders: [{ path: 'INBOX' }] }), async () => {
    await assert.rejects(
      () => fetchFolders(),
      error => error instanceof ApiError && error.code === 'BAD_RESPONSE',
    )
  })
  await withFetch(() => jsonResponse({
    ok: true,
    result: { folder: 'INBOX', total: 1, matched: 1, offset: 0, limit: 25, messages: [{ uid: 1 }] },
  }), async () => {
    await assert.rejects(
      () => fetchMessages({ folder: 'INBOX' }),
      error => error instanceof ApiError && error.code === 'BAD_RESPONSE',
    )
  })
  await withFetch(() => jsonResponse({
    ok: true,
    result: { contacts: [{ id: 'x' }], total: 1, offset: 0, limit: 100, hasMore: false },
  }), async () => {
    await assert.rejects(
      () => fetchContacts(),
      error => error instanceof ApiError && error.code === 'BAD_RESPONSE',
    )
  })
  await withFetch(() => jsonResponse({
    ok: true,
    result: { messageId: '<x@y>', accepted: [], rejected: [], response: '250 OK', savedToSent: true },
  }), async () => {
    await assert.rejects(
      () => send({ to: 'a@qq.com', text: 't' }),
      error => error instanceof ApiError && error.code === 'BAD_RESPONSE',
    )
  })
  await withFetch(() => jsonResponse({
    ok: true,
    result: { ok: true, imap: { ok: true, message: 'ok' } },
  }), async () => {
    await assert.rejects(
      () => testAccount(),
      error => error instanceof ApiError && error.code === 'BAD_RESPONSE',
    )
  })
  // 正常形状仍通过（testAccount 的完整形状）。
  await withFetch(() => jsonResponse({
    ok: true,
    result: { ok: true, imap: { ok: true, message: 'IMAP OK' }, smtp: { ok: true, message: 'SMTP OK' } },
  }), async () => {
    const result = await testAccount()
    assert.equal(result.ok, true)
  })
})

test('API：请求超时（TIMEOUT）、外部取消（ABORTED）、signal 传递与长请求超时配置', async () => {
  assert.ok(DEFAULT_REQUEST_TIMEOUT_MS > 0)
  assert.ok(CONNECTION_TEST_TIMEOUT_MS >= DEFAULT_REQUEST_TIMEOUT_MS)
  assert.ok(DRAFT_SAVE_TIMEOUT_MS >= 120_000)
  assert.ok(SEND_TIMEOUT_MS >= 300_000, '发送超时应足够长，不打断长发送')
  assert.ok(READ_DRAFT_TIMEOUT_MS >= 60_000)
  assert.ok(ATTACHMENT_DOWNLOAD_TIMEOUT_MS >= 60_000)

  const abortableFetch = () => (url, init) => new Promise((resolve, reject) => {
    const signal = init.signal
    if (signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    signal?.addEventListener('abort', () => { reject(new Error('aborted')) })
  })
  await withFetch(abortableFetch(), async calls => {
    await assert.rejects(
      () => requestJson('/slow', { method: 'GET', timeoutMs: 20 }),
      error => error instanceof ApiError && error.code === 'TIMEOUT' && error.status === 0,
    )
    assert.ok(calls[0].init.signal instanceof AbortSignal, '请求应带 AbortSignal')
  })

  const controller = new AbortController()
  await withFetch(abortableFetch(), async () => {
    const promise = requestJson('/slow', { method: 'GET', timeoutMs: 5_000, signal: controller.signal })
    controller.abort()
    await assert.rejects(
      () => promise,
      error => error instanceof ApiError && error.code === 'ABORTED' && error.status === 0,
    )
  })
  const alreadyAborted = new AbortController()
  alreadyAborted.abort()
  await withFetch(abortableFetch(), async () => {
    await assert.rejects(
      () => requestJson('/slow', { method: 'GET', signal: alreadyAborted.signal }),
      error => error instanceof ApiError && error.code === 'ABORTED',
    )
  })

  // 附件下载也支持超时。
  await withFetch(abortableFetch(), async () => {
    await assert.rejects(
      () => downloadAttachment({ folder: 'INBOX', uid: 1, index: 0 }, 'x.bin', { timeoutMs: 20 }),
      error => error instanceof ApiError && error.code === 'TIMEOUT',
    )
  })
})

test('API：下载附件时空 / 空白兜底文件名回落到 attachment', async () => {
  const body = new Uint8Array([1, 2, 3])
  await withFetch(() => new Response(body, { status: 200 }), async calls => {
    const emptyFallback = await downloadAttachment({ folder: 'INBOX', uid: 1, index: 0 }, '')
    assert.equal(emptyFallback.filename, 'attachment')
    const blankFallback = await downloadAttachment({ folder: 'INBOX', uid: 1, index: 0 }, '   ')
    assert.equal(blankFallback.filename, 'attachment')
    const normalFallback = await downloadAttachment({ folder: 'INBOX', uid: 1, index: 0 }, 'meta.txt')
    assert.equal(normalFallback.filename, 'meta.txt')
    assert.ok(calls.every(call => call.url.startsWith(`${API_PREFIX}${API_ROUTES.attachment}`)))
  })
})

test('Composer 确认条焦点：仅显式继续编辑/取消归还，touch/保存/发送等程序性清除不抢焦点', () => {
  assert.equal(shouldRestoreConfirmFocus('keep-editing'), true)
  for (const source of ['touch', 'attachments', 'save', 'send', 'delete']) {
    assert.equal(shouldRestoreConfirmFocus(source), false, `${source} 不得归还焦点`)
  }
  // 复现：确认条打开时用户点进输入框键入首字符 → touch 程序性清除 → 不归还焦点；
  // 只有显式「继续编辑」/取消关闭确认才归还触发按钮焦点。
  const openConfirm = { pending: 'close', returnFocus: 'close-button' }
  assert.deepEqual(
    { ...openConfirm, pending: null, restoreFocus: shouldRestoreConfirmFocus('touch') },
    { pending: null, returnFocus: 'close-button', restoreFocus: false },
  )
  assert.equal({ ...openConfirm, pending: null, restoreFocus: shouldRestoreConfirmFocus('keep-editing') }.restoreFocus, true)

  const composer = readClient('Composer.tsx')
  assert.ok(composer.includes('shouldRestoreConfirmFocus(source)'))
  assert.ok(composer.includes("dismissConfirm('touch')"))
  assert.ok(composer.includes("dismissConfirm('attachments')"))
  assert.ok(composer.includes("dismissConfirm('save')"))
  assert.ok(composer.includes("dismissConfirm('send')"))
  assert.ok(composer.includes("dismissConfirm('delete')"))
  assert.ok(composer.includes("dismissConfirm('keep-editing')"))
  assert.ok(composer.includes('if (!restoreFocus) return'))
  assert.equal((composer.match(/setPendingConfirm\(null\)/g) ?? []).length, 1, '只有 dismissConfirm 内可直接清空状态')
})

test('静态回归：无障碍 / 焦点 / 分页 / 收件人 / 本地化 / i18n 修复痕迹', () => {
  const ui = readClient('ui.tsx')
  const composer = readClient('Composer.tsx')
  const reader = readClient('MessageReader.tsx')
  const panel = readClient('Panel.tsx')
  const list = readClient('MessageList.tsx')
  const account = readClient('AccountSettings.tsx')
  const hostMessages = readClient('host-messages.ts')
  const locale = readClient('locale.ts')
  const readerCss = readClient('Reader.module.css')

  // Field 生成并注入 aria-describedby / aria-errormessage；ErrorState role=alert 且聚焦。
  assert.ok(ui.includes('cloneElement'))
  assert.ok(ui.includes("'aria-describedby'"))
  assert.ok(ui.includes("'aria-errormessage'"))
  assert.ok(ui.includes('const hintId = `${generatedId}-hint`'))
  assert.ok(ui.includes('role="alert" tabIndex={-1} ref={ref}'))
  assert.ok(ui.includes('ref.current?.focus()'))
  // Composer：校验 To/Cc/Bcc、显示 cc/bcc 错误与 aria-invalid、内联确认焦点归还。
  assert.ok(composer.includes('validateComposeRecipients(to, cc, bcc)'))
  assert.ok(composer.includes('t(\'compose.ccInvalid\')'))
  assert.ok(composer.includes('t(\'compose.bccInvalid\')'))
  assert.ok(composer.includes('aria-invalid={ccError !== null}'))
  assert.ok(composer.includes('aria-invalid={bccError !== null}'))
  assert.ok(composer.includes('keepEditingRef'))
  assert.ok(composer.includes('confirmReturnFocusRef'))
  assert.ok(composer.includes('checkInitialAttachments(initial.attachments)'))
  assert.ok(composer.includes("t('compose.initialAttachmentsDropped')"))
  assert.ok(composer.includes('errorText(caught, t, locale)'))
  // MessageReader：外部图片始终显示，不再有提示条 / 开关；删除确认焦点归还。
  assert.ok(!reader.includes('externalBar') && !reader.includes('allowImages') && !reader.includes('externalAllowed'), '阅读窗格不再有外部图片提示条或开关')
  assert.ok(reader.includes('deleteButtonRef'))
  assert.ok(reader.includes('cancelDeleteRef'))
  assert.ok(reader.includes('restoreFocusOnCancelRef'))
  // Panel：空页钳制、loading 修复、转发附件取消检查、草稿内联附件过滤、编辑器关闭焦点、warnings 本地化。
  assert.ok(panel.includes('clampPageOffset(result.offset, result.matched, pageLimit)'))
  assert.ok(panel.includes('foldersError === null'))
  assert.ok(panel.includes('if (readerSeq.current !== seq) return'))
  assert.ok(panel.includes('draftAttachmentsWithoutInline(draft.attachments, inlineIndexes)'))
  assert.ok(panel.includes('api.readMessage({ folder: folderPath, uid: summary.uid, markSeen: false })'))
  assert.ok(panel.includes('localizeHostWarnings(result.warnings, t, locale)'))
  assert.ok(panel.includes('composerOpenerRef'))
  assert.ok(panel.includes('rememberComposerOpener()'))
  // 列表 listbox 键盘与 roving tabindex、空页 pager。
  assert.ok(list.includes('role="listbox"'))
  assert.ok(list.includes('role="option"'))
  assert.ok(list.includes('tabIndex={index === activeOptionIndex ? 0 : -1}'))
  assert.ok(list.includes('moveListOption(event.key, index, messages.length)'))
  assert.ok(list.includes('isListSelectKey(event.key)'))
  assert.ok(list.includes('result.messages.length > 0 || result.offset > 0'))
  assert.ok(list.includes("t('list.emptyPage')"))
  // AccountSettings 连接测试消息本地化。
  assert.ok(account.includes('localizeConnectionMessage(part.message, t, locale)'))
  // 本地化词条与 env 账户说明已修正。
  assert.ok(locale.includes('不会被复制到凭据服务'))
  assert.ok(locale.includes('is not copied into the credential service'))
  assert.ok(!locale.includes('在下方保存会写入凭据服务并优先于环境变量。'))
  // Reader 不再固定 64vh，改为带上下限的自适应高度。
  assert.ok(!readerCss.includes('64vh'))
  assert.ok(readerCss.includes('clamp('))
  // host-messages.ts 代码中不直接写中文字符（只允许注释）。
  assert.ok(!HAS_CJK.test(stripComments(hostMessages)))
})
