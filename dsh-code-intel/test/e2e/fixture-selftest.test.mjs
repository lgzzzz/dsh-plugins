/**
 * verifier 夹具自检：不依赖 Host 实现，验证假 LSP 与语言夹具本身可用。
 *
 * 运行：pnpm --filter dsh-code-intel test:e2e （或 node --test 'test/e2e/**\/*.test.mjs'）
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  LspStdioClient,
  LspResponseError,
  encodeLspMessage,
  readJsonlLog,
  waitFor,
} from './support/lsp-stdio-client.mjs'
import {
  createTempDir,
  removeTempDir,
  snapshotTree,
  setTreeReadOnly,
  makeTreeWritable,
  assertUnderTempDir,
} from './support/workspace.mjs'
import {
  FIXTURE_LANGUAGE_ORDER,
  createLanguageFixtures,
  lineTextAt,
  positionOf,
} from './fixtures/language-fixtures.mjs'

const FAKE_LSP = new URL('./fixtures/fake-lsp.mjs', import.meta.url).pathname

/** 每个测试独立的 /private/tmp 目录，测试结束清理。 */
function tempDir(t, prefix = 'dsh-code-intel-selftest') {
  const dir = createTempDir(prefix)
  t.after(() => removeTempDir(dir))
  return dir
}

/** 解析日志里某方向的所有消息。 */
function messages(log, direction) {
  return log.filter(record => record.dir === direction).map(record => record.message)
}

/** 启动假 LSP 客户端。 */
function startFake(t, dir, extraArgs = [], options = {}) {
  const log = options.log ?? join(dir, 'fake-lsp.log')
  const client = new LspStdioClient({
    command: process.execPath,
    args: [FAKE_LSP, '--log', log, ...extraArgs],
    onServerRequest: options.onServerRequest,
  })
  t.after(async () => {
    if (!client.exited) {
      client.kill('SIGKILL')
      await client.waitForExit(1000).catch(() => {})
    }
  })
  return { client, log }
}

/** 打开一个文档。 */
function openDoc(client, uri, text, version = 1, languageId = 'typescript') {
  client.notify('textDocument/didOpen', {
    textDocument: { uri, languageId, version, text },
  })
}

test('假 LSP 编帧：分片、粘包与多字节 UTF-8', () => {
  const parser = new (class {
    constructor() {
      this.buffer = Buffer.alloc(0)
      this.received = []
    }
    feed(chunk) {
      this.buffer = Buffer.concat([this.buffer, chunk])
      for (;;) {
        const headerEnd = this.buffer.indexOf('\r\n\r\n')
        if (headerEnd === -1) return
        const header = this.buffer.subarray(0, headerEnd).toString('ascii')
        const match = /content-length:\s*(\d+)/i.exec(header)
        const length = Number(match[1])
        const bodyStart = headerEnd + 4
        if (this.buffer.length < bodyStart + length) return
        this.received.push(JSON.parse(this.buffer.subarray(bodyStart, bodyStart + length).toString('utf8')))
        this.buffer = this.buffer.subarray(bodyStart + length)
      }
    }
  })()
  const first = encodeLspMessage({ jsonrpc: '2.0', id: 1, method: 'x', params: { text: '你好🙂' } })
  const second = encodeLspMessage({ jsonrpc: '2.0', method: 'y' })
  const joined = Buffer.concat([first, second])
  // 一个字节一个字节喂入，覆盖跨头部与跨 body 分片。
  for (const byte of joined) parser.feed(Buffer.from([byte]))
  assert.equal(parser.received.length, 2)
  assert.equal(parser.received[0].params.text, '你好🙂')
  assert.equal(parser.received[1].method, 'y')
})

