/**
 * 通讯录客户端测试：API 封装（假 fetch）、表单与校验纯逻辑、分页 / 搜索 / 保存 / 删除状态机、
 * 联系人错误码本地化、词条完整性，以及 Panel 视图切换保持邮件侧挂载与 SSE 单连接的结构约束。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { API_PREFIX, API_ROUTES, DEFAULT_CONTACT_PAGE_SIZE } from '../src/protocol.ts'
import * as api from '../src/client/api.ts'
import { ApiError } from '../src/client/api.ts'
import { errorText } from '../src/client/error-text.ts'
import { dictionaries, fill } from '../src/client/locale.ts'
import {
  CONTACT_PAGE_LIMIT,
  MAX_CONTACT_BIRTHDAY_LENGTH,
  MAX_CONTACT_COMPANY_LENGTH,
  MAX_CONTACT_EMAIL_LENGTH,
  MAX_CONTACT_EMAILS,
  MAX_CONTACT_FIRST_NAME_LENGTH,
  MAX_CONTACT_LAST_NAME_LENGTH,
  MAX_CONTACT_NAME_LENGTH,
  MAX_CONTACT_NOTE_LENGTH,
  MAX_CONTACT_PHONE_LENGTH,
  MAX_CONTACT_PHONES,
  MAX_CONTACT_TITLE_LENGTH,
  contactDeleteInputFromRecord,
  contactDisplayName,
  contactFormFromRecord,
  contactFormsEqual,
  contactInputFromForm,
  contactListQuery,
  contactUpdateInputFromForm,
  contactsReducer,
  emptyContactForm,
  initialContactsState,
  isContactFormDirty,
  mergeContacts,
  splitContactValues,
  validateContactForm,
} from '../src/client/contacts.ts'

const CLIENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client')

const ZH = dictionaries().zh
const EN = dictionaries().en
const tZh = key => ZH[key] ?? key

const RECORD = {
  id: 'contact-1',
  name: '张三',
  firstName: '三',
  lastName: '张',
  emails: ['zhangsan@example.com', 'zs@qq.com'],
  phones: ['13800000000'],
  company: '示例公司',
  title: '工程师',
  note: '备注',
  birthday: '1990-01-01',
  etag: '"etag-1"',
}

/** 拦截全局 fetch，记录请求并交给 handler 产生响应。 */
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

/** 构造 JSON 响应。 */
function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 解析相对 API URL。 */
function parseUrl(raw) {
  return new URL(raw, 'https://example.test')
}

/** 构造列表响应结果。 */
function listResult(contacts, { offset = 0, limit = 2, total = contacts.length, hasMore = false } = {}) {
  return { contacts, total, offset, limit, hasMore }
}

test('api：联系人列表 / 搜索 / 分页走 GET /email-api/contacts，query 与分页参数正确编码', async () => {
  const result = listResult([RECORD], { offset: 0, limit: 100, total: 1, hasMore: false })
  await withFetch(() => jsonResponse({ ok: true, result }), async calls => {
    const fetched = await api.fetchContacts()
    assert.deepEqual(fetched, result)
    assert.equal(calls[0].url, `${API_PREFIX}${API_ROUTES.contacts}`)
    assert.equal(calls[0].url, '/email-api/contacts')
    assert.equal(calls[0].init.method, 'GET')
    assert.equal(calls[0].init.credentials, 'same-origin')
    assert.equal(calls[0].init.body, undefined)

    await api.fetchContacts({ query: '张 三', limit: 50, offset: 25 })
    const page = parseUrl(calls[1].url)
    assert.equal(page.pathname, `${API_PREFIX}/contacts`)
    assert.equal(page.searchParams.get('query'), '张 三')
    assert.equal(page.searchParams.get('limit'), '50')
    assert.equal(page.searchParams.get('offset'), '25')

    await api.fetchContacts({ limit: 10, offset: 0 })
    const first = parseUrl(calls[2].url)
    assert.equal(first.searchParams.get('limit'), '10')
    assert.equal(first.searchParams.get('offset'), '0')
    assert.equal(first.searchParams.has('query'), false)
  })
})

test('api：联系人详情 / 新增 / 更新 / 删除的路径、方法、JSON 体与响应解包', async () => {
  await withFetch((url, init) => {
    const path = parseUrl(url).pathname
    if (path === `${API_PREFIX}/contacts/detail` && (init.method ?? 'GET') === 'GET') {
      return jsonResponse({ ok: true, contact: RECORD })
    }
    if (path === `${API_PREFIX}/contacts` && init.method === 'POST') {
      return jsonResponse({ ok: true, contact: { ...RECORD, id: 'new-1' } })
    }
    if (path === `${API_PREFIX}/contacts/update`) {
      return jsonResponse({ ok: true, contact: { ...RECORD, name: '李四' } })
    }
    if (path === `${API_PREFIX}/contacts/delete`) {
      return jsonResponse({ ok: true, result: { id: RECORD.id } })
    }
    throw new Error(`unexpected ${init.method} ${url}`)
  }, async calls => {
    const detail = await api.fetchContact('id / with+chars')
    const detailUrl = parseUrl(calls[0].url)
    assert.equal(detailUrl.pathname, `${API_PREFIX}/contacts/detail`)
    assert.equal(detailUrl.searchParams.get('id'), 'id / with+chars')
    assert.equal(calls[0].init.method, 'GET')
    assert.equal(calls[0].init.credentials, 'same-origin')
    assert.deepEqual(detail, RECORD)

    const createInput = { name: '李四', emails: ['li@example.com'], phones: [], birthday: '2000-02-02' }
    const created = await api.createContact(createInput)
    assert.equal(parseUrl(calls[1].url).pathname, `${API_PREFIX}/contacts`)
    assert.equal(calls[1].init.method, 'POST')
    assert.equal(calls[1].init.credentials, 'same-origin')
    assert.equal(calls[1].init.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(calls[1].init.body), createInput)
    assert.equal(created.id, 'new-1')

    const updateInput = { id: RECORD.id, etag: RECORD.etag, name: '李四', emails: [] }
    const updated = await api.updateContact(updateInput)
    assert.equal(parseUrl(calls[2].url).pathname, `${API_PREFIX}/contacts/update`)
    assert.equal(calls[2].init.method, 'POST')
    assert.deepEqual(JSON.parse(calls[2].init.body), updateInput)
    assert.equal(updated.name, '李四')

    const deleteInput = { id: RECORD.id, etag: RECORD.etag }
    const deleted = await api.deleteContact(deleteInput)
    assert.equal(parseUrl(calls[3].url).pathname, `${API_PREFIX}/contacts/delete`)
    assert.equal(calls[3].init.method, 'POST')
    assert.deepEqual(JSON.parse(calls[3].init.body), deleteInput)
    assert.deepEqual(deleted, { id: RECORD.id })

    for (const call of calls) {
      assert.ok(call.url.startsWith(`${API_PREFIX}/contacts`), '所有联系人请求都走同源 /email-api/contacts')
    }
  })
})

