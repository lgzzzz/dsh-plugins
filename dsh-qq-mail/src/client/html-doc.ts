/**
 * 邮件 HTML 的隔离文档构造：正文只经 sandbox iframe 的 srcDoc 渲染。
 *
 * CSP：默认禁止一切外部资源；图片固定放开 `https:` / `http:`（外部图片始终显示，界面不再提供
 * 关闭或重新开启的入口），`data:` 保留给 cid 内联图与内联 data 图。脚本、对象、表单、框架与
 * `<base>` 修改始终禁止。
 * 外层 iframe 只放开 `allow-popups` / `allow-popups-to-escape-sandbox`（让用户点击的链接能在
 * 新标签页打开），没有 allow-scripts / allow-same-origin / allow-forms，这是第二道锁。
 *
 * 白底只画在包裹正文的 `.dsh-mail-doc` 上，html/body 保持透明：外层 iframe 用 flex 占满阅读窗格
 * 剩余高度时，短邮件下方透出窗格底色而不会出现大片白块，长邮件仍在 iframe 内滚动；全程不需要脚本。
 *
 * 主题：默认深色。深色不是给整篇文档加 `filter: invert()`（那会把图片和品牌色标题栏一起反色），
 * 而是在构造文档时对**已消毒**的 HTML 做颜色重映射——只改内联 style / bgcolor / color 里的颜色值，
 * 保持标签、属性结构、图片像素不动：浅色背景压成深色面、深色文字提亮、有饱和度的品牌色背景与
 * 彩色文字保留色相（只提亮），因此 CSP、sandbox 与图片来源都不必放宽。
 */

/** 邮件正文配色主题。 */
export type MailTheme = 'dark' | 'light'

/** 颜色在深色适配里承担的角色。 */
export type MailColorRole = 'text' | 'background' | 'border'

/** 解析后的 sRGB 颜色。 */
export interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

/** 常见 CSS 具名颜色（只覆盖邮件里真正出现的浅/深中性色与基础色）。 */
const NAMED_COLORS: Record<string, string> = {
  white: '#ffffff',
  black: '#000000',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  gray: '#808080',
  grey: '#808080',
  silver: '#c0c0c0',
  yellow: '#ffff00',
  orange: '#ffa500',
  navy: '#000080',
  teal: '#008080',
  purple: '#800080',
  maroon: '#800000',
  olive: '#808000',
  lime: '#00ff00',
  aqua: '#00ffff',
  cyan: '#00ffff',
  fuchsia: '#ff00ff',
  magenta: '#ff00ff',
  whitesmoke: '#f5f5f5',
  gainsboro: '#dcdcdc',
  lightgray: '#d3d3d3',
  lightgrey: '#d3d3d3',
  darkgray: '#a9a9a9',
  darkgrey: '#a9a9a9',
  dimgray: '#696969',
  dimgrey: '#696969',
}

/** 承担背景色的内联样式属性。 */
const BACKGROUND_PROPERTIES = new Set(['background', 'background-color'])

/** 承担文字色的内联样式属性。 */
const TEXT_PROPERTIES = new Set(['color'])

/** 承担边框色的内联样式属性。 */
const BORDER_PROPERTIES = new Set([
  'border',
  'border-color',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
])

/** 内联样式值的颜色 token：十六进制、rgb()/rgba() 与具名颜色（其余单词解析失败后原样保留）。 */
const COLOR_TOKEN_PATTERN = /#[0-9a-fA-F]{3,8}\b|\brgba?\([^()]*\)|\b[a-zA-Z][a-zA-Z0-9]*\b/g

/** 把 `#rgb` / `#rgba` / `#rrggbb` / `#rrggbbaa` 解析成 RGBA。 */
function parseHexColor(value: string): Rgba | null {
  const hex = value.slice(1)
  if (!/^[0-9a-fA-F]+$/.test(hex)) return null
  const expand = (part: string): number => parseInt(part.length === 1 ? part + part : part, 16)
  if (hex.length === 3 || hex.length === 4) {
    return {
      r: expand(hex[0]),
      g: expand(hex[1]),
      b: expand(hex[2]),
      a: hex.length === 4 ? expand(hex[3]) / 255 : 1,
    }
  }
  if (hex.length === 6 || hex.length === 8) {
    return {
      r: parseInt(hex.slice(0, 2), 16),
      g: parseInt(hex.slice(2, 4), 16),
      b: parseInt(hex.slice(4, 6), 16),
      a: hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
    }
  }
  return null
}

