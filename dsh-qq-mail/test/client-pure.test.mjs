/**
 * 浏览器半部纯模块测试：不依赖 React / DOM，直接 import src/client 下的纯函数与 API 客户端。
 *
 * 覆盖：中英词条完整性与源码里的硬编码/运行时导入约束、展示格式、HTML 隔离文档的 CSP、
 * 附件与 compose 入参、错误文案映射，以及 `/email-api` 客户端对每个端点的请求形状与错误处理。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { API_PREFIX, API_ROUTES, MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES, MAX_TOTAL_ATTACHMENT_BYTES } from '../src/protocol.ts'
import { dictionaries, fill } from '../src/client/locale.ts'
import {
  addressParts,
  folderLabel,
  formatAddressFull,
  formatAddressList,
  formatDate,
  formatFileSize,
  formatFullDate,
  initialsOf,
  isEmailAddress,
  pageRange,
  senderDisplay,
  sortFolders,
} from '../src/client/format.ts'
import {
  attachmentInputToComposer,
  base64ByteLength,
  buildComposeFields,
  buildDraftInput,
  buildSendInput,
  checkAttachmentLimit,
  composerAttachmentToInput,
  emptyComposerInitial,
  parseRecipientTokens,
  stripDataUrlPrefix,
} from '../src/client/compose.ts'
import * as htmlDocModule from '../src/client/html-doc.ts'
import {
  adaptCssValueToDark,
  adaptInlineStyleToDark,
  adaptMailColorToDark,
  adaptMailHtmlToDark,
  buildHtmlDocument,
  parseCssColor,
} from '../src/client/html-doc.ts'
import { errorText } from '../src/client/error-text.ts'
import { ApiError, buildApiUrl, parseContentDispositionFilename, requestJson, downloadAttachment } from '../src/client/api.ts'
import * as api from '../src/client/api.ts'

const ZH = dictionaries().zh
const EN = dictionaries().en
const CLIENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client')

/** 取得中文翻译函数。 */
const tZh = key => ZH[key] ?? key

/** 去掉块注释与行注释，便于检查字符串里是否残留中文。 */
function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/** 源码里的客户端文件列表。 */
function clientFiles() {
  return readdirSync(CLIENT_DIR)
    .filter(name => /\.(ts|tsx)$/.test(name))
    .map(name => ({ name, source: readFileSync(join(CLIENT_DIR, name), 'utf8') }))
}

test('locale：中英词条键集合一致，fill 只替换已知占位符', () => {
  assert.deepEqual(Object.keys(ZH).sort(), Object.keys(EN).sort())
  assert.ok(Object.keys(ZH).length > 100, '词条覆盖界面全部文案')
  assert.equal(fill('{count} / {total}', { count: '1' }), '1 / {total}')
  assert.equal(fill('a {x} b {y}', { x: '1', y: '2' }), 'a 1 b 2')
  assert.equal(fill('no placeholders', {}), 'no placeholders')
})

