import test from 'node:test'
import assert from 'node:assert/strict'
import {
  escapeMarkdownPlain,
  normalizeDefinition,
  normalizeDiagnostics,
  normalizeDocumentSymbols,
  normalizeHover,
  normalizeReferences,
  outlineKindOf,
} from '../../src/host/normalize.ts'
import {
  parseSessionFileAddress,
  relativePathUnder,
  resolveSessionTarget,
  sessionFileAddress,
} from '../../src/host/workspace.ts'

const context = { sessionId: 's1', workspaceRoot: '/ws' }

test('会话文件地址与 DSH 语法一致，并可往返解析', () => {
  const absolute = sessionFileAddress('s1', '/ws/dir/a b#c.ts')
  assert.ok(absolute.startsWith('dsh-resource://file/session/s1/'))
  assert.equal(absolute.includes('#'), false)
  const parsed = parseSessionFileAddress(absolute)
  assert.deepEqual(parsed, { sessionId: 's1', path: '/ws/dir/a b#c.ts' })

  const relative = sessionFileAddress('s1', './src/main.ts')
  assert.equal(relative, 'dsh-resource://file/session/s1/src/main.ts')
  assert.deepEqual(parseSessionFileAddress(relative), { sessionId: 's1', path: 'src/main.ts' })

  // 查询串与片段不影响解析；非 session 作用域拒绝。
  assert.deepEqual(parseSessionFileAddress(`${relative}?x=1#frag`), { sessionId: 's1', path: 'src/main.ts' })
  assert.equal(parseSessionFileAddress('dsh-resource://file/absolute/ws/a.ts'), undefined)
  assert.equal(parseSessionFileAddress('dsh-resource://file/session/%E0%A4%A/x'), undefined)
  assert.equal(parseSessionFileAddress('dsh-resource://file/session/s1/'), undefined)
  assert.equal(parseSessionFileAddress('http://example.com/a'), undefined)
})

test('路径包含与目标解析', () => {
  assert.equal(relativePathUnder('/ws', '/ws/a.ts'), 'a.ts')
  assert.equal(relativePathUnder('/ws', '/ws'), '')
  assert.equal(relativePathUnder('/ws', '/ws2/a.ts'), undefined)
  assert.equal(relativePathUnder('/ws', '/outside/a.ts'), undefined)
  assert.equal(relativePathUnder('/ws', '/ws/../outside/a.ts'), undefined)

  assert.deepEqual(resolveSessionTarget('/ws', 'src/a.ts'), { target: '/ws/src/a.ts', relativePath: 'src/a.ts' })
  assert.deepEqual(resolveSessionTarget('/ws', '../outside/a.ts'), { target: '/outside/a.ts', relativePath: undefined })
  assert.deepEqual(resolveSessionTarget('/ws', '/ws2/a.ts'), { target: '/ws2/a.ts', relativePath: undefined })
})

test('hover 归一：markdown、plaintext 安全转义、MarkedString 代码块与范围校验', () => {
  assert.deepEqual(normalizeHover({
    contents: { kind: 'markdown', value: '**hi**' },
    range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } },
  }), {
    markdown: '**hi**',
    range: { start: { line: 0, character: 1 }, end: { line: 0, character: 2 } },
  })

  const plain = normalizeHover({ contents: { kind: 'plaintext', value: 'a *b* <i>x</i> & c\nnext' } })
  assert.ok(plain !== null)
  assert.equal(plain.markdown.includes('<i>'), false)
  assert.ok(plain.markdown.includes('\\*b\\*'))
  assert.ok(plain.markdown.includes('&lt;i&gt;x&lt;/i&gt;'))
  assert.ok(plain.markdown.includes('&amp;'))
  assert.ok(plain.markdown.includes('  \n'))
  assert.equal('range' in plain, false)

  const marked = normalizeHover({
    contents: [
      'first',
      { language: 'ts', value: 'const x = `a`' },
    ],
  })
  assert.ok(marked !== null)
  assert.ok(marked.markdown.includes('first'))
  assert.ok(marked.markdown.includes('```ts\nconst x = `a`\n```'))

  assert.equal(normalizeHover({ contents: { kind: 'plaintext', value: '   ' } }), null)
  assert.equal(normalizeHover(null), null)
  const badRange = normalizeHover({
    contents: { kind: 'markdown', value: 'x' },
    range: { start: { line: -1, character: 0 }, end: { line: 0, character: 1 } },
  })
  assert.deepEqual(badRange, { markdown: 'x' })
  assert.equal(escapeMarkdownPlain('`'), '\\`')
})

test('definition 归一：LocationLink 选区优先、去重、过滤工作区外与非法范围、截断', () => {
  const target = 'file:///ws/target.ts'
  const raw = [
    {
      targetUri: target,
      targetRange: { start: { line: 1, character: 0 }, end: { line: 1, character: 10 } },
      targetSelectionRange: { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } },
    },
    {
      targetUri: target,
      targetRange: { start: { line: 1, character: 0 }, end: { line: 1, character: 10 } },
      targetSelectionRange: { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } },
    },
    { targetUri: 'file:///outside/secret.ts', targetRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, targetSelectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
    { targetUri: target, targetRange: { start: { line: -1, character: 0 }, end: { line: 0, character: 1 } }, targetSelectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
  ]
  const result = normalizeDefinition(raw, context)
  assert.equal(result.truncated, false)
  assert.equal(result.items.length, 1)
  const item = result.items[0]
  assert.equal(item.path, 'target.ts')
  assert.deepEqual(parseSessionFileAddress(item.address), { sessionId: 's1', path: '/ws/target.ts' })
  assert.deepEqual(item.range, { start: { line: 1, character: 0 }, end: { line: 1, character: 10 } })
  assert.deepEqual(item.selectionRange, { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } })
})

