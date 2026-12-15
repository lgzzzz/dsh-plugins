/**
 * LSP 结果到 shared 语义协议结果的归一。
 *
 * 这里只做纯数据转换：范围校验、定义/引用的工作区内映射与去重、上限截断、
 * 悬停 Markdown 化、大纲 kind 映射、诊断映射。片段读取与请求取消由调用方
 * 负责。
 */
import type {
  DefinitionResult,
  DiagnosticItem,
  DiagnosticRelated,
  DiagnosticSeverity,
  HoverInfo,
  LocationItem,
  OutlineKind,
  OutlineResult,
  OutlineSymbol,
  Position,
  Range,
  ReferencesResult,
} from '../shared/protocol.ts'
import { filePathFromUri, relativePathUnder, sessionFileAddress } from './workspace.ts'

/** 位置/范围归一所需的工作区上下文。 */
export interface FileContext {
  readonly sessionId: string
  readonly workspaceRoot: string
}

/** 上限。 */
export const MAX_DEFINITION_ITEMS = 50
export const MAX_REFERENCE_ITEMS = 200
export const MAX_OUTLINE_NODES = 5000
export const MAX_OUTLINE_DEPTH = 64
export const MAX_DIAGNOSTICS = 1000
export const MAX_HOVER_CHARS = 100_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 校验一个 LSP Position（0 基、UTF-16 列）。
 * @param value - 待校验值。
 * @returns 归一位置或 undefined。
 */
export function normalizePosition(value: unknown): Position | undefined {
  if (!isRecord(value)) return undefined
  const line = value.line
  const character = value.character
  if (typeof line !== 'number' || typeof character !== 'number') return undefined
  if (!Number.isSafeInteger(line) || !Number.isSafeInteger(character) || line < 0 || character < 0) return undefined
  return { line, character }
}

/**
 * 校验一个 LSP Range。
 * @param value - 待校验值。
 * @returns 归一范围或 undefined。
 */
export function normalizeRange(value: unknown): Range | undefined {
  if (!isRecord(value)) return undefined
  const start = normalizePosition(value.start)
  const end = normalizePosition(value.end)
  if (start === undefined || end === undefined) return undefined
  return { start, end }
}

/** 把 URI 映射到工作区内文件位置；工作区外或非 file URI 返回 undefined。 */
export function mapTarget(uri: unknown, context: FileContext): {
  readonly address: string
  readonly path: string
  readonly absolutePath: string
} | undefined {
  if (typeof uri !== 'string') return undefined
  const absolutePath = filePathFromUri(uri)
  if (absolutePath === undefined) return undefined
  const path = relativePathUnder(context.workspaceRoot, absolutePath)
  if (path === undefined || path.length === 0) return undefined
  return { address: sessionFileAddress(context.sessionId, absolutePath), path, absolutePath }
}

