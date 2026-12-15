#!/usr/bin/env node
/**
 * 测试用的假语言服务（stdio，Content-Length 编帧）。
 *
 * 行为由环境变量 FAKE_LSP_MODE 与 initialize 的 initializationOptions 控制：
 * - mode: normal | crash_on_open | crash_on_hover | exit_before_init |
 *   init_exit | hang_init | init_error | no_exit_on_shutdown
 * - initializationOptions:
 *   - syncKind: 1 | 2（默认 2）
 *   - positionEncoding: 字符串（用于测非 utf-16 失败）
 *   - capabilities: { hover?: false, definition?: false, ... } 覆盖能力
 *   - initDelayMs / hoverDelayMs / diagnosticDelayMs
 *   - hoverMode: 'plaintext'
 *   - definitionStyle: 'location' | 'link'（默认 link）
 *   - referenceCount: 数字（默认 2 个文档内位置）
 *   - symbolStyle: 'flat' | 'nested'（默认 nested）
 *   - diagnosticRelated: true
 *   - exerciseServerRequests: true（主动探测 Host 的服务端请求处理）
 *   - emitProgress: true / endProgress: true
 */
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'

const mode = process.env.FAKE_LSP_MODE ?? 'normal'
const docs = new Map()
let rootUri = 'file:///'
let rootPath = '/'
let initOptions = {}
let shutdownRequested = false
let pendingClientRequestId = 1
const pendingClientRequests = new Map()
const serverRequestResults = {}
let exercisePromise = null

function send(message) {
  const text = JSON.stringify(message)
  process.stdout.write(`Content-Length: ${Buffer.byteLength(text, 'utf8')}\r\n\r\n${text}`)
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
}

function requestClient(method, params) {
  return new Promise((resolve) => {
    const id = pendingClientRequestId++
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      pendingClientRequests.delete(id)
      resolve({ timeout: true })
    }, 1500)
    pendingClientRequests.set(id, (message) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(message.error !== undefined ? { error: message.error } : message.result)
    })
    send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
  })
}

function targetUri() {
  const file = typeof initOptions.targetFile === 'string' ? initOptions.targetFile : 'target.ts'
  const path = join(rootPath, file)
  return pathToFileURL(path).href
}

function positionAt(text, index) {
  const before = text.slice(0, index)
  const line = before.split('\n').length - 1
  const character = index - (before.lastIndexOf('\n') + 1)
  return { line, character }
}

function publishDiagnostics(uri) {
  const doc = docs.get(uri)
  if (doc === undefined) return
  const delay = typeof initOptions.diagnosticDelayMs === 'number' ? initOptions.diagnosticDelayMs : 0
  const emit = () => {
    const diagnostics = []
    const index = doc.text.indexOf('ERR')
    if (index >= 0) {
      const start = positionAt(doc.text, index)
      const end = positionAt(doc.text, index + 3)
      const diagnostic = {
        range: { start, end },
        severity: 1,
        message: 'bad token',
        source: 'fake-lsp',
        code: 42,
      }
      if (initOptions.diagnosticRelated === true) {
        diagnostic.relatedInformation = [
          {
            message: 'related inside',
            location: {
              uri: targetUri(),
              range: { start: { line: 1, character: 0 }, end: { line: 1, character: 8 } },
            },
          },
          {
            message: 'related outside',
            location: {
              uri: 'file:///outside/secret.ts',
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
            },
          },
        ]
      }
      diagnostics.push(diagnostic)
    }
    notify('textDocument/publishDiagnostics', {
      uri,
      version: doc.version,
      diagnostics,
    })
  }
  if (delay > 0) setTimeout(emit, delay)
  else emit()
}

function applyContentChange(text, change) {
  if (change.range === undefined) return change.text
  const lineStart = (line) => {
    let offset = 0
    for (let current = 0; current < line; current += 1) {
      const next = text.indexOf('\n', offset)
      if (next < 0) return text.length
      offset = next + 1
    }
    return offset
  }
  const start = lineStart(change.range.start.line) + change.range.start.character
  const end = lineStart(change.range.end.line) + change.range.end.character
  return `${text.slice(0, start)}${change.text}${text.slice(end)}`
}

