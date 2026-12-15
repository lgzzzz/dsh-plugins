import test from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketLayer } from '../../src/host/websocket.ts'
import { MAX_MESSAGE_BYTES } from '../../src/host/connection.ts'
import { sessionFileAddress } from '../../src/host/workspace.ts'
import { createFakeWss, createFakeRawSocket } from './fake-socket.mjs'
import {
  createHarness,
  delay,
  request,
  waitFor,
  waitForMessage,
} from './helpers.mjs'

const MAIN = 'const ERR = 1\nfunction main() {}\n'
const TARGET = '// target\nfunction target() {}\n'
const ADDRESS = sessionFileAddress('s1', '/ws/main.go')

function seed(workspace) {
  workspace.setFile('/ws/main.go', MAIN)
  workspace.setFile('/ws/target.go', TARGET)
}

function upgradeRequest(overrides = {}) {
  return {
    method: 'GET',
    headers: {
      upgrade: 'websocket',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      ...(overrides.headers ?? {}),
    },
    ...(overrides.method === undefined ? {} : { method: overrides.method }),
  }
}

test('升级路由默认 required，仅 owner Peer 可进入 ws 握手', async () => {
  const env = await createHarness({ initializationOptions: { targetFile: 'target.go' }, serverIdleMs: 1000 })
  const fakeWss = createFakeWss()
  const layer = new WebSocketLayer({ host: env.host, createServer: () => fakeWss })
  try {
    seed(env.workspace)
    const route = layer.route()
    assert.equal(route.path, '/code-intel/lsp')
    assert.equal(route.auth, 'required')

    const unauthenticated = createFakeRawSocket()
    route.handler(upgradeRequest(), unauthenticated, Buffer.alloc(0), undefined)
    assert.equal(fakeWss.handleCalls, 0)
    assert.match(unauthenticated.ended[0], /^HTTP\/1\.1 403 Forbidden/)

    const nonOwner = createFakeRawSocket()
    route.handler(upgradeRequest(), nonOwner, Buffer.alloc(0), { principal: { kind: 'viewer' } })
    assert.equal(fakeWss.handleCalls, 0)
    assert.match(nonOwner.ended[0], /^HTTP\/1\.1 403 Forbidden/)

    const wrongMethod = createFakeRawSocket()
    route.handler(upgradeRequest({ method: 'POST' }), wrongMethod, Buffer.alloc(0), { principal: { kind: 'owner' } })
    assert.match(wrongMethod.ended[0], /^HTTP\/1\.1 400 Bad Request/)

    const wrongUpgrade = createFakeRawSocket()
    route.handler(upgradeRequest({ headers: { upgrade: 'h2c' } }), wrongUpgrade, Buffer.alloc(0), { principal: { kind: 'owner' } })
    assert.match(wrongUpgrade.ended[0], /^HTTP\/1\.1 400 Bad Request/)

    const missingKey = createFakeRawSocket()
    route.handler(upgradeRequest({ headers: { 'sec-websocket-key': '' } }), missingKey, Buffer.alloc(0), { principal: { kind: 'owner' } })
    assert.match(missingKey.ended[0], /^HTTP\/1\.1 400 Bad Request/)
    assert.equal(fakeWss.handleCalls, 0)

    // handleUpgrade 抛错时只销毁 socket，不让异常逃出 handler。
    fakeWss.failWith = new Error('handshake failed')
    const failing = createFakeRawSocket()
    route.handler(upgradeRequest(), failing, Buffer.alloc(0), { principal: { kind: 'owner' } })
    assert.equal(fakeWss.handleCalls, 1)
    assert.equal(failing.destroyCalls, 1)
    fakeWss.failWith = undefined

    // 成功升级后走完整语义协议；dispose 发 1001 关闭帧并关闭 wss。
    const accepted = createFakeRawSocket()
    route.handler(upgradeRequest(), accepted, Buffer.alloc(0), { principal: { kind: 'owner' } })
    assert.equal(fakeWss.handleCalls, 2)
    const socket = fakeWss.socket
    socket.receiveObject({ type: 'open', address: ADDRESS })
    const document = await waitForMessage(socket, message => message.type === 'document')
    assert.equal(document.message.text, MAIN)
    await waitForMessage(socket, message => message.type === 'serverStatus' && message.status.state === 'ready')
    layer.dispose()
    assert.equal(fakeWss.closeCalls, 1)
    assert.ok(socket.closeCalls.some(call => call.code === 1001))
    // 再调用一次 handler 拒绝新升级。
    const afterDispose = createFakeRawSocket()
    route.handler(upgradeRequest(), afterDispose, Buffer.alloc(0), { principal: { kind: 'owner' } })
    assert.match(afterDispose.ended[0], /^HTTP\/1\.1 503 Service Unavailable/)
  } finally {
    layer.dispose()
    await env.cleanup()
  }
})

