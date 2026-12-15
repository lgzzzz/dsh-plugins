/**
 * Host 级假 LSP 矩阵（verifier 独立验证，不复用 test/host 的夹具）。
 *
 * 覆盖 task-5 要求的：初始化排队、取消、崩溃/重启、空闲回收、反向请求、
 * workspace/applyEdit 拒绝、路径/符号链接逃逸、大小/非文本/非常规文件限制、
 * 未知语言与畸形地址；以及同一文档在两个连接之间共享 didOpen/didClose。
 *
 * 全部使用 /private/tmp 夹具 + LocalSubprocess + FakeWorkspaceFiles + 独立
 * fake-lsp.mjs；不依赖 DSH 进程。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createCodeIntelHost } from '../../src/host/index.ts'
import { createFakeWorkspaceFiles, sessionFileAddress } from './support/fake-workspace-files.mjs'
import { LocalSubprocess } from './support/local-subprocess.mjs'
import { createTestSession } from './support/host-session.mjs'
import { readJsonlLog, waitFor } from './support/lsp-stdio-client.mjs'
import { createTempDir, removeTempDir, sleep } from './support/workspace.mjs'

const FAKE_LSP = new URL('./fixtures/fake-lsp.mjs', import.meta.url).pathname

/** 建一个假 LSP + 假 workspaceFiles 的 Host；每个测试独立目录。 */
function setup(t, options = {}) {
  const root = createTempDir('dsh-code-intel-matrix')
  const logDir = createTempDir('dsh-code-intel-matrix-log')
  const logPath = join(logDir, 'fake.log')
  for (const [name, content] of Object.entries(options.files ?? {})) {
    const path = join(root, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, 'utf8')
  }
  const sessions = Array.from({ length: options.sessions ?? 1 }, (_, index) => createTestSession(index + 1))
  const adapter = new LocalSubprocess()
  const workspaceFiles = createFakeWorkspaceFiles({
    scopes: { 'matrix-session': root },
    watchIntervalMs: 50,
  })
  const host = createCodeIntelHost({
    subprocess: adapter,
    workspaceFiles,
    config: {
      servers: {
        go: {
          command: process.execPath,
          args: [FAKE_LSP, '--log', logPath, ...(options.fakeArgs ?? [])],
        },
      },
      requestTimeoutMs: options.requestTimeoutMs ?? 5000,
      serverIdleMs: options.serverIdleMs ?? 60_000,
      ...(options.config ?? {}),
    },
    shutdownTimeoutMs: 1500,
    watchPollMs: 100,
  })
  t.after(async () => {
    await host.shutdown().catch(() => {})
    await adapter.killAll().catch(() => {})
    removeTempDir(root)
    removeTempDir(logDir)
  })
  const addressFor = relativePath => sessionFileAddress('matrix-session', relativePath)
  return {
    root,
    logDir,
    logPath,
    sessions,
    session: sessions[0],
    adapter,
    host,
    addressFor,
    logs: () => readJsonlLog(logPath),
    async open(relativePath, session = sessions[0]) {
      const address = addressFor(relativePath)
      host.open(session, address)
      await session.waitForDocument(address, 10_000)
      return address
    },
    async waitReady(address, session = sessions[0]) {
      return session.waitForReady(address, 10_000)
    },
    async expectFileError(relativePath, code, session = sessions[0]) {
      const address = addressFor(relativePath)
      host.open(session, address)
      const message = await session.waitForMessage(item => item.type === 'fileError'
        && item.address === address, 10_000, `fileError ${relativePath}`)
      assert.equal(message.error.code, code,
        `${relativePath}: expected ${code}, got ${message.error.code}: ${message.error.message}`)
      return message
    },
  }
}

/** 统计 fake LSP 入站通知/请求。 */
function incoming(fx, method) {
  return fx.logs().filter(record => record.dir === 'in' && record.message?.method === method)
}

