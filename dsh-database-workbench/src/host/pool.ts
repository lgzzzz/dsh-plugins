/**
 * 适配器池：按连接 id 复用驱动适配器，配置变化时自动换新。
 *
 * - 配置哈希包含密码、库、schema、SSL 与写入开关：任何影响连接语义的改动都会换新；
 * - 全局最多 {@link MAX_ADAPTERS} 个适配器，空闲 {@link IDLE_ADAPTER_MS} 回收；
 * - 每个适配器最多 {@link ADAPTER_CONCURRENCY} 个并发操作，超出排队，等待超时返回 BUSY；
 * - `dispose()` 关闭全部适配器（插件禁用 / 卸载时调用）。
 */

import { createHash } from 'node:crypto'
import type { ConnectionRecord } from '../protocol.ts'
import { ADAPTER_CONCURRENCY, IDLE_ADAPTER_MS, IDLE_SWEEP_MS, MAX_ADAPTERS } from './limits.ts'
import { DbError } from './errors.ts'
import type { DriverAdapter, DriverDeps } from './drivers/types.ts'
import { createMysqlAdapter } from './drivers/mysql.ts'
import { createPostgresAdapter } from './drivers/postgres.ts'
import { createSqliteAdapter } from './drivers/sqlite.ts'
import { createMongoAdapter } from './drivers/mongodb.ts'
import { createRedisAdapter } from './drivers/redis.ts'

/** 池条目。 */
interface PoolEntry {
  key: string
  hash: string
  adapter: DriverAdapter
  lastUsed: number
  active: number
  queue: Array<{ grant: () => void; timer: NodeJS.Timeout }>
  /** 已从池里摘除，等 active 归零后关闭。 */
  draining: boolean
  /** 排空时触发的关闭钩子。 */
  onIdle?: () => void
  /** 退役 → 关闭的幂等 promise。 */
  retired?: Promise<void>
}

/** 池管理器。 */
export interface PoolManager {
  /** 取一个空闲槽位执行操作。 */
  run<T>(record: ConnectionRecord, task: (adapter: DriverAdapter) => Promise<T>, waitMs?: number): Promise<T>
  /** 关闭并移除某连接的适配器（配置变更 / 删除时调用）。 */
  invalidate(connectionId: string): Promise<void>
  /** 开始空闲回收定时器。 */
  start(): void
  /** 关闭全部适配器并停止定时器。 */
  dispose(): Promise<void>
  /** 当前适配器数量（测试用）。 */
  size(): number
}

/** 创建选项。 */
export interface PoolManagerOptions {
  deps?: DriverDeps
  now?: () => number
  /** 测试注入：替换适配器工厂。 */
  createAdapter?: (record: ConnectionRecord) => DriverAdapter
}

/** 默认适配器工厂。 */
function defaultCreateAdapter(record: ConnectionRecord, deps: DriverDeps): DriverAdapter {
  switch (record.type) {
    case 'mysql':
      return createMysqlAdapter(record, deps)
    case 'postgres':
      return createPostgresAdapter(record, deps)
    case 'sqlite':
      return createSqliteAdapter(record, deps)
    case 'mongodb':
      return createMongoAdapter(record, deps)
    case 'redis':
      return createRedisAdapter(record, deps)
    default:
      throw new DbError('UNSUPPORTED_OPERATION', `不支持的连接类型：${record.type}`)
  }
}

/** 计算配置哈希：任何影响连接语义的字段都参与。 */
export function configHash(record: ConnectionRecord): string {
  const payload = JSON.stringify([
    record.type,
    record.host ?? '',
    record.port ?? '',
    record.username ?? '',
    record.password ?? '',
    record.database ?? '',
    record.schema ?? '',
    record.sslMode ?? '',
    record.url ?? '',
    record.allowWrites === true,
  ])
  return createHash('sha256').update(payload).digest('hex')
}

