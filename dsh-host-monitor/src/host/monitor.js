/**
 * 主机轮询调度与状态维护。
 *
 * - 启动时立即轮询一轮，之后每轮结束后等待 intervalMs 再开始下一轮（同一时刻不重叠）；
 * - POST /refresh 触发一轮；若已有轮询在进行则复用同一个 Promise；
 * - 单台失败只影响该台：online=false、error 为简短原因、checkedAt 更新、
 *   sampledAt 保留最后一次成功时间，指标全部置空；
 * - 首次尚未采样时 online=null；
 * - dispose() 清理定时器并中止在跑的探测（SSH 探测器据此结束子进程）。
 */

import { createSshProber } from './ssh-prober.js'

function initialState(host) {
  return {
    id: host.id,
    name: host.name,
    host: host.host,
    address: host.address,
    online: null,
    checkedAt: null,
    sampledAt: null,
    latencyMs: null,
    error: null,
    hostname: null,
    os: null,
    kernel: null,
    uptimeSec: null,
    cpu: null,
    memory: null,
    disks: [],
    temperatures: [],
  }
}

function cloneCpu(cpu) {
  if (!cpu || typeof cpu !== 'object') return null
  if (typeof cpu.usagePercent !== 'number' || !Number.isFinite(cpu.usagePercent)) return null
  if (typeof cpu.cores !== 'number' || !Number.isFinite(cpu.cores)) return null
  const load1 = typeof cpu.load1 === 'number' && Number.isFinite(cpu.load1) ? cpu.load1 : 0
  const load5 = typeof cpu.load5 === 'number' && Number.isFinite(cpu.load5) ? cpu.load5 : 0
  const load15 = typeof cpu.load15 === 'number' && Number.isFinite(cpu.load15) ? cpu.load15 : 0
  return {
    usagePercent: cpu.usagePercent,
    cores: cpu.cores,
    load1,
    load5,
    load15,
    model: typeof cpu.model === 'string' ? cpu.model : 'Unknown',
  }
}

const MEMORY_KEYS = ['totalBytes', 'usedBytes', 'availableBytes', 'usagePercent', 'swapTotalBytes', 'swapUsedBytes', 'swapUsagePercent']

function cloneMemory(memory) {
  if (!memory || typeof memory !== 'object') return null
  const out = {}
  for (const key of MEMORY_KEYS) {
    const value = memory[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) return null
    out[key] = value
  }
  return out
}

function cloneDisks(disks) {
  if (!Array.isArray(disks)) return []
  const out = []
  for (const disk of disks) {
    if (!disk || typeof disk !== 'object') continue
    if (typeof disk.mount !== 'string' || typeof disk.device !== 'string' || typeof disk.fsType !== 'string') continue
    const numbers = ['totalBytes', 'usedBytes', 'availableBytes', 'usagePercent']
    if (!numbers.every(key => typeof disk[key] === 'number' && Number.isFinite(disk[key]))) continue
    out.push({
      mount: disk.mount,
      device: disk.device,
      fsType: disk.fsType,
      totalBytes: disk.totalBytes,
      usedBytes: disk.usedBytes,
      availableBytes: disk.availableBytes,
      usagePercent: disk.usagePercent,
    })
  }
  return out
}

function cloneTemperatures(temperatures) {
  if (!Array.isArray(temperatures)) return []
  const out = []
  for (const item of temperatures) {
    if (!item || typeof item !== 'object') continue
    if (typeof item.chip !== 'string' || typeof item.label !== 'string') continue
    if (item.kind !== 'cpu' && item.kind !== 'disk' && item.kind !== 'other') continue
    if (typeof item.celsius !== 'number' || !Number.isFinite(item.celsius)) continue
    out.push({ chip: item.chip, label: item.label, kind: item.kind, celsius: item.celsius })
  }
  return out
}

function cloneState(state) {
  return {
    id: state.id,
    name: state.name,
    host: state.host,
    address: state.address,
    online: state.online,
    checkedAt: state.checkedAt,
    sampledAt: state.sampledAt,
    latencyMs: state.latencyMs,
    error: state.error,
    hostname: state.hostname,
    os: state.os,
    kernel: state.kernel,
    uptimeSec: state.uptimeSec,
    cpu: state.cpu === null ? null : { ...state.cpu },
    memory: state.memory === null ? null : { ...state.memory },
    disks: state.disks.map(disk => ({ ...disk })),
    temperatures: state.temperatures.map(item => ({ ...item })),
  }
}

export class HostMonitor {
  /**
   * @param {object} options
   * @param {Array<{ id: string, name: string, host: string, address: string, user?: string, port?: number }>} options.hosts
   * @param {number} [options.intervalMs]
   * @param {number} [options.timeoutMs]
   * @param {{ probe: Function, abortAll?: Function }} [options.prober] - 探测器（默认 SSH）。
   * @param {() => number} [options.now]
   * @param {{ warn?: (message: string) => void } | null} [options.logger]
   */
  constructor(options) {
    if (!options || !Array.isArray(options.hosts)) throw new TypeError('HostMonitor 需要 hosts 数组')
    this.hosts = options.hosts
    this.intervalMs = options.intervalMs ?? 5000
    this.timeoutMs = options.timeoutMs ?? 6000
    this.prober = options.prober ?? createSshProber({ timeoutMs: this.timeoutMs })
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger ?? null
    this.states = this.hosts.map(initialState)
    this.refreshedAt = null
    this.timer = null
    this.roundPromise = null
    this.started = false
    this.disposed = false
    this.abortController = new AbortController()
  }