/** 解析 `rgb()` / `rgba()`（含逗号、空格与 `/` 分隔写法）。 */
function parseRgbColor(value: string): Rgba | null {
  const open = value.indexOf('(')
  const close = value.lastIndexOf(')')
  if (open < 0 || close <= open) return null
  const parts = value.slice(open + 1, close).split(/[\s,/]+/).filter(part => part !== '')
  if (parts.length < 3) return null
  const channel = (part: string): number => {
    if (part.endsWith('%')) return Math.round(parseFloat(part) * 2.55)
    return Math.round(parseFloat(part))
  }
  const r = channel(parts[0])
  const g = channel(parts[1])
  const b = channel(parts[2])
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return null
  let a = 1
  if (parts.length >= 4) {
    const raw = parts[3]
    a = raw.endsWith('%') ? parseFloat(raw) / 100 : parseFloat(raw)
    if (!Number.isFinite(a)) a = 1
  }
  const clamp = (n: number): number => Math.min(255, Math.max(0, n))
  return { r: clamp(r), g: clamp(g), b: clamp(b), a: Math.min(1, Math.max(0, a)) }
}

/** 解析一个 CSS 颜色 token；无法识别时返回 null（调用方原样保留）。 */
export function parseCssColor(token: string): Rgba | null {
  const lower = token.trim().toLowerCase()
  if (lower === '') return null
  const named = NAMED_COLORS[lower]
  if (named !== undefined) return parseHexColor(named)
  if (lower.startsWith('#')) return parseHexColor(lower)
  if (/^rgba?\(/.test(lower)) return parseRgbColor(lower)
  return null
}

/** RGBA → HSL（h 单位为度，s / l 为 0–1）。 */
function rgbToHsl(color: Rgba): { h: number; s: number; l: number } {
  const r = color.r / 255
  const g = color.g / 255
  const b = color.b / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const l = (max + min) / 2
  const delta = max - min
  if (delta === 0) return { h: 0, s: 0, l }
  const s = delta / (1 - Math.abs(2 * l - 1))
  let h: number
  if (max === r) h = ((g - b) / delta) % 6
  else if (max === g) h = (b - r) / delta + 2
  else h = (r - g) / delta + 4
  h *= 60
  if (h < 0) h += 360
  return { h, s, l }
}

/** HSL → RGBA。 */
function hslToRgba(hsl: { h: number; s: number; l: number }, alpha: number): Rgba {
  const h = ((hsl.h % 360) + 360) % 360
  const s = Math.min(1, Math.max(0, hsl.s))
  const l = Math.min(1, Math.max(0, hsl.l))
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1))
  const m = l - c / 2
  let rgb: [number, number, number]
  if (h < 60) rgb = [c, x, 0]
  else if (h < 120) rgb = [x, c, 0]
  else if (h < 180) rgb = [0, c, x]
  else if (h < 240) rgb = [0, x, c]
  else if (h < 300) rgb = [x, 0, c]
  else rgb = [c, 0, x]
  return {
    r: Math.round((rgb[0] + m) * 255),
    g: Math.round((rgb[1] + m) * 255),
    b: Math.round((rgb[2] + m) * 255),
    a: alpha,
  }
}

/** 把颜色写回 CSS：不透明用 `#rrggbb`，半透明保留 `rgba()`。 */
function formatCssColor(color: Rgba): string {
  const clamp = (n: number): number => Math.min(255, Math.max(0, Math.round(n)))
  if (color.a >= 0.999) {
    const hex = (n: number): string => clamp(n).toString(16).padStart(2, '0')
    return `#${hex(color.r)}${hex(color.g)}${hex(color.b)}`
  }
  const alpha = Math.round(Math.min(1, Math.max(0, color.a)) * 1000) / 1000
  return `rgba(${clamp(color.r)}, ${clamp(color.g)}, ${clamp(color.b)}, ${alpha})`
}

/** 两个颜色是否等价（用于判断某个背景是否“保持原样”）。 */
function sameColor(left: Rgba, right: Rgba): boolean {
  return left.r === right.r && left.g === right.g && left.b === right.b && Math.abs(left.a - right.a) < 0.01
}

/**
 * 深色主题下重映射单个颜色。
 *
 * - 背景：浅色 / 中性背景压成深色面（保留少量色相，让浅蓝、浅灰层次仍可区分）；已深色背景与
 *   有饱和度的品牌色背景（如云效 #0198F1 标题栏、品牌按钮）原样保留。
 * - 文字：已是浅色文字不动；深色 / 中性深灰提亮并保留相对层次；彩色文字保留色相只提亮到可读亮度。
 * - 边框：品牌色边框保留；浅色边框压成深灰，过深的边框抬到可见但不抢眼的深灰。
 *
 * @param color - 原色。
 * @param role - 该颜色承担的角色。
 * @returns 深色主题下的颜色。
 */
