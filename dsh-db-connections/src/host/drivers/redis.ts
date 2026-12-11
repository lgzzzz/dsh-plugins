/**
 * Redis 适配器（ioredis）。
 *
 * - ioredis 懒加载：测试可通过 `deps.loadRedis` 注入假实现；
 * - 按库编号各建一条连接（最多 4 条，LRU 淘汰），首次使用时才真正 `connect`；
 * - 键空间用 SCAN / HSCAN / SSCAN 分页，单值最多展示 `LIMITS` 里的数量；
 * - 命令台与结构化写操作共用「token 数组 → 原始回复」通道，超时 / 取消时断开连接。
 */

import type {
  ConnectionRecord,
  DatabaseInfo,
  RedisCommandResult,
  RedisKeyInfo,
  RedisScanResult,
  RedisValue,
  SchemaInfo,
  StatementResult,
  TableDescription,
  TableInfo,
  TestResult,
} from '../../protocol.ts'
import { LIMITS } from '../../protocol.ts'
import { CONNECT_TIMEOUT_MS } from '../limits.ts'
import { DbError } from '../errors.ts'
import { normalizeRedisReply } from '../serialize.ts'
import { buildRedisWriteCommand, classifyRedisCommand } from '../redis/commands.ts'
import { resolveNetworkEndpoint } from './endpoint.ts'
import { wrapDriverError } from './errors.ts'
import type {
  DriverAdapter,
  DriverDeps,
  KeyspaceOps,
  RedisCommandOptions,
  RedisGetOptions,
  RedisScanOptions,
  RedisWriteOptions,
} from './types.ts'

/** Redis 最大库编号（含）。 */
const REDIS_MAX_DATABASE = 15

/** 同时保留的客户端上限：每个库编号一条。 */
const MAX_CLIENTS = 4

/** 字符串值直接 GET 的字节上限；超过则用 GETRANGE 截取前 64 KiB。 */
const STRING_GET_MAX_BYTES = 64 * 1024

/** SCAN 单次 COUNT 上限。 */
const SCAN_COUNT_MAX = LIMITS.redisScanMaxKeys

/** 空实现：用于吞掉无需处理的错误。 */
function noop(): void {
  // 忽略。
}

/** 解析库编号：非法值回退 0，超出上限按上限处理。 */
function databaseIndexOf(value: string | undefined): number {
  const index = Number(value ?? '0')
  if (!Number.isInteger(index) || index < 0) return 0
  return Math.min(index, REDIS_MAX_DATABASE)
}

/** 从连接串里读显式库编号；没写时返回 undefined（Redis 默认 0 号库）。 */
function databaseFromUrl(url: string): number | undefined {
  try {
    const parsed = new URL(url)
    const text = parsed.pathname.replace(/^\//, '')
    if (text === '') return undefined
    const index = Number(text)
    return Number.isInteger(index) && index >= 0 ? index : undefined
  } catch {
    return undefined
  }
}

/** 数值兜底。 */
function numberOr(value: unknown, fallback: number): number {
  if (value === null || value === undefined || value === '') return fallback
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? number : fallback
}

/** 把数字收进 [min, max]；不是有限数时用 fallback。 */
function clampInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  const integer = Math.trunc(value)
  if (integer < min) return min
  if (integer > max) return max
  return integer
}

/** 归一化命令超时。 */
function timeoutOf(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return LIMITS.defaultTimeoutMs
  return Math.min(Math.trunc(value), LIMITS.maxTimeoutMs)
}

/** 信号是否已经中止。 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** 是否为 ioredis 的「已经连接 / 正在连接」错误（lazyConnect 下重复 connect 会抛）。 */
function isAlreadyConnectedError(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return message.includes('already connecting') || message.includes('already connected')
}

/** 读取 `pipeline.exec()` 里第 index 条命令的值（每项是 [error, value]）。 */
function pipelineValue(replies: unknown, index: number): unknown {
  if (!Array.isArray(replies)) return undefined
  const item: unknown = replies[index]
  if (Array.isArray(item)) return item[1]
  return item
}

/** 读取 SCAN 系列命令的 `[cursor, items]` 回复。 */
function scanPageOf(reply: unknown): { cursor: string; items: unknown[] } {
  if (!Array.isArray(reply)) return { cursor: '0', items: [] }
  return {
    cursor: String(reply[0] ?? '0'),
    items: Array.isArray(reply[1]) ? reply[1] : [],
  }
}

