/**
 * task-6 进入邮箱先显示会话缓存并后台刷新：
 * 覆盖 mail-cache 的读写 / 按邮箱地址隔离 / 失效清理，以及 Panel、MessageList、
 * locale 的静态契约（同步还原、后台刷新、轻量刷新提示、失败保留缓存与重试）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  clearMailCache,
  mailCacheKey,
  readActiveMailCache,
  readMailCache,
  saveMailCache,
} from '../src/client/mail-cache.ts'
import { dictionaries, fill } from '../src/client/locale.ts'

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

function account(address, overrides = {}) {
  return {
    configured: true,
    address,
    displayName: '用户',
    authCodeSet: true,
    source: 'credentials',
    imapHost: 'imap.qq.com',
    imapPort: 993,
    smtpHost: 'smtp.qq.com',
    smtpPort: 465,
    ...overrides,
  }
}

function folder(path, role, unread = 0, total = 10) {
  return { path, name: path, role, delimiter: '/', unread, total }
}

function summary(uid, overrides = {}) {
  return {
    uid,
    folder: 'INBOX',
    subject: `主题 ${uid}`,
    from: [{ name: '发件人', address: 'sender@qq.com' }],
    to: [{ name: '收件人', address: 'user@qq.com' }],
    date: '2026-01-01T00:00:00.000Z',
    seen: false,
    flagged: false,
    answered: false,
    hasAttachments: false,
    size: 100,
    ...overrides,
  }
}

function list(folderPath, messages, overrides = {}) {
  return {
    folder: folderPath,
    total: 20,
    matched: messages.length,
    offset: 0,
    limit: 20,
    messages,
    ...overrides,
  }
}

function detail(uid, overrides = {}) {
  return {
    ...summary(uid, { seen: true }),
    messageId: '<m@qq.com>',
    inReplyTo: null,
    references: [],
    cc: [],
    bcc: [],
    replyTo: [],
    text: '正文',
    html: '<p>正文</p>',
    attachments: [],
    ...overrides,
  }
}

function snapshot(addressValue, overrides = {}) {
  const messages = [summary(1), summary(2, { seen: true, flagged: true })]
  return {
    account: account(addressValue),
    panelView: 'mail',
    folders: [folder('INBOX', 'inbox', 2, 20), folder('Sent', 'sent', 0, 5)],
    listParams: { folder: 'INBOX', offset: 0, query: '', unreadOnly: false },
    list: list('INBOX', messages),
    searchInput: '',
    selectedUid: 1,
    detail: detail(1),
    ...overrides,
  }
}

test('mail-cache：快照读写往返、按邮箱地址隔离且地址归一化', () => {
  clearMailCache()
  assert.equal(readActiveMailCache(), null)
  assert.equal(readMailCache('nobody@qq.com'), null)

  const a = snapshot('user@qq.com')
  const b = snapshot('other@qq.com', { searchInput: '账单', panelView: 'contacts' })
  saveMailCache(a)
  assert.deepEqual(readMailCache('user@qq.com'), a)
  assert.equal(readActiveMailCache(), a)

  saveMailCache(b)
  assert.equal(readActiveMailCache(), b)
  assert.deepEqual(readMailCache('user@qq.com'), a, '保存另一个账户不覆盖已有账户的快照')
  assert.deepEqual(readMailCache('other@qq.com'), b)

  // 地址去首尾空白并忽略大小写。
  assert.equal(mailCacheKey('  USER@QQ.COM '), 'user@qq.com')
  assert.deepEqual(readMailCache('  USER@QQ.COM '), a)
  assert.equal('user@qq.com', mailCacheKey('User@qq.com'))

  // 同一账户再次保存时覆盖旧快照，并重新成为活动快照。
  const nextA = snapshot('user@qq.com', { searchInput: '续费', selectedUid: 2, detail: detail(2) })
  saveMailCache(nextA)
  assert.deepEqual(readMailCache('user@qq.com'), nextA)
  assert.equal(readActiveMailCache(), nextA)
})

test('mail-cache：清除指定地址 / 全部地址、未配置账户与空地址不缓存', () => {
  clearMailCache()
  const a = snapshot('user@qq.com')
  const b = snapshot('other@qq.com')
  saveMailCache(a)
  saveMailCache(b)

  // 清除非活动地址：活动快照保留，另一个地址被移除。
  clearMailCache('user@qq.com')
  assert.equal(readMailCache('user@qq.com'), null)
  assert.deepEqual(readActiveMailCache(), b)

  // 清除活动地址：活动指针一并清空，不会错误回落到残留项。
  clearMailCache('  OTHER@QQ.COM ')
  assert.equal(readMailCache('other@qq.com'), null)
  assert.equal(readActiveMailCache(), null)

  // 未配置账户不写入，并清理同地址旧快照与活动指针。
  saveMailCache(a)
  assert.equal(readActiveMailCache(), a)
  saveMailCache(snapshot('user@qq.com', { account: account('user@qq.com', { configured: false }) }))
  assert.equal(readMailCache('user@qq.com'), null)
  assert.equal(readActiveMailCache(), null)

  // 空地址不缓存。
  saveMailCache(snapshot('   '))
  assert.equal(readActiveMailCache(), null)
  assert.equal(readMailCache('   '), null)

  // 清空全部。
  saveMailCache(snapshot('user@qq.com'))
  saveMailCache(snapshot('other@qq.com'))
  clearMailCache()
  assert.equal(readMailCache('user@qq.com'), null)
  assert.equal(readMailCache('other@qq.com'), null)
  assert.equal(readActiveMailCache(), null)
})

test('mail-cache：模块只在内存保存，不写任何持久化存储', () => {
  const code = stripComments(readClient('mail-cache.ts'))
  assert.ok(code.includes('new Map<string, MailCacheSnapshot>()'), '缓存保存在模块级 Map')
  assert.ok(!/localStorage|sessionStorage|indexedDB|cookieStore/.test(code), '不得写入持久化存储')
  assert.ok(!/\bwindow\.|\bdocument\./.test(code), '缓存模块不依赖宿主 DOM / window')
  assert.ok(!/\bfetch\s*\(/.test(code), '缓存模块不发网络请求')

  const panel = stripComments(readClient('Panel.tsx'))
  assert.ok(!/localStorage|sessionStorage|indexedDB/.test(panel), '面板不得把邮件缓存落到持久化存储')
})

test('mail-cache：新增中英词条成对、非空且占位符可填充', () => {
  for (const key of ['account.refreshFailed', 'list.refreshing']) {
    assert.equal(typeof ZH[key], 'string', `缺少中文词条：${key}`)
    assert.equal(typeof EN[key], 'string', `缺少英文词条：${key}`)
    assert.ok(ZH[key].trim() !== '' && EN[key].trim() !== '', `词条不能为空：${key}`)
    assert.ok(!HAS_CJK.test(EN[key]), `英文词条不含中文：${key}`)
  }
  assert.ok(ZH['account.refreshFailed'].includes('{detail}'))
  assert.ok(EN['account.refreshFailed'].includes('{detail}'))
  assert.equal(
    fill(ZH['account.refreshFailed'], { detail: '超时' }),
    '刷新账户信息失败，当前显示的是上次加载的内容：超时',
  )
  assert.equal(
    fill(EN['account.refreshFailed'], { detail: 'timeout' }),
    'Failed to refresh the account; showing the last loaded content: timeout',
  )
  assert.equal(ZH['list.refreshing'], '正在刷新…')
  assert.equal(EN['list.refreshing'], 'Refreshing…')
})

test('静态契约：进入邮箱同步还原缓存，后台刷新不清空已显示的列表', () => {
  const panel = readClient('Panel.tsx')
  const list = readClient('MessageList.tsx')

  // 模块导入与挂载时同步读取缓存。
  assert.match(panel, /from '\.\/mail-cache\.ts'/)
  assert.ok(panel.includes('readActiveMailCache()'), '挂载时读取会话缓存')
  assert.ok(panel.includes('saveMailCache({'), '界面状态变化时写回缓存')
  assert.ok(panel.includes('clearMailCache()'), '重置账户时清理缓存')
  assert.ok(panel.includes('useState<MailCacheSnapshot | null>(() => {'), '缓存作为初始状态同步还原')
  assert.ok(panel.includes("useState<'loading' | 'ready' | 'error'>(() => (restored !== null ? 'ready' : 'loading'))"),
    '有缓存时账户直接就绪，无缓存时才进入 loading')

  // 还原账户、文件夹、列表参数 / 结果、搜索词、视图、选中邮件与详情。
  const saveBlock = panel.slice(panel.indexOf('saveMailCache({'), panel.indexOf('}, [configured, account, panelView'))
  for (const field of ['account,', 'panelView,', 'folders,', 'listParams,', 'list: cachedList,', 'searchInput,', 'selectedUid:', 'detail: cachedDetail,']) {
    assert.ok(saveBlock.includes(field), `缓存快照应包含 ${field}`)
  }
  assert.ok(panel.includes('listKeyOf(restored.listParams)'), '用缓存参数生成初始列表键')
  assert.ok(panel.includes('useRef(restoredListKey)'), '初始列表键与缓存一致，避免挂载后清空列表')
  assert.match(panel, /if \(lastListKeyRef\.current !== key\) \{\s*lastListKeyRef\.current = key\s*setList\(null\)/,
    '只有查询参数真正变化时才清空列表')

  // 后台刷新：保留缓存内容，不切回整屏 loading。
  assert.ok(panel.includes('if (hasContent) {'), '区分有缓存的后台刷新与首次加载')
  assert.ok(panel.includes('setAccountRefreshing(true)'), '有缓存时后台刷新不切 loading 屏幕')
  assert.ok(panel.includes('loading={listLoading || foldersLoading || accountRefreshing}'), '刷新按钮体现后台加载')
  assert.ok(panel.includes('t(\'account.bootLoading\')'), '无缓存首次进入仍保留整屏 loading')
  assert.ok(panel.includes("accountPhase === 'loading'"), '无缓存首次进入仍走 boot loading')
  assert.ok(list.includes("t('list.refreshing')"), '列表工具栏显示轻量刷新状态文字')
  assert.ok(list.includes('loading && result !== null'), '仅在已有内容在屏时才显示刷新文字，不遮挡内容')
  assert.match(list, /role="status" aria-live="polite"[\s\S]{0,80}t\('list\.refreshing'\)/,
    '刷新状态以 status/live region 播报')

  // 后台刷新失败：保留缓存内容，给出错误与重试。
  assert.ok(panel.includes("const [accountRefreshError, setAccountRefreshError] = useState<string | null>(null)"))
  assert.ok(panel.includes('setAccountRefreshError(message)'), '后台刷新账户失败设置非阻塞错误')
  assert.match(panel, /if \(hasContent\) \{\s*\/\/ 后台刷新失败：保留缓存内容与已就绪状态，只显示可重试的错误提示。\s*setAccountRefreshError\(message\)/,
    '后台刷新失败时保留缓存内容与已就绪状态')
  assert.ok(panel.includes("fill(t('account.refreshFailed'), { detail: accountRefreshError })"), '错误横幅展示失败详情')
  assert.match(panel, /loading=\{accountRefreshing\}\s*onClick=\{\(\) => \{ void loadAccount\(\) \}\}[\s\S]{0,80}t\('common\.retry'\)/,
    '后台刷新失败提供重试按钮')
  assert.ok(panel.includes('setReaderError(errorText(caught, t, locale))'), '详情后台刷新失败给出可关闭提示而不清空详情')

  // 刷新期间保留用户新操作：沿用 seq 机制，过期响应丢弃。
  assert.ok(panel.includes('if (readerSeq.current !== seq || readerRevisionRef.current !== revision) return'),
    '后台详情刷新被用户新操作丢弃')
  assert.ok(panel.includes('api.readMessage({ folder: cached.folder, uid: cached.uid, markSeen: false })'),
    '后台刷新已还原的阅读详情且不改变已读状态')
  assert.ok(panel.includes('readerRevisionRef.current += 1'), '本地标记动作使在途详情刷新失效')
  assert.match(panel, /const switched = before !== null && mailCacheKey\(before\.address\) !== mailCacheKey\(summary\.address\)/,
    '账户地址变化按归一化地址识别')
  assert.match(panel, /if \(switched\) resetMailboxState\(\)/, '切换账户清理旧缓存与状态')
  assert.match(panel, /if \(!summary\.configured\) \{\s*clearMailCache\(\)\s*resetMailboxState\(\)/,
    '账户未配置时清理缓存并回到引导')

  // 还原阅读详情：保留缓存详情时不进入 loading。
  assert.ok(panel.includes('const [selectedUid, setSelectedUid] = useState<number | null>(() => restoredSelectedUid)'))
  assert.ok(panel.includes('const [detail, setDetail] = useState<MessageDetail | null>(() => restoredDetail)'))
  assert.ok(panel.includes('const [readerLoading, setReaderLoading] = useState(false)'), '缓存详情不显示阅读 loading')
})
