/**
 * 内核生命周期：生成配置 → `xray -test` → 启动 → 端口就绪 → 运行；失败回滚。
 *
 * 数据面是上游 XTLS/Xray-core。xray 不支持热加载配置，所以「应用规则」等于重启；
 * 重启失败时把上一份好配置写回去再启动一次，语义与 v2rayA 的 ApplyCoreConfig 一致。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess'
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import type { AccessLog } from './access.ts'
import type { ResolvedConfig } from './config.ts'
import type { RingLog } from './log.ts'
import type { TrafficMeter } from './stats.ts'
import { abortError, isAborted, throwIfAborted } from './util.ts'

/** 内核状态。 */
export type CoreState = 'stopped' | 'starting' | 'running' | 'error'

/** 二进制来源。 */
export type BinarySource = 'config' | 'path' | 'missing'

/** 内核状态快照。 */
export interface CoreStatus {
  state: CoreState
  running: boolean
  binary: string | null
  binarySource: BinarySource
  version: string | null
  socksPort: number
  httpPort: number
  /** 生成配置的绝对路径。 */
  configPath: string
  startedAt: number | null
  lastError: string | null
}

/** 一次配置校验的结果。 */
export interface CoreTestResult {
  ok: boolean
  /** xray 的合并输出（stdout + stderr），失败时就是诊断。 */
  output: string
}

/** 一次存活探测的结果。 */
export interface CoreProbe {
  /** 内核此刻是否可用。 */
  alive: boolean
  /**
   * `alive: false` 时，这是「确定没了」（进程已退出）还是「疑似没了」（端口探测失败）。
   * 看门狗对前者当轮动手，对后者要连续两轮确认。
   */
  definite: boolean
  /** 人话原因，直接写进日志。 */
  reason: string
}

const GRACE_MS = 3000
const TEST_TIMEOUT_MS = 20_000
const COLLECT_BYTES = 64 * 1024

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve()
      return
    }
    let timer: ReturnType<typeof setTimeout>
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** 探测某个回环端口是否已经可以连上。 */
export function probePort(port: number, timeoutMs = 400, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted === true) return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    let settled = false
    let onAbort: (() => void) | undefined
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
      socket.destroy()
      resolve(ok)
    }
    onAbort = () => finish(false)
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/** 内核进程管理。只认一个实例。 */
export class CoreManager {
  private readonly ctx: Context
  private readonly config: ResolvedConfig
  private readonly log: RingLog
  /** 访问日志；省略表示这条链路不采集连接记录（测试里常见）。 */
  private readonly access: AccessLog | undefined
  /** 吞吐采样器；省略表示这条链路不采样速率。 */
  private readonly meter: TrafficMeter | undefined
  private handle: SubprocessHandle | undefined
  private state: CoreState = 'stopped'
  private binary: string | null = null
  private binarySource: BinarySource = 'missing'
  private version: string | null = null
  private lastError: string | null = null
  private startedAt: number | null = null
  private stopping = false
  /** 上一份「真的起来过」的配置里 `proxy` 出口绑定的节点名，回滚时沿用。 */
  private lastGoodProxyLabel: string | null = null
  /** 内核成功就绪的次数；看门狗据此判断「排队期间别人已经重启过」。 */
  private generation = 0
  /**
   * 内核是否「本应运行」：启动成功时置 true，用户主动停止时置 false。
   * 内核自己退出不会改它 —— 这正是看门狗要接管的情形。启动失败也不改它，
   * 否则一个从来没起来过的内核会让看门狗每秒重试一次。
   */
  private desired = false
  /** 用户主动停止的次数；见 {@link stopEpoch}。 */
  private stopCount = 0

  constructor(ctx: Context, config: ResolvedConfig, log: RingLog, access?: AccessLog, meter?: TrafficMeter) {
    this.ctx = ctx
    this.config = config
    this.log = log
    this.access = access
    this.meter = meter
  }

