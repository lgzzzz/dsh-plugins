/**
 * task-7 通讯录显式缓存并后台刷新：
 * 覆盖 contact-cache 的快照读写 / 按账户隔离 / 失效清理 / 状态还原（不恢复未保存表单与瞬时状态），
 * contactsReducer 的后台刷新状态机，以及 ContactsView / Panel / locale 的静态契约
 * （同步还原、后台刷新、轻量提示、失败保留缓存与重试、首次无缓存 Loading、不落盘）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  clearContactsCache,
  contactsCacheKey,
  contactsCacheSnapshotFromState,
  contactsStateFromCache,
  readContactsCache,
  saveContactsCache,
} from '../src/client/contact-cache.ts'
import {
  contactFormFromRecord,
  contactUpdateInputFromForm,
  contactsReducer,
  emptyContactForm,
  initialContactsState,
  isContactFormDirty,
} from '../src/client/contacts.ts'
import { dictionaries } from '../src/client/locale.ts'

const CLIENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client')
const ZH = dictionaries().zh
const EN = dictionaries().en
const HAS_CJK = /[\u3400-\u9fff\uf900-\ufaff]/

function readClient(name) {
  return readFileSync(join(CLIENT_DIR, name), 'utf8')
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

const RECORD = {
  id: 'contact-1',
  name: '张三',
  firstName: '三',
  lastName: '张',
  emails: ['zhangsan@example.com'],
  phones: ['13800000000'],
  company: '示例公司',
  title: '工程师',
  note: '备注',
  birthday: '1990-01-01',
  etag: '"etag-1"',
}

const SECOND = { ...RECORD, id: 'contact-2', name: '李四', etag: '"etag-2"' }

function listResult(contacts, overrides = {}) {
  return {
    contacts,
    total: contacts.length,
    offset: 0,
    limit: 100,
    hasMore: false,
    ...overrides,
  }
}

function loadState(contacts = [RECORD], overrides = {}) {
  let state = initialContactsState()
  state = contactsReducer(state, { type: 'refresh' })
  return contactsReducer(state, {
    type: 'listLoaded',
    result: listResult(contacts, overrides),
    append: false,
  })
}

function snapshot(overrides = {}) {
  return {
    contacts: [RECORD, SECOND],
    total: 2,
    offset: 2,
    limit: 100,
    hasMore: false,
    loaded: true,
    queryInput: '张三',
    appliedQuery: '张三',
    selectedId: RECORD.id,
    detail: RECORD,
    ...overrides,
  }
}

test('contact-cache：快照读写往返、按邮箱账户隔离且地址归一化', () => {
  clearContactsCache()
  assert.equal(readContactsCache('user@qq.com'), null)

  const a = snapshot()
  const b = snapshot({
    contacts: [RECORD],
    total: 1,
    offset: 1,
    queryInput: '',
    appliedQuery: '',
    selectedId: null,
    detail: null,
  })
  saveContactsCache('user@qq.com', a)
  assert.deepEqual(readContactsCache(' USER@QQ.COM '), a)
  assert.equal(readContactsCache('other@qq.com'), null)

  saveContactsCache('other@qq.com', b)
  assert.deepEqual(readContactsCache('user@qq.com'), a)
  assert.deepEqual(readContactsCache('other@qq.com'), b)

  // 防御性拷贝：改写读出的快照或原始入参都不会污染缓存内部存储。
  const copy = readContactsCache('user@qq.com')
  copy.contacts[0].name = '被改写'
  copy.contacts[0].emails.push('evil@example.com')
  copy.detail.name = '被改写'
  assert.deepEqual(readContactsCache('user@qq.com'), a)
  a.contacts[1].name = '入参被改写'
  assert.equal(readContactsCache('user@qq.com').contacts[1].name, '李四')

  // 空地址不缓存；缓存键归一化去空白并转小写。
  saveContactsCache('   ', snapshot())
  assert.equal(readContactsCache(''), null)
  assert.equal(contactsCacheKey('  User@QQ.COM '), 'user@qq.com')

  // 按单个账户清理；省略地址清空全部账户（账户切换 / 清除 / 重置时使用）。
  clearContactsCache('USER@qq.com')
  assert.equal(readContactsCache('user@qq.com'), null)
  assert.deepEqual(readContactsCache('other@qq.com'), b)
  clearContactsCache()
  assert.equal(readContactsCache('other@qq.com'), null)
})

test('contact-cache：未加载快照不缓存并清掉旧值；无缓存还原空初始态（首次进入仍 Loading）', () => {
  clearContactsCache()
  saveContactsCache('user@qq.com', snapshot())
  saveContactsCache('user@qq.com', snapshot({ loaded: false }))
  assert.equal(readContactsCache('user@qq.com'), null, '未加载过不写入缓存，并清掉同地址旧缓存')

  assert.deepEqual(contactsStateFromCache(null), initialContactsState())
  assert.deepEqual(contactsStateFromCache(snapshot({ loaded: false })), initialContactsState())

  const empty = contactsStateFromCache(null)
  assert.equal(empty.loaded, false)
  assert.equal(empty.listLoading, false)
  assert.equal(empty.listRefreshing, false)
  assert.deepEqual(empty.contacts, [])
  assert.equal(empty.editorMode, 'closed')
  assert.equal(empty.selectedId, null)
})

test('contact-cache：状态提取只保留列表 / 查询 / 已加载详情基线，还原不恢复未保存表单与瞬时状态', () => {
  let state = initialContactsState()
  state = contactsReducer(state, { type: 'queryInput', value: '张三' })
  state = contactsReducer(state, { type: 'search', query: ' 张三 ' })
  state = contactsReducer(state, {
    type: 'listLoaded',
    result: listResult([RECORD], { total: 5, offset: 0, limit: 100, hasMore: true }),
    append: false,
  })
  state = contactsReducer(state, { type: 'select', id: RECORD.id })
  state = contactsReducer(state, { type: 'detailLoaded', contact: RECORD })
  state = contactsReducer(state, { type: 'formField', field: 'name', value: '未保存改名' })
  state = contactsReducer(state, { type: 'deleteRequest' })
  assert.equal(state.confirmDelete, true)
  assert.equal(state.form.name, '未保存改名')

  const snap = contactsCacheSnapshotFromState(state)
  assert.deepEqual(Object.keys(snap).sort(), [
    'appliedQuery',
    'contacts',
    'detail',
    'hasMore',
    'limit',
    'loaded',
    'offset',
    'queryInput',
    'selectedId',
    'total',
  ])
  assert.equal(snap.appliedQuery, '张三')
  assert.equal(snap.queryInput, '张三')
  assert.equal(snap.loaded, true)
  assert.equal(snap.total, 5)
  assert.equal(snap.hasMore, true)
  assert.equal(snap.selectedId, RECORD.id)
  assert.deepEqual(snap.detail, RECORD, '详情只保存已加载基线，不保存未保存的表单编辑')

  // 还原：列表 / 查询 / 选中详情保留；表单由详情基线重新生成（未保存改名被丢弃）；
  // 删除确认、加载中、刷新标记与错误全部回到初始值。
  const restored = contactsStateFromCache(snap)
  assert.equal(restored.loaded, true)
  assert.equal(restored.queryInput, '张三')
  assert.equal(restored.appliedQuery, '张三')
  assert.equal(restored.total, 5)
  assert.equal(restored.hasMore, true)
  assert.deepEqual(restored.contacts, [RECORD])
  assert.equal(restored.selectedId, RECORD.id)
  assert.equal(restored.editorMode, 'edit')
  assert.deepEqual(restored.editing, RECORD)
  assert.deepEqual(restored.form, contactFormFromRecord(RECORD))
  assert.equal(restored.form.name, RECORD.name)
  assert.equal(isContactFormDirty(restored.form, restored.editorMode, restored.editing), false)
  assert.equal(restored.confirmDelete, false)
  assert.equal(restored.pendingDiscard, null)
  assert.equal(restored.listLoading, false)
  assert.equal(restored.listRefreshing, false)
  assert.equal(restored.loadingMore, false)
  assert.equal(restored.listError, null)
  assert.equal(restored.actionError, null)
  assert.equal(restored.notice, null)
  assert.deepEqual(restored.formErrors, {})

  // 未保存放弃确认、错误与后台刷新瞬时标记都不进入快照。
  const pending = contactsReducer(state, {
    type: 'discardRequest',
    pending: { kind: 'close' },
  })
  const pendingSnap = contactsCacheSnapshotFromState(pending)
  assert.equal('pendingDiscard' in pendingSnap, false)
  assert.equal(contactsStateFromCache(pendingSnap).pendingDiscard, null)

  const failed = contactsReducer(restored, { type: 'listFailed', message: '网络失败', append: false })
  assert.equal(failed.listError, '网络失败')
  const failedSnap = contactsCacheSnapshotFromState(failed)
  assert.equal('listError' in failedSnap, false)
  assert.equal(contactsStateFromCache(failedSnap).listError, null)

  const background = contactsReducer(restored, { type: 'backgroundRefresh' })
  const backgroundSnap = contactsCacheSnapshotFromState(background)
  assert.equal(contactsStateFromCache(backgroundSnap).listRefreshing, false)

  // 只选中但详情尚未加载完成时，不还原半加载的选中 / 编辑器状态。
  const selecting = contactsReducer(loadState([RECORD]), { type: 'select', id: RECORD.id })
  const selectingSnap = contactsCacheSnapshotFromState(selecting)
  assert.equal(selectingSnap.selectedId, null)
  assert.equal(selectingSnap.detail, null)
  const restoredSelecting = contactsStateFromCache(selectingSnap)
  assert.equal(restoredSelecting.selectedId, null)
  assert.equal(restoredSelecting.editorMode, 'closed')
  assert.equal(restoredSelecting.editing, null)
  assert.deepEqual(restoredSelecting.form, emptyContactForm())
})

test('contactsReducer：后台刷新保留列表与编辑状态，返回后显式更新界面，失败保留缓存与重试', () => {
  let state = loadState([RECORD, SECOND], { total: 3, hasMore: true })
  state = contactsReducer(state, { type: 'select', id: RECORD.id })
  state = contactsReducer(state, { type: 'detailLoaded', contact: RECORD })
  state = contactsReducer(state, { type: 'formField', field: 'note', value: '未保存备注' })

  const refreshing = contactsReducer(state, { type: 'backgroundRefresh' })
  assert.equal(refreshing.listRefreshing, true)
  assert.equal(refreshing.listLoading, false)
  assert.deepEqual(refreshing.contacts.map(contact => contact.id), ['contact-1', 'contact-2'])
  assert.equal(refreshing.selectedId, RECORD.id)
  assert.equal(refreshing.editorMode, 'edit')
  assert.deepEqual(refreshing.editing, RECORD)
  assert.equal(refreshing.form.note, '未保存备注')
  assert.equal(refreshing.confirmDelete, false)

  // 后台刷新期间不进入加载更多；用户发起新搜索会清掉后台刷新标记并重置列表（旧响应由组件 seq 丢弃）。
  assert.equal(contactsReducer(refreshing, { type: 'loadMore' }).loadingMore, false)
  const searched = contactsReducer(refreshing, { type: 'search', query: '新词' })
  assert.equal(searched.listRefreshing, false)
  assert.equal(searched.listLoading, true)
  assert.equal(searched.appliedQuery, '新词')
  assert.deepEqual(searched.contacts, [])
  assert.equal(searched.selectedId, null)

  // 后台刷新结果显式更新界面：新增 / 字段变化 / 已删除联系人以返回结果替换列表，同时保留当前编辑。
  const fresh = [
    { ...RECORD, name: '张三（服务端改名）' },
    { ...RECORD, id: 'contact-3', name: '王五' },
  ]
  const loaded = contactsReducer(refreshing, {
    type: 'listLoaded',
    result: listResult(fresh, { total: 2, offset: 0, limit: 100, hasMore: false }),
    append: false,
  })
  assert.deepEqual(loaded.contacts.map(contact => contact.name), ['张三（服务端改名）', '王五'])
  assert.equal(loaded.total, 2)
  assert.equal(loaded.hasMore, false)
  assert.equal(loaded.listRefreshing, false)
  assert.equal(loaded.listLoading, false)
  assert.equal(loaded.selectedId, RECORD.id)
  assert.equal(loaded.form.note, '未保存备注')
  assert.equal(loaded.listError, null)

  // 后台刷新失败：保留缓存列表与编辑状态，只挂错误；刷新标记复位。
  const failed = contactsReducer(refreshing, {
    type: 'listFailed',
    message: '刷新失败',
    append: false,
  })
  assert.deepEqual(failed.contacts.map(contact => contact.id), ['contact-1', 'contact-2'])
  assert.equal(failed.total, 3)
  assert.equal(failed.listError, '刷新失败')
  assert.equal(failed.listRefreshing, false)
  assert.equal(failed.listLoading, false)
  assert.equal(failed.selectedId, RECORD.id)
  assert.equal(failed.form.note, '未保存备注')

  // 失败后仍能提取缓存快照（列表保留）；重试走普通 refresh，清错误并保留在屏列表。
  const cached = contactsCacheSnapshotFromState(failed)
  assert.deepEqual(cached.contacts.map(contact => contact.id), ['contact-1', 'contact-2'])
  assert.equal('listError' in cached, false)
  const retried = contactsReducer(failed, { type: 'refresh' })
  assert.equal(retried.listLoading, true)
  assert.equal(retried.listRefreshing, false)
  assert.equal(retried.listError, null)
  assert.deepEqual(retried.contacts.map(contact => contact.id), ['contact-1', 'contact-2'])
})

test('contact-cache：还原缓存后展示旧列表与详情，后台刷新返回后显式更新且不丢编辑', () => {
  clearContactsCache()
  let state = initialContactsState()
  state = contactsReducer(state, { type: 'queryInput', value: '张' })
  state = contactsReducer(state, { type: 'search', query: '张' })
  state = contactsReducer(state, {
    type: 'listLoaded',
    result: listResult([RECORD], { total: 1, offset: 0, limit: 100, hasMore: false }),
    append: false,
  })
  state = contactsReducer(state, { type: 'select', id: RECORD.id })
  state = contactsReducer(state, { type: 'detailLoaded', contact: RECORD })
  saveContactsCache('user@qq.com', contactsCacheSnapshotFromState(state))

  // 模拟重新进入通讯录：新组件挂载时从缓存同步还原，首帧即可显示列表和详情，不进入刷新 / 加载态。
  const restored = contactsStateFromCache(readContactsCache('user@qq.com'))
  assert.equal(restored.loaded, true)
  assert.equal(restored.listLoading, false)
  assert.equal(restored.listRefreshing, false)
  assert.deepEqual(restored.contacts.map(contact => contact.id), ['contact-1'])
  assert.equal(restored.appliedQuery, '张')
  assert.equal(restored.queryInput, '张')
  assert.equal(restored.selectedId, RECORD.id)
  assert.equal(restored.editorMode, 'edit')
  assert.deepEqual(restored.form, contactFormFromRecord(RECORD))
  assert.equal('firstName' in restored.form, false)
  assert.equal('lastName' in restored.form, false)
  assert.equal(restored.editing.firstName, RECORD.firstName, '缓存保留详情里的原 firstName')
  assert.equal(restored.editing.lastName, RECORD.lastName, '缓存保留详情里的原 lastName')
  const restoredUpdate = contactUpdateInputFromForm(restored.form, restored.editing)
  assert.equal(restoredUpdate.firstName, RECORD.firstName, '缓存还原后保存仍透传原 firstName')
  assert.equal(restoredUpdate.lastName, RECORD.lastName, '缓存还原后保存仍透传原 lastName')

  // 首次激活后台刷新：列表仍在，只挂刷新标记，沿用缓存的已应用查询。
  const background = contactsReducer(restored, { type: 'backgroundRefresh' })
  assert.equal(background.listRefreshing, true)
  assert.equal(background.listLoading, false)
  assert.deepEqual(background.contacts.map(contact => contact.id), ['contact-1'])
  assert.equal(background.appliedQuery, '张')

  // 后台返回新数据：新增 / 字段变更都反映到列表；当前选中详情保持。
  const updated = [
    { ...RECORD, name: '张三（新）' },
    { ...RECORD, id: 'contact-new', name: '新联系人' },
  ]
  const after = contactsReducer(background, {
    type: 'listLoaded',
    result: listResult(updated, { total: 2, offset: 0, limit: 100, hasMore: false }),
    append: false,
  })
  assert.deepEqual(after.contacts.map(contact => contact.id), ['contact-1', 'contact-new'])
  assert.equal(after.contacts[0].name, '张三（新）')
  assert.equal(after.total, 2)
  assert.equal(after.listRefreshing, false)
  assert.equal(after.selectedId, RECORD.id)
  assert.deepEqual(after.form, contactFormFromRecord(RECORD))
  assert.equal(contactUpdateInputFromForm(after.form, after.editing).firstName, RECORD.firstName)
  assert.equal(contactUpdateInputFromForm(after.form, after.editing).lastName, RECORD.lastName)
  assert.equal(isContactFormDirty(after.form, after.editorMode, after.editing), false)
})

test('静态契约：ContactsView 同步还原缓存并后台刷新，不落盘，保留首次 Loading 与失败重试', () => {
  const contactsView = readClient('Contacts.tsx')
  const contactsViewCode = stripComments(contactsView)
  const cacheModule = readClient('contact-cache.ts')
  const cacheCode = stripComments(cacheModule)
  const panel = readClient('Panel.tsx')
  const contactsCss = readClient('Contacts.module.css')
  const locale = readClient('locale.ts')

  // 纯内存、不落盘：新缓存模块与通讯录视图都不使用浏览器持久化存储，也不直接发网络请求。
  for (const [name, code] of [['contact-cache.ts', cacheCode], ['Contacts.tsx', contactsViewCode]]) {
    for (const forbidden of ['localStorage', 'sessionStorage', 'indexedDB', 'document.cookie']) {
      assert.ok(!code.includes(forbidden), `${name} 不应使用 ${forbidden} 持久化联系人数据`)
    }
    assert.ok(!/\bfetch\s*\(/.test(code), `${name} 不应直接 fetch（应经 api.ts）`)
    assert.ok(!HAS_CJK.test(code), `${name} 的代码与字符串不应硬编码中文文案`)
  }
  assert.ok(cacheModule.includes('new Map'), '缓存按账户存于模块内存 Map，不落盘')
  assert.ok(!/from ['"]react/.test(cacheModule), '缓存模块应是纯逻辑，不依赖 React / DOM')

  // 同步还原：挂载时从本账户缓存读取快照并用 contactsStateFromCache 初始化 reducer，首帧即可显示。
  assert.ok(contactsView.includes('accountAddress?: string'), 'ContactsView 接收可选账户地址用于按账户隔离缓存')
  assert.ok(
    contactsView.includes('const [restored] = useState<ContactsCacheSnapshot | null>(() => ('),
    '挂载时同步读取缓存快照',
  )
  assert.ok(contactsView.includes('readContactsCache(accountAddress)'), '按当前账户地址读取缓存')
  assert.ok(
    contactsView.includes('useReducer(contactsReducer, undefined, () => contactsStateFromCache(restored))'),
    '用缓存快照初始化 reducer，避免重新进入时先空列表 / 整块 Loading',
  )

  // 首次激活：命中已加载缓存则后台刷新当前查询第一页（保留列表）；无缓存仍走原有整块 Loading 加载第一页。
  assert.match(
    contactsView,
    /if \(restored === null \|\| !restored\.loaded\) \{\s*dispatch\(\{ type: 'refresh' \}\)\s*void fetchList\('', 0, false\)\s*return\s*\}/,
    '无缓存时保持原有 refresh + 加载第一页流程',
  )
  assert.ok(
    contactsView.includes("dispatch({ type: 'backgroundRefresh' })"),
    '命中缓存时用后台刷新动作，不清空列表',
  )
  assert.ok(
    contactsView.includes('void fetchList(restored.appliedQuery, 0, false, true)'),
    '后台刷新沿用缓存的已应用查询，并标记为后台请求',
  )

  // 状态稳定后写入缓存；加载中与失败的空列表不作为缓存覆盖旧值。
  assert.ok(
    contactsView.includes('saveContactsCache(accountAddress, contactsCacheSnapshotFromState(state))'),
    '界面状态变化后同步更新会话缓存',
  )
  assert.ok(
    contactsView.includes('if (!state.loaded || state.listLoading) return'),
    '只在加载稳定后写入缓存',
  )
  assert.ok(
    contactsView.includes('if (state.contacts.length === 0 && state.listError !== null) return'),
    '空列表的失败结果不覆盖已有缓存',
  )

  // 首次无缓存 Loading 与失败 Banner / 重试保持原样。
  assert.ok(
    contactsView.includes("state.listError === null && (!state.loaded || (state.listLoading && state.contacts.length === 0)) ? ("),
    '无缓存首次进入仍显示整块 Loading',
  )
  assert.ok(contactsView.includes("<Loading label={t('contacts.loading')} />"))
  assert.ok(contactsView.includes('state.listError !== null && state.contacts.length > 0 ? ('))
  assert.ok(contactsView.includes("<Banner severity=\"error\">"))
  assert.ok(contactsView.includes("t('common.retry')"))
  assert.ok(contactsView.includes('onClick={handleRefresh}'))

  // 后台刷新期间：列表与搜索/编辑保持可用（listBlocked 只含前台 listLoading / loadingMore），
  // 用户新搜索可直接替代后台请求，旧响应按现有 seq 机制丢弃。
  assert.ok(contactsView.includes('const listBlocked = state.listLoading || state.loadingMore'))
  assert.ok(contactsView.includes('disabled={interactionLocked || listBlocked}'), '搜索输入只在整块加载 / 加载更多时禁用')
  assert.ok(contactsView.includes('const listBackgroundRef = useRef(false)'))
  assert.match(
    contactsView,
    /const handleSearch = \(\): void => \{\s*if \(interactionLocked \|\| \(listBusyRef\.current && !listBackgroundRef\.current\)\) return/,
    '后台刷新期间允许用户发起新搜索替代旧请求',
  )
  assert.ok(contactsView.includes('const seq = ++listSeq.current'))
  assert.ok(contactsView.includes('if (listSeq.current !== seq) return'))
  assert.ok(contactsView.includes('listBackgroundRef.current = background'))
  assert.ok(contactsView.includes('listBackgroundRef.current = false'))

  // 轻量刷新状态：已有列表时显示 status/live region 文案与刷新按钮 loading，不遮挡列表。
  assert.ok(
    contactsView.includes('(state.listRefreshing || state.listLoading) && state.contacts.length > 0'),
    '仅在已有列表在屏时显示轻量刷新提示',
  )
  assert.ok(
    contactsView.includes('<span className={css[\'refreshStatus\']} role="status" aria-live="polite">'),
    '刷新提示以 status / live region 播报',
  )
  assert.ok(contactsView.includes("t('contacts.refreshing')"))
  assert.ok(contactsCss.includes('.refreshStatus'), 'Contacts.module.css 提供轻量刷新状态样式')
  assert.ok(contactsView.includes('loading={state.listLoading || state.listRefreshing}'))
  assert.ok(
    (contactsView.match(/disabled=\{listBlocked \|\| state\.listRefreshing \|\| interactionLocked\}/g) ?? []).length >= 2,
    '后台刷新期间禁用刷新 / 加载更多按钮，避免重复请求',
  )

  // 中英词条成对新增。
  assert.equal(typeof ZH['contacts.refreshing'], 'string')
  assert.equal(typeof EN['contacts.refreshing'], 'string')
  assert.notEqual(ZH['contacts.refreshing'], '')
  assert.notEqual(EN['contacts.refreshing'], '')
  assert.equal(ZH['contacts.refreshing'], '正在刷新联系人…')
  assert.equal(EN['contacts.refreshing'], 'Refreshing contacts…')
  assert.ok(locale.includes("'contacts.refreshing': '正在刷新联系人…'"))
  assert.ok(locale.includes("'contacts.refreshing': 'Refreshing contacts…'"))

  // Panel 集成：传入账户地址；重置 / 切换 / 清除 / 未配置都经 resetMailboxState 清理通讯录缓存。
  assert.ok(panel.includes("import { clearContactsCache } from './contact-cache.ts'"))
  const resetStart = panel.indexOf('const resetMailboxState = useCallback')
  assert.ok(resetStart >= 0, '应能定位 resetMailboxState')
  const resetBlock = panel.slice(resetStart, panel.indexOf('}, [])', resetStart))
  assert.ok(resetBlock.includes('clearMailCache()'))
  assert.ok(resetBlock.includes('clearContactsCache()'), '重置账户时清理通讯录缓存')
  assert.ok(
    panel.includes('<ContactsView key={account.address} accountAddress={account.address} active={showContacts} />'),
    '通讯录视图按账户地址隔离缓存，并保留 key 与 active',
  )
  assert.match(
    panel,
    /const handleAccountChange = \(summary: AccountSummary\): void => \{[\s\S]{0,500}?resetMailboxState\(\)/,
    '切换账户经 resetMailboxState 清理通讯录缓存',
  )
  assert.match(
    panel,
    /const handleCleared = \(summary: AccountSummary\): void => \{[\s\S]{0,300}?resetMailboxState\(\)/,
    '清除账户经 resetMailboxState 清理通讯录缓存',
  )
})
