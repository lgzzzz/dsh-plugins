/**
 * verifier 自己的本地子进程适配器，实现 Host 所用的 `SubprocessLike` 子集
 * （DSH `SubprocessSpawnSpec`/`SubprocessHandle` 语义）。
 *
 * 仅用于 Host 级端到端测试：进程组管理简化为直接 child.kill，stderr 收集为
 * 有界尾部；不替代 DSH 的 subprocess 服务，也不写工作区。
 */
import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

/** stderr collect 模式的有界尾部读取器。 */
class CollectedTail {
  constructor(maxBytes) {
    this.maxBytes = Math.max(1, maxBytes)
    this.tail = Buffer.alloc(0)
    this.totalBytes = 0
  }

  /** 追加一段输出，只保留尾部 maxBytes。 */
  push(chunk) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    this.totalBytes += buffer.length
    this.tail = this.tail.length === 0 ? buffer : Buffer.concat([this.tail, buffer])
    if (this.tail.length > this.maxBytes) {
      this.tail = this.tail.subarray(this.tail.length - this.maxBytes)
    }
  }

  /** 与 DSH SubprocessOutputReader 形状一致：readFrom(0) 返回当前尾部。 */
  readFrom(offset = 0) {
    return {
      text: offset === 0 ? this.tail.toString('utf8') : '',
      nextOffset: this.totalBytes,
      lossy: this.totalBytes > this.tail.length,
    }
  }
}

/** 构造子进程环境：去掉 DSH_* 与敏感凭据名，再叠加显式覆盖。 */
function childEnvironment(baseEnv, overrides) {
  const env = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value !== 'string') continue
    if (key.startsWith('DSH_')) continue
    if (/(?:API_?KEY|TOKEN|SECRET|PASSWORD)$/i.test(key)) continue
    env[key] = value
  }
  if (overrides !== undefined && overrides !== null) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key]
      else if (typeof value === 'string') env[key] = value
    }
  }
  return env
}

/** 复制 DSH 的 abort 错误形状。 */
function abortError() {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' })
}

/** 本地子进程实现（测试用）。 */
export class LocalSubprocess {
  constructor(options = {}) {
    this.baseEnv = options.baseEnv ?? process.env
    this.killGraceMs = options.killGraceMs ?? 1000
    this.handles = new Set()
    this.children = new Map()
    this.spawnLog = []
    this.spawnedCount = 0
  }

  /** 当前仍存活（未退出）的受管子进程数。 */
  liveCount() {
    return this.handles.size
  }

  /** 解析 PATH 或绝对路径上的可执行文件。 */
  async resolveExecutable(command, env, signal) {
    if (signal?.aborted) throw abortError()
    const pathValue = typeof env?.PATH === 'string' ? env.PATH : (this.baseEnv.PATH ?? '')
    const candidates = []
    if (isAbsolute(command)) {
      candidates.push(command)
    } else if (command.includes('/') || command.includes('\\')) {
      const error = new Error(`relative executable path is not supported: ${command}`)
      error.code = 'EINVAL'
      throw error
    } else {
      for (const directory of pathValue.split(delimiter)) {
        if (directory !== '') candidates.push(join(directory, command))
      }
    }
    for (const candidate of candidates) {
      try {
        const info = statSync(candidate)
        if (!info.isFile()) continue
        accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // 继续试下一个候选。
      }
    }
    const error = new Error(`executable not found: ${command} (searched ${candidates.length} path entries)`)
    error.code = 'ENOENT'
    throw error
  }