  /** 生成配置的路径。 */
  get configPath(): string {
    return join(this.config.dataDir, 'config.generated.json')
  }

  /** 上一份能起来的配置。 */
  private get lastGoodPath(): string {
    return join(this.config.dataDir, 'config.last-good.json')
  }

  /** 内核成功就绪的次数；看门狗用它在动手前确认没人替它重启过。 */
  get readyCount(): number {
    return this.generation
  }

  /**
   * 内核是否本应运行。用户主动停止（面板按钮、插件卸载）之后为 false：
   * 看门狗据此区分「该拉起」与「用户就是要它停着」。
   */
  get wanted(): boolean {
    return this.desired
  }

  /**
   * 用户主动停止的次数。
   *
   * 看门狗重启要好几秒（`-test` + spawn + 等端口），期间用户可能已经点了「停止」。动手前
   * 记下这个数、动手后再比一次：变了就说明用户反悔了，必须把刚起来的进程停回去。
   */
  get stopEpoch(): number {
    return this.stopCount
  }

  /** 当前状态快照。 */
  status(): CoreStatus {
    return {
      state: this.state,
      running: this.state === 'running',
      binary: this.binary,
      binarySource: this.binarySource,
      version: this.version,
      socksPort: this.config.socksPort,
      httpPort: this.config.httpPort,
      configPath: this.configPath,
      startedAt: this.startedAt,
      lastError: this.lastError,
    }
  }

  /**
   * 定位 xray 可执行文件：先看配置，再在 PATH 上找。找不到不抛错 —— 规则引擎与
   * 仿真不依赖内核，只有启停才需要它。
   * @param force - 忽略缓存重新定位。
   * @param signal - 取消信号；中止时抛取消原因。
   */
  async resolveBinary(force = false, signal?: AbortSignal): Promise<{ path: string | null; source: BinarySource; error?: string }> {
    throwIfAborted(signal)
    if (!force && this.binary !== null) return { path: this.binary, source: this.binarySource }
    const runtime = this.ctx.subprocess
    if (runtime === undefined) {
      this.binarySource = 'missing'
      return { path: null, source: 'missing', error: '本实例没有子进程服务，无法启动内核' }
    }
    const configured = this.config.coreBinary
    if (configured !== '') {
      this.binary = configured
      this.binarySource = 'config'
      this.version = await this.readVersion(configured, signal)
      throwIfAborted(signal)
      return { path: configured, source: 'config', ...(this.version === null ? { error: `配置的 coreBinary (${configured}) 无法执行` } : {}) }
    }
    try {
      const resolved = await runtime.resolveExecutable('xray', undefined, signal)
      throwIfAborted(signal)
      this.binary = resolved
      this.binarySource = 'path'
      this.version = await this.readVersion(resolved, signal)
      throwIfAborted(signal)
      return { path: resolved, source: 'path' }
    } catch (error) {
      if (signal?.aborted === true) throw abortError(signal)
      this.binary = null
      this.binarySource = 'missing'
      return {
        path: null,
        source: 'missing',
        error: '没有找到 xray 可执行文件。装一个（brew install xray）或在插件配置里把 coreBinary 指到绝对路径；插件不会自动下载二进制。',
      }
    }
  }

