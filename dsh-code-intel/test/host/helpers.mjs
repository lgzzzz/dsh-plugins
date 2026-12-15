/**
 * Host 单测共用工具：假 LSP 配置、Host/连接构造与消息等待。
 */
import { fileURLToPath } from 'node:url'
import { resolveConfig } from '../../src/host/config.ts'
import { CodeIntelHost } from '../../src/host/host.ts'
import { ClientConnection } from '../../src/host/connection.ts'
import { sessionFileAddress } from '../../src/host/workspace.ts'
import { createFakeSubprocess } from './fake-subprocess.mjs'
import { createFakeWorkspace } from './fake-workspace.mjs'
import { FakeSocket } from './fake-socket.mjs'

export const FAKE_LSP = fileURLToPath(new URL('./fake-lsp.mjs', import.meta.url))

/** 等待条件成立；失败时带最后一次检查的值。 */
export async function waitFor(predicate, options = {}) {
  const timeout = options.timeout ?? 3000
  const interval = options.interval ?? 5
  const deadline = Date.now() + timeout
  let last
  for (;;) {
    try {
      last = await predicate()
      if (last) return last
    } catch (error) {
      last = error
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeout}ms waiting for ${options.message ?? 'condition'}; last=${last instanceof Error ? last.message : JSON.stringify(last)}`)
    }
    await new Promise(resolveWait => setTimeout(resolveWait, interval))
  }
}

/** 等待 socket 上出现匹配的 Host 消息。 */
export async function waitForMessage(socket, predicate, options = {}) {
  const from = options.from ?? 0
  let found
  await waitFor(() => {
    const index = socket.messages.findIndex((message, offset) => offset >= from && predicate(message))
    if (index >= 0) {
      found = { index, message: socket.messages[index] }
      return true
    }
    return false
  }, { timeout: options.timeout ?? 3000, message: options.message ?? 'host message' })
  return found
}

export async function delay(ms) {
  await new Promise(resolveWait => setTimeout(resolveWait, ms))
}

/** 构造假的 go profile 配置。 */
export function makeConfig(options = {}) {
  const profile = options.profile ?? 'go'
  const raw = {
    servers: {
      [profile]: {
        command: options.command ?? process.execPath,
        args: options.args ?? [FAKE_LSP],
        ...(options.mode === undefined && options.env === undefined
          ? {}
          : { env: { ...(options.mode === undefined ? {} : { FAKE_LSP_MODE: options.mode }), ...(options.env ?? {}) } }),
        ...(options.initializationOptions === undefined ? {} : { initializationOptions: options.initializationOptions }),
      },
    },
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    ...(options.serverIdleMs === undefined ? {} : { serverIdleMs: options.serverIdleMs }),
    ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
    ...(options.maxFileLines === undefined ? {} : { maxFileLines: options.maxFileLines }),
  }
  return raw
}

export function createHost(options = {}) {
  const workspace = options.workspace ?? createFakeWorkspace(options.workspaceOptions)
  const subprocess = options.subprocess ?? createFakeSubprocess(options.subprocessOptions)
  const config = options.config === undefined ? makeConfig(options) : options.config
  const resolved = options.resolved === true ? config : resolveConfig(config)
  const host = new CodeIntelHost({
    subprocess,
    workspaceFiles: workspace.workspaceFiles,
    config: resolved,
    ...(options.hostOptions ?? {}),
  })
  return { host, workspace, subprocess, config: resolved }
}

let nextConnectionId = 1

export function createConnection(host, options = {}) {
  const socket = options.socket ?? new FakeSocket()
  const connection = new ClientConnection(
    nextConnectionId++,
    socket,
    host,
    host.config,
    options.logger,
    options.onClosed,
  )
  return { connection, socket }
}

export function addressOf(sessionId, path) {
  return sessionFileAddress(sessionId, path)
}

/** 发送 open 并等待首个 document/fileError/fileGone 消息。 */
export async function openFile(socket, address) {
  socket.receiveObject({ type: 'open', address })
  return await waitFor(() => {
    const message = socket.messages.find(entry => entry.type === 'document' || entry.type === 'fileError' || entry.type === 'fileGone')
    return message ?? false
  }, { message: `open response for ${address}` })
}

/** 在已打开文档上发请求并等待对应开发响应。 */
export async function request(socket, id, address, payload) {
  socket.receiveObject({ type: 'request', id, address, request: payload })
  const found = await waitForMessage(socket, message => message.type === 'response' && message.id === id, { message: `response ${id}` })
  return found.message
}

/** 收集日志。 */
export function createLogger() {
  const warns = []
  return {
    warns,
    logger: {
      warn(message) { warns.push(String(message)) },
      info() {},
      debug() {},
    },
  }
}

/**
 * 建一套测试环境（Host + 假 workspace/subprocess）并提供连接工厂与清理。
 */
export async function createHarness(options = {}) {
  const env = createHost(options)
  const sockets = []
  const connect = (connectionOptions = {}) => {
    const connection = createConnection(env.host, connectionOptions)
    sockets.push(connection.socket)
    return connection
  }
  const cleanup = async () => {
    for (const socket of sockets) {
      try { socket.close() } catch { /* 已关闭 */ }
    }
    await delay(0)
    await env.host.shutdown()
    await delay(0)
    for (const record of env.subprocess.spawned) {
      if (!record.exited) {
        try { record.child.kill('SIGKILL') } catch { /* 已退出 */ }
      }
    }
  }
  return { ...env, sockets, connect, cleanup }
}
