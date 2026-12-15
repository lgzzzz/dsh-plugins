#!/usr/bin/env node
/**
 * 独立的假语言服务器（verifier 所有，不复用 Host 测试夹具）。
 *
 * 通过 stdio 讲 LSP 帧（`Content-Length: N\r\n\r\n<UTF-8 JSON>`），可控制：
 *   - initialize / 请求延迟、initialize 失败、初始化后不响应（未实现）
 *   - 取消（`$/cancelRequest` 会真正清掉挂起的响应并回 -32800）
 *   - 崩溃（按时长、按方法、按文档内容标记）
 *   - 所有进出消息按 JSONL 写入 --log 文件，供测试断言顺序与内容
 *   - 服务端反向请求（workspace/configuration、client/registerCapability）
 *   - 文档内容驱动的行为（%NO_HOVER%、%MULTI_DEF%、%LOCATION_LINK% 等）
 *
 * 配置既可用 CLI 参数也可用环境变量（CLI 优先）：
 *   --log <path>                       / FAKE_LSP_LOG
 *   --init-delay-ms <n>                / FAKE_LSP_INIT_DELAY_MS
 *   --request-delay-ms <n>             / FAKE_LSP_REQUEST_DELAY_MS / FAKE_LSP_DELAY_MS
 *   --hover-delay-ms <n>               / FAKE_LSP_HOVER_DELAY_MS
 *   --diagnostics-delay-ms <n>         / FAKE_LSP_DIAGNOSTICS_DELAY_MS
 *   --crash-on <method[,method]>       / FAKE_LSP_CRASH_ON
 *   --crash-after-ms <n>               / FAKE_LSP_CRASH_AFTER_MS
 *   --fail-init                        / FAKE_LSP_FAIL_INIT
 *   --server-requests                  / FAKE_LSP_SERVER_REQUESTS
 *   --ask-apply-edit                   / FAKE_LSP_ASK_APPLY_EDIT（额外发 workspace/applyEdit，Host 必须拒绝）
 *
 * 日志文件里每条记录都是带 seq/at 的单行 JSON：
 *   { event: 'spawn'|'exit'|'crash'|'cancel'|'server-response'|'write-attempt'|... }
 *   { dir: 'in'|'out', message: <LSP JSON> }
 *
 * 直接执行本文件会作为语言服务器运行；被 import 时只导出编帧工具与辅助函数。
 */
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

/** 假服务器名，会出现在 initialize 的 serverInfo 里。 */
export const FAKE_LSP_NAME = 'fake-lsp'

/** 诡异请求的慢延迟（毫秒），由文档内容标记触发。 */
export const SLOW_REQUEST_MS = 5000

/** 把一条 JSON-RPC 消息编码成 LSP stdio 帧。 */
export function encodeLspMessage(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'),
    body,
  ])
}

/**
 * 增量读取 LSP 帧的解析器；按任意分片喂入字节。
 */
export class LspFrameParser {
  /**
   * @param {(message: unknown) => void} onMessage
   * @param {(error: Error) => void} [onError]
   */
  constructor(onMessage, onError = () => {}) {
    this.onMessage = onMessage
    this.onError = onError
    this.buffer = Buffer.alloc(0)
  }

  /** 喂入一段字节，完整消息会同步回调 onMessage。 */
  feed(chunk) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.buffer = this.buffer.length === 0 ? part : Buffer.concat([this.buffer, part])
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const header = this.buffer.subarray(0, headerEnd).toString('ascii')
      const match = /(?:^|\r\n)content-length:\s*(\d+)\s*(?:\r\n|$)/i.exec(header)
      if (match === null) {
        this.onError(new Error(`missing Content-Length in header: ${JSON.stringify(header)}`))
        this.buffer = this.buffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(match[1])
      if (!Number.isSafeInteger(length) || length < 0) {
        this.onError(new Error(`invalid Content-Length: ${match[1]}`))
        this.buffer = this.buffer.subarray(headerEnd + 4)
        continue
      }
      const bodyStart = headerEnd + 4
      if (this.buffer.length < bodyStart + length) return
      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
      this.buffer = this.buffer.subarray(bodyStart + length)
      try {
        this.onMessage(JSON.parse(body))
      } catch (error) {
        this.onError(error instanceof Error ? error : new Error(String(error)))
      }
    }
  }
}