test('api：联系人错误信封抛 ApiError（含 CONTACT_CONFLICT 冲突码）', async () => {
  await withFetch(
    () => jsonResponse({ ok: false, error: { code: 'CONTACT_CONFLICT', message: 'etag mismatch' } }, 409),
    async () => {
      await assert.rejects(
        () => api.updateContact({ id: RECORD.id, etag: RECORD.etag, name: '新名字' }),
        error => error instanceof ApiError
          && error.code === 'CONTACT_CONFLICT'
          && error.status === 409
          && error.message === 'etag mismatch',
      )
    },
  )
})

test('errorText：联系人错误码与非法输入在 zh/en 下本地化', () => {
  assert.equal(
    errorText(new ApiError('CONTACTS_UNAVAILABLE', 502, 'upstream detail'), tZh),
    ZH['error.contactsUnavailable'],
  )
  assert.equal(
    errorText(new ApiError('CONTACT_NOT_FOUND', 404, 'gone'), tZh),
    ZH['error.contactNotFound'],
  )
  assert.equal(
    errorText(new ApiError('CONTACT_CONFLICT', 409, 'etag mismatch'), tZh),
    ZH['error.contactConflict'],
  )
  assert.equal(errorText(new ApiError('CONTACT_CONFLICT', 409, 'x'), key => EN[key] ?? key), EN['error.contactConflict'])
  assert.equal(errorText(new ApiError('NOT_CONFIGURED', 400, '尚未配置'), tZh), ZH['error.notConfigured'])
  // 业务错误保留服务端可读消息；消息为空时用本地化文案兜底。
  assert.equal(errorText(new ApiError('INVALID_INPUT', 400, '请输入姓名'), tZh), '请输入姓名')
  assert.equal(errorText(new ApiError('INVALID_INPUT', 400, ''), tZh), ZH['error.invalidInput'])
  assert.equal(errorText(new ApiError('INVALID_INPUT', 400, ''), key => EN[key] ?? key), EN['error.invalidInput'])
})

test('联系人表单：回填、多值拆分去重与校验', () => {
  assert.deepEqual(emptyContactForm(), {
    name: '', emailsText: '', phonesText: '',
    company: '', title: '', note: '', birthday: '',
  })
  assert.equal('firstName' in emptyContactForm(), false)
  assert.equal('lastName' in emptyContactForm(), false)
  const form = contactFormFromRecord(RECORD)
  assert.equal(form.name, '张三')
  assert.equal(form.emailsText, 'zhangsan@example.com\nzs@qq.com')
  assert.equal(form.phonesText, '13800000000')
  assert.equal(form.birthday, '1990-01-01')
  assert.equal('firstName' in form, false, '详情表单不再包含名')
  assert.equal('lastName' in form, false, '详情表单不再包含姓')

  assert.deepEqual(
    splitContactValues(' a@x.com\n b@y.com ; a@x.com , c@z.com\n'),
    ['a@x.com', 'b@y.com', 'c@z.com'],
  )
  assert.deepEqual(splitContactValues('  \n , ; '), [])

  const empty = validateContactForm(emptyContactForm())
  assert.equal(empty.valid, false)
  assert.equal(empty.errors.name, 'contacts.error.nameRequired')

  const badEmail = validateContactForm({ ...emptyContactForm(), name: 'A', emailsText: 'ok@example.com\nnot-an-email' })
  assert.equal(badEmail.valid, false)
  assert.equal(badEmail.errors.emailsText, 'contacts.error.emailInvalid')

  const validForm = {
    ...emptyContactForm(),
    name: ' 张三 ',
    emailsText: 'a@example.com, b@qq.com\na@example.com',
    phonesText: '138 0000 0000\n13900000000',
    company: ' 公司 ',
    title: ' 工程师 ',
    note: ' 备注 ',
    birthday: ' 1990-01-01 ',
  }
  const validation = validateContactForm(validForm)
  assert.equal(validation.valid, true)
  assert.deepEqual(validation.errors, {})

  const input = contactInputFromForm(validForm)
  assert.deepEqual(input, {
    name: '张三',
    emails: ['a@example.com', 'b@qq.com'],
    phones: ['138 0000 0000', '13900000000'],
    company: '公司',
    title: '工程师',
    note: '备注',
    birthday: '1990-01-01',
  })
  assert.equal('firstName' in input, false, '新建联系人不再主动带名')
  assert.equal('lastName' in input, false, '新建联系人不再主动带姓')

  // 更新请求带原记录 id / etag；已有记录的名 / 姓原样透传，空 etag 不带 etag 字段。
  assert.deepEqual(contactUpdateInputFromForm(validForm, RECORD), {
    id: RECORD.id,
    firstName: RECORD.firstName,
    lastName: RECORD.lastName,
    ...input,
    etag: RECORD.etag,
  })
  const legacyNames = { ...RECORD, firstName: ' 三 ', lastName: ' 张 ' }
  const legacyUpdate = contactUpdateInputFromForm(validForm, legacyNames)
  assert.equal(legacyUpdate.firstName, ' 三 ', '已有 firstName 原样透传，不 trim / 不清空')
  assert.equal(legacyUpdate.lastName, ' 张 ', '已有 lastName 原样透传，不 trim / 不清空')
  const noEtag = contactUpdateInputFromForm(validForm, { id: 'x', etag: '' })
  assert.equal('etag' in noEtag, false)
  assert.equal('firstName' in noEtag, false)
  assert.equal('lastName' in noEtag, false)
  assert.equal(noEtag.id, 'x')
  // name 为空时不向更新请求传空 name（契约：提供 name 则不得为空）。
  const cleared = contactUpdateInputFromForm(emptyContactForm(), { id: 'x', etag: '' })
  assert.deepEqual(cleared, {
    id: 'x',
    emails: [],
    phones: [],
    company: '',
    title: '',
    note: '',
    birthday: '',
  })
  assert.equal('name' in cleared, false)
  assert.equal('etag' in cleared, false)
  const clearedLegacy = contactUpdateInputFromForm(emptyContactForm(), RECORD)
  assert.equal(clearedLegacy.firstName, '三')
  assert.equal(clearedLegacy.lastName, '张')
  assert.equal('name' in clearedLegacy, false)

  assert.deepEqual(contactDeleteInputFromRecord(RECORD), { id: RECORD.id, etag: RECORD.etag })
  assert.deepEqual(contactDeleteInputFromRecord({ id: 'x', etag: '' }), { id: 'x' })
})

