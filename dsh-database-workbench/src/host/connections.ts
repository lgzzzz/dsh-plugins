/**
 * 连接配置业务层：CRUD、连通性测试与视图。工具、HTTP 与 DataService 共用这一个实例。
 *
 * 所有对外方法返回 `{ ok:true, … }` / `{ ok:false, error }`，不把异常抛给调用方；
 * 密码只写不读，`toView` 永远不含 `password`。
 */

import type {
  ConnectionRecord,
  ConnectionView,
  DbType,
  TestResult,
  TypeInfo,
} from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import { DbError, failureOf, type FailureError } from './errors.ts'
import type { HistoryStore } from './history.ts'
import {
  assertNameAvailable,
  createConnectionId,
  isExternalSqliteFile,
  isPlainObject,
  mergePatch,
  nameKey,
  normalizeComplete,
  normalizeCreateInput,
  normalizePatchInput,
  normalizeStored,
  toView,
  uniqueCopyName,
  type NormalizedProfile,
} from './model.ts'
import type { PoolManager } from './pool.ts'
import {
  STATE_VERSION,
  readRevision,
  type DroppedReporter,
  type JsonStore,
  type StoreReporter,
} from './store.ts'
import {
  CONNECTION_TYPES,
  connectionTypeInfos,
  findConnectionType,
  typeInfo,
} from './types.ts'

/** 落盘状态。 */
export interface ConnectionsState {
  version: number
  updatedAt: string
  /** 单调递增的写入版本（旧文件没有该字段，按 0 处理）。 */
  revision?: number
  connections: ConnectionRecord[]
}

/** 成功 / 失败信封。 */
export type ServiceResult<T extends Record<string, unknown> = Record<string, never>> =
  | ({ ok: true } & T)
  | { ok: false; error: FailureError }

/** 连接服务。 */
export interface ConnectionsService {
  types(input?: { query?: unknown }): Promise<ServiceResult<{ count: number; types: TypeInfo[] }>>
  list(input?: { query?: unknown; type?: unknown }): Promise<ServiceResult<{ total: number; connections: ConnectionView[] }>>
  get(id: unknown): Promise<ServiceResult<{ connection: ConnectionView }>>
  create(profile: unknown): Promise<ServiceResult<{ connection: ConnectionView }>>
  update(id: unknown, patch: unknown): Promise<ServiceResult<{ connection: ConnectionView; passwordCleared?: boolean }>>
  duplicate(id: unknown, newName?: unknown): Promise<ServiceResult<{ connection: ConnectionView }>>
  remove(id: unknown, confirmName: unknown): Promise<ServiceResult<{ deleted: { id: string; name: string } }>>
  test(input: { id?: unknown; profile?: unknown }): Promise<ServiceResult<{ result: TestResult }>>
  records(): ConnectionRecord[]
  requireRecord(id: unknown): ConnectionRecord
  stateView(): {
    ok: true
    connections: ConnectionView[]
    types: TypeInfo[]
    stats: { count: number; byType: Record<string, number> }
    /** 磁盘文件当前 revision（供「被其他实例修改过」提示）。 */
    revision: number
    /** 最近一次整份留档（解析失败时）：界面可显示留档路径作为恢复入口（E-4 / E-12）。 */
    lastBackup?: { file: string; at: string }
    /** 最近一次读盘时被跳过的连接记录条数（E-12）。 */
    droppedRecords?: number
  }
}

/** 空状态工厂。 */
export function emptyConnections(now: Date): ConnectionsState {
  return { version: STATE_VERSION, updatedAt: now.toISOString(), connections: [] }
}

/**
 * 校验并迁移落盘状态。
 *
 * 超过 {@link LIMITS.maxConnections} 条不再按「文件损坏」处理：保留原文件，内存里截断到
 * 上限并通过 `report` 说明原因；其它不可修复的形状问题仍然抛错，交给存储留档。
 */
