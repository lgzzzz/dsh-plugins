/**
 * 外部文档更新的归一化与最小 changes 测试。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyTextChange,
  documentChange,
  minimalChange,
  normalizeLineEndings,
} from '../../../src/client/editor/document-diff.ts'

function roundTrip(previous, next) {
  const change = minimalChange(previous, next)
  if (change === null) return previous
  assert.ok(change.from >= 0 && change.to >= change.from && change.to <= previous.length)
  assert.equal(applyTextChange(previous, change), next)
  return next
}

test('document-diff: 换行符归一化', () => {
  assert.equal(normalizeLineEndings('a\r\nb\r\nc'), 'a\nb\nc')
  assert.equal(normalizeLineEndings('a\rb\rc'), 'a\nb\nc')
  assert.equal(normalizeLineEndings('a\nb'), 'a\nb')
  assert.equal(normalizeLineEndings(''), '')
})

test('document-diff: 相同文本返回 null', () => {
  assert.equal(minimalChange('same', 'same'), null)
  assert.equal(minimalChange('', ''), null)
  assert.equal(documentChange('a\nb', 'a\r\nb'), null)
})

test('document-diff: 追加、前置、替换、删除与空文本', () => {
  assert.deepEqual(minimalChange('abc', 'abcdef'), { from: 3, to: 3, insert: 'def' })
  assert.deepEqual(minimalChange('abcdef', 'abc'), { from: 3, to: 6, insert: '' })
  assert.deepEqual(minimalChange('abc', 'xabc'), { from: 0, to: 0, insert: 'x' })
  assert.deepEqual(minimalChange('abcdef', 'abXYef'), { from: 2, to: 4, insert: 'XY' })
  assert.deepEqual(minimalChange('abc', 'xyz'), { from: 0, to: 3, insert: 'xyz' })
  assert.deepEqual(minimalChange('', 'abc'), { from: 0, to: 0, insert: 'abc' })
  assert.deepEqual(minimalChange('abc', ''), { from: 0, to: 3, insert: '' })
  roundTrip('abc', 'abcdef')
  roundTrip('abcdef', 'abc')
  roundTrip('abcdef', 'abXYef')
  roundTrip('', 'abc')
  roundTrip('abc', '')
})

test('document-diff: CRLF 新文本只产生内容变化', () => {
  const previous = 'a\nb\n'
  const change = documentChange(previous, 'a\r\nb\r\nc\r\n')
  assert.deepEqual(change, { from: 4, to: 4, insert: 'c\n' })
  const applied = applyTextChange(previous, change)
  assert.equal(applied, 'a\nb\nc\n')
  assert.equal(applied, normalizeLineEndings('a\r\nb\r\nc\r\n'))
})

test('document-diff: 代理对边界不切开码点', () => {
  const cases = [
    ['a😀b', 'a😁b'],
    ['a😀b', 'a😀c'],
    ['a😀', 'a😀b'],
    ['a😀b', 'a😀'],
    ['😀', '😁'],
    ['x😀y😀z', 'x😀Y😀z'],
  ]
  for (const [previous, next] of cases) {
    roundTrip(previous, next)
  }
})

test('document-diff: 随机文本往返一致', () => {
  // 固定的伪随机序列，覆盖 emoji、换行和普通字符的混合编辑。
  let seed = 0x2f6e2b1
  const rand = max => {
    seed = (seed * 1664525 + 1013904223) >>> 0
    return seed % max
  }
  const alphabet = ['a', 'b', 'c', '\n', ' ', '😀', '😁', 'é']
  const make = () => {
    let text = ''
    const length = rand(30)
    for (let i = 0; i < length; i += 1) text += alphabet[rand(alphabet.length)]
    return text
  }
  for (let i = 0; i < 300; i += 1) {
    const previous = make()
    const next = make()
    const change = minimalChange(previous, next)
    if (change === null) {
      assert.equal(previous, next)
    } else {
      assert.equal(applyTextChange(previous, change), next)
    }
  }
})