/** 普通文本安全转成 Markdown：转义 HTML 与 Markdown 元字符，保留换行。 */
export function escapeMarkdownPlain(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/[\\`*_{}[\]()#+\-.!|~]/g, character => `\\${character}`)
    .replace(/\n/g, '  \n')
}

/** 生成围栏代码块，围栏长度超过内容里最长的反引号串。 */
function fenceCode(language: string | undefined, value: string): string {
  let longest = 0
  for (const match of value.matchAll(/`+/g)) longest = Math.max(longest, match[0].length)
  const fence = '`'.repeat(Math.max(3, longest + 1))
  const tag = language === undefined ? '' : language.replace(/[^A-Za-z0-9_+#.-]/g, '')
  const body = value.endsWith('\n') ? value : `${value}\n`
  return `${fence}${tag}\n${body}${fence}`
}

/** 归一 LSP 悬停内容（MarkupContent / MarkedString / MarkedString[]）。 */
function normalizeHoverContents(contents: unknown): string {
  if (typeof contents === 'string') return contents
  if (Array.isArray(contents)) {
    return contents.map(entry => normalizeMarkedString(entry)).filter(part => part.length > 0).join('\n\n')
  }
  if (isRecord(contents)) {
    const value = contents.value
    if (typeof value !== 'string') return ''
    if (contents.kind === 'plaintext') return escapeMarkdownPlain(value)
    if (contents.kind === 'markdown') return value
    if (typeof contents.language === 'string') return fenceCode(contents.language, value)
    return value
  }
  return ''
}

function normalizeMarkedString(entry: unknown): string {
  if (typeof entry === 'string') return entry
  if (isRecord(entry) && typeof entry.value === 'string') {
    if (typeof entry.language === 'string') return fenceCode(entry.language, entry.value)
    return entry.value
  }
  return ''
}

/**
 * 归一 `textDocument/hover` 结果。
 * @param raw - LSP Hover 或 null。
 * @returns 统一 Markdown 的 HoverInfo 或 null。
 */
export function normalizeHover(raw: unknown): HoverInfo | null {
  if (!isRecord(raw)) return null
  const markdown = normalizeHoverContents(raw.contents).trim()
  if (markdown.length === 0) return null
  const range = normalizeRange(raw.range)
  const clipped = clip(markdown, MAX_HOVER_CHARS)
  return range === undefined ? { markdown: clipped } : { markdown: clipped, range }
}

/** 规范化后的原始目标。 */
interface RawTarget {
  readonly uri: string
  readonly range: Range
  readonly selectionRange: Range
}

/** 从 Location 或 LocationLink 中取目标 URI、范围与选区范围。 */
function readRawTarget(entry: unknown): RawTarget | undefined {
  if (!isRecord(entry)) return undefined
  if (typeof entry.targetUri === 'string') {
    const range = normalizeRange(entry.targetRange)
    if (range === undefined) return undefined
    const selectionRange = normalizeRange(entry.targetSelectionRange) ?? range
    return { uri: entry.targetUri, range, selectionRange }
  }
  if (typeof entry.uri === 'string') {
    const range = normalizeRange(entry.range)
    if (range === undefined) return undefined
    return { uri: entry.uri, range, selectionRange: range }
  }
  return undefined
}

/** 把定义/引用结果条目转换成工作区内 LocationItem，去重并截断。 */
function collectLocations(raw: unknown, context: FileContext, limit: number): {
  readonly items: LocationItem[]
  readonly total: number
  readonly truncated: boolean
} {
  const entries = raw === null || raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]
  const seen = new Set<string>()
  const items: LocationItem[] = []
  let total = 0
  const keyOf = (absolutePath: string, range: Range, selection: Range): string =>
    `${absolutePath}\n${range.start.line}:${range.start.character}-${range.end.line}:${range.end.character}\n${selection.start.line}:${selection.start.character}-${selection.end.line}:${selection.end.character}`
  for (const entry of entries) {
    const target = readRawTarget(entry)
    if (target === undefined) continue
    const mapped = mapTarget(target.uri, context)
    if (mapped === undefined) continue
    const key = keyOf(mapped.absolutePath, target.range, target.selectionRange)
    if (seen.has(key)) continue
    seen.add(key)
    total += 1
    if (items.length < limit) {
      items.push({
        address: mapped.address,
        path: mapped.path,
        range: target.range,
        selectionRange: target.selectionRange,
      })
    }
  }
  return { items, total, truncated: total > limit }
}

/**
 * 归一 `textDocument/definition`。
 * @param raw - Location | Location[] | LocationLink[] | null。
 * @param context - 工作区与会话上下文。
 * @param limit - 最大条目数。
 * @returns 定义结果。
 */
export function normalizeDefinition(
  raw: unknown,
  context: FileContext,
  limit = MAX_DEFINITION_ITEMS,
): DefinitionResult {
  const collected = collectLocations(raw, context, limit)
  return { items: collected.items, truncated: collected.truncated }
}

/**
 * 归一 `textDocument/references`。
 * @param raw - Location[] | null。
 * @param context - 工作区与会话上下文。
 * @param limit - 最大条目数。
 * @returns 引用结果，total 为工作区内去重后的有效总数。
 */
export function normalizeReferences(
  raw: unknown,
  context: FileContext,
  limit = MAX_REFERENCE_ITEMS,
): ReferencesResult {
  const collected = collectLocations(raw, context, limit)
  return { items: collected.items, total: collected.total, truncated: collected.truncated }
}

/** LSP SymbolKind（1..26）到 shared OutlineKind 的映射。 */
const OUTLINE_KINDS: Readonly<Record<number, OutlineKind>> = {
  1: 'file',
  2: 'module',
  3: 'namespace',
  4: 'package',
  5: 'class',
  6: 'method',
  7: 'property',
  8: 'field',
  9: 'constructor',
  10: 'enum',
  11: 'interface',
  12: 'function',
  13: 'variable',
  14: 'constant',
  15: 'string',
  16: 'number',
  17: 'boolean',
  18: 'array',
  19: 'object',
  20: 'key',
  21: 'null',
  22: 'enumMember',
  23: 'struct',
  24: 'event',
  25: 'operator',
  26: 'typeParameter',
}

/**
 * 映射 LSP SymbolKind。
 * @param kind - LSP 数字 kind。
 * @returns shared OutlineKind。
 */
export function outlineKindOf(kind: unknown): OutlineKind {
  return typeof kind === 'number' && OUTLINE_KINDS[kind] !== undefined ? OUTLINE_KINDS[kind] : 'unknown'
}