async function exerciseServerRequests() {
  serverRequestResults.configuration = await requestClient('workspace/configuration', {
    items: [{ section: 'fake' }, { section: 'other' }],
  })
  serverRequestResults.workspaceFolders = await requestClient('workspace/workspaceFolders')
  serverRequestResults.progressCreate = await requestClient('window/workDoneProgress/create', { token: 'p1' })
  serverRequestResults.applyEdit = await requestClient('workspace/applyEdit', { edit: { changes: {} } })
  serverRequestResults.register = await requestClient('client/registerCapability', { registrations: [] })
  notify('window/logMessage', { type: 3, message: 'fake log message' })
  notify('window/showMessage', { type: 3, message: 'fake show message' })
  notify('experimental/serverStatus', { health: 'ok', quiescent: true })
  if (initOptions.emitProgress === true) {
    notify('$/progress', { token: 'p1', value: { kind: 'begin', title: 'Indexing', message: 'loading', percentage: 10 } })
    notify('$/progress', { token: 'p1', value: { kind: 'report', message: 'half', percentage: 50 } })
    if (initOptions.endProgress === true) {
      notify('$/progress', { token: 'p1', value: { kind: 'end' } })
    }
  }
}

function handleRequest(message) {
  const { id, method, params } = message
  if (method === 'initialize') {
    if (mode === 'exit_before_init') {
      process.stderr.write("error: Unknown binary 'rust-analyzer' in official toolchain 'stable-aarch64-apple-darwin'.\n")
      setTimeout(() => process.exit(1), 5)
      return
    }
    if (mode === 'init_exit') {
      process.stderr.write('fatal: cannot start language server\n')
      setTimeout(() => process.exit(2), 5)
      return
    }
    if (mode === 'hang_init') return
    initOptions = (params?.initializationOptions && typeof params.initializationOptions === 'object')
      ? params.initializationOptions
      : {}
    rootUri = typeof params?.rootUri === 'string' ? params.rootUri : rootUri
    if (typeof params?.rootPath === 'string') rootPath = params.rootPath
    else {
      try { rootPath = fileURLToPath(rootUri) } catch { rootPath = '/' }
    }
    const sendInitialize = () => {
      if (mode === 'init_error') {
        respondError(id, -32603, 'initialize failed on purpose')
        return
      }
      const capabilities = {
        textDocumentSync: initOptions.syncKind === 1 ? 1 : initOptions.syncKind === 0 ? 0 : 2,
        hoverProvider: true,
        definitionProvider: true,
        referencesProvider: true,
        documentSymbolProvider: true,
        ...(typeof initOptions.positionEncoding === 'string' ? { positionEncoding: initOptions.positionEncoding } : {}),
      }
      if (initOptions.capabilities && typeof initOptions.capabilities === 'object') {
        const overrides = initOptions.capabilities
        if (overrides.hover === false) capabilities.hoverProvider = false
        if (overrides.definition === false) capabilities.definitionProvider = false
        if (overrides.references === false) capabilities.referencesProvider = false
        if (overrides.documentSymbol === false) capabilities.documentSymbolProvider = false
      }
      respond(id, { capabilities, serverInfo: { name: 'fake-lsp', version: '1.0.0' } })
    }
    const delay = typeof initOptions.initDelayMs === 'number' ? initOptions.initDelayMs : 0
    if (delay > 0) setTimeout(sendInitialize, delay)
    else sendInitialize()
    return
  }
  if (method === 'shutdown') {
    shutdownRequested = true
    respond(id, null)
    return
  }
  if (method === 'textDocument/hover') {
    if (mode === 'crash_on_hover') {
      process.stderr.write('fatal hover crash\n')
      setTimeout(() => process.exit(1), 5)
      return
    }
    const doc = docs.get(params?.textDocument?.uri)
    const line = params?.position?.line ?? 0
    const character = params?.position?.character ?? 0
    const buildResult = () => {
      const content = initOptions.hoverMode === 'plaintext'
        ? { kind: 'plaintext', value: 'plain <b>*x*</b>' }
        : {
            kind: 'markdown',
            value: `**hover** v${doc?.version ?? 0} at ${line}:${character} :: ${doc?.text ?? ''}${Object.keys(serverRequestResults).length > 0 ? `\n\nSERVERREQ ${JSON.stringify(serverRequestResults)}` : ''}`,
          }
      return {
        contents: content,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      }
    }
    const delay = typeof initOptions.hoverDelayMs === 'number' ? initOptions.hoverDelayMs : 0
    // exerciseServerRequests 尚未结束时等它收齐，避免 CPU 负载下 hover 抢先读取空结果。
    void (async () => {
      if (exercisePromise !== null) await exercisePromise
      if (delay > 0) setTimeout(() => respond(id, buildResult()), delay)
      else respond(id, buildResult())
    })()
    return
  }
  if (method === 'textDocument/definition') {
    const target = targetUri()
    const outside = { uri: 'file:///outside/secret.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }
    if (initOptions.definitionStyle === 'location') {
      respond(id, [
        { uri: target, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 8 } } },
        { uri: target, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 8 } } },
        { uri: target, range: { start: { line: -1, character: 0 }, end: { line: 1, character: 1 } } },
        outside,
      ])
      return
    }
    respond(id, [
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
      { targetUri: target, targetRange: { start: { line: -1, character: 0 }, end: { line: 1, character: 1 } } },
      { uri: 'file:///outside/secret.ts', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } },
    ])
    return
  }
  if (method === 'textDocument/references') {
    const uri = params?.textDocument?.uri
    const target = targetUri()
    const count = typeof initOptions.referenceCount === 'number' ? initOptions.referenceCount : 2
    const locations = []
    for (let index = 0; index < count; index += 1) {
      locations.push({
        uri,
        range: { start: { line: 0, character: index }, end: { line: 0, character: index + 1 } },
      })
    }
    locations.push({
      uri: 'file:///outside/secret.ts',
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
    })
    if (count > 0) locations.push(locations[0])
    respond(id, locations)
    return
  }
  if (method === 'textDocument/documentSymbol') {
    if (initOptions.symbolStyle === 'flat') {
      respond(id, [
        { name: 'FlatFn', kind: 12, location: { uri: params?.textDocument?.uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } }, tags: [1] },
        { name: 'Bad', kind: 12, location: { uri: params?.textDocument?.uri, range: { start: { line: -1, character: 0 }, end: { line: 0, character: 1 } } } },
      ])
      return
    }
    respond(id, [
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
    return
  }
  respondError(id, -32601, `method not found: ${method}`)
}

