/**
 * INBOX 新邮件监听器：为浏览器 SSE 通道提供「有未读 / 新邮件到达」的轻量信号。
 *
 * 设计要点：
 * - 独立 IMAP 连接，不进入 `MailService` 的串行主连接队列，也不受主连接 60 秒空闲断开影响；
 *   首个订阅者出现时启动，最后一个订阅者离开时停止并 logout / close。
 * - 连接配置显式开启 ImapFlow 自动 IDLE（`disableAutoIdle: false`，短 `autoIdleDelay`），
 *   只 SELECT INBOX 并监听 `exists`，不 FETCH、不读取也不标记任何邮件。
 * - 轮询兜底：每 `pollIntervalMs` 发一次 `NOOP`，再比较 `client.mailbox.exists` 与上次计数，
 *   服务器没有推送 `exists` 时也能发现新邮件；已由 `exists` 事件发出的计数会被去重。
 * - 每次连接成功（含重连成功）先广播一次当前计数快照，之后只在计数增加时广播。
 * - 连接错误 / 关闭 / 连接失败走有界指数退避重连，同一时刻最多只有一个重连定时器；
 *   连接建立后不立即清零退避计数，只有在稳定运行 `stableWindowMs` 后才清零，
 *   避免「连接成功即被断开」时以固定最短间隔无限重连；
 *   所有异步回调都以 generation 校验，停止或重启后旧连接的回调不会再产生事件。
 * - 关闭连接时先尝试 logout，但最多等待 `logoutTimeoutMs`，超时或失败后强制 `client.close()`；
 *   stop/refresh/断线重连都不会被挂起的 logout 无限阻塞，旧连接在失去所有权后才异步关闭。
 * - 所有告警都用当前账户授权码脱敏；拿不到授权码时只输出固定文案，不拼接原始异常细节。
 *
 * 事件形状固定为 `InboxWatchEvent`：`{ type: 'inbox', folder: 'INBOX', count, at, reason }`；
 * `reason='snapshot'` 表示首次连接 / 重连快照，`reason='new'` 表示运行期间检测到计数增加。
 */

import type { InboxWatchEvent } from '../protocol.ts'
import { INBOX_PATH, QQ_IMAP_HOST, QQ_IMAP_PORT } from '../protocol.ts'
import type { ResolvedAccount } from './account.ts'
import { messageOf } from './errors.ts'
import type { ImapConnection, ImapConnectionConfig } from './transport.ts'
import { sanitizeErrorText } from './util.ts'

/** 默认轮询兜底间隔（毫秒）。 */
export const DEFAULT_WATCH_POLL_INTERVAL_MS = 60_000
/** watcher 连接的 auto-IDLE 延迟（毫秒）：SELECT 后很快进入 IDLE。 */
export const DEFAULT_WATCH_AUTO_IDLE_DELAY_MS = 1_000
/** 重连退避基数与上限（毫秒）。 */
export const DEFAULT_WATCH_RECONNECT_BASE_MS = 1_000
export const DEFAULT_WATCH_RECONNECT_MAX_MS = 30_000
/** 关闭连接时等待 logout 的上限（毫秒）；超时后强制 close。 */
export const DEFAULT_WATCH_LOGOUT_TIMEOUT_MS = 2_000
/** 连接成功并稳定运行多久后才清零退避计数（毫秒）。 */
export const DEFAULT_WATCH_STABLE_WINDOW_MS = 60_000

/** 订阅者回调：收到一条新邮件计数事件。 */
export type InboxWatchListener = (event: InboxWatchEvent) => void

