/**
 * 定义归一化与定义点击手势判定测试。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  isDefinitionClick,
  isMacPlatform,
  normalizeDefinitionResult,
  normalizeLocationItem,
  summarizeLocation,
} from '../../../src/client/editor/definition.ts'

const range = (sl, sc, el, ec) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec },
})

const item = (address, startLine = 0) => ({
  address,
  path: address.replace('file://', ''),
  range: range(startLine, 0, startLine, 4),
  selectionRange: range(startLine, 1, startLine, 3),
  snippet: 'const x = 1',
})

test('definition: null、空列表、非法结构与单/多目标', () => {
  assert.deepEqual(normalizeDefinitionResult(null), { kind: 'failed' })
  assert.deepEqual(normalizeDefinitionResult(undefined), { kind: 'failed' })
  assert.deepEqual(normalizeDefinitionResult({ items: [], truncated: false }), { kind: 'empty' })
  assert.deepEqual(normalizeDefinitionResult({ items: 'nope', truncated: false }), { kind: 'failed' })

  const single = normalizeDefinitionResult({ items: [item('file:///a.go')], truncated: false })
  assert.equal(single.kind, 'single')
  assert.equal(single.item.address, 'file:///a.go')
  assert.equal(single.item.snippet, 'const x = 1')
  assert.equal(single.truncated, false)

  const multiple = normalizeDefinitionResult({
    items: [item('file:///a.go', 0), item('file:///b.go', 2)],
    truncated: true,
  })
  assert.equal(multiple.kind, 'multiple')
  assert.equal(multiple.items.length, 2)
  assert.equal(multiple.truncated, true)
})

test('definition: 非法条目过滤、倒序范围纠正与 path/snippet 回退', () => {
  assert.equal(normalizeLocationItem(null), null)
  assert.equal(normalizeLocationItem({ address: '', range: range(0, 0, 0, 1), selectionRange: range(0, 0, 0, 1) }), null)
  assert.equal(normalizeLocationItem({ address: 'file:///a', range: null, selectionRange: null }), null)
  const invalidRangeWithSelection = normalizeLocationItem({
    address: 'file:///a',
    range: { start: { line: Number.NaN, character: 0 }, end: { line: 0, character: 1 } },
    selectionRange: range(0, 0, 0, 1),
  })
  assert.ok(invalidRangeWithSelection !== null)
  assert.deepEqual(invalidRangeWithSelection.range, range(0, 0, 0, 1))
  assert.deepEqual(invalidRangeWithSelection.selectionRange, range(0, 0, 0, 1))
  assert.equal(normalizeLocationItem({
    address: 'file:///a',
    range: { start: { line: Number.NaN, character: 0 }, end: { line: 0, character: 1 } },
    selectionRange: null,
  }), null)

  const reversed = normalizeLocationItem({
    address: 'file:///a',
    range: range(3, 5, 1, 1),
    selectionRange: range(2, 2, 2, 2),
    snippet: 42,
  })
  assert.ok(reversed !== null)
  assert.deepEqual(reversed.range, { start: { line: 1, character: 1 }, end: { line: 3, character: 5 } })
  assert.equal(reversed.path, 'file:///a')
  assert.equal('snippet' in reversed, false)

  const fallback = normalizeLocationItem({
    address: 'file:///b',
    range: range(1, 0, 1, 2),
    selectionRange: null,
  })
  assert.ok(fallback !== null)
  assert.deepEqual(fallback.selectionRange, range(1, 0, 1, 2))

  const allInvalid = normalizeDefinitionResult({
    items: [
      null,
      { address: '', range: range(0, 0, 0, 1), selectionRange: range(0, 0, 0, 1) },
      { address: 'file:///a', range: null, selectionRange: null },
    ],
    truncated: false,
  })
  assert.deepEqual(allInvalid, { kind: 'failed' })
})

test('definition: 相同地址与选区范围的重复目标被去重', () => {
  const result = normalizeDefinitionResult({
    items: [
      item('file:///a.go', 0),
      { ...item('file:///a.go', 0), snippet: 'duplicate' },
      item('file:///a.go', 0), // 同地址同选区范围
      item('file:///b.go', 0),
    ],
    truncated: false,
  })
  assert.equal(result.kind, 'multiple')
  assert.equal(result.items.length, 2)
  assert.equal(result.items[0].snippet, 'const x = 1')
})

test('definition: 1 基展示摘要', () => {
  const summary = summarizeLocation({
    address: 'file:///a.go',
    path: 'src/a.go',
    range: range(9, 0, 9, 5),
    selectionRange: range(9, 2, 9, 4),
  })
  assert.deepEqual(summary, { path: 'src/a.go', line: 10, column: 3 })
})

test('definition: 平台识别', () => {
  assert.equal(isMacPlatform('MacIntel'), true)
  assert.equal(isMacPlatform('macOS'), true)
  assert.equal(isMacPlatform('iPhone'), true)
  assert.equal(isMacPlatform('Win32'), false)
  assert.equal(isMacPlatform('Linux x86_64'), false)
  assert.equal(isMacPlatform(''), false)
  assert.equal(isMacPlatform(undefined), false)
  assert.equal(isMacPlatform(null), false)
})

test('definition: Cmd+Click / Ctrl+Click 修饰键', () => {
  const base = { button: 0, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }
  // macOS 只认 Meta（Cmd），Ctrl+Click 是系统右键菜单。
  assert.equal(isDefinitionClick({ ...base, metaKey: true }, true), true)
  assert.equal(isDefinitionClick({ ...base, ctrlKey: true }, true), false)
  assert.equal(isDefinitionClick({ ...base, metaKey: true, ctrlKey: true }, true), false)
  // Windows/Linux 只认 Ctrl。
  assert.equal(isDefinitionClick({ ...base, ctrlKey: true }, false), true)
  assert.equal(isDefinitionClick({ ...base, metaKey: true }, false), false)
  assert.equal(isDefinitionClick({ ...base, ctrlKey: true, metaKey: true }, false), false)
  // 其它修饰键与非主键不触发。
  assert.equal(isDefinitionClick({ ...base, ctrlKey: true, altKey: true }, false), false)
  assert.equal(isDefinitionClick({ ...base, metaKey: true, shiftKey: true }, true), false)
  assert.equal(isDefinitionClick({ ...base, metaKey: true, button: 2 }, true), false)
  assert.equal(isDefinitionClick({ metaKey: true, ctrlKey: false }, true), true)
})
