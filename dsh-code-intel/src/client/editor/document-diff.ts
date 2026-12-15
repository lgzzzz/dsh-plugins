/**
 * 外部文档更新时的文本归一化与最小变更计算。
 *
 * CodeMirror 的默认行分隔符是 /\r\n?|\n/，文档内部每个换行只占一个 offset；
 * 因此比较前必须把新文本的 CRLF/CR 归一化为 LF，不能拿原始文件字符串的索引
 * 当作编辑器 offset。最小 changes 只替换首尾公共部分之间的区间，让 CodeMirror
 * 自行映射 selection 与 viewport。
 */

/** 一段替换：将 [from, to) 替换为 insert。 */
export interface TextChange {
  readonly from: number
  readonly to: number
  readonly insert: string
}

/** 把 CRLF 与单独的 CR 统一为 LF；与 CodeMirror 内部行分隔一致。 */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** 边界是否切开了代理对。 */
function splitsSurrogatePair(text: string, boundary: number): boolean {
  return boundary > 0 && boundary < text.length
    && isHighSurrogate(text.charCodeAt(boundary - 1))
    && isLowSurrogate(text.charCodeAt(boundary))
}

/**
 * 计算把 previous 变为 next 的最小单段替换；相等时返回 null。
 * 首尾公共部分会避开代理对边界，避免替换文本切开码点。
 * @param previous - 当前编辑器文档文本（LF 归一化）。
 * @param next - 目标文档文本（LF 归一化）。
 * @returns 最小替换，或 null。
 */
export function minimalChange(previous: string, next: string): TextChange | null {
  if (previous === next) return null

  const maxPrefix = Math.min(previous.length, next.length)
  let prefix = 0
  while (prefix < maxPrefix && previous.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix += 1
  if (prefix > 0 && splitsSurrogatePair(previous, prefix)) prefix -= 1

  const maxSuffix = Math.min(previous.length - prefix, next.length - prefix)
  let suffix = 0
  while (suffix < maxSuffix
    && previous.charCodeAt(previous.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)) {
    suffix += 1
  }
  while (suffix > 0 && splitsSurrogatePair(previous, previous.length - suffix)) suffix -= 1
  while (suffix > 0 && splitsSurrogatePair(next, next.length - suffix)) suffix -= 1

  return {
    from: prefix,
    to: previous.length - suffix,
    insert: next.slice(prefix, next.length - suffix),
  }
}

/**
 * 把 props 传入的新文本（可能含 CRLF）与当前编辑器文档文本比较。
 * @param previousDocText - 当前编辑器 doc.toString() 的结果（LF）。
 * @param nextText - props.text。
 * @returns 最小替换，或 null（内容相同，仅换行符风格不同也返回 null）。
 */
export function documentChange(previousDocText: string, nextText: string): TextChange | null {
  return minimalChange(previousDocText, normalizeLineEndings(nextText))
}

/**
 * 应用替换；用于单测验证最小变更确实还原目标文本。
 * @param text - 原文本。
 * @param change - 替换区间。
 * @returns 应用后的文本。
 */
export function applyTextChange(text: string, change: TextChange): string {
  return text.slice(0, change.from) + change.insert + text.slice(change.to)
}
