import test from 'node:test'
import assert from 'node:assert/strict'

import {
  ERROR_CODES,
  countDiagnostics,
  errorMessageKey,
  formatCursorPosition,
  groupReferencesByFile,
  isErrorCode,
  isReferencesShortcut,
  jumpLabelParams,
  lspSocketUrl,
  navigationParamsForPosition,
  navigationPositionOf,
  navigationRequestFromTab,
  nextRovingIndex,
  normalizeErrorInfo,
  serverStateKey,
  splitPath,
} from '../../../src/client/shell/logic.ts'

function location(address, path, line, character) {
  return {
    address,
    path,
    range: { start: { line, character }, end: { line, character: character + 3 } },
    selectionRange: { start: { line, character }, end: { line, character: character + 3 } },
    snippet: 'snippet',
  }
}

test('lspSocketUrl resolves relative to document/transport base and switches protocols', () => {
  assert.equal(lspSocketUrl('http://127.0.0.1:3080/'), 'ws://127.0.0.1:3080/code-intel/lsp')
  assert.equal(lspSocketUrl('https://dsh.example.test/'), 'wss://dsh.example.test/code-intel/lsp')
  assert.equal(lspSocketUrl('https://dsh.example.test/app/'), 'wss://dsh.example.test/app/code-intel/lsp')
  assert.equal(lspSocketUrl('http://127.0.0.1:3080/app'), 'ws://127.0.0.1:3080/code-intel/lsp')

  const previous = globalThis.__DSH_TRANSPORT__
  try {
    globalThis.__DSH_TRANSPORT__ = { streamBaseUrl: 'https://host.test/prefix/' }
    assert.equal(lspSocketUrl(), 'wss://host.test/prefix/code-intel/lsp')
    delete globalThis.__DSH_TRANSPORT__
    assert.throws(() => lspSocketUrl(), /no base URL/)
  } finally {
    if (previous === undefined) delete globalThis.__DSH_TRANSPORT__
    else globalThis.__DSH_TRANSPORT__ = previous
  }
})

test('position and tab navigation parameters convert to 1-based line and column', () => {
  assert.deepEqual(navigationParamsForPosition({ line: 0, character: 0 }), { line: 1, column: 1 })
  assert.deepEqual(navigationParamsForPosition({ line: 9, character: 3 }), { line: 10, column: 4 })
  assert.deepEqual(navigationPositionOf({ line: 4, character: 7 }), { line: 5, column: 8 })

  assert.deepEqual(navigationRequestFromTab({ line: 3, column: 5 }, 7), { line: 3, column: 5, revision: 7 })
  assert.deepEqual(navigationRequestFromTab({ line: 3 }, 2), { line: 3, revision: 2 })
  // Invalid column is omitted, invalid line rejects the whole request.
  assert.deepEqual(navigationRequestFromTab({ line: 3, column: 0 }, 1), { line: 3, revision: 1 })
  assert.equal(navigationRequestFromTab({ line: 0 }, 1), null)
  assert.equal(navigationRequestFromTab({ line: '3' }, 1), null)
  assert.equal(navigationRequestFromTab(null, 1), null)
  assert.equal(navigationRequestFromTab(undefined, 1), null)
})

test('references group by file preserving first-seen and per-file order', () => {
  const items = [
    location('a', 'src/a.ts', 1, 0),
    location('b', 'src/b.ts', 5, 2),
    location('a', 'src/a.ts', 9, 4),
    location('c', 'src/c.ts', 0, 0),
  ]
  const groups = groupReferencesByFile(items)
  assert.deepEqual(groups.map(group => group.address), ['a', 'b', 'c'])
  assert.deepEqual(groups[0].items.map(item => item.selectionRange.start.line), [1, 9])
  assert.equal(groups[0].path, 'src/a.ts')
  assert.deepEqual(groupReferencesByFile([]), [])
})

test('diagnostics counts and cursor formatting are 1-based', () => {
  const diagnostics = [
    { severity: 'error', message: 'e1' },
    { severity: 'warning', message: 'w1' },
    { severity: 'warning', message: 'w2' },
    { severity: 'info', message: 'i' },
    { severity: 'hint', message: 'h' },
  ]
  assert.deepEqual(countDiagnostics(diagnostics), { errors: 1, warnings: 2 })
  assert.deepEqual(countDiagnostics([]), { errors: 0, warnings: 0 })
  assert.deepEqual(formatCursorPosition({ line: 0, character: 0 }), { line: 1, column: 1 })
  assert.deepEqual(formatCursorPosition({ line: 11, character: 3 }), { line: 12, column: 4 })
  assert.equal(formatCursorPosition(null), null)
})

