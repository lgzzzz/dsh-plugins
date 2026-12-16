import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildMimeMessage,
  buildPreparedReply,
  extractMessageIds,
  formatAddress,
  htmlToPlainText,
  normalizeAttachments,
  normalizeMessageId,
  parseAddressInput,
  parseRawMail,
  sanitizeAttachmentFilename,
  sanitizeMailHtml,
} from '../src/host/mime.ts'
import { EmailError } from '../src/host/errors.ts'
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from '../src/protocol.ts'

const b64 = value => Buffer.from(value).toString('base64')

function expectInvalid(fn, pattern) {
  assert.throws(fn, error => {
    assert.ok(error instanceof EmailError, `expected EmailError, got ${String(error)}`)
    assert.equal(error.code, 'INVALID_INPUT')
    if (pattern) assert.match(error.message, pattern)
    return true
  })
}

test('sanitizeMailHtml 去脚本/样式/事件属性，限制链接协议并给链接加 target/rel', () => {
  const raw = [
    '<html><head><title>title</title><style>body{background:url(https://evil.example/x.png)}</style>',
    '<script>window.x = 1</script></head><body>',
    '<p onclick="alert(1)" onmouseover="x()" style="color: red; background-image: url(http://evil/x.png); font-size: 14px">Hello</p>',
    '<script>alert(2)</script>',
    '<a href="https://example.com/a">https</a>',
    '<a href="http://example.com/b" target="_self">http</a>',
    '<a href="mailto:a@example.com">mail</a>',
    '<a href="tel:+8613800000000">tel</a>',
    '<a href="javascript:alert(1)">js</a>',
    '<a href="data:text/html;base64,PHNjcmlwdD4=">data</a>',
    '<a href="//evil.example/x">protocol relative</a>',
    '<a href="/relative">relative</a>',
    '<img src="https://cdn.example/img.png" onerror="alert(3)" alt="remote">',
    '<img src="data:image/png;base64,AAAA" alt="inline">',
    '<iframe src="https://evil.example"></iframe>',
    '<form action="https://evil.example"><input name="x"></form>',
    '<object data="x"></object><embed src="y">',
    '</body></html>',
  ].join('')
  const html = sanitizeMailHtml(raw)
  assert.equal(/<script/i.test(html), false)
  assert.equal(/<style/i.test(html), false)
  assert.equal(/<iframe/i.test(html), false)
  assert.equal(/<form/i.test(html), false)
  assert.equal(/<input/i.test(html), false)
  assert.equal(/<object/i.test(html), false)
  assert.equal(/<embed/i.test(html), false)
  assert.equal(/onclick|onmouseover|onerror/i.test(html), false)
  assert.equal(/javascript:/i.test(html), false)
  assert.equal(/alert\(/i.test(html), false)
  assert.equal(/data:text\/html/i.test(html), false)
  assert.equal(/\/\/evil\.example/.test(html), false)
  assert.equal(/\/relative/.test(html), false)
  assert.equal(/background-image/.test(html), false)
  assert.equal(/style="[^"]*color:\s*red/.test(html), true)
  assert.equal(/font-size:\s*14px/.test(html), true)

  const links = [...html.matchAll(/<a\b[^>]*>/g)].map(match => match[0])
  const withHref = links.filter(tag => tag.includes('href='))
  assert.equal(withHref.length, 4, `allowed hrefs: ${withHref.join(' | ')}`)
  for (const tag of withHref) {
    assert.match(tag, /target="_blank"/)
    assert.match(tag, /rel="noopener noreferrer"/)
  }
  // 被去掉 href 的链接仍保留安全属性，但不能带协议
  for (const tag of links) {
    assert.equal(/javascript:|data:text\/html|protocol relative/.test(tag), false)
  }
  assert.match(html, /href="https:\/\/example\.com\/a"/)
  assert.match(html, /href="http:\/\/example\.com\/b"/)
  assert.match(html, /href="mailto:a@example\.com"/)
  assert.match(html, /href="tel:\+8613800000000"/)
  // 外链图片保留（由客户端 CSP 控制加载），data: 图片允许
  assert.match(html, /<img src="https:\/\/cdn\.example\/img\.png"[^>]*alt="remote"/)
  assert.match(html, /<img src="data:image\/png;base64,AAAA"[^>]*alt="inline"/)
})

