import test from 'node:test'
import assert from 'node:assert/strict'
import { sessionFileAddress } from '../../src/host/workspace.ts'
import {
  createHarness,
  request,
  waitFor,
  waitForMessage,
  delay,
} from './helpers.mjs'

const MAIN = 'const ERR = 1\nfunction main() {}\n'
const TARGET = '// target\nfunction target() {}\n'
const ADDRESS = sessionFileAddress('s1', '/ws/main.go')

function seed(workspace) {
  workspace.setFile('/ws/main.go', MAIN)
  workspace.setFile('/ws/target.go', TARGET)
}

async function openReady(env) {
  const connection = env.connect()
  connection.socket.receiveObject({ type: 'open', address: ADDRESS })
  await waitForMessage(connection.socket, message => message.type === 'document')
  await waitForMessage(connection.socket, message => message.type === 'serverStatus' && message.status.state === 'ready')
  return connection
}

test('初始化排队、服务端请求、progress 摘要、取消与后续请求', async () => {
  const env = await createHarness({
    serverIdleMs: 1000,
    requestTimeoutMs: 1500,
    initializationOptions: {
      initDelayMs: 80,
      hoverDelayMs: 120,
      targetFile: 'target.go',
      exerciseServerRequests: true,
      emitProgress: true,
    },
  })
  try {
    seed(env.workspace)
    const { socket } = env.connect()
    socket.receiveObject({ type: 'open', address: ADDRESS })
    // 初始化尚未完成就发请求：排队到 ready 后再发出。
    const queued = await request(socket, 'q1', ADDRESS, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(queued.ok, true)
    assert.equal(queued.result.kind, 'hover')
    const markdown = queued.result.value.markdown
    const marker = markdown.indexOf('SERVERREQ ')
    assert.ok(marker >= 0, 'hover should include server request results')
    const serverRequests = JSON.parse(markdown.slice(marker + 'SERVERREQ '.length))
    assert.equal(Array.isArray(serverRequests.configuration), true)
    assert.equal(serverRequests.configuration.length, 2)
    assert.equal(serverRequests.configuration[0].targetFile, 'target.go')
    assert.deepEqual(serverRequests.workspaceFolders, [{ uri: 'file:///ws', name: 'ws' }])
    assert.deepEqual(serverRequests.applyEdit, { applied: false })
    assert.equal(serverRequests.register, null)
    assert.equal(serverRequests.progressCreate, null)

    const progressStatus = await waitForMessage(socket, message =>
      message.type === 'serverStatus'
      && message.status.state === 'ready'
      && message.status.progress !== null
      && message.status.progress !== undefined
      && message.status.progress.title === 'Indexing'
      && message.status.progress.message === 'half')
    assert.equal(progressStatus.message.status.progress.message, 'half')
    assert.equal(progressStatus.message.status.progress.percentage, 50)
    assert.equal(progressStatus.message.status.capabilities.hover, true)

    // 取消在途请求：立即回 request-cancelled，且只回一次。
    const beforeCancel = socket.messages.length
    socket.receiveObject({
      type: 'request',
      id: 'c1',
      address: ADDRESS,
      request: { kind: 'hover', position: { line: 0, character: 0 } },
    })
    await delay(25)
    socket.receiveObject({ type: 'cancel', id: 'c1' })
    const cancelled = await waitForMessage(socket, message => message.type === 'response' && message.id === 'c1', { from: beforeCancel })
    assert.equal(cancelled.message.ok, false)
    assert.equal(cancelled.message.error.code, 'request-cancelled')
    await delay(180)
    const responses = socket.messages.filter(message => message.type === 'response' && message.id === 'c1')
    assert.equal(responses.length, 1)

    const next = await request(socket, 'c2', ADDRESS, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(next.ok, true)
  } finally {
    await env.cleanup()
  }
})

test('请求超时返回 request-timeout，服务仍可用', async () => {
  const env = await createHarness({
    serverIdleMs: 1000,
    requestTimeoutMs: 150,
    initializationOptions: { hoverDelayMs: 350, targetFile: 'target.go' },
  })
  try {
    seed(env.workspace)
    const { socket } = await openReady(env)
    const started = Date.now()
    const response = await request(socket, 't1', ADDRESS, { kind: 'hover', position: { line: 0, character: 0 } })
    const elapsed = Date.now() - started
    assert.equal(response.ok, false)
    assert.equal(response.error.code, 'request-timeout')
    assert.ok(elapsed >= 100, `timeout should wait for configured delay, got ${elapsed}ms`)
    // 服务没有因为超时被终止；documentSymbol 立即成功。
    const symbols = await request(socket, 't2', ADDRESS, { kind: 'documentSymbol' })
    assert.equal(symbols.ok, true)
    assert.equal(symbols.result.value.symbols[0].name, 'Main')
  } finally {
    await env.cleanup()
  }
})

test('服务端能力为 false 时返回 capability-unsupported', async () => {
  const env = await createHarness({
    serverIdleMs: 1000,
    initializationOptions: { capabilities: { hover: false }, targetFile: 'target.go' },
  })
  try {
    seed(env.workspace)
    const { socket } = env.connect()
    socket.receiveObject({ type: 'open', address: ADDRESS })
    const ready = await waitForMessage(socket, message => message.type === 'serverStatus' && message.status.state === 'ready')
    assert.equal(ready.message.status.capabilities.hover, false)
    assert.equal(ready.message.status.capabilities.definition, true)

    const hover = await request(socket, 'h1', ADDRESS, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(hover.ok, false)
    assert.equal(hover.error.code, 'capability-unsupported')
    const definition = await request(socket, 'd1', ADDRESS, { kind: 'definition', position: { line: 0, character: 0 } })
    assert.equal(definition.ok, true)
  } finally {
    await env.cleanup()
  }
})

test('服务崩溃：在途请求失败、订阅保留、不自动重启；显式 restart 重新 didOpen 并补发诊断', async () => {
  const env = await createHarness({
    mode: 'crash_on_hover',
    serverIdleMs: 1000,
    requestTimeoutMs: 1500,
    initializationOptions: { targetFile: 'target.go' },
  })
  try {
    seed(env.workspace)
    const { socket } = await openReady(env)
    await waitForMessage(socket, message => message.type === 'diagnostics' && message.diagnostics.length > 0)
    assert.equal(env.subprocess.spawned.length, 1)

    const crashed = await request(socket, 'crash1', ADDRESS, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(crashed.ok, false)
    assert.equal(crashed.error.code, 'server-crashed')
    const failedStatus = await waitForMessage(socket, message =>
      message.type === 'serverStatus'
      && message.status.state === 'failed'
      && message.status.error?.code === 'server-crashed')
    assert.equal(failedStatus.message.status.capabilities.hover, false)

    // 不自动重启；订阅仍在，后续请求直接失败于崩溃状态。
    await delay(100)
    assert.equal(env.subprocess.spawned.length, 1)
    const afterCrash = await request(socket, 'crash2', ADDRESS, { kind: 'documentSymbol' })
    assert.equal(afterCrash.ok, false)
    assert.equal(afterCrash.error.code, 'server-crashed')
    assert.equal(socket.messages.some(message => message.type === 'fileError' || message.type === 'fileGone'), false)

    // 显式重启：starting -> initializing -> ready；重新 didOpen 并补发诊断。
    const beforeRestart = socket.messages.length
    socket.receiveObject({ type: 'restart', address: ADDRESS })
    const starting = await waitForMessage(socket, message =>
      message.type === 'serverStatus' && message.status.state === 'starting', { from: beforeRestart })
    assert.equal(starting.message.status.capabilities.hover, false)
    await waitForMessage(socket, message =>
      message.type === 'serverStatus' && message.status.state === 'initializing', { from: beforeRestart })
    const readyAgain = await waitForMessage(socket, message =>
      message.type === 'serverStatus' && message.status.state === 'ready', { from: beforeRestart })
    assert.equal(readyAgain.message.status.capabilities.hover, true)
    const diagnosticsAfterRestart = await waitForMessage(socket, message =>
      message.type === 'diagnostics', { from: beforeRestart })
    assert.ok(Array.isArray(diagnosticsAfterRestart.message.diagnostics))
    assert.equal(env.subprocess.spawned.length, 2)
    // 新进程确实重新 didOpen 了文档：documentSymbol 能返回，且新进程会重发 ERR 诊断。
    const symbols = await request(socket, 'after-restart', ADDRESS, { kind: 'documentSymbol' })
    assert.equal(symbols.ok, true)
    await waitForMessage(socket, message =>
      message.type === 'diagnostics' && message.diagnostics.length > 0, { from: beforeRestart })
  } finally {
    await env.cleanup()
  }
})

test('启动失败分类：server-not-found / server-start-failed / server-initialize-failed', async () => {
  const cases = [
    {
      name: 'missing executable',
      options: { command: '/nonexistent/dsh-code-intel/gopls', args: [] },
      expected: 'server-not-found',
      spawned: 0,
    },
    {
      name: 'rustup shim missing component',
      options: { mode: 'exit_before_init', args: [] , initializationOptions: undefined },
      expected: 'server-not-found',
      spawned: 1,
    },
    {
      name: 'exit before initialize',
      options: { mode: 'init_exit' },
      expected: 'server-start-failed',
      spawned: 1,
    },
    {
      name: 'initialize error',
      options: { mode: 'init_error' },
      expected: 'server-initialize-failed',
      spawned: 1,
    },
    {
      name: 'initialize timeout',
      options: { mode: 'hang_init', requestTimeoutMs: 150 },
      expected: 'server-initialize-failed',
      spawned: 1,
    },
    {
      name: 'unsupported position encoding',
      options: { initializationOptions: { positionEncoding: 'utf-8', targetFile: 'target.go' } },
      expected: 'server-initialize-failed',
      spawned: 1,
    },
  ]
  for (const testCase of cases) {
    if (testCase.name === 'rustup shim missing component') {
      // exit_before_init 需要进程启动并读 stderr；去掉 args 空覆盖，使用默认 fake LSP 参数。
      testCase.options.args = undefined
    }
    const env = await createHarness({
      serverIdleMs: 1000,
      requestTimeoutMs: testCase.options.requestTimeoutMs ?? 1500,
      ...testCase.options,
      args: testCase.options.args === undefined && testCase.options.command === undefined && testCase.options.mode !== undefined
        ? undefined
        : testCase.options.args,
    })
    try {
      seed(env.workspace)
      const { socket } = env.connect()
      socket.receiveObject({ type: 'open', address: ADDRESS })
      await waitForMessage(socket, message => message.type === 'document')
      const failed = await waitForMessage(socket, message =>
        message.type === 'serverStatus' && message.status.state === 'failed')
      assert.equal(failed.message.status.error.code, testCase.expected, testCase.name)
      assert.equal(failed.message.status.capabilities.hover, false, testCase.name)
      await waitFor(() => env.subprocess.spawned.length === testCase.spawned, {
        message: `${testCase.name} spawn count`,
      })
      if (testCase.spawned > 0) {
        await waitFor(() => env.subprocess.spawned.every(record => record.exited), {
          timeout: 2000,
          message: `${testCase.name} process exit`,
        })
      }
      const requestResult = await request(socket, `req-${testCase.name}`, ADDRESS, { kind: 'hover', position: { line: 0, character: 0 } })
      assert.equal(requestResult.ok, false, testCase.name)
      assert.equal(requestResult.error.code, testCase.expected, testCase.name)
      // 失败后不自动重启：不因请求再次 spawn。
      await delay(50)
      assert.equal(env.subprocess.spawned.length, testCase.spawned, testCase.name)
    } finally {
      await env.cleanup()
    }
  }
})

test('空闲回收、重开新进程、无退出服务强制终止与卸载清理', async () => {
  const env = await createHarness({
    mode: 'no_exit_on_shutdown',
    serverIdleMs: 150,
    requestTimeoutMs: 1500,
    initializationOptions: { targetFile: 'target.go' },
    hostOptions: { shutdownTimeoutMs: 100 },
  })
  try {
    seed(env.workspace)
    const { socket, connection } = await openReady(env)
    assert.equal(env.subprocess.spawned.length, 1)

    // 最后一个订阅关闭：空闲回收；服务忽略 exit 通知，Host 在超时后 terminate。
    const beforeIdle = Date.now()
    socket.receiveObject({ type: 'close', address: ADDRESS })
    await waitFor(() => env.subprocess.spawned[0].exited, { timeout: 2500, message: 'idle shutdown' })
    const idleElapsed = Date.now() - beforeIdle
    assert.ok(idleElapsed < 2000, `idle shutdown with terminate fallback took ${idleElapsed}ms`)
    await waitFor(() => env.workspace.watchEntries.size === 0, { message: 'watcher aborted' })

    // 重新 open 会启动新的语言服务进程。
    socket.receiveObject({ type: 'open', address: ADDRESS })
    const secondDocument = await waitForMessage(socket, message => message.type === 'document' && message.address === ADDRESS)
    assert.equal(secondDocument.message.text, MAIN)
    await waitForMessage(socket, message => message.type === 'serverStatus' && message.status.state === 'ready')
    await waitFor(() => env.subprocess.spawned.length === 2, { message: 'second server spawn' })

    // 连接关闭同样解除订阅与监听；卸载时 host.shutdown 停止全部进程。
    socket.close()
    await waitFor(() => env.subprocess.spawned[1].exited, { timeout: 2500, message: 'idle after connection close' })
    await waitFor(() => env.workspace.watchEntries.size === 0, { message: 'watcher aborted after close' })
    assert.equal(connection.isOpen(), false)
  } finally {
    await env.cleanup()
  }
})

test('subprocess.spawn 同步抛错归类为 server-start-failed', async () => {
  const env = await createHarness({
    serverIdleMs: 1000,
    subprocessOptions: { spawnError: new Error('spawn boom') },
    initializationOptions: { targetFile: 'target.go' },
  })
  try {
    seed(env.workspace)
    const { socket } = env.connect()
    socket.receiveObject({ type: 'open', address: ADDRESS })
    await waitForMessage(socket, message => message.type === 'document')
    const failed = await waitForMessage(socket, message =>
      message.type === 'serverStatus' && message.status.state === 'failed')
    assert.equal(failed.message.status.error.code, 'server-start-failed')
    const response = await request(socket, 'spawn-fail', ADDRESS, { kind: 'hover', position: { line: 0, character: 0 } })
    assert.equal(response.ok, false)
    assert.equal(response.error.code, 'server-start-failed')
    assert.equal(env.subprocess.spawned.length, 0)
  } finally {
    await env.cleanup()
  }
})
