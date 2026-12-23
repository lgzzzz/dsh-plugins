/**
 * Redis 适配器（ioredis）。
 *
 * - ioredis 懒加载：测试可通过 `deps.loadRedis` 注入假实现；
 * - 按库编号各建一条连接（最多 4 条，LRU 淘汰），首次使用时才真正 `connect`；
 * - 键空间用 SCAN / HSCAN / SSCAN 分页，单值最多展示 `LIMITS` 里的数量；
 * - 命令台与结构化写操作共用「token 数组 → 原始回复」通道，超时 / 取消时断开连接。
 * - 超时 / 取消后命令可能已经在服务端执行：写路径会明确告知「结果未知」，不假装没发生。
 */

import type {
  ConnectionRecord,
  DatabaseInfo,
  RedisCommandResult,
  RedisKeyInfo,
  RedisScanResult,
  RedisValue,
  SchemaInfo,
  SslMode,
  StatementResult,
  TableDescription,
  TableInfo,
  TestResult,
} from '../../protocol.ts'
import { LIMITS } from '../../protocol.ts'
import { CONNECT_TIMEOUT_MS } from '../limits.ts'
import { DbError } from '../errors.ts'
import { normalizeRedisReply } from '../serialize.ts'
import {
  buildRedisWriteCommand,
  classifyRedisCommand,
  isConnectionStateCommand,
} from '../redis/commands.ts'
import { resolveNetworkEndpoint } from './endpoint.ts'
import { wrapDriverError } from './errors.ts'
import { isTlsUnsupportedError } from './ssl.ts'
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

/** 键空间浏览（SCAN / 取值）的命令级超时（毫秒）。 */
const KEYSPACE_TIMEOUT_MS = LIMITS.defaultTimeoutMs

/** 连接测试（PING / INFO）的超时（毫秒）。 */
const TEST_TIMEOUT_MS = CONNECT_TIMEOUT_MS

/** 空实现：用于吞掉无需处理的错误。 */
function noop(): void {
  // 忽略。
}

/** 连接串里已由 sslMode 解析消费的 query 参数名。 */
const SSL_QUERY_KEY = /^(?:ssl[-_]?mode|tls|ssl)$/i

/**
 * 去掉连接串里已解析成 sslMode 的 query 参数。
 *
 * ioredis 的 `new Redis(url, options)` 先把 URL query 解析成选项、再用 `defaults` 合并，
 * URL 里的 `tls=false` 会以字符串 `"false"` 盖过我们显式传的 `tls: false`（字符串在
 * `options.tls ? "secureConnect" : "connect"` 里是真值），结果仍然尝试 TLS 并挂起；
 * `tls=0` 同理。这些参数的含义已经由 endpoint 解析并显式传给驱动，只留在 URL 里会冲突。
 */
function withoutSslQuery(url: string): string {
  try {
    const parsed = new URL(url)
    let removed = false
    for (const key of [...parsed.searchParams.keys()]) {
      if (!SSL_QUERY_KEY.test(key)) continue
      parsed.searchParams.delete(key)
      removed = true
    }
    return removed ? parsed.toString() : url
  } catch {
    // 解析不了的连接串原样交给 ioredis，由它报错。
    return url
  }
}

/** 解析库编号：只接受 0–15 的整数，越界 / 非数字一律报 INVALID_INPUT（不静默截断）。 */
function databaseIndexOf(value: string | undefined): number {
  if (value === undefined || value === '') return 0
  const text = String(value).trim()
  if (!/^\d+$/.test(text)) {
    throw new DbError('INVALID_INPUT', `Redis 库号必须是 0–${REDIS_MAX_DATABASE} 的整数：${text}`, {
      field: 'database',
    })
  }
  const index = Number(text)
  if (!Number.isInteger(index) || index < 0 || index > REDIS_MAX_DATABASE) {
    throw new DbError('INVALID_INPUT', `Redis 库号超出范围（0–${REDIS_MAX_DATABASE}）：${text}`, {
      field: 'database',
    })
  }
  return index
}