test('联系人列表纯逻辑：查询参数、展示名与分页去重合并', () => {
  assert.equal(DEFAULT_CONTACT_PAGE_SIZE, 100)
  assert.equal(CONTACT_PAGE_LIMIT, DEFAULT_CONTACT_PAGE_SIZE)
  assert.deepEqual(contactListQuery(' 张 三 ', 200), { limit: CONTACT_PAGE_LIMIT, offset: 200, query: '张 三' })
  assert.deepEqual(contactListQuery('   ', 0), { limit: CONTACT_PAGE_LIMIT, offset: 0 })

  assert.equal(contactDisplayName(RECORD), '张三')
  assert.equal(contactDisplayName({ ...RECORD, name: '   ', emails: ['a@b.com'] }), 'a@b.com')
  assert.equal(contactDisplayName({ ...RECORD, name: '', emails: [] }), RECORD.id)

  const second = { ...RECORD, id: 'contact-2', name: '李四' }
  const third = { ...RECORD, id: 'contact-3', name: '王五' }
  const merged = mergeContacts([RECORD, second], [{ ...RECORD, name: '张三（新）' }, third])
  assert.deepEqual(merged.map(contact => contact.id), ['contact-1', 'contact-2', 'contact-3'])
  assert.equal(merged[0].name, '张三（新）')
  assert.equal(merged[1].name, '李四')
  assert.deepEqual(mergeContacts([], [RECORD]), [RECORD])
})

test('contactsReducer：列表加载、搜索重置、加载更多与失败状态', () => {
  let state = initialContactsState()
  assert.equal(state.loaded, false)

  state = contactsReducer(state, { type: 'refresh' })
  assert.equal(state.listLoading, true)
  assert.equal(state.listError, null)

  const second = { ...RECORD, id: 'contact-2', name: '李四' }
  state = contactsReducer(state, {
    type: 'listLoaded',
    result: listResult([RECORD, second], { offset: 0, limit: 2, total: 4, hasMore: true }),
    append: false,
  })
  assert.deepEqual(state.contacts.map(contact => contact.id), ['contact-1', 'contact-2'])
  assert.equal(state.total, 4)
  assert.equal(state.offset, 2)
  assert.equal(state.hasMore, true)
  assert.equal(state.loaded, true)
  assert.equal(state.listLoading, false)

  state = contactsReducer(state, { type: 'loadMore' })
  assert.equal(state.loadingMore, true)
  // 加载更多进行中再次触发被忽略。
  assert.equal(contactsReducer(state, { type: 'loadMore' }).loadingMore, true)

  const third = { ...RECORD, id: 'contact-3', name: '王五' }
  const fourth = { ...RECORD, id: 'contact-4', name: '赵六' }
  state = contactsReducer(state, {
    type: 'listLoaded',
    result: listResult([third, fourth], { offset: 2, limit: 2, total: 4, hasMore: false }),
    append: true,
  })
  assert.deepEqual(state.contacts.map(contact => contact.id), ['contact-1', 'contact-2', 'contact-3', 'contact-4'])
  assert.equal(state.offset, 4)
  assert.equal(state.hasMore, false)
  assert.equal(state.loadingMore, false)
  // 没有下一页时 loadMore 不置加载态。
  assert.equal(contactsReducer(state, { type: 'loadMore' }).loadingMore, false)

  // 手动刷新保留当前选中/编辑器状态。
  const editingState = {
    ...state,
    selectedId: RECORD.id,
    editorMode: 'edit',
    editing: RECORD,
    form: contactFormFromRecord(RECORD),
    notice: 'contacts.notice.saved',
  }
  const refreshing = contactsReducer(editingState, { type: 'refresh' })
  assert.equal(refreshing.listLoading, true)
  assert.equal(refreshing.selectedId, RECORD.id)
  assert.equal(refreshing.editing, RECORD)
  assert.equal(refreshing.notice, 'contacts.notice.saved')

  // 搜索提交：清空旧列表、分页、选中与编辑器，并记录应用后的查询词。
  const searched = contactsReducer({ ...editingState, queryInput: ' 旧 ' }, { type: 'search', query: ' 新词 ' })
  assert.equal(searched.appliedQuery, '新词')
  assert.equal(searched.queryInput, ' 旧 ')
  assert.equal(searched.listLoading, true)
  assert.deepEqual(searched.contacts, [])
  assert.equal(searched.total, 0)
  assert.equal(searched.offset, 0)
  assert.equal(searched.hasMore, false)
  assert.equal(searched.selectedId, null)
  assert.equal(searched.editorMode, 'closed')
  assert.equal(searched.editing, null)
  assert.equal(searched.notice, null)

  const failedSearch = contactsReducer(searched, { type: 'listFailed', message: '加载失败', append: false })
  assert.equal(failedSearch.listLoading, false)
  assert.equal(failedSearch.loaded, true)
  assert.equal(failedSearch.listError, '加载失败')

  // 加载更多失败：保留已加载联系人，只记录错误。
  const failedMore = contactsReducer(
    { ...state, loadingMore: true },
    { type: 'listFailed', message: '分页失败', append: true },
  )
  assert.deepEqual(failedMore.contacts.map(contact => contact.id), ['contact-1', 'contact-2', 'contact-3', 'contact-4'])
  assert.equal(failedMore.loadingMore, false)
  assert.equal(failedMore.listError, '分页失败')
})