/** 把 `--key=value` / `--key value` / `--flag` 形式的参数解析成字典。 */
export function parseFakeLspArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) continue
    const eq = arg.indexOf('=')
    let key
    let value
    if (eq !== -1) {
      key = arg.slice(2, eq)
      value = arg.slice(eq + 1)
    } else {
      key = arg.slice(2)
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        value = next
        index += 1
      } else {
        value = 'true'
      }
    }
    out[key] = value
  }
  return out
}

/** 把 "1" / "true" 等转成布尔。 */
function asBool(value, fallback = false) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'boolean') return value
  const text = String(value).trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(text)) return true
  if (['0', 'false', 'no', 'off', ''].includes(text)) return false
  return fallback
}

/** 把字符串转成非负有限数；不合法时返回 fallback。 */
function asNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

/** 取第一个非 undefined 的字符串。 */
function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return null
}

/** 读取本进程配置（CLI 参数优先于环境变量）。 */
export function readFakeLspConfig(argv = process.argv.slice(2), env = process.env) {
  const args = parseFakeLspArgs(argv)
  const hoverDelayRaw = args['hover-delay-ms'] ?? env.FAKE_LSP_HOVER_DELAY_MS
  return {
    log: firstString(args.log, env.FAKE_LSP_LOG),
    initDelayMs: asNumber(args['init-delay-ms'] ?? env.FAKE_LSP_INIT_DELAY_MS, 0),
    requestDelayMs: asNumber(
      args['request-delay-ms'] ?? env.FAKE_LSP_REQUEST_DELAY_MS ?? env.FAKE_LSP_DELAY_MS,
      0,
    ),
    hoverDelayMs: hoverDelayRaw === undefined || hoverDelayRaw === ''
      ? null
      : asNumber(hoverDelayRaw, 0),
    diagnosticsDelayMs: asNumber(
      args['diagnostics-delay-ms'] ?? env.FAKE_LSP_DIAGNOSTICS_DELAY_MS,
      0,
    ),
    crashOn: firstString(args['crash-on'], env.FAKE_LSP_CRASH_ON),
    crashAfterMs: asNumber(args['crash-after-ms'] ?? env.FAKE_LSP_CRASH_AFTER_MS, 0),
    failInit: asBool(args['fail-init'] ?? env.FAKE_LSP_FAIL_INIT),
    serverRequests: asBool(args['server-requests'] ?? env.FAKE_LSP_SERVER_REQUESTS),
    askApplyEdit: asBool(args['ask-apply-edit'] ?? env.FAKE_LSP_ASK_APPLY_EDIT),
  }
}

/** 直接在零基行列上取范围。 */
function rangeOf(startLine, startCharacter, endLine, endCharacter) {
  return {
    start: { line: startLine, character: startCharacter },
    end: { line: endLine, character: endCharacter },
  }
}

/** 把文档位置换算成字符串偏移；越界时钳制。 */
function offsetAt(text, position) {
  const line = Math.max(0, Math.min(Number(position?.line) || 0, text.split('\n').length - 1))
  let offset = 0
  for (let current = 0; current < line; current += 1) {
    const next = text.indexOf('\n', offset)
    if (next === -1) return text.length
    offset = next + 1
  }
  const lineEnd = text.indexOf('\n', offset)
  const limit = lineEnd === -1 ? text.length : lineEnd
  const character = Math.max(0, Number(position?.character) || 0)
  return Math.min(offset + character, limit)
}

/** 对一段文本应用 LSP contentChanges（全量或增量）。 */
export function applyContentChanges(text, contentChanges) {
  let next = text
  for (const change of contentChanges ?? []) {
    if (change.range === undefined) {
      next = String(change.text ?? '')
      continue
    }
    const start = offsetAt(next, change.range.start)
    const end = offsetAt(next, change.range.end)
    next = next.slice(0, start) + String(change.text ?? '') + next.slice(end)
  }
  return next
}

