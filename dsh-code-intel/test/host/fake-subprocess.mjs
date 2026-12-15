/**
 * 测试用的 subprocess 替身：真的用 node:child_process 启动假 LSP，
 * 并实现 Host 用到的 resolveExecutable / spawn + pipe/collect/terminate 契约。
 */
import { spawn as spawnChild } from 'node:child_process'
import { accessSync, constants, existsSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

export function createFakeSubprocess(options = {}) {
  const spawned = []
  const resolveCalls = []
  const executables = options.executables ?? new Map()
  const failing = options.failing ?? new Map()

  return {
    spawned,
    resolveCalls,
    async resolveExecutable(command, env, signal) {
      resolveCalls.push({ command, env })
      if (signal?.aborted) throw new Error('aborted')
      if (typeof options.resolveExecutable === 'function') {
        return await options.resolveExecutable(command, env, signal)
      }
      if (executables.has(command)) {
        const value = executables.get(command)
        if (value instanceof Error) throw value
        return value
      }
      if (failing.has(command)) throw failing.get(command)
      if (isAbsolute(command)) {
        try {
          accessSync(command, constants.X_OK)
          return command
        } catch {
          throw new Error(`not an executable file: ${command}`)
        }
      }
      const searchPath = env?.PATH ?? process.env.PATH ?? ''
      for (const directory of searchPath.split(delimiter)) {
        if (directory.length === 0) continue
        const candidate = join(directory, command)
        try {
          accessSync(candidate, constants.X_OK)
          return candidate
        } catch {
          // 继续下一个 PATH 目录。
        }
      }
      throw new Error(`not found on PATH: ${command}`)
    },
    spawn(spec) {
      if (options.spawnError !== undefined) throw options.spawnError
      const record = {
        spec,
        child: undefined,
        exited: false,
        exitCode: undefined,
        signal: undefined,
      }
      spawned.push(record)
      const child = spawnChild(spec.argv[0], spec.argv.slice(1), {
        // 假 workspace 的根是虚拟路径；测试只验证 Host 传了 cwd，不要求磁盘上存在。
        cwd: existsSync(spec.cwd) ? spec.cwd : process.cwd(),
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      record.child = child
      const stderrChunks = []
      child.stderr.on('data', chunk => { stderrChunks.push(Buffer.from(chunk)) })
      const collected = {
        stderr: {
          readFrom(offset = 0) {
            const buffer = Buffer.concat(stderrChunks)
            const from = Number.isInteger(offset) && offset >= 0 ? offset : 0
            return {
              text: buffer.subarray(from).toString('utf8'),
              nextOffset: buffer.length,
              lossy: false,
            }
          },
        },
      }
      const done = new Promise((resolve, reject) => {
        child.once('error', (error) => {
          record.exited = true
          reject(error)
        })
        child.once('close', (exitCode, signal) => {
          record.exited = true
          record.exitCode = exitCode
          record.signal = signal
          resolve({ exitCode, signal })
        })
      })
      // Host 自己处理 done 的拒绝；测试进程不能被未处理拒绝打崩。
      done.catch(() => {})
      let killTimer
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: undefined,
        control: undefined,
        collected,
        done,
        terminate() {
          if (record.exited) return
          try { child.kill('SIGTERM') } catch { /* 已退出 */ }
          killTimer = setTimeout(() => {
            if (!record.exited) {
              try { child.kill('SIGKILL') } catch { /* 已退出 */ }
            }
          }, spec.graceMs)
          killTimer.unref?.()
        },
        async waitForExit(signal) {
          if (record.exited) {
            if (killTimer !== undefined) clearTimeout(killTimer)
            return true
          }
          if (signal?.aborted === true) return false
          return await new Promise((resolveWait) => {
            let settled = false
            const finish = (value) => {
              if (settled) return
              settled = true
              if (killTimer !== undefined) clearTimeout(killTimer)
              signal?.removeEventListener('abort', onAbort)
              resolveWait(value)
            }
            const onAbort = () => finish(false)
            signal?.addEventListener('abort', onAbort, { once: true })
            done.then(() => finish(true), () => finish(true))
            if (record.exited) finish(true)
          })
        },
      }
    },
  }
}
