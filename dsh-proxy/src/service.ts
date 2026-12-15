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
  validateRoutingShape,
  type Diagnostic,
  type GeoFacts,
  type Routing,
  type Rule,
} from './ir.ts'
import type { RingLog } from './log.ts'
import {
  assignIdentities,
  measureLatency,
  nodeLabel,
  parseSubscription,
  redactNode,
  type LatencyResult,
  type ProxyNode,
} from './nodes.ts'
import { TrafficMeter, type TrafficRate } from './stats.ts'
import type { ProxyStore, SubscriptionRecord } from './store.ts'
import { TrafficLedger, USAGE_WINDOW_DAYS, type TrafficDay } from './usage.ts'
import { abortError, clip, deepClone, isPlainObject, throwIfAborted } from './util.ts'
import { CoreWatchdog, type WatchdogStatus } from './watchdog.ts'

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
  /** `force` 下被禁用的规则 id。 */
  disabledRules: string[]
  /** `force` 下被改写的 `default` 原值。 */
  previousDefault: string | null
  /** 移除后的选中节点。 */
  selectedNode: { id: string; tag: string; name: string; label: string } | null
  diagnostics: Diagnostic[]
  message: string
}

/** 状态视图。 */
export interface StatusView {
  core: CoreStatus
  ruleCount: number
  enabledRuleCount: number
  nodeCount: number
  selectedNode: { id: string; tag: string; name: string; label: string } | null
  exits: string[]
  /** 出口名 → 展示名；节点出口显示节点名字。 */
  exitLabels: Record<string, string>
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
  exits: string[]
  /** 出口名 → 展示名；节点出口显示节点名字。 */
  exitLabels: Record<string, string>
  compiled: { ruleCount: number; skipped: { id: string; reason: string }[] }
  diagnostics: Diagnostic[]
}

/** 校验结果。 */
export interface CheckResult {
  valid: boolean
  diagnostics: Diagnostic[]
  exits: string[]
  /** 出口名 → 展示名；节点出口显示节点名字。 */
  exitLabels: Record<string, string>
  compiled: { rules: unknown[]; skipped: { id: string; reason: string }[] } | null
}