function isDeprecated(item: Record<string, unknown>): boolean {
  if (item.deprecated === true) return true
  return Array.isArray(item.tags) && item.tags.includes(1)
}

/**
 * 归一 `textDocument/documentSymbol`，兼容 DocumentSymbol[] 与 SymbolInformation[]。
 * @param raw - LSP 结果。
 * @param maxNodes - 节点总数上限。
 * @returns 大纲结果。
 */
export function normalizeDocumentSymbols(raw: unknown, maxNodes = MAX_OUTLINE_NODES): OutlineResult {
  if (!Array.isArray(raw)) return { symbols: [] }
  let remaining = maxNodes

  const convert = (entry: unknown, depth: number): OutlineSymbol | undefined => {
    if (!isRecord(entry) || remaining <= 0 || depth > MAX_OUTLINE_DEPTH) return undefined
    if (typeof entry.name !== 'string') return undefined
    const kind = outlineKindOf(entry.kind)
    const deprecated = isDeprecated(entry)
    const detail = typeof entry.detail === 'string' && entry.detail.length > 0 ? clip(entry.detail, 200) : undefined
    const tags = deprecated ? { deprecated: true } : {}
    const base = {
      name: clip(entry.name, 300),
      ...(detail === undefined ? {} : { detail }),
      kind,
      ...tags,
    }

    // SymbolInformation：location.uri + location.range，无 children。
    if (isRecord(entry.location) && typeof entry.location.uri === 'string') {
      const range = normalizeRange(entry.location.range)
      if (range === undefined) return undefined
      remaining -= 1
      return { ...base, range, selectionRange: range, children: [] }
    }

    const range = normalizeRange(entry.range)
    const selectionRange = normalizeRange(entry.selectionRange) ?? range
    if (range === undefined || selectionRange === undefined) return undefined
    remaining -= 1
    const children: OutlineSymbol[] = []
    if (Array.isArray(entry.children)) {
      for (const child of entry.children) {
        if (remaining <= 0) break
        const converted = convert(child, depth + 1)
        if (converted !== undefined) children.push(converted)
      }
    }
    return { ...base, range, selectionRange, children }
  }

  const symbols: OutlineSymbol[] = []
  for (const entry of raw) {
    if (remaining <= 0) break
    const converted = convert(entry, 0)
    if (converted !== undefined) symbols.push(converted)
  }
  return { symbols }
}

/** 映射诊断严重级别；缺失/非法按 error 处理。 */
function severityOf(value: unknown): DiagnosticSeverity {
  if (value === 2) return 'warning'
  if (value === 3) return 'info'
  if (value === 4) return 'hint'
  return 'error'
}

function normalizeRelated(raw: unknown, context: FileContext): DiagnosticRelated[] {
  if (!Array.isArray(raw)) return []
  const result: DiagnosticRelated[] = []
  for (const entry of raw.slice(0, 20)) {
    if (!isRecord(entry) || typeof entry.message !== 'string') continue
    const message = clip(entry.message, 2000)
    if (isRecord(entry.location) && typeof entry.location.uri === 'string') {
      const mapped = mapTarget(entry.location.uri, context)
      const range = normalizeRange(entry.location.range)
      if (mapped !== undefined) {
        result.push({
          message,
          address: mapped.address,
          path: mapped.path,
          ...(range === undefined ? {} : { range }),
        })
        continue
      }
    }
    result.push({ message })
  }
  return result
}

/**
 * 归一一组 LSP Diagnostic。
 * @param raw - LSP Diagnostic[]。
 * @param context - 当前订阅句柄的工作区上下文（用于 relatedInformation 映射）。
 * @param maxItems - 最多返回条数。
 * @returns shared 诊断列表。
 */
export function normalizeDiagnostics(
  raw: unknown,
  context: FileContext,
  maxItems = MAX_DIAGNOSTICS,
): DiagnosticItem[] {
  if (!Array.isArray(raw)) return []
  const items: DiagnosticItem[] = []
  for (const entry of raw) {
    if (items.length >= maxItems) break
    if (!isRecord(entry)) continue
    const range = normalizeRange(entry.range)
    if (range === undefined) continue
    if (typeof entry.message !== 'string') continue
    const related = normalizeRelated(entry.relatedInformation, context)
    let code: string | undefined
    if (typeof entry.code === 'string' || typeof entry.code === 'number') code = clip(String(entry.code), 100)
    const source = typeof entry.source === 'string' ? clip(entry.source, 200) : undefined
    items.push({
      range,
      severity: severityOf(entry.severity),
      message: clip(entry.message, 4000),
      ...(source === undefined ? {} : { source }),
      ...(code === undefined || code.length === 0 ? {} : { code }),
      ...(related.length === 0 ? {} : { related }),
    })
  }
  return items
}
