/**
 * LSP 位置与 CodeMirror 文档 offset 的换算。
 *
 * LSP 使用 0 基行和 UTF-16 代码单元列；JavaScript 字符串索引与 CodeMirror
 * offset 同样以 UTF-16 代码单元计数，因此行列到 offset 的换算只需按行定位并
 * 钳制列，不需要遍历 Unicode 码点。越界的行、列以及落在代理对中间的列都在
 * 这里收敛到合法位置。
 */
import type { Text } from '@codemirror/state'
import type { Position, Range } from '../../shared/protocol.ts'

/** 列落在代理对中间时向哪一侧吸附。 */
export type SurrogateBias = 'start' | 'end'

/** 只用于截断和非法数字兜底；行号与列号按整数处理。 */
function finiteInteger(value: number, fallback = 0): number {
  return Number.isFinite(value) ? Math.trunc(value) : fallback
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** 把 LSP 列限制在行内；若正好切开代理对，按 bias 移到码点边界。 */
function clampColumn(text: string, column: number, bias: SurrogateBias): number {
  const bounded = clamp(finiteInteger(column), 0, text.length)
  if (bounded > 0 && bounded < text.length
    && isHighSurrogate(text.charCodeAt(bounded - 1))
    && isLowSurrogate(text.charCodeAt(bounded))) {
    return bias === 'start' ? bounded - 1 : bounded + 1
  }
  return bounded
}

/**
 * 把 0 基 LSP 位置换算为 CodeMirror offset，行与列越界时钳制。
 * @param doc - CodeMirror 文档（行分隔符已归一化）。
 * @param position - 0 基行、UTF-16 列。
 * @param bias - 列落在代理对中间时的吸附方向；范围起点用 start、终点用 end。
 * @returns 0 到 doc.length 之间的 offset。
 */
export function lspPositionToOffset(doc: Text, position: Position, bias: SurrogateBias = 'start'): number {
  const lineIndex = clamp(finiteInteger(position.line), 0, doc.lines - 1)
  const line = doc.line(lineIndex + 1)
  return line.from + clampColumn(line.text, position.character, bias)
}

/**
 * 把 CodeMirror offset 换算为 0 基 LSP 位置，越界 offset 钳制到文档内。
 * @param doc - CodeMirror 文档。
 * @param offset - 文档 offset。
 * @returns 0 基行、UTF-16 列。
 */
export function offsetToLspPosition(doc: Text, offset: number): Position {
  const pos = clamp(finiteInteger(offset), 0, doc.length)
  const line = doc.lineAt(pos)
  return { line: line.number - 1, character: pos - line.from }
}

/**
 * 把 LSP 范围换算为 offset 区间；两端先各自钳制，再保证 from <= to。
 * @param doc - CodeMirror 文档。
 * @param range - 0 基行列的 LSP 范围。
 * @returns 已钳制、顺序正确的 offset 区间。
 */
export function lspRangeToOffsets(doc: Text, range: Range): { from: number; to: number } {
  let from = lspPositionToOffset(doc, range.start, 'start')
  let to = lspPositionToOffset(doc, range.end, 'end')
  if (to < from) {
    const swap = from
    from = to
    to = swap
  }
  return { from: clamp(from, 0, doc.length), to: clamp(to, 0, doc.length) }
}

/** 1 基行列的导航输入；column 缺省为行首。 */
export interface OneBasedNavigation {
  readonly line: number
  readonly column?: number
}

/** 导航换算结果；lineNumber/columnNumber 为钳制后的 1 基值。 */
export interface NavigationOffset {
  readonly offset: number
  readonly lineNumber: number
  readonly columnNumber: number
}

/**
 * 把 1 基行列导航换算为 offset；行钳制到 1..doc.lines，列缺省为 1 并钳制到行内。
 * @param doc - CodeMirror 文档。
 * @param navigation - 1 基行号与可选 1 基列号。
 * @returns offset 与实际生效的 1 基行列。
 */
export function navigationOffset(doc: Text, navigation: OneBasedNavigation): NavigationOffset {
  const lineNumber = clamp(finiteInteger(navigation.line, 1), 1, doc.lines)
  const line = doc.line(lineNumber)
  const rawColumn = navigation.column === undefined ? 1 : finiteInteger(navigation.column, 1)
  const columnNumber = clamp(rawColumn, 1, line.length + 1)
  return { offset: line.from + columnNumber - 1, lineNumber, columnNumber }
}