test('sanitizeMailHtml 保留云效 Projex 通知邮件的 flex 布局、省略号与圆角样式', () => {
  const raw = [
    '<div class="wrapper" style="background-color: #fff; margin: 0px auto; display: -webkit-flex; display: -ms-flexbox; display: flex; flex-direction: column; align-items: center; padding: 0 4px;">',
    '<div class="titleBox" style="height: 54px; width: 100%; background-color: #0198F1; display: flex; display: -webkit-flex; display: -ms-flexbox; align-items: center; justify-content: center; border-top-left-radius: 8px; border-top-right-radius: 8px;">',
    '<div class="title" style="display: flex; height: inherit; align-items: center; max-width: 100%; min-width: 0; flex: 1">',
    '<span class="projectName" style="margin-left: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: block;">Projex · 云效项目协作</span>',
    '</div><div class="date" style="display: flex; height: inherit; align-items: center; margin-left: 20px;">2026-12-16</div></div></div>',
    '<div class="middleBox" style="height: 100px; width: 100%; display: flex; justify-content: space-between; align-items: center; background-color: #F2FBFF;">',
    '<span class="explain" style="height: 100px; width: 98px; line-height: 100px; display: flex; justify-content: center; min-width: 80px;">事件说明</span></div>',
    '<div class="table" style="width: 100%; background-color: #FFFFFF; border: 1px solid #e9ebf0; border-bottom-left-radius: 8px; border-bottom-right-radius: 8px;">',
    '<div class="tableHead" style="height: 40px; border-bottom: 1px solid #e9ebf0; display: flex;">',
    '<div class="workItemTitle headerFont" style="width: 40%; display: flex; align-items: center; height: 100%; flex-wrap: nowrap; padding: 0 5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"><div style="padding-left: 22px;">工作项标题</div></div>',
    '<div class="designator headerFont" style="display: flex; align-items: center; width: 15%;">负责人</div></div>',
    '<div class="item" style="width: 100%; height: 48px; display: flex; align-items: center;">',
    '<div class="titleContent" style="height: 24px; flex-grow: 1; overflow: hidden; text-overflow: ellipsis; padding-left: 8px !important; box-sizing: border-box;">标题</div>',
    '<img src="https://tcs-devops.aliyuncs.com/avatar.png" alt="" style="height: 16px; flex-shrink: 0;">',
    '</div></div></div>',
  ].join('')
  const html = sanitizeMailHtml(raw)

  // 布局属性全部保留；sanitize-html 复用 postcss 输出，多值 display 与 `!important` 按原顺序保留。
  for (const declaration of [
    'display:-webkit-flex',
    'display:-ms-flexbox',
    'display:flex',
    'flex-direction:column',
    'flex:1',
    'flex-grow:1',
    'flex-shrink:0',
    'flex-wrap:nowrap',
    'align-items:center',
    'justify-content:center',
    'justify-content:space-between',
    'text-overflow:ellipsis',
    'box-sizing:border-box',
    'border-top-left-radius:8px',
    'border-top-right-radius:8px',
    'border-bottom-left-radius:8px',
    'border-bottom-right-radius:8px',
    'padding-left:8px !important',
  ]) {
    assert.ok(html.includes(declaration), `应保留 ${declaration}`)
  }
  // 同一元素上的多条 display 回退声明不丢失、不改序。
  assert.match(html, /class="wrapper" style="[^"]*display:-webkit-flex;display:-ms-flexbox;display:flex;flex-direction:column;align-items:center/)
  // 外链图片仍只通过 img src 保留，样式被清洗后不会新增任何外部资源引用。
  assert.equal((html.match(/\burl\s*\(/gi) ?? []).length, 0)
  assert.equal((html.match(/<img\b/g) ?? []).length, 1)
  assert.match(html, /<img src="https:\/\/tcs-devops\.aliyuncs\.com\/avatar\.png"[^>]*style="height:16px;flex-shrink:0"/)
})