/** 取位置处的标识符与范围；找不到时退回 `fake`。 */
export function wordAt(text, position) {
  const offset = offsetAt(text, position)
  const before = text.slice(0, offset)
  const line = before.split('\n').length - 1
  const lineStart = before.lastIndexOf('\n') + 1
  const lineText = text.slice(lineStart, text.indexOf('\n', lineStart) === -1 ? text.length : text.indexOf('\n', lineStart))
  let start = offset - lineStart
  let end = start
  const isWordChar = char => /[A-Za-z0-9_$]/.test(char)
  while (start > 0 && isWordChar(lineText[start - 1])) start -= 1
  while (end < lineText.length && isWordChar(lineText[end])) end += 1
  if (start === end) {
    const fallback = 'fake'
    return { word: fallback, range: rangeOf(line, 0, line, Math.min(fallback.length, lineText.length)) }
  }
  return { word: lineText.slice(start, end), range: rangeOf(line, start, line, end) }
}

/** 文档内容里是否带某个标记。 */
function hasMarker(doc, marker) {
  return typeof doc?.text === 'string' && doc.text.includes(marker)
}

/** 直接运行时的完整服务器实现。 */
function runFakeLsp() {
  const config = readFakeLspConfig()
  const documents = new Map()
  const pendingRequests = new Map()
  const serverRequests = new Map()
  const diagnosticsTimers = new Map()
  let logFd = null
  let sequence = 0
  let exitLogged = false
  let shutdownRequested = false

  if (config.log !== null) {
    mkdirSync(dirname(config.log), { recursive: true })
    logFd = openSync(config.log, 'a')
  }

  /** 追加一条日志记录；日志写失败不影响协议。 */
  function log(entry) {
    if (logFd === null) return
    sequence += 1
    try {
      writeSync(logFd, `${JSON.stringify({ seq: sequence, at: Date.now(), ...entry })}\n`)
    } catch {
      // 测试收尾时 log 文件可能已被清理；协议行为不受影响。
    }
  }

  /** 记一次退出，且只记一次。 */
  function logExit(code, signal = null) {
    if (exitLogged) return
    exitLogged = true
    log({ event: 'exit', code, signal })
  }

  /** 发一条 LSP 消息并记日志。 */
  function send(message) {
    log({ dir: 'out', message })
    process.stdout.write(encodeLspMessage(message))
  }

  /** 发一个请求的错误响应。 */
  function sendError(id, code, message, data) {
    const error = { code, message }
    if (data !== undefined) error.data = data
    send({ jsonrpc: '2.0', id, error })
  }

  /** 按延迟发成功响应；登记到 pendingRequests 以支持取消。 */
  function respondLater(id, result, delayMs) {
    const key = String(id)
    const timer = setTimeout(() => {
      pendingRequests.delete(key)
      send({ jsonrpc: '2.0', id, result })
    }, delayMs)
    pendingRequests.set(key, { id, timer })
  }

  /** 立即进入崩溃：记日志后以非零码退出，不发送响应。 */
  function crash(reason) {
    log({ event: 'crash', reason })
    logExit(2)
    process.exit(2)
  }

  /** 计算文档的诊断：每个独立的 ERROR 记号一条 error 诊断。 */
  function computeDiagnostics(doc) {
    const diagnostics = []
    const lines = doc.text.split('\n')
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const lineText = lines[lineIndex]
      if (!lineText.includes('ERROR')) continue
      let at = lineText.indexOf('ERROR')
      while (at !== -1) {
        diagnostics.push({
          range: rangeOf(lineIndex, at, lineIndex, at + 'ERROR'.length),
          severity: 1,
          source: 'fake-lsp',
          code: 'FAKE001',
          message: 'Fake diagnostics marker',
        })
        at = lineText.indexOf('ERROR', at + 'ERROR'.length)
      }
    }
    return diagnostics
  }

  /** 按配置延迟发布某个 URI 的全部诊断；未打开文档发空数组。 */
  function publishDiagnostics(uri) {
    const previous = diagnosticsTimers.get(uri)
    if (previous !== undefined) clearTimeout(previous)
    const timer = setTimeout(() => {
      diagnosticsTimers.delete(uri)
      const doc = documents.get(uri)
      if (doc === undefined) {
        send({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: { uri, diagnostics: [] },
        })
        return
      }
      send({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri, version: doc.version, diagnostics: computeDiagnostics(doc) },
      })
    }, config.diagnosticsDelayMs)
    diagnosticsTimers.set(uri, timer)
  }

  /** 取消一个挂起请求：清定时器并回 RequestCancelled。 */
  function cancelRequest(rawId) {
    const key = String(rawId)
    const pending = pendingRequests.get(key)
    if (pending === undefined) {
      log({ event: 'cancel', id: rawId, pending: false })
      return
    }
    clearTimeout(pending.timer)
    pendingRequests.delete(key)
    log({ event: 'cancel', id: rawId, pending: true })
    sendError(rawId, -32800, 'Request cancelled')
  }

  /** 根据方法名和 id 分发请求；不支持的请求统一回 -32601。 */
  function handleRequest(message) {
    const { id, method, params } = message
    if (method === 'shutdown') {
      log({ event: 'shutdown' })
      shutdownRequested = true
      send({ jsonrpc: '2.0', id, result: null })
      return
    }
    if (method === 'initialize') {
      if (config.failInit) {
        const timer = setTimeout(() => {
          pendingRequests.delete(String(id))
          sendError(id, -32603, 'fake initialize failure')
        }, config.initDelayMs)
        pendingRequests.set(String(id), { id, timer })
        return
      }
      const result = {
        capabilities: {
          textDocumentSync: { openClose: true, change: 1, save: { includeText: true } },
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          documentSymbolProvider: true,
        },
        serverInfo: { name: FAKE_LSP_NAME, version: '1.0.0' },
      }
      respondLater(id, result, config.initDelayMs)
      return
    }

    if (method === 'textDocument/hover') {
      const uri = params?.textDocument?.uri
      const doc = documents.get(uri)
      if (hasMarker(doc, '%CRASH_ON_HOVER%')) {
        crash('hover-marker')
      }
      if (doc === undefined || hasMarker(doc, '%NO_HOVER%')) {
        respondLater(id, null, requestDelayFor(method, doc))
        return
      }
      if (hasMarker(doc, '%NO_RESPONSE%')) {
        // 故意不回应：验证 Host 的超时/取消/崩溃处理。
        pendingRequests.set(String(id), { id, timer: setTimeout(() => {}, 1 << 30) })
        return
      }
      const at = wordAt(doc.text, params?.position)
      let contents = { kind: 'markdown', value: `**fake hover** \`${at.word}\` from ${basename(uri ?? '')}` }
      if (hasMarker(doc, '%HOVER_STRING%')) contents = `fake string hover: ${at.word}`
      if (hasMarker(doc, '%HOVER_ARRAY%')) contents = ['fake array hover', { language: 'fake', value: at.word }]
      respondLater(id, { contents, range: at.range }, requestDelayFor(method, doc))
      return
    }

    if (method === 'textDocument/definition') {
      const uri = params?.textDocument?.uri
      const doc = documents.get(uri)
      if (doc === undefined) {
        respondLater(id, null, requestDelayFor(method, doc))
        return
      }
      if (hasMarker(doc, '%NO_DEFINITION%')) {
        respondLater(id, [], requestDelayFor(method, doc))
        return
      }
      if (hasMarker(doc, '%LOCATION_LINK%')) {
        const at = wordAt(doc.text, params?.position)
        respondLater(id, [{
          originSelectionRange: at.range,
          targetUri: uri,
          targetRange: rangeOf(0, 0, 0, 5),
          targetSelectionRange: rangeOf(0, 0, 0, 5),
        }], requestDelayFor(method, doc))
        return
      }
      if (hasMarker(doc, '%MULTI_DEF%')) {
        respondLater(id, [
          { uri, range: rangeOf(0, 0, 0, 5) },
          { uri, range: rangeOf(1, 0, 1, 5) },
        ], requestDelayFor(method, doc))
        return
      }
      respondLater(id, { uri, range: rangeOf(0, 0, 0, 5) }, requestDelayFor(method, doc))
      return
    }

    if (method === 'textDocument/references') {
      const uri = params?.textDocument?.uri
      const doc = documents.get(uri)
      if (doc === undefined) {
        respondLater(id, [], requestDelayFor(method, doc))
        return
      }
      const locations = [{ uri, range: rangeOf(0, 0, 0, 5) }]
      if (params?.context?.includeDeclaration === true) {
        locations.push({ uri, range: rangeOf(0, 6, 0, 11) })
      }
      if (hasMarker(doc, '%MULTI_REF%')) {
        locations.push({ uri, range: rangeOf(1, 0, 1, 5) })
      }
      respondLater(id, locations, requestDelayFor(method, doc))
      return
    }

    if (method === 'textDocument/documentSymbol') {
      const uri = params?.textDocument?.uri
      const doc = documents.get(uri)
      if (doc === undefined) {
        respondLater(id, [], requestDelayFor(method, doc))
        return
      }
      const symbols = [
        {
          name: 'FakeSymbol',
          detail: 'fake detail',
          kind: 12,
          range: rangeOf(0, 0, Math.max(0, doc.text.split('\n').length - 1), 0),
          selectionRange: rangeOf(0, 0, 0, 5),
          children: [{
            name: 'FakeChild',
            kind: 13,
            range: rangeOf(0, 0, 0, 5),
            selectionRange: rangeOf(0, 0, 0, 5),
            children: [],
          }],
        },
      ]
      respondLater(id, symbols, requestDelayFor(method, doc))
      return
    }

    if (method === 'workspace/applyEdit' || method === 'workspace/executeCommand'
      || method === 'textDocument/rename' || method === 'textDocument/formatting'
      || method === 'textDocument/codeAction') {
      log({ event: 'write-attempt', method, id })
    } else {
      log({ event: 'unsupported-request', method, id })
    }
    sendError(id, -32601, `Method not found: ${String(method)}`)
  }

  /** 每次请求的延迟：内容标记优先，其次方法级配置，再其次通用配置。 */
  function requestDelayFor(method, doc) {
    if (hasMarker(doc, '%SLOW_REQUEST%')) return SLOW_REQUEST_MS
    if (method === 'textDocument/hover' && hasMarker(doc, '%SLOW_HOVER%')) return SLOW_REQUEST_MS
    if (method === 'textDocument/definition' && hasMarker(doc, '%SLOW_DEFINITION%')) return SLOW_REQUEST_MS
    if (method === 'textDocument/references' && hasMarker(doc, '%SLOW_REFERENCES%')) return SLOW_REQUEST_MS
    if (method === 'textDocument/hover' && config.hoverDelayMs !== null) return config.hoverDelayMs
    return config.requestDelayMs
  }

  /** 处理通知类消息。 */
  function handleNotification(method, params) {
    if (method === 'exit') {
      log({ event: 'exit-notification', shutdownRequested })
      logExit(shutdownRequested ? 0 : 1)
      process.exit(shutdownRequested ? 0 : 1)
      return
    }
    if (method === 'initialized') {
      log({ event: 'initialized' })
      if (config.serverRequests) {
        const requests = [
          ['workspace/configuration', { items: [{ section: 'fake' }] }, 'fake-config-1'],
          ['client/registerCapability', { registrations: [] }, 'fake-register-1'],
        ]
        for (const [requestMethod, requestParams, requestId] of requests) {
          serverRequests.set(String(requestId), requestMethod)
          send({ jsonrpc: '2.0', id: requestId, method: requestMethod, params: requestParams })
        }
      }
      if (config.askApplyEdit) {
        serverRequests.set('fake-apply-edit-1', 'workspace/applyEdit')
        send({
          jsonrpc: '2.0',
          id: 'fake-apply-edit-1',
          method: 'workspace/applyEdit',
          params: { label: 'fake edit', edit: { changes: {} } },
        })
      }
      return
    }
    if (method === 'textDocument/didOpen') {
      const textDocument = params?.textDocument
      if (textDocument?.uri !== undefined) {
        documents.set(textDocument.uri, {
          text: String(textDocument.text ?? ''),
          version: Number(textDocument.version ?? 0),
          languageId: String(textDocument.languageId ?? ''),
        })
        publishDiagnostics(textDocument.uri)
      }
      return
    }
    if (method === 'textDocument/didChange') {
      const textDocument = params?.textDocument
      const uri = textDocument?.uri
      const doc = uri === undefined ? undefined : documents.get(uri)
      if (doc !== undefined) {
        doc.text = applyContentChanges(doc.text, params?.contentChanges)
        doc.version = Number(textDocument.version ?? doc.version)
        publishDiagnostics(uri)
      }
      return
    }
    if (method === 'textDocument/didClose') {
      const uri = params?.textDocument?.uri
      if (uri !== undefined) {
        documents.delete(uri)
        publishDiagnostics(uri)
      }
      return
    }
    if (method === 'textDocument/didSave') {
      const textDocument = params?.textDocument
      const uri = textDocument?.uri
      const doc = uri === undefined ? undefined : documents.get(uri)
      if (doc !== undefined && typeof params?.text === 'string') {
        doc.text = params.text
        publishDiagnostics(uri)
      }
      return
    }
    // 其余通知（含 $/progress、$/cancelRequest 以外的未知通知）只记日志。
  }

  /** 顶层消息分发。 */
  function handleMessage(message) {
    log({ dir: 'in', message })
    if (message === null || typeof message !== 'object') return
    const method = message.method
    if (typeof method !== 'string') {
      // 响应（对反向请求）：服务端请求发出后，客户端应回一条无 method 的消息。
      if ('id' in message) {
        const key = String(message.id)
        const pendingMethod = serverRequests.get(key)
        if (pendingMethod !== undefined) {
          serverRequests.delete(key)
          log({
            event: 'server-response',
            id: message.id,
            method: pendingMethod,
            ok: !('error' in message),
            result: 'result' in message ? message.result : undefined,
            error: 'error' in message ? message.error : undefined,
          })
        }
      }
      return
    }
    if (method === '$/cancelRequest') {
      cancelRequest(message.params?.id)
      return
    }
    if (config.crashOn !== null && matchesCrash(config.crashOn, method)) {
      crash(`method:${method}`)
    }
    if (message.id === undefined) {
      handleNotification(method, message.params)
      return
    }
    handleRequest(message)
  }

  /** crash-on 支持 "*"、逗号分隔与精确方法名。 */
  function matchesCrash(pattern, method) {
    return pattern.split(',').map(item => item.trim()).some(item => item === '*' || item === method)
  }

  log({ event: 'spawn', pid: process.pid, argv: process.argv.slice(2), config })
  if (config.crashAfterMs > 0) {
    setTimeout(() => {
      log({ event: 'crash-after', ms: config.crashAfterMs })
      crash('crash-after-ms')
    }, config.crashAfterMs)
  }

  const parser = new LspFrameParser(
    message => handleMessage(message),
    error => log({ event: 'frame-error', message: error.message }),
  )
  process.stdin.on('data', chunk => parser.feed(chunk))
  process.stdin.on('error', error => log({ event: 'stdin-error', message: error.message }))
  process.stdin.on('end', () => {
    log({ event: 'stdin-end' })
    logExit(0)
    process.exit(0)
  })
  process.stdout.on('error', () => {})
  process.on('SIGTERM', () => {
    log({ event: 'signal', signal: 'SIGTERM' })
    logExit(143, 'SIGTERM')
    process.exit(143)
  })
  process.on('SIGINT', () => {
    log({ event: 'signal', signal: 'SIGINT' })
    logExit(130, 'SIGINT')
    process.exit(130)
  })
  process.on('exit', code => {
    logExit(code ?? 0)
    if (logFd !== null) {
      try {
        closeSync(logFd)
      } catch {
        // ignore
      }
      logFd = null
    }
  })
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  try {
    runFakeLsp()
  } catch (error) {
    process.stderr.write(`fake-lsp fatal: ${error instanceof Error ? error.stack : String(error)}\n`)
    process.exit(70)
  }
}