/**
 * 用 token 数组发送一条原始命令。
 *
 * ioredis 的 `sendCommand` 只接受 Command 实例，`call(...tokens)` 才是原始命令入口；
 * 这里优先 `call`，并兼容只实现了 `sendCommand(tokens)` 的测试替身。
 */
async function runRedisTokens(client: any, tokens: string[]): Promise<unknown> {
  if (typeof client.call === 'function') return await client.call(...tokens)
  if (typeof client.sendCommand === 'function') return await client.sendCommand(tokens)
  throw new DbError('QUERY_FAILED', 'Redis 客户端不支持发送命令')
}

/** 创建 Redis 适配器。 */
export function createRedisAdapter(record: ConnectionRecord, deps: DriverDeps = {}): DriverAdapter {
  const endpoint = resolveNetworkEndpoint(record)
  const now = deps.now ?? Date.now
  const clients = new Map<number, ClientEntry>()
  const creating = new Map<number, Promise<ClientEntry>>()
  /** ioredis 把 ECONNREFUSED 等原始错误放在 error 事件里，这里留着给通用错误兜底。 */
  const lastErrors = new WeakMap<object, unknown>()
  let redisCtorPromise: Promise<any> | undefined
  let closed = false

  /** 解析本次操作的目标库：请求值优先，其次连接记录，最后连接串里的库编号。 */
  const databaseOf = (value: string | undefined): number =>
    databaseIndexOf(value ?? record.database ?? endpoint.database)

  /** 把 ioredis 的通用断连文案还原成 error 事件里的原始错误。 */
  const rootError = (client: any, error: unknown): unknown => {
    if (typeof client !== 'object' || client === null) return error
    const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
    const generic = message.includes('connection is closed')
      || message.includes('max retries per request')
      || message.includes("stream isn't writeable")
    if (!generic) return error
    return lastErrors.get(client) ?? error
  }

  /** 懒加载 ioredis 模块并取出 Redis 构造函数。 */
  const loadRedisCtor = (): Promise<any> => {
    if (redisCtorPromise !== undefined) return redisCtorPromise
    const pending = (async (): Promise<any> => {
      let module: unknown
      try {
        module = deps.loadRedis !== undefined ? await deps.loadRedis() : await import('ioredis')
      } catch (error) {
        throw new DbError(
          'DRIVER_UNAVAILABLE',
          '缺少 ioredis 驱动：在插件仓库根目录执行 pnpm install 后重试',
          { detail: error instanceof Error ? error.message : String(error) },
        )
      }
      const shape = module as { default?: unknown; Redis?: unknown } | undefined
      const ctor = shape?.default ?? shape?.Redis ?? module
      if (typeof ctor !== 'function') {
        throw new DbError(
          'DRIVER_UNAVAILABLE',
          '缺少 ioredis 驱动：在插件仓库根目录执行 pnpm install 后重试',
          { detail: '加载到的 ioredis 模块没有 Redis 构造函数' },
        )
      }
      return ctor
    })()
    redisCtorPromise = pending
    pending.catch(() => {
      if (redisCtorPromise === pending) redisCtorPromise = undefined
    })
    return pending
  }

  /** 按库编号创建客户端：连接串优先，否则用 host / port 等字段。 */
  const createClient = async (database: number): Promise<any> => {
    const Redis = await loadRedisCtor()
    const options = {
      host: endpoint.host,
      port: endpoint.port,
      ...(endpoint.username === undefined ? {} : { username: endpoint.username }),
      ...(endpoint.password === undefined ? {} : { password: endpoint.password }),
      db: database,
      connectTimeout: CONNECT_TIMEOUT_MS,
      maxRetriesPerRequest: 1,
      enableReadyCheck: true,
      lazyConnect: true,
      retryStrategy: (times: number): number | null => (times > 2 ? null : Math.min(times * 200, 1000)),
    }
    let client: any
    try {
      if (typeof endpoint.url === 'string' && endpoint.url !== '') {
        // URL 自带地址、认证与 TLS（rediss://）；超时 / 重试等运行参数仍按统一配置。
        client = new Redis(endpoint.url, options)
      } else {
        client = new Redis({ ...options, tls: endpoint.sslMode !== 'disable' })
      }
    } catch (error) {
      throw wrapDriverError(error)
    }
    // ioredis 是 EventEmitter：不挂 error 监听会让驱动错误变成未捕获异常。
    if (typeof client.on === 'function') {
      client.on('error', (error: unknown) => {
        lastErrors.set(client, error)
      })
      client.on('ready', () => {
        lastErrors.delete(client)
      })
    }
    return client
  }

  /** 建立连接；URL 分支里连接串的库编号可能和请求的库不同，连接后切库。 */
  const connectClient = async (client: any, database: number): Promise<void> => {
    try {
      if (client.status !== 'ready') await client.connect()
    } catch (error) {
      if (!isAlreadyConnectedError(error)) throw rootError(client, error)
    }
    if (typeof endpoint.url === 'string' && endpoint.url !== '' && typeof client.select === 'function') {
      // 连接串没写库编号时用的是上面的 options.db，无需再切库。
      const urlDatabase = databaseFromUrl(endpoint.url)
      if (urlDatabase !== undefined && urlDatabase !== database) await client.select(database)
    }
  }

  /** 断开并移除某个客户端（超时 / 取消 / 连接失败时调用）。 */
  const dropClient = (database: number, client: any): void => {
    const entry = clients.get(database)
    if (entry !== undefined && entry.client === client) clients.delete(database)
    try {
      client.disconnect()
    } catch {
      // 断开失败不影响调用方看到的错误。
    }
  }

  /** 按 LRU 淘汰，保证客户端数量不超过 keep。 */
  const evictClients = (keep: number): void => {
    while (clients.size > keep) {
      const oldest = clients.entries().next()
      if (oldest.done === true) break
      const [database, entry] = oldest.value
      clients.delete(database)
      try {
        entry.client.disconnect()
      } catch {
        // 忽略。
      }
    }
  }

  /** 取（或懒建）某个库编号的客户端条目。 */
  const entryFor = async (database: number): Promise<ClientEntry> => {
    const existing = clients.get(database)
    if (existing !== undefined) {
      // 触及 LRU：删除后重插，Map 迭代顺序保持最近使用在后。
      clients.delete(database)
      clients.set(database, existing)
      return existing
    }
    const inFlight = creating.get(database)
    if (inFlight !== undefined) return await inFlight
    const creation = (async (): Promise<ClientEntry> => {
      evictClients(MAX_CLIENTS - 1)
      const client = await createClient(database)
      if (closed) {
        try {
          client.disconnect()
        } catch {
          // 忽略。
        }
        throw new DbError('CONNECTION_FAILED', '连接已关闭')
      }
      const entry: ClientEntry = { client, ready: Promise.resolve() }
      entry.ready = (async (): Promise<void> => {
        await connectClient(client, database)
      })().catch((error: unknown) => {
        dropClient(database, client)
        throw wrapDriverError(rootError(client, error))
      })
      // 连接可能在被 getClient 等待前就失败，先挂处理器避免未处理拒绝。
      void entry.ready.catch(noop)
      clients.set(database, entry)
      evictClients(MAX_CLIENTS)
      return entry
    })()
    creating.set(database, creation)
    try {
      return await creation
    } finally {
      creating.delete(database)
    }
  }

  /** 取一个已连接的目标库客户端。 */
  const getClient = async (database: number): Promise<any> => {
    if (closed) throw new DbError('CONNECTION_FAILED', '连接已关闭')
    const entry = await entryFor(database)
    try {
      await entry.ready
    } catch (error) {
      throw wrapDriverError(rootError(entry.client, error))
    }
    return entry.client
  }

  /** 执行一条命令；超时 / 取消时断开客户端并抛 DbError。 */
  const executeTokens = async (
    database: number,
    client: any,
    tokens: string[],
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<unknown> => {
    if (isAborted(signal)) throw new DbError('CANCELLED', '操作已取消')
    const execution = runRedisTokens(client, tokens)
    // 竞速结束后命令可能才 reject，先兜住避免未处理拒绝。
    execution.catch(noop)
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined

    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        dropClient(database, client)
        reject(new DbError('TIMEOUT', `Redis 命令执行超时（${timeoutMs} 毫秒）`))
      }, timeoutMs)
    })

    const racers: Array<Promise<unknown>> = [execution, timedOut]
    if (signal !== undefined) {
      racers.push(new Promise<never>((_, reject) => {
        onAbort = (): void => {
          dropClient(database, client)
          reject(new DbError('CANCELLED', '操作已取消'))
        }
        if (signal.aborted) {
          onAbort()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }))
    }

    try {
      return await Promise.race(racers)
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
    }
  }

  /** 不支持的 SQL 类操作统一报错。 */
  const unsupported = (): DbError => new DbError(
    'UNSUPPORTED_OPERATION',
    'Redis 连接不支持该操作，请使用键空间浏览或命令台',
  )

  /** 键空间能力。 */
  const keyspace: KeyspaceOps = {
    async scan(options: RedisScanOptions): Promise<RedisScanResult> {
      const client = await getClient(databaseOf(options.database))
      const cursor = typeof options.cursor === 'string' && options.cursor !== '' ? options.cursor : '0'
      const pattern = typeof options.pattern === 'string' && options.pattern !== '' ? options.pattern : '*'
      const count = clampInteger(options.count, 100, 1, SCAN_COUNT_MAX)
      try {
        const reply = await client.scan(cursor, 'MATCH', pattern, 'COUNT', count)
        const nextCursor = Array.isArray(reply) ? String(reply[0] ?? '0') : '0'
        const rawKeys: unknown[] = Array.isArray(reply) && Array.isArray(reply[1]) ? reply[1] : []
        const keys = rawKeys.slice(0, SCAN_COUNT_MAX).map(key => String(key))
        if (keys.length === 0) {
          return { keys: [], cursor: nextCursor, scanned: 0, finished: nextCursor === '0' }
        }
        // TYPE / PTTL 各下发一次，一次 pipeline 拿回全部键的元数据。
        const pipeline = client.pipeline()
        for (const key of keys) {
          pipeline.type(key)
          pipeline.pttl(key)
        }
        const replies: unknown = await pipeline.exec()
        const keyInfos: RedisKeyInfo[] = keys.map((key, index) => ({
          key,
          type: String(pipelineValue(replies, index * 2) ?? 'none'),
          ttlMs: numberOr(pipelineValue(replies, index * 2 + 1), -1),
        }))
        return {
          keys: keyInfos,
          cursor: nextCursor,
          scanned: keyInfos.length,
          finished: nextCursor === '0',
        }
      } catch (error) {
        throw wrapDriverError(rootError(client, error))
      }
    },

    async get(options: RedisGetOptions): Promise<RedisValue> {
      const client = await getClient(databaseOf(options.database))
      const key = options.key
      const cursor = typeof options.cursor === 'string' && options.cursor !== '' ? options.cursor : '0'
      const itemLimit = clampInteger(options.count, LIMITS.redisValueMaxItems, 1, LIMITS.redisValueMaxItems)
      try {
        const type = String(await client.type(key))
        const ttlMs = numberOr(await client.pttl(key), -1)
        if (type === 'string') {
          const length = numberOr(await client.strlen(key), 0)
          const truncated = length > STRING_GET_MAX_BYTES
          const raw = truncated
            ? await client.getrange(key, 0, STRING_GET_MAX_BYTES - 1)
            : await client.get(key)
          return {
            key,
            type,
            ttlMs,
            length,
            value: raw === null || raw === undefined ? null : String(raw),
            truncated,
          }
        }
        if (type === 'hash') {
          const length = numberOr(await client.hlen(key), 0)
          const page = scanPageOf(await client.hscan(key, cursor, 'COUNT', itemLimit))
          const fields: Array<[string, string]> = []
          for (let index = 0; index + 1 < page.items.length && fields.length < itemLimit; index += 2) {
            fields.push([String(page.items[index]), String(page.items[index + 1])])
          }
          return {
            key,
            type,
            ttlMs,
            length,
            value: { fields },
            truncated: length > fields.length,
            cursor: page.cursor,
          }
        }
        if (type === 'list') {
          const length = numberOr(await client.llen(key), 0)
          const raw: unknown[] = await client.lrange(key, 0, itemLimit - 1)
          const items = (Array.isArray(raw) ? raw : []).slice(0, itemLimit).map(item => String(item))
          return {
            key,
            type,
            ttlMs,
            length,
            value: { items },
            truncated: length > items.length,
          }
        }
        if (type === 'set') {
          const length = numberOr(await client.scard(key), 0)
          const page = scanPageOf(await client.sscan(key, cursor, 'COUNT', itemLimit))
          const members = page.items.slice(0, itemLimit).map(item => String(item))
          return {
            key,
            type,
            ttlMs,
            length,
            value: { members },
            truncated: length > members.length,
            cursor: page.cursor,
          }
        }
        if (type === 'zset') {
          const length = numberOr(await client.zcard(key), 0)
          const raw: unknown[] = await client.zrange(key, 0, itemLimit - 1, 'WITHSCORES')
          const flat = Array.isArray(raw) ? raw : []
          const members: Array<{ member: string; score: number }> = []
          for (let index = 0; index + 1 < flat.length && members.length < itemLimit; index += 2) {
            members.push({ member: String(flat[index]), score: numberOr(flat[index + 1], 0) })
          }
          return {
            key,
            type,
            ttlMs,
            length,
            value: { members },
            truncated: length > members.length,
          }
        }
        if (type === 'stream') {
          const length = numberOr(await client.xlen(key), 0)
          const streamLimit = Math.min(itemLimit, LIMITS.redisStreamMaxItems)
          const raw: unknown[] = await client.xrange(key, '-', '+', 'COUNT', streamLimit)
          const entries: Array<{ id: string; fields: string[] }> = []
          for (const item of Array.isArray(raw) ? raw : []) {
            if (entries.length >= streamLimit) break
            if (!Array.isArray(item)) continue
            const fields = Array.isArray(item[1]) ? item[1].map(value => String(value)) : []
            entries.push({ id: String(item[0] ?? ''), fields })
          }
          return {
            key,
            type,
            ttlMs,
            length,
            value: { entries },
            truncated: length > entries.length,
          }
        }
        // 未知 / 模块类型（json、向量集等）：只给键元数据。
        return { key, type, ttlMs, length: 0, value: null, truncated: false }
      } catch (error) {
        throw wrapDriverError(rootError(client, error))
      }
    },

    async command(options: RedisCommandOptions): Promise<RedisCommandResult> {
      const commandClass = classifyRedisCommand(options.tokens)
      const database = databaseOf(options.database)
      const client = await getClient(database)
      const timeoutMs = timeoutOf(options.timeoutMs)
      const started = now()
      try {
        const reply = await executeTokens(database, client, options.tokens, timeoutMs, options.signal)
        if (isAborted(options.signal)) throw new DbError('CANCELLED', '操作已取消')
        return {
          reply: normalizeRedisReply(reply),
          class: commandClass,
          durationMs: Math.max(0, now() - started),
        }
      } catch (error) {
        if (isAborted(options.signal)) throw new DbError('CANCELLED', '操作已取消')
        throw wrapDriverError(rootError(client, error))
      }
    },

    async write(options: RedisWriteOptions): Promise<{ affected: number }> {
      const tokens = buildRedisWriteCommand(options)
      const database = databaseOf(options.database)
      const client = await getClient(database)
      const timeoutMs = timeoutOf(options.timeoutMs)
      try {
        const reply = await executeTokens(database, client, tokens, timeoutMs, undefined)
        // SET 之类返回 OK 的写操作没有计数，按 0 处理。
        return { affected: typeof reply === 'number' ? reply : 0 }
      } catch (error) {
        throw wrapDriverError(rootError(client, error))
      }
    },
  }

  return {
    type: 'redis',

    async test(signal?: AbortSignal): Promise<TestResult> {
      const database = databaseIndexOf(record.database ?? endpoint.database)
      if (isAborted(signal)) throw new DbError('CANCELLED', '操作已取消')
      let client: any
      try {
        client = await getClient(database)
        const started = now()
        await client.ping()
        const latencyMs = Math.max(0, now() - started)
        const info = String(await client.info('server'))
        if (isAborted(signal)) throw new DbError('CANCELLED', '操作已取消')
        const matched = /(?:^|\r?\n)redis_version:([^\r\n]+)/.exec(info)
        const version = matched?.[1]?.trim() ?? ''
        return {
          serverVersion: version === '' ? 'Redis' : `Redis ${version}`,
          latencyMs,
          database: String(database),
        }
      } catch (error) {
        if (isAborted(signal)) throw new DbError('CANCELLED', '操作已取消')
        throw wrapDriverError(rootError(client, error))
      }
    },

    async listDatabases(): Promise<DatabaseInfo[]> {
      return Array.from({ length: REDIS_MAX_DATABASE + 1 }, (_, index) => ({ name: String(index) }))
    },

    async listSchemas(database?: string): Promise<SchemaInfo[]> {
      return [{ name: String(databaseIndexOf(database ?? record.database ?? endpoint.database)) }]
    },

    async listTables(): Promise<TableInfo[]> {
      throw unsupported()
    },

    async describe(): Promise<TableDescription> {
      throw unsupported()
    },

    async runStatements(): Promise<StatementResult[]> {
      throw unsupported()
    },

    keyspace,

    async close(): Promise<void> {
      closed = true
      const entries = [...clients.values()]
      clients.clear()
      for (const entry of entries) {
        try {
          entry.client.disconnect()
        } catch {
          // 关闭失败不改变插件卸载结果。
        }
      }
    },
  }
}

/** 按库编号缓存的客户端条目。 */
interface ClientEntry {
  client: any
  /** 连接（以及 URL 分支的切库）完成的 promise。 */
  ready: Promise<void>
}