test('语言夹具生成器：/private/tmp 限制、位置正确、只读与清理', (t) => {
  assert.throws(() => createLanguageFixtures({ root: '/Users/lz/dsh-plugins/tmp-fixture' }), /outside/)
  assert.throws(() => assertUnderTempDir('/private/tmp'), /outside/)
  assert.throws(() => createLanguageFixtures({ root: '/private/tmp/..' }), /outside/)

  const fixtures = createLanguageFixtures()
  t.after(() => fixtures.restoreWritable())
  t.after(() => fixtures.cleanup())
  assert.ok(fixtures.root.startsWith('/private/tmp/'))
  assert.deepEqual(Object.keys(fixtures.languages), FIXTURE_LANGUAGE_ORDER)
  for (const language of FIXTURE_LANGUAGE_ORDER) {
    const entry = fixtures.languages[language]
    assert.ok(existsSync(entry.mainFile), `${language} main file exists`)
    for (const file of entry.files) assert.ok(existsSync(file.path), `${language} ${file.relative}`)
    const text = readFileSync(entry.mainFile, 'utf8')
    const { expected } = entry
    assert.ok(text.includes(expected.definition.targetLineIncludes), `${language} definition target exists`)
    const referenceLine = lineTextAt(text, expected.references.position.line)
    assert.ok(referenceLine.length > expected.references.position.character, `${language} ref position`)
    const hoverLine = lineTextAt(text, expected.hover.position.line)
    assert.ok(hoverLine.length > expected.hover.position.character, `${language} hover position`)
    assert.ok(
      expected.diagnostics.line >= 0 && expected.diagnostics.line < text.split('\n').length,
      `${language} diagnostics line`,
    )
    for (const position of [expected.definition.position, expected.references.position, expected.hover.position]) {
      assert.ok(position.line >= 0 && position.character >= 0)
    }
  }
  const ts = fixtures.languages.typescript
  const tsText = readFileSync(ts.mainFile, 'utf8')
  assert.equal(positionOf(tsText, 'const broken: number').line, ts.expected.diagnostics.line)
  assert.ok(fixtures.manifest.files.includes('typescript/src/main.ts'))
  assert.ok(fixtures.manifest.files.includes('go/go.mod'))

  // 只读切换后快照只差权限，内容不变；恢复后完全回到初始状态。
  const before = snapshotTree(fixtures.root)
  fixtures.setReadOnly()
  assert.equal(statSync(ts.mainFile).mode & 0o777, 0o444)
  assert.equal(statSync(ts.root).mode & 0o777, 0o555)
  assert.throws(() => writeFileSync(ts.mainFile, 'blocked'))
  fixtures.restoreWritable()
  const restored = snapshotTree(fixtures.root)
  assert.deepEqual(restored, before)

  // cleanup 自身要能清理只读树。
  fixtures.setReadOnly()
  fixtures.cleanup()
  assert.equal(existsSync(fixtures.root), false)
})

test('假 LSP：初始化延迟、文档共享、诊断、悬停、定义、引用、大纲与日志', async (t) => {
  const dir = tempDir(t)
  const { client, log } = startFake(t, dir, ['--init-delay-ms', '80', '--diagnostics-delay-ms', '15'])
  const uri = pathToFileURL(join(dir, 'sample.ts')).href
  const startedAt = Date.now()
  const initialize = client.request('initialize', {
    processId: process.pid,
    rootUri: pathToFileURL(dir).href,
    capabilities: {},
  })
  // initialize 响应尚未返回时就发送 didOpen：假 LSP 接收但不依赖顺序。
  openDoc(client, uri, 'const ERROR = 1;\nconst alpha = 2;\n')
  const initResult = await initialize
  const initElapsed = Date.now() - startedAt
  assert.ok(initElapsed >= 70, `initialize 应延迟约 80ms，实际 ${initElapsed}ms`)
  assert.deepEqual(initResult.serverInfo, { name: 'fake-lsp', version: '1.0.0' })
  assert.equal(initResult.capabilities.hoverProvider, true)
  client.notify('initialized', {})

  // 诊断：ERROR 行产生一条 error 诊断，版本随 didOpen 为 1。
  const diagnostics = await waitFor(() => {
    const hit = client.notifications.find(notice => notice.method === 'textDocument/publishDiagnostics'
      && notice.params?.uri === uri
      && notice.params?.diagnostics?.length === 1)
    return hit?.params
  }, { label: 'diagnostics' })
  assert.equal(diagnostics.version, 1)
  assert.deepEqual(diagnostics.diagnostics[0], {
    range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
    severity: 1,
    source: 'fake-lsp',
    code: 'FAKE001',
    message: 'Fake diagnostics marker',
  })

  const hover = await client.request('textDocument/hover', {
    textDocument: { uri },
    position: { line: 1, character: 6 },
  })
  assert.equal(hover.contents.kind, 'markdown')
  assert.match(hover.contents.value, /alpha/)
  assert.deepEqual(hover.range, {
    start: { line: 1, character: 6 },
    end: { line: 1, character: 11 },
  })

  const definition = await client.request('textDocument/definition', {
    textDocument: { uri },
    position: { line: 1, character: 6 },
  })
  assert.deepEqual(definition, { uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } })

  const refsWithDeclaration = await client.request('textDocument/references', {
    textDocument: { uri },
    position: { line: 1, character: 6 },
    context: { includeDeclaration: true },
  })
  assert.equal(refsWithDeclaration.length, 2)
  const refsWithoutDeclaration = await client.request('textDocument/references', {
    textDocument: { uri },
    position: { line: 1, character: 6 },
    context: { includeDeclaration: false },
  })
  assert.equal(refsWithoutDeclaration.length, 1)

  const symbols = await client.request('textDocument/documentSymbol', { textDocument: { uri } })
  assert.equal(symbols[0].name, 'FakeSymbol')
  assert.equal(symbols[0].kind, 12)
  assert.equal(symbols[0].children[0].name, 'FakeChild')

  // 未知方法回 -32601，不崩。
  await assert.rejects(
    client.request('textDocument/notARealMethod', {}),
    error => error instanceof LspResponseError && error.code === -32601,
  )

  // 日志里能看到入/出消息与 initialize 的延迟响应。
  const logRecords = readJsonlLog(log)
  assert.ok(logRecords.some(record => record.event === 'spawn' && record.pid > 0))
  const initializeIn = logRecords.find(record => record.dir === 'in' && record.message?.method === 'initialize')
  const initializeOut = logRecords.find(record => record.dir === 'out' && record.message?.id === initializeIn.message.id)
  assert.ok(initializeOut.at - initializeIn.at >= 70)
  const incomingMethods = messages(logRecords, 'in').map(message => message.method)
  assert.ok(incomingMethods.includes('textDocument/didOpen'))
  assert.ok(incomingMethods.includes('textDocument/hover'))
  assert.equal(messages(logRecords, 'in').filter(message => message.method === 'textDocument/didOpen').length, 1)

  await client.close()
  assert.equal(client.exitInfo.code, 0)
  const afterClose = readJsonlLog(log)
  assert.ok(afterClose.some(record => record.event === 'exit-notification'))
})

