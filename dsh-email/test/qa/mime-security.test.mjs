/**
 * QA 独立验收：MIME 构造/解析、HTML 消毒、Bcc 处理、中文主题与附件、回复引用。
 *
 * 直接测 `src/host/mime.ts` 的纯逻辑（不连真实 QQ）：
 *   - buildMimeMessage：中文主题与附件（RFC 2047/2231）、Bcc 只进 SMTP 信封不进发送邮件头、
 *     草稿例外保留 Bcc；解析回来字段一致；
 *   - parseRawMail：中文、附件元数据、内联图片、HTML 消毒（脚本/事件/危险协议/外链 target/rel）；
 *   - buildPreparedReply：reply / replyAll / forward 的收件人、Re:/Fwd: 去重、引用头、locale；
 *   - sanitizeAttachmentFilename / normalizeAttachments / parseAddressInput 的清洗与上限。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildMimeMessage,
  buildPreparedReply,
  extractMessageIds,
  htmlToPlainText,
  normalizeAttachments,
  normalizeComposeFields,
  parseAddressInput,
  parseRawMail,
  sanitizeAttachmentFilename,
  sanitizeContentType,
  sanitizeMailHtml,
} from '../../src/host/mime.ts'
import { EmailError } from '../../src/host/errors.ts'
import { MAX_ATTACHMENTS } from '../../src/protocol.ts'

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64')

/** 一封带中文、内联图、附件与恶意 HTML 的原始 MIME。 */
function rawWithMaliciousHtml() {
  const text = '纯文本正文\n第二行'
  const html = [
    '<p onclick="steal()">你好 <a href="https://example.com/x">正常链接</a>',
    '<a href="javascript:alert(1)">危险链接</a>',
    '<a href="mailto:a@qq.com">写信</a></p>',
    '<script>alert("xss")</script>',
    '<img src="cid:pic1@qq.com" onerror="evil()">',
    '<img src="https://example.com/ext.png">',
    '<img src="data:text/html;base64,PHNjcmlwdD4=">',
    '<div style="color:red;background:url(javascript:alert(1))">带样式</div>',
    '<iframe src="https://evil.example"></iframe>',
    '<form action="https://evil.example"><input name="x"></form>',
    '<style>body{background:url(https://evil.example/x.png)}</style>',
  ].join('')
  const pdfBytes = Buffer.from('%PDF-1.4 qa attachment bytes')
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  const encodedPdfName = encodeURIComponent('测试 附件.pdf')
  const subject = b64('测试邮件主题')
  const raw = [
    'From: =?UTF-8?B?' + b64('发件人') + '?= <sender@qq.com>',
    'To: =?UTF-8?B?' + b64('收件人') + '?= <user@qq.com>',
    'Cc: cc@qq.com',
    'Reply-To: reply@qq.com',
    'Subject: =?UTF-8?B?' + subject + '?=',
    'Date: Tue, 15 Dec 2026 08:00:00 +0800',
    'Message-ID: <msg-42@qq.com>',
    'In-Reply-To: <prev@qq.com>',
    'References: <root@qq.com> <prev@qq.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="mix"',
    '',
    '--mix',
    'Content-Type: multipart/related; boundary="rel"',
    '',
    '--rel',
    'Content-Type: multipart/alternative; boundary="alt"',
    '',
    '--alt',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(text),
    '--alt',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64(html),
    '--alt--',
    '--rel',
    'Content-Type: image/png; name="inline.png"',
    'Content-Transfer-Encoding: base64',
    'Content-ID: <pic1@qq.com>',
    'Content-Disposition: inline; filename="inline.png"',
    '',
    pngBytes.toString('base64'),
    '--rel--',
    '--mix',
    'Content-Type: application/pdf',
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename*=UTF-8''${encodedPdfName}`,
    '',
    pdfBytes.toString('base64'),
    '--mix--',
    '',
  ].join('\r\n')
  return { raw, text, html, pdfBytes, pngBytes }
}

test('parseRawMail：中文主题/地址、附件元数据、内联图与 HTML 消毒', async () => {
  const fixture = rawWithMaliciousHtml()
  const parsed = await parseRawMail(fixture.raw)

  assert.equal(parsed.subject, '测试邮件主题')
  assert.deepEqual(parsed.from, [{ name: '发件人', address: 'sender@qq.com' }])
  assert.deepEqual(parsed.to, [{ name: '收件人', address: 'user@qq.com' }])
  assert.deepEqual(parsed.cc, [{ name: '', address: 'cc@qq.com' }])
  assert.deepEqual(parsed.replyTo, [{ name: '', address: 'reply@qq.com' }])
  assert.equal(parsed.date, '2026-12-15T00:00:00.000Z')
  assert.equal(parsed.messageId, '<msg-42@qq.com>')
  assert.equal(parsed.inReplyTo, '<prev@qq.com>')
  assert.deepEqual(parsed.references, ['<root@qq.com>', '<prev@qq.com>'])
  assert.equal(parsed.text.replace(/\r\n/g, '\n').trim(), fixture.text)

  // 附件：中文文件名（RFC 2231）、大小、内联标记；内联图在前、PDF 在后（或反之，按名字找）。
  assert.equal(parsed.attachments.length, 2)
  const pdf = parsed.attachments.find((item) => item.filename === '测试 附件.pdf')
  const image = parsed.attachments.find((item) => item.filename === 'inline.png')
  assert.ok(pdf !== undefined, '中文附件名应保留')
  assert.ok(image !== undefined, '内联图应有文件名')
  assert.equal(pdf.inline, false)
  assert.equal(image.inline, true)
  assert.equal(pdf.contentType, 'application/pdf')
  assert.equal(image.contentType, 'image/png')
  assert.equal(pdf.size, fixture.pdfBytes.length)
  assert.equal(image.size, fixture.pngBytes.length)
  assert.deepEqual(pdf.content, fixture.pdfBytes)
  assert.deepEqual(image.content, fixture.pngBytes)
  // index 稳定且与数组位置一致。
  assert.deepEqual(parsed.attachments.map((item) => item.index), parsed.attachments.map((_, index) => index))
  // 内联图带 cid；普通附件没有。
  assert.equal(image.cid, 'pic1@qq.com')
  assert.equal(pdf.cid, null)

  const html = parsed.html ?? ''
  // 恶意内容被移除。
  assert.ok(!html.includes('<script'), 'script 标签应移除')
  assert.ok(!html.includes('alert("xss")'), 'script 内容不应保留')
  assert.ok(!/onerror|onclick/i.test(html), '事件属性应移除')
  assert.ok(!html.includes('javascript:'), 'javascript: 协议应移除')
  assert.ok(!html.includes('<iframe'), 'iframe 应移除')
  assert.ok(!html.includes('<form'), 'form 应移除')
  assert.ok(!html.includes('evil.example'), 'iframe/form/style 里的恶意地址不应保留')
  assert.ok(!html.includes('data:text/html'), '非图片 data: 应移除')
  assert.ok(!html.includes('cid:'), 'cid: 内联图应转成 data: URL')

  // 正常内容与安全属性保留。
  assert.ok(html.includes('data:image/png;base64,'), 'cid 内联图应转成 data:image/png;base64')
  assert.ok(/<img[^>]+src="https:\/\/example\.com\/ext\.png"/.test(html), '外链图片保留（由界面决定是否加载）')
  assert.ok(/<a[^>]+href="https:\/\/example\.com\/x"[^>]*>/.test(html))
  assert.match(html, /<a[^>]*href="https:\/\/example\.com\/x"[^>]*target="_blank"[^>]*rel="noopener noreferrer"|<a[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*href="https:\/\/example\.com\/x"/)
  assert.match(html, /<a[^>]*href="mailto:a@qq\.com"[^>]*>/)
  assert.ok(/<a[^>]*href="mailto:a@qq\.com"[^>]*target="_blank"/.test(html), 'mailto 链接也带 target=_blank')
  assert.ok(/color:\s*red/.test(html), '安全的内联样式可保留')
  assert.ok(!/url\s*\(/i.test(html), '样式里的 url() 应移除')
})

test('sanitizeMailHtml：危险协议 / 事件 / 样式 / 标签，以及无附件时 cid 处理', () => {
  const dirty = [
    '<p>Hello <strong>world</strong></p>',
    '<a href="http://ok.example/a" onclick="x()">http</a>',
    '<a href="tel:12345">tel</a>',
    '<a href="//protocol-relative.example">rel</a>',
    '<a href="data:text/html,evil">data</a>',
    '<a href="vbscript:msgbox(1)">vb</a>',
    '<img src="cid:missing@x" alt="missing">',
    '<img src="https://ok.example/i.png" onload="x()">',
    '<svg onload="x()"><circle /></svg>',
    '<object data="x"></object><embed src="x">',
    '<base href="https://evil.example/">',
  ].join('')
  const out = sanitizeMailHtml(dirty)
  assert.ok(out.includes('<strong>world</strong>'))
  assert.ok(out.includes('href="http://ok.example/a"'))
  assert.ok(out.includes('href="tel:12345"'))
  assert.ok(!out.includes('protocol-relative.example'), '协议相对链接应移除')
  assert.ok(!out.includes('data:text/html'), 'data: 链接应移除')
  assert.ok(!out.includes('vbscript'), 'vbscript: 应移除')
  assert.ok(!out.includes('onclick') && !out.includes('onload'), '事件属性应移除')
  assert.ok(!out.includes('<svg') && !out.includes('<object') && !out.includes('<embed') && !out.includes('<base'), '危险标签应移除')
  assert.ok(out.includes('alt="missing"') && !out.includes('cid:missing'), '无对应内联图时 cid: 不应保留为 src')
  assert.match(out, /<a[^>]*href="http:\/\/ok\.example\/a"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/)
  assert.equal(sanitizeMailHtml(''), '')
  assert.equal(sanitizeMailHtml(123), '')
})

test('sanitizeMailHtml：新增布局属性不放宽安全边界，危险值/定位属性仍被拒绝', () => {
  const dangerous = [
    'background: url(https://evil.example/x.png)',
    "background: url('https://evil.example/x.png')",
    "background: image-set('https://evil.example/x.png' 1x)",
    "background: -webkit-image-set('https://evil.example/x.png' 1x)",
    "background: image('https://evil.example/x.png')",
    "background: cross-fade(url(https://evil.example/x.png), red)",
    'background: element(#x)',
    'background: paint(foo)',
    "background: URL('https://evil.example/x.png')",
    'background: u\\72l(//evil.example/x.png)',
    'background: url/**/(//evil.example/x.png)',
    // 值里的换行不能绕过黑名单扫描（旧实现用 `.*` 不跨行）。
    "background: linear-gradient(\nred, blue), url(//evil.example/x.png)",
    "background: linear-gradient(\nred, blue), image-set('//evil.example/x.png' 1x)",
    "background: linear-gradient(red, blue),\nurl(//evil.example/x.png)",
    'flex: expression(alert(1))',
    'align-items: url(https://evil.example/x.png)',
    'flex-direction: var(--x, url(https://evil.example/x.png))',
    'text-overflow: url(https://evil.example/x.png)',
    'box-sizing: url(https://evil.example/x.png)',
    'behavior: url(https://evil.example/x.htc)',
    '-moz-binding: url(https://evil.example/x.xml#x)',
    'padding-left: 8px; background: url(https://evil.example/x.png)',
  ]
  for (const style of dangerous) {
    const out = sanitizeMailHtml(`<div style="${style}">x</div>`)
    assert.equal(
      /url\s*\(|image-set|image\(|cross-fade|element\(|paint\(|expression\(|javascript:|evil\.example/i.test(out),
      false,
      `危险样式应被拒绝: ${style} -> ${out}`,
    )
  }

  // 定位/层级/变换属性仍不在白名单中，避免邮件内容覆盖或劫持宿主界面。
  const positioned = sanitizeMailHtml(
    '<div style="position: fixed; top: 0; left: 0; right: 0; bottom: 0; z-index: 9999; inset: 0; transform: translate(10px); pointer-events: none; opacity: 0; display: flex !important;">x</div>',
  )
  assert.equal(positioned, '<div style="display:flex !important">x</div>')

  // 新增的布局属性在安全值时正常保留。
  const safe = sanitizeMailHtml(
    '<div style="flex: 1 0 auto; flex-direction: row; flex-wrap: wrap; flex-grow: 1; flex-shrink: 0; flex-basis: 50%; order: 2; align-items: center; align-self: flex-start; justify-content: space-between; gap: 8px 12px; text-overflow: ellipsis; box-sizing: border-box; background: #fff linear-gradient(180deg, #fff, #f2fbff); border-top-left-radius: 8px;">x</div>',
  )
  for (const declaration of [
    'flex:1 0 auto',
    'flex-direction:row',
    'flex-wrap:wrap',
    'flex-grow:1',
    'flex-shrink:0',
    'flex-basis:50%',
    'order:2',
    'align-items:center',
    'align-self:flex-start',
    'justify-content:space-between',
    'gap:8px 12px',
    'text-overflow:ellipsis',
    'box-sizing:border-box',
    'background:#fff linear-gradient(180deg, #fff, #f2fbff)',
    'border-top-left-radius:8px',
  ]) {
    assert.ok(safe.includes(declaration), `安全样式应保留 ${declaration} -> ${safe}`)
  }

  // 不新增外部资源请求面：只有正常的 img src 能留下外部地址，样式里的外部引用全部消失。
  const mixed = sanitizeMailHtml([
    '<div style="background: url(https://evil.example/a.png)">1</div>',
    '<div style="background: image-set(\'https://evil.example/b.png\' 1x)">2</div>',
    '<div style="flex: 1; background-color: #fff">3</div>',
    '<img src="https://cdn.example/ok.png" alt="" style="flex-shrink: 0">',
  ].join(''))
  assert.equal(/evil\.example/.test(mixed), false)
  assert.deepEqual(mixed.match(/https?:\/\/[^"' ]+/g), ['https://cdn.example/ok.png'])
  assert.match(mixed, /style="flex:1;background-color:#fff"/)
  assert.match(mixed, /<img src="https:\/\/cdn\.example\/ok\.png"[^>]*style="flex-shrink:0"/)
})

test('htmlToPlainText：保留换行与实体解码，删除脚本与危险链接文本内容', () => {
  const text = htmlToPlainText(
    '<h1>标题</h1><p>第一段 &amp; &lt;tag&gt; &#x4e2d;&#25991;</p><script>bad()</script>'
    + '<p>第二行<br>换行后</p><ul><li>项目一</li><li>项目二</li></ul>'
    + '<a href="https://x.example">链接</a><a href="javascript:bad()">坏链接</a>',
  )
  assert.ok(text.includes('标题'))
  assert.ok(text.includes('第一段 & <tag> 中文'))
  assert.ok(!text.includes('bad()'), 'script 内容不应进入纯文本')
  assert.ok(text.includes('\n换行后'), 'br 应转成换行')
  assert.ok(/-\s*项目一/.test(text), '列表项应保留')
  assert.ok(text.includes('链接'))
  assert.ok(text.includes('坏链接'), '链接文字保留但协议被移除')
  assert.ok(!text.includes('javascript:'))
  assert.equal(htmlToPlainText(''), '')
})

test('buildMimeMessage：中文主题/附件可解析回来；发送时 Bcc 只进信封不进邮件头', async () => {
  const attachmentBytes = Buffer.from('%PDF-1.4 中文附件内容')
  const built = await buildMimeMessage({
    account: { address: 'user@qq.com', displayName: '用户' },
    to: [{ name: '收件人', address: 'to@qq.com' }],
    cc: [{ name: '', address: 'cc@qq.com' }],
    bcc: [{ name: '密送人', address: 'bcc@qq.com' }],
    subject: '中文主题 测试',
    text: '邮件正文第一行\n第二行',
    attachments: [{ filename: '测试 附件.pdf', contentType: 'application/pdf', content: attachmentBytes }],
    inReplyTo: '<prev@qq.com>',
    references: ['<root@qq.com>', '<prev@qq.com>'],
    date: new Date('2026-12-15T08:00:00.000Z'),
  })
  const rawText = built.raw.toString('utf8')

  // 信封包含 To / Cc / Bcc。
  assert.deepEqual(built.envelope.to, ['to@qq.com', 'cc@qq.com', 'bcc@qq.com'])
  assert.equal(built.envelope.from, 'user@qq.com')
  assert.match(built.messageId, /^<[^<>@]+@qq\.com>$/)

  // 发送邮件头：没有 Bcc 头，正文/头部里也不出现 bcc 地址。
  assert.equal(/^bcc:/im.test(rawText), false, '发送的 MIME 不应包含 Bcc 头')
  assert.ok(!rawText.includes('bcc@qq.com'), 'Bcc 地址不应出现在原始 MIME 的任何位置')
  assert.match(rawText, /^To:/m)
  assert.match(rawText, /^Cc:/m)
  assert.match(rawText, /^In-Reply-To:\s*<prev@qq\.com>/m)
  assert.match(rawText, /^References:\s*.*<root@qq\.com>.*<prev@qq\.com>/m)
  assert.ok(!/[\u4e00-\u9fff]/.test(rawText.split('\r\n\r\n')[0].replace(/=\?UTF-8\?[bB]\?[^?]+\?=/g, '')), '头部中文应被编码（RFC 2047/2231）')

  // 解析回来：中文主题、正文、附件、引用头都正确。
  const parsed = await parseRawMail(built.raw)
  assert.equal(parsed.subject, '中文主题 测试')
  assert.deepEqual(parsed.to, [{ name: '收件人', address: 'to@qq.com' }])
  assert.deepEqual(parsed.cc, [{ name: '', address: 'cc@qq.com' }])
  assert.deepEqual(parsed.bcc, [], '发送副本解析不应看到 Bcc（它不在邮件头里）')
  assert.equal(parsed.inReplyTo, '<prev@qq.com>')
  assert.deepEqual(parsed.references, ['<root@qq.com>', '<prev@qq.com>'])
  assert.ok(parsed.text.includes('邮件正文第一行'))
  assert.equal(parsed.attachments.length, 1)
  assert.equal(parsed.attachments[0].filename, '测试 附件.pdf')
  assert.equal(parsed.attachments[0].contentType, 'application/pdf')
  assert.deepEqual(parsed.attachments[0].content, attachmentBytes)

  // 草稿例外：keepBcc=true 时保留 Bcc 头以便再次编辑。
  const draft = await buildMimeMessage({
    account: { address: 'user@qq.com', displayName: '' },
    to: [{ name: '', address: 'to@qq.com' }],
    cc: [],
    bcc: [{ name: '', address: 'bcc@qq.com' }],
    subject: '草稿',
    text: '正文',
    attachments: [],
    keepBcc: true,
  })
  const draftText = draft.raw.toString('utf8')
  assert.match(draftText, /^Bcc:.*bcc@qq\.com/m, '草稿应保留 Bcc 头')
  const parsedDraft = await parseRawMail(draft.raw)
  assert.deepEqual(parsedDraft.bcc, [{ name: '', address: 'bcc@qq.com' }])
  assert.ok(draft.envelope.to.includes('bcc@qq.com'))
})

test('sanitizeAttachmentFilename：中文保留、路径与控制字符清洗、非法字符替换、空名兜底', () => {
  assert.equal(sanitizeAttachmentFilename('测试 附件.pdf'), '测试 附件.pdf')
  assert.equal(sanitizeAttachmentFilename('../../etc/passwd'), 'passwd')
  assert.equal(sanitizeAttachmentFilename('C:\\Users\\x\\报告.docx'), '报告.docx')
  assert.equal(sanitizeAttachmentFilename('a\u0000b\r\nc.txt'), 'abc.txt')
  assert.equal(sanitizeAttachmentFilename('bad<>:"|?*name.txt'), 'bad_______name.txt')
  assert.equal(sanitizeAttachmentFilename(''), 'attachment-1')
  assert.equal(sanitizeAttachmentFilename(undefined, 2), 'attachment-3')
  assert.equal(sanitizeAttachmentFilename('...hidden'), 'hidden')
  assert.equal(sanitizeAttachmentFilename('trailing. '), 'trailing')
  const long = sanitizeAttachmentFilename(`${'长'.repeat(300)}.pdf`)
  assert.ok(long.length <= 180, `文件名应截断到 180 字符以内（实际 ${long.length}）`)
  assert.ok(long.endsWith('.pdf'), '截断应保留扩展名')
})

test('normalizeAttachments：base64 校验、数量与大小上限、文件名清洗与内容类型缺省', () => {
  const ok = normalizeAttachments([
    { filename: '../目录/测试.txt', contentType: ' text/plain ', dataBase64: b64('hello') },
    { filename: '无类型.bin', dataBase64: b64('abc') },
  ])
  assert.equal(ok.length, 2)
  assert.equal(ok[0].filename, '测试.txt')
  assert.equal(ok[0].contentType, 'text/plain')
  assert.deepEqual(ok[0].content, Buffer.from('hello'))
  assert.equal(ok[1].contentType, undefined)
  assert.deepEqual(ok[1].content, Buffer.from('abc'))
  assert.deepEqual(normalizeAttachments(undefined), [])
  assert.deepEqual(normalizeAttachments(null), [])

  const bad = [
    'not-array',
    [{ filename: 'x.txt', dataBase64: 'not base64 @@@' }],
    [{ filename: 'x.txt', dataBase64: 'a' }],
    [{ filename: 'x.txt', dataBase64: `data:application/octet-stream;base64,${b64('abc')}` }],
    [{ filename: 'x.txt', dataBase64: 'aGVsbG8' }],
    [null],
    Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => ({ filename: `a${i}.txt`, dataBase64: b64('x') })),
  ]
  for (const input of bad) {
    assert.throws(() => normalizeAttachments(input), (error) => {
      assert.ok(error instanceof EmailError)
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    })
  }

  // 单个附件超过 20 MiB：用合法 base64 构造略超上限的字符串。
  const tooBig = 'A'.repeat(27_962_032) // 解码后 20 MiB + 4 字节
  assert.throws(
    () => normalizeAttachments([{ filename: 'big.bin', dataBase64: tooBig }]),
    (error) => error instanceof EmailError && error.code === 'INVALID_INPUT' && /大小上限/.test(error.message),
  )
})

test('sanitizeContentType：清洗非法 MIME 类型与控制字符，构造时不污染邮件头', async () => {
  assert.equal(sanitizeContentType(' text/plain '), 'text/plain')
  assert.equal(sanitizeContentType('application/pdf; name="a.pdf"'), 'application/pdf; name="a.pdf"')
  assert.equal(sanitizeContentType('text/plain\r\nX-Inject: yes'), undefined)
  assert.equal(sanitizeContentType('text/plain\0'), undefined)
  assert.equal(sanitizeContentType('not a mime type'), undefined)
  assert.equal(sanitizeContentType(''), undefined)

  const [cleaned] = normalizeAttachments([
    { filename: 'a.txt', contentType: 'text/plain\r\nX-Evil: 1', dataBase64: b64('x') },
  ])
  assert.equal(cleaned.contentType, undefined)
  const built = await buildMimeMessage({
    account: { address: 'me@qq.com', displayName: '' },
    to: [{ name: '', address: 'a@example.com' }],
    cc: [],
    bcc: [],
    subject: 's',
    text: 'b',
    attachments: [{ filename: 'a.txt', contentType: 'text/plain\r\nX-Evil: 1', content: Buffer.from('x') }],
    keepBcc: false,
  })
  const raw = built.raw.toString('utf8')
  assert.equal(raw.includes('X-Evil'), false)
  assert.equal(/^X-Evil:/mi.test(raw), false)
})

test('parseAddressInput / normalizeComposeFields：中英文地址、分号/逗号、非法地址报错', () => {
  const list = parseAddressInput('张三 <a@qq.com>, b@qq.com; c@qq.com', '收件人')
  assert.deepEqual(list, [
    { name: '张三', address: 'a@qq.com' },
    { name: '', address: 'b@qq.com' },
    { name: '', address: 'c@qq.com' },
  ])
  assert.deepEqual(parseAddressInput('  ', '收件人'), [])
  assert.deepEqual(parseAddressInput(undefined, '收件人'), [])
  for (const bad of ['不是地址', 'a@qq.com, bad@@', 42]) {
    assert.throws(() => parseAddressInput(bad, '收件人'), (error) => {
      assert.ok(error instanceof EmailError)
      assert.equal(error.code, 'INVALID_INPUT')
      return true
    })
  }
  // 地址输入含 CR / LF / NUL 在入口直接拒绝，避免 addressparser 重组成错误收件人。
  for (const bad of [
    '"恶意\r\nX-Evil: 1" <a@qq.com>',
    'a@qq.com\r\nBcc: evil@example.com',
    'a@qq.com\nBcc: evil@example.com',
    'a@qq.com\0b@qq.com',
  ]) {
    assert.throws(() => parseAddressInput(bad, '收件人'), (error) => {
      assert.ok(error instanceof EmailError)
      assert.equal(error.code, 'INVALID_INPUT')
      assert.match(error.message, /换行|控制字符/)
      return true
    })
  }

  const fields = normalizeComposeFields({
    to: 'a@qq.com',
    cc: '',
    bcc: 'b@qq.com',
    subject: '  主题  ',
    text: '  正文保留空白 ',
    attachments: [{ filename: 'a.txt', dataBase64: b64('x') }],
    inReplyTo: 'msg@qq.com',
    references: 'root@qq.com <root@qq.com> <second@qq.com>',
  })
  assert.deepEqual(fields.to, [{ name: '', address: 'a@qq.com' }])
  assert.deepEqual(fields.cc, [])
  assert.deepEqual(fields.bcc, [{ name: '', address: 'b@qq.com' }])
  assert.equal(fields.subject, '主题')
  assert.equal(fields.text, '  正文保留空白 ')
  assert.equal(fields.attachments.length, 1)
  assert.equal(fields.inReplyTo, '<msg@qq.com>')
  assert.deepEqual(fields.references, ['<root@qq.com>', '<second@qq.com>'])
  assert.deepEqual(extractMessageIds('<a@x> <b@x> <a@x>'), ['<a@x>', '<b@x>'])
})

test('buildPreparedReply：reply / replyAll / forward 的收件人、主题去重、引用头与 locale', () => {
  const message = {
    uid: 42,
    folder: 'INBOX',
    subject: '季度 报告',
    from: [{ name: '发件人', address: 'sender@qq.com' }],
    to: [
      { name: '', address: 'user@qq.com' },
      { name: '', address: 'other@qq.com' },
    ],
    cc: [{ name: '', address: 'cc@qq.com' }],
    bcc: [],
    replyTo: [],
    date: '2026-12-15T08:00:00.000Z',
    seen: false,
    flagged: false,
    answered: false,
    hasAttachments: false,
    size: 100,
    messageId: '<msg-42@qq.com>',
    inReplyTo: null,
    references: ['<root@qq.com>'],
    text: '原文第一行\n原文第二行',
    html: null,
    attachments: [],
  }
  const base = {
    message,
    mode: 'reply',
    locale: 'zh',
    accountAddress: 'user@qq.com',
    userText: '收到，谢谢。',
  }

  const reply = buildPreparedReply(base)
  assert.equal(reply.to, '发件人 <sender@qq.com>')
  assert.equal(reply.cc, '')
  assert.equal(reply.bcc, '')
  assert.equal(reply.subject, 'Re: 季度 报告')
  assert.equal(reply.inReplyTo, '<msg-42@qq.com>')
  assert.deepEqual(reply.references, ['<root@qq.com>', '<msg-42@qq.com>'])
  assert.deepEqual(reply.source, { folder: 'INBOX', uid: 42, messageId: '<msg-42@qq.com>' })
  assert.deepEqual(reply.attachments, [])
  assert.ok(reply.text.startsWith('收到，谢谢。\n\n'), '用户新内容应在引用前')
  assert.ok(reply.text.includes('原始邮件'), '中文引用头')
  assert.ok(reply.text.includes('发件人: 发件人 <sender@qq.com>'))
  assert.ok(reply.text.includes('主题: 季度 报告'))
  assert.ok(reply.text.includes('> 原文第一行'), '原文应加 > 引用')
  assert.ok(reply.text.includes('> 原文第二行'))

  // 没有用户新文本时只有引用。
  const quoteOnly = buildPreparedReply({ ...base, userText: '' })
  assert.ok(quoteOnly.text.startsWith('------------------ 原始邮件'), '无新文本时以引用开头')

  // replyAll：排除自己与主收件人，去重合并 replyTo/from/to/cc。
  const all = buildPreparedReply({ ...base, mode: 'replyAll' })
  assert.equal(all.to, '发件人 <sender@qq.com>')
  const ccAddresses = all.cc.split(', ').sort()
  assert.deepEqual(ccAddresses, ['cc@qq.com', 'other@qq.com'], 'replyAll 抄送应去重并排除自己与主收件人')

  // replyAll 时优先 replyTo 作为主收件人。
  const withReplyTo = buildPreparedReply({
    ...base,
    mode: 'replyAll',
    message: { ...message, replyTo: [{ name: '', address: 'reply@qq.com' }] },
  })
  assert.equal(withReplyTo.to, 'reply@qq.com')
  assert.ok(!withReplyTo.cc.includes('reply@qq.com'), 'replyTo 不应同时出现在 cc')

  // 已带 Re: 的主题不重复加前缀；大小写与中文前缀。
  assert.equal(buildPreparedReply({ ...base, message: { ...message, subject: 'Re: 季度 报告' } }).subject, 'Re: 季度 报告')
  assert.equal(buildPreparedReply({ ...base, message: { ...message, subject: 'RE:季度 报告' } }).subject, 'RE:季度 报告')
  assert.equal(buildPreparedReply({ ...base, message: { ...message, subject: '回复：季度 报告' } }).subject, '回复：季度 报告')
  assert.equal(buildPreparedReply({ ...base, message: { ...message, subject: '' } }).subject, 'Re:')

  // forward：不填收件人、主题 Fwd: 去重、不带 In-Reply-To / References、英文引用头。
  const forward = buildPreparedReply({ ...base, mode: 'forward', locale: 'en', userText: 'FYI' })
  assert.equal(forward.to, '')
  assert.equal(forward.subject, 'Fwd: 季度 报告')
  assert.equal(forward.inReplyTo, null)
  assert.deepEqual(forward.references, [])
  assert.ok(forward.text.includes('Forwarded message'))
  assert.ok(forward.text.includes('From: 发件人 <sender@qq.com>'))
  assert.ok(forward.text.includes('Subject: 季度 报告'))
  assert.ok(forward.text.includes('FYI\n\n'))
  assert.equal(buildPreparedReply({ ...base, mode: 'forward', message: { ...message, subject: 'Fwd: 季度 报告' } }).subject, 'Fwd: 季度 报告')
  assert.equal(buildPreparedReply({ ...base, mode: 'forward', message: { ...message, subject: 'Fwd:季度 报告' } }).subject, 'Fwd:季度 报告')
  assert.equal(buildPreparedReply({ ...base, mode: 'forward', message: { ...message, subject: '' } }).subject, 'Fwd:')

  // 原邮件没有 messageId：inReplyTo=null，references 仍保留原 references。
  const noId = buildPreparedReply({ ...base, message: { ...message, messageId: null } })
  assert.equal(noId.inReplyTo, null)
  assert.deepEqual(noId.references, ['<root@qq.com>'])
})
