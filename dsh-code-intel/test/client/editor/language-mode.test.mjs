/**
 * languageId 到语法模式的纯映射测试。
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { syntaxModeForLanguage } from '../../../src/client/editor/language-mode.ts'

test('language-mode: 七种 languageId 映射', () => {
  assert.equal(syntaxModeForLanguage('go'), 'go')
  assert.equal(syntaxModeForLanguage('rust'), 'rust')
  assert.equal(syntaxModeForLanguage('python'), 'python')
  assert.equal(syntaxModeForLanguage('javascript'), 'javascript')
  assert.equal(syntaxModeForLanguage('javascriptreact'), 'javascriptreact')
  assert.equal(syntaxModeForLanguage('typescript'), 'typescript')
  assert.equal(syntaxModeForLanguage('typescriptreact'), 'typescriptreact')
  assert.equal(syntaxModeForLanguage('unknown'), null)
  assert.equal(syntaxModeForLanguage(''), null)
})
