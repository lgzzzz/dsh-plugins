/**
 * 悬停 Markdown 的安全渲染。
 *
 * 两层防线：
 * 1. marked 使用自定义 renderer：原始 HTML 被转义成文本，链接渲染成无 href 的
 *    span（面板内不可导航），图片只保留 alt 文本；这一步不依赖 DOM，可在 Node 单测。
 * 2. 浏览器侧再用 DOMPurify 清洗一次（禁止脚本/内嵌框架/表单/图片与危险属性），
 *    即使 marked 的行为变化也不会把危险 HTML 交给 innerHTML。
 */
import DOMPurify from 'dompurify'
import { Marked } from 'marked'

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/**
 * 转义 HTML 特殊字符。
 * @param value - 原始文本。
 * @returns 可安全拼进 HTML 的文本。
 */
export function escapeHtml(value: string): string {
  return String(value).replace(/[&<>"']/g, character => HTML_ESCAPES[character] ?? character)
}

const safeMarked = new Marked({ gfm: true, breaks: false, async: false, silent: true })

safeMarked.use({
  renderer: {
    html({ text }) {
      // 原始 HTML（含 script/style/事件属性）按字面文本显示。
      return escapeHtml(text)
    },
    link({ tokens, text }) {
      // 不输出 href：悬停面板里的链接不可导航。
      const inner = Array.isArray(tokens) ? this.parser.parseInline(tokens) : escapeHtml(text)
      return `<span class="dci-hover-link">${inner}</span>`
    },
    image({ text }) {
      return `<span class="dci-hover-image">${escapeHtml(text ?? '')}</span>`
    },
  },
})

/**
 * 把悬停 Markdown 渲染为不含可执行内容、不含可导航链接的 HTML。
 * @param markdown - Host 归一化后的 Markdown。
 * @returns 安全 HTML；输入为空返回空串。
 */
export function renderHoverMarkdown(markdown: string): string {
  if (typeof markdown !== 'string' || markdown.trim().length === 0) return ''
  try {
    return safeMarked.parse(markdown, { async: false })
  } catch {
    return `<pre>${escapeHtml(markdown)}</pre>`
  }
}

/** 只需要的 DOMPurify 能力，便于在无 DOM 的单测中注入替身。 */
export interface HoverHtmlSanitizer {
  sanitize(html: string, config?: object): string
}

/** DOMPurify 配置：只允许 Markdown 生成的普通 HTML，移除危险标签/属性。 */
export const HOVER_SANITIZE_CONFIG = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: [
    'script', 'style', 'iframe', 'frame', 'object', 'embed', 'form', 'input', 'button',
    'textarea', 'select', 'option', 'link', 'meta', 'base', 'img', 'picture', 'source',
    'video', 'audio', 'track', 'svg', 'math', 'template', 'dialog',
  ],
  FORBID_ATTR: [
    'style', 'href', 'xlink:href', 'src', 'srcset', 'action', 'formaction', 'target', 'ping',
    'onerror', 'onclick', 'onload', 'onmouseover', 'onfocus',
  ],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
}

/**
 * 对已生成的 HTML 再执行一次 DOMPurify 清洗。
 * 在浏览器里默认使用真实 DOMPurify；若运行环境没有 DOM 实现（例如 Node 单测），
 * 调用方可以传入替身，或退回已经安全的 marked 输出。
 * @param html - renderHoverMarkdown 的输出或任意 HTML。
 * @param purify - DOMPurify 兼容对象；缺省使用模块导入的 DOMPurify。
 * @returns 清洗后的 HTML。
 */
export function sanitizeHoverHtml(
  html: string,
  purify: HoverHtmlSanitizer | null | undefined = DOMPurify as unknown as HoverHtmlSanitizer,
): string {
  if (purify === null || purify === undefined || typeof purify.sanitize !== 'function') return html
  try {
    return purify.sanitize(html, HOVER_SANITIZE_CONFIG)
  } catch {
    return html
  }
}

/**
 * 渲染并清洗悬停 Markdown。
 * @param markdown - Host 归一化后的 Markdown。
 * @param purify - 可选 DOMPurify 兼容对象（单测注入）。
 * @returns 可直接写入 tooltip DOM 的 HTML。
 */
export function renderHoverHtml(
  markdown: string,
  purify?: HoverHtmlSanitizer | null,
): string {
  return sanitizeHoverHtml(renderHoverMarkdown(markdown), purify)
}
