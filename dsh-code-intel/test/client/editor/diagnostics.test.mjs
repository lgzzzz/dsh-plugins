/**
 * 诊断映射的纯逻辑测试：严重级别、范围钳制、from <= to 与 source 保留。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { Text } from '@codemirror/state'
import {
  mapDiagnosticSeverity,
  toCodeMirrorDiagnostics,
} from '../../../src/client/editor/diagnostics.ts'

const doc = Text.of(['alpha', 'beta', 'gamma'])

test('diagnostics: 字符串与数字严重级别映射', () => {
  assert.equal(mapDiagnosticSeverity('error'), 'error')
  assert.equal(mapDiagnosticSeverity('warning'), 'warning')
  assert.equal(mapDiagnosticSeverity('info'), 'info')
  assert.equal(mapDiagnosticSeverity('hint'), 'hint')
  assert.equal(mapDiagnosticSeverity('Warning'), 'warning')
  assert.equal(mapDiagnosticSeverity(1), 'error')
  assert.equal(mapDiagnosticSeverity(2), 'warning')
  assert.equal(mapDiagnosticSeverity(3), 'info')
  assert.equal(mapDiagnosticSeverity(4), 'hint')
  assert.equal(mapDiagnosticSeverity(0), 'error')
  assert.equal(mapDiagnosticSeverity(9), 'error')
  assert.equal(mapDiagnosticSeverity('unknown'), 'error')
  assert.equal(mapDiagnosticSeverity(undefined), 'error')
  assert.equal(mapDiagnosticSeverity(null), 'error')
})

test('diagnostics: 范围映射、钳制、倒序与空区间', () => {
  const mapped = toCodeMirrorDiagnostics(doc, [
    {
      range: { start: { line: 1, character: 1 }, end: { line: 1, character: 3 } },
      severity: 'warning',
      message: 'unused',
      source: 'gopls',
    },
    {
      range: { start: { line: 2, character: 5 }, end: { line: 0, character: 0 } },
      severity: 'error',
      message: 'reversed',
    },
    {
      range: { start: { line: 99, character: 99 }, end: { line: 99, character: 99 } },
      severity: 'info',
      message: 'clipped',
      source: '',
    },
    {
      range: { start: { line: 0, character: 2 }, end: { line: 0, character: 2 } },
      severity: 'hint',
      message: 'empty',
    },
  ])
  assert.equal(mapped.length, 4)
  assert.deepEqual(mapped[0], {
    from: 7,
    to: 9,
    severity: 'warning',
    message: 'unused',
    source: 'gopls',
  })
  assert.deepEqual(mapped[1], {
    from: 0,
    to: doc.length,
    severity: 'error',
    message: 'reversed',
  })
  assert.deepEqual(mapped[2], {
    from: doc.length,
    to: doc.length,
    severity: 'info',
    message: 'clipped',
  })
  assert.equal(mapped[3].from, 2)
  assert.equal(mapped[3].to, 2)
  assert.equal(mapped[3].severity, 'hint')
  for (const diagnostic of mapped) {
    assert.ok(diagnostic.from >= 0 && diagnostic.from <= diagnostic.to && diagnostic.to <= doc.length)
  }
})

test('diagnostics: 非法输入被跳过或回退为空列表', () => {
  assert.deepEqual(toCodeMirrorDiagnostics(doc, null), [])
  assert.deepEqual(toCodeMirrorDiagnostics(doc, undefined), [])
  assert.deepEqual(toCodeMirrorDiagnostics(doc, []), [])
  const mapped = toCodeMirrorDiagnostics(doc, [
    null,
    { severity: 'error', message: 'no range' },
    { range: null, severity: 'error', message: 'null range' },
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      severity: 'error',
      message: 'ok',
      source: 'ts',
    },
  ])
  assert.equal(mapped.length, 1)
  assert.equal(mapped[0].message, 'ok')
  assert.equal(mapped[0].source, 'ts')
})