export function sanitizeConnections(
  value: unknown,
  report?: StoreReporter,
  onDropped?: DroppedReporter,
): ConnectionsState {
  const source = value as Partial<ConnectionsState>
  if (!Array.isArray(source.connections)) throw new Error('状态文件缺少 connections 数组')
  const limit = LIMITS.maxConnections
  let dropped = 0
  if (source.connections.length > limit) {
    dropped += source.connections.length - limit
    report?.(
      `连接配置有 ${source.connections.length} 条，超过上限 ${limit}；`
      + `已截断到 ${limit} 条继续启动，原文件保留未改动，下一次写盘前会另存 .dropped-* 留档`,
    )
  }
  const connections: ConnectionRecord[] = []
  for (const [index, raw] of source.connections.slice(0, limit).entries()) {
    // E-12：单条脏记录以前被静默丢弃；现在逐条 report，并计入 droppedRecords 供界面提示。
    if (!isPlainObject(raw)) {
      dropped += 1
      report?.(`连接配置第 ${index + 1} 条记录不是对象，已跳过（原文件未改动）`)
      continue
    }
    if (typeof raw.id !== 'string' || raw.id === '') {
      dropped += 1
      report?.(`连接配置第 ${index + 1} 条记录缺少有效 id，已跳过（原文件未改动）`)
      continue
    }
    connections.push(normalizeStored(raw))
  }
  if (dropped > 0) onDropped?.(dropped, '超出条数上限或被跳过的连接记录')
  return {
    version: STATE_VERSION,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : new Date(0).toISOString(),
    ...(typeof source.revision === 'number' ? { revision: readRevision(source.revision) } : {}),
    connections,
  }
}

/** 排序：updatedAt 倒序，同刻按名称。 */
function sortByUpdated(connections: readonly ConnectionRecord[]): ConnectionRecord[] {
  return [...connections].sort((left, right) => {
    if (left.updatedAt !== right.updatedAt) return left.updatedAt < right.updatedAt ? 1 : -1
    return left.name.localeCompare(right.name)
  })
}

/** query 模糊匹配 name / host / database / notes，大小写不敏感。 */
function matchesQuery(record: ConnectionRecord, query: string): boolean {
  if (query === '') return true
  return [record.name, record.host ?? '', record.database ?? '', record.notes ?? '']
    .some(text => text.toLowerCase().includes(query))
}

/** 组装存储记录。 */
function buildRecord(
  input: NormalizedProfile,
  id: string,
  createdAt: string,
  updatedAt: string,
): ConnectionRecord {
  return {
    id,
    name: input.name,
    type: input.type,
    ...(input.host === undefined ? {} : { host: input.host }),
    ...(input.port === undefined ? {} : { port: input.port }),
    ...(input.username === undefined ? {} : { username: input.username }),
    ...(input.password === undefined ? {} : { password: input.password }),
    ...(input.database === undefined ? {} : { database: input.database }),
    ...(input.schema === undefined ? {} : { schema: input.schema }),
    ...(input.sslMode === undefined ? {} : { sslMode: input.sslMode }),
    ...(input.url === undefined ? {} : { url: input.url }),
    ...(input.notes === undefined ? {} : { notes: input.notes }),
    allowWrites: input.allowWrites,
    color: input.color,
    createdAt,
    updatedAt,
  }
}

/** 连接 id 规范化。 */
function requireId(id: unknown): string {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new DbError('INVALID_INPUT', '缺少连接 id', { field: 'id' })
  }
  return id.trim()
}

/** 按 id 找记录；找不到抛 NOT_FOUND。 */
function findOrThrow(connections: readonly ConnectionRecord[], id: string): ConnectionRecord {
  const record = connections.find(entry => entry.id === id)
  if (record === undefined) {
    throw new DbError('NOT_FOUND', `找不到 id 为「${id}」的连接配置`, { field: 'id' })
  }
  return record
}

