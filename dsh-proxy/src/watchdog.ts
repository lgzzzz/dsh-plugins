/**
 * 内核看门狗：每 `intervalMs` 检查一次内核是否还在跑，真的停了就重新拉起。
 *
 * 只在「内核本应运行」时动手 —— 用户在面板上主动停止、或者插件已经卸载时，
 * `wanted()` 为 false，看门狗只看不动。
 *
 * 意图要走到动手前一刻再确认一次：探测是一个 await（两次 TCP 握手，几百毫秒），
 * 用户完全可能在这段时间里按了「停止」。所以探测回来之后再看一眼 `wanted()`，
 * 变了就放弃本轮 —— 否则会出现「按了停止，内核又被拉起来」。
 *
 * 两种「没了」分开处理：
 *
 * - **确定没了**（进程已退出，状态是 error / stopped）：当轮就重启；
 * - **疑似没了**（状态还是 running，但入站端口连不上）：连续 {@link MISSES_BEFORE_RESTART} 轮
 *   才动手，避免一次慢探测就把一个还健在的内核踢掉。
 *
 * 重启本身也可能失败（二进制被删、端口被别人占、配置被拒）。失败后按
 * `intervalMs × 2^(failures-1)` 退避，上限 {@link MAX_BACKOFF_MS}，退避期间只检测不重启 ——
 * 检测节奏始终是每 `intervalMs` 一次，退避只约束「动手」，所以一个暂时起不来的内核不会每
 * 3 秒刷一条错误。
 *
 * 本模块不碰进程与配置：判定与动作都由 {@link WatchdogHooks} 注入，所以逻辑可以脱离
 * xray 单独测。
 */

import type { RingLog } from './log.ts'

/** 一次检测的结论。 */
export type WatchdogAction = 'idle' | 'alive' | 'suspect' | 'busy' | 'backoff' | 'restarted' | 'failed'

/** 一次检测的结论与原因；测试与诊断用。 */
export interface WatchdogCheck {
  action: WatchdogAction
  reason: string
}

/** 看门狗需要的外部事实与动作。 */
export interface WatchdogHooks {
  /** 内核是否本应运行：主动停止、插件卸载后为 false。 */
  wanted(): boolean
  /**
   * 内核此刻是否真的可用。
   *
   * @returns `definite: true` 表示确定没了（进程已退出），不必等第二轮确认；
   *   `definite: false` 是端口探测失败这类可疑信号，要连续两轮才算数。
   */
  alive(): Promise<{ alive: boolean; definite: boolean; reason: string }>
  /** 内核「起来过」的次数；用来发现排队期间别人已经重启过。 */
  generation(): number
  /** 拉起内核；抛错即本轮重启失败。 */
  restart(reason: string): Promise<void>
}

/** 看门狗状态快照。 */
export interface WatchdogStatus {
  /** 有没有在周期检测。 */
  enabled: boolean
  /** 检测间隔（毫秒）。 */
  intervalMs: number
  /** 连续检测到「没了」的次数，到达阈值才动手。 */
  misses: number
  /** 成功重启的次数。 */
  restarts: number
  /** 连续重启失败的次数。 */
  failures: number
  /** 最近一次完成检测的时刻。 */
  lastCheckAt: number | null
  /** 最近一次成功重启的时刻。 */
  lastRestartAt: number | null
  /** 退避截止时刻；`null` 表示没有在退避。 */
  retryAt: number | null
  /** 最近一次重启失败的原因。 */
  lastError: string | null
}

/** 连续多少轮「疑似没了」才重启。 */
export const MISSES_BEFORE_RESTART = 2

/** 重启失败的退避上限。 */
export const MAX_BACKOFF_MS = 60_000

/** 把毫秒数说成人话，日志里用。 */
function describeWait(ms: number): string {
  if (ms >= 1000) return `${Math.round(ms / 1000)} 秒`
  return `${Math.round(ms)} 毫秒`
}
/** 周期性检测内核存活并在需要时重启它。 */
export class CoreWatchdog {
  private readonly log: RingLog
  private readonly hooks: WatchdogHooks
  private readonly intervalMs: number
  private timer: NodeJS.Timeout | undefined
  /**
   * 被 {@link stop} 叫停：之后不再检测，也不再重启。
   *
   * 与「定时器还没装」分开 —— {@link checkOnce} 可以脱离定时器单独跑（诊断、测试），
   * 但它不该在停用之后把内核又拉起来。
   */
  private halted = false
  private checking = false
  private misses = 0
  private restarts = 0
  private failures = 0
  private lastCheckAt: number | null = null
  private lastRestartAt: number | null = null
  private retryAt: number | null = null
  private lastError: string | null = null

  /**
   * @param log - 环形日志；检测与重启都写在这里。
   * @param intervalMs - 检测间隔（毫秒）。
   * @param hooks - 判定与动作。
   */
  constructor(log: RingLog, intervalMs: number, hooks: WatchdogHooks) {
    this.log = log
    this.intervalMs = Math.max(50, Math.floor(intervalMs))
    this.hooks = hooks
  }