  private async readVersion(binary: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const budget = AbortSignal.timeout(TEST_TIMEOUT_MS)
      const handle = this.ctx.subprocess.spawn({
        argv: [binary, 'version'],
        cwd: this.config.dataDir,
        stdio: { stdin: 'ignore', stdout: { maxBytes: COLLECT_BYTES }, stderr: { maxBytes: COLLECT_BYTES } },
        graceMs: GRACE_MS,
        signal: signal === undefined ? budget : AbortSignal.any([signal, budget]),
      })
      await handle.done
      const text = `${handle.collected.stdout?.readFrom(0).text ?? ''}`
      const match = /(?:Xray|V2Ray)\s+([0-9][^\s]*)/i.exec(text)
      return match?.[1] ?? null
    } catch {
      return null
    }
  }

  private writeConfigFile(body: Record<string, unknown>): void {
    writeFileSync(this.configPath, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 })
    chmodSync(this.configPath, 0o600)
  }

  /**
   * 记下这份「真的起来过」的配置，供下一次启动失败时回滚。只在启动成功之后写：
   * 先写会让「从未启动成功的配置」成为回滚目标。
   */
  private rememberGoodConfig(proxyLabel: string | null): void {
    try {
      writeFileSync(this.lastGoodPath, readFileSync(this.configPath), { mode: 0o600 })
      this.lastGoodProxyLabel = proxyLabel
    } catch (error) {
      this.log.push('error', `记录上一份好配置失败：${(error as Error).message}`)
    }
  }

  /**
   * geo 目录里有数据文件时，把它指给内核（`XRAY_LOCATION_ASSET`），让
   * `geosite:` / `geoip:` / `ext:` 真的用到插件配置的目录；目录空着就不设，
   * 保留内核自己的查找路径（例如 brew 的 xray 会指向 share/xray）。
   */
  private assetEnvironment(): NodeJS.ProcessEnv | undefined {
    try {
      if (!readdirSync(this.config.geoDir).some((entry) => entry.endsWith('.dat'))) return undefined
    } catch {
      return undefined
    }
    return { XRAY_LOCATION_ASSET: this.config.geoDir }
  }

  /**
   * 用 `xray -test -config` 校验一份配置。写盘的是临时目标（就是正式文件），
   * 因为 xray 只接受文件路径。
   * @param body - 完整的内核配置。
   * @param signal - 取消信号；中止时终止 `xray -test` 进程。
   */
  async test(body: Record<string, unknown>, signal?: AbortSignal): Promise<CoreTestResult> {
    if (signal?.aborted === true) return { ok: false, output: '已取消' }
    let resolved: { path: string | null; error?: string }
    try {
      resolved = await this.resolveBinary(false, signal)
    } catch (error) {
      if (isAborted(signal)) return { ok: false, output: '已取消' }
      return { ok: false, output: `定位 xray 失败：${(error as Error).message}` }
    }
    if (resolved.path === null) return { ok: false, output: resolved.error ?? '没有可用的 xray 可执行文件' }
    try {
      this.writeConfigFile(body)
    } catch (error) {
      return { ok: false, output: `写配置文件失败：${(error as Error).message}` }
    }
    const env = this.assetEnvironment()
    try {
      const budget = AbortSignal.timeout(TEST_TIMEOUT_MS)
      const handle = this.ctx.subprocess.spawn({
        argv: [resolved.path, '-test', '-config', this.configPath],
        cwd: this.config.dataDir,
        stdio: { stdin: 'ignore', stdout: { maxBytes: COLLECT_BYTES }, stderr: { maxBytes: COLLECT_BYTES } },
        graceMs: GRACE_MS,
        signal: signal === undefined ? budget : AbortSignal.any([signal, budget]),
        ...(env === undefined ? {} : { env }),
      })
      const outcome = await handle.done
      if (isAborted(signal)) return { ok: false, output: '已取消' }
      const output = `${handle.collected.stdout?.readFrom(0).text ?? ''}${handle.collected.stderr?.readFrom(0).text ?? ''}`.trim()
      return { ok: outcome.exitCode === 0, output }
    } catch (error) {
      if (isAborted(signal)) return { ok: false, output: '已取消' }
      return { ok: false, output: `调用 xray 失败：${(error as Error).message}` }
    }
  }

  /**
   * 清掉上一轮内核留下的 Unix socket 文件。
   *
   * 内核被 SIGKILL（或崩溃）时不会自己删这个文件，而 xray 在 `bind` 一个已存在的 socket
   * 路径时直接失败退出（`listen unix …: bind: address already in use`）；不先清掉，看门狗
   * 每次重启都会撞上同一个文件，变成「永远起不来」的死循环。只有当进程真的不在时才删，
   * 所以不会抢走另一份内核正在用的 socket。
   */
  private clearStaleStatsSocket(): void {
    const path = this.config.statsSocketPath
    if (!existsSync(path)) return
    if (this.handle !== undefined) return
    try {
      rmSync(path, { force: true })
      this.log.push('action', `清理上一轮残留的统计 socket：${path}`)
    } catch (error) {
      this.log.push('error', `清理统计 socket 失败：${(error as Error).message}`)
    }
  }

  /**
   * 启动内核；已在运行时直接返回。
   * @param body - 完整的内核配置。
   * @param proxyLabel - `proxy` 出口当前绑定的节点展示名，写进访问日志的展示字段。
   * @param signal - 取消信号；中止时停掉刚拉起的进程并抛取消原因。
   */
  async start(body: Record<string, unknown>, proxyLabel: string | null = null, signal?: AbortSignal): Promise<void> {
    if (this.state === 'running') return
    throwIfAborted(signal)
    // 崩溃重启的第一道坎：上一轮进程没来得及删的 socket 会让新进程绑不上。
    this.clearStaleStatsSocket()
    const resolved = await this.resolveBinary(false, signal)
    throwIfAborted(signal)
    if (resolved.path === null) {
      this.state = 'error'
      this.lastError = resolved.error ?? '没有可用的 xray 可执行文件'
      throw new Error(this.lastError)
    }
    // 入站端口被占用时 xray 绑不上。先查一次，否则「新进程立刻退出、旧进程还在监听」
    // 会被 waitForPorts 误判成启动成功。
    const busy = await this.busyInboundPorts(signal)
    throwIfAborted(signal)
    if (busy.length > 0) {
      this.state = 'error'
      this.lastError = `端口已被占用：${busy.join('、')}。可能是上一次运行的内核没有退出，或者本机已有代理在监听。`
      this.log.push('error', this.lastError)
      throw new Error(this.lastError)
    }
    this.writeConfigFile(body)
    // 访问日志顺序要求：`xray -test` 会创建空文件，所以偏移放在它之后、spawn 之前算。
    this.access?.bindProxy(proxyLabel)
    this.access?.prepare()
    this.state = 'starting'
    this.stopping = false
    this.lastError = null
    this.log.push('action', `启动内核：${resolved.path} -config ${this.configPath}`)
    const env = this.assetEnvironment()
    if (env !== undefined) this.log.push('action', `geo 数据目录：${this.config.geoDir}`)
    let handle: SubprocessHandle
    try {
      handle = this.ctx.subprocess.spawn({
        argv: [resolved.path, '-config', this.configPath],
        cwd: this.config.dataDir,
        stdio: { stdin: 'ignore', stdout: { maxBytes: COLLECT_BYTES }, stderr: { maxBytes: COLLECT_BYTES } },
        graceMs: GRACE_MS,
        ...(env === undefined ? {} : { env }),
      })
      this.handle = handle
      void this.observe(handle)
      this.access?.follow()
    } catch (error) {
      this.state = 'error'
      this.lastError = (error as Error).message
      this.log.push('error', `内核启动失败：${this.lastError}`)
      throw error
    }

    const ready = await Promise.race([
      this.waitForPorts(signal),
      // 进程先退出（二进制不可执行、配置被拒）时立刻失败，而不是等满端口超时。
      handle.done.then(() => false, () => false),
    ])
    if (!ready) {
      const aborted = isAborted(signal)
      const tail = this.log.tailText(8)
      this.state = 'error'
      this.lastError = aborted ? '启动已取消' : tail === '' ? '端口在超时前没有就绪' : `端口在超时前没有就绪：${tail}`
      if (!aborted) this.log.push('error', this.lastError)
      // internal：这是启动失败的自清理，不是用户要停内核，不能撤销 desired。
      await this.stop('internal')
      this.state = 'error'
      if (aborted) throw abortError(signal!)
      throw new Error(this.lastError)
    }
    if (isAborted(signal)) {
      this.state = 'error'
      this.lastError = '启动已取消'
      await this.stop('internal')
      this.state = 'error'
      throw abortError(signal!)
    }
    this.state = 'running'
    this.startedAt = Date.now()
    this.generation += 1
    // 起来了才算「本应运行」：启动失败的内核不该让看门狗按 intervalMs 一直重试。
    this.desired = true
    // 计数器从 0 开始：刚起来的这一份样本只用来定基线，速率从下一次采样才有意义。
    this.meter?.start()
    this.rememberGoodConfig(proxyLabel)
    this.log.push('action', `内核已就绪：socks 127.0.0.1:${this.config.socksPort}，http 127.0.0.1:${this.config.httpPort}`)
  }

  /**
   * 观察进程退出：非主动停止时转入 error。
   *
   * 这里**不**自己重启 —— 重启由 `CoreWatchdog` 统一负责（每 3 秒一轮），这样「进程退出」
   * 与「进程还在但端口不开」两种死法只有一个处置点，也不会在一个事件里递归拉起内核。
   */
  private async observe(handle: SubprocessHandle): Promise<void> {
    try {
      const outcome = await handle.done
      if (this.stopping) return
      if (this.handle !== handle) return
      this.access?.unfollow()
      // 内核没了，计数器也就没了：留着旧样本只会让面板继续显示一个停住的速率。
      this.meter?.stop()
      const stderr = `${handle.collected.stderr?.readFrom(0).text ?? ''}`.trim()
      if (stderr !== '') this.log.push('core', stderr)
      this.state = 'error'
      this.lastError = `内核退出（code ${outcome.exitCode ?? 'signal'}）${stderr === '' ? '' : `：${stderr.split('\n').slice(-3).join(' ')}`}`
      this.lastError = this.lastError.trim()
      this.log.push('error', this.lastError)
      this.handle = undefined
    } catch (error) {
      if (this.stopping) return
      this.access?.unfollow()
      this.meter?.stop()
      this.state = 'error'
      this.lastError = (error as Error).message
      this.log.push('error', `内核进程异常：${this.lastError}`)
      this.handle = undefined
    }
  }

  /** 入站端口里已被别人占用的那些，给启动失败的提示用。 */
  private async busyInboundPorts(signal?: AbortSignal): Promise<string[]> {
    const busy: string[] = []
    if (await probePort(this.config.socksPort, 400, signal)) busy.push(`socks ${this.config.socksPort}`)
    if (await probePort(this.config.httpPort, 400, signal)) busy.push(`http ${this.config.httpPort}`)
    return busy
  }

  private async waitForPorts(signal?: AbortSignal): Promise<boolean> {
    for (let attempt = 0; attempt < 24; attempt += 1) {
      if (isAborted(signal)) return false
      const socks = await probePort(this.config.socksPort, 400, signal)
      if (isAborted(signal)) return false
      const http = socks ? await probePort(this.config.httpPort, 400, signal) : false
      if (socks && http) return true
      if (this.state === 'error') return false
      await sleep(250, signal)
    }
    return false
  }

  /**
   * 存活探测：内核到底还能不能用。给看门狗用，不改变任何状态。
   *
   * 两条判据分开报：「进程没了」是确定结论，当轮就能重启；「进程还在但端口连不上」可能只是
   * 这一瞬间忙，交给看门狗连续两轮确认。
   * @returns 探测结论与人话原因。
   */
  async probe(): Promise<CoreProbe> {
    if (this.state === 'starting') return { alive: true, definite: false, reason: '内核正在启动' }
    const handle = this.handle
    if (handle === undefined) {
      return {
        alive: false,
        definite: true,
        reason: this.state === 'stopped' ? '内核未在运行' : `内核进程已不在（${this.state}）`,
      }
    }
    // 进程句柄还在：再确认入站端口真的能用，否则「进程活着但把自己作废了」也会被漏掉。
    const socks = await probePort(this.config.socksPort)
    const http = socks ? await probePort(this.config.httpPort) : false
    if (socks && http) return { alive: true, definite: false, reason: '内核在运行' }
    const closed = [socks ? '' : `socks ${this.config.socksPort}`, http ? '' : `http ${this.config.httpPort}`]
      .filter((entry) => entry !== '')
      .join('、')
    return { alive: false, definite: false, reason: `内核端口无响应：${closed}` }
  }

  /** 停止内核；没在运行时是空操作。访问日志的尾随无论如何都要停。 */
  async stop(origin: 'user' | 'internal' = 'user'): Promise<void> {
    // 只有用户主动停止才撤销「本应运行」；重启与启动失败的自清理不撤销，
    // 否则看门狗会把它当成一次主动停止而永远不再拉起。
    if (origin === 'user') {
      this.desired = false
      this.stopCount += 1
    }
    const handle = this.handle
    if (handle === undefined) {
      this.access?.unfollow()
      this.meter?.stop()
      this.state = 'stopped'
      this.startedAt = null
      return
    }
    this.stopping = true
    this.handle = undefined
    handle.terminate()
    try {
      await handle.waitForExit(AbortSignal.timeout(GRACE_MS + 2000))
    } catch {
      // 进程已经不在，或提供方无法观察它 —— 都不该阻塞停用。
    }
    // 进程退出后再停尾随：把停止前最后写入的几行也读进来。
    this.access?.unfollow()
    this.meter?.stop()
    this.state = 'stopped'
    this.startedAt = null
    this.log.push('action', '内核已停止')
  }

  /**
   * 应用一份新配置：先 `-test` 校验，通过才写盘并重启；启动失败时用上一份好配置
   * 再起一次，并把失败原因返回给调用方。
   * @param body - 完整的内核配置。
   * @param proxyLabel - `proxy` 出口当前绑定的节点展示名。
   * @param signal - 取消信号；中止时停掉在途的校验 / 启动并回滚到上一份配置。
   */
  async apply(
    body: Record<string, unknown>,
    proxyLabel: string | null = null,
    signal?: AbortSignal,
  ): Promise<{ applied: boolean; tested: boolean; error?: string; rolledBack?: boolean }> {
    if (isAborted(signal)) return { applied: false, tested: false, error: '已取消' }
    const testResult = await this.test(body, signal)
    if (!testResult.ok) {
      return { applied: false, tested: false, error: testResult.output === '' ? '配置校验失败（xray -test 退出码非 0）' : testResult.output }
    }
    if (isAborted(signal)) return { applied: false, tested: true, error: '已取消' }
    const previous = existsSync(this.lastGoodPath) ? readFileSync(this.lastGoodPath, 'utf8') : null
    const wasRunning = this.state === 'running' || this.state === 'starting'
    try {
      if (wasRunning) await this.stop('internal')
      throwIfAborted(signal)
      await this.start(body, proxyLabel, signal)
      return { applied: true, tested: true }
    } catch (error) {
      const reason = (error as Error).message
      if (previous === null) return { applied: false, tested: true, error: reason }
      this.log.push('error', `新配置启动失败，回滚到上一份：${reason}`)
      try {
        this.writeConfigFile(JSON.parse(previous) as Record<string, unknown>)
        await this.start(JSON.parse(previous) as Record<string, unknown>, this.lastGoodProxyLabel)
        return { applied: false, tested: true, error: reason, rolledBack: true }
      } catch (rollbackError) {
        this.state = 'error'
        this.lastError = `回滚也失败了：${(rollbackError as Error).message}`
        this.log.push('error', this.lastError)
        return { applied: false, tested: true, error: `${reason}；回滚失败：${this.lastError}` }
      }
    }
  }
}
