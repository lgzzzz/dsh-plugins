/**
 * Host 级真实语言服务端到端（verifier 独立验证）。
 *
 * 通过 Host 导出 `createCodeIntelHost({ subprocess, workspaceFiles, config })`
 * + 自有本地子进程适配器 + 自有假 workspaceFiles，在 /private/tmp 四语言夹具上
 * 跑真实 gopls、bundled typescript-language-server、bundled pyright：
 *   - open/document/serverStatus ready/诊断
 *   - definition/references/hover/documentSymbol
 *   - 文件被外部修改后 documentChanged + 诊断更新
 *   - 只读快照（Host/LSP 不修改夹具）
 *   - shutdown 后无残留语言服务进程
 * Rust 按既定决定保持 BLOCKED（rust-analyzer 组件缺失，不安装/不修工具链）。
 *
 * 运行：node --test test/e2e/real-languages.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createCodeIntelHost } from '../../src/host/index.ts'
import { createLanguageFixtures, lineTextAt } from './fixtures/language-fixtures.mjs'
import { createFakeWorkspaceFiles, sessionFileAddress } from './support/fake-workspace-files.mjs'
import { LocalSubprocess } from './support/local-subprocess.mjs'
import { createTestSession, outlineNames } from './support/host-session.mjs'
import { createTempDir, diffSnapshots, removeTempDir, snapshotTree } from './support/workspace.mjs'

const TEST_TIMEOUT_MS = 180_000

/** 修改夹具内容以消除预期错误；返回新文本。 */
function fixedContent(language, text) {
  if (language === 'go') {
    const next = text.replace('\tundefinedHelper()', '\t_ = g')
    assert.notEqual(next, text, 'go fixture edit did not match')
    return next
  }
  if (language === 'typescript') {
    const next = text.replace("const broken: number = 'not a number';", 'const broken: number = 42;')
    assert.notEqual(next, text, 'typescript fixture edit did not match')
    return next
  }
  if (language === 'python') {
    const next = text.replace('    missing_symbol', '    _ = g')
    assert.notEqual(next, text, 'python fixture edit did not match')
    return next
  }
  throw new Error(`unsupported language ${language}`)
}