export function adaptMailColorToDark(color: Rgba, role: MailColorRole): Rgba {
  if (color.a <= 0.02) return color
  const { h, s, l } = rgbToHsl(color)
  if (role === 'background') {
    if (l <= 0.22) return color
    if (s >= 0.3 && l <= 0.62) return color
    if (l >= 0.3) return hslToRgba({ h, s: Math.min(s, 0.3), l: 0.13 + (1 - l) * 0.18 }, color.a)
    return hslToRgba({ h, s: Math.min(s, 0.18), l: 0.22 }, color.a)
  }
  if (role === 'text') {
    if (l >= 0.72) return color
    if (s >= 0.35) return hslToRgba({ h, s: Math.min(s, 0.9), l: Math.min(Math.max(l, 0.68), 0.8) }, color.a)
    return hslToRgba({ h, s: Math.min(s, 0.08), l: Math.min(0.8 + (0.72 - l) * 0.16, 0.94) }, color.a)
  }
  if (s >= 0.35 && l >= 0.18 && l <= 0.7) return color
  if (l >= 0.45) return hslToRgba({ h, s: Math.min(s, 0.15), l: 0.24 + (1 - l) * 0.1 }, color.a)
  return hslToRgba({ h, s: Math.min(s, 0.15), l: Math.min(Math.max(l, 0.26), 0.4) }, color.a)
}

/**
 * 按深色主题重映射一段 CSS 值里的所有颜色 token。
 * @param value - 属性值（可能含渐变等多个颜色）。
 * @param role - 颜色角色。
 * @returns 重映射后的值；无法识别的 token 原样保留。
 */
export function adaptCssValueToDark(value: string, role: MailColorRole): string {
  return value.replace(COLOR_TOKEN_PATTERN, (token: string) => {
    const parsed = parseCssColor(token)
    if (parsed === null) return token
    return formatCssColor(adaptMailColorToDark(parsed, role))
  })
}

/** 判断一个背景值是否保持原样（品牌色或本来就是深色）。 */
function backgroundIsKept(value: string): boolean {
  let kept = false
  value.replace(COLOR_TOKEN_PATTERN, (token: string) => {
    const parsed = parseCssColor(token)
    if (parsed !== null && parsed.a > 0.02 && sameColor(parsed, adaptMailColorToDark(parsed, 'background'))) {
      kept = true
    }
    return token
  })
  return kept
}

/** 属性名 → 颜色角色；与颜色无关的属性返回 null。 */
function roleOfProperty(property: string): MailColorRole | null {
  if (TEXT_PROPERTIES.has(property)) return 'text'
  if (BACKGROUND_PROPERTIES.has(property)) return 'background'
  if (BORDER_PROPERTIES.has(property)) return 'border'
  return null
}

/**
 * 重写一个 `style` 属性值里的颜色声明。
 *
 * 同一个元素上如果背景被保留（品牌色 / 已是深色），就沿用作者写的前景色：那种底色的对比度是
 * 作者按该背景设计的，再提亮文字反而破坏可读性（例如品牌黄底上的黑字）。
 * @param style - 已消毒的内联样式值。
 * @returns 深色适配后的样式值；与颜色无关的声明、格式与顺序保持不变。
 */
export function adaptInlineStyleToDark(style: string): string {
  const parts = style.split(';')
  const properties = parts.map((part) => {
    const colon = part.indexOf(':')
    return colon < 0 ? null : { property: part.slice(0, colon).trim().toLowerCase(), value: part.slice(colon + 1) }
  })
  const keepForeground = properties.some((entry) => (
    entry !== null && BACKGROUND_PROPERTIES.has(entry.property) && backgroundIsKept(entry.value)
  ))
  return parts.map((part, index) => {
    const entry = properties[index]
    if (entry === null) return part
    const role = roleOfProperty(entry.property)
    if (role === null) return part
    if (keepForeground && role !== 'background') return part
    const colon = part.indexOf(':')
    return part.slice(0, colon + 1) + adaptCssValueToDark(part.slice(colon + 1), role)
  }).join(';')
}

/**
 * 把已消毒的邮件 HTML 适配成深色主题。
 *
 * 只重写标签里的 `style` / `bgcolor` / `color` 属性值，标签名、属性顺序、文本与图片地址都不动：
 * 因此不会新增脚本、外部资源或任何可执行面，CSP 与 sandbox 无需放宽。
 * @param html - sanitizeMailHtml 的输出。
 * @returns 深色适配后的 HTML。
 */