test('消息大小/结构/位置与二进制校验，以及重复 id、未知地址与取消', async () => {
  const env = await createHarness({
    serverIdleMs: 1000,
    requestTimeoutMs: 1200,
    initializationOptions: { hoverDelayMs: 150, targetFile: 'target.go' },
  })
  try {
    seed(env.workspace)

    // 非法 JSON -> close 1008。
    const invalidJson = env.connect().socket
    invalidJson.receive('{bad json')
    await waitFor(() => invalidJson.closeCalls.length === 1)
    assert.equal(invalidJson.closeCalls[0].code, 1008)

    // 未知 type -> close 1008。
    const unknownType = env.connect().socket
    unknownType.receiveObject({ type: 'nope' })
    await waitFor(() => unknownType.closeCalls.length === 1)
    assert.equal(unknownType.closeCalls[0].code, 1008)

    // 二进制帧 -> close 1003。
    const binary = env.connect().socket
    binary.receive(Buffer.from('{}'), true)
    await waitFor(() => binary.closeCalls.length === 1)
    assert.equal(binary.closeCalls[0].code, 1003)

    // 超过 MAX_MESSAGE_BYTES -> close 1009。
    const oversized = env.connect().socket
    oversized.receive(Buffer.alloc(MAX_MESSAGE_BYTES + 1, 0x20))
    await waitFor(() => oversized.closeCalls.length === 1)
    assert.equal(oversized.closeCalls[0].code, 1009)

    const { socket, connection } = env.connect()
    socket.receiveObject({ type: 'open', address: ADDRESS })
    await waitForMessage(socket, message => message.type === 'document')
    await waitForMessage(socket, message => message.type === 'serverStatus' && message.status.state === 'ready')

    // 非法位置/请求结构/未知地址 -> 结构化 bad-request / not-open，连接继续可用。
    const badPosition = await request(socket, 'bad-pos', ADDRESS, { kind: 'hover', position: { line: -1, character: 0 } })
    assert.equal(badPosition.ok, false)
    assert.equal(badPosition.error.code, 'bad-request')
    const badReferences = await request(socket, 'bad-ref', ADDRESS, { kind: 'references', position: { line: 0, character: 0 }, includeDeclaration: 'yes' })
    assert.equal(badReferences.ok, false)
    assert.equal(badReferences.error.code, 'bad-request')
    const badKind = await request(socket, 'bad-kind', ADDRESS, { kind: 'rename', position: { line: 0, character: 0 } })
    assert.equal(badKind.ok, false)
    assert.equal(badKind.error.code, 'bad-request')
    const unknownAddress = await request(socket, 'not-open', sessionFileAddress('s1', '/ws/unknown.go'), { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(unknownAddress.ok, false)
    assert.equal(unknownAddress.error.code, 'not-open')
    assert.equal(connection.isOpen(), true)

    // 重复的在途 id：第二条立即 bad-request，第一条照常成功。
    const beforeDup = socket.messages.length
    socket.receiveObject({ type: 'request', id: 'dup', address: ADDRESS, request: { kind: 'hover', position: { line: 0, character: 0 } } })
    socket.receiveObject({ type: 'request', id: 'dup', address: ADDRESS, request: { kind: 'hover', position: { line: 0, character: 0 } } })
    await waitFor(() => socket.messages.slice(beforeDup).filter(message => message.type === 'response' && message.id === 'dup').length >= 2)
    const dupResponses = socket.messages.slice(beforeDup).filter(message => message.type === 'response' && message.id === 'dup')
    assert.equal(dupResponses.length, 2)
    assert.equal(dupResponses.filter(message => message.ok === false && message.error.code === 'bad-request').length, 1)
    assert.equal(dupResponses.filter(message => message.ok === true).length, 1)

    // 取消在途请求：只回一次 request-cancelled。
    const beforeCancel = socket.messages.length
    socket.receiveObject({ type: 'request', id: 'cancel-me', address: ADDRESS, request: { kind: 'hover', position: { line: 0, character: 0 } } })
    await delay(20)
    socket.receiveObject({ type: 'cancel', id: 'cancel-me' })
    const cancelled = await waitForMessage(socket, message => message.type === 'response' && message.id === 'cancel-me', { from: beforeCancel })
    assert.equal(cancelled.message.ok, false)
    assert.equal(cancelled.message.error.code, 'request-cancelled')
    await delay(200)
    const cancelResponses = socket.messages.filter(message => message.type === 'response' && message.id === 'cancel-me')
    assert.equal(cancelResponses.length, 1)
    // 取消未知 id 不产生消息。
    const beforeUnknownCancel = socket.messages.length
    socket.receiveObject({ type: 'cancel', id: 'does-not-exist' })
    await delay(30)
    assert.equal(socket.messages.length, beforeUnknownCancel)
  } finally {
    await env.cleanup()
  }
})