test('假 LSP：didChange 全量与增量、内容标记驱动结果、取消', async (t) => {
  const dir = tempDir(t)
  const { client, log } = startFake(t, dir)
  const initialize = client.request('initialize', {
    processId: process.pid,
    rootUri: pathToFileURL(dir).href,
    capabilities: {},
  })
  await initialize
  client.notify('initialized', {})
  const uri = pathToFileURL(join(dir, 'markers.ts')).href
  openDoc(client, uri, 'const ERROR = 1;\nconst beta = 2;\n')
  client.notify('textDocument/didChange', {
    textDocument: { uri, version: 2 },
    contentChanges: [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } }, text: 'OKAY' }],
  })
  await waitFor(() => client.notifications.some(notice => notice.method === 'textDocument/publishDiagnostics'
    && notice.params?.uri === uri && notice.params.version === 2 && notice.params.diagnostics.length === 0), {
    label: 'cleared diagnostics after incremental change',
  })
  const inRecords = readJsonlLog(log).filter(record => record.dir === 'in').map(record => record.message)
  const change = inRecords.find(message => message.method === 'textDocument/didChange')
  assert.equal(change.params.textDocument.version, 2)
  assert.equal(change.params.contentChanges[0].range.start.character, 6)

  // 全量替换为带标记的文本，验证内容驱动行为。
  client.notify('textDocument/didChange', {
    textDocument: { uri, version: 3 },
    contentChanges: [{ text: '%NO_HOVER% %MULTI_DEF% beta\n' }],
  })
  assert.equal(await client.request('textDocument/hover', { textDocument: { uri }, position: { line: 0, character: 2 } }), null)
  const multiDefinition = await client.request('textDocument/definition', {
    textDocument: { uri },
    position: { line: 0, character: 2 },
  })
  assert.equal(multiDefinition.length, 2)
  client.notify('textDocument/didChange', {
    textDocument: { uri, version: 4 },
    contentChanges: [{ text: '%LOCATION_LINK% beta\n' }],
  })
  const links = await client.request('textDocument/definition', {
    textDocument: { uri },
    position: { line: 0, character: 2 },
  })
  assert.equal(links.length, 1)
  assert.equal(links[0].targetUri, uri)
  client.notify('textDocument/didChange', {
    textDocument: { uri, version: 5 },
    contentChanges: [{ text: '%NO_DEFINITION% beta\n' }],
  })
  assert.deepEqual(await client.request('textDocument/definition', {
    textDocument: { uri },
    position: { line: 0, character: 2 },
  }), [])
  client.notify('textDocument/didChange', {
    textDocument: { uri, version: 6 },
    contentChanges: [{ text: '%HOVER_STRING% beta\n' }],
  })
  const stringHover = await client.request('textDocument/hover', {
    textDocument: { uri },
    position: { line: 0, character: 2 },
  })
  assert.equal(typeof stringHover.contents, 'string')

  // 慢请求取消：真的收到 $/cancelRequest 并回 -32800。
  client.notify('textDocument/didChange', {
    textDocument: { uri, version: 7 },
    contentChanges: [{ text: '%SLOW_HOVER% gamma\n' }],
  })
  const hoverCountBefore = readJsonlLog(log).filter(record => record.dir === 'in'
    && record.message?.method === 'textDocument/hover').length
  const slow = client.startRequest('textDocument/hover', {
    textDocument: { uri },
    position: { line: 0, character: 2 },
  }, { timeoutMs: 4000 })
  await waitFor(() => readJsonlLog(log).filter(record => record.dir === 'in'
    && record.message?.method === 'textDocument/hover').length > hoverCountBefore, { label: 'slow hover received' })
  client.cancel(slow.id)
  await assert.rejects(slow.promise, error => error instanceof LspResponseError
    && error.code === -32800
    && error.message === 'Request cancelled')
  await waitFor(() => readJsonlLog(log).some(record => record.event === 'cancel' && record.pending === true), {
    label: 'cancel log',
  })
  // 取消后不应再收到该 id 的迟到结果。
  await waitFor(() => readJsonlLog(log).some(record => record.dir === 'out'
    && record.message?.id === slow.id
    && record.message?.error?.code === -32800), { label: 'cancel response logged' })
  const late = readJsonlLog(log).filter(record => record.dir === 'out'
    && record.message?.id === slow.id && record.message?.result !== undefined)
  assert.equal(late.length, 0)

  await client.close()
  assert.equal(client.exitInfo.code, 0)
})

