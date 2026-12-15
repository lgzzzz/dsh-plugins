/**
 * LSP 位置与 CodeMirror offset 换算的纯逻辑测试。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { Text } from '@codemirror/state'
import {
  lspPositionToOffset,
  lspRangeToOffsets,
  navigationOffset,
  offsetToLspPosition,
} from '../../../src/client/editor/position.ts'

const docOf = lines => Text.of(lines)

test('position: 基本行列到 offset 与反向换算', () => {
  const doc = docOf(['alpha', 'beta', 'gamma'])
  assert.equal(doc.lines, 3)
  assert.equal(lspPositionToOffset(doc, { line: 0, character: 0 }), 0)
  assert.equal(lspPositionToOffset(doc, { line: 0, character: 5 }), 5)
  assert.equal(lspPositionToOffset(doc, { line: 1, character: 0 }), 6)
  assert.equal(lspPositionToOffset(doc, { line: 1, character: 2 }), 8)
  assert.equal(lspPositionToOffset(doc, { line: 2, character: 5 }), doc.length)

  assert.deepEqual(offsetToLspPosition(doc, 0), { line: 0, character: 0 })
  assert.deepEqual(offsetToLspPosition(doc, 5), { line: 0, character: 5 })
  assert.deepEqual(offsetToLspPosition(doc, 6), { line: 1, character: 0 })
  assert.deepEqual(offsetToLspPosition(doc, 11), { line: 2, character: 0 })
  assert.deepEqual(offsetToLspPosition(doc, doc.length), { line: 2, character: 5 })
})

test('position: 越界行、列与非法数字被钳制', () => {
  const doc = docOf(['alpha', 'beta'])
  assert.equal(lspPositionToOffset(doc, { line: -3, character: -9 }), 0)
  assert.equal(lspPositionToOffset(doc, { line: 99, character: 999 }), doc.length)
  assert.equal(lspPositionToOffset(doc, { line: 0, character: 999 }), 5)
  assert.equal(lspPositionToOffset(doc, { line: 1, character: Number.NaN }), 6)
  assert.equal(lspPositionToOffset(doc, { line: Number.POSITIVE_INFINITY, character: 2 }), 2)
  assert.equal(lspPositionToOffset(doc, { line: 0, character: 2.9 }), 2)

  assert.deepEqual(offsetToLspPosition(doc, -10), { line: 0, character: 0 })
  assert.deepEqual(offsetToLspPosition(doc, 9999), { line: 1, character: 4 })
  assert.deepEqual(offsetToLspPosition(doc, Number.NaN), { line: 0, character: 0 })
  assert.deepEqual(offsetToLspPosition(doc, 6.8), { line: 1, character: 0 })
})

test('position: 尾随换行产生最后一个空行', () => {
  const doc = docOf(['a', ''])
  assert.equal(doc.lines, 2)
  assert.equal(doc.length, 2)
  assert.equal(lspPositionToOffset(doc, { line: 1, character: 0 }), 2)
  assert.equal(lspPositionToOffset(doc, { line: 1, character: 10 }), 2)
  assert.deepEqual(offsetToLspPosition(doc, 2), { line: 1, character: 0 })
  assert.deepEqual(offsetToLspPosition(doc, 1), { line: 0, character: 1 })
})

test('position: 代理对列不会切开 emoji', () => {
  const doc = docOf(['a😀b'])
  // a(0) 😀(1..2) b(3)，行长度 UTF-16 为 4。
  assert.equal(lspPositionToOffset(doc, { line: 0, character: 1 }, 'start'), 1)
  assert.equal(lspPositionToOffset(doc, { line: 0, character: 1 }, 'end'), 1)
  assert.equal(lspPositionToOffset(doc, { line: 0, character: 2 }, 'start'), 1)
  assert.equal(lspPositionToOffset(doc, { line: 0, character: 2 }, 'end'), 3)
  assert.equal(lspPositionToOffset(doc, { line: 0, character: 3 }), 3)
  assert.equal(lspPositionToOffset(doc, { line: 0, character: 2 }), 1)
  assert.deepEqual(offsetToLspPosition(doc, 3), { line: 0, character: 3 })
})

test('position: 范围起点/终点各自吸附并保证 from <= to', () => {
  const doc = docOf(['a😀b', 'cd'])
  const range = lspRangeToOffsets(doc, {
    start: { line: 0, character: 2 },
    end: { line: 0, character: 2 },
  })
  // 起点后退、终点前进，空区间覆盖整个 emoji。
  assert.deepEqual(range, { from: 1, to: 3 })

  const reversed = lspRangeToOffsets(doc, {
    start: { line: 1, character: 2 },
    end: { line: 0, character: 0 },
  })
  assert.deepEqual(reversed, { from: 0, to: doc.length })

  const clipped = lspRangeToOffsets(doc, {
    start: { line: 99, character: 99 },
    end: { line: 1, character: 999 },
  })
  assert.deepEqual(clipped, { from: doc.length, to: doc.length })

  const multi = lspRangeToOffsets(doc, {
    start: { line: 0, character: 4 },
    end: { line: 1, character: 1 },
  })
  assert.deepEqual(multi, { from: 4, to: 6 })
})

test('position: 1 基导航行列钳制与缺省列', () => {
  const doc = docOf(['alpha', 'beta', 'gamma'])
  assert.deepEqual(navigationOffset(doc, { line: 2, column: 3 }), { offset: 8, lineNumber: 2, columnNumber: 3 })
  assert.deepEqual(navigationOffset(doc, { line: 2 }), { offset: 6, lineNumber: 2, columnNumber: 1 })
  assert.deepEqual(navigationOffset(doc, { line: 2, column: 0 }), { offset: 6, lineNumber: 2, columnNumber: 1 })
  assert.deepEqual(navigationOffset(doc, { line: 2, column: -4 }), { offset: 6, lineNumber: 2, columnNumber: 1 })
  assert.deepEqual(navigationOffset(doc, { line: 2, column: 999 }), { offset: 10, lineNumber: 2, columnNumber: 5 })
  assert.deepEqual(navigationOffset(doc, { line: 0, column: 2 }), { offset: 1, lineNumber: 1, columnNumber: 2 })
  assert.deepEqual(navigationOffset(doc, { line: 999, column: 2 }), { offset: 12, lineNumber: 3, columnNumber: 2 })
  assert.deepEqual(navigationOffset(doc, { line: Number.NaN, column: Number.NaN }), { offset: 0, lineNumber: 1, columnNumber: 1 })
})