/** 用真实 Host + 假 workspaceFiles 跑一种语言的全部断言。 */
async function runLanguage(t, language) {
  const fixtures = createLanguageFixtures()
  const entry = fixtures.languages[language]
  const adapter = new LocalSubprocess()
  const sessionId = `e2e-${language}`
  const workspaceFiles = createFakeWorkspaceFiles({
    scopes: { [sessionId]: entry.root },
    watchIntervalMs: 150,
  })
  // gopls 会写 `$HOME/Library/Caches/gopls`，Go 工具链也会用 GOPATH/GOCACHE；
  // 全部指到 /private/tmp 下的独立目录，既符合只写 /private/tmp，也不污染用户缓存。
  let goEnv
  if (language === 'go') {
    const goHome = createTempDir('dsh-code-intel-goenv')
    t.after(() => removeTempDir(goHome))
    goEnv = {
      HOME: goHome,
      XDG_CACHE_HOME: join(goHome, 'cache'),
      GOPATH: join(goHome, 'gopath'),
      GOMODCACHE: join(goHome, 'gomodcache'),
      GOCACHE: join(goHome, 'gocache'),
      GOTOOLCHAIN: 'local',
      GOPROXY: 'off',
      GOSUMDB: 'off',
    }
  }
  const config = {
    requestTimeoutMs: 60_000,
    serverIdleMs: 120_000,
    ...(language === 'go'
      ? { servers: { go: { env: goEnv } } }
      : {}),
  }
  const host = createCodeIntelHost({
    subprocess: adapter,
    workspaceFiles,
    config,
    shutdownTimeoutMs: 4000,
    watchPollMs: 300,
  })
  t.after(async () => {
    await host.shutdown().catch(() => {})
    await adapter.killAll().catch(() => {})
    fixtures.cleanup()
  })

  const session = createTestSession(1)
  const address = sessionFileAddress(sessionId, entry.mainRelative)
  const originalText = readFileSync(entry.mainFile, 'utf8')
  const expected = entry.expected
  const beforeSnapshot = snapshotTree(fixtures.root)

  // open：document 事件与 serverStatus ready。
  host.open(session, address)
  const document = await session.waitForDocument(address, 60_000)
  assert.equal(document.type, 'document')
  assert.equal(document.profile, language)
  assert.equal(document.languageId, entry.languageId)
  assert.equal(document.text, originalText)
  const status = await session.waitForReady(address, 60_000)
  assert.equal(status.state, 'ready')
  for (const capability of ['hover', 'definition', 'references', 'documentSymbol']) {
    assert.equal(status.capabilities[capability], true,
      `${language} 服务未声明 ${capability} 能力：${JSON.stringify(status.capabilities)}`)
  }

  // 诊断：预期错误行与 message 必须出现在 error 诊断中。
  const expectedDiagnosticRegex = new RegExp(expected.diagnostics.messageMatches, 'i')
  const initialDiagnostics = await session.waitForDiagnostics(address, diagnostics => diagnostics.some(item =>
    item.severity === expected.diagnostics.severity
    && item.range.start.line === expected.diagnostics.line
    && expectedDiagnosticRegex.test(item.message)), 60_000, `${language} initial diagnostics`)
  const matchedDiagnostic = initialDiagnostics.find(item =>
    item.severity === expected.diagnostics.severity
    && item.range.start.line === expected.diagnostics.line
    && expectedDiagnosticRegex.test(item.message))
  assert.ok(matchedDiagnostic, `${language} 没有匹配的预期诊断：${JSON.stringify(initialDiagnostics)}`)

  const controller = new AbortController()
  const request = request => host.request(session, address, request, controller.signal)

  // definition
  const definition = await request({ kind: 'definition', position: expected.definition.position })
  assert.equal(definition.kind, 'definition')
  const definitionItems = definition.value.items
  assert.ok(definitionItems.length >= 1,
    `${language} definition 为空（position=${JSON.stringify(expected.definition.position)}）`)
  const definitionHit = definitionItems.find(item => {
    const lines = [item.range?.start?.line, item.selectionRange?.start?.line]
    return lines.some(line => typeof line === 'number'
      && lineTextAt(originalText, line).includes(expected.definition.targetLineIncludes))
  })
  assert.ok(definitionHit,
    `${language} definition 未命中目标行 ${JSON.stringify(expected.definition.targetLineIncludes)}；`
    + `items=${JSON.stringify(definitionItems.map(item => ({
      address: item.address,
      path: item.path,
      line: item.range?.start?.line,
      text: lineTextAt(originalText, item.range?.start?.line ?? -1),
    })))}`)
  assert.equal(definitionHit.address.startsWith('dsh-resource://file/session/'), true,
    `${language} definition address 不是同会话地址：${definitionHit.address}`)

  // references
  const references = await request({
    kind: 'references',
    position: expected.references.position,
    includeDeclaration: expected.references.includeDeclaration,
  })
  assert.equal(references.kind, 'references')
  assert.ok(references.value.items.length >= expected.references.minimum,
    `${language} references 数量不足：期望 ≥${expected.references.minimum}，实际 `
    + `${references.value.items.length}；items=${JSON.stringify(references.value.items.map(item => ({
      path: item.path,
      line: item.range?.start?.line,
      text: lineTextAt(originalText, item.range?.start?.line ?? -1),
    })))}`)
  assert.ok(references.value.total >= expected.references.minimum,
    `${language} references.total=${references.value.total}`)

  // hover
  const hover = await request({ kind: 'hover', position: expected.hover.position })
  assert.equal(hover.kind, 'hover')
  assert.ok(hover.value !== null, `${language} hover 返回 null（position=${JSON.stringify(expected.hover.position)}）`)
  for (const needle of expected.hover.includes) {
    assert.ok(hover.value.markdown.includes(needle),
      `${language} hover markdown 缺少 ${JSON.stringify(needle)}：${JSON.stringify(hover.value.markdown)}`)
  }

  // documentSymbol / outline
  const outline = await request({ kind: 'documentSymbol' })
  assert.equal(outline.kind, 'documentSymbol')
  const names = outlineNames(outline.value.symbols)
  // 有的 LSP（如 gopls）在方法名里带上接收者：`(Greeter).Greet`。
  const matchesOutlineName = wanted => names.some(name => name === wanted
    || name.endsWith(`.${wanted}`) || name.endsWith(`)${wanted}`) || name.endsWith(`::${wanted}`))
  for (const wanted of expected.outline.includes) {
    assert.ok(matchesOutlineName(wanted),
      `${language} outline 缺少 ${JSON.stringify(wanted)}；实际名称=${JSON.stringify(names)}`)
  }

  // 只读边界：Host/LSP 读取不应修改夹具。
  const afterReadOnly = snapshotTree(fixtures.root)
  const readOnlyDiff = diffSnapshots(beforeSnapshot, afterReadOnly)
  assert.deepEqual(readOnlyDiff, [], `${language} 只读取阶段夹具被修改：${JSON.stringify(readOnlyDiff)}`)

  // 显式 reload：内容未变也应回 documentChanged 并递增版本（取一种语言验证接口）。
  if (language === 'typescript') {
    host.reload(session, address)
    const reloaded = await session.waitForDocumentChanged(address,
      message => message.text === originalText && message.version === 2, 30_000)
    assert.equal(reloaded.type, 'documentChanged')
  }

  // 文件变更：外部修改夹具 → watch/reload → documentChanged → 诊断更新（错误消失）。
  const modifiedText = fixedContent(language, originalText)
  writeFileSync(entry.mainFile, modifiedText, 'utf8')
  const changed = await session.waitForDocumentChanged(address,
    message => message.text === modifiedText, 60_000)
  assert.equal(changed.type, 'documentChanged')
  assert.equal(changed.address, address)
  assert.ok(changed.version > document.version,
    `${language} documentChanged.version=${changed.version} 未大于初始 ${document.version}`)
  await session.waitForDiagnostics(address, diagnostics => !diagnostics.some(item =>
    item.severity === expected.diagnostics.severity
    && item.range.start.line === expected.diagnostics.line
    && expectedDiagnosticRegex.test(item.message)), 60_000, `${language} diagnostics cleared after edit`)

  // TypeScript 额外验证文件删除 → fileGone（watch 的 absent 帧）。
  if (language === 'typescript') {
    unlinkSync(entry.mainFile)
    await session.waitForMessage(message => message.type === 'fileGone' && message.address === address,
      60_000, `${language} fileGone after delete`)
  }

  // shutdown 幂等且不残留子进程。
  await host.shutdown()
  assert.equal(adapter.liveCount(), 0,
    `${language} shutdown 后仍有 ${adapter.liveCount()} 个语言服务进程存活；spawns=${JSON.stringify(adapter.spawnLog)}`)
  await host.shutdown()
}

test('真实语言服务：Go（gopls）', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  await runLanguage(t, 'go')
})

test('真实语言服务：TypeScript（bundled TSLS + TS 5.9.3）', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  await runLanguage(t, 'typescript')
})

test('真实语言服务：Python（bundled pyright）', { timeout: TEST_TIMEOUT_MS }, async (t) => {
  await runLanguage(t, 'python')
})

test('真实语言服务：Rust（BLOCKED）', {
  skip: 'BLOCKED：rust-analyzer 仍是缺组件的 rustup shim，按 lead 决定不安装/不修工具链；夹具与预期已备好',
}, () => {})