test('contactsReducer：详情加载、新建 / 编辑校验与保存状态', () => {
  let state = initialContactsState()
  state = contactsReducer(state, { type: 'listLoaded', result: listResult([RECORD]), append: false })

  state = contactsReducer(state, { type: 'select', id: RECORD.id })
  assert.equal(state.selectedId, RECORD.id)
  assert.equal(state.editorMode, 'edit')
  assert.equal(state.detailLoading, true)
  assert.equal(state.editing, null)

  state = contactsReducer(state, { type: 'detailLoaded', contact: RECORD })
  assert.equal(state.detailLoading, false)
  assert.equal(state.editing, RECORD)
  assert.deepEqual(state.form, contactFormFromRecord(RECORD))

  // 详情加载失败保留选中 id 供重试，并显示错误。
  const failedDetail = contactsReducer(
    contactsReducer(initialContactsState(), { type: 'select', id: 'missing' }),
    { type: 'detailFailed', message: '联系人不存在' },
  )
  assert.equal(failedDetail.detailLoading, false)
  assert.equal(failedDetail.selectedId, 'missing')
  assert.equal(failedDetail.actionError, '联系人不存在')
  assert.equal(failedDetail.editing, null)

  // 新建与表单校验状态。
  state = contactsReducer(state, { type: 'create' })
  assert.equal(state.editorMode, 'create')
  assert.equal(state.selectedId, null)
  assert.deepEqual(state.form, emptyContactForm())

  state = contactsReducer(state, { type: 'saveInvalid', errors: { name: 'contacts.error.nameRequired' } })
  assert.deepEqual(state.formErrors, { name: 'contacts.error.nameRequired' })

  state = contactsReducer(state, { type: 'formField', field: 'name', value: '李四' })
  assert.equal(state.form.name, '李四')
  assert.equal(state.formErrors.name, undefined)
  state = contactsReducer(state, { type: 'formField', field: 'emailsText', value: 'li@example.com' })

  // 保存中：重复提交、切换联系人、新建、关闭编辑器都被锁住。
  state = contactsReducer(state, { type: 'saveStart' })
  assert.equal(state.saving, true)
  assert.equal(contactsReducer(state, { type: 'saveStart' }), state)
  assert.equal(contactsReducer(state, { type: 'select', id: RECORD.id }), state)
  assert.equal(contactsReducer(state, { type: 'create' }), state)
  assert.equal(contactsReducer(state, { type: 'closeEditor' }), state)

  const created = {
    ...RECORD,
    id: 'new-1',
    name: '李四',
    emails: ['li@example.com'],
    etag: '"etag-new"',
  }
  state = contactsReducer(state, { type: 'saveSucceeded', contact: created, created: true })
  assert.equal(state.saving, false)
  assert.equal(state.editorMode, 'edit')
  assert.equal(state.selectedId, 'new-1')
  assert.equal(state.editing, created)
  assert.equal(state.form.name, '李四')
  assert.equal(state.notice, 'contacts.notice.created')
  assert.equal(state.actionError, null)

  // 保存失败保留表单内容并给错误提示。
  const failedSave = contactsReducer(
    { ...state, saving: true, form: { ...state.form, name: '王五' } },
    { type: 'saveFailed', message: '网络失败' },
  )
  assert.equal(failedSave.saving, false)
  assert.equal(failedSave.actionError, '网络失败')
  assert.equal(failedSave.form.name, '王五')

  // 关闭编辑器清空选中、表单、错误与提示，但不影响列表。
  const closed = contactsReducer({ ...state, notice: 'contacts.notice.saved' }, { type: 'closeEditor' })
  assert.equal(closed.editorMode, 'closed')
  assert.equal(closed.selectedId, null)
  assert.equal(closed.editing, null)
  assert.equal(closed.notice, null)
  assert.equal(closed.actionError, null)
  assert.deepEqual(closed.form, emptyContactForm())
  assert.deepEqual(closed.contacts, [RECORD])
})

test('contactsReducer：内联删除确认、并发锁、失败保留与删除后刷新状态', () => {
  let state = initialContactsState()
  const second = { ...RECORD, id: 'contact-2', name: '李四' }
  state = contactsReducer(state, { type: 'listLoaded', result: listResult([RECORD, second]), append: false })
  state = contactsReducer(state, { type: 'select', id: RECORD.id })
  state = contactsReducer(state, { type: 'detailLoaded', contact: RECORD })

  // 没有打开编辑时不会进入删除确认。
  assert.equal(contactsReducer(initialContactsState(), { type: 'deleteRequest' }).confirmDelete, false)

  state = contactsReducer(state, { type: 'deleteRequest' })
  assert.equal(state.confirmDelete, true)
  assert.equal(state.actionError, null)

  // 未确认前取消 / 未确认就 start 都不生效。
  assert.equal(contactsReducer(state, { type: 'deleteCancel' }).confirmDelete, false)
  assert.equal(contactsReducer({ ...state, confirmDelete: false }, { type: 'deleteStart' }).deleting, false)

  state = contactsReducer(state, { type: 'deleteStart' })
  assert.equal(state.deleting, true)
  assert.equal(contactsReducer(state, { type: 'deleteStart' }).deleting, true)
  assert.equal(contactsReducer(state, { type: 'deleteCancel' }).deleting, true)
  assert.equal(contactsReducer(state, { type: 'closeEditor' }).deleting, true)
  assert.equal(contactsReducer(state, { type: 'select', id: 'contact-2' }), state)
  assert.equal(contactsReducer(state, { type: 'create' }), state)

  // 删除失败：解除锁但保留确认区与编辑内容，便于重试或取消。
  const failed = contactsReducer(state, { type: 'deleteFailed', message: '联系人已被修改，请刷新后重试。' })
  assert.equal(failed.deleting, false)
  assert.equal(failed.confirmDelete, true)
  assert.equal(failed.editing, RECORD)
  assert.equal(failed.actionError, '联系人已被修改，请刷新后重试。')

  const deleted = contactsReducer(state, { type: 'deleteSucceeded', id: RECORD.id })
  assert.deepEqual(deleted.contacts.map(contact => contact.id), ['contact-2'])
  assert.equal(deleted.total, 1)
  assert.equal(deleted.deleting, false)
  assert.equal(deleted.confirmDelete, false)
  assert.equal(deleted.editorMode, 'closed')
  assert.equal(deleted.selectedId, null)
  assert.equal(deleted.editing, null)
  assert.equal(deleted.notice, 'contacts.notice.deleted')
  assert.deepEqual(deleted.form, emptyContactForm())

  // 保存中不能开始删除确认。
  assert.equal(
    contactsReducer({ ...state, saving: true, deleting: false, confirmDelete: false }, { type: 'deleteRequest' }).confirmDelete,
    false,
  )
})

test('contactsReducer：dismissNotice 与 reset', () => {
  const state = {
    ...initialContactsState(),
    loaded: true,
    contacts: [RECORD],
    notice: 'contacts.notice.saved',
  }
  assert.equal(contactsReducer(state, { type: 'dismissNotice' }).notice, null)
  assert.deepEqual(contactsReducer(state, { type: 'reset' }), initialContactsState())
})