export function adaptMailHtmlToDark(html: string): string {
  if (html === '') return ''
  return html.replace(/<[a-zA-Z][^>]*>/g, (tag: string) => tag
    // 属性名必须以空白开头，避免把 title 等属性值里的文字误当成属性。
    .replace(/(\sstyle\s*=\s*)(["'])([\s\S]*?)\2/gi, (_match, prefix: string, quote: string, value: string) => (
      `${prefix}${quote}${adaptInlineStyleToDark(value)}${quote}`
    ))
    .replace(/(\sbgcolor\s*=\s*)(["'])([\s\S]*?)\2/gi, (_match, prefix: string, quote: string, value: string) => (
      `${prefix}${quote}${adaptCssValueToDark(value, 'background')}${quote}`
    ))
    .replace(/(\scolor\s*=\s*)(["'])([\s\S]*?)\2/gi, (_match, prefix: string, quote: string, value: string) => (
      `${prefix}${quote}${adaptCssValueToDark(value, 'text')}${quote}`
    )))
}

/** 正文字体栈（明暗主题共用）。 */
const FONT_STACK = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;"
  + 'font-size:14px;line-height:1.65;overflow-wrap:anywhere;word-break:break-word}'

/** 图片尺寸与表格排版（明暗主题共用）。 */
const SHARED_RULES = [
  // 图片尺寸：仅设置 max-width 约束不溢出。不写全局 height:auto，否则会盖掉 HTML
  // 呈递属性 height="28"（Projex 图标等按自然尺寸 204x204 渲染）；带 width 属性的图片
  // 才让高度自适应，使 width / width+height 大图在窄容器里按比例缩放而不被 height 拉伸变形。
  // 内联 style 的 height 仍按层叠优先级生效；仅有 height 属性时保持显式高度。
  'img{max-width:100%}',
  'img[width]{height:auto}',
  'table{max-width:100%;border-collapse:collapse}',
  'pre{white-space:pre-wrap;overflow-wrap:anywhere}',
]

/**
 * 构造基础排版样式表。
 * @param theme - 配色主题。
 * @returns 可直接内联进隔离文档的 `<style>` 内容。
 */
function baseStyle(theme: MailTheme): string {
  if (theme === 'light') {
    return [
      'html{color-scheme:light;background:transparent}',
      `body{margin:0;padding:0;background:transparent;color:#1f2329;${FONT_STACK}`,
      '.dsh-mail-doc{padding:16px 18px;background:#ffffff;border:0.5px solid #d9dde3;border-radius:10px}',
      ...SHARED_RULES,
      'blockquote{margin:8px 0;padding-left:10px;border-left:2px solid #d0d5dd}',
      'a{color:#1f56d2}',
    ].join('')
  }
  return [
    'html{color-scheme:dark;background:transparent}',
    `body{margin:0;padding:0;background:transparent;color:#e6e9ee;${FONT_STACK}`,
    '.dsh-mail-doc{padding:16px 18px;background:#16181d;border:0.5px solid #2c313a;border-radius:10px}',
    ...SHARED_RULES,
    'blockquote{margin:8px 0;padding-left:10px;border-left:2px solid #3a414c}',
    'a{color:#7fb0ff}',
  ].join('')
}

/** 构造 srcDoc 的参数。 */
export interface HtmlDocumentOptions {
  /** 正文配色；省略时默认 `dark`。 */
  theme?: MailTheme
}

/**
 * 构造带 CSP 的完整 HTML 文档。
 * 图片固定允许 `data:`（cid 内联图）与 `https:` / `http:`（外部图片始终显示）。
 * @param html - 服务端消毒后的邮件 HTML 片段。
 * @param options - 正文配色主题（默认深色）；可省略。
 * @returns 可直接交给 iframe `srcDoc` 的文档字符串。
 */
export function buildHtmlDocument(html: string, options: HtmlDocumentOptions = {}): string {
  const theme: MailTheme = options.theme === 'light' ? 'light' : 'dark'
  const csp = [
    "default-src 'none'",
    'img-src data: https: http:',
    "style-src 'unsafe-inline'",
    'font-src data:',
    "script-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "connect-src 'none'",
  ].join('; ')
  const body = theme === 'dark' ? adaptMailHtmlToDark(html) : html
  return '<!DOCTYPE html><html><head><meta charset="utf-8">'
    + `<meta http-equiv="Content-Security-Policy" content="${csp}">`
    + '<meta name="referrer" content="no-referrer">'
    // 即使正文里出现没有 target 的链接，也强制新窗口打开；外层 iframe 只放开弹窗，不放开脚本与表单。
    + '<base target="_blank">'
    + `<style>${baseStyle(theme)}</style></head><body><div class="dsh-mail-doc">${body}</div></body></html>`
}
