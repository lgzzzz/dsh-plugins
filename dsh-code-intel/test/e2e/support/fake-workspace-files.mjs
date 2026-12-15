/**
 * verifier 自己的假 workspaceFiles 服务（Host 端到端用）。
 *
 * 只服务测试显式登记的会话作用域（sessionId → 工作区根），文件访问用本地
 * 文件系统读取并模拟 DSH 的 read/stat/changes 语义：
 *   - read 返回 `{offset, text, lines, eof, version, bytes, absolutePath}`，
 *     行按 `\n` 切分、末尾 `\n` 不算新空行；错误带 `workspace-file/*` code；
 *   - stat 返回 `{absolutePath, version, bytes}`，version 是内容哈希；
 *   - changes 是 async generator：先 `{kind:'ready'}`，之后按 100ms 轮询
 *     磁盘，文件内容/存在性变化时发 `{kind:'change', change:{absolutePath, version}|{absolutePath, absent:true}}`。
 *     可设 `failWatch: true` 抛 `workspace-file/watch-unsupported` 触发 Host 轮询降级。
 *
 * 本模块只在 /private/tmp 返回作用域根；不实现 list/search，也不做任何写入。
 */
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

/** 构造带 DSH workspace-file code 的失败。 */
export function workspaceError(code, message) {
  const error = new Error(message)
  error.name = 'RemoteError'
  error.code = code
  return error
}

/** TextDecoder 不支持 edges 的 fatal 读取；用 Buffer 校验 UTF-8。 */
function decodeUtf8Strict(buffer, displayPath) {
  if (buffer.includes(0)) throw workspaceError('workspace-file/not-text', `file contains NUL bytes: ${displayPath}`)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    throw workspaceError('workspace-file/not-text', `file is not valid UTF-8 text: ${displayPath}`)
  }
}

/** 带 content hash 的版本标记。 */
function versionOf(buffer) {
  return `${buffer.length}-${createHash('sha256').update(buffer).digest('hex').slice(0, 24)}`
}