/** `InboxWatcher` 的构造参数。 */
export interface InboxWatcherOptions {
  /** 建立独立 IMAP 连接（与 `MailService` 主连接共用同一个工厂 / 测试缝）。 */
  readonly imapFactory: (config: ImapConnectionConfig) => ImapConnection
  /** 解析当前账户；返回 null 表示尚未配置，不建立连接。 */
  readonly resolveAccount: () => Promise<ResolvedAccount | null>
  /** 时间来源，用于事件里的 `at`。 */
  readonly now?: () => Date
  /** 诊断出口；消息已脱敏，不含授权码。 */
  readonly onWarn?: (message: string) => void
  /** 轮询兜底间隔（毫秒）；默认 60_000。 */
  readonly pollIntervalMs?: number
  /** watcher 连接的 `autoIdleDelay`（毫秒）；默认 1_000。 */
  readonly autoIdleDelayMs?: number
  /** 重连退避基数（毫秒）；默认 1_000。 */
  readonly reconnectBaseMs?: number
  /** 重连退避上限（毫秒）；默认 30_000。 */
  readonly reconnectMaxMs?: number
  /** logout 等待上限（毫秒）；默认 2_000，超时后强制 close。 */
  readonly logoutTimeoutMs?: number
  /** 连接稳定运行多久后清零退避计数（毫秒）；默认 60_000。 */
  readonly stableWindowMs?: number
}

/** 把任一时间值归一成正整数；无效时回退默认值。 */
function positiveNumber(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.floor(value)
}

/**
 * 有界指数退避的延迟（毫秒）：第 1 次失败等 `baseMs`，之后每次翻倍，最多 `maxMs`。
 * @param attempt - 连续失败次数（从 1 开始）。
 * @param baseMs - 退避基数。
 * @param maxMs - 退避上限（不小于基数）。
 */
export function reconnectDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  const base = positiveNumber(baseMs, DEFAULT_WATCH_RECONNECT_BASE_MS)
  const max = Math.max(base, positiveNumber(maxMs, DEFAULT_WATCH_RECONNECT_MAX_MS))
  const safeAttempt = Number.isFinite(attempt) && attempt >= 1 ? Math.floor(attempt) : 1
  return Math.min(base * 2 ** Math.max(0, safeAttempt - 1), max)
}

/** INBOX 新邮件监听器（每个 `MailService` 一个）。 */
export class InboxWatcher {
  private readonly imapFactory: (config: ImapConnectionConfig) => ImapConnection
  private readonly resolveAccount: () => Promise<ResolvedAccount | null>
  private readonly now: () => Date
  private readonly onWarn: (message: string) => void
  private readonly pollIntervalMs: number
  private readonly autoIdleDelayMs: number
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly logoutTimeoutMs: number
  private readonly stableWindowMs: number

