/**
 * 状态存储：走 DSH 的存储域（`ctx.storageDomain`），不自己找文件路径。
 *
 * 规则整体放 `global`：`rules[]` 的顺序就是匹配顺序，拆成表会引入「顺序存哪」的第二份
 * 真相，整份原子写更简单。节点与订阅放表。
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import { defaultRouting, type Routing } from './ir.ts'
import type { ProxyNode } from './nodes.ts'
import type { LatencyResult } from './probe.ts'
import { TEMPORARY_RULE_KEY, TEMPORARY_RULE_TABLE, type TemporaryRuleRecord } from './temporary.ts'

/** 一个订阅来源。只留脱敏后的展示字段，完整 URL 用完即弃。 */
export interface SubscriptionRecord {
  id: string
  name: string
  /** 脱敏后的来源，例如 `https://example.com/***`。 */
  source: string
  addedAt: number
  updatedAt: number
  nodeCount: number
}

const routingSchema = z.object({
  default: z.string(),
  // 单条规则由规则引擎校验（它的诊断比 zod 的更具体），存储层只管信封。
  rules: z.array(z.unknown()),
})

/** 一次测速的缓存记录：只存脱敏后的逐节点结果，不含任何节点凭据。 */
export interface LatencyCacheRecord {
  /** 测速使用的测试网址。 */
  url: string
  /** 本轮测速完成时刻（毫秒时间戳）。 */
  testedAt: number
  results: LatencyResult[]
}

const latencyResultSchema = z.object({
  nodeId: z.string(),
  tag: z.string(),
  name: z.string(),
  ok: z.boolean(),
  ms: z.number().optional(),
  error: z.string().optional(),
})

const latencyRecordSchema = z.object({
  url: z.string(),
  testedAt: z.number(),
  results: z.array(latencyResultSchema),
})

/** global 槽的运行时形状（initial 与 schema 输出在类型上取并集，这里统一收窄）。 */
interface GlobalState {
  routing: Routing
  selectedNode: string | null
  latency?: unknown
}

/** 只保留约定的脱敏字段，避免调用方顺手带进多余内容。 */
function sanitizeLatencyRecord(record: LatencyCacheRecord): LatencyCacheRecord {
  return {
    url: record.url,
    testedAt: record.testedAt,
    results: record.results.map((entry) => ({
      nodeId: entry.nodeId,
      tag: entry.tag,
      name: entry.name,
      ok: entry.ok,
      ...(entry.ms === undefined ? {} : { ms: entry.ms }),
      ...(entry.error === undefined ? {} : { error: entry.error }),
    })),
  }
}

/** 读取并校验 global 里的延迟缓存；缺失或损坏时返回 null。 */
function parseLatency(current: GlobalState): LatencyCacheRecord | null {
  const parsed = latencyRecordSchema.safeParse(current.latency)
  if (!parsed.success) return null
  return parsed.data as LatencyCacheRecord
}

const settingsSchema = z.object({
  routing: routingSchema,
  selectedNode: z.string().nullable(),
  // 延迟缓存是后加的可选字段：旧数据没有它仍合法。这里不校验具体形状，
  // 由 ProxyStore.latency() 校验；损坏的记录按无缓存处理，不让整个存储域打不开。
  latency: z.unknown().optional(),
})

const tlsSchema = z.object({
  mode: z.enum(['none', 'tls', 'reality']),
  serverName: z.string().optional(),
  alpn: z.array(z.string()).optional(),
  fingerprint: z.string().optional(),
  publicKey: z.string().optional(),
  shortId: z.string().optional(),
  spiderX: z.string().optional(),
})

const transportSchema = z.object({
  network: z.enum(['tcp', 'ws', 'grpc']),
  path: z.string().optional(),
  host: z.string().optional(),
  serviceName: z.string().optional(),
})

const nodeSchema = z.object({
  id: z.string(),
  name: z.string(),
  tag: z.string(),
  protocol: z.enum(['shadowsocks', 'vmess', 'vless', 'trojan']),
  server: z.string(),
  port: z.number(),
  password: z.string().optional(),
  method: z.string().optional(),
  uuid: z.string().optional(),
  alterId: z.number().optional(),
  flow: z.string().optional(),
  security: z.string().optional(),
  tls: tlsSchema.optional(),
  transport: transportSchema.optional(),
  subscriptionId: z.string().optional(),
  addedAt: z.number(),
})

const subscriptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  source: z.string(),
  addedAt: z.number(),
  updatedAt: z.number(),
  nodeCount: z.number(),
})

const temporaryRuleSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  // match 与规则集里的规则一样由规则引擎校验；存储层只管信封。
  match: z.unknown(),
  out: z.string(),
  createdAt: z.number(),
  expiresAt: z.number(),
})

/** 本插件的存储域声明；域名单只允许小写字母、数字与下划线。 */
export const proxyDomainSpec = defineDomain({
  name: 'dsh_proxy',
  version: 1,
  tables: {
    nodes: domainTable(nodeSchema),
    subscriptions: domainTable(subscriptionSchema),
    [TEMPORARY_RULE_TABLE]: domainTable(temporaryRuleSchema),
  },
  global: {
    schema: settingsSchema,
    initial: { routing: defaultRouting(), selectedNode: null },
  },
})

/** 一份完整的状态快照。 */
export interface StateSnapshot {
  routing: Routing
  selectedNode: string | null
  nodes: ProxyNode[]
  subscriptions: SubscriptionRecord[]
  temporaryRule: TemporaryRuleRecord | null
}

/** 存储句柄；`close()` 由插件的 effect disposer 负责。 */
export class ProxyStore {
  private readonly handle: Domain<typeof proxyDomainSpec>
  /**
   * global 的串行读改写队列。
   *
   * 真实 storage-domain 的 global.set 先落盘、成功后才更新内存；两个并发调用各自
   * get() 到同一份旧值再 set({ ...current, 自己字段 })，后提交的旧快照会覆盖对方字段。
   * 所有写 global 的方法都在这里排队，并在轮到自己时才读取最新已提交值再合并。
   */
  private globalTail: Promise<void> = Promise.resolve()

  private constructor(handle: Domain<typeof proxyDomainSpec>) {
    this.handle = handle
  }

