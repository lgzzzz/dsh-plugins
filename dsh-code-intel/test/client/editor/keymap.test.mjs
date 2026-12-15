/**
 * 只读 keymap 过滤测试：确保不会注册会修改文档的标准命令。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { standardKeymap } from '@codemirror/commands'
import {
  commandName,
  isReadOnlyCommandName,
  isReadOnlyKeyBinding,
  readOnlyKeyBindings,
} from '../../../src/client/editor/keymap.ts'

const command = name => Object.defineProperty(() => true, 'name', { value: name })

test('keymap: 命令名判定', () => {
  assert.equal(commandName(command('cursorCharLeft')), 'cursorCharLeft')
  assert.equal(commandName(null), undefined)
  assert.equal(commandName({}), undefined)
  assert.equal(commandName(() => {}), '')
  assert.equal(isReadOnlyCommandName('cursorCharLeft'), true)
  assert.equal(isReadOnlyCommandName('selectAll'), true)
  assert.equal(isReadOnlyCommandName('simplifySelection'), true)
  assert.equal(isReadOnlyCommandName('deleteCharBackward'), false)
  assert.equal(isReadOnlyCommandName('insertNewlineAndIndent'), false)
  assert.equal(isReadOnlyCommandName(undefined), false)
})

test('keymap: 伪造绑定过滤', () => {
  assert.equal(isReadOnlyKeyBinding({ run: command('cursorCharLeft') }), true)
  assert.equal(isReadOnlyKeyBinding({ run: command('cursorCharLeft'), shift: command('selectCharLeft') }), true)
  assert.equal(isReadOnlyKeyBinding({ run: command('deleteCharForward') }), false)
  assert.equal(isReadOnlyKeyBinding({ run: command('cursorCharLeft'), shift: command('insertNewlineAndIndent') }), false)
  assert.equal(isReadOnlyKeyBinding({ run: nonFunctionObjectWithName() }), false)
  assert.equal(isReadOnlyKeyBinding({}), false)
  assert.equal(isReadOnlyKeyBinding({ run: undefined, shift: undefined }), false)
})

function nonFunctionObjectWithName() {
  return { name: 'cursorCharLeft' }
}

test('keymap: standardKeymap 过滤后不含改文档命令', () => {
  const all = standardKeymap
  const filtered = readOnlyKeyBindings(all)
  assert.ok(filtered.length > 0)
  assert.ok(filtered.length < all.length)

  const filteredRuns = filtered.flatMap(binding => [commandName(binding.run), commandName(binding.shift)])
    .filter(name => name !== undefined)
  assert.ok(filteredRuns.includes('selectAll'))
  assert.ok(filteredRuns.includes('cursorCharLeft'))
  for (const name of filteredRuns) {
    assert.match(name, /^(?:cursor|select|simplifySelection)/)
  }
  for (const forbidden of [
    'insertNewlineAndIndent',
    'deleteCharBackward',
    'deleteCharForward',
    'deleteGroupBackward',
    'deleteGroupForward',
    'deleteLineBoundaryBackward',
    'deleteLineBoundaryForward',
    'deleteToLineEnd',
    'splitLine',
    'transposeChars',
  ]) {
    assert.equal(filteredRuns.includes(forbidden), false, `不应保留 ${forbidden}`)
  }

  // 过滤后仍保留方向键与全选（Mod-a）这类只读交互。
  const keys = filtered.map(binding => binding.key).filter(key => key !== undefined)
  assert.ok(keys.includes('ArrowLeft'))
  assert.ok(keys.includes('ArrowDown'))
  assert.ok(keys.includes('Mod-a'))
  assert.equal(keys.includes('Enter'), false)
  assert.equal(keys.includes('Backspace'), false)
  assert.equal(keys.includes('Delete'), false)
})