test('path splitting and jump label params', () => {
  assert.deepEqual(splitPath('/workspace/src/a.ts'), { directory: '/workspace/src/', name: 'a.ts' })
  assert.deepEqual(splitPath('src\\a.ts'), { directory: 'src\\', name: 'a.ts' })
  assert.deepEqual(splitPath('a.ts'), { directory: '', name: 'a.ts' })
  assert.deepEqual(jumpLabelParams('src/a.ts', { line: 2, character: 4 }), { path: 'src/a.ts', line: '3', column: '5' })
})

test('Shift+F12 references shortcut excludes simple F12 and other modifiers', () => {
  assert.equal(isReferencesShortcut({ key: 'F12', shiftKey: true }), true)
  assert.equal(isReferencesShortcut({ key: 'F12' }), false, 'simple F12 belongs to the editor')
  assert.equal(isReferencesShortcut({ key: 'F12', shiftKey: true, ctrlKey: true }), false)
  assert.equal(isReferencesShortcut({ key: 'F12', shiftKey: true, metaKey: true }), false)
  assert.equal(isReferencesShortcut({ key: 'F12', shiftKey: true, altKey: true }), false)
  assert.equal(isReferencesShortcut({ key: 'F12', shiftKey: true, defaultPrevented: true }), false)
  assert.equal(isReferencesShortcut({ key: 'F12', shiftKey: true, isComposing: true }), false)
  assert.equal(isReferencesShortcut({ key: 'F11', shiftKey: true }), false)
})

test('error codes map to localized keys with a safe fallback', () => {
  for (const code of ERROR_CODES) {
    assert.equal(isErrorCode(code), true)
    assert.match(errorMessageKey(code), /^error\./u)
  }
  assert.equal(isErrorCode('nope'), false)
  assert.equal(normalizeErrorInfo({ code: 'file-read-failed', message: 'm' }, 'fallback').code, 'file-read-failed')
  assert.deepEqual(normalizeErrorInfo({ code: 'nope' }, 'fallback'), { code: 'internal', message: 'fallback' })
  assert.deepEqual(normalizeErrorInfo(null, 'fallback'), { code: 'internal', message: 'fallback' })
})

test('server state keys cover lifecycle states', () => {
  assert.equal(serverStateKey('starting'), 'status.server.starting')
  assert.equal(serverStateKey('initializing'), 'status.server.initializing')
  assert.equal(serverStateKey('ready'), 'status.server.ready')
  assert.equal(serverStateKey('failed'), 'status.server.failed')
  assert.equal(serverStateKey('stopped'), 'status.server.stopped')
  assert.equal(serverStateKey(undefined), 'status.server.starting')
})

test('menu and tablist roving focus wraps and treats missing focus as before/after the list', () => {
  assert.equal(nextRovingIndex('ArrowDown', 0, 3, 'vertical'), 1)
  assert.equal(nextRovingIndex('ArrowDown', 2, 3, 'vertical'), 0)
  assert.equal(nextRovingIndex('ArrowUp', 0, 3, 'vertical'), 2)
  assert.equal(nextRovingIndex('Home', 2, 3, 'vertical'), 0)
  assert.equal(nextRovingIndex('End', 0, 3, 'vertical'), 2)
  assert.equal(nextRovingIndex('ArrowDown', -1, 3, 'vertical'), 0)
  assert.equal(nextRovingIndex('ArrowUp', -1, 3, 'vertical'), 2)
  assert.equal(nextRovingIndex('ArrowDown', 0, 3, 'vertical'), 1)
  // Wrong axis, unknown keys and empty lists are not handled.
  assert.equal(nextRovingIndex('ArrowRight', 0, 3, 'vertical'), null)
  assert.equal(nextRovingIndex('ArrowLeft', 0, 3, 'horizontal'), 2)
  assert.equal(nextRovingIndex('ArrowRight', 2, 3, 'horizontal'), 0)
  assert.equal(nextRovingIndex('a', 0, 3, 'vertical'), null)
  assert.equal(nextRovingIndex('ArrowDown', 0, 0, 'vertical'), null)
})