test('sanitizeMailHtml 支持安全的 background 简写与 gap，仍拒绝背景图片引用', () => {
  const html = sanitizeMailHtml([
    '<div style="background: #fff linear-gradient(180deg, #ffffff, #f2fbff); gap: 8px 12px; align-items: center;">安全</div>',
    '<div style="background: url(https://evil.example/bg.png)">危险</div>',
  ].join(''))
  assert.match(html, /style="background:#fff linear-gradient\(180deg, #ffffff, #f2fbff\);gap:8px 12px;align-items:center"/)
  assert.equal(/url\s*\(|evil\.example/i.test(html), false)
})

test('cid: 内联图片转成 data: 且保留非图片附件为普通附件', () => {
  const attachments = [
    { index: 0, filename: 'pic.png', contentType: 'image/png', size: 3, inline: true, content: Buffer.from('png'), cid: 'pic1@x' },
    { index: 1, filename: 'doc.bin', contentType: 'application/octet-stream', size: 3, inline: false, content: Buffer.from('bin'), cid: 'doc@x' },
  ]
  const html = sanitizeMailHtml('<p>x</p><img src="cid:pic1@x" alt="inline"><img src="cid:doc@x"><img src="cid:missing@x">', attachments)
  assert.match(html, /<img src="data:image\/png;base64,/i)
  assert.equal(/cid:/i.test(html), false)
})

test('htmlToPlainText 提取可读文本并解码实体', () => {
  const text = htmlToPlainText('<style>p{}</style><p>第一段 &amp; A</p><p>第二段<br>换行&nbsp;结束</p><script>alert(1)</script>')
  assert.equal(text.includes('alert'), false)
  assert.equal(text, '第一段 & A\n第二段\n换行 结束')
})

test('normalizeAttachments 校验数量、大小、base64 并清洗文件名', () => {
  const ok = normalizeAttachments([
    { filename: '../../路径/中文 附件.txt', contentType: 'text/plain', dataBase64: b64('hello') },
    { filename: 'C:\\temp\\bad<>:"|?*.bin', dataBase64: b64('x') },
  ])
  assert.equal(ok.length, 2)
  assert.equal(ok[0].filename, '中文 附件.txt')
  assert.equal(ok[0].content.toString(), 'hello')
  assert.equal(ok[0].contentType, 'text/plain')
  assert.equal(ok[1].filename, 'bad_______.bin')
  assert.equal(ok[1].contentType, undefined)

  assert.equal(sanitizeAttachmentFilename('', 2), 'attachment-3')
  assert.equal(sanitizeAttachmentFilename('....', 0), 'attachment-1')
  assert.equal(sanitizeAttachmentFilename('a'.repeat(300) + '.pdf', 0).endsWith('.pdf'), true)

  expectInvalid(() => normalizeAttachments([{ filename: 'x.txt', dataBase64: '!!!not base64!!!' }]), /base64/)
  expectInvalid(() => normalizeAttachments([{ filename: 'x.txt' }]), /base64/)
  expectInvalid(() => normalizeAttachments([{ filename: 'x.txt', dataBase64: `data:text/plain;base64,${b64('hi')}` }]), /data:/)
  expectInvalid(() => normalizeAttachments([{ filename: 'x.txt', dataBase64: 'aGVsbG8' }]), /base64/)

  const tooMany = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => ({ filename: `f${i}.txt`, dataBase64: b64('x') }))
  expectInvalid(() => normalizeAttachments(tooMany), /不能超过/)

  const big = Buffer.alloc(MAX_ATTACHMENT_BYTES + 1).toString('base64')
  expectInvalid(() => normalizeAttachments([{ filename: 'big.bin', dataBase64: big }]), /单个附件大小上限/)

  const half = Buffer.alloc(Math.ceil(MAX_TOTAL_ATTACHMENT_BYTES / 2) + 1024).toString('base64')
  expectInvalid(
    () => normalizeAttachments([
      { filename: 'a.bin', dataBase64: half },
      { filename: 'b.bin', dataBase64: half },
    ]),
    /总大小超过上限/,
  )
})

test('邮箱地址解析与格式化', () => {
  const list = parseAddressInput('张三 <zhang@example.com>; 李四 <li@example.com>, plain@example.com', '收件人')
  assert.deepEqual(list, [
    { name: '张三', address: 'zhang@example.com' },
    { name: '李四', address: 'li@example.com' },
    { name: '', address: 'plain@example.com' },
  ])
  assert.deepEqual(parseAddressInput('', '收件人'), [])
  assert.deepEqual(parseAddressInput(undefined, '抄送'), [])
  assert.equal(formatAddress({ name: '张三', address: 'zhang@example.com' }), '张三 <zhang@example.com>')
  assert.equal(formatAddress({ name: '', address: 'plain@example.com' }), 'plain@example.com')
  assert.equal(formatAddress({ name: 'Doe, John', address: 'john@example.com' }), '"Doe, John" <john@example.com>')

  expectInvalid(() => parseAddressInput('not-an-address', '收件人'), /无效/)
  expectInvalid(() => parseAddressInput('a@b.com, also-bad', '收件人'), /无效/)
  expectInvalid(() => parseAddressInput(123, '收件人'), /格式/)
})

test('Message-ID 提取与规范化', () => {
  assert.deepEqual(extractMessageIds('<a@x> <b@y> <a@x>'), ['<a@x>', '<b@y>'])
  assert.deepEqual(extractMessageIds(['<a@x>', '<b@y>']), ['<a@x>', '<b@y>'])
  assert.deepEqual(extractMessageIds('bare@x'), ['<bare@x>'])
  assert.deepEqual(extractMessageIds(''), [])
  assert.equal(normalizeMessageId(' <abc@d> '), '<abc@d>')
  assert.equal(normalizeMessageId(undefined), null)
})

test('buildMimeMessage：中文主题/附件、Bcc 只进信封、引用头与 Message-ID', async () => {
  const attachments = normalizeAttachments([
    { filename: '中文附件.txt', dataBase64: b64('附件内容') },
  ])
  const built = await buildMimeMessage({
    account: { address: 'me@qq.com', displayName: '我的名字' },
    to: parseAddressInput('张三 <zhang@example.com>', '收件人'),
    cc: parseAddressInput('cc@example.com', '抄送'),
    bcc: parseAddressInput('hidden@example.com', '密送'),
    subject: '中文主题测试',
    text: '你好，\n这是正文。',
    attachments,
    inReplyTo: '<prev@example.com>',
    references: ['<root@example.com>', '<prev@example.com>'],
    date: new Date('2024-01-02T03:04:05.000Z'),
  })
  assert.match(built.messageId, /^<[0-9a-f-]+@qq\.com>$/)
  assert.deepEqual(built.envelope, {
    from: 'me@qq.com',
    to: ['zhang@example.com', 'cc@example.com', 'hidden@example.com'],
  })
  const rawText = built.raw.toString('utf8')
  assert.equal(/^Bcc:/mi.test(rawText), false)
  assert.equal(rawText.includes('hidden@example.com'), false)
  assert.match(rawText, /^To: .*zhang@example\.com/mi)
  assert.match(rawText, /^Cc: .*cc@example\.com/mi)
  assert.match(rawText, new RegExp(`^Message-ID: ${built.messageId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'mi'))
  assert.match(rawText, /^In-Reply-To: <prev@example\.com>/mi)
  assert.match(rawText, /^References: <root@example\.com> <prev@example\.com>/mi)

  const parsed = await parseRawMail(built.raw)
  assert.equal(parsed.subject, '中文主题测试')
  assert.deepEqual(parsed.from, [{ name: '我的名字', address: 'me@qq.com' }])
  assert.deepEqual(parsed.to, [
    { name: '张三', address: 'zhang@example.com' },
  ])
  assert.deepEqual(parsed.cc, [{ name: '', address: 'cc@example.com' }])
  assert.deepEqual(parsed.bcc, [])
  assert.equal(parsed.inReplyTo, '<prev@example.com>')
  assert.deepEqual(parsed.references, ['<root@example.com>', '<prev@example.com>'])
  assert.equal(parsed.text.replace(/\r\n/g, '\n'), '你好，\n这是正文。')
  assert.equal(parsed.attachments.length, 1)
  assert.equal(parsed.attachments[0].filename, '中文附件.txt')
  assert.equal(parsed.attachments[0].content.toString(), '附件内容')
  assert.equal(parsed.attachments[0].inline, false)
  assert.equal(parsed.messageId, built.messageId)
})

test('buildMimeMessage：keepBcc 时草稿保留 Bcc 邮件头', async () => {
  const built = await buildMimeMessage({
    account: { address: 'me@qq.com', displayName: '' },
    to: parseAddressInput('to@example.com', '收件人'),
    cc: [],
    bcc: parseAddressInput('draft-bcc@example.com', '密送'),
    subject: '草稿',
    text: '草稿正文',
    attachments: [],
    date: new Date('2024-01-02T03:04:05.000Z'),
    keepBcc: true,
  })
  const rawText = built.raw.toString('utf8')
  assert.match(rawText, /^Bcc: draft-bcc@example\.com/mi)
  const parsed = await parseRawMail(built.raw)
  assert.deepEqual(parsed.bcc, [{ name: '', address: 'draft-bcc@example.com' }])
  assert.deepEqual(built.envelope.to, ['to@example.com', 'draft-bcc@example.com'])
})

const CID_PNG_BASE64 = 'iVBORw0KGgo='
const CHINESE_FILENAME_ENCODED = `=?UTF-8?B?${b64('中文内容.txt')}?=`
const CHINESE_SUBJECT_ENCODED = `=?UTF-8?B?${b64('中文主题')}?=`

function handcraftedMime() {
  return [
    'From: =?UTF-8?B?' + b64('张三') + '?= <zhang@example.com>',
    'To: me@qq.com',
    'Cc: cc@example.com',
    'Reply-To: reply@example.com',
    `Subject: ${CHINESE_SUBJECT_ENCODED}`,
    'Date: Tue, 02 Jan 2024 03:04:05 +0000',
    'Message-ID: <orig@example.com>',
    'In-Reply-To: <prev@example.com>',
    'References: <root@example.com> <prev@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="mix"',
    '',
    '--mix',
    'Content-Type: multipart/related; boundary="rel"',
    '',
    '--rel',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<html><head><style>p{color:red}</style><script>alert(1)</script></head><body>',
    '<p onclick=3D"evil()">Hi <a href=3D"javascript:alert(1)">bad</a> <a href=3D"https://example.com">good</a></p>',
    '<img src=3D"cid:pic1@x"></body></html>',
    '--rel',
    'Content-Type: image/png; name="pic.png"',
    'Content-Transfer-Encoding: base64',
    'Content-ID: <pic1@x>',
    'Content-Disposition: inline; filename="pic.png"',
    '',
    CID_PNG_BASE64,
    '--rel--',
    '--mix',
    `Content-Type: application/octet-stream; name="${CHINESE_FILENAME_ENCODED}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${CHINESE_FILENAME_ENCODED}"`,
    '',
    b64('hello'),
    '--mix--',
    '',
  ].join('\r\n')
}

test('parseRawMail：HTML 消毒、cid 内联图、HTML 回退纯文本、附件索引与头信息', async () => {
  const parsed = await parseRawMail(Buffer.from(handcraftedMime(), 'utf8'))
  assert.equal(parsed.subject, '中文主题')
  assert.deepEqual(parsed.from, [{ name: '张三', address: 'zhang@example.com' }])
  assert.deepEqual(parsed.to, [{ name: '', address: 'me@qq.com' }])
  assert.deepEqual(parsed.cc, [{ name: '', address: 'cc@example.com' }])
  assert.deepEqual(parsed.replyTo, [{ name: '', address: 'reply@example.com' }])
  assert.equal(parsed.messageId, '<orig@example.com>')
  assert.equal(parsed.inReplyTo, '<prev@example.com>')
  assert.deepEqual(parsed.references, ['<root@example.com>', '<prev@example.com>'])
  assert.equal(parsed.date, '2024-01-02T03:04:05.000Z')
  assert.ok(parsed.text.includes('Hi bad good'))

  assert.ok(parsed.html)
  assert.equal(/<script|<style|onclick|javascript:/i.test(parsed.html), false)
  assert.equal(/cid:/i.test(parsed.html), false)
  assert.match(parsed.html, /<img src="data:image\/png;base64,/i)
  assert.match(parsed.html, /href="https:\/\/example\.com"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/)

  assert.equal(parsed.attachments.length, 2)
  assert.deepEqual(parsed.attachments.map(a => ({ index: a.index, filename: a.filename, contentType: a.contentType, inline: a.inline })), [
    { index: 0, filename: 'pic.png', contentType: 'image/png', inline: true },
    { index: 1, filename: '中文内容.txt', contentType: 'text/plain', inline: false },
  ])
  assert.equal(parsed.attachments[0].content.toString('base64'), CID_PNG_BASE64)
  assert.equal(parsed.attachments[1].content.toString(), 'hello')
  assert.equal(parsed.attachments[1].size, 5)
})

test('parseRawMail：纯 HTML 无 text 时提取可读文本；无附件时附件为空数组', async () => {
  const raw = [
    'From: a@example.com',
    'To: b@example.com',
    'Subject: html only',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>Html <b>only</b> body</p><p>Second &amp; line</p>',
  ].join('\r\n')
  const parsed = await parseRawMail(raw)
  assert.equal(parsed.html !== null, true)
  assert.equal(parsed.text, 'Html only body\n\nSecond & line')
  assert.deepEqual(parsed.attachments, [])
  assert.equal(parsed.date, null)
})

function detail(overrides = {}) {
  return {
    uid: 42,
    folder: 'INBOX',
    subject: '测试主题',
    from: [{ name: '张三', address: 'sender@example.com' }],
    to: [{ name: '', address: 'me@qq.com' }, { name: '', address: 'other@example.com' }],
    cc: [{ name: '抄送人', address: 'cc@example.com' }],
    date: '2024-01-02T03:04:05.000Z',
    seen: true,
    flagged: false,
    answered: false,
    hasAttachments: false,
    size: 100,
    messageId: '<orig@example.com>',
    inReplyTo: '<parent@example.com>',
    references: ['<root@example.com>', '<parent@example.com>'],
    bcc: [],
    replyTo: [],
    text: '原始正文第一行\n原始正文第二行',
    html: null,
    attachments: [],
    ...overrides,
  }
}

test('buildPreparedReply：reply / replyAll / forward 的收件人、主题去重、引用头与 locale', () => {
  const message = detail()
  const reply = buildPreparedReply({ message, mode: 'reply', locale: 'zh', accountAddress: 'me@qq.com' })
  assert.equal(reply.to, '张三 <sender@example.com>')
  assert.equal(reply.cc, '')
  assert.equal(reply.subject, 'Re: 测试主题')
  assert.equal(reply.inReplyTo, '<orig@example.com>')
  assert.deepEqual(reply.references, ['<root@example.com>', '<parent@example.com>', '<orig@example.com>'])
  assert.deepEqual(reply.source, { folder: 'INBOX', uid: 42, messageId: '<orig@example.com>' })
  assert.match(reply.text, /原始邮件/)
  assert.match(reply.text, /发件人: 张三 <sender@example\.com>/)
  assert.match(reply.text, /发送时间: 2024-01-02 11:04/)
  assert.match(reply.text, /收件人: me@qq\.com, other@example\.com/)
  assert.match(reply.text, /抄送: 抄送人 <cc@example\.com>/)
  assert.match(reply.text, /主题: 测试主题/)
  assert.match(reply.text, /^> 原始正文第一行\n> 原始正文第二行$/m)

  const withUserText = buildPreparedReply({ message, mode: 'reply', userText: '我同意。', accountAddress: 'me@qq.com' })
  assert.match(withUserText.text, /^我同意。\n\n/)
  assert.ok(withUserText.text.endsWith('> 原始正文第二行'))

  const replyAll = buildPreparedReply({ message, mode: 'replyAll', accountAddress: 'me@qq.com' })
  assert.equal(replyAll.to, '张三 <sender@example.com>')
  assert.equal(replyAll.cc, 'other@example.com, 抄送人 <cc@example.com>')
  assert.equal(replyAll.cc.includes('me@qq.com'), false)
  assert.equal(replyAll.cc.includes('sender@example.com'), false)

  // Reply-To 优先，且 replyAll 不会把回复对象再次放进 Cc
  const withReplyTo = detail({
    replyTo: [{ name: '回复地址', address: 'reply@example.com' }],
    from: [{ name: '张三', address: 'sender@example.com' }],
    to: [{ name: '', address: 'me@qq.com' }],
    cc: [],
  })
  const ra = buildPreparedReply({ message: withReplyTo, mode: 'replyAll', accountAddress: 'me@qq.com' })
  assert.equal(ra.to, '回复地址 <reply@example.com>')
  assert.equal(ra.cc, '张三 <sender@example.com>')
  assert.equal(ra.cc.includes('reply@example.com'), false)

  // 已是 Re: / Fwd: 的主题不重复添加前缀
  assert.equal(buildPreparedReply({ message: detail({ subject: 'Re: 已有前缀' }), mode: 'reply' }).subject, 'Re: 已有前缀')
  assert.equal(buildPreparedReply({ message: detail({ subject: 'RE：全角前缀' }), mode: 'reply' }).subject, 'RE：全角前缀')
  assert.equal(buildPreparedReply({ message: detail({ subject: 'Fwd: 已转发' }), mode: 'forward' }).subject, 'Fwd: 已转发')
  assert.equal(buildPreparedReply({ message: detail({ subject: '' }), mode: 'reply' }).subject, 'Re:')
  assert.equal(buildPreparedReply({ message: detail({ subject: '' }), mode: 'forward' }).subject, 'Fwd:')

  const forward = buildPreparedReply({ message, mode: 'forward', locale: 'zh' })
  assert.equal(forward.to, '')
  assert.equal(forward.cc, '')
  assert.equal(forward.subject, 'Fwd: 测试主题')
  assert.equal(forward.inReplyTo, null)
  assert.deepEqual(forward.references, [])
  assert.match(forward.text, /转发邮件/)

  const english = buildPreparedReply({ message, mode: 'reply', locale: 'en', accountAddress: 'me@qq.com' })
  assert.match(english.text, /-----Original Message-----/)
  assert.match(english.text, /From: 张三 <sender@example\.com>/)
  assert.match(english.text, /Date: 2024-01-02 11:04/)
  assert.match(english.text, /To: me@qq\.com, other@example\.com/)
  assert.match(english.text, /Cc: 抄送人 <cc@example\.com>/)
  assert.match(english.text, /Subject: 测试主题/)
  const enForward = buildPreparedReply({ message, mode: 'forward', locale: 'en' })
  assert.match(enForward.text, /---------- Forwarded message ----------/)

  // 没有日期时给可读占位
  const noDate = buildPreparedReply({ message: detail({ date: null }), mode: 'reply', locale: 'en' })
  assert.match(noDate.text, /Date: Unknown time/)
})

test('cid 内联判定：未显式 Content-Disposition: inline 但正文引用 cid 的图片按内联处理', async () => {
  const raw = [
    'From: sender@example.com',
    'To: me@qq.com',
    'Subject: cid without inline disposition',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="mix"',
    '',
    '--mix',
    'Content-Type: text/html; charset=utf-8',
    '',
    '<p>正文</p><img src="cid:pic-no-disposition@x">',
    '--mix',
    'Content-Type: image/png',
    'Content-ID: <pic-no-disposition@x>',
    'Content-Transfer-Encoding: base64',
    '',
    'iVBORw0KGgo=',
    '--mix--',
    '',
  ].join('\r\n')
  const parsed = await parseRawMail(raw)
  assert.equal(parsed.attachments.length, 1)
  assert.equal(parsed.attachments[0].inline, true)
  assert.match(parsed.html, /src="data:image\/png;base64,/i)
  assert.equal(parsed.html.includes('cid:'), false)
})