/** 创建连接服务。 */
export function createConnectionsService(options: {
  store: JsonStore<ConnectionsState>
  pool: PoolManager
  /** 删除连接时同步清掉该连接的历史；缺省时只删配置。 */
  history?: HistoryStore
  /** 可选的告警出口：保存指向已存在 SQLite 文件的连接时记一条日志（E-13）。 */
  onWarn?: (message: string) => void
  now?: () => Date
}): ConnectionsService {
  const { store, pool } = options
  const history = options.history
  const onWarn = options.onWarn ?? (() => {})
  const now = options.now ?? (() => new Date())
  const timestamp = (): string => now().toISOString()

  const records = (): ConnectionRecord[] => store.snapshot().connections

  /**
   * E-13：SQLite 指向已存在的数据库文件时不做限制（存量库本来就是常见用法），
   * 但保存时记一条日志并在视图里标记 `externalFile`，让「连到了别人的库」可见。
   */
  const warnExternalFile = (record: ConnectionRecord): void => {
    if (!isExternalSqliteFile(record)) return
    onWarn(
      `连接「${record.name}」指向已存在的 SQLite 文件 ${record.host ?? ''}`
      + `（allowWrites=${record.allowWrites ? 'true' : 'false'}）：该文件可能属于其他应用，写操作前请确认目标。`,
    )
  }

  const stateView = (): ReturnType<ConnectionsService['stateView']> => {
    const connections = sortByUpdated(records()).map(toView)
    const byType: Record<string, number> = {}
    for (const record of records()) byType[record.type] = (byType[record.type] ?? 0) + 1
    const status = store.status()
    return {
      ok: true,
      connections,
      types: connectionTypeInfos(),
      stats: { count: connections.length, byType },
      revision: status.revision,
      ...(status.lastBackup === undefined ? {} : { lastBackup: status.lastBackup }),
      ...(status.droppedRecords === undefined ? {} : { droppedRecords: status.droppedRecords }),
    }
  }

  return {
    records,
    stateView,

    requireRecord(id: unknown): ConnectionRecord {
      return findOrThrow(records(), requireId(id))
    },

    async types(input = {}) {
      try {
        const raw = isPlainObject(input) ? input : {}
        if (raw.query !== undefined && raw.query !== null && typeof raw.query !== 'string') {
          throw new DbError('INVALID_INPUT', 'query 必须是字符串', { field: 'query' })
        }
        const query = typeof raw.query === 'string' ? raw.query.trim().toLowerCase() : ''
        const types = CONNECTION_TYPES
          .filter(entry => query === '' || entry.key.includes(query) || entry.label.toLowerCase().includes(query))
          .map(typeInfo)
        return { ok: true, count: types.length, types }
      } catch (error) {
        return failureOf(error)
      }
    },

    async list(input = {}) {
      try {
        const raw = isPlainObject(input) ? input : {}
        if (raw.query !== undefined && raw.query !== null && typeof raw.query !== 'string') {
          throw new DbError('INVALID_INPUT', 'query 必须是字符串', { field: 'query' })
        }
        let type = ''
        if (raw.type !== undefined && raw.type !== null && raw.type !== '') {
          if (typeof raw.type !== 'string') {
            throw new DbError('INVALID_INPUT', 'type 必须是字符串', { field: 'type' })
          }
          if (findConnectionType(raw.type.trim()) === undefined) {
            throw new DbError('UNKNOWN_TYPE', '不支持的连接类型；只支持 mysql / postgres / sqlite / mongodb / redis', { field: 'type' })
          }
          type = raw.type.trim()
        }
        const query = typeof raw.query === 'string' ? raw.query.trim().toLowerCase() : ''
        const connections = sortByUpdated(records())
          .filter(record => (type === '' || record.type === type) && matchesQuery(record, query))
          .map(toView)
        return { ok: true, total: connections.length, connections }
      } catch (error) {
        return failureOf(error)
      }
    },

    async get(id) {
      try {
        return { ok: true, connection: toView(findOrThrow(records(), requireId(id))) }
      } catch (error) {
        return failureOf(error)
      }
    },

    async create(profile) {
      try {
        const input = normalizeCreateInput(profile)
        const createdAt = timestamp()
        let created: ConnectionRecord | undefined
        const state = await store.update(current => {
          assertNameAvailable(current.connections, input.name)
          if (current.connections.length >= LIMITS.maxConnections) {
            throw new DbError('LIMIT_REACHED', `最多保存 ${LIMITS.maxConnections} 个连接配置`)
          }
          created = buildRecord(input, createConnectionId(current.connections), createdAt, createdAt)
          return { ...current, connections: [...current.connections, created] }
        })
        const record = created ?? state.connections[state.connections.length - 1]
        warnExternalFile(record)
        return { ok: true, connection: toView(record) }
      } catch (error) {
        return failureOf(error)
      }
    },

    async update(id, patch) {
      try {
        const connectionId = requireId(id)
        const normalizedPatch = normalizePatchInput(patch ?? {})
        // 显式写了 password（包括空串 / null 表示清除）就不自动清空。
        const explicitPassword = isPlainObject(patch) && Object.hasOwn(patch, 'password')
        const updatedAt = timestamp()
        let updated: ConnectionRecord | undefined
        let passwordCleared = false
        // 读-改-写全部在存储队列内完成：并发 update 不会互相覆盖。
        await store.update(current => {
          const target = findOrThrow(current.connections, connectionId)
          const merged = mergePatch(target as unknown as Record<string, unknown>, normalizedPatch)
          const candidate = normalizeComplete(merged)
          // 凭据绑定在旧 endpoint 上：host / url / type 变化后不能把旧密码发往新目标。
          const endpointChanged =
            (Object.hasOwn(normalizedPatch, 'type') && normalizedPatch.type !== target.type)
            || (Object.hasOwn(normalizedPatch, 'host') && normalizedPatch.host !== target.host)
            || (Object.hasOwn(normalizedPatch, 'url') && normalizedPatch.url !== target.url)
          if (endpointChanged && !explicitPassword) {
            passwordCleared = typeof target.password === 'string' && target.password !== ''
            delete candidate.password
          }
          assertNameAvailable(current.connections, candidate.name, connectionId)
          updated = buildRecord(candidate, connectionId, target.createdAt, updatedAt)
          return {
            ...current,
            connections: current.connections.map(entry => (entry.id === connectionId ? updated as ConnectionRecord : entry)),
          }
        })
        // 配置可能影响连接语义：关闭旧适配器，下次使用时按新配置重建。
        await pool.invalidate(connectionId)
        const record = updated ?? findOrThrow(records(), connectionId)
        warnExternalFile(record)
        return {
          ok: true,
          connection: toView(record),
          ...(passwordCleared ? { passwordCleared: true } : {}),
        }
      } catch (error) {
        return failureOf(error)
      }
    },

    async duplicate(id, newName) {
      try {
        const sourceId = requireId(id)
        const source = findOrThrow(records(), sourceId)
        let requested: string
        if (newName === undefined || newName === null) {
          requested = `${source.name} 副本`
        } else if (typeof newName !== 'string') {
          throw new DbError('INVALID_INPUT', 'newName 必须是字符串', { field: 'newName' })
        } else {
          requested = newName.trim() === '' ? `${source.name} 副本` : newName
        }
        const createdAt = timestamp()
        let created: ConnectionRecord | undefined
        await store.update(current => {
          const target = findOrThrow(current.connections, sourceId)
          if (current.connections.length >= LIMITS.maxConnections) {
            throw new DbError('LIMIT_REACHED', `最多保存 ${LIMITS.maxConnections} 个连接配置`)
          }
          const copy = normalizeComplete(target as unknown as Record<string, unknown>)
          const name = uniqueCopyName(requested, current.connections)
          created = buildRecord(
            { ...copy, name },
            createConnectionId(current.connections),
            createdAt,
            createdAt,
          )
          return { ...current, connections: [...current.connections, created] }
        })
        if (created === undefined) throw new DbError('IO_ERROR', '复制失败')
        warnExternalFile(created)
        return { ok: true, connection: toView(created) }
      } catch (error) {
        return failureOf(error)
      }
    },

    async remove(id, confirmName) {
      try {
        const connectionId = requireId(id)
        const existing = findOrThrow(records(), connectionId)
        if (typeof confirmName !== 'string' || confirmName !== existing.name) {
          throw new DbError('CONFIRM_MISMATCH', '确认名必须与当前连接名完全一致', { field: 'confirmName' })
        }
        await store.update(current => {
          const target = findOrThrow(current.connections, connectionId)
          if (typeof confirmName !== 'string' || confirmName !== target.name) {
            throw new DbError('CONFIRM_MISMATCH', '确认名必须与当前连接名完全一致', { field: 'confirmName' })
          }
          return {
            ...current,
            connections: current.connections.filter(entry => entry.id !== connectionId),
          }
        })
        await pool.invalidate(connectionId)
        // 连接已删除，它的查询历史也不再有任何归属；避免 /state 继续回显旧密码上下文。
        if (history !== undefined) await history.clearConnection(connectionId)
        return { ok: true, deleted: { id: connectionId, name: existing.name } }
      } catch (error) {
        return failureOf(error)
      }
    },

    async test(input) {
      try {
        const raw = isPlainObject(input) ? input : {}
        const tempId = `test-${nameKey(String(raw.id ?? 'profile'))}-${Math.random().toString(36).slice(2, 8)}`
        let record: ConnectionRecord
        if (raw.profile !== undefined) {
          const profile = normalizeCreateInput(raw.profile)
          const timestampValue = timestamp()
          record = buildRecord(profile, tempId, timestampValue, timestampValue)
        } else {
          record = findOrThrow(records(), requireId(raw.id))
        }
        try {
          const result = await pool.run(record, adapter => adapter.test(), 15000)
          return { ok: true, result }
        } finally {
          if (raw.profile !== undefined) await pool.invalidate(tempId)
        }
      } catch (error) {
        return failureOf(error)
      }
    },
  }
}

/** 类型断言辅助：判断信封是否成功。 */
export function isOk<T extends Record<string, unknown>>(
  result: ServiceResult<T>,
): result is { ok: true } & T {
  return result.ok === true
}

/** 类型键是否为受支持类型。 */
export function isSupportedDbType(value: unknown): value is DbType {
  return findConnectionType(value) !== undefined
}
