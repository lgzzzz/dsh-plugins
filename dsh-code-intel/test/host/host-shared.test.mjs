import test from 'node:test'
import assert from 'node:assert/strict'
import { sessionFileAddress } from '../../src/host/workspace.ts'
import { parseSessionFileAddress, readFilePaged } from '../../src/host/workspace.ts'
import { createFakeWorkspace } from './fake-workspace.mjs'
import {
  createHarness,
  request,
  waitForMessage,
} from './helpers.mjs'

const MAIN = 'const ERR = 1\nfunction main() {}\n'
const TARGET = '// target\nfunction target() {}\n'

function seed(workspace) {
  workspace.setFile('/ws/main.go', MAIN)
  workspace.setFile('/ws/target.go', TARGET)
}

test('初始化期间两个会话打开同一文件：只启动一个服务，各自保持会话地址', async () => {
  const env = await createHarness({
    serverIdleMs: 1000,
    requestTimeoutMs: 1500,
    initializationOptions: { initDelayMs: 80, targetFile: 'target.go' },
  })
  try {
    seed(env.workspace)
    const first = env.connect()
    const second = env.connect()
    const addressS1 = sessionFileAddress('s1', '/ws/main.go')
    const addressS2 = sessionFileAddress('s2', '/ws/main.go')
    first.socket.receiveObject({ type: 'open', address: addressS1 })
    second.socket.receiveObject({ type: 'open', address: addressS2 })

    const firstDoc = await waitForMessage(first.socket, message => message.type === 'document')
    const secondDoc = await waitForMessage(second.socket, message => message.type === 'document')
    assert.equal(firstDoc.message.address, addressS1)
    assert.equal(secondDoc.message.address, addressS2)
    assert.equal(firstDoc.message.text, MAIN)
    assert.equal(secondDoc.message.text, MAIN)
    await waitForMessage(first.socket, message => message.type === 'serverStatus' && message.status.state === 'ready')
    await waitForMessage(second.socket, message => message.type === 'serverStatus' && message.status.state === 'ready')
    assert.equal(env.subprocess.spawned.length, 1)

    // 关闭 s1：服务继续为 s2 服务；定义结果用 s2 的会话地址。
    first.socket.receiveObject({ type: 'close', address: addressS1 })
    const definition = await request(second.socket, 'def-s2', addressS2, { kind: 'definition', position: { line: 0, character: 0 } })
    assert.equal(definition.ok, true)
    assert.equal(definition.result.value.items.length, 1)
    assert.deepEqual(parseSessionFileAddress(definition.result.value.items[0].address), {
      sessionId: 's2',
      path: '/ws/target.go',
    })
    assert.equal(env.subprocess.spawned.length, 1)
  } finally {
    await env.cleanup()
  }
})

test('reload 从 fileError/fileGone 恢复时回 document 而非 documentChanged', async () => {
  const env = await createHarness({
    serverIdleMs: 1000,
    requestTimeoutMs: 1500,
    initializationOptions: { targetFile: 'target.go' },
  })
  try {
    seed(env.workspace)
    const { socket } = env.connect()

    // 先打开不存在的文件 -> fileError，然后静默创建并 reload -> document。
    const missingAddress = sessionFileAddress('s1', '/ws/missing.go')
    socket.receiveObject({ type: 'open', address: missingAddress })
    const missingError = await waitForMessage(socket, message => message.type === 'fileError' && message.address === missingAddress)
    assert.equal(missingError.message.error.code, 'file-not-found')
    env.workspace.setFile('/ws/missing.go', 'package missing\n')
    const beforeMissingReload = socket.messages.length
    socket.receiveObject({ type: 'reload', address: missingAddress })
    const missingDocument = await waitForMessage(socket, message => message.type === 'document' && message.address === missingAddress, { from: beforeMissingReload })
    assert.equal(missingDocument.message.text, 'package missing\n')
    assert.equal(missingDocument.message.version, 1)
    assert.equal(socket.messages.slice(beforeMissingReload).some(message => message.type === 'documentChanged' && message.address === missingAddress), false)

    // 已打开文件被删除 -> fileGone；静默重建并 reload -> document（版本递增）。
    const address = sessionFileAddress('s1', '/ws/main.go')
    socket.receiveObject({ type: 'open', address })
    await waitForMessage(socket, message => message.type === 'document' && message.address === address)
    await waitForMessage(socket, message => message.type === 'serverStatus' && message.address === address && message.status.state === 'ready')
    env.workspace.remove('/ws/main.go')
    await waitForMessage(socket, message => message.type === 'fileGone' && message.address === address)
    env.workspace.setFile('/ws/main.go', 'const ERR = 5\nfunction main() {}\n')
    const beforeGoneReload = socket.messages.length
    socket.receiveObject({ type: 'reload', address })
    const restoredDocument = await waitForMessage(socket, message => message.type === 'document' && message.address === address, { from: beforeGoneReload })
    assert.equal(restoredDocument.message.text, 'const ERR = 5\nfunction main() {}\n')
    assert.ok(restoredDocument.message.version >= 2)
    assert.equal(socket.messages.slice(beforeGoneReload).some(message => message.type === 'documentChanged' && message.address === address), false)
    const hover = await request(socket, 'after-gone-reload', address, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(hover.ok, true)
    assert.ok(hover.result.value.markdown.includes('const ERR = 5'))
  } finally {
    await env.cleanup()
  }
})

test('分页读取保留原始换行（末尾换行/空文件/多页边界）', async () => {
  const workspace = createFakeWorkspace({ maxLines: 2 })
  const files = ['a\nb\nc\n', 'a\nb\nc', 'a\n\n', '\n', '', 'a\nb\n\r\n']
  const signal = new AbortController().signal
  const scope = { sessionId: 's1', workspaceRoot: '/ws' }
  for (const [index, text] of files.entries()) {
    const path = `/ws/file${index}.go`
    workspace.setFile(path, text)
    const result = await readFilePaged(workspace.workspaceFiles, scope, path, { maxFileBytes: 10_000, maxFileLines: 100 }, signal)
    assert.equal(result.text, text, `case ${index} ${JSON.stringify(text)}`)
  }
})