/** 按 DSH 的行语义切分：末尾换行不产生额外空行；空文件没有行。 */
function splitFileLines(text) {
  if (text === '') return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

function abortError() {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
}

/** 可被 AbortSignal 打断的等待。 */
function delayAbortable(ms, signal) {
  return new Promise(resolvePromise => {
    if (signal?.aborted) {
      resolvePromise()
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 生成同会话文件地址（与 Host/DSH 的 `dsh-resource://file/session/<id>/<path>` 对应）。
 * @param sessionId - 会话 id
 * @param path - 工作区相对路径
 */
export function sessionFileAddress(sessionId, path) {
  const normalized = String(path).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')
  const encode = segment => encodeURIComponent(segment).replace(/%3A/gi, ':')
  return `dsh-resource://file/session/${encode(sessionId)}/${normalized.split('/').map(encode).join('/')}`
}

/**
 * 创建假 workspaceFiles。
 * @param {object} options
 * @param {Record<string,string>} options.scopes 会话 id → 工作区根（必须存在）
 * @param {number} [options.watchIntervalMs] changes 轮询间隔，默认 100ms
 * @param {boolean} [options.failWatch] changes 直接抛 watch-unsupported
 */
export function createFakeWorkspaceFiles(options = {}) {
  const scopes = new Map()
  for (const [sessionId, root] of Object.entries(options.scopes ?? {})) {
    scopes.set(sessionId, resolve(root))
  }
  const watchIntervalMs = options.watchIntervalMs ?? 100
  const failWatch = options.failWatch === true
  const calls = []

  const scopeFor = scope => {
    if (scope === null || typeof scope !== 'object' || typeof scope.workspaceRoot !== 'string') {
      throw workspaceError('gateway/bad-request', 'missing workspace file scope')
    }
    return resolve(scope.workspaceRoot)
  }

  /** 把工作区相对/绝对路径解析成真实绝对路径，并检查包含关系。 */
  const resolveTarget = (scope, path) => {
    if (typeof path !== 'string' || path.length === 0) {
      throw workspaceError('gateway/bad-request', 'path must be a non-empty string')
    }
    if (path.includes('\0')) throw workspaceError('gateway/bad-request', 'path contains NUL')
    const root = scopeFor(scope)
    const candidate = isAbsolute(path) ? resolve(path) : resolve(root, path)
    let rootReal = root
    try {
      rootReal = realpathSync(root)
    } catch {
      // 根不存在时仍用词法根；后续会报 not-found。
    }
    let real = candidate
    try {
      real = realpathSync(candidate)
    } catch {
      // 目标可能尚不存在；词法检查后由具体操作报 not-found。
    }
    const rel = relative(rootReal, real)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw workspaceError('workspace-file/outside-workspace', `path resolves outside workspace: ${path}`)
    }
    return { absolutePath: real, root: rootReal }
  }

  /** 读取存在目标的缓冲区；缺失/非常规文件抛对应错误。 */
  const readExisting = (scope, path) => {
    const { absolutePath } = resolveTarget(scope, path)
    let info
    try {
      info = statSync(absolutePath)
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        throw workspaceError('workspace-file/not-found', `file not found: ${path}`)
      }
      throw error
    }
    if (!info.isFile()) {
      throw workspaceError('workspace-file/not-regular-file', `not a regular file: ${path}`)
    }
    let buffer
    try {
      buffer = readFileSync(absolutePath)
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        throw workspaceError('workspace-file/not-found', `file not found: ${path}`)
      }
      throw error
    }
    return { absolutePath, buffer, info }
  }

  return {
    /** 测试可观测：记录每次调用的方法、路径、时间。 */
    calls,

    async scopeOf(sessionId, signal) {
      if (signal?.aborted) throw abortError()
      calls.push({ method: 'scopeOf', sessionId, at: Date.now() })
      const root = scopes.get(String(sessionId))
      return root === undefined ? undefined : { sessionId, workspaceRoot: root }
    },

    async stat(scope, path, signal) {
      if (signal?.aborted) throw abortError()
      calls.push({ method: 'stat', path, at: Date.now() })
      const { absolutePath, buffer } = readExisting(scope, path)
      return { absolutePath, version: versionOf(buffer), bytes: buffer.length }
    },

    async read(scope, path, range = {}, signal) {
      if (signal?.aborted) throw abortError()
      calls.push({ method: 'read', path, offset: range.offset ?? 1, limit: range.limit, at: Date.now() })
      const offset = range.offset ?? 1
      const limit = range.limit ?? 400
      if (!Number.isSafeInteger(offset) || offset < 1) throw workspaceError('gateway/bad-request', `invalid offset ${String(range.offset)}`)
      if (!Number.isSafeInteger(limit) || limit < 1) throw workspaceError('gateway/bad-request', `invalid limit ${String(range.limit)}`)
      const { absolutePath, buffer, info } = readExisting(scope, path)
      const fullText = decodeUtf8Strict(buffer, path)
      const allLines = splitFileLines(fullText)
      const pageLines = allLines.slice(offset - 1, offset - 1 + limit)
      const eof = offset - 1 + pageLines.length >= allLines.length
      return {
        absolutePath,
        version: versionOf(buffer),
        bytes: buffer.length,
        offset,
        text: pageLines.join('\n'),
        lines: pageLines.length,
        eof,
      }
    },

    async readBytes(scope, path, options = {}, signal) {
      if (signal?.aborted) throw abortError()
      calls.push({ method: 'readBytes', path, at: Date.now() })
      const base = options.baseFile === undefined
        ? path
        : resolve(dirname(resolve(scope.workspaceRoot, options.baseFile)), path)
      const { absolutePath, buffer } = readExisting(scope, base)
      const offset = options.range?.offset ?? 0
      const length = options.range?.length ?? buffer.length
      if (!Number.isSafeInteger(offset) || offset < 0) throw workspaceError('gateway/bad-request', 'invalid byte offset')
      if (!Number.isSafeInteger(length) || length < 0) throw workspaceError('gateway/bad-request', 'invalid byte length')
      const data = buffer.subarray(offset, offset + length)
      return {
        absolutePath,
        version: versionOf(buffer),
        bytes: buffer.length,
        offset,
        data,
        eof: offset + data.length >= buffer.length,
      }
    },

    changes(scope, path, signal) {
      return (async function* watch() {
        calls.push({ method: 'changes', path, at: Date.now() })
        if (failWatch) throw workspaceError('workspace-file/watch-unsupported', `watching is unavailable: ${path}`)
        if (signal?.aborted) return
        yield { kind: 'ready' }
        const { absolutePath } = resolveTarget(scope, path)
        const current = () => {
          try {
            const info = lstatSync(absolutePath)
            if (!info.isFile()) return { absent: true }
            const buffer = readFileSync(absolutePath)
            return { version: versionOf(buffer) }
          } catch (error) {
            if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { absent: true }
            return { absent: true }
          }
        }
        let last = current()
        while (!signal?.aborted) {
          await delayAbortable(watchIntervalMs, signal)
          if (signal?.aborted) return
          const next = current()
          if ('absent' in next) {
            if (!('absent' in last)) {
              last = next
              yield { kind: 'change', change: { absolutePath, absent: true } }
            }
            continue
          }
          if ('absent' in last || next.version !== last.version) {
            last = next
            yield { kind: 'change', change: { absolutePath, version: next.version } }
          }
        }
      })()
    },
  }
}
