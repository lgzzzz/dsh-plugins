/**
 * 悬停 Markdown 安全渲染测试（不依赖 DOM）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  HOVER_SANITIZE_CONFIG,
  escapeHtml,
  renderHoverHtml,
  renderHoverMarkdown,
  sanitizeHoverHtml,
} from '../../../src/client/editor/hover-markdown.ts'

test('hover: 普通 Markdown 正常渲染', () => {
  const html = renderHoverMarkdown('**bold** and `code`\n\n```go\nfunc main() {}\n```')
  assert.match(html, /<strong>bold<\/strong>/)
  assert.match(html, /<code>code<\/code>/)
  assert.match(html, /<pre><code class="language-go">/)
  assert.match(html, /func main\(\) \{\}/)
})

test('hover: 原始 HTML 被转义，脚本不成为标签', () => {
  const html = renderHoverMarkdown('<script>alert(1)</script>')
  assert.equal(html.includes('<script'), false)
  assert.equal(html.includes('</script>'), false)
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)

  const inline = renderHoverMarkdown('text <img src=x onerror=alert(1)> tail')
  assert.equal(inline.includes('<img'), false)
  assert.match(inline, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.equal(inline.includes('<style'), false)
})

test('hover: 危险链接无 href、无 a 标签，图片只保留 alt 文本', () => {
  const link = renderHoverMarkdown('[click](javascript:alert(1))')
  assert.equal(link.includes('<a'), false)
  assert.equal(link.includes('href'), false)
  assert.equal(link.includes('javascript:'), false)
  assert.match(link, /click/)

  const autolink = renderHoverMarkdown('<https://example.com/path>')
  assert.equal(autolink.includes('href'), false)
  assert.equal(autolink.includes('<a'), false)

  const image = renderHoverMarkdown('![logo](https://example.com/logo.png)')
  assert.equal(image.includes('<img'), false)
  assert.equal(image.includes('src='), false)
  assert.match(image, /logo/)
})

test('hover: 代码围栏里的 HTML 被转义', () => {
  const html = renderHoverMarkdown('```html\n<b>x</b>&y\n```')
  assert.equal(html.includes('<b>'), false)
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;&amp;y/)
})

test('hover: 空输入与空白输入返回空串', () => {
  assert.equal(renderHoverMarkdown(''), '')
  assert.equal(renderHoverMarkdown('   \n\t '), '')
  assert.equal(renderHoverMarkdown(null), '')
})

test('hover: escapeHtml 转义特殊字符', () => {
  assert.equal(escapeHtml('<a href="x">&\'</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;')
})

test('hover: DOMPurify 配置禁止危险标签/属性', () => {
  assert.equal(HOVER_SANITIZE_CONFIG.USE_PROFILES.html, true)
  for (const tag of ['script', 'style', 'iframe', 'object', 'embed', 'form', 'img', 'svg']) {
    assert.ok(HOVER_SANITIZE_CONFIG.FORBID_TAGS.includes(tag), `FORBID_TAGS 应包含 ${tag}`)
  }
  for (const attr of ['style', 'href', 'src', 'onerror', 'onclick', 'onload']) {
    assert.ok(HOVER_SANITIZE_CONFIG.FORBID_ATTR.includes(attr), `FORBID_ATTR 应包含 ${attr}`)
  }
  assert.equal(HOVER_SANITIZE_CONFIG.ALLOW_DATA_ATTR, false)
})

test('hover: sanitizeHoverHtml 把配置传给清洗器并处理异常/缺失', () => {
  let seenHtml = ''
  let seenConfig = null
  const stub = {
    sanitize(html, config) {
      seenHtml = html
      seenConfig = config
      return '<p>clean</p>'
    },
  }
  const input = renderHoverMarkdown('**x**')
  assert.equal(sanitizeHoverHtml(input, stub), '<p>clean</p>')
  assert.equal(seenHtml, input)
  assert.equal(seenConfig, HOVER_SANITIZE_CONFIG)

  assert.equal(renderHoverHtml('**x**', stub), '<p>clean</p>')

  // 无 sanitize 能力或清洗器抛错时退回已由 marked 安全渲染的 HTML。
  assert.equal(sanitizeHoverHtml('<p>x</p>', null), '<p>x</p>')
  assert.equal(sanitizeHoverHtml('<p>x</p>', {}), '<p>x</p>')
  assert.equal(sanitizeHoverHtml('<p>x</p>', { sanitize() { throw new Error('boom') } }), '<p>x</p>')

  // Node 环境默认 DOMPurify 没有 DOM 实现，也不应抛错。
  const fallback = renderHoverHtml('<script>alert(1)</script>'.replace('<', '&lt;'))
  assert.equal(fallback.includes('<script'), false)
})