test('Host 假 LSP：初始化排队、反向请求与 workspace/applyEdit 拒绝', { timeout: 30_000 }, async (t) => {
  const fx = setup(t, {
    files: { 'main.go': 'package main\n\nfunc main() {}\n' },
    fakeArgs: ['--server-requests', '--ask-apply-edit'],
  })
  const address = fx.addressFor('main.go')
  // 在 document/ready 尚未到达时立即发请求：Host 必须排队到 open+initialize 完成。
  fx.host.open(fx.session, address)
  const earlyRequest = fx.host.request(fx.session, address, { kind: 'documentSymbol' }, AbortSignal.timeout(10_000))
  const document = await fx.session.waitForDocument(address, 10_000)
  assert.equal(document.profile, 'go')
  await fx.waitReady(address)
  const earlyResult = await earlyRequest
  assert.equal(earlyResult.kind, 'documentSymbol')

  const responses = await waitFor(() => {
    const found = fx.logs().filter(record => record.event === 'server-response')
    return found.length >= 3 ? found : undefined
  }, { timeoutMs: 10_000, label: 'server reverse responses' })
  const methods = responses.map(record => record.method).sort()
  assert.deepEqual(methods, ['client/registerCapability', 'workspace/applyEdit', 'workspace/configuration'])
  const applyEdit = responses.find(record => record.method === 'workspace/applyEdit')
  assert.equal(applyEdit.ok, true)
  assert.deepEqual(applyEdit.result, { applied: false }, 'Host 必须拒绝 workspace/applyEdit（applied:false）')
  // 不得向 LSP 发送任何写请求。
  assert.equal(fx.logs().some(record => record.event === 'write-attempt'), false)
})

test('Host 假 LSP：请求取消后连接与服务仍可用', { timeout: 30_000 }, async (t) => {
  const fx = setup(t, { files: { 'slow.go': '%SLOW_HOVER%\nconst alpha = 1\n' } })
  const address = await fx.open('slow.go')
  await fx.waitReady(address)
  const controller = new AbortController()
  const pending = fx.host.request(fx.session, address, {
    kind: 'hover',
    position: { line: 0, character: 2 },
  }, controller.signal)
  await waitFor(() => incoming(fx, 'textDocument/hover').length >= 1, {
    timeoutMs: 10_000,
    label: 'fake LSP hover received',
  })
  controller.abort()
  await assert.rejects(pending, error => error?.code === 'request-cancelled',
    '取消应归一为 request-cancelled')
  await waitFor(() => fx.logs().some(record => record.event === 'cancel' && record.pending === true), {
    timeoutMs: 10_000,
    label: 'fake LSP cancellation',
  })
  const after = await fx.host.request(fx.session, address, { kind: 'documentSymbol' }, AbortSignal.timeout(10_000))
  assert.equal(after.kind, 'documentSymbol')
})

test('Host 假 LSP：崩溃后 restart 重建服务', { timeout: 30_000 }, async (t) => {
  const fx = setup(t, { files: { 'crash.go': '%CRASH_ON_HOVER%\nconst alpha = 1\n' } })
  const address = await fx.open('crash.go')
  await fx.waitReady(address)
  const spawnsBefore = fx.logs().filter(record => record.event === 'spawn').length
  assert.equal(spawnsBefore, 1)
  await assert.rejects(fx.host.request(fx.session, address, {
    kind: 'hover',
    position: { line: 0, character: 2 },
  }, AbortSignal.timeout(10_000)), error => ['server-crashed', 'request-failed', 'server-stopped'].includes(error?.code),
  '崩溃中的请求应以服务错误失败')
  await waitFor(() => fx.session.latestStatus(address)?.status?.state === 'failed', {
    timeoutMs: 10_000,
    label: 'serverStatus failed after crash',
  })
  assert.ok(fx.logs().some(record => record.event === 'crash'))
  fx.host.restart(fx.session, address)
  await fx.session.waitForReady(address, 15_000)
  const symbols = await fx.host.request(fx.session, address, { kind: 'documentSymbol' }, AbortSignal.timeout(10_000))
  assert.equal(symbols.kind, 'documentSymbol')
  const spawnsAfter = fx.logs().filter(record => record.event === 'spawn').length
  assert.ok(spawnsAfter >= 2, `restart 后应重新 spawn，实际 spawns=${spawnsAfter}`)
})

