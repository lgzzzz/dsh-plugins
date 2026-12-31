/**
 * 本机 SSH 探测与关机执行：用 spawn(ssh, args, { shell: false })，参数数组，不拼接本地 shell。
 *
 * - 采集探测（probe）：单台一次 SSH 调用，脚本通过 stdin 交给远端 `sh -s`；
 *   BatchMode=yes、ConnectTimeout、StrictHostKeyChecking=accept-new、LogLevel=ERROR。
 * - 关机（shutdown）：单台一次 SSH 调用，远端执行 `sudo -n shutdown -h now`（无交互、免密 sudo）。
 * - 单台超时由 JS 定时器强制结束（SIGKILL）并报“连接超时”；abort/abortAll 同样结束子进程。
 * - 失败原因映射为简短可读文案，不把 stderr 原文暴露给接口调用方。
 */

import { spawn } from 'node:child_process'
import { PROBE_SCRIPT } from './probe-script.js'
import { parseTelemetry } from './telemetry.js'

export const DEFAULT_SSH_BINARY = 'ssh'
/** 单次采集允许的最大标准输出字节数（防止异常输出占满内存）。 */
export const MAX_PROBE_OUTPUT_BYTES = 4 * 1024 * 1024
/** 关机时远端执行的命令参数（ssh 会把它们拼成远端命令 `sudo -n shutdown -h now`）。 */
export const SHUTDOWN_COMMAND_ARGS = Object.freeze(['sudo', '-n', 'shutdown', '-h', 'now'])

function baseSshArgs(host, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 6000
  const connectTimeoutSec = Math.max(1, Math.ceil(timeoutMs / 1000))
  return [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=' + connectTimeoutSec,
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'LogLevel=ERROR',
    '-p', String(host.port ?? 22),
    '-l', host.user,
    host.address,
  ]
}

/**
 * 构造采集探测的 ssh 参数数组（末尾为远端 `sh -s`，脚本走 stdin）。
 * @param {{ address: string, user: string, port?: number }} host
 * @param {{ timeoutMs?: number }} [options] - timeoutMs 用来设置 ConnectTimeout。
 * @returns {string[]}
 */
export function buildSshArgs(host, options = {}) {
  return [...baseSshArgs(host, options), 'sh', '-s']
}

/**
 * 构造关机命令的 ssh 参数数组（末尾为 `sudo -n shutdown -h now`）。
 * @param {{ address: string, user: string, port?: number }} host
 * @param {{ timeoutMs?: number }} [options]
 * @returns {string[]}
 */
export function buildShutdownArgs(host, options = {}) {
  return [...baseSshArgs(host, options), ...SHUTDOWN_COMMAND_ARGS]
}

function transportFailureReason(stderr) {
  const text = String(stderr ?? '')
  if (/Connection timed out|Operation timed out|timed out/i.test(text)) return '连接超时'
  if (/Connection refused/i.test(text)) return '连接被拒绝'
  if (/No route to host|Network is unreachable/i.test(text)) return '网络不可达'
  if (/Could not resolve hostname|Name or service not known|Temporary failure in name resolution/i.test(text)) return '无法解析主机名'
  if (/Permission denied|Authentication failed/i.test(text)) return 'SSH 认证失败'
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No matching host key type/i.test(text)) return '主机密钥校验失败'
  if (/Connection closed|Connection reset|Broken pipe|kex_exchange_identification|Connection to .* closed/i.test(text)) return '连接中断'
  return null
}

/**
 * 把采集探测的 ssh 非零退出归类为简短可读原因。
 * @param {number | null} code - 退出码。
 * @param {string | null} signal - 终止信号。
 * @param {string} stderr - stderr 文本（仅用于内部分类，不直接外泄）。
 * @returns {string}
 */
export function describeSshFailure(code, signal, stderr) {
  const transport = transportFailureReason(stderr)
  if (transport !== null) return transport
  if (code === 127) return '远端采集命令不可用'
  if (signal) return '采集连接中断'
  return 'SSH 连接失败（退出码 ' + String(code) + '）'
}

/**
 * 把关机 ssh 的失败归类为简短可读原因（含免密 sudo 不可用等）。
 * @param {number | null} code
 * @param {string | null} signal
 * @param {string} stderr
 * @returns {string}
 */
export function describeShutdownFailure(code, signal, stderr) {
  const text = String(stderr ?? '')
  if (/a password is required|a terminal is required|no tty present|sudo:.*password/i.test(text)) return '免密 sudo 不可用'
  if (/not in the sudoers file|not allowed to execute|is not allowed to run/i.test(text)) return '没有 sudo 权限'
  if (/command not found|shutdown: not found/i.test(text)) return '远端关机命令不可用'
  const transport = transportFailureReason(text)
  if (transport !== null) return transport
  if (code === 127) return '远端关机命令不可用'
  if (signal) return '关机连接中断'
  if (code === 255) return 'SSH 连接失败（退出码 255）'
  return '关机命令失败（退出码 ' + String(code) + '）'
}

/**
 * 创建 SSH 探测器与关机执行器。
 * @param {object} [options]
 * @param {typeof spawn} [options.spawnImpl] - 测试注入的 spawn 替身。
 * @param {number} [options.timeoutMs] - 单台超时（毫秒），探测与关机共用。
 * @param {string} [options.script] - 远端采集脚本。
 * @param {string} [options.sshBinary] - ssh 可执行文件。
 * @param {number} [options.maxOutputBytes] - 输出上限。
 * @param {() => number} [options.now] - 时钟（测试注入）。
 */
