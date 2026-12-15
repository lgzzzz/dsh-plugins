/**
 * 测试用的进程内 workspaceFiles 替身：分页 read、stat、changes 与可控的失败码。
 * read 的行切分语义与 DSH workspaceFiles 一致（末尾 \n 终止最后一行、不产生空行）。
 */
import { isAbsolute, resolve } from 'node:path'

function remoteError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export function createFakeWorkspace(options = {}) {
  const root = options.root ?? '/ws'
  const scopes = new Map(Object.entries(options.scopes ?? { s1: root, s2: root, other: '/ws2' }))
  const files = new Map()
  const watchEntries = new Set()
  let versionCounter = 0
  const state = {
    root,
    scopes,
    files,
    maxLines: options.maxLines ?? 5000,
    maxBytes: options.maxBytes ?? 2 * 1024 * 1024,
    watchUnsupported: options.watchUnsupported === true,
    watchErrorFor: new Map(),
    readErrorFor: new Map(),
    resolvePath(path) {
      return isAbsolute(path) ? resolve(path) : resolve(root, path)
    },
    fileOf(path) {
      return files.get(state.resolvePath(path))
    },
    setFile(path, text, extra = {}) {
      const absolute = state.resolvePath(path)
      const version = extra.version ?? `v${++versionCounter}`
      files.set(absolute, { text, version, ...extra })
      return absolute
    },
    /** 静默改内容，不触发 changes 帧。 */
    silentUpdate(path, text, extra = {}) {
      const absolute = state.resolvePath(path)
      const previous = files.get(absolute)
      const version = extra.version ?? `v${++versionCounter}`
      files.set(absolute, { text, version, ...extra })
      return { absolute, version, previous }
    },
    /** 改内容并发出 change 帧。 */
    update(path, text, extra = {}) {
      const result = state.setFile(path, text, extra)
      const file = files.get(result)
      state.emitChange(result, { version: file.version })
      return file.version
    },
    remove(path) {
      const absolute = state.resolvePath(path)
      const previous = files.get(absolute)
      files.delete(absolute)
      state.emitChange(absolute, { absent: true })
      return previous
    },
    emitChange(path, change) {
      const absolute = state.resolvePath(path)
      for (const entry of watchEntries) {
        if (entry.target === absolute) entry.push({ kind: 'change', change: { absolutePath: absolute, ...change } })
      }
    },
    failWatch(error) {
      for (const entry of watchEntries) entry.fail(error)
    },
  }

  const workspaceFiles = {
    async scopeOf(sessionId) {
      const workspaceRoot = scopes.get(sessionId)
      return workspaceRoot === undefined ? undefined : { sessionId, workspaceRoot }
    },
    async read(scope, path, range, signal) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      const target = state.resolvePath(path)
      if (state.readErrorFor.has(target)) throw state.readErrorFor.get(target)
      const file = files.get(target)
      if (file === undefined) throw remoteError('workspace-file/not-found', `no entry at "${path}"`)
      if (file.errorCode !== undefined) throw remoteError(file.errorCode, file.errorMessage ?? file.errorCode)
      const text = file.text
      let lines
      if (text.length === 0) lines = []
      else if (text.endsWith('\n')) lines = text.slice(0, -1).split('\n')
      else lines = text.split('\n')
      const offset = range?.offset ?? 1
      const limit = range?.limit ?? state.maxLines
      if (!Number.isSafeInteger(offset) || offset < 1) throw remoteError('gateway/bad-request', 'invalid offset')
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > state.maxLines) {
        throw remoteError('gateway/bad-request', `limit must be at most ${state.maxLines}`)
      }
      const pageLines = lines.slice(offset - 1, offset - 1 + limit)
      const pageText = pageLines.join('\n')
      if (Buffer.byteLength(pageText, 'utf8') > state.maxBytes) {
        throw remoteError('workspace-file/too-large', `lines ${offset}-${offset + limit - 1} exceed cap`)
      }
      const eof = offset - 1 + pageLines.length >= lines.length
      return {
        absolutePath: target,
        version: file.version,
        ...(file.bytes === undefined ? { bytes: Buffer.byteLength(text, 'utf8') } : { bytes: file.bytes }),
        offset,
        text: pageText,
        lines: pageLines.length,
        eof,
      }
    },
    async stat(scope, path, signal) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      const target = state.resolvePath(path)
      const file = files.get(target)
      if (file === undefined) throw remoteError('workspace-file/not-found', `no entry at "${path}"`)
      return {
        absolutePath: target,
        version: file.version,
        bytes: Buffer.byteLength(file.text, 'utf8'),
      }
    },
    async *changes(scope, path, signal) {
      await Promise.resolve()
      if (signal?.aborted) return
      if (state.watchUnsupported || state.watchErrorFor.has(path)) {
        throw state.watchErrorFor.get(path) ?? remoteError('workspace-file/watch-unsupported', 'watch unsupported')
      }
      const target = state.resolvePath(path)
      const queue = []
      let wake
      let failed
      let closed = false
      const onAbort = () => {
        closed = true
        wake?.()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      const entry = {
        target,
        push(frame) {
          queue.push(frame)
          wake?.()
        },
        fail(error) {
          failed = error
          wake?.()
        },
      }
      watchEntries.add(entry)
      try {
        yield { kind: 'ready' }
        while (!signal?.aborted && !closed) {
          if (failed !== undefined) throw failed
          if (queue.length > 0) {
            yield queue.shift()
            continue
          }
          await new Promise((resolveWait) => { wake = resolveWait })
          wake = undefined
        }
      } finally {
        watchEntries.delete(entry)
        signal?.removeEventListener('abort', onAbort)
      }
    },
  }

  return { ...state, workspaceFiles, watchEntries }
}