test('Host 假 LSP：close 后空闲回收，再 open 冷启动', { timeout: 30_000 }, async (t) => {
  const fx = setup(t, { files: { 'idle.go': 'package main\n' }, serverIdleMs: 150 })
  const address = await fx.open('idle.go')
  await fx.waitReady(address)
  assert.equal(fx.logs().filter(record => record.event === 'spawn').length, 1)
  fx.host.close(fx.session, address)
  await waitFor(() => fx.logs().some(record => record.event === 'exit'), {
    timeoutMs: 10_000,
    label: 'fake LSP exit after idle',
  })
  fx.host.open(fx.session, address)
  await fx.session.waitForDocument(address, 10_000)
  await fx.waitReady(address)
  const spawns = fx.logs().filter(record => record.event === 'spawn').length
  assert.ok(spawns >= 2, `空闲回收后重新 open 应冷启动，实际 spawns=${spawns}`)
})

test('Host 安全边界：路径/符号链接逃逸、大小、非文本、非常规文件与未知语言', { timeout: 30_000 }, async (t) => {
  const outsideDir = createTempDir('dsh-code-intel-outside')
  t.after(() => removeTempDir(outsideDir))
  writeFileSync(join(outsideDir, 'outside.go'), 'package outside\n')
  const fx = setup(t, {
    files: {
      'large.go': `package main\n// ${'x'.repeat(128)}\n`,
      'binary.go': 'package main\n\u0000binary\n',
      'dir.go/placeholder.txt': 'not a code file\n',
      'notes.txt': 'plain notes\n',
    },
    config: { maxFileBytes: 64 },
  })
  symlinkSync(join(outsideDir, 'outside.go'), join(fx.root, 'link.go'))

  await fx.expectFileError('../outside.go', 'file-outside-workspace')
  await fx.expectFileError('link.go', 'file-outside-workspace')
  await fx.expectFileError('large.go', 'file-too-large')
  await fx.expectFileError('binary.go', 'file-not-text')
  await fx.expectFileError('dir.go', 'file-not-regular')
  await fx.expectFileError('notes.txt', 'unsupported-language')

  const malformed = 'not-a-resource'
  fx.host.open(fx.session, malformed)
  const malformedError = await fx.session.waitForMessage(message => message.type === 'fileError'
    && message.address === malformed, 10_000, 'malformed address error')
  assert.equal(malformedError.error.code, 'bad-request')
})

test('Host 文档共享：两个连接同一文件只 didOpen 一次，全关才 didClose', { timeout: 30_000 }, async (t) => {
  const fx = setup(t, { files: { 'shared.go': 'package main\n' }, sessions: 2 })
  const [first, second] = fx.sessions
  const address = fx.addressFor('shared.go')
  fx.host.open(first, address)
  fx.host.open(second, address)
  await first.waitForDocument(address, 10_000)
  await second.waitForDocument(address, 10_000)
  await fx.waitReady(address, first)
  await fx.waitReady(address, second)
  await waitFor(() => incoming(fx, 'textDocument/didOpen').length === 1, {
    timeoutMs: 10_000,
    label: 'single didOpen',
  })
  fx.host.close(first, address)
  await sleep(150)
  assert.equal(incoming(fx, 'textDocument/didClose').length, 0,
    '只关闭一个连接时不应 didClose 共享文档')
  fx.host.close(second, address)
  await waitFor(() => incoming(fx, 'textDocument/didClose').length === 1, {
    timeoutMs: 10_000,
    label: 'didClose after last subscriber',
  })
})
