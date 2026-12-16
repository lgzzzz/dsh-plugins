/**
 * 邮件 HTML 的隔离文档构造：正文只经 sandbox iframe 的 srcDoc 渲染。
 *
 * CSP：默认禁止一切外部资源；图片是否放开 `https:` / `http:` 由调用方的
 * `allowExternalImages` 决定（阅读窗格默认放行，用户点「阻止外部图片」后收紧为只允许
 * `data:`）。脚本、对象、表单、框架与 `<base>` 修改始终禁止。
 * 外层 iframe 只放开 `allow-popups` / `allow-popups-to-escape-sandbox`（让用户点击的链接能在
 * 新标签页打开），没有 allow-scripts / allow-same-origin / allow-forms，这是第二道锁。
 */

/** 正文文档的基础排版：内容区固定浅色底，保证 HTML 邮件在宿主深色主题下仍然可读。 */
const BASE_STYLE = [
  'html{color-scheme:light}',
  'body{margin:0;padding:16px 18px;background:#ffffff;color:#1f2329;',
  "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;",
  'font-size:14px;line-height:1.65;overflow-wrap:anywhere;word-break:break-word}',
  'img{max-width:100%;height:auto}',
  'table{max-width:100%;border-collapse:collapse}',
  'pre{white-space:pre-wrap;overflow-wrap:anywhere}',
  'blockquote{margin:8px 0;padding-left:10px;border-left:2px solid #d0d5dd}',
  'a{color:#1f56d2}',
].join('')

/** 构造 srcDoc 的参数。 */
export interface HtmlDocumentOptions {
  /** 是否允许 https / http 外部图片；阅读窗格默认 true，可手动阻止。 */
  allowExternalImages: boolean
}

/**
 * 构造带 CSP 的完整 HTML 文档。
 * @param html - 服务端消毒后的邮件 HTML 片段。
 * @param options - 是否允许外部图片。
 * @returns 可直接交给 iframe `srcDoc` 的文档字符串。
 */
export function buildHtmlDocument(html: string, options: HtmlDocumentOptions): string {
  const imgSrc = options.allowExternalImages ? 'data: https: http:' : 'data:'
  const csp = [
    "default-src 'none'",
    `img-src ${imgSrc}`,
    "style-src 'unsafe-inline'",
    'font-src data:',
    "script-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "connect-src 'none'",
  ].join('; ')
  return '<!DOCTYPE html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${csp}">`
    + '<meta name="referrer" content="no-referrer">'
    // 即使正文里出现没有 target 的链接，也强制新窗口打开；外层 iframe 只放开弹窗，不放开脚本与表单。
    + '<base target="_blank">'
    + `<style>${BASE_STYLE}</style></head><body>${html}</body></html>`
}

/**
 * 判断 HTML 是否引用了外部图片（http / https 或协议相对的图片、背景图）。
 * @param html - 消毒后的邮件 HTML。
 * @returns 存在外部图片引用时为 true（用于决定是否显示外部图片提示与开关）。
 */
export function hasExternalImages(html: string): boolean {
  if (html === '') return false
  if (/<img\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\//i.test(html)) return true
  if (/<img\b[^>]*\bsrcset\s*=/i.test(html)) return true
  if (/url\(\s*["']?\s*(?:https?:)?\/\//i.test(html)) return true
  return false
}