export function createSshProber(options = {}) {
  const spawnImpl = options.spawnImpl ?? spawn
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 6000
  const script = options.script ?? PROBE_SCRIPT
  const sshBinary = options.sshBinary ?? DEFAULT_SSH_BINARY
  const maxOutputBytes = Number.isFinite(options.maxOutputBytes) && options.maxOutputBytes > 0
    ? options.maxOutputBytes
    : MAX_PROBE_OUTPUT_BYTES
  const now = options.now ?? (() => Date.now())
  /** @type {Set<() => void>} */
  const active = new Set()

  function run(host, config) {
    const { args, stdinText, signal, cancelMessage, onClose } = config
    if (signal?.aborted) return Promise.resolve({ ok: false, error: cancelMessage })

    return new Promise((resolve) => {
      const startedAt = now()
      let settled = false
      let timedOut = false
      let aborted = false
      let overflowed = false
      let timer = null
      let child = null
      let stderr = ''
      const stdoutChunks = []
      let stdoutBytes = 0

      const finish = (result) => {
        if (settled) return
        settled = true
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort)
        active.delete(cancel)
        resolve(result)
      }
      const killChild = () => {
        if (child === null) return
        try {
          if (typeof child.kill === 'function') child.kill('SIGKILL')
        } catch {
          // 子进程可能已退出。
        }
      }
      const cancel = () => {
        if (settled || aborted) return
        aborted = true
        killChild()
        finish({ ok: false, error: cancelMessage })
      }
      const onAbort = () => {
        cancel()
      }
      active.add(cancel)
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      try {
        child = spawnImpl(sshBinary, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch {
        finish({ ok: false, error: '无法启动 SSH 客户端' })
        return
      }
      if (!child || typeof child.on !== 'function') {
        finish({ ok: false, error: '无法启动 SSH 客户端' })
        return
      }

      timer = setTimeout(() => {
        if (settled) return
        timedOut = true
        killChild()
        finish({ ok: false, error: '连接超时' })
      }, timeoutMs)

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', (chunk) => {
          if (settled || overflowed) return
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
          stdoutBytes += buffer.length
          if (stdoutBytes > maxOutputBytes) {
            overflowed = true
            killChild()
            finish({ ok: false, error: '采集输出过大' })
            return
          }
          stdoutChunks.push(buffer)
        })
        child.stdout.on('error', () => {})
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (chunk) => {
          if (settled) return
          const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
          if (stderr.length < 4096) stderr += text.slice(0, 4096 - stderr.length)
        })
        child.stderr.on('error', () => {})
      }
      if (child.stdin) {
        if (typeof child.stdin.on === 'function') child.stdin.on('error', () => {})
        try {
          if (typeof child.stdin.end === 'function') {
            if (stdinText === undefined) child.stdin.end()
            else child.stdin.end(stdinText)
          }
        } catch {
          // 远端提前退出时忽略 EPIPE。
        }
      }

      child.on('error', (error) => {
        if (settled) return
        const code = error && error.code
        finish({ ok: false, error: code === 'ENOENT' ? '本机未找到 SSH 客户端' : '无法启动 SSH 客户端' })
      })
      child.on('close', (code, closeSignal) => {
        if (settled) return
        if (timedOut) {
          finish({ ok: false, error: '连接超时' })
          return
        }
        if (aborted) {
          finish({ ok: false, error: cancelMessage })
          return
        }
        if (overflowed) {
          finish({ ok: false, error: '采集输出过大' })
          return
        }
        const stdout = Buffer.concat(stdoutChunks).toString('utf8')
        const latencyMs = Math.max(0, Math.round(now() - startedAt))
        finish(onClose({ code, closeSignal, stdout, stderr, latencyMs }))
      })
    })
  }

  /**
   * 采集一台主机。
   * @param {{ address: string, user: string, port?: number }} host
   * @param {{ signal?: AbortSignal }} [probeOptions]
   * @returns {Promise<{ ok: true, latencyMs: number, metrics: Record<string, any> } | { ok: false, error: string }>}
   */
  function probe(host, probeOptions = {}) {
    return run(host, {
      args: buildSshArgs(host, { timeoutMs }),
      stdinText: script,
      signal: probeOptions.signal,
      cancelMessage: '采集已取消',
      onClose: ({ code, closeSignal, stdout, stderr, latencyMs }) => {
        if (code !== 0) return { ok: false, error: describeSshFailure(code, closeSignal, stderr) }
        try {
          const metrics = parseTelemetry(stdout)
          return { ok: true, latencyMs, metrics }
        } catch {
          return { ok: false, error: '采集输出解析失败' }
        }
      },
    })
  }

  /**
   * 通过 SSH 执行远端关机命令（`sudo -n shutdown -h now`）。
   * 只有 ssh 命令成功退出（关机请求被远端接受）才返回 ok，不等待主机离线。
   * @param {{ address: string, user: string, port?: number }} host
   * @param {{ signal?: AbortSignal }} [shutdownOptions]
   * @returns {Promise<{ ok: true, latencyMs: number } | { ok: false, error: string }>}
   */
  function shutdown(host, shutdownOptions = {}) {
    return run(host, {
      args: buildShutdownArgs(host, { timeoutMs }),
      stdinText: undefined,
      signal: shutdownOptions.signal,
      cancelMessage: '关机操作已取消',
      onClose: ({ code, closeSignal, stderr, latencyMs }) => {
        if (code !== 0) return { ok: false, error: describeShutdownFailure(code, closeSignal, stderr) }
        return { ok: true, latencyMs }
      },
    })
  }

  /** 终止所有在跑的 ssh 子进程（采集与关机；插件卸载时调用）。 */
  function abortAll() {
    for (const cancel of [...active]) {
      try {
        cancel()
      } catch {
        // 单个进程清理失败不影响其余进程。
      }
    }
  }

  return {
    probe,
    shutdown,
    abortAll,
    get activeCount() {
      return active.size
    },
  }
}