test('联系人校验：全角分隔符与宿主一致的字段长度 / 数量上限', () => {
  assert.equal(MAX_CONTACT_NAME_LENGTH, 200)
  assert.equal(MAX_CONTACT_FIRST_NAME_LENGTH, 100)
  assert.equal(MAX_CONTACT_LAST_NAME_LENGTH, 100)
  assert.equal(MAX_CONTACT_COMPANY_LENGTH, 200)
  assert.equal(MAX_CONTACT_TITLE_LENGTH, 200)
  assert.equal(MAX_CONTACT_BIRTHDAY_LENGTH, 100)
  assert.equal(MAX_CONTACT_NOTE_LENGTH, 5_000)
  assert.equal(MAX_CONTACT_EMAIL_LENGTH, 320)
  assert.equal(MAX_CONTACT_EMAILS, 20)
  assert.equal(MAX_CONTACT_PHONE_LENGTH, 60)
  assert.equal(MAX_CONTACT_PHONES, 20)

  assert.deepEqual(
    splitContactValues('a@x.com，b@y.com；c@z.com、d@w.com\r\ne@v.com'),
    ['a@x.com', 'b@y.com', 'c@z.com', 'd@w.com', 'e@v.com'],
  )
  assert.deepEqual(
    splitContactValues('甲@x.com，甲@x.com；乙@y.com'),
    ['甲@x.com', '乙@y.com'],
  )

  const multiForm = {
    ...emptyContactForm(),
    name: '张三',
    emailsText: 'a@x.com，b@y.com；c@z.com',
    phonesText: '111，222；333',
  }
  assert.deepEqual(contactInputFromForm(multiForm).emails, ['a@x.com', 'b@y.com', 'c@z.com'])
  assert.deepEqual(contactInputFromForm(multiForm).phones, ['111', '222', '333'])
  assert.equal(validateContactForm(multiForm).valid, true)

  const base = { ...emptyContactForm(), name: '张三' }
  const atLimit = {
    ...base,
    name: 'n'.repeat(MAX_CONTACT_NAME_LENGTH),
    company: 'c'.repeat(MAX_CONTACT_COMPANY_LENGTH),
    title: 't'.repeat(MAX_CONTACT_TITLE_LENGTH),
    birthday: 'b'.repeat(MAX_CONTACT_BIRTHDAY_LENGTH),
    note: 'o'.repeat(MAX_CONTACT_NOTE_LENGTH),
  }
  assert.equal(validateContactForm(atLimit).valid, true)

  assert.equal(validateContactForm({ ...base, name: 'n'.repeat(MAX_CONTACT_NAME_LENGTH + 1) }).errors.name, 'contacts.error.nameTooLong')
  // 名 / 姓不再是可见表单字段：即使旧记录里带超长 firstName / lastName，也不产生用户可见错误或阻挡保存。
  const legacyLongNames = validateContactForm({
    ...base,
    firstName: 'f'.repeat(MAX_CONTACT_FIRST_NAME_LENGTH + 1),
    lastName: 'l'.repeat(MAX_CONTACT_LAST_NAME_LENGTH + 1),
  })
  assert.equal(legacyLongNames.valid, true)
  assert.equal(legacyLongNames.errors.firstName, undefined)
  assert.equal(legacyLongNames.errors.lastName, undefined)
  assert.equal(
    validateContactForm({ ...base, company: 'c'.repeat(MAX_CONTACT_COMPANY_LENGTH + 1) }).errors.company,
    'contacts.error.companyTooLong',
  )
  assert.equal(
    validateContactForm({ ...base, title: 't'.repeat(MAX_CONTACT_TITLE_LENGTH + 1) }).errors.title,
    'contacts.error.titleTooLong',
  )
  assert.equal(
    validateContactForm({ ...base, birthday: 'b'.repeat(MAX_CONTACT_BIRTHDAY_LENGTH + 1) }).errors.birthday,
    'contacts.error.birthdayTooLong',
  )
  assert.equal(
    validateContactForm({ ...base, note: 'o'.repeat(MAX_CONTACT_NOTE_LENGTH + 1) }).errors.note,
    'contacts.error.noteTooLong',
  )

  const twentyEmails = Array.from({ length: MAX_CONTACT_EMAILS }, (_, index) => `u${index}@example.com`).join('\n')
  assert.equal(validateContactForm({ ...base, emailsText: twentyEmails }).valid, true)
  assert.equal(
    validateContactForm({ ...base, emailsText: `${twentyEmails}\nextra@example.com` }).errors.emailsText,
    'contacts.error.emailsTooMany',
  )
  const emailSuffix = '@x.com'
  const maxEmail = `${'a'.repeat(MAX_CONTACT_EMAIL_LENGTH - emailSuffix.length)}${emailSuffix}`
  assert.equal(maxEmail.length, MAX_CONTACT_EMAIL_LENGTH)
  assert.equal(validateContactForm({ ...base, emailsText: maxEmail }).valid, true)
  const longEmail = `${'a'.repeat(MAX_CONTACT_EMAIL_LENGTH - emailSuffix.length + 1)}${emailSuffix}`
  assert.equal(validateContactForm({ ...base, emailsText: longEmail }).errors.emailsText, 'contacts.error.emailTooLong')

  const twentyPhones = Array.from({ length: MAX_CONTACT_PHONES }, (_, index) => `1380000${String(index).padStart(4, '0')}`).join('；')
  assert.equal(validateContactForm({ ...base, phonesText: twentyPhones }).valid, true)
  assert.equal(
    validateContactForm({ ...base, phonesText: `${twentyPhones}；13900000000` }).errors.phonesText,
    'contacts.error.phonesTooMany',
  )
  assert.equal(
    validateContactForm({ ...base, phonesText: '1'.repeat(MAX_CONTACT_PHONE_LENGTH + 1) }).errors.phonesText,
    'contacts.error.phoneTooLong',
  )
})

test('联系人未保存保护：dirty 判断、待确认状态与确认放弃流程', () => {
  const baseline = contactFormFromRecord(RECORD)
  assert.equal(isContactFormDirty(baseline, 'edit', RECORD), false)
  assert.equal(isContactFormDirty({ ...baseline, name: '改名' }, 'edit', RECORD), true)
  assert.equal(isContactFormDirty({ ...baseline, emailsText: 'a@example.com' }, 'edit', RECORD), true)
  // 冲突刷新后编辑基线变化、表单仍是本地内容，仍视为有未保存修改。
  assert.equal(isContactFormDirty(baseline, 'edit', { ...RECORD, name: '服务器改名' }), true)
  assert.equal(isContactFormDirty(emptyContactForm(), 'create', null), false)
  assert.equal(isContactFormDirty({ ...emptyContactForm(), note: '备注' }, 'create', null), true)
  assert.equal(isContactFormDirty({ ...emptyContactForm(), note: '备注' }, 'closed', null), false)
  assert.equal(contactFormsEqual(baseline, contactFormFromRecord(RECORD)), true)
  assert.equal(contactFormsEqual(baseline, { ...baseline, birthday: '2000-01-01' }), false)

  let state = initialContactsState()
  state = contactsReducer(state, { type: 'listLoaded', result: listResult([RECORD]), append: false })
  state = contactsReducer(state, { type: 'select', id: RECORD.id })
  state = contactsReducer(state, { type: 'detailLoaded', contact: RECORD })
  state = contactsReducer(state, { type: 'formField', field: 'name', value: '未保存改名' })

  const pending = contactsReducer(state, {
    type: 'discardRequest',
    pending: { kind: 'select', id: 'contact-2' },
  })
  assert.deepEqual(pending.pendingDiscard, { kind: 'select', id: 'contact-2' })
  assert.equal(pending.form.name, '未保存改名')
  assert.equal(pending.editorMode, 'edit')
  assert.equal(pending.selectedId, RECORD.id)

  // 等待确认期间直接执行会重置表单的动作不应生效。
  assert.equal(contactsReducer(pending, { type: 'select', id: 'contact-2' }), pending)
  assert.equal(contactsReducer(pending, { type: 'create' }), pending)
  assert.equal(contactsReducer(pending, { type: 'search', query: 'x' }), pending)
  assert.equal(contactsReducer(pending, { type: 'closeEditor' }), pending)

  // 继续编辑：清掉确认、保留表单。
  const kept = contactsReducer(pending, { type: 'discardCancel' })
  assert.equal(kept.pendingDiscard, null)
  assert.equal(kept.form.name, '未保存改名')

  // 确认放弃后再执行目标动作（组件先清 pending 再派发动作）。
  const afterDiscard = contactsReducer(kept, { type: 'create' })
  assert.equal(afterDiscard.editorMode, 'create')
  assert.deepEqual(afterDiscard.form, emptyContactForm())
  assert.equal(afterDiscard.pendingDiscard, null)

  // 保存中不进入放弃确认。
  const savingState = contactsReducer(state, { type: 'saveStart' })
  assert.equal(
    contactsReducer(savingState, { type: 'discardRequest', pending: { kind: 'close' } }),
    savingState,
  )
})

