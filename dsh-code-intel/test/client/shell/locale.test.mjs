import test from 'node:test'
import assert from 'node:assert/strict'

import { NS, en, zh } from '../../../src/client/locale.ts'
import { ERROR_CODES, errorMessageKey } from '../../../src/client/shell/logic.ts'

test('locale dictionaries are complete, non-empty and bilingual', () => {
  assert.equal(NS, 'codeIntel')
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.deepEqual(enKeys, zhKeys)
  for (const key of zhKeys) {
    assert.notEqual(zh[key].trim(), '', `zh ${key}`)
    assert.notEqual(en[key].trim(), '', `en ${key}`)
  }
})

test('every protocol error code has both locale entries', () => {
  for (const code of ERROR_CODES) {
    const key = errorMessageKey(code)
    assert.ok(Object.hasOwn(zh, key), `zh missing ${key}`)
    assert.ok(Object.hasOwn(en, key), `en missing ${key}`)
  }
})

test('editor and search labels required by contracts are present', () => {
  const keys = [
    'editor.ariaLabel', 'editor.definitionsTitle', 'editor.noDefinitions',
    'editor.definitionFailed', 'editor.definitionsTruncated', 'editor.close',
    'search.Find', 'search.next', 'search.previous', 'search.all', 'search.matchCase',
    'search.regexp', 'search.byWord', 'search.close', 'search.currentMatch', 'search.onLine',
  ]
  for (const key of keys) {
    assert.ok(Object.hasOwn(zh, key), `zh missing ${key}`)
    assert.ok(Object.hasOwn(en, key), `en missing ${key}`)
  }
})