test('definition 支持 Location 形式与截断标记', () => {
  const raw = [
    { uri: 'file:///ws/a.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
    { uri: 'file:///ws/a.ts', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } } },
    { uri: 'file:///ws/a.ts', range: { start: { line: 2, character: 0 }, end: { line: 2, character: 1 } } },
  ]
  const all = normalizeDefinition(raw, context, 2)
  assert.equal(all.items.length, 2)
  assert.equal(all.truncated, true)
  assert.deepEqual(all.items[0].selectionRange, all.items[0].range)
  assert.equal(normalizeDefinition(null, context).items.length, 0)
})

test('references 过滤工作区外、去重并给出总数与截断', () => {
  const raw = [
    { uri: 'file:///ws/a.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
    { uri: 'file:///ws/a.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
    { uri: 'file:///ws/target.ts', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 2 } } },
    { uri: 'file:///outside/secret.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
    { uri: 'untitled:foo', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
  ]
  const all = normalizeReferences(raw, context)
  assert.equal(all.total, 2)
  assert.equal(all.truncated, false)
  assert.equal(all.items.length, 2)
  assert.deepEqual(all.items.map(item => item.path), ['a.ts', 'target.ts'])

  const capped = normalizeReferences(raw, context, 1)
  assert.equal(capped.total, 2)
  assert.equal(capped.items.length, 1)
  assert.equal(capped.truncated, true)
})

test('documentSymbol 兼容嵌套 DocumentSymbol 与扁平 SymbolInformation', () => {
  const nested = normalizeDocumentSymbols([
    {
      name: 'Main',
      detail: 'class',
      kind: 5,
      range: { start: { line: 0, character: 0 }, end: { line: 2, character: 0 } },
      selectionRange: { start: { line: 0, character: 6 }, end: { line: 0, character: 10 } },
      children: [
        {
          name: 'run',
          kind: 6,
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 10 } },
          selectionRange: { start: { line: 1, character: 2 }, end: { line: 1, character: 5 } },
          deprecated: true,
          children: [],
        },
        {
          name: 'bad',
          kind: 6,
          range: { start: { line: -1, character: 0 }, end: { line: 1, character: 1 } },
          selectionRange: { start: { line: 1, character: 0 }, end: { line: 1, character: 1 } },
          children: [],
        },
      ],
    },
  ])
  assert.equal(nested.symbols.length, 1)
  const main = nested.symbols[0]
  assert.equal(main.name, 'Main')
  assert.equal(main.kind, 'class')
  assert.equal(main.detail, 'class')
  assert.equal(main.children.length, 1)
  assert.equal(main.children[0].kind, 'method')
  assert.equal(main.children[0].deprecated, true)

  const flat = normalizeDocumentSymbols([
    {
      name: 'FlatFn',
      kind: 12,
      location: { uri: 'file:///ws/a.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } },
      tags: [1],
    },
    {
      name: 'Bad',
      kind: 12,
      location: { uri: 'file:///ws/a.ts', range: { start: { line: -1, character: 0 }, end: { line: 0, character: 1 } } },
    },
  ])
  assert.equal(flat.symbols.length, 1)
  assert.equal(flat.symbols[0].name, 'FlatFn')
  assert.equal(flat.symbols[0].kind, 'function')
  assert.equal(flat.symbols[0].deprecated, true)
  assert.deepEqual(flat.symbols[0].children, [])
  assert.equal(outlineKindOf(999), 'unknown')
  assert.deepEqual(normalizeDocumentSymbols('nope'), { symbols: [] })
})

test('diagnostics 归一：severity、code/source、related 映射与上限', () => {
  const raw = [
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } },
      severity: 2,
      message: 'warn',
      source: 'fake',
      code: 42,
      relatedInformation: [
        {
          message: 'inside',
          location: { uri: 'file:///ws/target.ts', range: { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } } },
        },
        {
          message: 'outside',
          location: { uri: 'file:///outside/x.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
        },
      ],
    },
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      severity: 4,
      message: 'hint',
      code: 'X1',
    },
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      severity: 3,
      message: 'info',
    },
    {
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      message: 'no severity',
    },
    {
      range: { start: { line: -1, character: 0 }, end: { line: 0, character: 1 } },
      message: 'bad range',
    },
  ]
  const items = normalizeDiagnostics(raw, context)
  assert.equal(items.length, 4)
  assert.equal(items[0].severity, 'warning')
  assert.equal(items[0].source, 'fake')
  assert.equal(items[0].code, '42')
  assert.equal(items[0].related.length, 2)
  assert.equal(items[0].related[0].address !== undefined, true)
  assert.equal(items[0].related[0].path, 'target.ts')
  assert.deepEqual(items[0].related[0].range, { start: { line: 1, character: 0 }, end: { line: 1, character: 3 } })
  assert.deepEqual(items[0].related[1], { message: 'outside' })
  assert.equal(items[1].severity, 'hint')
  assert.equal(items[1].code, 'X1')
  assert.equal(items[2].severity, 'info')
  assert.equal(items[3].severity, 'error')
  assert.equal(normalizeDiagnostics(raw, context, 1).length, 1)
  assert.deepEqual(normalizeDiagnostics('bad', context), [])
})