function handleNotification(message) {
  const { method, params } = message
  if (method === 'initialized') {
    if (initOptions.exerciseServerRequests === true) {
      exercisePromise = exerciseServerRequests()
    }
    return
  }
  if (method === 'exit') {
    if (mode !== 'no_exit_on_shutdown') process.exit(shutdownRequested ? 0 : 0)
    return
  }
  if (method === 'textDocument/didOpen') {
    const doc = params?.textDocument
    if (doc === undefined) return
    docs.set(doc.uri, { version: doc.version, text: doc.text, languageId: doc.languageId })
    if (mode === 'crash_on_open') {
      process.stderr.write('fatal open crash\n')
      setTimeout(() => process.exit(1), 5)
      return
    }
    publishDiagnostics(doc.uri)
    return
  }
  if (method === 'textDocument/didChange') {
    const uri = params?.textDocument?.uri
    const doc = docs.get(uri)
    if (doc === undefined) return
    let text = doc.text
    for (const change of params?.contentChanges ?? []) text = applyContentChange(text, change)
    doc.text = text
    doc.version = params?.textDocument?.version ?? doc.version
    publishDiagnostics(uri)
    return
  }
  if (method === 'textDocument/didClose') {
    const uri = params?.textDocument?.uri
    docs.delete(uri)
    return
  }
}

function handleMessage(message) {
  if (message.id !== undefined && message.method === undefined) {
    const callback = pendingClientRequests.get(message.id)
    if (callback !== undefined) {
      pendingClientRequests.delete(message.id)
      callback(message)
    }
    return
  }
  if (message.method !== undefined && message.id !== undefined) {
    handleRequest(message)
    return
  }
  if (message.method !== undefined) {
    handleNotification(message)
  }
}

let buffer = Buffer.alloc(0)
function processBuffer() {
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n')
    if (headerEnd < 0) return
    const header = buffer.subarray(0, headerEnd).toString('ascii')
    const match = /Content-Length:\s*(\d+)/i.exec(header)
    if (match === null) {
      buffer = buffer.subarray(headerEnd + 4)
      continue
    }
    const length = Number(match[1])
    const start = headerEnd + 4
    if (buffer.length < start + length) return
    const body = buffer.subarray(start, start + length).toString('utf8')
    buffer = buffer.subarray(start + length)
    let message
    try { message = JSON.parse(body) } catch { continue }
    handleMessage(message)
  }
}

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk])
  processBuffer()
})
process.stdin.on('end', () => {
  process.exit(0)
})
process.stdout.on('error', () => { process.exit(0) })
process.stderr.on('error', () => {})
