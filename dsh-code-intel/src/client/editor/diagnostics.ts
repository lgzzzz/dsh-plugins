/**
 * 协议诊断到 @codemirror/lint Diagnostic 的纯映射。
 *
 * 范围在这里按当前文档钳制并保证 from <= to；severity 统一成 CodeMirror 的
 * error/warning/info/hint 四种取值。真正 dispatch setDiagnostics 由编辑器核心
 * 在正确的文档状态上完成。
 */
import type { Diagnostic as CodeMirrorDiagnostic } from '@codemirror/lint'
import type { Text } from '@codemirror/state'
import type { DiagnosticItem, DiagnosticSeverity, Range } from '../../shared/protocol.ts'
import { lspRangeToOffsets } from './position.ts'

/** CodeMirror lint 接受的严重级别。 */
export type CodeMirrorSeverity = CodeMirrorDiagnostic['severity']

/**
 * 归一化严重级别；兼容协议的字符串和 LSP 的 1..4 数字编码。
 * 未知值回退为 error，保证诊断不会静默丢失。
 * @param value - 协议严重级别或 LSP DiagnosticSeverity 数字。
 * @returns CodeMirror 严重级别。
 */
export function mapDiagnosticSeverity(
  value: DiagnosticSeverity | number | string | null | undefined,
): CodeMirrorSeverity {
  if (typeof value === 'number') {
    switch (value) {
      case 1: return 'error'
      case 2: return 'warning'
      case 3: return 'info'
      case 4: return 'hint'
      default: return 'error'
    }
  }
  if (typeof value === 'string') {
    switch (value.toLowerCase()) {
      case 'error': return 'error'
      case 'warning': return 'warning'
      case 'info': return 'info'
      case 'hint': return 'hint'
      default: return 'error'
    }
  }
  return 'error'
}

/**
 * 把协议诊断列表映射为 CodeMirror 诊断列表；范围钳制到当前文档并保证 from <= to。
 * @param doc - 当前 CodeMirror 文档。
 * @param items - 协议诊断；空数组或缺失返回空列表。
 * @returns 可直接交给 setDiagnostics 的诊断数组。
 */
export function toCodeMirrorDiagnostics(
  doc: Text,
  items: readonly DiagnosticItem[] | null | undefined,
): CodeMirrorDiagnostic[] {
  const mapped: CodeMirrorDiagnostic[] = []
  if (!Array.isArray(items)) return mapped
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const range = (item as { range?: unknown }).range
    if (range === null || typeof range !== 'object') continue
    const { from, to } = lspRangeToOffsets(doc, range as Range)
    const base: CodeMirrorDiagnostic = {
      from,
      to: Math.max(from, to),
      severity: mapDiagnosticSeverity(item.severity),
      message: typeof item.message === 'string' ? item.message : String(item.message ?? ''),
    }
    mapped.push(typeof item.source === 'string' && item.source.length > 0
      ? { ...base, source: item.source }
      : base)
  }
  return mapped
}