  /** 当前状态快照。 */
  status(): WatchdogStatus {
    return {
      enabled: this.timer !== undefined,
      intervalMs: this.intervalMs,
      misses: this.misses,
      restarts: this.restarts,
      failures: this.failures,
      lastCheckAt: this.lastCheckAt,
      lastRestartAt: this.lastRestartAt,
      retryAt: this.retryAt,
      lastError: this.lastError,
    }
  }

  /** 开始周期检测；重复调用是空操作。定时器不持有进程。 */
  start(): void {
    this.halted = false
    if (this.timer !== undefined) return
    this.timer = setInterval(() => {
      void this.checkOnce()
    }, this.intervalMs)
    this.timer.unref?.()
    this.log.push('action', `内核看门狗已启动：每 ${describeWait(this.intervalMs)}检测一次`)
  }

  /**
   * 停止周期检测。正在等锁的那一轮会在拿锁前看到 `halted` 而放弃重启，
   * 所以停用之后不会再冒出新的内核进程。
   */
  stop(): void {
    this.halted = true
    if (this.timer === undefined) return
    clearInterval(this.timer)
    this.timer = undefined
    this.log.push('action', '内核看门狗已停止')
  }

  /**
   * 检测一轮，必要时重启。
   *
   * 不抛错：定时器里的异常会冒到宿主进程；失败一律记进日志与 {@link status}。
   * @returns 这一轮的结论。
   */
  async checkOnce(): Promise<WatchdogCheck> {
    if (this.halted) return { action: 'idle', reason: '看门狗已停止' }
    if (this.checking) return { action: 'busy', reason: '上一轮检测还没结束' }
    if (!this.hooks.wanted()) {
      this.misses = 0
      return { action: 'idle', reason: '内核未被要求运行' }
    }
    const wait = this.retryAt === null ? 0 : this.retryAt - Date.now()
    if (wait > 0) return { action: 'backoff', reason: `重启退避中，还有 ${describeWait(wait)}` }

    this.checking = true
    try {
      const generation = this.hooks.generation()
      const probe = await this.hooks.alive()
      this.lastCheckAt = Date.now()
      if (probe.alive) {
        this.misses = 0
        return { action: 'alive', reason: probe.reason }
      }
      // 探测期间用户可能已经点了「停止」：那是最新的、也更权威的意图。
      // 这里不复确认的话，用户按完停止会看到内核又被拉起来。
      if (!this.hooks.wanted()) {
        this.misses = 0
        return { action: 'idle', reason: '探测期间用户已停止内核' }
      }
      this.misses = probe.definite ? MISSES_BEFORE_RESTART : this.misses + 1
      if (this.misses < MISSES_BEFORE_RESTART) return { action: 'suspect', reason: probe.reason }
      // 探测期间内核可能已经被规则写入重启过，或者看门狗被停用：两种都不必再动手。
      if (this.halted) return { action: 'idle', reason: '看门狗已停止' }
      if (this.hooks.generation() !== generation) {
        this.misses = 0
        return { action: 'idle', reason: '内核在此期间已被重启' }
      }
      return await this.restart(probe.reason)
    } catch (error) {
      this.lastError = (error as Error).message
      this.log.push('error', `内核看门狗：检测失败（${this.lastError}）`)
      return { action: 'failed', reason: this.lastError }
    } finally {
      this.checking = false
    }
  }

  /** 重启一次，并维护退避与计数。 */
  private async restart(reason: string): Promise<WatchdogCheck> {
    this.log.push('error', `内核看门狗：${reason}，正在重启内核`)
    try {
      await this.hooks.restart(reason)
      this.restarts += 1
      this.failures = 0
      this.misses = 0
      this.retryAt = null
      this.lastError = null
      this.lastRestartAt = Date.now()
      this.log.push('action', `内核看门狗：已重启（第 ${this.restarts} 次）`)
      return { action: 'restarted', reason }
    } catch (error) {
      // 用户在重启途中按了停止：这不是失败，别进退避，也别按错误记一笔。
      // 内核已经按用户意愿停回去了，下一轮 wanted() 为 false 自然什么都不会做。
      if (this.hooks.wanted() === false) {
        this.misses = 0
        this.lastError = null
        return { action: 'idle', reason: '重启途中用户已停止内核' }
      }
      this.failures += 1
      this.misses = 0
      // 退避只影响「动手」：检测仍然每 intervalMs 一次。
      const backoff = Math.min(this.intervalMs * 2 ** (this.failures - 1), MAX_BACKOFF_MS)
      this.retryAt = Date.now() + backoff
      this.lastError = (error as Error).message
      this.log.push('error', `内核看门狗：重启失败（${this.lastError}），${describeWait(backoff)}后重试`)
      return { action: 'failed', reason: this.lastError }
    }
  }
}