test('假 LSP：服务端反向请求、崩溃与 SIGTERM 日志', async (t) => {
  const dir = tempDir(t)
  const serverRequests = []
  const { client, log } = startFake(t, dir, ['--server-requests'], {
    onServerRequest(method, params) {
      serverRequests.push({ method, params })
      if (method === 'workspace/configuration') return (params?.items ?? []).map(() => ({ fake: true }))
      return null
    },
  })
  await client.request('initialize', { processId: process.pid, rootUri: pathToFileURL(dir).href, capabilities: {} })
  client.notify('initialized', {})
  await waitFor(() => serverRequests.length === 2, { label: 'server requests' })
  assert.deepEqual(serverRequests.map(request => request.method).sort(), [
    'client/registerCapability',
    'workspace/configuration',
  ])
  await waitFor(() => {
    const events = readJsonlLog(log).filter(record => record.event === 'server-response')
    return events.length === 2 && events.every(event => event.ok === true)
  }, { label: 'server responses logged' })
  await client.close()

  // 内容标记触发崩溃：pending 请求以 SERVER_EXIT 失败、退出码 2、日志有 crash。
  const crashDir = tempDir(t)
  const crash = startFake(t, crashDir)
  await crash.client.request('initialize', {
    processId: process.pid,
    rootUri: pathToFileURL(crashDir).href,
    capabilities: {},
  })
  crash.client.notify('initialized', {})
  const uri = pathToFileURL(join(crashDir, 'crash.ts')).href
  openDoc(crash.client, uri, '%CRASH_ON_HOVER% alpha\n')
  await assert.rejects(
    crash.client.request('textDocument/hover', { textDocument: { uri }, position: { line: 0, character: 2 } }),
    error => error.code === 'SERVER_EXIT' && error.exit?.code === 2,
  )
  const crashLog = readJsonlLog(crash.log)
  assert.ok(crashLog.some(record => record.event === 'crash' && record.reason === 'hover-marker'))
  assert.ok(crashLog.some(record => record.event === 'exit' && record.code === 2))

  // SIGTERM：正常记录信号退出（供 Host 空闲回收/进程清理测试观察）。
  const signalDir = tempDir(t)
  const signal = startFake(t, signalDir)
  await signal.client.request('initialize', {
    processId: process.pid,
    rootUri: pathToFileURL(signalDir).href,
    capabilities: {},
  })
  signal.client.kill('SIGTERM')
  const exit = await signal.client.waitForExit(2000)
  assert.equal(exit.code, 143)
  const signalLog = readJsonlLog(signal.log)
  assert.ok(signalLog.some(record => record.event === 'signal' && record.signal === 'SIGTERM'))
  assert.ok(signalLog.some(record => record.event === 'exit' && record.code === 143))
})