test('locale：源码里 t(\'key\') 用到的每个静态键都有中英词条', () => {
  const used = new Set()
  for (const { source } of clientFiles()) {
    for (const match of source.matchAll(/\bt\(\s*'([^']+)'/g)) used.add(match[1])
  }
  assert.ok(used.size > 50, `扫描到 ${used.size} 个静态词条键`)
  for (const key of used) {
    assert.ok(Object.prototype.hasOwnProperty.call(ZH, key), `缺少中文词条：${key}`)
    assert.ok(Object.prototype.hasOwnProperty.call(EN, key), `缺少英文词条：${key}`)
  }
})

test('源码约束：可见文案不硬编码中文、不直接挂 HTML、不写宿主 body、不运行时导入 DSH 客户端包', () => {
  for (const { name, source } of clientFiles()) {
    if (name !== 'locale.ts') {
      const code = stripComments(source)
      assert.ok(!/[\u4e00-\u9fff]/.test(code), `${name} 的字符串/代码里不应出现硬编码中文`)
    }
    assert.ok(!source.includes('dangerouslySetInnerHTML'), `${name} 不得使用 dangerouslySetInnerHTML`)
    assert.ok(!source.includes('document.body'), `${name} 不得向 document.body 写入 DOM`)
    for (const line of source.split('\n')) {
      if (!/^\s*import\b/.test(line)) continue
      if (!line.includes("'@deepseek-ai/") && !line.includes('"@deepseek-ai/')) continue
      assert.ok(/^\s*import\s+type\b/.test(line), `${name} 不得运行时导入 @deepseek-ai 包：${line.trim()}`)
    }
  }
  const tsx = Object.fromEntries(clientFiles().map(entry => [entry.name, entry.source]))
  assert.ok(
    tsx['MessageReader.tsx'].includes('sandbox="allow-popups allow-popups-to-escape-sandbox"'),
    '正文 iframe 只放开用户点击链接的弹窗权限，仍禁止脚本 / 同源 / 表单',
  )
  assert.ok(!tsx['MessageReader.tsx'].includes('allow-scripts'), '正文 iframe 不得允许脚本')
  assert.ok(!tsx['MessageReader.tsx'].includes('allow-same-origin'), '正文 iframe 不得允许同源')
  assert.ok(tsx['MessageReader.tsx'].includes('srcDoc={document}'), '正文只经 iframe srcDoc 注入')
  assert.ok(
    /<MessageReader\s+key=\{/.test(tsx['Panel.tsx']),
    'MessageReader 按邮件身份加 key：切换邮件时重新挂载，重置纯文本 / 配色 / 详情展开状态',
  )
  const composerSource = tsx['Composer.tsx']
  const saveDraftBody = composerSource.slice(
    composerSource.indexOf('const doSaveDraft'),
    composerSource.indexOf('const doSend'),
  )
  assert.ok(saveDraftBody.length > 0, '能找到 doSaveDraft 实现')
  assert.ok(!saveDraftBody.includes('toRequired'), '保存草稿不要求收件人')
  assert.ok(composerSource.includes("t('compose.toRequired')"), '发送路径校验至少一个收件人')
  assert.ok(tsx['client.tsx'].includes("inject = ['slots', 'locale', 'layout']"), '入口声明 slots / locale / layout 依赖')
  assert.ok(tsx['client.tsx'].includes("const PANEL_ID = 'email'"), '侧栏 id 与主面板 key 使用同一个常量')
  assert.ok(tsx['client.tsx'].includes("name: 'sidebar.panellist'"), '注册侧栏入口')
  assert.ok(tsx['client.tsx'].includes("name: 'main'"), '注册主面板')
  assert.ok(!tsx['client.tsx'].includes('PANEL_ID = \'dsh-qq-mail\''), '面板 id 不使用 dsh-qq-mail')
})

test('交互回归：显式发送、附件读取锁、草稿删除、转发附件、永久删除确认与提示保留', () => {
  const tsx = Object.fromEntries(clientFiles().map(entry => [entry.name, stripComments(entry.source)]))
  const composer = tsx['Composer.tsx']
  const panel = tsx['Panel.tsx']
  const reader = tsx['MessageReader.tsx']

  // 发送只能由按钮触发：没有 form submit handler，发送按钮是 type="button" + onClick。
  assert.ok(!composer.includes('const handleSubmit'), '不应保留表单提交发送 handler')
  assert.ok(composer.includes('onSubmit={(event) => { event.preventDefault() }}'), '表单提交应被阻止，避免 Enter 误发')
  assert.match(composer, /type="button"[\s\S]{0,160}onClick=\{requestSend\}/, '发送按钮应由显式点击触发')
  // 附件还在读取时，保存 / 发送按钮必须禁用。
  assert.ok(composer.includes('const actionsLocked = locked || readingFiles'), '读取附件期间应锁定保存 / 发送')
  assert.ok(composer.includes("t('compose.attachmentReading')"), '读取附件时应有状态提示')
  // 草稿可以删除。
  assert.ok(composer.includes('onDraftDeleted'), '编辑器应支持删除草稿')
  assert.ok(composer.includes("api.updateMessage({ folder, uid: draftUid, action: 'delete' })"), '删除草稿应走 messages/update')
  // 转发自动带入原附件，失败 / 超限有提示；清空搜索会撤销筛选；警告提示不自动消失。
  assert.ok(panel.includes("if (mode === 'forward')"), '转发应自动处理原附件')
  assert.ok(panel.includes('forwardedAttachments'), '转发应把原附件带入编辑器')
  assert.ok(panel.includes("t('compose.forwardAttachmentNotice')"), '转发附件跳过时应有提示')
  assert.ok(panel.includes('const changeSearchInput'), '搜索输入清空应撤销已应用搜索')
  assert.ok(panel.includes("notice.kind === 'warn' || notice.kind === 'error'"), '警告 / 错误提示不应自动消失')
  // 永久删除需要确认；没有垃圾箱时按永久删除处理；未读状态对读屏可见。
  assert.ok(reader.includes('permanentDelete'), '阅读窗格应知道删除是否为永久删除')
  assert.ok(reader.includes("t('reader.deleteForeverConfirm')"), '永久删除前应要求确认')
  assert.ok(tsx['MessageList.tsx'].includes("t('list.unreadDot')"), '未读圆点应有可读标签')
})

test('sortFolders：按用途固定顺序排列，其它文件夹按名称排列且不改入参', () => {
  const make = (path, name, role) => ({ path, name, role, delimiter: '/', unread: 0, total: 0 })
  const input = [
    make('Other', 'Other', 'other'),
    make('Archive', 'Archive', 'archive'),
    make('Junk', 'Junk', 'junk'),
    make('Trash', 'Trash', 'trash'),
    make('Sent', 'Sent', 'sent'),
    make('Drafts', 'Drafts', 'drafts'),
    make('INBOX', 'Inbox', 'inbox'),
    make('Beta', 'Beta', 'other'),
    make('Alpha', 'Alpha', 'other'),
  ]
  const before = input.map(folder => folder.path)
  const sorted = sortFolders(input)
  assert.deepEqual(sorted.map(folder => folder.role), ['inbox', 'drafts', 'sent', 'trash', 'junk', 'archive', 'other', 'other', 'other'])
  assert.deepEqual(sorted.slice(-3).map(folder => folder.name), ['Alpha', 'Beta', 'Other'])
  assert.deepEqual(input.map(folder => folder.path), before, '不修改原数组')
})

test('formatFileSize：B / KB / MB 与小数规则', () => {
  assert.equal(formatFileSize(0), '0 B')
  assert.equal(formatFileSize(-5), '0 B')
  assert.equal(formatFileSize(Number.NaN), '0 B')
  assert.equal(formatFileSize(512), '512 B')
  assert.equal(formatFileSize(1024), '1 KB')
  assert.equal(formatFileSize(1536), '1.5 KB')
  assert.equal(formatFileSize(10 * 1024), '10 KB')
  assert.equal(formatFileSize(5 * 1024 * 1024), '5 MB')
  assert.equal(formatFileSize(20 * 1024 * 1024), '20 MB')
  assert.equal(formatFileSize(1234567), '1.2 MB')
})

test('pageRange：闭区间与空页', () => {
  assert.deepEqual(pageRange(0, 25), { start: 1, end: 25 })
  assert.deepEqual(pageRange(25, 5), { start: 26, end: 30 })
  assert.deepEqual(pageRange(0, 0), { start: 0, end: 0 })
  assert.deepEqual(pageRange(-10, 3), { start: 1, end: 3 })
})

test('地址展示：有名字优先名字，没有名字退回地址', () => {
  const alice = { name: 'Alice', address: 'alice@example.com' }
  const bare = { name: '', address: 'bare@example.com' }
  const namelessSpaces = { name: '   ', address: 'x@qq.com' }
  assert.deepEqual(addressParts(alice), { name: 'Alice', address: 'alice@example.com' })
  assert.equal(formatAddressFull(alice), 'Alice <alice@example.com>')
  assert.equal(formatAddressFull(bare), 'bare@example.com')
  assert.equal(formatAddressFull({ name: 'Only Name', address: '' }), 'Only Name')
  assert.equal(formatAddressList([alice, bare], 'none'), 'Alice <alice@example.com>, bare@example.com')
  assert.equal(formatAddressList([], 'none'), 'none')
  assert.equal(senderDisplay([alice], 'fallback'), 'Alice')
  assert.equal(senderDisplay([bare], 'fallback'), 'bare@example.com')
  assert.equal(senderDisplay([namelessSpaces], 'fallback'), 'x@qq.com')
  assert.equal(senderDisplay([], 'fallback'), 'fallback')
  assert.equal(initialsOf(alice), 'A')
  assert.equal(initialsOf(bare), 'B')
  assert.equal(initialsOf(undefined), '?')
})

test('folderLabel 与 isEmailAddress', () => {
  const inbox = { name: 'INBOX', role: 'inbox' }
  const other = { name: 'My Folder', role: 'other' }
  assert.equal(folderLabel(inbox, tZh), '收件箱')
  assert.equal(folderLabel(inbox, key => EN[key] ?? key), 'Inbox')
  assert.equal(folderLabel(other, tZh), 'My Folder')
  assert.equal(isEmailAddress('a@qq.com'), true)
  assert.equal(isEmailAddress(' a@qq.com '), true)
  assert.equal(isEmailAddress('not-an-email'), false)
  assert.equal(isEmailAddress('a@b'), false)
  assert.equal(isEmailAddress(''), false)
})

test('日期格式：今天给时间、今年给月日、更早给年月日', () => {
  const now = new Date(2026, 5, 15, 12, 0, 0)
  const today = new Date(2026, 5, 15, 9, 5, 0).toISOString()
  const earlierThisYear = new Date(2026, 0, 3, 10, 0, 0).toISOString()
  const lastYear = new Date(2024, 10, 5, 10, 0, 0).toISOString()

  const todayEn = formatDate(today, 'en', now)
  assert.match(todayEn, /^\d{1,2}:\d{2}$/)
  assert.match(formatDate(today, 'zh', now), /^\d{1,2}:\d{2}$/)

  const thisYearEn = formatDate(earlierThisYear, 'en', now)
  assert.ok(thisYearEn.length > 0)
  assert.ok(!thisYearEn.includes('2026'))
  assert.ok(!thisYearEn.includes(':'))
  const thisYearZh = formatDate(earlierThisYear, 'zh', now)
  assert.ok(thisYearZh.includes('1月'))
  assert.ok(!thisYearZh.includes('2026'))

  assert.ok(formatDate(lastYear, 'en', now).includes('2024'))
  assert.ok(formatDate(lastYear, 'zh', now).includes('2024'))
  assert.equal(formatDate(null, 'en', now), '')
  assert.equal(formatDate('not-a-date', 'en', now), '')

  const full = formatFullDate(lastYear, 'zh')
  assert.ok(full.includes('2024'))
  assert.equal(formatFullDate(null, 'zh'), '')
})

test('compose：base64 字节数、data URL 前缀与收件人拆分', () => {
  assert.equal(base64ByteLength(''), 0)
  assert.equal(base64ByteLength('aGVsbG8='), 5)
  assert.equal(base64ByteLength('aGVs\nbG8='), 5)
  assert.equal(base64ByteLength('YQ=='), 1)
  assert.equal(base64ByteLength('YWI='), 2)
  assert.equal(base64ByteLength('YWJj'), 3)

  assert.equal(stripDataUrlPrefix('data:text/plain;base64,aGVsbG8='), 'aGVsbG8=')
  assert.equal(stripDataUrlPrefix('aGVsbG8='), 'aGVsbG8=')
  assert.equal(stripDataUrlPrefix('data:no-comma'), '')

  assert.deepEqual(parseRecipientTokens('a@x.com, b@y.com; c@z.com ;; '), ['a@x.com', 'b@y.com', 'c@z.com'])
  assert.deepEqual(parseRecipientTokens('   '), [])
})

test('compose：附件往返与本地限额', () => {
  const input = { filename: '报告.pdf', contentType: 'application/pdf', dataBase64: 'aGVsbG8=' }
  const converted = attachmentInputToComposer(input)
  assert.equal(converted.size, 5)
  assert.equal(converted.filename, '报告.pdf')
  assert.deepEqual(composerAttachmentToInput(converted), input)
  assert.equal(attachmentInputToComposer({ filename: 'a.bin', dataBase64: 'YQ==' }).contentType, 'application/octet-stream')

  assert.equal(checkAttachmentLimit([], 100), null)
  const tooManySizes = Array.from({ length: MAX_ATTACHMENTS }, () => 1)
  assert.deepEqual(checkAttachmentLimit(tooManySizes, 1), { reason: 'count', limit: MAX_ATTACHMENTS })
  assert.deepEqual(checkAttachmentLimit([], MAX_ATTACHMENT_BYTES + 1), { reason: 'single', limit: MAX_ATTACHMENT_BYTES })
  assert.deepEqual(
    checkAttachmentLimit([MAX_TOTAL_ATTACHMENT_BYTES], 1),
    { reason: 'total', limit: MAX_TOTAL_ATTACHMENT_BYTES },
  )
  assert.equal(checkAttachmentLimit([MAX_ATTACHMENT_BYTES - 1], 1), null)
})

test('compose：表单到 ComposeFields / DraftInput / SendInput 的映射', () => {
  const base = {
    to: '  a@x.com, b@y.com ',
    cc: '  ',
    bcc: ' boss@x.com ',
    subject: ' 主题 ',
    text: '正文',
    attachments: [{ filename: 'a.txt', contentType: 'text/plain', dataBase64: 'YQ==', size: 1 }],
    inReplyTo: '<id@x>',
    references: ['<ref@x>'],
  }
  const fields = buildComposeFields(base)
  assert.equal(fields.to, 'a@x.com, b@y.com')
  assert.equal(fields.subject, '主题')
  assert.equal(fields.bcc, 'boss@x.com')
  assert.equal('cc' in fields, false, '空抄送不下发')
  assert.equal(fields.text, '正文')
  assert.deepEqual(fields.references, ['<ref@x>'])
  assert.equal(fields.inReplyTo, '<id@x>')
  assert.deepEqual(fields.attachments, [{ filename: 'a.txt', contentType: 'text/plain', dataBase64: 'YQ==' }])

  const draft = buildDraftInput(base)
  assert.equal('draftUid' in draft, false)
  const updated = buildDraftInput({ ...base, draftUid: 42 })
  assert.equal(updated.draftUid, 42)
  const sent = buildSendInput(base)
  assert.equal(sent.saveToSent, true)
  assert.equal('draftUid' in sent, false)
  const sentDraft = buildSendInput({ ...base, draftUid: 7 }, false)
  assert.equal(sentDraft.saveToSent, false)
  assert.equal(sentDraft.draftUid, 7)

  const empty = emptyComposerInitial()
  assert.equal(empty.to, '')
  assert.deepEqual(empty.attachments, [])
  assert.equal(empty.inReplyTo, null)
  assert.deepEqual(empty.references, [])
  assert.equal('draftUid' in empty, false)
})

test('html-doc：默认深色；CSP 固定放开 https/http/data 图片，脚本/表单始终禁止', () => {
  const html = '<p>hello</p><img src="https://example.com/a.png">'
  const doc = buildHtmlDocument(html)
  assert.ok(doc.includes('Content-Security-Policy'))
  assert.ok(doc.includes("default-src 'none'"))
  assert.ok(doc.includes('img-src data: https: http:;'), '外部图片始终允许：CSP 固定放开 data:/https:/http:')
  assert.ok(!doc.includes('img-src data:;'), '不再生成只允许 data: 的收紧 CSP')
  assert.ok(doc.includes("script-src 'none'"))
  assert.ok(doc.includes("object-src 'none'"))
  assert.ok(doc.includes("form-action 'none'"))
  assert.ok(doc.includes("base-uri 'none'"))
  assert.ok(doc.includes("connect-src 'none'"))
  assert.ok(doc.includes('no-referrer'))
  assert.ok(doc.includes('<base target="_blank">'), '链接即使缺少 target 也被迫在新窗口打开（iframe 只放开 allow-popups）')
  assert.ok(doc.includes('<p>hello</p>'))
  assert.ok(!doc.includes('#ffffff'), '默认深色：正文卡片不再是白底')
  assert.ok(doc.includes('html{color-scheme:dark;background:transparent}'), '默认深色：color-scheme 为 dark')
  assert.ok(doc.includes('.dsh-mail-doc{padding:16px 18px;background:#16181d;border:0.5px solid #2c313a;border-radius:10px}'))
  assert.ok(doc.includes('body{margin:0;padding:0;background:transparent;color:#e6e9ee;'), '默认深色：正文默认浅色文字')
  assert.ok(doc.includes('a{color:#7fb0ff}'), '深色链接用可读的浅蓝')
  assert.ok(
    doc.includes('<div class="dsh-mail-doc"><p>hello</p><img src="https://example.com/a.png"></div></body></html>'),
    '白底、边框与圆角只画在包裹正文的 .dsh-mail-doc 卡片上，短邮件按内容高度收尾',
  )
  assert.ok(!doc.includes('<script'))

  const explicitDark = buildHtmlDocument(html, { theme: 'dark' })
  assert.ok(explicitDark.includes('img-src data: https: http:;'))
  assert.ok(explicitDark.includes("script-src 'none'"))
  assert.ok(explicitDark.includes("form-action 'none'"))
  assert.ok(explicitDark.includes("object-src 'none'"))
  assert.ok(explicitDark.includes('.dsh-mail-doc{padding:16px 18px;background:#16181d;'), '省略 theme 或 theme=dark 均为深色')

  // 显式浅色：恢复改动前的浅色输出（保留给「浅色」切换）。
  const light = buildHtmlDocument(html, { theme: 'light' })
  assert.ok(light.includes('html{color-scheme:light;background:transparent}'), '浅色主题 color-scheme 为 light')
  assert.ok(light.includes('.dsh-mail-doc{padding:16px 18px;background:#ffffff;border:0.5px solid #d9dde3;border-radius:10px}'))
  assert.ok(light.includes('body{margin:0;padding:0;background:transparent;color:#1f2329;'), '浅色主题保留深色正文文字')
  assert.ok(light.includes('a{color:#1f56d2}'), '浅色主题保留原链接色')
  assert.ok(light.includes('img-src data: https: http:;'), '浅色主题同样始终允许外部图片')

  // 两种主题的 CSP 完全一致：明暗切换不放宽也不收紧任何安全边界。
  const cspOf = (doc) => /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/.exec(doc)[1]
  assert.equal(cspOf(light), cspOf(doc), '明暗主题的 CSP 必须一致')
})

test('html-doc：图片 HTML height 属性不被全局 height:auto 覆盖，width/height 大图仍响应式', () => {
  // Projex 标题栏图标：只有 height="28"，自然尺寸 204x204；旧 img{height:auto} 会把它放大到 204x204。
  const projexIcon = '<img height="28" src="https://img.alicdn.com/imgextra/i2/O1CN010irpeM29XJhrZR2qj_!!6000000008077-2-tps-204-204.png"/>'
  const doc = buildHtmlDocument(projexIcon)
  assert.ok(doc.includes(projexIcon), 'HTML height 属性原样保留，浏览器据此渲染 28px 图标')
  assert.ok(!doc.includes('img{max-width:100%;height:auto}'), '不得用全局 img height:auto 覆盖 HTML height 属性')
  assert.ok(doc.includes('img{max-width:100%}'), '图片保留 max-width:100% 约束，窄容器不溢出')
  assert.ok(
    doc.includes('img[width]{height:auto}'),
    '带 width 属性的图片高度自适应：width / width+height 大图在窄容器按比例缩放、不被 height 属性拉伸变形',
  )
  assert.ok(!/img\[width\]\{[^}]*!important/.test(doc), 'height:auto 不带 !important，内联 style height 仍按层叠优先级生效')
  assert.ok(
    !/(?<![-\w])img\{[^}]*\bheight\s*:/.test(doc),
    '全局 img 规则只约束 max-width，不再设置 height（否则会压过 Presentational Hint）',
  )
  const variants = [
    '<img width="600" height="400" src="https://example.com/big.png">',
    '<img width="600" src="https://example.com/wide.png">',
    '<img style="height:20px;margin-left:22px" src="https://example.com/inline-height.png" alt="">',
    '<img src="https://example.com/plain.png">',
  ].join('')
  const variantsDoc = buildHtmlDocument(variants)
  assert.ok(variantsDoc.includes(variants), 'width / width+height / 内联 style height / 无属性图片均原样透传')
})

test('html-doc 深色适配：浅底压深、深字提亮、品牌色与图片保留，不改结构且不引入脚本', () => {
  const hex = (value) => {
    const color = adaptMailColorToDark(parseCssColor(value), 'text')
    return `#${[color.r, color.g, color.b].map((n) => n.toString(16).padStart(2, '0')).join('')}`
  }
  const role = (value, kind) => {
    const color = adaptMailColorToDark(parseCssColor(value), kind)
    return `#${[color.r, color.g, color.b].map((n) => n.toString(16).padStart(2, '0')).join('')}`
  }

  // 真实 Projex 邮件里出现的颜色逐个确认：
  assert.equal(role('#ffffff', 'background'), '#212121', '白色卡片底压成深色面')
  assert.equal(role('#F2FBFF', 'background'), '#18262d', '浅蓝底压成深蓝面（保留一点色相）')
  assert.equal(role('#0198F1', 'background'), '#0198f1', '品牌蓝标题栏底保留')
  assert.equal(role('#FFFFFF', 'text'), '#ffffff', '标题栏白字保留')
  assert.equal(hex('#262626'), '#e3e3e3', '深色正文提亮')
  assert.equal(hex('#3A3C41'), '#dedfe1', '深灰正文提亮')
  assert.equal(hex('#62656F'), '#d6d7db', '中灰正文提亮')
  assert.equal(hex('#B1B5BF'), '#b1b5bf', '已经是浅灰的文字保留')
  assert.equal(hex('#1B9AEE'), '#67bcf4', '品牌蓝文字保留色相并提亮到可读亮度')
  assert.equal(role('#e9ebf0', 'border'), '#363b49', '浅色分隔线压成深灰')
  assert.equal(role('#0198F1', 'border'), '#0198f1', '品牌色边框保留')
  assert.equal(role('#000000', 'background'), '#000000', '本来就深色的底保留')

  // 半透明背景保留 alpha；渐变里的每个颜色都被重映射。
  assert.equal(adaptCssValueToDark('rgba(255, 255, 255, 0.85)', 'background'), 'rgba(33, 33, 33, 0.85)')
  assert.equal(
    adaptCssValueToDark('linear-gradient(180deg, #ffffff, #f2fbff)', 'background'),
    'linear-gradient(180deg, #212121, #18262d)',
  )
  assert.equal(adaptCssValueToDark('0px 0px 0px 0px', 'background'), '0px 0px 0px 0px', '与颜色无关的值原样保留')
  assert.equal(adaptCssValueToDark('transparent', 'background'), 'transparent', 'transparent 不参与重映射')
  assert.equal(adaptInlineStyleToDark('height:20px;margin-left:22px'), 'height:20px;margin-left:22px', '非颜色声明原样保留')
  assert.equal(
    adaptInlineStyleToDark('background-color:#FFD700;color:#000000'),
    'background-color:#ffd700;color:#000000',
    '保留的品牌色底上沿用作者前景色（黄底黑字不会被改成浅字）',
  )

  // HTML 层：只改颜色，标签结构、图片地址、属性顺序都不动；不引入脚本或外部资源。
  const projex = [
    '<div class="wrapper" style="background-color:#fff;margin:0px auto">',
    '<div class="titleBox" style="background-color:#0198F1">',
    '<span style="color:#FFFFFF">Projex</span></div>',
    '<div class="middleBox" style="background-color:#F2FBFF;border-left:1px solid #e9ebf0">',
    '<span style="color:#1B9AEE">事件说明</span></div>',
    '<div class="table" style="border:1px solid #e9ebf0"><a style="color:#262626">标题</a></div>',
    '<img height="28" src="https://img.alicdn.com/imgextra/i2/O1CN010irpeM29XJhrZR2qj_!!6000000008077-2-tps-204-204.png">',
    '</div>',
  ].join('')
  const dark = adaptMailHtmlToDark(projex)
  assert.ok(dark.includes('class="wrapper" style="background-color:#212121;margin:0px auto"'), '白色卡片底变深')
  assert.ok(dark.includes('class="titleBox" style="background-color:#0198f1"'), '品牌蓝标题栏保留')
  assert.ok(dark.includes('<span style="color:#ffffff">Projex</span>'), '标题白字保留')
  assert.ok(dark.includes('background-color:#18262d;border-left:1px solid #363b49'), '浅蓝底 + 浅边框一起压深')
  assert.ok(dark.includes('<span style="color:#67bcf4">事件说明</span>'), '品牌蓝文字提亮')
  assert.ok(dark.includes('<a style="color:#e3e3e3">标题</a>'), '深色正文文字提亮')
  assert.ok(
    dark.includes('<img height="28" src="https://img.alicdn.com/imgextra/i2/O1CN010irpeM29XJhrZR2qj_!!6000000008077-2-tps-204-204.png">'),
    '图片标签与地址原样保留（不做反色/反转）',
  )
  assert.equal((dark.match(/</g) ?? []).length, (projex.match(/</g) ?? []).length, '标签数量不变，不新增任何元素')
  assert.ok(!/<script|javascript:|url\(/i.test(dark), '深色适配不引入脚本、javascript: 或 url()')

  // bgcolor / color 呈递属性同样重映射（邮件常用 table bgcolor）。
  assert.equal(
    adaptMailHtmlToDark('<table bgcolor="#FFFFFF"><tr><td bgcolor="#F2FBFF" color="#262626">x</td></tr></table>'),
    '<table bgcolor="#212121"><tr><td bgcolor="#18262d" color="#e3e3e3">x</td></tr></table>',
  )
  assert.equal(adaptMailHtmlToDark(''), '', '空正文直接返回空串')

  // 深色文档里确实带上了适配后的颜色，浅色文档保持原样（切换浅色不产生任何颜色改写）。
  const docDark = buildHtmlDocument(projex)
  const docLight = buildHtmlDocument(projex, { theme: 'light' })
  assert.ok(docDark.includes('background-color:#212121'), '默认深色文档已做颜色适配')
  assert.ok(docLight.includes('<div class="wrapper" style="background-color:#fff;margin:0px auto">'), '浅色文档不改写邮件原色')
  assert.ok(!docDark.includes('<script') && !docLight.includes('<script'), '两种主题都不含脚本')
})

test('html-doc：外部图片始终允许，旧开关函数与选项已移除', () => {
  assert.equal('hasExternalImages' in htmlDocModule, false, '不再导出外部图片检测函数（阅读窗格无提示条 / 开关）')
  const doc = buildHtmlDocument(
    '<img src="https://example.com/a.png"><img src="http://example.com/b.png"><img src="data:image/png;base64,AAAA">',
  )
  assert.ok(doc.includes('img-src data: https: http:;'), 'CSP 固定允许 data: 与 https:/http: 图片')
  assert.ok(
    !/allowExternalImages/.test(buildHtmlDocument.toString()),
    'buildHtmlDocument 不再读取 allowExternalImages 选项',
  )
})

test('errorText：401/403/503/网络错误给本地化提示，业务错误保留服务端消息', () => {
  assert.equal(errorText(new ApiError('NETWORK', 0), tZh), ZH['error.network'])
  assert.equal(errorText(new ApiError('BAD_RESPONSE', 200), tZh), ZH['error.badResponse'])
  assert.equal(errorText(new ApiError('UNAUTHORIZED', 401, 'unauthorized'), tZh), ZH['error.unauthorized'])
  assert.equal(errorText(new ApiError('FORBIDDEN', 403, 'forbidden'), tZh), ZH['error.forbidden'])
  assert.equal(errorText(new ApiError('UNAVAILABLE', 503, 'down'), tZh), ZH['error.unavailable'])
  assert.equal(errorText(new ApiError('HTTP_ERROR', 502), tZh), '请求失败（HTTP 502）')
  assert.equal(errorText(new ApiError('BAD_RESPONSE', 200), key => EN[key] ?? key), EN['error.badResponse'])
  assert.equal(errorText(new ApiError('INVALID_INPUT', 400, '请填写 QQ 邮箱地址'), tZh), '请填写 QQ 邮箱地址')
  assert.equal(errorText(new ApiError('IMAP_ERROR', 502, '登录失败'), tZh), ZH['error.imap'])
  assert.equal(errorText(new ApiError('INTERNAL', 400), tZh), ZH['error.internal'])
  assert.equal(errorText(new ApiError('INTERNAL', 0), tZh), ZH['error.internal'])
  assert.equal(errorText(new Error('boom'), tZh), 'boom')
  assert.equal(errorText(new Error(''), tZh), ZH['error.generic'])
  assert.equal(errorText('raw string', tZh), ZH['error.generic'])
})

test('buildApiUrl：前缀、参数编码与空值省略', () => {
  assert.equal(buildApiUrl(API_ROUTES.folders), `${API_PREFIX}/folders`)
  const url = buildApiUrl(API_ROUTES.messages, {
    folder: 'Sent Messages',
    offset: 0,
    unreadOnly: '1',
    query: 'a b&c',
    empty: '',
    skip: undefined,
  })
  assert.ok(url.startsWith(`${API_PREFIX}/messages?`))
  const parsed = new URL(url, 'https://example.test')
  assert.equal(parsed.searchParams.get('folder'), 'Sent Messages')
  assert.equal(parsed.searchParams.get('offset'), '0')
  assert.equal(parsed.searchParams.get('unreadOnly'), '1')
  assert.equal(parsed.searchParams.get('query'), 'a b&c')
  assert.equal(parsed.searchParams.has('empty'), false)
  assert.equal(parsed.searchParams.has('skip'), false)
  const encoded = buildApiUrl(API_ROUTES.attachment, { folder: '草稿 箱', uid: 3, index: 1 })
  assert.ok(encoded.includes('folder=%E8%8D%89%E7%A8%BF+%E7%AE%B1'))
  assert.ok(encoded.includes('uid=3'))
  assert.ok(encoded.includes('index=1'))
})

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

test('api：账户端点方法、JSON 体与响应解包', async () => {
  const account = {
    configured: true,
    address: 'user@qq.com',
    displayName: 'U',
    authCodeSet: true,
    source: 'credentials',
    imapHost: 'imap.qq.com',
    imapPort: 993,
    smtpHost: 'smtp.qq.com',
    smtpPort: 465,
  }
  await withFetch(async (url, init) => {
    if (url.endsWith('/account') && (init.method ?? 'GET') === 'GET') return jsonResponse({ ok: true, account })
    if (url.endsWith('/account/test')) return jsonResponse({ ok: true, result: { ok: true, imap: { ok: true, message: 'IMAP OK' }, smtp: { ok: true, message: 'SMTP OK' } } })
    if (url.endsWith('/account/clear')) return jsonResponse({ ok: true, account: { ...account, configured: false, source: 'none' } })
    if (url.endsWith('/account')) return jsonResponse({ ok: true, account })
    throw new Error(`unexpected ${init.method} ${url}`)
  }, async calls => {
    const fetched = await api.fetchAccount()
    assert.deepEqual(fetched, account)
    assert.equal(calls[0].init.method, 'GET')
    assert.equal(calls[0].init.credentials, 'same-origin')
    assert.equal(calls[0].init.headers, undefined)

    const saved = await api.saveAccount({ address: 'user@qq.com', authCode: 'code', displayName: 'U' })
    assert.deepEqual(saved, account)
    const saveCall = calls[1]
    assert.equal(saveCall.init.method, 'POST')
    assert.equal(saveCall.init.credentials, 'same-origin')
    assert.equal(saveCall.init.headers['content-type'], 'application/json')
    assert.deepEqual(JSON.parse(saveCall.init.body), { address: 'user@qq.com', authCode: 'code', displayName: 'U' })

    const tested = await api.testAccount()
    assert.equal(tested.ok, true)
    assert.equal(calls[2].url, `${API_PREFIX}/account/test`)
    assert.equal(calls[2].init.method, 'POST')
    assert.equal(calls[2].init.body, '{}')
    await api.testAccount({ address: 'form@qq.com', authCode: 'abc' })
    assert.deepEqual(JSON.parse(calls[3].init.body), { address: 'form@qq.com', authCode: 'abc' })

    const cleared = await api.clearAccount()
    assert.equal(cleared.configured, false)
    assert.equal(calls[4].url, `${API_PREFIX}/account/clear`)
    assert.equal(calls[4].init.method, 'POST')
    assert.equal(calls[4].init.body, '{}')
  })
})

test('api：文件夹、列表、读取与更新端点', async () => {
  const message = {
    uid: 7,
    folder: 'INBOX',
    subject: '你好',
    from: [{ name: 'A', address: 'a@qq.com' }],
    to: [],
    date: '2026-01-02T03:04:05.000Z',
    seen: true,
    flagged: false,
    answered: false,
    hasAttachments: false,
    size: 100,
    messageId: '<m@x>',
    inReplyTo: null,
    references: [],
    cc: [],
    bcc: [],
    replyTo: [],
    text: 'hi',
    html: null,
    attachments: [],
  }
  await withFetch(async (url, init) => {
    if (url.includes('/folders')) return jsonResponse({ ok: true, folders: [{ path: 'INBOX', name: 'INBOX', role: 'inbox', delimiter: '/', unread: 1, total: 2 }] })
    if (url.includes('/messages/read')) return jsonResponse({ ok: true, message })
    if (url.includes('/messages/update')) return jsonResponse({ ok: true, result: { action: 'flag', folder: 'INBOX', uid: 7, movedTo: null, deleted: false } })
    if (url.includes('/messages')) return jsonResponse({ ok: true, result: { folder: 'INBOX', total: 2, matched: 1, offset: 25, limit: 25, messages: [message] } })
    throw new Error(`unexpected ${init.method} ${url}`)
  }, async calls => {
    const folders = await api.fetchFolders()
    assert.equal(folders.length, 1)
    assert.equal(calls[0].url, `${API_PREFIX}/folders`)

    const result = await api.fetchMessages({
      folder: 'INBOX',
      limit: 25,
      offset: 25,
      unreadOnly: true,
      query: '你好',
    })
    assert.equal(result.matched, 1)
    const parsed = new URL(calls[1].url, 'https://example.test')
    assert.equal(parsed.pathname, `${API_PREFIX}/messages`)
    assert.equal(parsed.searchParams.get('folder'), 'INBOX')
    assert.equal(parsed.searchParams.get('limit'), '25')
    assert.equal(parsed.searchParams.get('offset'), '25')
    assert.equal(parsed.searchParams.get('unreadOnly'), '1')
    assert.equal(parsed.searchParams.get('query'), '你好')

    await api.fetchMessages({ folder: 'INBOX', limit: 25, offset: 0, unreadOnly: false, query: '' })
    const plain = new URL(calls[2].url, 'https://example.test')
    assert.equal(plain.searchParams.has('unreadOnly'), false)
    assert.equal(plain.searchParams.has('query'), false)
    assert.equal(plain.searchParams.get('offset'), '0')

    const read = await api.readMessage({ folder: 'INBOX', uid: 7, markSeen: true })
    assert.equal(read.subject, '你好')
    assert.equal(calls[3].url, `${API_PREFIX}/messages/read`)
    assert.equal(calls[3].init.method, 'POST')
    assert.deepEqual(JSON.parse(calls[3].init.body), { folder: 'INBOX', uid: 7, markSeen: true })

    const updated = await api.updateMessage({ folder: 'INBOX', uid: 7, action: 'flag' })
    assert.equal(updated.action, 'flag')
    assert.equal(calls[4].url, `${API_PREFIX}/messages/update`)
    assert.deepEqual(JSON.parse(calls[4].init.body), { folder: 'INBOX', uid: 7, action: 'flag' })
  })
})

test('api：草稿、回复预填与发送端点', async () => {
  await withFetch(async (url, init) => {
    if (url.endsWith('/drafts/read')) return jsonResponse({ ok: true, draft: { draftUid: 5, folder: 'Drafts', to: 'a@qq.com', cc: '', bcc: '', subject: 's', text: 't', attachments: [], inReplyTo: null, references: [] } })
    if (url.endsWith('/drafts')) return jsonResponse({ ok: true, result: { uid: 6, folder: 'Drafts', replacedUid: 5, warnings: [] } })
    if (url.endsWith('/reply/prepare')) return jsonResponse({ ok: true, draft: { to: 'a@qq.com', cc: '', bcc: '', subject: 'Re: s', text: '\nquote', attachments: [], inReplyTo: '<m@x>', references: ['<m@x>'], source: { folder: 'INBOX', uid: 7, messageId: '<m@x>' } } })
    if (url.endsWith('/send')) return jsonResponse({ ok: true, result: { messageId: '<new@x>', accepted: ['a@qq.com'], rejected: [], response: '250 OK', savedToSent: true, sentFolder: 'Sent', draftDeleted: true, warnings: [] } })
    throw new Error(`unexpected ${init.method} ${url}`)
  }, async calls => {
    const draft = await api.readDraft({ folder: 'Drafts', uid: 5 })
    assert.equal(draft.draftUid, 5)
    assert.equal(calls[0].url, `${API_PREFIX}/drafts/read`)
    assert.deepEqual(JSON.parse(calls[0].init.body), { folder: 'Drafts', uid: 5 })

    const saved = await api.saveDraft({ to: 'a@qq.com', subject: 's', text: 't', draftUid: 5 })
    assert.equal(saved.uid, 6)
    assert.equal(calls[1].url, `${API_PREFIX}/drafts`)
    assert.equal(JSON.parse(calls[1].init.body).draftUid, 5)

    const prepared = await api.prepareReply({ folder: 'INBOX', uid: 7, mode: 'replyAll', locale: 'zh' })
    assert.equal(prepared.subject, 'Re: s')
    assert.equal(calls[2].url, `${API_PREFIX}/reply/prepare`)
    assert.deepEqual(JSON.parse(calls[2].init.body), { folder: 'INBOX', uid: 7, mode: 'replyAll', locale: 'zh' })

    const sent = await api.send({ to: 'a@qq.com', subject: 's', text: 't', inReplyTo: '<m@x>', references: ['<m@x>'], draftUid: 6, saveToSent: true })
    assert.equal(sent.messageId, '<new@x>')
    assert.equal(calls[3].url, `${API_PREFIX}/send`)
    const body = JSON.parse(calls[3].init.body)
    assert.equal(body.draftUid, 6)
    assert.equal(body.inReplyTo, '<m@x>')
    assert.deepEqual(body.references, ['<m@x>'])
    assert.equal(body.saveToSent, true)
  })
})

test('api：错误信封、非 JSON、非 2xx 与网络失败都抛 ApiError', async () => {
  await withFetch(() => jsonResponse({ ok: false, error: { code: 'NOT_CONFIGURED', message: '尚未配置 QQ 邮箱账户' } }), async () => {
    await assert.rejects(
      () => api.fetchFolders(),
      error => error instanceof ApiError && error.code === 'NOT_CONFIGURED' && error.status === 200 && error.message === '尚未配置 QQ 邮箱账户',
    )
  })

  await withFetch(() => jsonResponse({ ok: false, error: { code: 'FORBIDDEN', message: 'forbidden' } }, 403), async () => {
    await assert.rejects(
      () => api.fetchAccount(),
      error => error instanceof ApiError && error.code === 'FORBIDDEN' && error.status === 403,
    )
  })

  await withFetch(() => new Response('bad gateway', { status: 502 }), async () => {
    await assert.rejects(
      () => api.fetchFolders(),
      error => error instanceof ApiError && error.code === 'HTTP_ERROR' && error.status === 502,
    )
  })

  await withFetch(() => new Response('not json', { status: 200 }), async () => {
    await assert.rejects(
      () => api.fetchFolders(),
      error => error instanceof ApiError && error.code === 'BAD_RESPONSE' && error.status === 200,
    )
  })

  await withFetch(() => { throw new TypeError('fetch failed') }, async () => {
    await assert.rejects(
      () => api.fetchFolders(),
      error => error instanceof ApiError && error.code === 'NETWORK' && error.status === 0,
    )
  })

  // 没有 error 对象但状态非 2xx。
  await withFetch(() => new Response(JSON.stringify({ ok: false }), { status: 500 }), async () => {
    await assert.rejects(
      () => requestJson('/whatever', { method: 'POST', body: {} }),
      error => error instanceof ApiError && error.code === 'HTTP_ERROR' && error.status === 500,
    )
  })
})

test('parseContentDispositionFilename：优先 filename*，退回 filename，处理转义与坏编码', () => {
  assert.equal(
    parseContentDispositionFilename("attachment; filename=\"fallback.txt\"; filename*=UTF-8''%E4%B8%AD%E6%96%87.txt"),
    '中文.txt',
  )
  assert.equal(parseContentDispositionFilename('attachment; filename="my file.txt"'), 'my file.txt')
  assert.equal(parseContentDispositionFilename('attachment; filename=plain.bin'), 'plain.bin')
  assert.equal(parseContentDispositionFilename('attachment; filename="a\\"b.txt"'), 'a"b.txt')
  assert.equal(parseContentDispositionFilename("attachment; filename=\"x.txt\"; filename*=UTF-8''%E0%A4%A"), 'x.txt')
  assert.equal(parseContentDispositionFilename('attachment'), null)
  assert.equal(parseContentDispositionFilename(''), null)
  assert.equal(parseContentDispositionFilename('attachment; filename=""'), null)
})

test('downloadAttachment：同源 fetch Blob、响应头文件名与错误信封', async () => {
  const payload = new TextEncoder().encode('hello attachment')
  await withFetch(async url => {
    if (url.includes('folder=INBOX')) {
      return new Response(payload, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'content-disposition': "attachment; filename=\"fallback.txt\"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.txt",
        },
      })
    }
    return jsonResponse({ ok: false, error: { code: 'NOT_FOUND', message: '附件不存在' } }, 404)
  }, async calls => {
    const result = await downloadAttachment({ folder: 'INBOX', uid: 9, index: 2 }, 'meta.txt')
    assert.equal(result.filename, '报告.txt')
    assert.ok(result.blob instanceof Blob)
    assert.equal(await result.blob.text(), 'hello attachment')
    const url = new URL(calls[0].url, 'https://example.test')
    assert.equal(url.pathname, `${API_PREFIX}/attachment`)
    assert.equal(url.searchParams.get('folder'), 'INBOX')
    assert.equal(url.searchParams.get('uid'), '9')
    assert.equal(url.searchParams.get('index'), '2')
    assert.equal(calls[0].init.credentials, 'same-origin')

    await assert.rejects(
      () => downloadAttachment({ folder: 'TRASH', uid: 9, index: 2 }, 'meta.txt'),
      error => error instanceof ApiError && error.code === 'NOT_FOUND' && error.status === 404 && error.message === '附件不存在',
    )
  })

  // 响应头没有文件名时用调用方兜底名；没有兜底名用 attachment。
  await withFetch(() => new Response('x', { status: 200 }), async () => {
    const result = await downloadAttachment({ folder: 'INBOX', uid: 1, index: 0 }, 'meta.txt')
    assert.equal(result.filename, 'meta.txt')
    const noFallback = await downloadAttachment({ folder: 'INBOX', uid: 1, index: 0 })
    assert.equal(noFallback.filename, 'attachment')
  })

  await withFetch(() => { throw new TypeError('offline') }, async () => {
    await assert.rejects(
      () => downloadAttachment({ folder: 'INBOX', uid: 1, index: 0 }),
      error => error instanceof ApiError && error.code === 'NETWORK',
    )
  })
})