/** 创建适配器池。 */
export function createPoolManager(options: PoolManagerOptions = {}): PoolManager {
  const now = options.now ?? Date.now
  const deps = options.deps ?? {}
  const entries = new Map<string, PoolEntry>()
  let sweepTimer: NodeJS.Timeout | undefined
  let disposed = false

  const createAdapter = options.createAdapter ?? ((record: ConnectionRecord) => defaultCreateAdapter(record, deps))

  /** 关闭适配器；错误只吞掉，不影响池状态。 */
  const closeAdapter = async (entry: PoolEntry): Promise<void> => {
    try {
      await entry.adapter.close()
    } catch {
      // 关闭失败不影响池状态。
    }
  }

  /**
   * 退役一个条目：立刻从池里摘除，但在途任务归零后才关闭适配器。
   * @param entry 池条目。
   * @returns 关闭完成的 promise（幂等）。
   */
  const retireEntry = (entry: PoolEntry): Promise<void> => {
    if (entry.retired !== undefined) return entry.retired
    entry.draining = true
    if (entries.get(entry.key) === entry) entries.delete(entry.key)
    if (entry.active === 0) {
      entry.retired = closeAdapter(entry)
      return entry.retired
    }
    entry.retired = new Promise<void>(resolve => {
      entry.onIdle = (): void => {
        void closeAdapter(entry).then(resolve, resolve)
      }
    })
    return entry.retired
  }

  /** 按空闲时间与 LRU 淘汰，直到数量不超过上限。 */
  const enforceCap = (): void => {
    if (entries.size <= MAX_ADAPTERS) return
    const candidates = [...entries.values()].sort((left, right) => left.lastUsed - right.lastUsed)
    for (const entry of candidates) {
      if (entries.size <= MAX_ADAPTERS) break
      // 在途条目不打断：摘出 Map 后等归零再关。
      void retireEntry(entry)
    }
  }

  /** 取或创建条目。 */
  const ensureEntry = (record: ConnectionRecord): PoolEntry => {
    if (disposed) throw new DbError('CONNECTION_FAILED', '插件已停用，连接池已关闭')
    const hash = configHash(record)
    const existing = entries.get(record.id)
    if (existing !== undefined && existing.hash === hash) {
      existing.lastUsed = now()
      return existing
    }
    if (existing !== undefined) {
      // 配置变化：旧条目在途任务继续跑完，新条目立即接替。
      void retireEntry(existing)
    }
    const adapter = createAdapter(record)
    const entry: PoolEntry = {
      key: record.id,
      hash,
      adapter,
      lastUsed: now(),
      active: 0,
      queue: [],
      draining: false,
    }
    entries.set(record.id, entry)
    enforceCap()
    return entry
  }

  /** 申请一个并发槽位。 */
  const acquire = (entry: PoolEntry, waitMs: number): Promise<void> => {
    if (entry.active < ADAPTER_CONCURRENCY) {
      entry.active += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve, reject) => {
      const waiter = {
        grant: () => {
          clearTimeout(waiter.timer)
          entry.active += 1
          resolve()
        },
        timer: setTimeout(() => {
          const index = entry.queue.indexOf(waiter)
          if (index >= 0) entry.queue.splice(index, 1)
          reject(new DbError('BUSY', '连接并发已达上限，请稍后重试'))
        }, waitMs),
      }
      waiter.timer.unref?.()
      entry.queue.push(waiter)
    })
  }

  /** 释放槽位并唤醒下一个等待者。 */
  const release = (entry: PoolEntry): void => {
    entry.active = Math.max(0, entry.active - 1)
    entry.lastUsed = now()
    const next = entry.queue.shift()
    if (next !== undefined) next.grant()
    // grant 会同步把 active 加回去；只有真的归零才触发退役关闭。
    if (entry.active === 0 && entry.draining && entry.onIdle !== undefined) {
      const finish = entry.onIdle
      entry.onIdle = undefined
      finish()
    }
  }

  return {
    async run<T>(
      record: ConnectionRecord,
      task: (adapter: DriverAdapter) => Promise<T>,
      waitMs = 30000,
    ): Promise<T> {
      // 排队期间条目可能因配置变化被退役；拿到槽位后若已退役，换新条目重试一次。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const entry = ensureEntry(record)
        await acquire(entry, waitMs)
        if (entry.draining) {
          release(entry)
          continue
        }
        try {
          return await task(entry.adapter)
        } finally {
          release(entry)
        }
      }
      throw new DbError('BUSY', '连接正在切换，请稍后重试')
    },

    async invalidate(connectionId: string): Promise<void> {
      const entry = entries.get(connectionId)
      if (entry === undefined) return
      await retireEntry(entry)
    },

    start(): void {
      if (sweepTimer !== undefined || disposed) return
      sweepTimer = setInterval(() => {
        const timestamp = now()
        for (const entry of entries.values()) {
          if (entry.active !== 0) continue
          if (timestamp - entry.lastUsed <= IDLE_ADAPTER_MS) continue
          void retireEntry(entry)
        }
        enforceCap()
      }, IDLE_SWEEP_MS)
      sweepTimer.unref?.()
    },

    async dispose(): Promise<void> {
      disposed = true
      if (sweepTimer !== undefined) {
        clearInterval(sweepTimer)
        sweepTimer = undefined
      }
      const all = [...entries.values()]
      await Promise.all(all.map(entry => retireEntry(entry)))
    },

    size(): number {
      return entries.size
    },
  }
}