  _log(level, message, error) {
    const logger = this.logger
    if (!logger) return
    try {
      const detail = error === undefined ? '' : '：' + (error instanceof Error ? error.message : String(error))
      const sink = logger[level] ?? logger.warn
      if (typeof sink === 'function') sink.call(logger, '[dsh-host-monitor] ' + message + detail)
    } catch {
      // 日志失败不影响采集。
    }
  }

  /** 启动轮询：立即执行第一轮，之后按 intervalMs 继续。 */
  start() {
    if (this.disposed) throw new Error('主机监控已停止')
    if (this.started) return this.roundPromise ?? Promise.resolve(this.snapshot())
    this.started = true
    return this._ensureRound()
  }

  /** 立即执行一轮并等待完成；已有轮询在进行时复用同一个 Promise。 */
  refresh() {
    if (this.disposed) return Promise.reject(new Error('主机监控已停止'))
    return this._ensureRound()
  }

  /** 当前状态快照（深拷贝，调用方可安全序列化）。 */
  snapshot() {
    return {
      ok: true,
      generatedAt: this.now(),
      refreshedAt: this.refreshedAt,
      intervalMs: this.intervalMs,
      hosts: this.states.map(cloneState),
    }
  }

  _ensureRound() {
    if (this.roundPromise !== null) return this.roundPromise
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    let tracked
    tracked = this._executeRound().finally(() => {
      if (this.roundPromise === tracked) this.roundPromise = null
      this._scheduleNext()
    })
    this.roundPromise = tracked
    return tracked
  }

  _scheduleNext() {
    if (!this.started || this.disposed) return
    if (this.timer !== null) return
    const timer = setTimeout(() => {
      if (this.timer === timer) this.timer = null
      if (this.disposed) return
      this._ensureRound().catch((error) => {
        this._log('warn', '定时轮询失败', error)
      })
    }, this.intervalMs)
    this.timer = timer
  }

  async _executeRound() {
    const results = await Promise.all(this.hosts.map(async (host) => {
      try {
        const result = await this.prober.probe(host, { signal: this.abortController.signal })
        return result
      } catch (error) {
        this._log('warn', '探测 ' + host.id + ' 异常', error)
        return { ok: false, error: '采集失败' }
      }
    }))
    const finishedAt = this.now()
    if (this.disposed) return this.snapshot()
    for (let index = 0; index < results.length; index += 1) {
      this._applyResult(index, results[index], finishedAt)
    }
    this.refreshedAt = finishedAt
    return this.snapshot()
  }

  _applyResult(index, result, at) {
    const state = this.states[index]
    if (state === undefined) return
    if (result && result.ok === true && result.metrics && typeof result.metrics === 'object') {
      const metrics = result.metrics
      state.online = true
      state.checkedAt = at
      state.sampledAt = at
      state.latencyMs = typeof result.latencyMs === 'number' && Number.isFinite(result.latencyMs)
        ? Math.max(0, Math.round(result.latencyMs))
        : null
      state.error = null
      state.hostname = typeof metrics.hostname === 'string' ? metrics.hostname : null
      state.os = typeof metrics.os === 'string' ? metrics.os : null
      state.kernel = typeof metrics.kernel === 'string' ? metrics.kernel : null
      state.uptimeSec = typeof metrics.uptimeSec === 'number' && Number.isFinite(metrics.uptimeSec)
        ? metrics.uptimeSec
        : null
      state.cpu = cloneCpu(metrics.cpu)
      state.memory = cloneMemory(metrics.memory)
      state.disks = cloneDisks(metrics.disks)
      state.temperatures = cloneTemperatures(metrics.temperatures)
      return
    }
    const reason = result && typeof result.error === 'string' && result.error.trim() !== ''
      ? result.error.trim()
      : '采集失败'
    state.online = false
    state.checkedAt = at
    state.latencyMs = null
    state.error = reason
    state.hostname = null
    state.os = null
    state.kernel = null
    state.uptimeSec = null
    state.cpu = null
    state.memory = null
    state.disks = []
    state.temperatures = []
    // sampledAt 保留最后一次成功时间。
  }

  /** 停止调度并中止在跑的探测；可重复调用。 */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    try {
      this.abortController.abort()
    } catch {
      // AbortController 同步回调里的异常不影响清理。
    }
    try {
      if (this.prober && typeof this.prober.abortAll === 'function') this.prober.abortAll()
    } catch (error) {
      this._log('warn', '终止在跑的采集失败', error)
    }
  }
}