  /** 串行执行一次 global 读改写；失败只让本次调用 reject，不阻塞队列里的后续写。 */
  private enqueueGlobal<T>(task: () => Promise<T>): Promise<T> {
    const run = this.globalTail.then(task)
    this.globalTail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 打开域。同名域已打开时抛 `already-open`。 */
  static async open(ctx: Context): Promise<ProxyStore> {
    const handle = await ctx.storageDomain.open(proxyDomainSpec)
    return new ProxyStore(handle)
  }

  /** 当前规则集；存进来的形状不对时退回默认规则，不阻塞插件。 */
  routing(): Routing {
    const value = this.handle.global.get().routing
    if (typeof value.default !== 'string' || !Array.isArray(value.rules)) return defaultRouting()
    return value as unknown as Routing
  }

  /** 当前选中的节点 id。 */
  selectedNode(): string | null {
    return this.handle.global.get().selectedNode
  }

  /** 节点库存（含凭据；对外输出必须走 `redactNode`）。 */
  nodes(): ProxyNode[] {
    return [...this.handle.table('nodes').entries()].map(([, node]) => node as unknown as ProxyNode)
  }

  /** 订阅记录。 */
  subscriptions(): SubscriptionRecord[] {
    return [...this.handle.table('subscriptions').entries()].map(([, record]) => record as SubscriptionRecord)
  }

  /** 快照：工具与 UI 都读它，避免各自拼。 */
  snapshot(): StateSnapshot {
    return {
      routing: this.routing(),
      selectedNode: this.selectedNode(),
      nodes: this.nodes(),
      subscriptions: this.subscriptions(),
      temporaryRule: this.temporaryRule(),
    }
  }

  /** 整份替换规则集。 */
  async setRouting(routing: Routing): Promise<void> {
    await this.enqueueGlobal(async () => {
      const current = this.handle.global.get() as GlobalState
      await this.handle.global.set({ ...current, routing })
    })
  }

  /** 选择出口节点。 */
  async selectNode(id: string | null): Promise<void> {
    await this.enqueueGlobal(async () => {
      const current = this.handle.global.get() as GlobalState
      await this.handle.global.set({ ...current, selectedNode: id })
    })
  }

  /** 写入或覆盖节点。 */
  async putNode(node: ProxyNode): Promise<void> {
    await this.handle.table('nodes').put(node.id, node)
  }

  /** 删除节点。 */
  async deleteNode(id: string): Promise<boolean> {
    return this.handle.table('nodes').delete(id)
  }

  /** 批量删除节点，一次落盘；返回实际删除的条数。 */
  async deleteNodes(ids: readonly string[]): Promise<number> {
    return this.handle.table('nodes').deleteMany(ids)
  }

  /** 写入或覆盖一条订阅记录。 */
  async putSubscription(record: SubscriptionRecord): Promise<void> {
    await this.handle.table('subscriptions').put(record.id, record)
  }

  /** 删除一条订阅记录；返回它是否存在。节点要由调用方另行处理。 */
  async deleteSubscription(id: string): Promise<boolean> {
    return this.handle.table('subscriptions').delete(id)
  }

  /** 批量删除订阅记录，一次落盘；返回实际删除的条数。 */
  async deleteSubscriptions(ids: readonly string[]): Promise<number> {
    return this.handle.table('subscriptions').deleteMany(ids)
  }

  /** 当前落盘的唯一临时规则；没有时为 null。是否过期由调用方按当前时间判断。 */
  temporaryRule(): TemporaryRuleRecord | null {
    const record = this.handle.table(TEMPORARY_RULE_TABLE).get(TEMPORARY_RULE_KEY)
    return (record as TemporaryRuleRecord | undefined) ?? null
  }

  /** 写入或覆盖唯一的临时规则。 */
  async putTemporaryRule(record: TemporaryRuleRecord): Promise<void> {
    await this.handle.table(TEMPORARY_RULE_TABLE).put(TEMPORARY_RULE_KEY, record)
  }

  /** 删除临时规则；返回它之前是否存在。 */
  async deleteTemporaryRule(): Promise<boolean> {
    return this.handle.table(TEMPORARY_RULE_TABLE).delete(TEMPORARY_RULE_KEY)
  }

  /** 当前延迟缓存；没有、损坏或形状不对时返回 null（按无缓存处理）。 */
  latency(): LatencyCacheRecord | null {
    return parseLatency(this.handle.global.get() as GlobalState)
  }

  /** 写入或清除延迟缓存；传 null 清除 global 里的 latency 字段。 */
  async setLatency(record: LatencyCacheRecord | null): Promise<void> {
    await this.enqueueGlobal(async () => {
      await this.writeLatency(record)
    })
  }

  /**
   * 在 global 串行队列里原子读改写延迟缓存：transform 看到队列轮到时最新的已提交缓存。
   * 返回当前传入的同一引用表示无需落盘；返回 null 清除字段。
   */
  async updateLatency(transform: (current: LatencyCacheRecord | null) => LatencyCacheRecord | null): Promise<void> {
    await this.enqueueGlobal(async () => {
      const latest = this.handle.global.get() as GlobalState
      const existing = parseLatency(latest)
      const next = transform(existing)
      if (next === existing) {
        // 损坏的 latency 字段按无缓存参与变换时，顺手清掉脏字段。
        if (next === null && latest.latency !== undefined) {
          const { latency: _dropped, ...rest } = latest
          await this.handle.global.set(rest)
        }
        return
      }
      await this.writeLatency(next)
    })
  }

  /** 写/清除 global.latency；调用方必须已持有 global 串行队列。 */
  private async writeLatency(record: LatencyCacheRecord | null): Promise<void> {
    const current = this.handle.global.get() as GlobalState
    if (record === null) {
      if (current.latency === undefined) return
      const { latency: _dropped, ...rest } = current
      await this.handle.global.set(rest)
      return
    }
    await this.handle.global.set({ ...current, latency: sanitizeLatencyRecord(record) })
  }

  /** 关闭域；重复调用安全。 */
  async close(): Promise<void> {
    // 等排队中的 global 读改写落盘/失败结束，避免关域时还有 get→set 在途。
    await this.globalTail
    await this.handle.close()
  }
}
