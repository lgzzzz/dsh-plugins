/**
 * 应用逻辑：工具、HTTP 路由、面板三处共用同一套实现，避免「UI 说得通、工具说另一套」。
 *
 * 写规则的处理顺序固定（DESIGN.md §7.2）：形状校验 → 语义检查 → 生成配置 → 落盘 →
 * 重启内核 → 失败回滚。内核不可用时不阻塞保存，只把「未应用」说清楚。
 */

import type { Context } from '@deepseek-ai/cordis'
import { existsSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { AccessLog, type TrafficQuery, type TrafficView } from './access.ts'
import { buildXrayConfig, compileRouting } from './compile.ts'
import { ensureDataDir, type ResolvedConfig } from './config.ts'
import { CoreManager, type CoreStatus } from './core.ts'
import { explainFlow, type ExplainResult, type Flow } from './explain.ts'
import {
  applyRoutingPatch,
  asRouting,
  checkSemantics,
  EXIT_BUILTIN,
  isRuleEffective,
  normalizeRuleInvalidFlags,
  validateRoutingShape,
  type Diagnostic,
  type GeoFacts,
  type Match,
  type Routing,
  type Rule,
} from './ir.ts'
import type { RingLog } from './log.ts'
import {
  assignIdentities,
  nodeLabel,
  parseSubscription,
  redactNode,
  type ProxyNode,
} from './nodes.ts'
import { probeNodes, type LatencyResult } from './probe.ts'
import { TrafficMeter, type TrafficRate } from './stats.ts'
import type { ProxyStore, SubscriptionRecord } from './store.ts'
import { TrafficLedger, USAGE_WINDOW_DAYS, type TrafficDay } from './usage.ts'
import {
  defaultTemporaryRuleName,
  effectiveRouting,
  generateTemporaryRuleId,
  isTemporaryRuleActive,
  isValidTemporaryRuleTtl,
  TEMPORARY_RULE_TTL_MAX_SECONDS,
  TEMPORARY_RULE_TTL_MIN_SECONDS,
  temporaryRuleToRule,
  temporaryRuleView,
  type TemporaryRuleRecord,
  type TemporaryRuleView,
} from './temporary.ts'
import { abortError, clip, deepClone, isPlainObject, throwIfAborted } from './util.ts'
import { CoreWatchdog, type WatchdogStatus } from './watchdog.ts'

/** Node 的 `setTimeout` 延迟上限（毫秒）；超出的等待分段续排。 */
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** 订阅 URL 下载超时（毫秒）；小于工具层 30 秒预算，超时返回明确的取订阅失败。 */
export const SUBSCRIPTION_FETCH_TIMEOUT_MS = 20_000

/** 一次规则写入请求；工具参数与 `/proxy-api/routing` 的请求体同构。 */
export interface RoutingWriteRequest {
  mode: 'replace' | 'patch'
  routing?: unknown
  upsert?: unknown[]
  delete?: string[]
  default?: string
  /** 默认 true；false 只保存不重启内核。 */
  apply?: boolean
  /** 一句话说明这次改动的意图，写进日志。 */
  reason?: string
}

/** 一次规则写入的结果。 */
export interface RoutingWriteResult {
  saved: boolean
  /** 是否真的改动并重启了内核。 */
  applied: boolean
  changes: { added: string[]; replaced: string[]; removed: string[]; defaultChanged: boolean; total: number } | null
  diagnostics: Diagnostic[]
  /** 内核侧结果；`null` 表示这次没有尝试应用。 */
  core: { applied: boolean; tested: boolean; error?: string; rolledBack?: boolean } | null
  message: string
  /** 保存后的规则集，失败时为当前规则集。 */
  routing: Routing
  /** 当前生效的临时规则（写入永久规则不会改动它）。 */
  temporaryRule: TemporaryRuleView | null
}

/** 一次订阅导入的结果。 */
export interface SubscriptionResult {
  added: number
  updated: number
  skipped: number
  errors: { line: number; reason: string }[]
  subscription: SubscriptionRecord | null
  /** 前几个节点（已脱敏），给模型一个「导进来了什么」的样本。 */
  sample: ReturnType<typeof redactNode>[]
  /** 被替换掉的旧订阅记录。 */
  removedSubscriptions: SubscriptionRecord[]
  /** 随替换删除的旧节点数（含独立节点）。 */
  removedNodeCount: number
  /** 因原出口被删除而标记失效的规则 id。 */
  invalidatedRules: string[]
  /** 被改写的 default 原值；没有改写时为 null。 */
  previousDefault: string | null
  /** 是否有生效中的临时规则指向被删出口。 */
  temporaryRuleAffected: boolean
  /** 是否已清除受影响的临时规则并取消到期定时器。 */
  temporaryRuleCleared: boolean
  /** 替换完成后的选中节点。 */
  selectedNode: { id: string; tag: string; name: string; label: string } | null
  diagnostics: Diagnostic[]
  message: string
}

/** 一次订阅移除的请求。 */
export interface SubscriptionRemovalRequest {
  /** 订阅 id 或名字（见 `proxy_nodes_list` 的 `subscriptions`）；先按 id 匹配，再按名字。 */
  id?: string
  /** true 只删订阅记录，节点保留为独立节点（清掉订阅归属）。 */
  keepNodes?: boolean
  /** 有规则或 `default` 指向将被删除的出口时，必须显式 true 才继续。 */
  force?: boolean
}

/** 一次订阅移除的结果。 */
export interface SubscriptionRemovalResult {
  /** 是否真的移除了；被引用它的规则挡住时为 false。 */
  removed: boolean
  subscription: SubscriptionRecord | null
  /** 删除的节点数。 */
  nodeCount: number
  /** `keepNodes` 时保留为独立节点的数量。 */
  keptNodeCount: number
  remainingNodeCount: number
  /** 会随节点删除而消失的出口名；`keepNodes` 时为空。 */
  exits: string[]
  /** 仍指向这些出口的规则 id；没带 `force` 时就是拒绝的原因。 */
  affectedRules: string[]
  /** `default` 是否指向这些出口。 */
  defaultAffected: boolean
  /** `force` 下被标记失效的规则 id。 */
  invalidatedRules: string[]
  /** `force` 下被改写的 `default` 原值。 */
  previousDefault: string | null
  /** 是否有生效中的临时规则指向将被删除的出口。 */
  temporaryRuleAffected: boolean
  /** `force` 下是否已把这个受影响的临时规则清除。 */
  temporaryRuleCleared: boolean
  /** 移除后的选中节点。 */
  selectedNode: { id: string; tag: string; name: string; label: string } | null
  diagnostics: Diagnostic[]
  message: string
}

/** 一次临时规则请求。 */
export interface TemporaryRuleRequest {
  /** `set` 写入或替换唯一一条临时规则；`clear` 清除当前临时规则。 */
  action: 'set' | 'clear'
  /** set：给人看的名字；省略时按出口生成（如 `临时 → 代理`）。 */
  name?: string
  /** set：匹配条件，形状与规则里的 `match` 一致。 */
  match?: unknown
  /** set：出口名（`proxy` / `direct` / `block` 或节点 tag）。 */
  out?: string
  /** set：有效秒数，整数 1..604800。 */
  ttlSeconds?: number
  /** 一句话说明这次改动的意图，写进日志。 */
  reason?: string
}

/** 一次临时规则操作的结果。 */
export interface TemporaryRuleResult {
  /** 操作是否成功（校验通过并保存，或 clear 幂等成功）。 */
  ok: boolean
  saved: boolean
  applied: boolean
  /** 操作后的当前临时规则视图；没有生效规则时为 null（应用失败回滚后仍是原规则）。 */
  temporaryRule: TemporaryRuleView | null
  /** 操作前的当前临时规则视图；之前没有时为 null。 */
  previousTemporaryRule: TemporaryRuleView | null
  diagnostics: Diagnostic[]
  core: { applied: boolean; tested: boolean; error?: string; rolledBack?: boolean } | null
  message: string
  /** 操作后的生效规则集：临时规则在前，永久规则在后。 */
  routing: Routing
}

/** 状态视图。 */
export interface StatusView {
  core: CoreStatus
  /** 生效规则总数：永久规则 + 当前生效的临时规则（若有）。 */
  ruleCount: number
  /** 生效规则里未禁用且未失效的条数（临时规则恒为启用）。 */
  enabledRuleCount: number
  /** 生效规则里处于失效状态的条数（失效与 enabled 独立）。 */
  invalidRuleCount: number
  nodeCount: number
  selectedNode: { id: string; tag: string; name: string; label: string } | null
  exits: string[]
  /** 出口名 → 展示名；节点出口显示节点名字。 */
  exitLabels: Record<string, string>
  /** 当前生效的临时规则；没有或已过期时为 null。 */
  temporaryRule: TemporaryRuleView | null
  geo: { dir: string; hasGeosite: boolean; hasGeoip: boolean }
  ports: { socks: number; http: number }
  /** 内核当前吞吐；内核没在跑或还没采到两个样本时为 null 速率。 */
  traffic: TrafficRate
  /** 今日累计流量（本机时区的自然日）与统计窗口天数。 */
  usage: { today: TrafficDay; windowDays: number }
  /** 内核看门狗的检测节奏与重启计数。 */
  watchdog: WatchdogStatus
}

/** `GET /proxy-api/usage` 的返回：最近若干天的每日流量。 */
export interface UsageView {
  /** 按日期升序；缺失的天补 0。 */
  days: TrafficDay[]
  today: TrafficDay
  windowDays: number
  /** 固定的统计边界说明。 */
  note: string
  /** 统计文件读写失败时的原因。 */
  error?: string
}

/** 只读视图。 */
export interface RoutingView {
  default: string
  rules: Rule[]
  /** 当前生效的临时规则；`rules` 仍是永久规则，临时规则只在这里单独出现。 */
  temporaryRule: TemporaryRuleView | null
  exits: string[]
  /** 出口名 → 展示名；节点出口显示节点名字。 */
  exitLabels: Record<string, string>
  compiled: { ruleCount: number; skipped: { id: string; reason: string }[] }
  diagnostics: Diagnostic[]
}

/** `check()` 的可选上下文。 */
export interface CheckOptions {
  /** 覆盖本次校验使用的临时规则；省略用当前生效的那条，`null` 表示不叠加临时规则。 */
  temporaryRule?: TemporaryRuleRecord | null
  /** 判定临时规则是否仍在有效期内的时刻（毫秒时间戳）；默认当前时间。 */
  now?: number
}

/** 校验结果。 */
export interface CheckResult {
  valid: boolean
  diagnostics: Diagnostic[]
  exits: string[]
  /** 出口名 → 展示名；节点出口显示节点名字。 */
  exitLabels: Record<string, string>
  /** 校验所用的永久规则（已带归一化后的 invalid 字段）。 */
  rules: Rule[]
  compiled: { rules: unknown[]; skipped: { id: string; reason: string }[] } | null
  /** 本次校验按生效顺序叠加的临时规则；没有或已过期时为 null。 */
  temporaryRule: TemporaryRuleView | null
}

/** 内核动作。 */
export type CoreAction = 'start' | 'stop' | 'restart'

/** 延迟缓存的可读视图：只含当前库存仍存在的节点，按库存顺序排列。 */
export interface LatencyCacheView {
  /** 缓存对应的测试网址；无有效缓存时是当前 config.probeUrl。 */
  url: string
  /** 缓存写入时的测速完成时刻；没有有效缓存时为 null。 */
  testedAt: number | null
  results: LatencyResult[]
}

export class ProxyService {
  readonly config: ResolvedConfig
  readonly store: ProxyStore
  readonly core: CoreManager
  /** 内核访问日志：连接记录的来源。 */
  readonly access: AccessLog
  /** 内核吞吐采样器：给面板与工具提供上下行速率。 */
  readonly meter: TrafficMeter
  /** 每日流量账本：把采样增量按本机时区的自然日累计。 */
  readonly usage: TrafficLedger
  /** 内核看门狗：每 `watchdogIntervalMs` 检测一次，停了就重启。 */
  readonly watchdog: CoreWatchdog
  private readonly ctx: Context
  private readonly log: RingLog
  /** 插件已卸载：自动启动的异步流程据此放弃后续动作。 */
  private disposed = false
  /** 规则 / 临时规则 / 订阅增删 / 选择与内核动作 / 到期清理共用的串行链尾：定时器不能插进正在进行的写入或应用。 */
  private mutationTail: Promise<void> = Promise.resolve()
  /** 已有用户停止请求在排队等锁：唤醒中的 revive 看到后按用户意愿停回。 */
  private stopRequested = false
  /** 临时规则到期定时器；`.unref()` 过，不独自持有进程。 */
  private temporaryTimer: NodeJS.Timeout | undefined
  /** 到期 / 设置 / 清除撞上内核 starting 时：等启动落定再应用当前生效规则的轮询定时器。 */
  private deferredStartupTimer: NodeJS.Timeout | undefined
  /** 触发延迟应用的原因文案（最近一次），写日志用。 */
  private deferredStartupLabel: string | null = null

  constructor(ctx: Context, config: ResolvedConfig, store: ProxyStore, log: RingLog) {
    this.ctx = ctx
    this.config = config
    this.store = store
    this.log = log
    ensureDataDir(config)
    this.access = new AccessLog(log, {
      path: config.accessLogPath,
      enabled: config.accessLog,
    })
    this.usage = new TrafficLedger({ filePath: config.usagePath, windowDays: USAGE_WINDOW_DAYS })
    this.meter = new TrafficMeter({
      socketPath: config.statsSocketPath,
      onSample: (sample) => { this.usage.ingest(sample) },
      onReset: () => { this.usage.reset() },
    })
    this.core = new CoreManager(ctx, config, log, this.access, this.meter)
    this.watchdog = new CoreWatchdog(log, config.watchdogIntervalMs, {
      // 用户主动停止后就别再拉起来；插件卸载后同理。
      wanted: () => this.core.wanted && !this.disposed,
      alive: () => this.core.probe(),
      generation: () => this.core.readyCount,
      restart: async (reason) => {
        await this.revive(reason)
      },
    })
    // 插件加载即按落盘记录重排到期定时器：重载 / 重启后仍按绝对到期时刻失效。
    this.armTemporaryTimer()
  }

  /** 串行执行会改动规则 / 临时规则 / 订阅的异步操作；拿到锁之后再检查取消信号。 */
  private async runRuleMutation<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    throwIfAborted(signal)
    const previous = this.mutationTail
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    this.mutationTail = previous.then(() => gate)
    await previous.catch(() => undefined)
    try {
      throwIfAborted(signal)
      return await task()
    } finally {
      release()
    }
  }

  /** 当前仍在有效期内的临时规则记录；已过期的不算，哪怕它的定时器还没触发。 */
  private activeTemporaryRuleRecord(now = Date.now()): TemporaryRuleRecord | null {
    const record = this.store.temporaryRule()
    if (record === null || !isTemporaryRuleActive(record, now)) return null
    return record
  }

  /** 一条临时规则记录对外的展示视图。 */
  private temporaryRuleViewOf(record: TemporaryRuleRecord, now = Date.now()): TemporaryRuleView {
    return temporaryRuleView(record, { labels: this.exitLabels(), now })
  }

  /** 当前生效的临时规则视图；没有或已过期时为 null。 */
  private activeTemporaryRuleView(now = Date.now()): TemporaryRuleView | null {
    const record = this.activeTemporaryRuleRecord(now)
    return record === null ? null : this.temporaryRuleViewOf(record, now)
  }

  /** 当前生效规则集：临时规则在前，永久规则在后。 */
  effectiveRouting(now = Date.now()): Routing {
    return this.effectiveRoutingOf(this.store.routing(), now)
  }

  /** 把当前临时规则叠加到一份永久规则集上（不修改入参）。 */
  private effectiveRoutingOf(permanent: Routing, now = Date.now()): Routing {
    return effectiveRouting(permanent, this.store.temporaryRule(), now)
  }

  /** 清掉到期定时器；不动落盘记录。 */
  private clearTemporaryTimer(): void {
    if (this.temporaryTimer !== undefined) {
      clearTimeout(this.temporaryTimer)
      this.temporaryTimer = undefined
    }
  }

  /**
   * 按当前落盘记录重新安排到期定时器：没有记录就只清理；已过期的记录排 0ms 清理。
   * 定时器 `.unref()`，不阻止宿主退出。
   */
  private armTemporaryTimer(now = Date.now()): void {
    this.clearTemporaryTimer()
    if (this.disposed) return
    const record = this.store.temporaryRule()
    if (record === null) return
    const remaining = Number.isFinite(record.expiresAt) ? record.expiresAt - now : 0
    const delay = Math.min(Math.max(0, remaining), MAX_TIMER_DELAY_MS)
    const id = record.id
    this.temporaryTimer = setTimeout(() => {
      this.temporaryTimer = undefined
      void this.handleTemporaryTimer(id)
    }, delay)
    this.temporaryTimer.unref?.()
  }

  /**
   * 到期定时器触发。先拿规则互斥锁，再按此刻的记录判断：记录已替换就重排，定时器
   * 提前（时钟调整 / 上限截断）就按剩余时间续排，真的到期才移除记录并处理内核。
   */
  private async handleTemporaryTimer(id: string): Promise<void> {
    if (this.disposed) return
    try {
      await this.runRuleMutation(undefined, async () => {
        if (this.disposed) return
        const record = this.store.temporaryRule()
        if (record === null || record.id !== id) {
          this.armTemporaryTimer()
          return
        }
        const now = Date.now()
        if (record.expiresAt > now) {
          this.armTemporaryTimer(now)
          return
        }
        await this.expireTemporaryRule(record)
      })
    } catch (error) {
      if (!this.disposed) this.log.push('error', `处理临时规则过期失败：${(error as Error).message}`)
    }
  }

  /** 移除已过期的落盘记录并收尾内核；调用方已持有规则互斥锁。 */
  private async expireTemporaryRule(record: TemporaryRuleRecord): Promise<void> {
    this.clearTemporaryTimer()
    const label = this.exitLabels()[record.out] ?? record.out
    const name = record.name ?? record.id
    try {
      await this.store.deleteTemporaryRule()
    } catch (error) {
      this.log.push('error', `临时规则已过期，但删除记录失败：${(error as Error).message}`)
      // 过期规则不能继续留在内核里路由：记录删不掉时先把内核停下，交给看门狗按当前规则重启。
      if (!this.disposed && this.core.status().running) await this.core.stop('internal')
      return
    }
    this.log.push('action', `临时规则已过期：${name}（${record.id}，出口 ${label}）`)
    if (this.disposed) return
    await this.applyAfterTemporaryExpiry()
  }

  /**
   * 临时规则被移除后按内核状态收尾：运行中才应用当前生效配置（去掉临时规则），
   * 正在启动就等启动落定；已停止或出错时什么都不做 —— 过期绝不拉起停止的内核。
   */
  private async applyAfterTemporaryExpiry(): Promise<void> {
    if (this.disposed) return
    const state = this.core.status().state
    if (state === 'starting') {
      this.scheduleDeferredStartupApply('临时规则过期')
      return
    }
    if (state !== 'running' || !this.core.wanted) return
    let outcome: { applied: boolean; tested: boolean; error?: string; rolledBack?: boolean }
    try {
      const built = this.buildConfig()
      outcome = await this.core.apply(built.config, built.proxyLabel)
    } catch (error) {
      outcome = { applied: false, tested: false, error: (error as Error).message }
    }
    if (this.disposed || !this.core.wanted) {
      // 应用期间插件卸载或用户按了停止：不能让过期收尾把内核重新拉起来。
      await this.core.stop('internal')
      this.log.push('action', '临时规则过期后的内核应用被中断，内核保持停止')
      return
    }
    if (outcome.applied) {
      this.log.push('action', '临时规则已过期，已按当前规则重启内核')
      return
    }
    const reason = clip(outcome.error ?? '内核拒绝启动', 600)
    this.log.push('error', `临时规则已过期，但应用当前规则失败：${reason}；已停止内核，等待看门狗按当前规则重启`)
    await this.core.stop('internal')
  }

  /** 清掉「等启动落定再应用」的轮询定时器。 */
  private clearDeferredStartupTimer(): void {
    if (this.deferredStartupTimer !== undefined) {
      clearTimeout(this.deferredStartupTimer)
      this.deferredStartupTimer = undefined
    }
    this.deferredStartupLabel = null
  }

  /**
   * 内核还在 starting 时登记「启动落定后自动应用当前生效规则」：到期、set、clear 都走这里。
   * 只记住原因并开始轮询，不拉起内核。
   */
  private scheduleDeferredStartupApply(label: string): void {
    this.deferredStartupLabel = label
    if (this.disposed || this.deferredStartupTimer !== undefined) return
    this.deferredStartupTimer = setTimeout(() => {
      this.deferredStartupTimer = undefined
      void this.runDeferredStartupApply()
    }, 50)
    this.deferredStartupTimer.unref?.()
  }

  /**
   * 启动落定后的延迟应用：只有启动真的成功进入 running（且内核仍是本应运行）才应用当前
   * 生效配置；启动失败、stopped 或已被用户停止时保持保存状态，绝不为延迟应用启动内核。
   */
  private async runDeferredStartupApply(): Promise<void> {
    if (this.disposed) return
    const label = this.deferredStartupLabel ?? '临时规则变更'
    const state = this.core.status().state
    if (state === 'starting') {
      this.scheduleDeferredStartupApply(label)
      return
    }
    if (state !== 'running' || !this.core.wanted) {
      this.deferredStartupLabel = null
      return
    }
    try {
      await this.runRuleMutation(undefined, async () => {
        if (this.disposed) return
        // 排队等锁期间内核可能已被停止或又进入新一轮 starting：重新确认后才动手。
        const current = this.core.status().state
        if (current === 'starting') {
          this.scheduleDeferredStartupApply(label)
          return
        }
        if (current !== 'running' || !this.core.wanted) {
          this.deferredStartupLabel = null
          return
        }
        await this.applyEffectiveConfigAfterStartup(label)
      })
    } catch (error) {
      if (!this.disposed) this.log.push('error', `内核启动完成后的临时规则自动应用失败：${(error as Error).message}`)
    }
  }

  /** 启动落定到 running 后应用当前生效规则；失败时停内核（internal），交给看门狗按当前规则重启。 */
  private async applyEffectiveConfigAfterStartup(label: string): Promise<void> {
    let outcome: { applied: boolean; tested: boolean; error?: string; rolledBack?: boolean }
    try {
      const built = this.buildConfig()
      outcome = await this.core.apply(built.config, built.proxyLabel)
    } catch (error) {
      outcome = { applied: false, tested: false, error: (error as Error).message }
    }
    if (this.disposed || !this.core.wanted) {
      await this.core.stop('internal')
      this.deferredStartupLabel = null
      this.log.push('action', `内核启动完成后的自动应用被中断（${label}），内核保持停止`)
      return
    }
    if (outcome.applied) {
      this.deferredStartupLabel = null
      this.log.push('action', `内核启动完成，已自动应用当前生效规则（${label}）`)
      return
    }
    const reason = clip(outcome.error ?? '内核拒绝启动', 600)
    this.deferredStartupLabel = null
    this.log.push('error', `内核启动完成后自动应用当前生效规则失败（${label}）：${reason}；已停止内核，等待看门狗按当前规则重启`)
    await this.core.stop('internal')
  }

  /** 当前可用出口：内置三个 + 节点 tag。 */
  exits(): string[] {
    return [...EXIT_BUILTIN, ...this.store.nodes().map((node) => node.tag)]
  }

  /**
   * 出口名 → 展示名。节点出口显示节点的名字，内置出口显示自己。
   *
   * 只用于展示：规则里的 `out` 与内核配置里的 outbound tag 始终是出口名本身。
   */
  exitLabels(): Record<string, string> {
    const labels: Record<string, string> = {}
    for (const node of this.store.nodes()) labels[node.tag] = nodeLabel(node)
    // 内置出口最后写入：节点名字再像 proxy，也不该盖掉它作为默认出口的含义。
    for (const exit of EXIT_BUILTIN) labels[exit] = exit
    return labels
  }

  /** geo 数据文件事实；用于语义检查的 `ext:` 与 `geosite:` 判定。 */
  geoFacts(): GeoFacts {
    const dir = this.config.geoDir
    return {
      dir,
      geositeFile: 'geosite.dat',
      geoipFile: 'geoip.dat',
      hasGeosite: existsSync(join(dir, 'geosite.dat')),
      hasGeoip: existsSync(join(dir, 'geoip.dat')),
      extFile: (file: string, _tag: string) => {
        const target = resolve(dir, file)
        if (target !== resolve(dir) && !target.startsWith(`${resolve(dir)}${sep}`)) return 'outside'
        return existsSync(target) ? 'ok' : 'missing'
      },
    }
  }

  /** 状态视图。 */
  status(): StatusView {
    const now = Date.now()
    const snapshot = this.store.snapshot()
    const effective = effectiveRouting(snapshot.routing, snapshot.temporaryRule, now)
    const enabledRuleCount = effective.rules.filter((rule) => isRuleEffective(rule)).length
    const invalidRuleCount = effective.rules.filter((rule) => rule.invalid === true).length
    const labels = this.exitLabels()
    const temporary = snapshot.temporaryRule
    const temporaryView =
      temporary !== null && isTemporaryRuleActive(temporary, now)
        ? temporaryRuleView(temporary, { labels, now })
        : null
    const geo = this.geoFacts()
    return {
      core: this.core.status(),
      ruleCount: effective.rules.length,
      enabledRuleCount,
      invalidRuleCount,
      nodeCount: snapshot.nodes.length,
      selectedNode: selectedNodeView(snapshot.nodes, snapshot.selectedNode),
      exits: this.exits(),
      exitLabels: labels,
      temporaryRule: temporaryView,
      geo: { dir: this.config.geoDir, hasGeosite: geo.hasGeosite === true, hasGeoip: geo.hasGeoip === true },
      ports: { socks: this.config.socksPort, http: this.config.httpPort },
      traffic: this.trafficRate(),
      usage: { today: this.usage.today(), windowDays: this.usage.windowDays },
      watchdog: this.watchdog.status(),
    }
  }

  /**
   * 内核当前吞吐。采样器只在内核运行时转，所以内核一停就同时得到「没有速率」与停止原因。
   * @returns 上行 / 下行速率快照。
   */
  trafficRate(): TrafficRate {
    if (!this.core.status().running) {
      return { up: null, down: null, upTotal: 0, downTotal: 0, live: false, reason: '内核未运行', sampledAt: null }
    }
    return this.meter.rate()
  }

  /**
   * 最近若干天的每日流量。展示窗口上限是 30 天；账本落盘保留全部历史，不随窗口裁剪。
   * @param days - 想要的天数；省略或非法时用满窗口。
   */
  usageView(days?: number): UsageView {
    const wanted = days === undefined || !Number.isFinite(days) ? USAGE_WINDOW_DAYS : days
    const normalized = Math.max(1, Math.min(Math.floor(wanted), USAGE_WINDOW_DAYS))
    return {
      days: this.usage.window(normalized),
      today: this.usage.today(),
      windowDays: normalized,
      note: '只统计经本插件 SOCKS/HTTP 端口的流量（含直连与代理）；按本机时区的自然日切分，内核重启不归零。',
      ...(this.usage.error === null ? {} : { error: this.usage.error }),
    }
  }

  /** 读当前规则集 + 编译摘要。 */
  read(): RoutingView {
    const now = Date.now()
    const routing = this.store.routing()
    const temporary = this.store.temporaryRule()
    const active = temporary !== null && isTemporaryRuleActive(temporary, now) ? temporary : null
    const effective = effectiveRouting(routing, active, now)
    const compiled = compileRouting(effective, { nodes: this.store.nodes() })
    const exits = this.exits()
    const labels = this.exitLabels()
    return {
      default: routing.default,
      rules: routing.rules,
      temporaryRule: active === null ? null : temporaryRuleView(active, { labels, now }),
      exits,
      exitLabels: labels,
      compiled: { ruleCount: compiled.rules.length, skipped: compiled.skipped },
      diagnostics: checkSemantics(
        effective,
        { exits, labels, geo: this.geoFacts(), sniffing: true },
      ),
    }
  }

  /**
   * 校验一份候选规则集，不落盘、不重启。
   *
   * 形状与语义一次报全：即使形状有 error 也继续跑语义检查，调用方不用「先修形状、再发现
   * 出口写错」来回两轮。语义检查对任意 JSON 都安全，不会因为形状问题抛错；形状没通过时
   * 不尝试编译。
   *
   * 默认按生效上下文校验：当前未过期的临时规则会排在候选永久规则之前，一起查形状、语义
   * 与编译；`options.temporaryRule` 可以显式换成另一条规则，或传 `null` 不叠加临时规则
   * （临时规则写入校验就靠它避开旧规则，不让旧规则污染新规则的检查）。
   * @param candidate - 候选永久规则集（或任意待校验 JSON）。
   * @param options - 覆盖临时规则与判定时刻；省略则用当前生效的临时规则与当前时间。
   */
  check(candidate: unknown, options: CheckOptions = {}): CheckResult {
    const now = options.now ?? Date.now()
    const temporary = options.temporaryRule === undefined ? this.store.temporaryRule() : options.temporaryRule
    const active = temporary !== null && isTemporaryRuleActive(temporary, now) ? temporary : null
    const effective = composeCandidateWithTemporary(candidate, active)
    const permanentRules = isPlainObject(candidate) && Array.isArray(candidate.rules) ? (candidate.rules as Rule[]) : []
    const shape = validateRoutingShape(effective)
    const shapeOk = shape.every((entry) => entry.severity !== 'error')
    const exits = this.exits()
    const labels = this.exitLabels()
    const diagnostics = [...shape, ...checkSemantics(effective, { exits, labels, geo: this.geoFacts(), sniffing: true })]
    const temporaryView = active === null ? null : temporaryRuleView(active, { labels, now })
    const routing = asRouting(effective)
    // 编译要求结构完整（规则一定有 match），所以形状没过就不编译。
    if (routing === undefined || !shapeOk) {
      return { valid: false, diagnostics, exits, exitLabels: labels, rules: permanentRules, compiled: null, temporaryRule: temporaryView }
    }
    const compiled = compileRouting(routing, { nodes: this.store.nodes() })
    return {
      valid: diagnostics.every((entry) => entry.severity !== 'error'),
      diagnostics,
      exits,
      exitLabels: labels,
      rules: permanentRules,
      compiled,
      temporaryRule: temporaryView,
    }
  }

  /**
   * 最近连接：查询内核访问日志，回答「某个域名/IP 实际走了哪个出口」。
   * 内核停止后仍返回本次会话已有的记录，只把 `live` 置 false 并说明原因。
   * @param query - 过滤条件；字段之间是「且」。
   */
  traffic(query: TrafficQuery = {}): TrafficView {
    const stats = this.access.stats()
    const running = this.core.status().running
    const live = this.config.accessLog && running && stats.following
    let reason: string | undefined
    if (!live) {
      if (!this.config.accessLog) reason = '访问日志已关闭（accessLog: false）'
      else if (!running) reason = '内核未运行：以下是本次会话已有的记录'
      else if (stats.lastError !== null) reason = `访问日志读取失败：${stats.lastError}`
      else reason = '访问日志未在跟随'
    }
    return this.access.query(query, {
      labels: this.exitLabels(),
      exits: this.exits(),
      live,
      ...(reason === undefined ? {} : { reason }),
      file: this.config.accessLogPath,
    })
  }

  /** 仿真一条流量。 */
  explain(flow: Flow): ExplainResult {
    const effective = this.effectiveRouting()
    const built = this.buildEffectiveConfig(effective)
    const routing = built.config['routing'] as { domainStrategy?: string } | undefined
    return explainFlow(effective, flow, {
      domainStrategy: routing?.domainStrategy ?? 'IPIfNonMatch',
      labels: this.exitLabels(),
    })
  }

  /**
   * 按请求算出候选规则集，不落盘。write 与 check 共用，保证「先校验再写」两次调用
   * 得到的是同一个结果。
   * @param request - 与工具参数同构的请求。
   */
  candidateFor(request: RoutingWriteRequest): {
    routing: unknown
    changes: RoutingWriteResult['changes']
    error?: Diagnostic
  } {
    const stored = this.store.routing()
    if (request.mode === 'replace') {
      if (request.routing === undefined) {
        return {
          routing: stored,
          changes: null,
          error: {
            severity: 'error',
            code: 'request/routing-missing',
            path: 'routing',
            message: 'mode=replace 时必须提供 routing（完整的 { default, rules }）',
          },
        }
      }
      return { routing: normalizeRuleInvalidFlags(request.routing, stored), changes: null }
    }
    const patched = applyRoutingPatch(stored, {
      upsert: Array.isArray(request.upsert) ? (request.upsert as Rule[]) : undefined,
      delete: Array.isArray(request.delete) ? request.delete : undefined,
      ...(request.default === undefined ? {} : { default: request.default }),
    })
    return { routing: normalizeRuleInvalidFlags(patched.routing, stored), changes: patched.changes }
  }

  /**
   * 按请求算出候选规则集 → 校验 → （可选）应用。
   *
   * 只改永久规则；当前生效的临时规则保持不变，校验与内核应用都按「临时规则在前 + 候选 /
   * 保存后的永久规则」的生效顺序进行。与临时规则操作、到期清理、订阅移除共用一把互斥锁。
   * @param request - 与工具参数同构的请求。
   * @param signal - 取消信号；中止时停止在途的内核校验 / 重启并回滚规则。
   */
  async write(request: RoutingWriteRequest, signal?: AbortSignal): Promise<RoutingWriteResult> {
    return await this.runRuleMutation(signal, () => this.writeLocked(request, signal))
  }

  /** `write` 的串行主体；调用时已持有规则互斥锁。 */
  private async writeLocked(request: RoutingWriteRequest, signal?: AbortSignal): Promise<RoutingWriteResult> {
    throwIfAborted(signal)
    const current = this.store.routing()
    const built = this.candidateFor(request)
    if (built.error !== undefined) {
      return {
        saved: false,
        applied: false,
        changes: null,
        diagnostics: [built.error],
        core: null,
        message: '没有提供 routing',
        routing: current,
        temporaryRule: this.activeTemporaryRuleView(),
      }
    }
    const candidate = asRouting(built.routing) ?? (built.routing as Routing)
    let changes: RoutingWriteResult['changes'] = built.changes

    const check = this.check(candidate)
    if (!check.valid) {
      return {
        saved: false,
        applied: false,
        changes,
        diagnostics: check.diagnostics,
        core: null,
        message: '规则没有保存：有 error 级诊断',
        routing: current,
        temporaryRule: this.activeTemporaryRuleView(),
      }
    }

    if (changes === null) {
      changes = {
        added: [],
        replaced: [],
        removed: [],
        defaultChanged: current.default !== candidate.default,
        total: candidate.rules.length,
      }
    }

    await this.store.setRouting(candidate)
    this.log.push('action', `规则已保存：${describeChanges(changes)}${request.reason === undefined ? '' : `（${request.reason}）`}`)

    if (request.apply === false) {
      return {
        saved: true,
        applied: false,
        changes,
        diagnostics: check.diagnostics,
        core: null,
        message: '规则已保存；apply=false，没有重启内核',
        routing: candidate,
        temporaryRule: this.activeTemporaryRuleView(),
      }
    }

    const selected = this.store.selectedNode()
    if (selected === null) {
      return {
        saved: true,
        applied: false,
        changes,
        diagnostics: check.diagnostics,
        core: null,
        message: '规则已保存；还没有选中的节点，所以没有重启内核（先导入订阅并选一个节点）',
        routing: candidate,
        temporaryRule: this.activeTemporaryRuleView(),
      }
    }

    let restored = false
    const restore = async (reason: string): Promise<void> => {
      if (restored) return
      restored = true
      await this.store.setRouting(current)
      this.log.push('error', `应用失败，规则已回滚：${reason}`)
    }
    try {
      const binary = await this.core.resolveBinary(false, signal)
      throwIfAborted(signal)
      if (binary.path === null) {
        return {
          saved: true,
          applied: false,
          changes,
          diagnostics: check.diagnostics,
          core: null,
          message: `规则已保存；${binary.error ?? '没有可用的 xray 可执行文件'}，所以没有应用到内核`,
          routing: candidate,
          temporaryRule: this.activeTemporaryRuleView(),
        }
      }

      const config = this.buildConfig(candidate)
      const outcome = await this.core.apply(config.config, config.proxyLabel, signal)
      if (outcome.applied) {
        this.log.push('action', '新规则已应用到内核')
        return {
          saved: true,
          applied: true,
          changes,
          diagnostics: check.diagnostics,
          core: outcome,
          message: '规则已保存并应用，内核重启完成',
          routing: candidate,
          temporaryRule: this.activeTemporaryRuleView(),
        }
      }

      // 应用失败：把规则回滚到应用前的样子，内核侧由 CoreManager 自己回滚。
      await restore(outcome.error ?? '未知原因')
      throwIfAborted(signal)
      return {
        saved: false,
        applied: false,
        changes,
        diagnostics: check.diagnostics,
        core: outcome,
        message: `规则已回滚：${clip(outcome.error ?? '内核拒绝启动', 600)}`,
        routing: current,
        temporaryRule: this.activeTemporaryRuleView(),
      }
    } catch (error) {
      await restore((error as Error).message)
      throw error
    }
  }

  /**
   * 设置或清除唯一一条临时规则（排在永久规则之前，按绝对到期时刻自动失效）。
   *
   * `set`：先校验 TTL（整数 1..604800 秒）与规则形状 / 语义 / 编译，把新规则落到独立记录
   * 并重置到期定时器；内核在跑时立即应用生效规则，应用失败回滚到上一条临时状态（内核侧由
   * CoreManager 回滚）；内核正在启动时先保存，等启动落定到 running 后自动应用（启动失败则
   * 保持已保存状态）；内核未运行只保存并说明。`clear`：移除生效中的临时记录并取消定时器；
   * 内核在跑时应用去掉临时规则后的配置，失败恢复原记录与定时器；正在启动时等启动落定后自动
   * 应用；没有生效规则时幂等成功。
   * @param request - `action` 与 set 的 `match` / `out` / `ttlSeconds`，可选 `name` / `reason`。
   * @param signal - 取消信号；排队等待、校验与内核应用期间都会检查。
   */
  async temporaryRule(request: TemporaryRuleRequest, signal?: AbortSignal): Promise<TemporaryRuleResult> {
    return await this.runRuleMutation(signal, () => this.temporaryRuleLocked(request, signal))
  }

  /** `temporaryRule` 的串行主体；调用时已持有规则互斥锁。 */
  private async temporaryRuleLocked(request: TemporaryRuleRequest, signal?: AbortSignal): Promise<TemporaryRuleResult> {
    throwIfAborted(signal)
    const now = Date.now()
    const labels = this.exitLabels()
    const previousRecord = this.activeTemporaryRuleRecord(now)
    const previousView = previousRecord === null ? null : temporaryRuleView(previousRecord, { labels, now })
    const action = isPlainObject(request) ? request.action : undefined
    if (action !== 'set' && action !== 'clear') {
      return {
        ok: false,
        saved: false,
        applied: false,
        temporaryRule: this.activeTemporaryRuleView(),
        previousTemporaryRule: previousView,
        diagnostics: [{
          severity: 'error',
          code: 'temporary/action-invalid',
          path: 'action',
          message: 'action 只能是 set 或 clear',
        }],
        core: null,
        message: '临时规则请求无效：action 只能是 set 或 clear',
        routing: this.effectiveRouting(),
      }
    }

    if (action === 'clear') {
      if (previousRecord === null) {
        return {
          ok: true,
          saved: false,
          applied: false,
          temporaryRule: null,
          previousTemporaryRule: null,
          diagnostics: [],
          core: null,
          message: '当前没有生效中的临时规则，无需清除',
          routing: this.effectiveRouting(),
        }
      }

      await this.store.deleteTemporaryRule()
      this.clearTemporaryTimer()
      const state = this.core.status().state
      if (state === 'starting') this.scheduleDeferredStartupApply('临时规则清除')
      if (state !== 'running') {
        const message = state === 'starting'
          ? `临时规则已清除（${describeTemporaryRule(previousRecord, labels)}）；内核正在启动，启动完成后会自动应用到内核`
          : `临时规则已清除（${describeTemporaryRule(previousRecord, labels)}）；内核未运行，只保存了状态，重启内核后生效`
        this.log.push('action', message)
        return {
          ok: true,
          saved: true,
          applied: false,
          temporaryRule: null,
          previousTemporaryRule: previousView,
          diagnostics: [],
          core: null,
          message,
          routing: this.effectiveRouting(),
        }
      }

      let restored = false
      const restore = async (reason: string): Promise<void> => {
        if (restored) return
        restored = true
        await this.store.putTemporaryRule(previousRecord)
        this.armTemporaryTimer()
        this.log.push('error', `清除临时规则应用失败，已恢复原临时规则：${reason}`)
      }
      try {
        const binary = await this.core.resolveBinary(false, signal)
        throwIfAborted(signal)
        if (binary.path === null) {
          const message = `临时规则已清除；${binary.error ?? '没有可用的 xray 可执行文件'}，所以没有应用到内核`
          this.log.push('action', message)
          return {
            ok: true,
            saved: true,
            applied: false,
            temporaryRule: null,
            previousTemporaryRule: previousView,
            diagnostics: [],
            core: null,
            message,
            routing: this.effectiveRouting(),
          }
        }
        const config = this.buildConfig()
        const outcome = await this.core.apply(config.config, config.proxyLabel, signal)
        if (outcome.applied) {
          const message = `临时规则已清除并应用（${describeTemporaryRule(previousRecord, labels)}）`
          this.log.push('action', message)
          return {
            ok: true,
            saved: true,
            applied: true,
            temporaryRule: null,
            previousTemporaryRule: previousView,
            diagnostics: [],
            core: outcome,
            message,
            routing: this.effectiveRouting(),
          }
        }
        await restore(outcome.error ?? '未知原因')
        throwIfAborted(signal)
        return {
          ok: false,
          saved: false,
          applied: false,
          temporaryRule: this.activeTemporaryRuleView(),
          previousTemporaryRule: previousView,
          diagnostics: [],
          core: outcome,
          message: `临时规则未清除，已恢复原状态：${clip(outcome.error ?? '内核拒绝启动', 600)}`,
          routing: this.effectiveRouting(),
        }
      } catch (error) {
        await restore((error as Error).message)
        throw error
      }
    }

    const ttlSeconds = request.ttlSeconds
    if (!isValidTemporaryRuleTtl(ttlSeconds)) {
      return {
        ok: false,
        saved: false,
        applied: false,
        temporaryRule: this.activeTemporaryRuleView(),
        previousTemporaryRule: previousView,
        diagnostics: [{
          severity: 'error',
          code: 'temporary/ttl-invalid',
          path: 'ttlSeconds',
          message: `ttlSeconds 必须是 ${TEMPORARY_RULE_TTL_MIN_SECONDS}–${TEMPORARY_RULE_TTL_MAX_SECONDS} 之间的整数（秒）`,
        }],
        core: null,
        message: '临时规则没有保存：ttlSeconds 不合法',
        routing: this.effectiveRouting(),
      }
    }

    const permanent = this.store.routing()
    const stored = this.store.temporaryRule()
    const existingIds = permanent.rules.map((rule) => rule.id)
    if (stored !== null) existingIds.push(stored.id)
    const rawName: unknown = request.name
    const outForName = typeof request.out === 'string' ? request.out : ''
    const name = rawName === undefined
      ? defaultTemporaryRuleName(outForName)
      : (rawName as string)
    const record: TemporaryRuleRecord = {
      id: generateTemporaryRuleId(existingIds),
      name,
      match: request.match as Match,
      out: request.out as string,
      createdAt: now,
      expiresAt: now + ttlSeconds * 1000,
    }

    // 用新记录覆盖校验上下文里的临时规则：旧临时规则不参与，新规则作为生效第一条一起过关。
    const check = this.check(permanent, { temporaryRule: record, now })
    if (!check.valid) {
      return {
        ok: false,
        saved: false,
        applied: false,
        temporaryRule: this.activeTemporaryRuleView(),
        previousTemporaryRule: previousView,
        diagnostics: check.diagnostics,
        core: null,
        message: '临时规则没有保存：有 error 级诊断',
        routing: this.effectiveRouting(),
      }
    }

    await this.store.putTemporaryRule(record)
    this.armTemporaryTimer()
    const reason = typeof request.reason === 'string' && request.reason.trim() !== '' ? `（${request.reason}）` : ''
    this.log.push('action', `临时规则已保存：${describeTemporaryRule(record, labels)}${reason}`)

    const state = this.core.status().state
    if (state === 'starting') this.scheduleDeferredStartupApply('临时规则设置')
    if (state !== 'running') {
      const message = state === 'starting'
        ? `临时规则已保存（${describeTemporaryRule(record, labels)}）；内核正在启动，启动完成后会自动应用到内核`
        : `临时规则已保存（${describeTemporaryRule(record, labels)}）；内核未运行，只保存了状态，重启内核后生效`
      return {
        ok: true,
        saved: true,
        applied: false,
        temporaryRule: this.activeTemporaryRuleView(),
        previousTemporaryRule: previousView,
        diagnostics: check.diagnostics,
        core: null,
        message,
        routing: this.effectiveRouting(),
      }
    }

    let restored = false
    const restore = async (reason: string): Promise<void> => {
      if (restored) return
      restored = true
      if (previousRecord === null) await this.store.deleteTemporaryRule()
      else await this.store.putTemporaryRule(previousRecord)
      this.armTemporaryTimer()
      this.log.push('error', `临时规则应用失败，已恢复原状态：${reason}`)
    }
    try {
      const binary = await this.core.resolveBinary(false, signal)
      throwIfAborted(signal)
      if (binary.path === null) {
        const message = `临时规则已保存；${binary.error ?? '没有可用的 xray 可执行文件'}，所以没有应用到内核`
        return {
          ok: true,
          saved: true,
          applied: false,
          temporaryRule: this.activeTemporaryRuleView(),
          previousTemporaryRule: previousView,
          diagnostics: check.diagnostics,
          core: null,
          message,
          routing: this.effectiveRouting(),
        }
      }

      const config = this.buildConfig(permanent)
      const outcome = await this.core.apply(config.config, config.proxyLabel, signal)
      if (outcome.applied) {
        this.log.push('action', `临时规则已应用到内核：${describeTemporaryRule(record, labels)}`)
        return {
          ok: true,
          saved: true,
          applied: true,
          temporaryRule: this.activeTemporaryRuleView(),
          previousTemporaryRule: previousView,
          diagnostics: check.diagnostics,
          core: outcome,
          message: `临时规则已保存并应用（${describeTemporaryRule(record, labels)}）`,
          routing: this.effectiveRouting(),
        }
      }

      await restore(outcome.error ?? '未知原因')
      throwIfAborted(signal)
      return {
        ok: false,
        saved: false,
        applied: false,
        temporaryRule: this.activeTemporaryRuleView(),
        previousTemporaryRule: previousView,
        diagnostics: check.diagnostics,
        core: outcome,
        message: `临时规则未生效，已回滚：${clip(outcome.error ?? '内核拒绝启动', 600)}`,
        routing: this.effectiveRouting(),
      }
    } catch (error) {
      await restore((error as Error).message)
      throw error
    }
  }

  /**
   * 生成整份内核配置。传入的是永久规则集（默认取库里当前那份），会自动按当前时刻叠加
   * 尚未过期的临时规则 —— 所有内核启动 / 重启路径都经过这里，拿到的都是生效规则。
   */
  buildConfig(routing: Routing = this.store.routing()): ReturnType<typeof buildXrayConfig> {
    return this.buildEffectiveConfig(this.effectiveRoutingOf(routing))
  }

  /** 按已经合成好的生效规则集生成整份内核配置。 */
  private buildEffectiveConfig(routing: Routing): ReturnType<typeof buildXrayConfig> {
    return buildXrayConfig({
      routing,
      nodes: this.store.nodes(),
      selectedNode: this.store.selectedNode(),
      socksPort: this.config.socksPort,
      httpPort: this.config.httpPort,
      accessLogPath: this.config.accessLog ? this.config.accessLogPath : null,
      statsSocketPath: this.config.statsSocketPath,
    })
  }

  /**
   * 启动后、自动启动前的幂等归一化：修正历史多订阅、孤儿节点、nodeCount 与悬空选中。
   *
   * - 多条订阅保留 updatedAt 最新一条（并列按 addedAt、id），其余订阅及其节点删除，
   *   引用被删出口的规则失效、default 兜底、受影响临时规则清除。
   * - 只清理被删订阅名下与 subscriptionId 指向不存在订阅的孤儿节点；没有 subscriptionId 的
   *   独立节点（如 keepNodes 留下的）保留。
   * - 节点数、选中节点修正为与库存一致；重复调用不再产生写入。
   */
  async normalizeState(): Promise<void> {
    await this.runRuleMutation(undefined, () => this.normalizeStateLocked())
  }

  /** `normalizeState` 的串行主体；调用时已持有规则互斥锁。 */
  private async normalizeStateLocked(): Promise<void> {
    const now = Date.now()
    const subscriptions = this.store.subscriptions()
    const nodes = this.store.nodes()
    const current = this.store.routing()
    const selectedId = this.store.selectedNode()
    const storedTemporary = this.store.temporaryRule()
    const activeTemporary = storedTemporary !== null && isTemporaryRuleActive(storedTemporary, now) ? storedTemporary : null

    const kept =
      subscriptions.length > 1
        ? [...subscriptions].sort(compareSubscriptions)[0] ?? null
        : subscriptions[0] ?? null
    const removedSubscriptions = subscriptions.filter((record) => record.id !== kept?.id)
    const keptId = kept?.id
    // 独立节点（无 subscriptionId）始终保留；只清理被删订阅名下与指向不存在订阅的孤儿节点。
    const isOrphan = (node: ProxyNode): boolean => node.subscriptionId !== undefined && node.subscriptionId !== keptId
    const removedNodes = nodes.filter(isOrphan)
    const remainingNodes = nodes.filter((node) => !isOrphan(node))
    const removedExits = new Set(removedNodes.map((node) => node.tag))

    let nextRouting = current
    let routingChanged = false
    let invalidated: { id: string; path: string; previousOut: string }[] = []
    let previousDefault: string | null = null
    if (removedExits.size > 0) {
      const invalidation = invalidateRulesForExits(current, removedExits)
      nextRouting = invalidation.routing
      invalidated = invalidation.affected
      routingChanged = invalidated.length > 0
    }

    let nextSelected = selectedId
    let selectionMoved = false
    if (selectedId !== null && !remainingNodes.some((node) => node.id === selectedId)) {
      nextSelected = remainingNodes[0]?.id ?? null
      selectionMoved = true
    }

    if (removedExits.size > 0 && removedExits.has(nextRouting.default)) {
      const fallback = remainingNodes.length > 0 && nextSelected !== null ? 'proxy' : 'direct'
      const rewritten = rewriteDefaultForRemovedExit(nextRouting, removedExits, fallback)
      nextRouting = rewritten.routing
      previousDefault = rewritten.previousDefault
      if (previousDefault !== null) routingChanged = true
    }

    const temporaryRuleAffected = activeTemporary !== null && removedExits.has(activeTemporary.out)
    let temporaryRuleCleared = false
    const keptNodeCount = keptId === undefined ? 0 : remainingNodes.filter((node) => node.subscriptionId === keptId).length
    const countChanged = kept !== null && kept.nodeCount !== keptNodeCount

    if (routingChanged) await this.store.setRouting(nextRouting)
    if (temporaryRuleAffected && activeTemporary !== null) {
      await this.store.deleteTemporaryRule()
      this.clearTemporaryTimer()
      temporaryRuleCleared = true
    }
    if (removedNodes.length > 0) await this.store.deleteNodes(removedNodes.map((node) => node.id))
    if (removedSubscriptions.length > 0) {
      await this.store.deleteSubscriptions(removedSubscriptions.map((record) => record.id))
    }
    if (countChanged && kept !== null) {
      await this.store.putSubscription({ ...kept, nodeCount: keptNodeCount })
    }
    if (selectionMoved) await this.store.selectNode(nextSelected)

    // 延迟缓存只保留仍在库存里的节点；裁剪失败只记日志，不影响归一化本身。
    const cacheChanged = await this.pruneLatencyCache(remainingNodes)

    const changed = routingChanged || temporaryRuleCleared || removedNodes.length > 0 || removedSubscriptions.length > 0 || countChanged || selectionMoved || cacheChanged
    if (!changed) return
    const parts: string[] = []
    if (kept !== null) parts.push(`保留订阅「${kept.name}」`)
    if (removedSubscriptions.length > 0) parts.push(`删除旧订阅 ${removedSubscriptions.length} 个`)
    if (removedNodes.length > 0) parts.push(`删除孤儿/多余节点 ${removedNodes.length} 个`)
    if (invalidated.length > 0) parts.push(`标记 ${invalidated.length} 条规则失效`)
    if (previousDefault !== null) parts.push(`默认出口由「${previousDefault}」改为「${nextRouting.default}」`)
    if (temporaryRuleCleared && activeTemporary !== null) parts.push(`清除受影响临时规则 #${activeTemporary.id}`)
    if (countChanged) parts.push(`修正订阅节点数`)
    if (selectionMoved) parts.push(nextSelected === null ? '清除悬空选中' : '修正悬空选中')
    if (cacheChanged) parts.push('清理延迟缓存')
    this.log.push('action', `启动归一化：${parts.join('；')}`)
  }

  /** 生成失败结果，字段齐全，避免调用方处理半套形状。 */
  private subscriptionFailure(message: string, extra: Partial<SubscriptionResult> = {}): SubscriptionResult {
    return {
      added: 0,
      updated: 0,
      skipped: 0,
      errors: [],
      subscription: null,
      sample: [],
      removedSubscriptions: [],
      removedNodeCount: 0,
      invalidatedRules: [],
      previousDefault: null,
      temporaryRuleAffected: false,
      temporaryRuleCleared: false,
      selectedNode: selectedNodeView(this.store.nodes(), this.store.selectedNode()),
      diagnostics: [],
      message,
      ...extra,
    }
  }

  /**
   * 尽力回滚一次失败的订阅替换。任何一步失败都只记录日志，不掩盖原始异常。
   * @param snapshot - 替换开始前的完整状态。
   * @param details - 本次替换已写入/清除的标识，用于精确撤销。
   */
  private async rollbackSubscriptionReplacement(
    snapshot: {
      routing: Routing
      selectedNode: string | null
      nodes: ProxyNode[]
      subscriptions: SubscriptionRecord[]
      temporaryRule: TemporaryRuleRecord | null
    },
    details: { newSubscriptionId: string; newNodeIds: string[]; temporaryRuleCleared: boolean },
  ): Promise<void> {
    const errors: string[] = []
    const attempt = async (label: string, action: () => Promise<unknown>): Promise<void> => {
      try {
        await action()
      } catch (error) {
        errors.push(`${label}：${(error as Error).message}`)
      }
    }
    await attempt('删除新订阅', () => this.store.deleteSubscription(details.newSubscriptionId))
    if (details.newNodeIds.length > 0) {
      await attempt('删除新节点', () => this.store.deleteNodes(details.newNodeIds))
    }
    await attempt('恢复旧节点', async () => {
      for (const node of snapshot.nodes) await this.store.putNode(node)
    })
    await attempt('恢复旧订阅', async () => {
      for (const record of snapshot.subscriptions) await this.store.putSubscription(record)
    })
    await attempt('恢复规则', () => this.store.setRouting(snapshot.routing))
    await attempt('恢复选中节点', () => this.store.selectNode(snapshot.selectedNode))
    if (details.temporaryRuleCleared) {
      if (snapshot.temporaryRule === null) {
        await attempt('删除临时规则', () => this.store.deleteTemporaryRule())
      } else {
        await attempt('恢复临时规则', () => this.store.putTemporaryRule(snapshot.temporaryRule!))
      }
      this.armTemporaryTimer()
    }
    if (errors.length > 0) {
      this.log.push('error', `订阅替换回滚未完全成功：${errors.join('；')}`)
    }
  }

  /**
   * 导入一个订阅并替换现有订阅：给 URL 就取一次，给文本就直接解析。
   * URL 用完即弃，只把脱敏后的来源写进记录。
   *
   * 下载与解析在锁外完成，至少解析出 1 个节点后才进入锁内替换。锁内重新读取状态，
   * 删除全部旧订阅与旧节点（含独立节点），新节点以空库存分配 id/tag，选中新订阅第一个节点；
   * 引用旧节点 tag 的规则保留原 out/enabled 并标记 invalid，default 改写为 proxy/direct，
   * 受影响临时规则清除。预校验失败或写库异常会保留/尽力恢复旧状态。不自动重启内核。
   * @param input - URL 或订阅原文与可选名字。
   * @param signal - 取消信号；中止时中断正在进行的下载并抛取消原因。
   */
  async addSubscription(input: { url?: string; text?: string; name?: string }, signal?: AbortSignal): Promise<SubscriptionResult> {
    throwIfAborted(signal)
    let body = input.text ?? ''
    let source = '粘贴的文本'
    let name = input.name ?? ''
    if (typeof input.url === 'string' && input.url !== '') {
      source = redactUrl(input.url)
      if (name === '') name = hostOf(input.url)
      try {
        const timeout = AbortSignal.timeout(SUBSCRIPTION_FETCH_TIMEOUT_MS)
        const response = await fetch(input.url, {
          signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
          headers: { 'user-agent': 'dsh-proxy-routing/0.1' },
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        body = await response.text()
      } catch (error) {
        if (signal?.aborted === true) throw abortError(signal)
        return this.subscriptionFailure(`取订阅失败：${(error as Error).message}`)
      }
    }
    if (body.trim() === '') {
      return this.subscriptionFailure('没有可解析的内容：请给 url 或 text')
    }
    throwIfAborted(signal)

    const parsed = parseSubscription(body)
    if (parsed.nodes.length === 0) {
      return this.subscriptionFailure(
        parsed.errors.length === 0 ? '没有解析到任何节点' : `没有解析到节点：${parsed.errors[0]?.reason ?? ''}`,
        { errors: parsed.errors.slice(0, 10) },
      )
    }

    return await this.runRuleMutation(signal, () => this.addSubscriptionLocked(parsed, { source, name }, signal))
  }

  /** `addSubscription` 的锁内主体；重新读取状态后执行完整替换。 */
  private async addSubscriptionLocked(
    parsed: ReturnType<typeof parseSubscription>,
    meta: { source: string; name: string },
    signal?: AbortSignal,
  ): Promise<SubscriptionResult> {
    throwIfAborted(signal)
    const current = this.store.routing()
    const oldNodes = this.store.nodes()
    const oldSubscriptions = this.store.subscriptions()
    const oldSelected = this.store.selectedNode()
    const now = Date.now()
    const storedTemporary = this.store.temporaryRule()
    const activeTemporary = storedTemporary !== null && isTemporaryRuleActive(storedTemporary, now) ? storedTemporary : null
    const removedExits = new Set(oldNodes.map((node) => node.tag))

    const subscriptionId = `sub-${meta.name === '' ? now.toString(36) : slugKey(meta.name)}`
    const created = assignIdentities(parsed.nodes, []).map((node) => ({ ...node, subscriptionId }))
    const first = created[0]
    const invalidation = invalidateRulesForExits(current, removedExits)
    let nextRouting = invalidation.routing
    const fallback = created.length > 0 ? 'proxy' : 'direct'
    const defaultRewrite = rewriteDefaultForRemovedExit(nextRouting, removedExits, fallback)
    nextRouting = defaultRewrite.routing
    const previousDefault = defaultRewrite.previousDefault
    const temporaryRuleAffected = activeTemporary !== null && removedExits.has(activeTemporary.out)

    const check = this.check(nextRouting, { temporaryRule: temporaryRuleAffected ? null : activeTemporary, now })
    if (!check.valid) {
      const firstError = check.diagnostics.find((entry) => entry.severity === 'error')
      return this.subscriptionFailure(
        `订阅未替换：改写后的规则仍有 error（${firstError?.message ?? '未知原因'}）`,
        { diagnostics: check.diagnostics },
      )
    }

    const record: SubscriptionRecord = {
      id: subscriptionId,
      name: meta.name === '' ? subscriptionId : meta.name,
      source: meta.source,
      addedAt: now,
      updatedAt: now,
      nodeCount: created.length,
    }
    const diagnostics: Diagnostic[] = invalidation.affected.map((entry) => ({
      severity: 'warning' as const,
      code: 'subscription/rule-invalidated',
      path: entry.path,
      message: `出口 "${entry.previousOut}" 随旧订阅替换失效，规则 #${entry.id} 已标记为失效；改到可用出口并显式传 invalid:false 后才生效`,
      ruleId: entry.id,
    }))
    if (temporaryRuleAffected && activeTemporary !== null) {
      diagnostics.push({
        severity: 'warning',
        code: 'subscription/temporary-rule-cleared',
        path: 'temporaryRule',
        message: `临时规则 #${activeTemporary.id} 的出口 "${activeTemporary.out}" 随旧订阅替换失效，已清除临时规则并取消到期定时器`,
        ruleId: activeTemporary.id,
      })
    }

    const snapshot = {
      routing: deepClone(current),
      selectedNode: oldSelected,
      nodes: oldNodes,
      subscriptions: oldSubscriptions,
      temporaryRule: activeTemporary,
    }
    let temporaryRuleCleared = false
    const newNodeIds: string[] = []
    try {
      throwIfAborted(signal)
      if (invalidation.affected.length > 0 || previousDefault !== null) {
        await this.store.setRouting(nextRouting)
      }
      if (temporaryRuleAffected && activeTemporary !== null) {
        throwIfAborted(signal)
        await this.store.deleteTemporaryRule()
        this.clearTemporaryTimer()
        temporaryRuleCleared = true
      }
      if (oldNodes.length > 0) {
        throwIfAborted(signal)
        await this.store.deleteNodes(oldNodes.map((node) => node.id))
      }
      if (oldSubscriptions.length > 0) {
        throwIfAborted(signal)
        await this.store.deleteSubscriptions(oldSubscriptions.map((entry) => entry.id))
      }
      for (const node of created) {
        throwIfAborted(signal)
        await this.store.putNode(node)
        newNodeIds.push(node.id)
      }
      throwIfAborted(signal)
      await this.store.putSubscription(record)
      throwIfAborted(signal)
      await this.store.selectNode(first?.id ?? null)
      throwIfAborted(signal)
    } catch (error) {
      await this.rollbackSubscriptionReplacement(
        snapshot,
        { newSubscriptionId: subscriptionId, newNodeIds, temporaryRuleCleared },
      )
      throw error
    }

    // 替换成功后再裁剪延迟缓存：同 id 的新节点保留缓存，已消失的 id 丢弃；
    // 放在事务之外，回滚/失败路径不会留下裁剪结果。
    await this.pruneLatencyCache(created)

    const parts: string[] = []
    if (oldSubscriptions.length > 0 || oldNodes.length > 0) {
      parts.push(`导入并替换完成：删除旧订阅 ${oldSubscriptions.length} 个、旧节点 ${oldNodes.length} 个，新增 ${created.length} 个节点`)
    } else {
      parts.push(`导入完成：新增 ${created.length} 个节点`)
    }
    if (invalidation.affected.length > 0) {
      parts.push(`${invalidation.affected.length} 条规则引用旧节点出口，已标记为失效（${invalidation.affected.map((entry) => entry.id).join('、')}）`)
    }
    if (previousDefault !== null) parts.push(`默认出口由「${previousDefault}」改为「${nextRouting.default}」`)
    if (temporaryRuleCleared && activeTemporary !== null) {
      parts.push(`临时规则 #${activeTemporary.id} 指向已删除出口，已清除并取消到期定时器`)
    }
    if (parsed.errors.length > 0) parts.push(`${parsed.errors.length} 行无法解析`)
    parts.push('不自动重启内核，重启后生效')
    const message = parts.join('；')
    this.log.push('action', `订阅已导入：${message}（来源 ${meta.source}）`)

    return {
      added: created.length,
      updated: 0,
      skipped: parsed.errors.length,
      errors: parsed.errors.slice(0, 10),
      subscription: record,
      sample: created.slice(0, 5).map(redactNode),
      removedSubscriptions: oldSubscriptions,
      removedNodeCount: oldNodes.length,
      invalidatedRules: invalidation.affected.map((entry) => entry.id),
      previousDefault,
      temporaryRuleAffected,
      temporaryRuleCleared,
      selectedNode: selectedNodeView(created, first?.id ?? null),
      diagnostics,
      message,
    }
  }

  /**
   * 移除一份订阅：默认连同它导入的节点一起删；`keepNodes: true` 只删记录。
   *
   * 删节点会让出口消失，所以先查规则：还有规则或 `default` 指向这些出口时，不带 `force` 就
   * 拒绝，并把这些规则原样报回去。带 `force` 时把受影响的规则标记为失效（保留原 `out` 与
   * `enabled`），`default` 改写为仍然可用的 `proxy`（没有节点时 `direct`），这样规则集仍
   * 然通过校验，用户可以之后改好出口并用 `invalid: false` 修复。生效中的临时规则也指向
   * 被删出口时同样拒绝；`force` 下删除它的记录并取消到期定时器，不留下指向不存在出口的
   * 临时规则。
   *
   * 内核不会自动重启：删除只改库，内核仍是删除前的配置；重启后才生效。
   * @param input - 订阅 id / 名字与 keepNodes / force 选项。
   * @param signal - 取消信号；开始改库前检查，已取消则什么都不改。
   */
  async removeSubscription(input: SubscriptionRemovalRequest, signal?: AbortSignal): Promise<SubscriptionRemovalResult> {
    return await this.runRuleMutation(signal, () => this.removeSubscriptionLocked(input, signal))
  }

  /** `removeSubscription` 的串行主体；调用时已持有规则互斥锁。 */
  private async removeSubscriptionLocked(input: SubscriptionRemovalRequest, signal?: AbortSignal): Promise<SubscriptionRemovalResult> {
    throwIfAborted(signal)
    const key = typeof input.id === 'string' ? input.id.trim() : ''
    const subscriptions = this.store.subscriptions()
    const record =
      key === ''
        ? undefined
        : subscriptions.find((entry) => entry.id === key) ?? subscriptions.find((entry) => entry.name === key)
    const nodes = this.store.nodes()
    const current = this.store.routing()
    const selectedId = this.store.selectedNode()
    const now = Date.now()
    const storedTemporary = this.store.temporaryRule()
    const activeTemporary = storedTemporary !== null && isTemporaryRuleActive(storedTemporary, now) ? storedTemporary : null

    const refusal = (
      message: string,
      extra: Partial<SubscriptionRemovalResult> = {},
    ): SubscriptionRemovalResult => ({
      removed: false,
      subscription: record ?? null,
      nodeCount: 0,
      keptNodeCount: 0,
      remainingNodeCount: nodes.length,
      exits: [],
      affectedRules: [],
      defaultAffected: false,
      invalidatedRules: [],
      previousDefault: null,
      temporaryRuleAffected: false,
      temporaryRuleCleared: false,
      selectedNode: selectedNodeView(nodes, selectedId),
      diagnostics: [],
      message,
      ...extra,
    })

    if (key === '') {
      const list = subscriptions.map((entry) => `${entry.name}（${entry.id}，${entry.nodeCount} 个节点）`).join('、')
      return refusal(subscriptions.length === 0 ? '还没有导入任何订阅' : `要移除哪个订阅？把 id 或名字写进 id：${list}`)
    }
    if (record === undefined) {
      const list = subscriptions.map((entry) => `${entry.name}（${entry.id}，${entry.nodeCount} 个节点）`).join('、')
      return refusal(`没有这个订阅：${key}${subscriptions.length === 0 ? '' : `；现有订阅：${list}`}`)
    }

    const keepNodes = input.keepNodes === true
    const owned = nodes.filter((node) => node.subscriptionId === record.id)
    const exits = keepNodes ? [] : owned.map((node) => node.tag)
    const removed = new Set(exits)
    const remaining = keepNodes ? nodes : nodes.filter((node) => node.subscriptionId !== record.id)
    const affectedRules = removed.size === 0 ? [] : current.rules.filter((rule) => removed.has(rule.out))
    const defaultAffected = removed.size > 0 && removed.has(current.default)
    const temporaryRuleAffected = activeTemporary !== null && removed.has(activeTemporary.out)

    if (!keepNodes && (affectedRules.length > 0 || defaultAffected || temporaryRuleAffected) && input.force !== true) {
      const reasons: string[] = []
      if (affectedRules.length > 0) {
        reasons.push(`${affectedRules.length} 条规则仍指向要删除的出口（${affectedRules.map((rule) => rule.id).join('、')}）`)
      }
      if (defaultAffected) reasons.push(`default 也指向 "${current.default}"`)
      if (temporaryRuleAffected && activeTemporary !== null) {
        reasons.push(`临时规则 #${activeTemporary.id} 也指向要删除的出口 "${activeTemporary.out}"`)
      }
      const diagnostics: Diagnostic[] = affectedRules.map((rule) => ({
        severity: 'error' as const,
        code: 'subscription/exit-in-use',
        path: `routing.rules[${current.rules.indexOf(rule)}].out`,
        message: `规则 #${rule.id} 的出口 "${rule.out}" 会随订阅「${record.name}」一起删除`,
        ruleId: rule.id,
      }))
      if (temporaryRuleAffected && activeTemporary !== null) {
        diagnostics.push({
          severity: 'error',
          code: 'subscription/temporary-rule-exit-in-use',
          path: 'temporaryRule.out',
          message: `临时规则 #${activeTemporary.id} 的出口 "${activeTemporary.out}" 会随订阅「${record.name}」一起删除`,
          ruleId: activeTemporary.id,
        })
      }
      return refusal(
        `没有移除：${reasons.join('，')}。先用 proxy_routing_write 把这些规则改到别的出口、用 proxy_routing_temp clear 清除临时规则，或传 force: true（受影响的规则会保留原出口并标记失效，default 也会改写，受影响的临时规则会被清除）。`,
        {
          exits,
          affectedRules: affectedRules.map((rule) => rule.id),
          defaultAffected,
          temporaryRuleAffected,
          diagnostics,
        },
      )
    }

    let nextRouting = current
    let previousDefault: string | null = null
    const invalidated: { id: string; path: string; previousOut: string }[] = []
    if (!keepNodes && (affectedRules.length > 0 || defaultAffected)) {
      const target = remaining.length > 0 ? 'proxy' : 'direct'
      const invalidation = invalidateRulesForExits(current, removed)
      invalidated.push(...invalidation.affected)
      let routed = invalidation.routing
      const defaultRewrite = rewriteDefaultForRemovedExit(routed, removed, target)
      routed = defaultRewrite.routing
      previousDefault = defaultRewrite.previousDefault
      // 受影响的临时规则即将被删除，改写后的永久规则不能因为它还指向被删出口而被误判。
      const check = temporaryRuleAffected ? this.check(routed, { temporaryRule: null }) : this.check(routed)
      if (!check.valid) {
        const firstError = check.diagnostics.find((entry) => entry.severity === 'error')
        return refusal(
          `没有移除：改写后的规则仍有 error（${firstError?.message ?? '未知原因'}）`,
          {
            exits,
            affectedRules: affectedRules.map((rule) => rule.id),
            defaultAffected,
            temporaryRuleAffected,
            diagnostics: check.diagnostics,
          },
        )
      }
      nextRouting = routed
    }

    throwIfAborted(signal)
    if (nextRouting !== current) await this.store.setRouting(nextRouting)
    let temporaryRuleCleared = false
    if (temporaryRuleAffected && activeTemporary !== null) {
      await this.store.deleteTemporaryRule()
      this.clearTemporaryTimer()
      temporaryRuleCleared = true
      this.log.push('action', `临时规则已随订阅移除清除：${describeTemporaryRule(activeTemporary, this.exitLabels())}`)
    }
    if (keepNodes) {
      for (const node of owned) {
        const { subscriptionId: _dropped, ...standalone } = node
        await this.store.putNode(standalone)
      }
    } else if (owned.length > 0) {
      await this.store.deleteNodes(owned.map((node) => node.id))
    }
    await this.store.deleteSubscription(record.id)

    const removedIds = new Set(owned.map((node) => node.id))
    let selectedAfter = this.store.selectedNode()
    let selectionMoved = false
    if (!keepNodes && selectedAfter !== null && removedIds.has(selectedAfter)) {
      await this.store.selectNode(remaining[0]?.id ?? null)
      selectedAfter = this.store.selectedNode()
      selectionMoved = true
    }
    const selected = selectedNodeView(remaining, selectedAfter)
    // 删除/保留完成后裁剪延迟缓存到剩余节点；keepNodes 时剩余节点不变，不会改动缓存。
    await this.pruneLatencyCache(remaining)

    const parts: string[] = [
      keepNodes
        ? `已移除订阅「${record.name}」：${owned.length} 个节点保留为独立节点`
        : `已移除订阅「${record.name}」：删除 ${owned.length} 个节点`,
    ]
    if (selectionMoved) {
      parts.push(selected === null ? '选中的节点已被删除，现在没有选中节点' : `选中的节点已被删除，已切换到「${selected.label}」`)
    }
    if (invalidated.length > 0) {
      parts.push(`${invalidated.length} 条规则指向的出口已删除，已标记为失效（保留原出口，${invalidated.map((entry) => entry.id).join('、')}）`)
    }
    if (previousDefault !== null) parts.push(`默认出口由「${previousDefault}」改为「${nextRouting.default}」`)
    if (temporaryRuleCleared && activeTemporary !== null) {
      parts.push(`临时规则 #${activeTemporary.id} 指向已删除的出口，已一并清除`)
    }
    if (!keepNodes && (owned.length > 0 || invalidated.length > 0 || previousDefault !== null || temporaryRuleCleared)) {
      parts.push(this.core.status().running ? '不自动重启内核：内核仍是删除前的配置，重启后生效' : '不自动重启内核，重启后生效')
    }

    const message = parts.join('；')
    this.log.push('action', message)
    const diagnostics: Diagnostic[] = invalidated.map((entry) => ({
      severity: 'warning' as const,
      code: 'subscription/rule-invalidated',
      path: entry.path,
      message: `出口 "${entry.previousOut}" 随订阅「${record.name}」删除，规则 #${entry.id} 已失效；改到可用出口并显式传 invalid:false 后才生效`,
      ruleId: entry.id,
    }))
    if (temporaryRuleCleared && activeTemporary !== null) {
      diagnostics.push({
        severity: 'warning',
        code: 'subscription/temporary-rule-cleared',
        path: 'temporaryRule',
        message: `临时规则 #${activeTemporary.id} 的出口 "${activeTemporary.out}" 随订阅删除，已清除临时规则并取消到期定时器`,
        ruleId: activeTemporary.id,
      })
    }
    return {
      removed: true,
      subscription: record,
      nodeCount: keepNodes ? 0 : owned.length,
      keptNodeCount: keepNodes ? owned.length : 0,
      remainingNodeCount: remaining.length,
      exits,
      affectedRules: affectedRules.map((rule) => rule.id),
      defaultAffected,
      invalidatedRules: invalidated.map((entry) => entry.id),
      previousDefault,
      temporaryRuleAffected,
      temporaryRuleCleared,
      selectedNode: selected,
      diagnostics,
      message,
    }
  }

  /**
   * 经每个节点真实请求测试网址测可用性与延迟；不给 id 就测全部节点。
   * `ids` 里可以写节点 id、出口名或名字。每个节点 5 秒内未收到 2xx/3xx 响应头即判失败，
   * 所有目标并发探测，结果保持库存顺序；测试网址来自配置 `probeUrl`（归一化后返回在 `url`）。
   * 真实探测完成后（含逐节点失败）会把结果写入持久化延迟缓存并返回 `testedAt`：
   * 覆盖全部当前节点时整份替换，子集测速按 nodeId 合并并保留未测节点的旧结果；
   * 空库存/无匹配不写缓存，`testedAt` 为 null；取消/异常不写入部分结果。
   * @param ids - 只测这些节点；省略或为空表示全部。
   * @param signal - 取消信号；中止时立刻杀掉临时内核并销毁在途连接。
   */
  async latency(
    ids?: string[],
    signal?: AbortSignal,
  ): Promise<{ results: LatencyResult[]; message: string; url: string; testedAt: number | null }> {
    throwIfAborted(signal)
    const url = this.config.probeUrl
    const nodes = this.store.nodes()
    const matched =
      ids === undefined || ids.length === 0
        ? nodes
        : nodes.filter((node) => ids.includes(node.id) || ids.includes(node.tag) || ids.includes(nodeLabel(node)))
    if (matched.length === 0) {
      return { results: [], message: nodes.length === 0 ? '还没有节点' : '没有匹配的节点', url, testedAt: null }
    }
    // 所有节点共用一个临时 xray，全部节点都测（不截断）；单节点 5 秒上限加启动等待仍远小于工具 30 秒超时。
    const { results } = await probeNodes({
      nodes: matched,
      url,
      ctx: this.ctx,
      dataDir: this.config.dataDir,
      resolveBinary: (probeSignal) => this.core.resolveBinary(false, probeSignal),
      ...(signal === undefined ? {} : { signal }),
      reservedPorts: [this.config.socksPort, this.config.httpPort],
    })
    const testedAt = Date.now()
    await this.saveLatencyCache(results, url, matched.length === nodes.length, testedAt)
    const ok = results.filter((result) => result.ok).length
    return { results, message: `${results.length} 个节点：${ok} 个可用`, url, testedAt }
  }

  /**
   * 把一次探测结果写入延迟缓存：覆盖全部当前节点就整份替换，否则按 nodeId 合并，
   * 未测节点保留旧结果，顺序与 tag/name 按写入时的当前库存归一化。
   * 缓存合并/写入在 ProxyStore 的 global 串行队列里原子完成；写缓存失败只记日志，不让测速失败。
   */
  private async saveLatencyCache(
    results: LatencyResult[],
    url: string,
    coversAll: boolean,
    testedAt: number,
  ): Promise<void> {
    try {
      await this.store.updateLatency((existing) => {
        const nodes = this.store.nodes()
        const fresh = new Map(results.map((entry) => [entry.nodeId, entry]))
        const old = new Map((existing?.results ?? []).map((entry) => [entry.nodeId, entry]))
        const nextResults: LatencyResult[] = []
        for (const node of nodes) {
          const entry = fresh.get(node.id) ?? (coversAll ? undefined : old.get(node.id))
          if (entry !== undefined) nextResults.push(withCurrentNodeIdentity(entry, node))
        }
        if (nextResults.length === 0) return null
        return { url, testedAt, results: nextResults }
      })
    } catch (error) {
      this.log.push('error', `写入延迟缓存失败：${(error as Error).message}`)
    }
  }

  /**
   * 延迟缓存的可读视图：过滤掉库存里已不存在的节点并按当前库存顺序返回，
   * tag/name 用当前节点的覆盖（同 id 改名重导入后不返回旧名字）。
   * 没有有效条目时退回当前 probeUrl 与 testedAt: null。
   */
  latencyCacheView(): LatencyCacheView {
    const cache = this.store.latency()
    if (cache === null) return { url: this.config.probeUrl, testedAt: null, results: [] }
    const byId = new Map(cache.results.map((entry) => [entry.nodeId, entry]))
    const results: LatencyResult[] = []
    for (const node of this.store.nodes()) {
      const entry = byId.get(node.id)
      if (entry !== undefined) results.push(withCurrentNodeIdentity(entry, node))
    }
    if (results.length === 0) return { url: this.config.probeUrl, testedAt: null, results: [] }
    return { url: cache.url, testedAt: cache.testedAt, results }
  }

  /**
   * 库存变化后把延迟缓存裁剪到剩余节点（按剩余节点顺序，并用当前节点刷新 tag/name）；
   * 全部消失时清除缓存字段。在 global 串行队列里原子读改写，写失败只记日志。
   * @returns 是否真的改动了缓存（含仅刷新 tag/name）。
   */
  private async pruneLatencyCache(remainingNodes: ProxyNode[]): Promise<boolean> {
    let changed = false
    try {
      await this.store.updateLatency((cache) => {
        if (cache === null) return null
        const byId = new Map(cache.results.map((entry) => [entry.nodeId, entry]))
        const kept: LatencyResult[] = []
        for (const node of remainingNodes) {
          const entry = byId.get(node.id)
          if (entry !== undefined) kept.push(withCurrentNodeIdentity(entry, node))
        }
        const unchanged =
          kept.length === cache.results.length && kept.every((entry, index) => sameLatencyResult(entry, cache.results[index]))
        if (unchanged) return cache
        changed = true
        return kept.length === 0 ? null : { url: cache.url, testedAt: cache.testedAt, results: kept }
      })
      return changed
    } catch (error) {
      this.log.push('error', `更新延迟缓存失败：${(error as Error).message}`)
      return false
    }
  }

  /** 选节点；`id` 可以写节点 id、出口名或名字。会写入状态，但不自动重启内核。 */
  async selectNode(id: string): Promise<{ ok: boolean; message: string }> {
    return await this.runRuleMutation(undefined, () => this.selectNodeLocked(id))
  }

  /** `selectNode` 的串行主体；调用时已持有规则互斥锁。 */
  private async selectNodeLocked(id: string): Promise<{ ok: boolean; message: string }> {
    const node = this.store.nodes().find(
      (entry) => entry.id === id || entry.tag === id || nodeLabel(entry) === id,
    )
    if (node === undefined) return { ok: false, message: `没有这个节点：${id}` }
    const label = nodeLabel(node)
    await this.store.selectNode(node.id)
    this.log.push('action', `选中节点：${label}`)
    return { ok: true, message: `已选中 ${label}；重启内核后生效` }
  }

  /**
   * 启停内核。
   *
   * 规则锁只保护「选中节点检查 + buildConfig 快照」，耗时的内核启停放在锁外，
   * 这样内核处于 starting 时仍能保存规则 / 临时规则并走延迟应用路径。
  */
  async coreAction(action: CoreAction): Promise<{ ok: boolean; message: string; status: CoreStatus }> {
    if (action === 'stop') {
      this.stopRequested = true
      try {
        return await this.runRuleMutation(undefined, async () => {
          await this.core.stop()
          return { ok: true, message: '内核已停止', status: this.core.status() }
        })
      } finally {
        this.stopRequested = false
      }
    }

    const prepared = await this.runRuleMutation(undefined, async () => {
      if (!this.hasSelectedNode()) {
        return { ok: false as const, message: '还没有选中的节点，先导入订阅并选一个节点', status: this.core.status() }
      }
      return { ok: true as const, built: this.buildConfig() }
    })
    if (!prepared.ok) {
      return { ok: false, message: prepared.message, status: prepared.status }
    }
    const built = prepared.built
    try {
      if (action === 'restart' && this.core.status().running) await this.core.stop('internal')
      await this.core.start(built.config, built.proxyLabel)
      return { ok: true, message: action === 'restart' ? '内核已重启' : '内核已启动', status: this.core.status() }
    } catch (error) {
      return { ok: false, message: (error as Error).message, status: this.core.status() }
    }
  }

  /**
   * 按当前规则与选中节点重新拉起内核；看门狗发现内核没了时走这里。
   *
   * 与用户点「启动」的区别只有两处：不撤销「本应运行」，以及失败时直接抛给看门狗去退避 ——
   * 面板上没有人在等这个返回值，错误进日志就够了。
   *
   * 用户的「停止」永远优先：动手前先确认内核还被要求运行，并记下停止次数；重启要好几秒
   * （`-test` + spawn + 等端口），期间用户按了停止就把刚起来的进程停回去，而且要把这个
   * 「停」记成用户的意图（`stop('user')`）—— 否则「本应运行」还留着 true，下一轮看门狗
   * 又会把它拉起来。
   *
   * 规则锁只用于前置检查与 buildConfig 快照；耗时的 resolveBinary / core.apply 在锁外执行，
   * 期间规则 / 临时规则仍可保存（starting 时会延迟应用），apply 之后继续检查停止意图。
   * @param reason - 触发重启的原因，写进日志。
   */
  async revive(reason: string): Promise<void> {
    // 先做一次无锁快速检查，避免已停止/已卸载时还去碰二进制；进入锁后再检查一次。
    if (this.disposed) throw new Error('插件已卸载')
    if (!this.core.wanted) throw new Error('用户已停止内核')
    const binary = await this.core.resolveBinary()
    if (binary.path === null) throw new Error(binary.error ?? '没有可用的 xray 可执行文件')
    const prepared = await this.runRuleMutation(undefined, async () => {
      if (this.disposed) throw new Error('插件已卸载')
      // 用户已经点了「停止」：他要的是「停着」。看门狗在探测到内核没了之后不该把它拉起来。
      if (!this.core.wanted) throw new Error('用户已停止内核')
      // 在任何 await 之前记下停止次数：这之后的任一时刻用户都可能点「停止」。
      const epoch = this.core.stopEpoch
      if (!this.hasSelectedNode()) throw new Error('还没有选中的节点')
      return { epoch, built: this.buildConfig() }
    })
    if (this.disposed || this.core.stopEpoch !== prepared.epoch) throw new Error('重启期间用户已停止内核')
    this.log.push('action', `看门狗重启内核：${reason}`)
    const outcome = await this.core.apply(prepared.built.config, prepared.built.proxyLabel)
    if (this.core.stopEpoch !== prepared.epoch || this.disposed || this.stopRequested) {
      // 用户的「停止」优先于看门狗的「重启」：把刚起来的进程停回去，并把这个「停」
      // 记成用户的意图 —— 用 internal 会留下 desired，下一轮看门狗又会拉起。
      await this.core.stop('user')
      this.log.push('action', '看门狗：重启期间用户已停止内核，已按用户意愿停回')
      throw new Error('重启期间用户已停止内核')
    }
    if (!outcome.applied) throw new Error(outcome.error ?? '内核拒绝启动')
  }

  /** 当前是否有一个真实存在的选中节点（防止悬空 id 被当成可启动）。 */
  private hasSelectedNode(): boolean {
    return selectedNodeView(this.store.nodes(), this.store.selectedNode()) !== null
  }

  /** 插件卸载：停内核、关存储域。 */
  async shutdown(): Promise<void> {
    // 先停看门狗：它一旦发现内核没了就会重启，卸载过程中不能让它动手。
    this.watchdog.stop()
    // 先标记：自动启动流程可能正在 await，看到标记后不再拉起内核。
    this.disposed = true
    // 到期定时器与「等启动落定」的轮询都停掉；回调里也会检查 disposed。
    this.clearTemporaryTimer()
    this.clearDeferredStartupTimer()
    // 等已经拿到 / 排队的规则操作收尾，避免迟到的定时器或应用在关库时还碰存储域。
    await this.mutationTail.catch(() => undefined)
    await this.core.stop()
    // core.stop() 已经停过采样；这里只保证没有残留的定时器。
    this.meter.stop()
    // 采样停掉之后再把最后的累计写盘：卸载后统计仍要留在「最近 30 天」里。
    this.usage.flush(true)
    await this.store.close()
  }

  /**
   * 插件加载后的启动流程：定位内核、报告版本，再按配置自动启动。
   *
   * 只写日志、不抛错 —— 内核缺失或启动失败都不该让插件加载失败。
   */
  async boot(): Promise<void> {
    try {
      // 先归一化历史数据，再自动启动内核：避免用多条订阅/孤儿节点/悬空选中生成配置。
      await this.normalizeState()
      const binary = await this.core.resolveBinary()
      ensureDataDir(this.config)
      if (binary.path === null) {
        const message = binary.error ?? '没有可用的 xray 可执行文件'
        this.log.push('error', message)
        console.error(`[dsh-proxy-routing] ${message}`)
        return
      }
      const version = this.core.status().version
      this.log.push('action', `内核：${binary.path}${version === null ? '' : `（${version}）`}`)
      await this.autoStart()
      // 看门狗最后启动：前面的自动启动若已把内核拉起来，第一轮检测就是「在跑」。
      this.startWatchdog()
    } catch (error) {
      this.log.push('error', `启动流程异常：${(error as Error).message}`)
    }
  }

  /**
   * 按配置启动看门狗。`watchdogIntervalMs: 0` 时只记一行日志，不装定时器。
   *
   * 没有选中节点、或者二进制缺失时照常启动：这两种情况下 `wanted()` 为 false，
   * 看门狗只检测不动手，等用户导入订阅并启动内核之后它自然接管。
   */
  private startWatchdog(): void {
    if (this.config.watchdogIntervalMs === 0) {
      this.log.push('action', '内核看门狗已关闭（watchdogIntervalMs: 0）')
      return
    }
    this.watchdog.start()
  }

  /**
   * 按配置自动启动内核：`autoStart` 开启、有选中节点、内核未在运行、端口空闲时才尝试。
   *
   * 失败只写日志，交给面板的启停按钮重试；插件卸载后不会再拉起内核。
   * 规则锁只保护前置检查与 buildConfig 快照，core.start 在锁外执行。
   */
  async autoStart(): Promise<void> {
    const prepared = await this.runRuleMutation(undefined, async () => {
      if (this.disposed) return null
      if (!this.config.autoStart) {
        this.log.push('action', '自动启动已关闭（autoStart: false）')
        return null
      }
      const state = this.core.status().state
      if (state === 'running' || state === 'starting') return null
      if (!this.hasSelectedNode()) {
        this.log.push('action', '自动启动跳过：还没有选中节点')
        return null
      }
      return { epoch: this.core.stopEpoch, built: this.buildConfig() }
    })
    if (prepared === null) return
    const binary = await this.core.resolveBinary()
    if (binary.path === null) {
      this.log.push('error', `自动启动跳过：${binary.error ?? '没有可用的 xray 可执行文件'}`)
      return
    }
    if (this.disposed || this.core.stopEpoch !== prepared.epoch) return
    const built = prepared.built
    this.log.push('action', '自动启动：跟随插件加载启动内核')
    try {
      await this.core.start(built.config, built.proxyLabel)
    } catch (error) {
      this.log.push('error', `自动启动失败：${(error as Error).message}`)
      return
    }
    // 启动期间被卸载：shutdown() 只停了当时那一个进程，这里把刚起来的也停掉。
    if (this.disposed) await this.core.stop('internal')
  }

  /** 供 HTTP 与工具共用的节点视图。 */
  nodesView(): {
    nodes: ReturnType<typeof redactNode>[]
    selectedNode: string | null
    subscriptions: SubscriptionRecord[]
  } {
    const snapshot = this.store.snapshot()
    return {
      nodes: snapshot.nodes.map(redactNode),
      selectedNode: snapshot.selectedNode,
      subscriptions: snapshot.subscriptions,
    }
  }
}

/** 多订阅归一化排序：updatedAt 最新优先，其次 addedAt 最新，最后 id 升序保证确定性。 */
function compareSubscriptions(a: SubscriptionRecord, b: SubscriptionRecord): number {
  if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
  if (a.addedAt !== b.addedAt) return b.addedAt - a.addedAt
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

/** 把 out 命中被删出口的规则标记为失效（保留原 out/enabled 并深拷贝）。 */
function invalidateRulesForExits(
  current: Routing,
  removedExits: ReadonlySet<string>,
): { routing: Routing; affected: { id: string; path: string; previousOut: string }[] } {
  if (removedExits.size === 0) return { routing: current, affected: [] }
  const routing = deepClone(current)
  const affected: { id: string; path: string; previousOut: string }[] = []
  routing.rules.forEach((rule, index) => {
    if (!removedExits.has(rule.out)) return
    affected.push({ id: rule.id, path: `routing.rules[${index}].out`, previousOut: rule.out })
    rule.invalid = true
  })
  return { routing, affected }
}

/** default 指向被删出口时改到 fallback，并返回原值；否则原样返回。 */
function rewriteDefaultForRemovedExit(
  routing: Routing,
  removedExits: ReadonlySet<string>,
  fallback: string,
): { routing: Routing; previousDefault: string | null } {
  if (!removedExits.has(routing.default)) return { routing, previousDefault: null }
  return { routing: { ...routing, default: fallback }, previousDefault: routing.default }
}

function describeChanges(changes: { added: string[]; replaced: string[]; removed: string[]; defaultChanged: boolean; total: number }): string {
  const parts: string[] = []
  if (changes.added.length > 0) parts.push(`新增 ${changes.added.join(', ')}`)
  if (changes.replaced.length > 0) parts.push(`修改 ${changes.replaced.join(', ')}`)
  if (changes.removed.length > 0) parts.push(`删除 ${changes.removed.join(', ')}`)
  if (changes.defaultChanged) parts.push('切换默认出口')
  if (parts.length === 0) parts.push('无实际变化')
  return `${parts.join('；')}（共 ${changes.total} 条）`
}

/** 把当前生效的临时规则叠到候选永久规则集前面；形状不对时原样返回，交给形状校验报错。 */
function composeCandidateWithTemporary(candidate: unknown, temporary: TemporaryRuleRecord | null): unknown {
  if (temporary === null) return candidate
  if (!isPlainObject(candidate) || !Array.isArray(candidate.rules)) return candidate
  return { ...candidate, rules: [temporaryRuleToRule(temporary), ...candidate.rules] }
}

/** 日志 / 提示里描述一条临时规则。 */
function describeTemporaryRule(record: TemporaryRuleRecord, labels: Record<string, string>): string {
  const label = labels[record.out] ?? record.out
  return `${record.id}「${record.name ?? record.id}」→ ${label}`
}

/** 用当前库存节点的 tag/name 覆盖缓存条目里的同名展示字段，保留 nodeId/ok/ms/error。 */
function withCurrentNodeIdentity(entry: LatencyResult, node: ProxyNode): LatencyResult {
  return { ...entry, tag: node.tag, name: nodeLabel(node) }
}

/** 判断两条缓存延迟结果是否完全一致（含 tag/name），用于判断裁剪是否需要写回。 */
function sameLatencyResult(a: LatencyResult, b: LatencyResult | undefined): boolean {
  return (
    b !== undefined &&
    a.nodeId === b.nodeId &&
    a.tag === b.tag &&
    a.name === b.name &&
    a.ok === b.ok &&
    a.ms === b.ms &&
    a.error === b.error
  )
}

/** 选中节点的展示视图；没有选中或已经不存在时为 null。 */
function selectedNodeView(nodes: ProxyNode[], id: string | null): { id: string; tag: string; name: string; label: string } | null {
  const selected = nodes.find((node) => node.id === id)
  return selected === undefined
    ? null
    : { id: selected.id, tag: selected.tag, name: selected.name, label: nodeLabel(selected) }
}

function slugKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
}

function redactUrl(url: string): string {
  try {
    const parsed = new URL(url)
    const hasQuery = parsed.search !== ''
    return `${parsed.protocol}//${parsed.host}/***${hasQuery ? '?***' : ''}`
  } catch {
    return '***'
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/** 判断是不是一个完整的写入请求（HTTP 入口用）。 */
export function asWriteRequest(value: unknown): RoutingWriteRequest | undefined {
  if (!isPlainObject(value)) return undefined
  const mode = value.mode
  if (mode !== 'replace' && mode !== 'patch') return undefined
  return value as unknown as RoutingWriteRequest
}