test('联系人冲突恢复：刷新详情更新 etag、保留本地表单、失败可重试、删除需重新确认', () => {
  let state = initialContactsState()
  state = contactsReducer(state, { type: 'listLoaded', result: listResult([RECORD]), append: false })
  state = contactsReducer(state, { type: 'select', id: RECORD.id })
  state = contactsReducer(state, { type: 'detailLoaded', contact: RECORD })
  state = contactsReducer(state, { type: 'formField', field: 'name', value: '本地改名' })
  state = contactsReducer(state, { type: 'formField', field: 'note', value: '本地备注' })
  state = contactsReducer(state, { type: 'saveStart' })
  assert.equal(state.saving, true)

  // 保存遇到 CONTACT_CONFLICT：进入刷新最新详情状态，保留本地表单与旧基线。
  state = contactsReducer(state, { type: 'conflictStart', kind: 'save' })
  assert.equal(state.saving, false)
  assert.equal(state.conflictRefreshing, true)
  assert.equal(state.conflictKind, 'save')
  assert.equal(state.editing, RECORD)
  assert.equal(state.form.name, '本地改名')
  assert.equal(state.form.note, '本地备注')

  // 详情刷新失败：显示错误、保留冲突来源供重试，表单不被覆盖。
  const failed = contactsReducer(state, { type: 'conflictFailed', message: '网络失败' })
  assert.equal(failed.conflictRefreshing, false)
  assert.equal(failed.conflictError, '网络失败')
  assert.equal(failed.conflictKind, 'save')
  assert.equal(failed.editing, RECORD)
  assert.equal(failed.form.name, '本地改名')
  assert.equal(failed.actionError, null)

  // 重试成功：etag/基线更新为最新版本，本地表单保留，提示已刷新可再次保存。
  const latest = {
    ...RECORD,
    etag: '"etag-2"',
    name: '服务器版本',
    note: '服务器备注',
    firstName: '服务端名',
    lastName: '服务端姓',
  }
  state = contactsReducer(failed, { type: 'conflictStart', kind: 'save' })
  state = contactsReducer(state, { type: 'conflictResolved', contact: latest, kind: 'save' })
  assert.equal(state.editing.etag, '"etag-2"')
  assert.equal(state.editing.name, '服务器版本')
  assert.equal(state.form.name, '本地改名')
  assert.equal(state.form.note, '本地备注')
  assert.equal(state.notice, 'contacts.notice.conflictRefreshed')
  assert.equal(state.conflictRefreshing, false)
  assert.equal(state.conflictKind, null)
  assert.equal(state.conflictError, null)
  assert.equal(state.actionError, null)
  assert.equal(isContactFormDirty(state.form, state.editorMode, state.editing), true)
  assert.equal(state.contacts[0].etag, '"etag-2"')
  const retriedUpdate = contactUpdateInputFromForm(state.form, state.editing)
  assert.equal(retriedUpdate.etag, '"etag-2"')
  assert.equal(retriedUpdate.id, RECORD.id)
  assert.equal(retriedUpdate.name, '本地改名')
  assert.equal(retriedUpdate.firstName, '服务端名', '冲突恢复后透传服务端最新 firstName')
  assert.equal(retriedUpdate.lastName, '服务端姓', '冲突恢复后透传服务端最新 lastName')

  // 删除冲突：回到未确认状态，更新基线后要求重新确认，再用新 etag 删除。
  let deleteState = contactsReducer(state, { type: 'deleteRequest' })
  deleteState = contactsReducer(deleteState, { type: 'deleteStart' })
  assert.equal(deleteState.deleting, true)
  deleteState = contactsReducer(deleteState, { type: 'conflictStart', kind: 'delete' })
  assert.equal(deleteState.deleting, false)
  assert.equal(deleteState.confirmDelete, false)
  assert.equal(deleteState.conflictRefreshing, true)
  assert.equal(deleteState.form.name, '本地改名')

  const latest2 = { ...latest, etag: '"etag-3"', name: '再次更新' }
  deleteState = contactsReducer(deleteState, { type: 'conflictResolved', contact: latest2, kind: 'delete' })
  assert.equal(deleteState.editing.etag, '"etag-3"')
  assert.equal(deleteState.editing.name, '再次更新')
  assert.equal(deleteState.form.name, '本地改名')
  assert.equal(deleteState.confirmDelete, false)
  assert.equal(deleteState.notice, 'contacts.notice.deleteConflictRefreshed')
  assert.equal(deleteState.conflictKind, null)
  assert.equal(contactsReducer(deleteState, { type: 'deleteStart' }).deleting, false)
  deleteState = contactsReducer(deleteState, { type: 'deleteRequest' })
  assert.equal(deleteState.confirmDelete, true)
  assert.deepEqual(
    contactDeleteInputFromRecord(deleteState.editing),
    { id: RECORD.id, etag: '"etag-3"' },
  )
})

