/**
 * verifier 自己的最小 LSP stdio 客户端，供夹具自检与未来进程内 Host harness 使用。
 *
 * 不复用 Host 的编帧代码；与 fake-lsp 各自实现 Content-Length 帧，便于互相校验。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

/** 把 JSON-RPC 消息编码为 LSP stdio 帧。 */
export function encodeLspMessage(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8')
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'),
    body,
  ])
}

/** 解析 LSP 帧的增量读取器。 */
export class LspFramer {
  /** @param {(message: any) => void} onMessage */
  constructor(onMessage) {
    this.onMessage = onMessage
    this.buffer = Buffer.alloc(0)
  }

  /** @param {Buffer|Uint8Array|string} chunk */
  feed(chunk) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.buffer = this.buffer.length === 0 ? part : Buffer.concat([this.buffer, part])
    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n')
      if (headerEnd === -1) return
      const header = this.buffer.subarray(0, headerEnd).toString('ascii')
      const match = /(?:^|\r\n)content-length:\s*(\d+)/i.exec(header)
      if (match === null) {
        this.buffer = this.buffer.subarray(headerEnd + 4)
        continue
      }
      const length = Number(match[1])
      const bodyStart = headerEnd + 4
      if (this.buffer.length < bodyStart + length) return
      const body = this.buffer.subarray(bodyStart, bodyStart + length).toString('utf8')
      this.buffer = this.buffer.subarray(bodyStart + length)
      this.onMessage(JSON.parse(body))
    }
  }
}

/** 轮询等待条件成立；超时抛错并带上最后观察值。 */
export async function waitFor(predicate, options = {}) {
  const { timeoutMs = 3000, intervalMs = 20, label = 'condition' } = options
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() <= deadline) {
    last = await predicate()
    if (last) return last
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw new Error(`timed out waiting for ${label} after ${timeoutMs}ms; last=${JSON.stringify(last)}`)
}

/** 读取 fake-lsp 的 JSONL 日志；写到一半的尾行会被忽略。 */
export function readJsonlLog(path) {
  if (!existsSync(path)) return []
  const records = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.trim() === '') continue
    try {
      records.push(JSON.parse(line))
    } catch {
      // 文件正在写入时可能读到半个尾行；忽略它，等待后续轮询。
    }
  }
  return records
}

/** 错误的 JSON-RPC 失败对象：保留 code 与 data。 */
export class LspResponseError extends Error {
  constructor(message, code, data) {
    super(message)
    this.name = 'LspResponseError'
    this.code = code
    this.data = data
  }
}

/** 一个 stdio LSP 客户端。 */
export class LspStdioClient {
  /**
   * @param {object} options
   * @param {string} options.command
   * @param {string[]} [options.args]
   * @param {Record<string,string>} [options.env]
   * @param {string} [options.cwd]
   * @param {(method: string, params: any) => any} [options.onServerRequest]
   */
  constructor(options) {
    this.options = options
    this.pending = new Map()
    this.notifications = []
    this.serverRequests = []
    this.nextId = 1
    this.stderr = ''
    this.exited = false
    this.exitInfo = null
    this.onServerRequest = options.onServerRequest ?? (() => null)
    this.child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.framer = new LspFramer(message => this.#handleMessage(message))
    this.child.stdout.on('data', chunk => this.framer.feed(chunk))
    this.child.stderr.on('data', chunk => {
      this.stderr += String(chunk)
    })
    this.child.stdin.on('error', () => {})
    this.exitPromise = new Promise(resolve => {
      this.child.once('exit', (code, signal) => {
        this.exited = true
        this.exitInfo = { code, signal }
        for (const [id, pending] of this.pending) {
          clearTimeout(pending.timer)
          pending.reject(Object.assign(new Error(`fake LSP exited before response for id ${id}`), {
            code: 'SERVER_EXIT',
            exit: this.exitInfo,
          }))
        }
        this.pending.clear()
        resolve(this.exitInfo)
      })
    })
  }

  /** 处理收到的一条消息。 */
  #handleMessage(message) {
    if (message === null || typeof message !== 'object') return
    if (typeof message.method === 'string') {
      if ('id' in message) {
        this.serverRequests.push({ method: message.method, id: message.id, params: message.params })
        try {
          const result = this.onServerRequest(message.method, message.params)
          this.#send({ jsonrpc: '2.0', id: message.id, result: result ?? null })
        } catch (error) {
          this.#send({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
          })
        }
      } else {
        this.notifications.push({ method: message.method, params: message.params, at: Date.now() })
      }
      return
    }
    const pending = this.pending.get(message.id)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    this.pending.delete(message.id)
    if (message.error !== undefined) {
      pending.reject(new LspResponseError(
        String(message.error.message ?? 'LSP error'),
        message.error.code,
        message.error.data,
      ))
    } else {
      pending.resolve(message.result)
    }
  }

  /** 写一条帧到子进程 stdin。 */
  #send(message) {
    if (this.exited || this.child.stdin.destroyed) {
      throw Object.assign(new Error('cannot write to exited fake LSP'), { code: 'SERVER_EXIT' })
    }
    this.child.stdin.write(encodeLspMessage(message))
  }

  /** 发请求并返回可取消的 { id, promise }。 */
  startRequest(method, params, options = {}) {
    const id = `client-${this.nextId}`
    this.nextId += 1
    const promise = new Promise((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? 5000
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(Object.assign(new Error(`timed out waiting for ${method} (${id})`), { code: 'TIMEOUT' }))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.#send({ jsonrpc: '2.0', id, method, params })
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(error)
      }
    })
    return { id, promise }
  }

  /** 发请求并等待结果。 */
  request(method, params, options = {}) {
    return this.startRequest(method, params, options).promise
  }

  /** 发通知。 */
  notify(method, params) {
    this.#send({ jsonrpc: '2.0', method, params })
  }

  /** 取消一个请求。 */
  cancel(id) {
    this.#send({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } })
  }

  /** 等待进程退出。 */
  async waitForExit(timeoutMs = 3000) {
    if (this.exited) return this.exitInfo
    return Promise.race([
      this.exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for fake LSP exit')), timeoutMs)),
    ])
  }

  /** 发 SIGTERM/SIGKILL。 */
  kill(signal = 'SIGKILL') {
    if (!this.exited) this.child.kill(signal)
  }

  /** 正常关闭：shutdown → exit；失败则强杀。 */
  async close() {
    if (this.exited) return
    try {
      await this.request('shutdown', null, { timeoutMs: 1000 })
      this.notify('exit', null)
      await this.waitForExit(1000)
    } catch {
      this.kill('SIGKILL')
      await this.waitForExit(1000).catch(() => {})
    }
  }
}