/** 内核动作。 */
export type CoreAction = 'start' | 'stop' | 'restart'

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
    const snapshot = this.store.snapshot()
    const enabledRuleCount = snapshot.routing.rules.filter((rule) => rule.enabled !== false).length
    const geo = this.geoFacts()
    return {
      core: this.core.status(),
      ruleCount: snapshot.routing.rules.length,
      enabledRuleCount,
      nodeCount: snapshot.nodes.length,
      selectedNode: selectedNodeView(snapshot.nodes, snapshot.selectedNode),
      exits: this.exits(),
      exitLabels: this.exitLabels(),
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
    const routing = this.store.routing()
    const compiled = compileRouting(routing, { nodes: this.store.nodes() })
    const exits = this.exits()
    return {
      default: routing.default,
      rules: routing.rules,
      exits,
      exitLabels: this.exitLabels(),
      compiled: { ruleCount: compiled.rules.length, skipped: compiled.skipped },
      diagnostics: checkSemantics(
        routing,
        { exits, labels: this.exitLabels(), geo: this.geoFacts(), sniffing: true },
      ),
    }
  }

  /**
   * 校验一份候选规则集，不落盘、不重启。
   *
   * 形状与语义一次报全：即使形状有 error 也继续跑语义检查，调用方不用「先修形状、再发现
   * 出口写错」来回两轮。语义检查对任意 JSON 都安全，不会因为形状问题抛错；形状没通过时
   * 不尝试编译。
   */
  check(candidate: unknown): CheckResult {
    const shape = validateRoutingShape(candidate)
    const shapeOk = shape.every((entry) => entry.severity !== 'error')
    const exits = this.exits()
    const labels = this.exitLabels()
    const diagnostics = [...shape, ...checkSemantics(candidate, { exits, labels, geo: this.geoFacts(), sniffing: true })]
    const routing = asRouting(candidate)
    // 编译要求结构完整（规则一定有 match），所以形状没过就不编译。
    if (routing === undefined || !shapeOk) return { valid: false, diagnostics, exits, exitLabels: labels, compiled: null }
    const compiled = compileRouting(routing, { nodes: this.store.nodes() })
    return { valid: diagnostics.every((entry) => entry.severity !== 'error'), diagnostics, exits, exitLabels: labels, compiled }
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
    const built = this.buildConfig()
    const routing = built.config['routing'] as { domainStrategy?: string } | undefined
    return explainFlow(this.store.routing(), flow, {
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
    if (request.mode === 'replace') {
      if (request.routing === undefined) {
        return {
          routing: this.store.routing(),
          changes: null,
          error: {
            severity: 'error',
            code: 'request/routing-missing',
            path: 'routing',
            message: 'mode=replace 时必须提供 routing（完整的 { default, rules }）',
          },
        }
      }
      return { routing: request.routing, changes: null }
    }
    const patched = applyRoutingPatch(this.store.routing(), {
      upsert: Array.isArray(request.upsert) ? (request.upsert as Rule[]) : undefined,
      delete: Array.isArray(request.delete) ? request.delete : undefined,
      ...(request.default === undefined ? {} : { default: request.default }),
    })
    return { routing: patched.routing, changes: patched.changes }
  }

  /**
   * 按请求算出候选规则集 → 校验 → （可选）应用。
   * @param request - 与工具参数同构的请求。
   * @param signal - 取消信号；中止时停止在途的内核校验 / 重启并回滚规则。
   */
  async write(request: RoutingWriteRequest, signal?: AbortSignal): Promise<RoutingWriteResult> {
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
      }
    } catch (error) {
      await restore((error as Error).message)
      throw error
    }
  }

  /** 生成整份内核配置。 */
  buildConfig(routing: Routing = this.store.routing()): ReturnType<typeof buildXrayConfig> {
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
   * 导入一个订阅：给 URL 就取一次，给文本就直接解析。
   * URL 用完即弃，只把脱敏后的来源写进记录。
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
        const timeout = AbortSignal.timeout(20_000)
        const response = await fetch(input.url, {
          signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
          headers: { 'user-agent': 'dsh-proxy/0.1' },
        })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        body = await response.text()
      } catch (error) {
        if (signal?.aborted === true) throw abortError(signal)
        return {
          added: 0,
          updated: 0,
          skipped: 0,
          errors: [],
          subscription: null,
          sample: [],
          message: `取订阅失败：${(error as Error).message}`,
        }
      }
    }
    if (body.trim() === '') {
      return { added: 0, updated: 0, skipped: 0, errors: [], subscription: null, sample: [], message: '没有可解析的内容：请给 url 或 text' }
    }
    throwIfAborted(signal)

    const parsed = parseSubscription(body)
    if (parsed.nodes.length === 0) {
      return {
        added: 0,
        updated: 0,
        skipped: 0,
        errors: parsed.errors.slice(0, 10),
        subscription: null,
        sample: [],
        message: parsed.errors.length === 0 ? '没有解析到任何节点' : `没有解析到节点：${parsed.errors[0]?.reason ?? ''}`,
      }
    }

    const subscriptionId = `sub-${name === '' ? Date.now().toString(36) : slugKey(name)}`
    const existing = this.store.nodes()
    const existingIds = new Set(existing.map((node) => node.id))
    const created = assignIdentities(parsed.nodes, existing).map((node) => ({ ...node, subscriptionId }))
    let added = 0
    let updated = 0
    for (const node of created) {
      await this.store.putNode(node)
      if (existingIds.has(node.id)) updated += 1
      else added += 1
    }

    const now = Date.now()
    const previousSub = this.store.subscriptions().find((record) => record.id === subscriptionId)
    const record: SubscriptionRecord = {
      id: subscriptionId,
      name: name === '' ? subscriptionId : name,
      source,
      addedAt: previousSub?.addedAt ?? now,
      updatedAt: now,
      nodeCount: created.length,
    }
    await this.store.putSubscription(record)

    if (this.store.selectedNode() === null) {
      const first = created[0]
      if (first !== undefined) await this.store.selectNode(first.id)
    }

    this.log.push('action', `订阅已导入：新增 ${added}，更新 ${updated}，来源 ${source}`)
    return {
      added,
      updated,
      skipped: parsed.errors.length,
      errors: parsed.errors.slice(0, 10),
      subscription: record,
      sample: created.slice(0, 5).map(redactNode),
      message: `导入完成：新增 ${added} 个节点，更新 ${updated} 个${parsed.errors.length === 0 ? '' : `，${parsed.errors.length} 行无法解析`}`,
    }
  }

  /**
   * 移除一份订阅：默认连同它导入的节点一起删；`keepNodes: true` 只删记录。
   *
   * 删节点会让出口消失，所以先查规则：还有规则或 `default` 指向这些出口时，不带 `force` 就
   * 拒绝，并把这些规则原样报回去。带 `force` 时把受影响的规则禁用、出口改到仍然可用的
   * `proxy`（没有节点时 `direct`），`default` 同样改写，这样规则集仍然通过校验，用户可以
   * 之后改好出口再逐条启用。
   *
   * 内核不会自动重启：删除只改库，内核仍是删除前的配置；重启后才生效。
   * @param input - 订阅 id / 名字与 keepNodes / force 选项。
   * @param signal - 取消信号；开始改库前检查，已取消则什么都不改。
   */
  async removeSubscription(input: SubscriptionRemovalRequest, signal?: AbortSignal): Promise<SubscriptionRemovalResult> {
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
      disabledRules: [],
      previousDefault: null,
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

    if (!keepNodes && (affectedRules.length > 0 || defaultAffected) && input.force !== true) {
      const reasons: string[] = []
      if (affectedRules.length > 0) {
        reasons.push(`${affectedRules.length} 条规则仍指向要删除的出口（${affectedRules.map((rule) => rule.id).join('、')}）`)
      }
      if (defaultAffected) reasons.push(`default 也指向 "${current.default}"`)
      return refusal(
        `没有移除：${reasons.join('，')}。先用 proxy_routing_write 把这些规则改到别的出口，或传 force: true（受影响的规则会被禁用并改到 proxy / direct，default 也会改写）。`,
        {
          exits,
          affectedRules: affectedRules.map((rule) => rule.id),
          defaultAffected,
          diagnostics: affectedRules.map((rule) => ({
            severity: 'error' as const,
            code: 'subscription/exit-in-use',
            path: `routing.rules[${current.rules.indexOf(rule)}].out`,
            message: `规则 #${rule.id} 的出口 "${rule.out}" 会随订阅「${record.name}」一起删除`,
            ruleId: rule.id,
          })),
        },
      )
    }

    let nextRouting = current
    let rewriteExit: string | null = null
    let previousDefault: string | null = null
    const disabled: { id: string; path: string; previousOut: string }[] = []
    if (!keepNodes && (affectedRules.length > 0 || defaultAffected)) {
      const target = remaining.length > 0 ? 'proxy' : 'direct'
      rewriteExit = target
      const routed = deepClone(current)
      routed.rules.forEach((rule, index) => {
        if (!removed.has(rule.out)) return
        disabled.push({ id: rule.id, path: `routing.rules[${index}].out`, previousOut: rule.out })
        rule.enabled = false
        rule.out = target
      })
      if (removed.has(routed.default)) {
        previousDefault = routed.default
        routed.default = target
      }
      const check = this.check(routed)
      if (!check.valid) {
        const firstError = check.diagnostics.find((entry) => entry.severity === 'error')
        return refusal(
          `没有移除：改写后的规则仍有 error（${firstError?.message ?? '未知原因'}）`,
          { exits, affectedRules: affectedRules.map((rule) => rule.id), defaultAffected, diagnostics: check.diagnostics },
        )
      }
      nextRouting = routed
    }

    throwIfAborted(signal)
    if (nextRouting !== current) await this.store.setRouting(nextRouting)
    for (const node of owned) {
      if (keepNodes) {
        const { subscriptionId: _dropped, ...standalone } = node
        await this.store.putNode(standalone)
      } else {
        await this.store.deleteNode(node.id)
      }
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

    const parts: string[] = [
      keepNodes
        ? `已移除订阅「${record.name}」：${owned.length} 个节点保留为独立节点`
        : `已移除订阅「${record.name}」：删除 ${owned.length} 个节点`,
    ]
    if (selectionMoved) {
      parts.push(selected === null ? '选中的节点已被删除，现在没有选中节点' : `选中的节点已被删除，已切换到「${selected.label}」`)
    }
    if (disabled.length > 0) {
      parts.push(`${disabled.length} 条规则指向的出口已删除，已把出口改到 ${rewriteExit} 并禁用（${disabled.map((entry) => entry.id).join('、')}）`)
    }
    if (previousDefault !== null) parts.push(`默认出口由「${previousDefault}」改为「${nextRouting.default}」`)
    if (!keepNodes && owned.length > 0 && this.core.status().running) parts.push('内核仍是删除前的配置，重启后生效')

    const message = parts.join('；')
    this.log.push('action', message)
    return {
      removed: true,
      subscription: record,
      nodeCount: keepNodes ? 0 : owned.length,
      keptNodeCount: keepNodes ? owned.length : 0,
      remainingNodeCount: remaining.length,
      exits,
      affectedRules: affectedRules.map((rule) => rule.id),
      defaultAffected,
      disabledRules: disabled.map((entry) => entry.id),
      previousDefault,
      selectedNode: selected,
      diagnostics: disabled.map((entry) => ({
        severity: 'warning' as const,
        code: 'subscription/rule-disabled',
        path: entry.path,
        message: `出口 "${entry.previousOut}" 随订阅删除，规则 #${entry.id} 已把出口改到 ${rewriteExit} 并禁用；改好出口后再启用`,
        ruleId: entry.id,
      })),
      message,
    }
  }

  /**
   * 测延迟；不给 id 就测全部节点。`ids` 里可以写节点 id、出口名或名字。
   * @param ids - 只测这些节点；省略或为空表示全部。
   * @param signal - 取消信号；中止时立刻销毁在途的 TCP 探测。
   */
  async latency(ids?: string[], signal?: AbortSignal): Promise<{ results: LatencyResult[]; message: string }> {
    throwIfAborted(signal)
    const nodes = this.store.nodes()
    const targets =
      ids === undefined || ids.length === 0
        ? nodes
        : nodes.filter((node) => ids.includes(node.id) || ids.includes(node.tag) || ids.includes(nodeLabel(node)))
    if (targets.length === 0) return { results: [], message: nodes.length === 0 ? '还没有节点' : '没有匹配的节点' }
    const results: LatencyResult[] = []
    for (const node of targets.slice(0, 50)) {
      throwIfAborted(signal)
      results.push(await measureLatency(node, undefined, signal))
    }
    const ok = results.filter((result) => result.ok).length
    return { results, message: `${results.length} 个节点：${ok} 个 TCP 握手成功` }
  }

  /** 选节点；`id` 可以写节点 id、出口名或名字。会写入状态，但不自动重启内核。 */
  async selectNode(id: string): Promise<{ ok: boolean; message: string }> {
    const node = this.store.nodes().find(
      (entry) => entry.id === id || entry.tag === id || nodeLabel(entry) === id,
    )
    if (node === undefined) return { ok: false, message: `没有这个节点：${id}` }
    const label = nodeLabel(node)
    await this.store.selectNode(node.id)
    this.log.push('action', `选中节点：${label}`)
    return { ok: true, message: `已选中 ${label}；重启内核后生效` }
  }

  /** 启停内核。 */
  async coreAction(action: CoreAction): Promise<{ ok: boolean; message: string; status: CoreStatus }> {
    if (action === 'stop') {
      await this.core.stop()
      return { ok: true, message: '内核已停止', status: this.core.status() }
    }
    if (this.store.selectedNode() === null) {
      return { ok: false, message: '还没有选中的节点，先导入订阅并选一个节点', status: this.core.status() }
    }
    const built = this.buildConfig()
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
   * @param reason - 触发重启的原因，写进日志。
   */
  async revive(reason: string): Promise<void> {
    if (this.disposed) throw new Error('插件已卸载')
    // 用户已经点了「停止」：他要的是「停着」。看门狗在探测到内核没了之后不该把它拉起来。
    if (!this.core.wanted) throw new Error('用户已停止内核')
    // 在任何 await 之前记下停止次数：这之后的任一时刻用户都可能点「停止」。
    const epoch = this.core.stopEpoch
    if (this.store.selectedNode() === null) throw new Error('还没有选中的节点')
    const binary = await this.core.resolveBinary()
    if (binary.path === null) throw new Error(binary.error ?? '没有可用的 xray 可执行文件')
    const built = this.buildConfig()
    this.log.push('action', `看门狗重启内核：${reason}`)
    const outcome = await this.core.apply(built.config, built.proxyLabel)
    if (this.core.stopEpoch !== epoch || this.disposed) {
      // 用户的「停止」优先于看门狗的「重启」：把刚起来的进程停回去，并把这个「停」
      // 记成用户的意图 —— 用 internal 会留下 desired，下一轮看门狗又会拉起。
      await this.core.stop('user')
      this.log.push('action', '看门狗：重启期间用户已停止内核，已按用户意愿停回')
      throw new Error('重启期间用户已停止内核')
    }
    if (!outcome.applied) throw new Error(outcome.error ?? '内核拒绝启动')
  }

  /** 插件卸载：停内核、关存储域。 */
  async shutdown(): Promise<void> {
    // 先停看门狗：它一旦发现内核没了就会重启，卸载过程中不能让它动手。
    this.watchdog.stop()
    // 先标记：自动启动流程可能正在 await，看到标记后不再拉起内核。
    this.disposed = true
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
      const binary = await this.core.resolveBinary()
      ensureDataDir(this.config)
      if (binary.path === null) {
        const message = binary.error ?? '没有可用的 xray 可执行文件'
        this.log.push('error', message)
        console.error(`[dsh-proxy] ${message}`)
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
   */
  async autoStart(): Promise<void> {
    if (this.disposed) return
    if (!this.config.autoStart) {
      this.log.push('action', '自动启动已关闭（autoStart: false）')
      return
    }
    const state = this.core.status().state
    if (state === 'running' || state === 'starting') return
    if (this.store.selectedNode() === null) {
      this.log.push('action', '自动启动跳过：还没有选中节点')
      return
    }
    const binary = await this.core.resolveBinary()
    if (binary.path === null) {
      this.log.push('error', `自动启动跳过：${binary.error ?? '没有可用的 xray 可执行文件'}`)
      return
    }
    if (this.disposed) return
    const built = this.buildConfig()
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

function describeChanges(changes: { added: string[]; replaced: string[]; removed: string[]; defaultChanged: boolean; total: number }): string {
  const parts: string[] = []
  if (changes.added.length > 0) parts.push(`新增 ${changes.added.join(', ')}`)
  if (changes.replaced.length > 0) parts.push(`修改 ${changes.replaced.join(', ')}`)
  if (changes.removed.length > 0) parts.push(`删除 ${changes.removed.join(', ')}`)
  if (changes.defaultChanged) parts.push('切换默认出口')
  if (parts.length === 0) parts.push('无实际变化')
  return `${parts.join('；')}（共 ${changes.total} 条）`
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