  /** 按 DSH 语义启动一个子进程并返回 handle。 */
  spawn(spec) {
    if (!Array.isArray(spec?.argv) || spec.argv.length === 0) {
      throw new Error('spawn spec.argv must be a non-empty array')
    }
    if (typeof spec.cwd !== 'string' || spec.cwd === '') {
      throw new Error('spawn spec.cwd is required')
    }
    if (spec.signal?.aborted) throw abortError()
    const [program, ...args] = spec.argv
    const env = childEnvironment(this.baseEnv, spec.env)
    const child = spawn(program, args, {
      cwd: spec.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.spawnedCount += 1
    this.spawnLog.push({ program, args: [...args], cwd: spec.cwd, at: Date.now() })

    const stderrCollect = typeof spec.stdio?.stderr === 'object' && spec.stdio.stderr !== null
      ? spec.stdio.stderr
      : undefined
    const stderrReader = stderrCollect === undefined ? undefined : new CollectedTail(stderrCollect.maxBytes ?? 64 * 1024)
    if (stderrReader !== undefined) {
      child.stderr?.on('data', chunk => stderrReader.push(chunk))
    }
    // 始终消费 stderr，避免管道写满阻塞子进程。
    child.stderr?.on('data', () => {})
    child.stdin?.on('error', () => {})
    child.stdout?.on('error', () => {})
    child.stderr?.on('error', () => {})

    const handleRef = { handle: undefined, child, exited: false, killTimer: undefined }
    let markSettled
    const done = new Promise((resolve, reject) => {
      let settled = false
      markSettled = () => {
        if (settled) return false
        settled = true
        handleRef.exited = true
        this.handles.delete(handleRef)
        this.children.delete(handleRef)
        if (handleRef.killTimer !== undefined) {
          clearTimeout(handleRef.killTimer)
          handleRef.killTimer = undefined
        }
        return true
      }
      child.once('error', error => {
        if (!markSettled()) return
        reject(error)
      })
      child.once('close', (code, signal) => {
        if (!markSettled()) return
        resolve({ exitCode: code, signal })
      })
    })
    // Host 会等待 done，但测试出错时也可能没人等；避免未处理拒绝。
    done.catch(() => {})

    const terminate = () => {
      if (handleRef.exited) return
      try {
        child.kill('SIGTERM')
      } catch {
        // 已退出。
      }
      if (handleRef.killTimer === undefined) {
        const grace = Math.max(100, Math.min(spec.graceMs ?? this.killGraceMs, 5000))
        handleRef.killTimer = setTimeout(() => {
          handleRef.killTimer = undefined
          if (handleRef.exited) return
          try {
            child.kill('SIGKILL')
          } catch {
            // 已退出。
          }
        }, grace)
        handleRef.killTimer.unref?.()
      }
    }

    const onAbort = () => terminate()
    if (spec.signal !== undefined) {
      if (spec.signal.aborted) terminate()
      else spec.signal.addEventListener('abort', onAbort, { once: true })
      done.finally(() => spec.signal.removeEventListener('abort', onAbort)).catch(() => {})
    }

    const handle = {
      stdin: spec.stdio?.stdin === 'pipe' ? child.stdin : undefined,
      stdout: spec.stdio?.stdout === 'pipe' ? child.stdout : undefined,
      stderr: spec.stdio?.stderr === 'pipe' ? child.stderr : undefined,
      control: undefined,
      collected: {
        ...(stderrReader === undefined ? {} : { stderr: stderrReader }),
      },
      done,
      terminate,
      async waitForExit(signal) {
        const settled = done.then(() => true, () => true)
        if (signal === undefined) return settled
        if (signal.aborted) return false
        return new Promise(resolve => {
          const onAbortSignal = () => resolve(false)
          signal.addEventListener('abort', onAbortSignal, { once: true })
          settled.then(value => {
            signal.removeEventListener('abort', onAbortSignal)
            resolve(value)
          })
        })
      },
    }
    handleRef.handle = handle
    this.handles.add(handleRef)
    this.children.set(handleRef, child)
    return handle
  }

  /** 测试收尾兜底：强杀仍存活的子进程并等待进程退出。 */
  async killAll() {
    const entries = [...this.handles]
    for (const entry of entries) {
      try {
        if (!entry.exited) entry.child.kill('SIGKILL')
      } catch {
        // 已退出。
      }
    }
    await Promise.all(entries.map(entry => {
      const handle = entry.handle
      if (handle === undefined) return Promise.resolve()
      return handle.waitForExit(AbortSignal.timeout(1000)).catch(() => false)
    }))
  }
}

/** 创建本地子进程适配器。 */
export function createLocalSubprocess(options) {
  return new LocalSubprocess(options)
}