test('联系人 P3 回归：全局删除提示、焦点归还、详情失败退出、loadingMore 禁用一致、maxLength 与冲突恢复入口', () => {
  const contactsView = readFileSync(join(CLIENT_DIR, 'Contacts.tsx'), 'utf8')
  const panel = readFileSync(join(CLIENT_DIR, 'Panel.tsx'), 'utf8')
  const contactsCss = readFileSync(join(CLIENT_DIR, 'Contacts.module.css'), 'utf8')

  // 删除成功提示在列表/详情区之上的全局位置渲染，关闭编辑器后仍可见。
  assert.ok(contactsView.includes("css['noticeWrap']"))
  assert.equal((contactsView.match(/state\.notice !== null/g) ?? []).length, 1)
  assert.ok(contactsCss.includes('.noticeWrap'))

  // 取消删除确认后焦点归还给删除按钮。
  assert.ok(contactsView.includes('buttonRef={deleteButtonRef}'))
  assert.match(contactsView, /deleteButtonRef\.current\?\.focus\(\)/)

  // 详情加载失败可关闭回无选中状态。
  assert.match(contactsView, /css\['detailErrorActions'\][\s\S]{0,200}closeEditor/)

  // loadingMore / listLoading 统一禁用搜索输入、清空、搜索与刷新。
  assert.ok(contactsView.includes('const listBlocked = state.listLoading || state.loadingMore'))
  assert.match(contactsView, /disabled=\{interactionLocked \|\| listBlocked\}/)

  // 激活视图不再抢标题/姓名焦点：所有主动聚焦都由显式操作触发，且 effect 不依赖 active。
  assert.ok(!/if \(!active\) return\s+headingRef\.current\?\.focus\(\)/.test(contactsView))
  assert.ok(!/\[active, state\.editorMode/.test(contactsView))
  assert.ok(contactsView.includes('activeRef'))
  assert.ok(contactsView.includes('keepEditingRef'))
  assert.ok(contactsView.includes('contacts.unsavedConfirm'))
  assert.ok(contactsView.includes('contacts.discard'))
  assert.ok(contactsView.includes('contacts.keepEditing'))

  // 冲突恢复：识别 CONTACT_CONFLICT，保存/删除都重新获取详情并保留本地表单。
  assert.equal((contactsView.match(/caught\.code === 'CONTACT_CONFLICT'/g) ?? []).length, 2)
  assert.ok(contactsView.includes("recoverConflict('save'"))
  assert.ok(contactsView.includes("recoverConflict('delete'"))
  assert.ok(contactsView.includes('contacts.notice.conflictRefreshing'))
  assert.ok(contactsView.includes('contacts.notice.conflictRefreshed'))
  assert.ok(contactsView.includes('contacts.notice.deleteConflictRefreshed'))
  assert.ok(contactsView.includes('contacts.conflictRetry'))

  // 字段 maxLength 与服务端上限常量绑定。
  for (const constant of [
    'MAX_CONTACT_NAME_LENGTH',
    'MAX_CONTACT_COMPANY_LENGTH',
    'MAX_CONTACT_TITLE_LENGTH',
    'MAX_CONTACT_BIRTHDAY_LENGTH',
    'MAX_CONTACT_NOTE_LENGTH',
  ]) {
    assert.ok(contactsView.includes(`maxLength={${constant}}`), `应使用 ${constant} 作为 maxLength`)
  }

  // 未配置账户（无 tab）时不输出 tabpanel / aria-labelledby 语义。
  assert.ok(panel.includes('const showViewTabs = accountReady && configured'))
  assert.equal((panel.match(/role=\{showViewTabs \? 'tabpanel' : undefined\}/g) ?? []).length, 2)
  assert.ok(panel.includes("aria-labelledby={showViewTabs ? 'dsh-email-mail-tab' : undefined}"))
  assert.ok(panel.includes("aria-labelledby={showViewTabs ? 'dsh-email-contacts-tab' : undefined}"))
})

test('联系人详情只保留姓名：不再渲染名 / 姓输入，已有 firstName/lastName 保存时原样透传', () => {
  const contactsView = readFileSync(join(CLIENT_DIR, 'Contacts.tsx'), 'utf8')
  const contactsViewCode = contactsView
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')

  // 详情 / 新建表单只保留姓名输入，名 / 姓字段的输入框、标签、错误与 maxLength 全部移除。
  assert.ok(contactsView.includes('htmlFor="dsh-email-contact-name"'))
  assert.ok(contactsView.includes('id="dsh-email-contact-name"'))
  assert.equal((contactsView.match(/dsh-email-contact-name/g) ?? []).length, 2)
  assert.ok(contactsView.includes('maxLength={MAX_CONTACT_NAME_LENGTH}'))
  assert.ok(!contactsViewCode.includes('firstName'), '视图不再引用 firstName')
  assert.ok(!contactsViewCode.includes('lastName'), '视图不再引用 lastName')
  assert.ok(!contactsView.includes('dsh-email-contact-first'))
  assert.ok(!contactsView.includes('dsh-email-contact-last'))
  assert.ok(!contactsView.includes('autoComplete="given-name"'))
  assert.ok(!contactsView.includes('autoComplete="family-name"'))
  assert.ok(!contactsView.includes("contacts.field.firstName"))
  assert.ok(!contactsView.includes("contacts.field.lastName"))
  assert.ok(!contactsView.includes('contacts.error.firstNameTooLong'))
  assert.ok(!contactsView.includes('contacts.error.lastNameTooLong'))

  // 表单模型与新建请求只包含可见字段；名 / 姓不再是表单字段。
  assert.deepEqual(Reflect.ownKeys(emptyContactForm()).sort(), [
    'birthday', 'company', 'emailsText', 'name', 'note', 'phonesText', 'title',
  ])
  const form = contactFormFromRecord(RECORD)
  assert.equal('firstName' in form, false)
  assert.equal('lastName' in form, false)
  const created = contactInputFromForm({ ...emptyContactForm(), name: ' 新联系人 ' })
  assert.deepEqual(created, {
    name: '新联系人',
    emails: [],
    phones: [],
    company: '',
    title: '',
    note: '',
    birthday: '',
  })
  assert.equal('firstName' in created, false)
  assert.equal('lastName' in created, false)

  // 已有记录带 firstName / lastName：编辑保存时原样透传（含首尾空白也不 trim / 不清空）。
  const legacy = { ...RECORD, firstName: ' 三 ', lastName: ' 张 ' }
  const update = contactUpdateInputFromForm(form, legacy)
  assert.equal(update.id, RECORD.id)
  assert.equal(update.etag, RECORD.etag)
  assert.equal(update.firstName, ' 三 ')
  assert.equal(update.lastName, ' 张 ')
  assert.equal(update.name, '张三')
  // 仅修改可见字段时，脏检查与更新请求构造不回归。
  assert.equal(isContactFormDirty(form, 'edit', legacy), false)
  assert.equal(isContactFormDirty({ ...form, name: '新姓名' }, 'edit', legacy), true)
  const renamed = contactUpdateInputFromForm({ ...form, name: '新姓名' }, legacy)
  assert.equal(renamed.name, '新姓名')
  assert.equal(renamed.firstName, ' 三 ')
  assert.equal(renamed.lastName, ' 张 ')
})

test('locale：联系人词条在 ZH / EN 都存在且非空，占位符可填充', () => {
  assert.deepEqual(Object.keys(ZH).sort(), Object.keys(EN).sort())
  const keys = [
    'panel.viewMail', 'panel.viewContacts', 'panel.views',
    'contacts.title', 'contacts.subtitle', 'contacts.new', 'contacts.newTitle', 'contacts.editTitle',
    'contacts.listLabel', 'contacts.detailLabel', 'contacts.search', 'contacts.searchLabel',
    'contacts.searchPlaceholder', 'contacts.searchClear', 'contacts.loading', 'contacts.loadingDetail',
    'contacts.loadError', 'contacts.detailError', 'contacts.empty', 'contacts.emptyHint',
    'contacts.emptySearch', 'contacts.noSelection', 'contacts.noSelectionHint', 'contacts.count',
    'contacts.loadMore', 'contacts.field.name', 'contacts.field.firstName', 'contacts.field.lastName',
    'contacts.field.emails', 'contacts.field.emailsHint', 'contacts.field.phones',
    'contacts.field.phonesHint', 'contacts.field.company', 'contacts.field.title',
    'contacts.field.birthday', 'contacts.field.birthdayHint', 'contacts.field.note',
    'contacts.save', 'contacts.saving', 'contacts.delete', 'contacts.deleteConfirmTitle',
    'contacts.deleteConfirm', 'contacts.deleteConfirmAction', 'contacts.deleting',
    'contacts.notice.created', 'contacts.notice.saved', 'contacts.notice.deleted',
    'contacts.error.nameRequired', 'contacts.error.emailInvalid',
    'contacts.error.nameTooLong', 'contacts.error.firstNameTooLong', 'contacts.error.lastNameTooLong',
    'contacts.error.companyTooLong', 'contacts.error.titleTooLong', 'contacts.error.birthdayTooLong',
    'contacts.error.noteTooLong', 'contacts.error.emailsTooMany', 'contacts.error.emailTooLong',
    'contacts.error.phonesTooMany', 'contacts.error.phoneTooLong',
    'contacts.unsavedConfirm', 'contacts.discard', 'contacts.keepEditing',
    'contacts.notice.conflictRefreshing', 'contacts.notice.conflictRefreshed',
    'contacts.notice.deleteConflictRefreshed', 'contacts.conflictRetry',
    'error.contactsUnavailable', 'error.contactNotFound', 'error.contactConflict',
    'error.notConfigured', 'error.invalidInput',
  ]
  for (const key of keys) {
    assert.equal(typeof ZH[key], 'string', `缺少中文词条：${key}`)
    assert.equal(typeof EN[key], 'string', `缺少英文词条：${key}`)
    assert.notEqual(ZH[key], '', `中文词条为空：${key}`)
    assert.notEqual(EN[key], '', `英文词条为空：${key}`)
  }
  assert.equal(fill(ZH['contacts.emptySearch'], { query: 'abc' }), '没有匹配“abc”的联系人')
  assert.equal(fill(EN['contacts.count'], { shown: '2', total: '5' }), 'Showing 2 of 5 contacts')
  assert.equal(fill(ZH['contacts.deleteConfirm'], { name: '张三' }), '确定删除联系人“张三”吗？此操作不可撤销。')
})

test('Panel 集成：独立 panelView 保留邮件侧挂载、SSE 订阅不随视图重建、无原生弹窗', () => {
  const panel = readFileSync(join(CLIENT_DIR, 'Panel.tsx'), 'utf8')
  const contactsView = readFileSync(join(CLIENT_DIR, 'Contacts.tsx'), 'utf8')
  const contactsLogic = readFileSync(join(CLIENT_DIR, 'contacts.ts'), 'utf8')

  // 独立 panelView 状态，不改动 screen 联合类型。
  assert.match(panel, /const \[panelView, setPanelView\] = useState<'mail' \| 'contacts'>\('mail'\)/)
  assert.match(panel, /const showContacts = configured && panelView === 'contacts'/)

  // 邮件侧始终挂载，通过 hidden / data-hidden 切换，不卸载 Composer / AccountSettings。
  assert.match(
    panel,
    /id="dsh-email-mail-panel"[\s\S]{0,220}data-hidden=\{showContacts\}[\s\S]{0,120}hidden=\{showContacts\}/,
  )
  assert.match(
    panel,
    /id="dsh-email-contacts-panel"[\s\S]{0,220}data-hidden=\{!showContacts\}[\s\S]{0,120}hidden=\{!showContacts\}/,
  )
  assert.match(
    panel,
    /<ContactsView key=\{account\.address\} accountAddress=\{account\.address\} active=\{showContacts\} \/>/,
  )
  assert.ok(panel.includes('data-hidden'), '隐藏视图使用 data-hidden 样式，不替换屏外内容')

  // SSE 订阅 effect 仍然只依赖 configured，且不提到 panelView。
  const sseEffect = /return subscribeMailEvents\(\(event\) => \{ inboxRefreshRef\.current\(event\) \}\)\s*\}, \[([^\]]*)\]\)/.exec(panel)
  assert.ok(sseEffect !== null, '应能定位 SSE 订阅 effect')
  assert.equal(sseEffect[1].trim(), 'configured')
  assert.ok(!sseEffect[0].includes('panelView'))

  // 账户未配置时回退邮件视图的效果存在。
  assert.match(panel, /if \(!configured && panelView !== 'mail'\) setPanelView\('mail'\)/)

  // 删除使用内联确认（可访问的分组），不使用 window.confirm / alert，也不直接 fetch。
  assert.ok(!/window\.confirm|window\.alert|\bconfirm\s*\(/.test(contactsView), '不得使用原生确认弹窗')
  assert.ok(!/\bfetch\s*\(/.test(contactsView), 'Contacts.tsx 应经 api.ts 发请求')
  assert.ok(contactsView.includes('role="group"'), '删除确认应为内联可访问分组')
  assert.ok(contactsView.includes("aria-label={t('contacts.deleteConfirmTitle')}"))
  assert.ok(contactsView.includes('htmlFor="dsh-email-contact-name"'), '表单 label 应通过 htmlFor 关联输入')
  assert.ok(contactsView.includes('nameInputRef.current?.focus()'), '编辑器打开后应管理焦点')
  assert.ok(!/[\u4e00-\u9fff]/.test(
    contactsLogic.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1'),
  ), '纯逻辑模块不应硬编码中文文案')
  assert.ok(!/[\u4e00-\u9fff]/.test(
    contactsView.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1'),
  ), '视图模块不应硬编码中文文案')
})
