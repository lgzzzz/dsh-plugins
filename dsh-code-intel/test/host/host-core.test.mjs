import test from 'node:test'
import assert from 'node:assert/strict'
import { sessionFileAddress, parseSessionFileAddress } from '../../src/host/workspace.ts'
import {
  createHarness,
  request,
  waitFor,
  waitForMessage,
  delay,
} from './helpers.mjs'

const MAIN = 'const ERR = 1\nfunction main() {}\n'
const TARGET = '// target\nfunction target() {}\n'

function seed(workspace) {
  workspace.setFile('/ws/main.go', MAIN)
  workspace.setFile('/ws/target.go', TARGET)
  workspace.setFile('/ws/other.go', 'package other\n')
}

test('打开、请求、诊断、共享服务、变更、reload、删除与恢复', async () => {
  const env = await createHarness({
    serverIdleMs: 300,
    requestTimeoutMs: 1500,
    initializationOptions: { referenceCount: 2, diagnosticRelated: true, targetFile: 'target.go' },
  })
  try {
    seed(env.workspace)
    const { socket } = env.connect()
    const address = sessionFileAddress('s1', '/ws/main.go')

    socket.receiveObject({ type: 'open', address })
    const document = await waitForMessage(socket, message => message.type === 'document')
    assert.equal(document.message.address, address)
    assert.equal(document.message.profile, 'go')
    assert.equal(document.message.languageId, 'go')
    assert.equal(document.message.version, 1)
    assert.equal(document.message.text, MAIN)

    const statusReady = await waitForMessage(socket, message => message.type === 'serverStatus' && message.status.state === 'ready')
    assert.deepEqual(statusReady.message.status.capabilities, {
      hover: true,
      definition: true,
      references: true,
      documentSymbol: true,
    })
    assert.equal(statusReady.message.profile, 'go')

    const diagnostics = await waitForMessage(socket, message => message.type === 'diagnostics' && message.diagnostics.length > 0)
    assert.equal(diagnostics.message.diagnostics.length, 1)
    const diag = diagnostics.message.diagnostics[0]
    assert.equal(diag.severity, 'error')
    assert.equal(diag.message, 'bad token')
    assert.equal(diag.source, 'fake-lsp')
    assert.equal(diag.code, '42')
    assert.deepEqual(diag.range, { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } })
    assert.equal(diag.related.length, 2)
    assert.equal(diag.related[0].path, 'target.go')
    assert.deepEqual(diag.related[1], { message: 'related outside' })

    // 语义请求与结果归一。
    const hover = await request(socket, 'h1', address, { kind: 'hover', position: { line: 0, character: 6 } })
    assert.equal(hover.ok, true)
    assert.equal(hover.result.kind, 'hover')
    assert.ok(hover.result.value.markdown.includes('**hover** v1 at 0:6'))
    assert.ok(hover.result.value.markdown.includes('const ERR = 1'))
    assert.deepEqual(hover.result.value.range, { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } })

    const definition = await request(socket, 'd1', address, { kind: 'definition', position: { line: 0, character: 6 } })
    assert.equal(definition.ok, true)
    assert.equal(definition.result.kind, 'definition')
    assert.equal(definition.result.value.truncated, false)
    assert.equal(definition.result.value.items.length, 1)
    const defItem = definition.result.value.items[0]
    assert.equal(defItem.path, 'target.go')
    assert.deepEqual(parseSessionFileAddress(defItem.address), { sessionId: 's1', path: '/ws/target.go' })
    assert.deepEqual(defItem.range, { start: { line: 1, character: 0 }, end: { line: 1, character: 10 } })
    assert.deepEqual(defItem.selectionRange, { start: { line: 1, character: 2 }, end: { line: 1, character: 8 } })
    assert.equal(defItem.snippet, 'function target() {}')

    const references = await request(socket, 'r1', address, { kind: 'references', position: { line: 0, character: 6 }, includeDeclaration: false })
    assert.equal(references.ok, true)
    assert.equal(references.result.kind, 'references')
    assert.equal(references.result.value.total, 2)
    assert.equal(references.result.value.items.length, 2)
    assert.equal(references.result.value.truncated, false)
    assert.ok(references.result.value.items.every(item => item.path === 'main.go'))

    const symbols = await request(socket, 'o1', address, { kind: 'documentSymbol' })
    assert.equal(symbols.ok, true)
    assert.equal(symbols.result.kind, 'documentSymbol')
    assert.equal(symbols.result.value.symbols.length, 1)
    assert.equal(symbols.result.value.symbols[0].kind, 'class')
    assert.equal(symbols.result.value.symbols[0].children.length, 1)
    assert.equal(symbols.result.value.symbols[0].children[0].kind, 'method')
    assert.equal(symbols.result.value.symbols[0].children[0].deprecated, true)

    // 第二个连接打开同一文件：共享服务与文档；open 幂等。
    const second = env.connect()
    second.socket.receiveObject({ type: 'open', address })
    const secondDocument = await waitForMessage(second.socket, message => message.type === 'document')
    assert.equal(secondDocument.message.text, MAIN)
    assert.equal(secondDocument.message.version, 1)
    const secondDiag = await waitForMessage(second.socket, message => message.type === 'diagnostics' && message.diagnostics.length === 1)
    assert.equal(secondDiag.message.diagnostics[0].code, '42')
    const secondReady = await waitForMessage(second.socket, message => message.type === 'serverStatus' && message.status.state === 'ready')
    assert.equal(secondReady.message.status.capabilities.hover, true)
    assert.equal(env.subprocess.spawned.length, 1)

    // 同一连接重复 open 幂等：不新增订阅、不增版本，重发当前文档。
    const beforeIdempotent = socket.messages.length
    socket.receiveObject({ type: 'open', address })
    const resent = await waitForMessage(socket, message => message.type === 'document', { from: beforeIdempotent })
    assert.equal(resent.message.version, 1)
    assert.equal(resent.message.text, MAIN)

    // 关闭第一个连接的订阅，第二个连接仍能请求同一服务。
    socket.receiveObject({ type: 'close', address })
    const afterClose = await request(second.socket, 'h2', address, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(afterClose.ok, true)
    assert.equal(env.subprocess.spawned.length, 1)

    // 文件内容变更：documentChanged + 文件监听触发 didChange（hover 看到新版本/新文本）。
    const beforeChange = second.socket.messages.length
    env.workspace.update('/ws/main.go', 'const ERR = 2\nfunction main() {}\n')
    const changed = await waitForMessage(second.socket, message => message.type === 'documentChanged', { from: beforeChange })
    assert.equal(changed.message.version, 2)
    assert.equal(changed.message.text, 'const ERR = 2\nfunction main() {}\n')
    const hoverAfterChange = await request(second.socket, 'h3', address, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(hoverAfterChange.ok, true)
    assert.ok(hoverAfterChange.result.value.markdown.includes('**hover** v2'))
    assert.ok(hoverAfterChange.result.value.markdown.includes('const ERR = 2'))
    await waitForMessage(second.socket, message => message.type === 'diagnostics' && message.diagnostics.length > 0, { from: beforeChange })

    // 手动 reload 且文本未变：仍回 documentChanged 且客户端版本递增，但不给 LSP 发 didChange。
    const beforeReload = second.socket.messages.length
    second.socket.receiveObject({ type: 'reload', address })
    const reloaded = await waitForMessage(second.socket, message => message.type === 'documentChanged', { from: beforeReload })
    assert.equal(reloaded.message.version, 3)
    assert.equal(reloaded.message.text, 'const ERR = 2\nfunction main() {}\n')
    const hoverAfterReload = await request(second.socket, 'h4', address, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(hoverAfterReload.ok, true)
    assert.ok(hoverAfterReload.result.value.markdown.includes('**hover** v2'), 'LSP document version must not advance when text is unchanged')

    // 手动 reload 且磁盘文本已变（未触发 watcher）：documentChanged + didChange。
    env.workspace.silentUpdate('/ws/main.go', 'const ERR = 3\nfunction main() {}\n')
    const beforeReloadChanged = second.socket.messages.length
    second.socket.receiveObject({ type: 'reload', address })
    const reloadedChanged = await waitForMessage(second.socket, message => message.type === 'documentChanged', { from: beforeReloadChanged })
    assert.equal(reloadedChanged.message.version, 4)
    assert.equal(reloadedChanged.message.text, 'const ERR = 3\nfunction main() {}\n')
    const hoverAfterReloadChanged = await request(second.socket, 'h5', address, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(hoverAfterReloadChanged.ok, true)
    assert.ok(hoverAfterReloadChanged.result.value.markdown.includes('**hover** v3'))
    assert.ok(hoverAfterReloadChanged.result.value.markdown.includes('const ERR = 3'))

    // 文件删除：fileGone，订阅保留；请求结构化失败；重建后恢复并重新 didOpen。
    const beforeGone = second.socket.messages.length
    env.workspace.remove('/ws/main.go')
    const gone = await waitForMessage(second.socket, message => message.type === 'fileGone', { from: beforeGone })
    assert.equal(gone.message.address, address)
    const goneRequest = await request(second.socket, 'h6', address, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(goneRequest.ok, false)
    assert.equal(goneRequest.error.code, 'file-not-found')

    const beforeRestore = second.socket.messages.length
    env.workspace.update('/ws/main.go', 'const ERR = 4\nfunction main() {}\n')
    const restored = await waitForMessage(second.socket, message => message.type === 'document', { from: beforeRestore })
    assert.equal(restored.message.text, 'const ERR = 4\nfunction main() {}\n')
    assert.ok(restored.message.version >= 5)
    const hoverAfterRestore = await request(second.socket, 'h7', address, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(hoverAfterRestore.ok, true)
    assert.ok(hoverAfterRestore.result.value.markdown.includes('const ERR = 4'))

    // 关闭最后一个连接：空闲回收语言服务。
    second.socket.close()
    await waitFor(() => env.subprocess.spawned[0].exited, { timeout: 2000, message: 'language server idle reap' })
    assert.equal(env.subprocess.spawned.length, 1)
  } finally {
    await env.cleanup()
  }
})

test('工作区外、非代码、不可读、过大、未知会话与坏地址分别归一', async () => {
  const env = await createHarness({
    maxFileBytes: 2000,
    maxFileLines: 3,
    serverIdleMs: 1000,
  })
  try {
    seed(env.workspace)
    env.workspace.setFile('/outside/x.go', 'package outside\n')
    env.workspace.setFile('/ws/readme.md', '# readme\n')
    env.workspace.setFile('/ws/binary.go', '\u0000\u0001', { errorCode: 'workspace-file/not-text' })
    env.workspace.setFile('/ws/lines.go', '1\n2\n3\n4\n')
    env.workspace.setFile('/ws/big.go', `${'x'.repeat(2500)}\n`)
    const { socket } = env.connect()

    // 工作区外但可读：document + failed(file-outside-workspace)，不启动语言服务。
    const outsideAddress = sessionFileAddress('s1', '/outside/x.go')
    socket.receiveObject({ type: 'open', address: outsideAddress })
    const outsideDoc = await waitForMessage(socket, message => message.type === 'document' && message.address === outsideAddress)
    assert.equal(outsideDoc.message.profile, 'go')
    assert.equal(outsideDoc.message.text, 'package outside\n')
    const outsideStatus = await waitForMessage(socket, message => message.type === 'serverStatus' && message.address === outsideAddress)
    assert.equal(outsideStatus.message.status.state, 'failed')
    assert.equal(outsideStatus.message.status.error.code, 'file-outside-workspace')
    assert.equal(env.subprocess.spawned.length, 0)
    const outsideRequest = await request(socket, 'out-r1', outsideAddress, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(outsideRequest.ok, false)
    assert.equal(outsideRequest.error.code, 'file-outside-workspace')
    // 工作区外文件的 watcher 仍能工作。
    const beforeOutsideChange = socket.messages.length
    env.workspace.update('/outside/x.go', 'package outside2\n')
    await waitForMessage(socket, message => message.type === 'documentChanged' && message.address === outsideAddress, { from: beforeOutsideChange })

    // 非代码文件：fileError unsupported-language，reload 仍报同样错误。
    const readmeAddress = sessionFileAddress('s1', '/ws/readme.md')
    socket.receiveObject({ type: 'open', address: readmeAddress })
    const readmeError = await waitForMessage(socket, message => message.type === 'fileError' && message.address === readmeAddress)
    assert.equal(readmeError.message.error.code, 'unsupported-language')
    const beforeReadmeReload = socket.messages.length
    socket.receiveObject({ type: 'reload', address: readmeAddress })
    const readmeAgain = await waitForMessage(socket, message => message.type === 'fileError' && message.address === readmeAddress, { from: beforeReadmeReload })
    assert.equal(readmeAgain.message.error.code, 'unsupported-language')
    const readmeRequest = await request(socket, 'md-r1', readmeAddress, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(readmeRequest.error.code, 'unsupported-language')

    // 非文本：fileError file-not-text；修复后 watcher 恢复为 document 并启动服务。
    const binaryAddress = sessionFileAddress('s1', '/ws/binary.go')
    socket.receiveObject({ type: 'open', address: binaryAddress })
    const binaryError = await waitForMessage(socket, message => message.type === 'fileError' && message.address === binaryAddress)
    assert.equal(binaryError.message.error.code, 'file-not-text')
    const beforeBinaryFix = socket.messages.length
    env.workspace.update('/ws/binary.go', 'package fixed\n')
    await waitForMessage(socket, message => message.type === 'document' && message.address === binaryAddress, { from: beforeBinaryFix })
    const binaryRequest = await request(socket, 'bin-r1', binaryAddress, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(binaryRequest.ok, true)
    assert.equal(env.subprocess.spawned.length, 1)

    // 缺失文件：fileError file-not-found；创建后恢复。
    const missingAddress = sessionFileAddress('s1', '/ws/missing.go')
    socket.receiveObject({ type: 'open', address: missingAddress })
    const missingError = await waitForMessage(socket, message => message.type === 'fileError' && message.address === missingAddress)
    assert.equal(missingError.message.error.code, 'file-not-found')
    const beforeCreate = socket.messages.length
    env.workspace.update('/ws/missing.go', 'package created\n')
    await waitForMessage(socket, message => message.type === 'document' && message.address === missingAddress, { from: beforeCreate })

    // 超过 maxFileLines / maxFileBytes。
    const linesAddress = sessionFileAddress('s1', '/ws/lines.go')
    socket.receiveObject({ type: 'open', address: linesAddress })
    const linesError = await waitForMessage(socket, message => message.type === 'fileError' && message.address === linesAddress)
    assert.equal(linesError.message.error.code, 'file-too-large')
    const bigAddress = sessionFileAddress('s1', '/ws/big.go')
    socket.receiveObject({ type: 'open', address: bigAddress })
    const bigError = await waitForMessage(socket, message => message.type === 'fileError' && message.address === bigAddress)
    assert.equal(bigError.message.error.code, 'file-too-large')

    // 未知会话与坏地址。
    const unknownSessionAddress = sessionFileAddress('ghost', '/ws/main.go')
    socket.receiveObject({ type: 'open', address: unknownSessionAddress })
    const unknownError = await waitForMessage(socket, message => message.type === 'fileError' && message.address === unknownSessionAddress)
    assert.equal(unknownError.message.error.code, 'file-not-found')
    socket.receiveObject({ type: 'open', address: 'dsh-resource://file/absolute/ws/main.ts' })
    const badScope = await waitForMessage(socket, message => message.type === 'fileError' && message.address === 'dsh-resource://file/absolute/ws/main.ts')
    assert.equal(badScope.message.error.code, 'bad-request')
    socket.receiveObject({ type: 'open', address: 'not-an-address' })
    const badAddress = await waitForMessage(socket, message => message.type === 'fileError' && message.address === 'not-an-address')
    assert.equal(badAddress.message.error.code, 'bad-request')
  } finally {
    await env.cleanup()
  }
})

test('监听不可用时降级为 stat 轮询', async () => {
  const workspace = undefined
  const env = await createHarness({
    workspaceOptions: { watchUnsupported: true },
    hostOptions: { watchPollMs: 20, logger: undefined },
    serverIdleMs: 1000,
  })
  void workspace
  try {
    env.workspace.setFile('/ws/main.go', 'package x\n')
    env.workspace.setFile('/ws/target.go', TARGET)
    const { socket } = env.connect()
    const address = sessionFileAddress('s1', '/ws/main.go')
    socket.receiveObject({ type: 'open', address })
    await waitForMessage(socket, message => message.type === 'document')
    await waitForMessage(socket, message => message.type === 'serverStatus' && message.status.state === 'ready')

    const before = socket.messages.length
    env.workspace.silentUpdate('/ws/main.go', 'package y\n')
    const changed = await waitForMessage(socket, message => message.type === 'documentChanged', { from: before, timeout: 1500 })
    assert.equal(changed.message.text, 'package y\n')
    await delay(0)
  } finally {
    await env.cleanup()
  }
})