  /** 当前订阅者（SSE 连接各持有一个 listener）。 */
  private readonly listeners = new Set<InboxWatchListener>()
  /** 是否应保持监听：首个订阅者出现后为 true，最后一个离开或 close 后为 false。 */
  private running = false
  /** 永久关闭标记；`MailService.close()` 之后不再重启。 */
  private closed = false
  /** 连接代次：每次新建连接 / 停止 / 重启递增，用于忽略旧连接与旧定时器的回调。 */
  private generation = 0
  /** 当前 watcher 独立连接；仅在应保持监听时存在。 */
  private client: ImapConnection | null = null
  /** 当前连接所属账户的授权码（仅用于告警脱敏，绝不写入日志 / 事件）。 */
  private secret: string | undefined
  /** 当前连接是否已完成 SELECT，可以接收 exists / 轮询比较。 */
  private connected = false
  /** 上次已广播（或已观测）的 INBOX 总计数；用于去重。 */
  private lastCount: number | null = null
  /** 连续失败次数；用于有界退避。 */
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private stableTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: InboxWatcherOptions) {
    if (!options || typeof options.imapFactory !== 'function') throw new TypeError('InboxWatcher 需要 imapFactory')
    if (typeof options.resolveAccount !== 'function') throw new TypeError('InboxWatcher 需要 resolveAccount')
    this.imapFactory = options.imapFactory
    this.resolveAccount = options.resolveAccount
    this.now = options.now ?? (() => new Date())
    this.onWarn = options.onWarn ?? (() => {})
    this.pollIntervalMs = positiveNumber(options.pollIntervalMs, DEFAULT_WATCH_POLL_INTERVAL_MS)
    this.autoIdleDelayMs = positiveNumber(options.autoIdleDelayMs, DEFAULT_WATCH_AUTO_IDLE_DELAY_MS)
    this.reconnectBaseMs = positiveNumber(options.reconnectBaseMs, DEFAULT_WATCH_RECONNECT_BASE_MS)
    this.reconnectMaxMs = Math.max(
      this.reconnectBaseMs,
      positiveNumber(options.reconnectMaxMs, DEFAULT_WATCH_RECONNECT_MAX_MS),
    )
    this.logoutTimeoutMs = positiveNumber(options.logoutTimeoutMs, DEFAULT_WATCH_LOGOUT_TIMEOUT_MS)
    this.stableWindowMs = positiveNumber(options.stableWindowMs, DEFAULT_WATCH_STABLE_WINDOW_MS)
  }

  /**
   * 订阅 INBOX 事件。首个订阅者触发连接，最后一个退订触发停止并 logout / close。
   * @param listener - 事件回调。
   * @returns 退订函数（幂等）。
   */
  subscribe(listener: InboxWatchListener): () => void {
    if (this.closed) return () => {}
    this.listeners.add(listener)
    if (this.listeners.size === 1) this.start()
    let active = true
    return () => {
      if (!active) return
      active = false
      if (!this.listeners.delete(listener)) return
      if (this.listeners.size === 0) void this.stop()
    }
  }

  /**
   * 账户变更后调用：有订阅者时断开旧连接并按新账户重启，否则保持停止。
   */
  async refresh(): Promise<void> {
    if (this.closed) return
    const shouldRun = this.listeners.size > 0
    const previous = this.detachConnection()
    if (shouldRun && !this.closed && this.listeners.size > 0) this.start()
    // 旧连接已经失去所有权，logout/close 在后台按超时收尾，不阻塞账户保存 / 清除。
    if (previous.client !== null) void this.closeClient(previous.client, previous.secret)
  }

  /** 永久停止并清理（插件 / 服务关闭时调用，幂等）。 */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.listeners.clear()
    const previous = this.detachConnection()
    if (previous.client !== null) await this.closeClient(previous.client, previous.secret)
  }

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------

  /** 开始保持监听（幂等）。 */
  private start(): void {
    if (this.closed || this.running) return
    this.running = true
    this.reconnectAttempt = 0
    this.lastCount = null
    this.clearReconnectTimer()
    this.clearPollTimer()
    this.clearStableTimer()
    const generation = ++this.generation
    void this.openConnection(generation)
  }

  /** 立即让当前连接失去所有权并清理所有定时器；返回被摘下的连接与脱敏用授权码。 */
  private detachConnection(): { client: ImapConnection | null; secret: string | undefined } {
    this.running = false
    this.generation += 1
    this.clearReconnectTimer()
    this.clearPollTimer()
    this.clearStableTimer()
    this.connected = false
    this.lastCount = null
    this.reconnectAttempt = 0
    const client = this.client
    const secret = this.secret
    this.client = null
    this.secret = undefined
    return { client, secret }
  }

  /** 停止当前连接（注销订阅）并清理所有定时器；不改变 `closed`。 */
  private async stop(): Promise<void> {
    const previous = this.detachConnection()
    if (previous.client !== null) await this.closeClient(previous.client, previous.secret)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }

  private clearStableTimer(): void {
    if (this.stableTimer !== null) {
      clearTimeout(this.stableTimer)
      this.stableTimer = null
    }
  }

  private isCurrent(generation: number): boolean {
    return generation === this.generation && this.running && !this.closed
  }

  // -------------------------------------------------------------------------
  // 连接与事件
  // -------------------------------------------------------------------------

  private async openConnection(generation: number): Promise<void> {
    if (!this.isCurrent(generation)) return
    let account: ResolvedAccount | null
    try {
      account = await this.resolveAccount()
    } catch (error) {
      if (!this.isCurrent(generation)) return
      // 无法可靠取得授权码时不拼接原始错误细节，避免潜在凭据泄露。
      void error
      this.warn('读取邮箱账户失败，无法监听新邮件')
      this.scheduleReconnect()
      return
    }
    if (!this.isCurrent(generation)) return
    if (!account) {
      // 尚未配置账户：不建立连接；保存账户会通过 refresh() 重新启动。
      return
    }
    this.secret = account.authCode

    let client: ImapConnection
    try {
      client = this.imapFactory({
        host: QQ_IMAP_HOST,
        port: QQ_IMAP_PORT,
        secure: true,
        user: account.address,
        pass: account.authCode,
        disableAutoIdle: false,
        autoIdleDelay: this.autoIdleDelayMs,
      })
    } catch (error) {
      if (!this.isCurrent(generation)) return
      this.warnSanitized('创建新邮件监听连接失败', error, account.authCode)
      this.scheduleReconnect()
      return
    }
    if (!this.isCurrent(generation)) {
      void this.closeClient(client, undefined)
      return
    }

    this.client = client

    client.on('error', (error: unknown) => {
      if (!this.isCurrent(generation) || this.client !== client) return
      this.warnSanitized('新邮件监听连接出错', error, account.authCode)
      this.handleConnectionLost(generation, client, account.authCode)
    })
    client.on('close', () => {
      if (!this.isCurrent(generation) || this.client !== client) return
      this.handleConnectionLost(generation, client, account.authCode)
    })
    client.on('exists', (data: unknown) => {
      if (!this.isCurrent(generation) || this.client !== client || !this.connected) return
      const payload = (data ?? {}) as { count?: unknown }
      const count = typeof payload.count === 'number' && Number.isFinite(payload.count)
        ? payload.count
        : this.countOf(client)
      if (count !== null) this.observeCount(count)
    })

    try {
      await client.connect()
      if (!this.isCurrent(generation) || this.client !== client) {
        void this.closeClient(client, account.authCode)
        return
      }
      await client.mailboxOpen(INBOX_PATH)
      if (!this.isCurrent(generation) || this.client !== client) {
        void this.closeClient(client, account.authCode)
        return
      }
      this.connected = true
      // 不立即清零退避计数：稳定运行 stableWindowMs 后才清零，避免成功即断开的抖动重连。
      this.startStableTimer(generation, client)
      // 每次成功连接（含重连）先广播一次当前计数快照。
      const snapshot = this.countOf(client) ?? 0
      this.lastCount = snapshot
      this.emit(snapshot, 'snapshot')
      this.startPolling(generation, client)
    } catch (error) {
      if (!this.isCurrent(generation) || this.client !== client) return
      this.warnSanitized('新邮件监听连接失败', error, account.authCode)
      this.handleConnectionLost(generation, client, account.authCode)
    }
  }

  /**
   * 连接丢失（错误 / 关闭 / 轮询失败 / 建连失败）：作废旧代次、关闭旧连接并安排一次退避重连。
   * 同一时刻只会存在一个重连定时器。
   */
  private handleConnectionLost(
    generation: number,
    client: ImapConnection,
    secret: string | undefined,
  ): void {
    if (generation !== this.generation || !this.running || this.closed) return
    // 作废这次连接的所有后续回调（error + close 可能先后到达）。
    this.generation += 1
    const lostGeneration = this.generation
    this.clearPollTimer()
    this.clearStableTimer()
    this.connected = false
    this.lastCount = null
    const activeSecret = secret ?? this.secret
    if (this.client === client) {
      this.client = null
      this.secret = undefined
    }
    // 旧连接已失去所有权：即使 logout 挂起或失败，也要按退避继续重连（关闭在后台有界收尾）。
    if (lostGeneration === this.generation && !this.closed && this.running && this.listeners.size > 0) {
      this.scheduleReconnect()
    }
    void this.closeClient(client, activeSecret)
  }

  /** 连接稳定运行 `stableWindowMs` 后清零退避计数。 */
  private startStableTimer(generation: number, client: ImapConnection): void {
    this.clearStableTimer()
    const timer = setTimeout(() => {
      this.stableTimer = null
      if (this.isCurrent(generation) && this.client === client && this.connected) {
        this.reconnectAttempt = 0
      }
    }, this.stableWindowMs)
    if (typeof timer.unref === 'function') timer.unref()
    this.stableTimer = timer
  }

  /** 有界指数退避重连；已有重连定时器时不重复创建。 */
  private scheduleReconnect(): void {
    if (this.closed || !this.running || this.reconnectTimer !== null) return
    this.reconnectAttempt += 1
    const delay = reconnectDelayMs(this.reconnectAttempt, this.reconnectBaseMs, this.reconnectMaxMs)
    const timer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.closed || !this.running || this.listeners.size === 0) return
      const generation = ++this.generation
      void this.openConnection(generation)
    }, delay)
    if (typeof timer.unref === 'function') timer.unref()
    this.reconnectTimer = timer
  }

  private startPolling(generation: number, client: ImapConnection): void {
    this.clearPollTimer()
    const schedule = (): void => {
      if (!this.isCurrent(generation) || this.client !== client || !this.connected) return
      const timer = setTimeout(() => {
        this.pollTimer = null
        if (!this.isCurrent(generation) || this.client !== client || !this.connected) return
        void this.pollOnce(generation, client)
      }, this.pollIntervalMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.pollTimer = timer
    }
    schedule()
  }

  private async pollOnce(generation: number, client: ImapConnection): Promise<void> {
    try {
      // 轻量 NOOP：让服务器把期间变化的 EXISTS 计数回送（或更新 client.mailbox.exists）。
      await client.noop()
    } catch (error) {
      if (!this.isCurrent(generation) || this.client !== client) return
      const secret = this.secret
      this.warnSanitized('新邮件监听 NOOP 失败', error, secret)
      this.handleConnectionLost(generation, client, secret)
      return
    }
    if (!this.isCurrent(generation) || this.client !== client || !this.connected) return
    const count = this.countOf(client)
    if (count !== null) this.observeCount(count)
    this.startPolling(generation, client)
  }

  /** 读取当前连接上 INBOX 的邮件总数；未选中或不可用时返回 null。 */
  private countOf(client: ImapConnection): number | null {
    const mailbox = client.mailbox
    if (mailbox && typeof mailbox.exists === 'number' && Number.isFinite(mailbox.exists)) return mailbox.exists
    return null
  }

  /** 比较计数并去重：只在新计数大于上次已广播 / 已观测计数时广播。 */
  private observeCount(count: number): void {
    if (this.lastCount === null) return
    const previous = this.lastCount
    this.lastCount = count
    if (count > previous) this.emit(count, 'new')
  }

  private emit(count: number, reason: InboxWatchEvent['reason']): void {
    const event: InboxWatchEvent = {
      type: 'inbox',
      folder: INBOX_PATH,
      count,
      at: this.now().toISOString(),
      reason,
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (error) {
        this.warnSanitized('新邮件事件监听器抛错', error, this.secret)
      }
    }
  }

  /** logout（有超时）+ close 旧连接；失败或超时都强制 close，且告警脱敏。 */
  private async closeClient(client: ImapConnection, secret: string | undefined): Promise<void> {
    try {
      if (client.usable !== false) await this.logoutWithTimeout(client)
    } catch (error) {
      this.warnSanitized('关闭新邮件监听连接失败', error, secret)
    }
    try {
      client.close()
    } catch {
      // ignore
    }
  }

  /** 等待 logout 最多 `logoutTimeoutMs`；超时后继续走强制 close。 */
  private async logoutWithTimeout(client: ImapConnection): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.resolve().then(() => client.logout()),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.logoutTimeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /** 告警前用授权码脱敏；拿不到授权码时只输出固定文案，不拼接原始异常细节。 */
  private warnSanitized(prefix: string, error: unknown, secret: string | undefined): void {
    if (typeof secret === 'string' && secret !== '') {
      const detail = sanitizeErrorText(messageOf(error), secret)
      if (detail !== '' && detail !== '未知错误') {
        this.warn(`${prefix}：${detail}`)
        return
      }
    }
    this.warn(prefix)
  }

  private warn(message: string): void {
    try {
      this.onWarn(message)
    } catch {
      // 告警回调抛错不能影响监听循环。
    }
  }
}
