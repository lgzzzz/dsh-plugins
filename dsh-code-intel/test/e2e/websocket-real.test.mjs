/**
 * 真实 `ws` 回归：WebSocketLayer + 真实 http upgrade + 真实 ws 客户端。
 *
 * 重点覆盖 lead 报告的崩溃缺陷：`ws` 成功发送时回调参数是 `null`，
 * ClientConnection 必须把 null 视为成功（不能读 `error.message`）。本测试
 * 不依赖 DSH 进程，也不把 DSH 崩溃测试带进需要 DSH 的套件；若回归，服务器
 * 发送 document/diagnostics/response 时会抛未捕获异常而使本测试失败。
 *
 * 同时覆盖：真实 101 握手、Host 消息发送、语义请求 response、请求超时
 * （connection 层 requestTimeoutMs）以及超时后连接仍可用。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { createCodeIntelHost } from '../../src/host/index.ts'
import { WebSocketLayer } from '../../src/host/websocket.ts'
import { LSP_WS_PATH } from '../../src/shared/protocol.ts'
import { createFakeWorkspaceFiles, sessionFileAddress } from './support/fake-workspace-files.mjs'
import { LocalSubprocess } from './support/local-subprocess.mjs'
import { waitFor } from './support/lsp-stdio-client.mjs'
import { createTempDir, removeTempDir } from './support/workspace.mjs'

const FAKE_LSP = new URL('./fixtures/fake-lsp.mjs', import.meta.url).pathname

test('真实 ws 回归：send(null) 成功回调、握手、请求、超时与连接存活', { timeout: 30_000 }, async (t) => {
  const root = createTempDir('dsh-code-intel-ws')
  const logDir = createTempDir('dsh-code-intel-ws-log')
  writeFileSync(join(root, 'main.go'), 'package main\n\nfunc main() {}\n')
  writeFileSync(join(root, 'slow.go'), '%NO_RESPONSE%\nconst alpha = 1\n')

  const adapter = new LocalSubprocess()
  const workspaceFiles = createFakeWorkspaceFiles({ scopes: { 'ws-session': root }, watchIntervalMs: 100 })
  const host = createCodeIntelHost({
    subprocess: adapter,
    workspaceFiles,
    config: {
      servers: {
        go: {
          command: process.execPath,
          args: [FAKE_LSP, '--log', join(logDir, 'fake.log')],
        },
      },
      requestTimeoutMs: 250,
      serverIdleMs: 60_000,
    },
    shutdownTimeoutMs: 1500,
  })
  const layer = new WebSocketLayer({ host })
  assert.equal(layer.route().path, LSP_WS_PATH)
  assert.equal(layer.route().auth, 'required')

  const httpServer = createServer((_req, res) => {
    res.statusCode = 404
    res.end('not found')
  })
  httpServer.on('upgrade', (req, socket, head) => {
    // 这里伪造的是 DSH webserver 已准入的 owner peer；认证由 DSH 在真实路由前完成。
    layer.handler(req, socket, head, { principal: { kind: 'owner' } })
  })
  await new Promise((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(0, '127.0.0.1', resolve)
  })
  const addressInfo = httpServer.address()
  assert.ok(addressInfo !== null && typeof addressInfo === 'object' && typeof addressInfo.port === 'number')
  const client = new WebSocket(`ws://127.0.0.1:${addressInfo.port}${LSP_WS_PATH}`)
  const messages = []
  client.on('message', data => {
    messages.push(JSON.parse(String(data)))
  })

  t.after(async () => {
    try { client.terminate() } catch { /* 已关闭 */ }
    layer.dispose()
    await new Promise(resolve => httpServer.close(resolve))
    await host.shutdown().catch(() => {})
    await adapter.killAll().catch(() => {})
    removeTempDir(root)
    removeTempDir(logDir)
  })

  await new Promise((resolve, reject) => {
    client.once('open', resolve)
    client.once('error', reject)
  })
  assert.equal(client.readyState, WebSocket.OPEN)

  const address = sessionFileAddress('ws-session', 'main.go')
  client.send(JSON.stringify({ type: 'open', address }))
  const document = await waitFor(() => messages.find(message => message.type === 'document'), {
    timeoutMs: 10_000,
    label: 'real ws document',
  })
  assert.equal(document.address, address)
  assert.equal(document.profile, 'go')
  await waitFor(() => messages.find(message => message.type === 'serverStatus'
    && message.address === address && message.status?.state === 'ready'), {
    timeoutMs: 10_000,
    label: 'real ws server ready',
  })

  // 真实 Host 通过 ws.send 发 response；send 回调收到 null 不能抛异常。
  client.send(JSON.stringify({
    type: 'request',
    id: 'req-symbols',
    address,
    request: { kind: 'documentSymbol' },
  }))
  const response = await waitFor(() => messages.find(message => message.type === 'response'
    && message.id === 'req-symbols'), { timeoutMs: 10_000, label: 'real ws documentSymbol response' })
  assert.equal(response.ok, true)
  assert.equal(response.result.kind, 'documentSymbol')
  assert.ok(response.result.value.symbols.length > 0)

  // connection 层请求超时：假 LSP 的 %NO_RESPONSE% 永不回应。
  const slowAddress = sessionFileAddress('ws-session', 'slow.go')
  client.send(JSON.stringify({ type: 'open', address: slowAddress }))
  await waitFor(() => messages.find(message => message.type === 'document' && message.address === slowAddress), {
    timeoutMs: 10_000,
    label: 'real ws slow document',
  })
  client.send(JSON.stringify({
    type: 'request',
    id: 'req-timeout',
    address: slowAddress,
    request: { kind: 'hover', position: { line: 0, character: 0 } },
  }))
  const timeoutResponse = await waitFor(() => messages.find(message => message.type === 'response'
    && message.id === 'req-timeout'), { timeoutMs: 5000, label: 'real ws timeout response' })
  assert.equal(timeoutResponse.ok, false)
  assert.equal(timeoutResponse.error.code, 'request-timeout')

  // 超时后连接仍然可用（send 成功、连接未因异常断开）。
  client.send(JSON.stringify({
    type: 'request',
    id: 'req-after-timeout',
    address,
    request: { kind: 'documentSymbol' },
  }))
  const afterTimeout = await waitFor(() => messages.find(message => message.type === 'response'
    && message.id === 'req-after-timeout'), { timeoutMs: 10_000, label: 'real ws response after timeout' })
  assert.equal(afterTimeout.ok, true)
  assert.equal(client.readyState, WebSocket.OPEN)
  assert.ok(adapter.liveCount() >= 1, 'fake LSP 应仍在运行')
})