/** 安全解码 URL 路径段：非法百分号编码保留原文，交给库号校验报 INVALID_INPUT。 */
function decodePathSegment(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/**
 * 从连接串里读显式库编号（路径 `/2` 或 query `db=2`）；没写时返回 undefined。
 * 写了的库号同样按 0–15 校验，非法直接报错而不是忽略。
 */
function databaseFromUrl(url: string): number | undefined {
  try {
    const parsed = new URL(url)
    const raw = parsed.pathname.replace(/^\//, '')
    // endpoint 解析库号时同样解码 pathname：这里保持口径一致（/%32 → '2'）。
    const text = raw === '' ? '' : decodePathSegment(raw)
    if (text !== '') return databaseIndexOf(text)
    // query 的 db 已由 URLSearchParams 解码，不再二次解码。
    const fromQuery = parsed.searchParams.get('db')
    return fromQuery === null || fromQuery === '' ? undefined : databaseIndexOf(fromQuery)
  } catch (error) {
    if (error instanceof DbError) throw error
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

/** 构造取消错误：写 / 高危命令可能已在服务端执行，附带核对提示。 */
function cancelledError(mayHaveExecuted = false): DbError {
  return new DbError(
    'CANCELLED',
    mayHaveExecuted ? '操作已取消：写命令可能已在服务端执行' : '操作已取消',
    mayHaveExecuted
      ? { hint: '取消时命令已经发出：先用只读命令核对结果，再决定是否重试。' }
      : {},
  )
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

  /**
   * URL 里的库编号：路径 `/3` 或 query `?db=3`（路径优先，databaseFromUrl 负责校验 0–15）。
   * 返回文本形式，交给 databaseIndexOf 统一校验 / 转数字。
   */
  const urlDatabaseOf = (): string | undefined => {
    if (typeof endpoint.url !== 'string' || endpoint.url === '') return undefined
    const index = databaseFromUrl(endpoint.url)
    return index === undefined ? undefined : String(index)
  }

  /** 解析本次操作的目标库：请求值优先，其次连接记录，最后 URL（路径优先于 query `db`）。 */
  const databaseOf = (value: string | undefined): number =>
    databaseIndexOf(value ?? record.database ?? endpoint.database ?? urlDatabaseOf())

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

  /** sslMode → ioredis 的 tls 选项：false 关闭，对象开启（verify-full 才校验证书与主机名）。 */
  const tlsOption = (): false | { rejectUnauthorized: boolean } => {
    if (endpoint.sslMode === 'disable') return false
    return { rejectUnauthorized: endpoint.sslMode === 'verify-full' }
  }

  /**
   * 是否对该连接启用 TLS。
   *
   * Redis 的 TLS 惯例由 URL scheme 决定：`redis://` 明文、`rediss://` 加密。
   * `prefer` 对 Redis 解释为「跟随 scheme」（未填 URL / `redis://` 走明文，`rediss://` 走 TLS），
   * 不能像 SQL 驱动那样先试 TLS：明文 Redis 收到 TLS ClientHello 后既不回应也不关闭连接，
   * 握手会挂起到连接超时（10 秒），既连不上，也会把错误密码等真实错误掩盖成 TIMEOUT。
   * `require` / `verify-full` 仍强制 TLS，`disable` 强制明文。
   */
  const resolveUseTls = (sslMode: SslMode, scheme: string | undefined): boolean => {
    if (sslMode === 'disable') return false
    if (sslMode === 'require' || sslMode === 'verify-full') return true
    return scheme === 'rediss'
  }

  /**
   * 按库编号创建客户端：连接串优先，否则用 host / port 等字段。
   * 返回 lazyConnect、尚未连接的客户端；`useTls` 由 {@link resolveUseTls} 决定
   * （prefer 跟随 URL scheme，rediss:// 不支持 TLS 时回落明文）。
   */
  const createClient = async (database: number, useTls: boolean): Promise<any> => {
    const Redis = await loadRedisCtor()
    const options: Record<string, unknown> = {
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
      // 不重发「已发出但没收到回复」的命令：ioredis 默认 true，重连后会把它们再发一次，
      // 对 LPUSH / INCR / XADD / EVAL 这类非幂等写就是执行两次（审计 D-14）。
      // 取舍：网络抖动时这些写会直接暴露成失败（结果未知），由调用方核对后决定是否重试；
      // 相比「静默重复写」，我们选择让失败可见。DEL / SET 这类幂等命令重试由用户手动发起。
      autoResendUnfulfilledCommands: false,
      // 显式传 tls：URL 里的 rediss:// / ?tls= 不能盖过记录上的 sslMode。
      tls: useTls ? tlsOption() : false,
    }
    let client: any
    try {
      if (typeof endpoint.url === 'string' && endpoint.url !== '') {
        // URL 自带地址与认证；TLS 由上面的 tls 选项按 sslMode 覆盖。
        // sslMode 相关的 query 参数已解析并显式传给驱动，必须从 URL 里去掉（见 withoutSslQuery）。
        client = new Redis(withoutSslQuery(endpoint.url), options)
      } else {
        client = new Redis(options)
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
      let useTls = resolveUseTls(endpoint.sslMode, endpoint.scheme)
      const client = await createClient(database, useTls)
      if (closed) {
        try {
          client.disconnect()
        } catch {
          // 忽略。
        }
        throw new DbError('CONNECTION_FAILED', '连接已关闭')
      }
      const entry: ClientEntry = { client, tls: useTls, ready: Promise.resolve() }
      entry.ready = (async (): Promise<void> => {
        try {
          await connectClient(client, database)
          return
        } catch (error) {
          const original = rootError(client, error)
          // prefer + rediss://：只有「服务器不支持 TLS」才回落一次明文；认证 / 证书错误直接上抛。
          if (!(endpoint.sslMode === 'prefer' && useTls && isTlsUnsupportedError(original))) {
            dropClient(database, client)
            throw wrapDriverError(original)
          }
          useTls = false
          try {
            try {
              client.disconnect()
            } catch {
              // TLS 客户端已断开时忽略。
            }
            const plain = await createClient(database, false)
            entry.client = plain
            entry.tls = false
            await connectClient(plain, database)
            return
          } catch (fallbackError) {
            dropClient(database, entry.client)
            throw wrapDriverError(rootError(entry.client, fallbackError))
          }
        }
      })()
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

  /**
   * 校正缓存客户端当前所在的库。
   *
   * 客户端按库编号缓存，但共享连接的库号可能被别的命令改掉（历史上 SELECT 就是这样：
   * 执行后不丢弃客户端，后续 scan / get / del / FLUSHDB 全部打到切换后的库，审计 D-2）。
   * 除了把 SELECT 加入「执行后丢弃客户端」的命令集合，这里再兜一层：缓存客户端的
   * `condition.select` 与请求库不一致时，先切回请求的库再执行。
   */
  const alignDatabase = async (client: any, database: number): Promise<void> => {
    const condition = client?.condition
    const current = typeof condition?.select === 'number' ? condition.select : undefined
    if (current === undefined || current === database) return
    if (typeof client.select !== 'function') {
      throw new DbError('CONNECTION_FAILED', 'Redis 共享连接停在别的库上，且无法切回请求的库', {
        field: 'database',
        hint: '请重试；持续出现时检查命令台是否执行过切换库的命令。',
      })
    }
    await client.select(database)
  }

  /** 取一个已连接的目标库客户端。 */
  const getClient = async (database: number): Promise<any> => {
    if (closed) throw new DbError('CONNECTION_FAILED', '连接已关闭')
    const entry = await entryFor(database)
    try {
      await entry.ready
      await alignDatabase(entry.client, database)
    } catch (error) {
      throw wrapDriverError(rootError(entry.client, error))
    }
    return entry.client
  }

  /**
   * 给一条已在执行的命令加超时 / 取消竞速；超时或取消时断开客户端并抛 DbError。
   *
   * `mayHaveExecuted` 表示这条命令是写 / 高危命令：超时或取消时它可能已经在服务端生效，
   * 错误文案必须说「结果未知，可能已执行」，不能让调用方以为「没执行」（审计 D-6 / P2-22）。
   */
  const raceCommand = async <T>(
    database: number,
    client: any,
    execution: Promise<T>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    mayHaveExecuted = false,
  ): Promise<T> => {
    // 竞速结束后命令可能才 reject，先兜住避免未处理拒绝。
    execution.catch(noop)
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined

    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        dropClient(database, client)
        reject(new DbError(
          'TIMEOUT',
          mayHaveExecuted
            ? `Redis 命令执行超时（${timeoutMs} 毫秒）：结果未知，命令可能已在服务端执行`
            : `Redis 命令执行超时（${timeoutMs} 毫秒）`,
          mayHaveExecuted
            ? { hint: '超时后连接已断开，无法确认执行结果：先用只读命令（EXISTS / TYPE / GET / XLEN）核对，再决定是否重试。' }
            : {},
        ))
      }, timeoutMs)
    })

    const racers: Array<Promise<T>> = [execution, timedOut]
    if (signal !== undefined) {
      racers.push(new Promise<never>((_, reject) => {
        onAbort = (): void => {
          dropClient(database, client)
          reject(cancelledError(mayHaveExecuted))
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

  /** 执行一条命令；超时 / 取消时断开客户端并抛 DbError。 */
  const executeTokens = async (
    database: number,
    client: any,
    tokens: string[],
    timeoutMs: number,
    signal: AbortSignal | undefined,
    mayHaveExecuted = false,
  ): Promise<unknown> => {
    if (isAborted(signal)) throw cancelledError()
    return await raceCommand(database, client, runRedisTokens(client, tokens), timeoutMs, signal, mayHaveExecuted)
  }

  /** 不支持的 SQL 类操作统一报错。 */
  const unsupported = (): DbError => new DbError(
    'UNSUPPORTED_OPERATION',
    'Redis 连接不支持该操作，请使用键空间浏览或命令台',
  )

  /** 按类型读取一个键的值（调用方负责超时 / 错误包装）；未知 / 模块类型只返回键元数据。 */
  const readValue = async (client: any, key: string, cursor: string, itemLimit: number): Promise<RedisValue> => {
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
  }

  /** 键空间能力。 */
  const keyspace: KeyspaceOps = {
    async scan(options: RedisScanOptions): Promise<RedisScanResult> {
      const database = databaseOf(options.database)
      const client = await getClient(database)
      const cursor = typeof options.cursor === 'string' && options.cursor !== '' ? options.cursor : '0'
      const pattern = typeof options.pattern === 'string' && options.pattern !== '' ? options.pattern : '*'
      const count = clampInteger(options.count, 100, 1, SCAN_COUNT_MAX)
      try {
        return await raceCommand(database, client, (async (): Promise<RedisScanResult> => {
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
        })(), KEYSPACE_TIMEOUT_MS, undefined)
      } catch (error) {
        throw wrapDriverError(rootError(client, error))
      }
    },

    async get(options: RedisGetOptions): Promise<RedisValue> {
      const database = databaseOf(options.database)
      const client = await getClient(database)
      const key = options.key
      const cursor = typeof options.cursor === 'string' && options.cursor !== '' ? options.cursor : '0'
      const itemLimit = clampInteger(options.count, LIMITS.redisValueMaxItems, 1, LIMITS.redisValueMaxItems)
      try {
        return await raceCommand(
          database,
          client,
          readValue(client, key, cursor, itemLimit),
          KEYSPACE_TIMEOUT_MS,
          undefined,
        )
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
      // 非 read 命令（write / dangerous）超时或取消后可能已经执行，文案必须带上「结果未知」。
      const mayHaveExecuted = commandClass !== 'read'
      try {
        const reply = await executeTokens(
          database,
          client,
          options.tokens,
          timeoutMs,
          options.signal,
          mayHaveExecuted,
        )
        // 响应返回后才观察到中止：按读写区分文案，命令已有回复，不走竞速断开。
        if (isAborted(options.signal)) throw cancelledError(mayHaveExecuted)
        return {
          reply: normalizeRedisReply(reply),
          class: commandClass,
          durationMs: Math.max(0, now() - started),
        }
      } catch (error) {
        // 不因 signal 中止改写错误：raceCommand 的取消错误与服务端错误都保持原样。
        throw wrapDriverError(rootError(client, error))
      } finally {
        // 事务 / 订阅 / 认证等命令会改变连接状态：执行后丢弃客户端，避免污染后续请求。
        if (isConnectionStateCommand(options.tokens)) dropClient(database, client)
      }
    },

    async write(options: RedisWriteOptions): Promise<{ affected: number }> {
      const tokens = buildRedisWriteCommand(options)
      const database = databaseOf(options.database)
      const client = await getClient(database)
      const timeoutMs = timeoutOf(options.timeoutMs)
      // 写路径同样接取消信号：调用方（HTTP / 工具）断开后，命令可能已经发出，不能静默返回成功。
      const signal = (options as RedisWriteOptions & { signal?: AbortSignal }).signal
      if (isAborted(signal)) throw cancelledError()
      try {
        const execution = (async (): Promise<unknown> => {
          if (options.op === 'set') {
            // SET 会整体覆盖键：先看现有类型，只允许覆盖 string / 不存在的键，
            // 否则一次写入就会把 hash / list / zset 静默替换掉（审计 D-10 / P2-26）。
            const type = String(await client.type(options.key))
            if (type !== 'none' && type !== 'string') {
              throw new DbError(
                'CONFLICT',
                `键「${options.key}」当前类型是 ${type}，SET 会整体覆盖它`,
                {
                  field: 'key',
                  hint: '确认要覆盖时请先删除该键再写入，或在命令台执行 SET（高危命令需要审批）。',
                },
              )
            }
          }
          return await runRedisTokens(client, tokens)
        })()
        const reply = await raceCommand(database, client, execution, timeoutMs, signal, true)
        if (isAborted(signal)) throw cancelledError(true)
        // SET 之类返回 OK 的写操作没有计数，按 0 处理。
        return { affected: typeof reply === 'number' ? reply : 0 }
      } catch (error) {
        // 不因 signal 中止改写错误：响应后取消（cancelledError）与服务端错误都保持原样。
        throw wrapDriverError(rootError(client, error))
      }
    },
  }

  return {
    type: 'redis',

    async test(signal?: AbortSignal): Promise<TestResult> {
      const database = databaseIndexOf(record.database ?? endpoint.database ?? urlDatabaseOf())
      if (isAborted(signal)) throw cancelledError()
      let client: any
      try {
        client = await getClient(database)
        // 连接（含 URL 切库）期间已中止：断开客户端，不再发送 PING / INFO。
        if (isAborted(signal)) {
          dropClient(database, client)
          throw cancelledError()
        }
        const started = now()
        return await raceCommand(database, client, (async (): Promise<TestResult> => {
          await client.ping()
          // PING 返回后再检查一次：中止后不再发送 INFO。
          if (isAborted(signal)) throw cancelledError()
          const latencyMs = Math.max(0, now() - started)
          const info = String(await client.info('server'))
          if (isAborted(signal)) throw cancelledError()
          const matched = /(?:^|\r?\n)redis_version:([^\r\n]+)/.exec(info)
          const version = matched?.[1]?.trim() ?? ''
          return {
            serverVersion: version === '' ? 'Redis' : `Redis ${version}`,
            latencyMs,
            database: String(database),
          }
        })(), TEST_TIMEOUT_MS, signal)
      } catch (error) {
        // 不因 signal 中止改写错误：取消来自 raceCommand / 上面的检查，服务端错误保持原映射。
        throw wrapDriverError(rootError(client, error))
      }
    },

    async listDatabases(): Promise<DatabaseInfo[]> {
      return Array.from({ length: REDIS_MAX_DATABASE + 1 }, (_, index) => ({ name: String(index) }))
    },

    async listSchemas(database?: string): Promise<SchemaInfo[]> {
      return [{ name: String(databaseIndexOf(database ?? record.database ?? endpoint.database ?? urlDatabaseOf())) }]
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
  /** 当前客户端是否走 TLS（prefer + rediss:// 回落明文后为 false）。 */
  tls: boolean
  /** 连接（以及 URL 分支的切库）完成的 promise。 */
  ready: Promise<void>
}
