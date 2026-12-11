/**
 * 非 SQL 数据服务：MongoDB 文档查询 / 写入，Redis 键空间浏览 / 命令 / 结构化写入。
 */

import type {
  MongoQueryOperation,
  MongoWriteOperation,
  RedisCommandResult,
  RedisScanResult,
  RedisValue,
  ResultSet,
} from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import { DbError, failureOf } from './errors.ts'
import {
  type DataContext,
  type DataResult,
  type MongoQueryInput,
  type MongoWriteInput,
  type QueryInput,
  type RedisCommandInput,
  type RedisGetInput,
  type RedisScanInput,
  type RedisWriteInput,
  addHistory,
  assertCapability,
  clampRows,
  clampTimeout,
  optionalText,
  readBoolean,
  recordOf,
  requireDangerousApproval,
  requireText,
  requireWrites,
} from './data-shared.ts'
import { buildRedisWriteCommand, classifyRedisCommand, parseCommandLine } from './redis/commands.ts'
import type { RedisWriteOp } from './drivers/types.ts'

/** MongoDB 数据服务。 */
export interface MongoDataService {
  query(input: QueryInput): Promise<DataResult<{ result: ResultSet }>>
  write(input: MongoWriteInput): Promise<DataResult<{ matched: number; modified: number; inserted: number; deleted: number }>>
}

/** Redis 数据服务。 */
export interface RedisDataService {
  scan(input: RedisScanInput): Promise<DataResult<RedisScanResult>>
  get(input: RedisGetInput): Promise<DataResult<RedisValue>>
  command(input: RedisCommandInput): Promise<DataResult<{ result: RedisCommandResult; command: string }>>
  write(input: RedisWriteInput): Promise<DataResult<{ affected: number; command: string }>>
}

/** 校验 MongoDB 读操作。 */
export function readMongoOperation(value: unknown): MongoQueryOperation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DbError('INVALID_INPUT', 'operation 必须是对象', { field: 'operation' })
  }
  const raw = value as Record<string, unknown>
  const op = raw.op
  if (op !== 'find' && op !== 'aggregate' && op !== 'count' && op !== 'distinct') {
    throw new DbError('INVALID_INPUT', 'operation.op 只能是 find / aggregate / count / distinct', { field: 'operation' })
  }
  const collection = requireText(raw.collection, 'operation.collection', 256)
  const operation: MongoQueryOperation = { op, collection }
  const asObject = (item: unknown, field: string): Record<string, unknown> => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new DbError('INVALID_INPUT', `operation.${field} 必须是对象`, { field: 'operation' })
    }
    return item as Record<string, unknown>
  }
  if (raw.filter !== undefined) operation.filter = asObject(raw.filter, 'filter')
  if (raw.projection !== undefined) operation.projection = asObject(raw.projection, 'projection')
  if (raw.sort !== undefined) operation.sort = asObject(raw.sort, 'sort') as Record<string, number>
  if (raw.skip !== undefined) operation.skip = Number(raw.skip)
  if (raw.limit !== undefined) operation.limit = Number(raw.limit)
  if (raw.pipeline !== undefined) {
    if (!Array.isArray(raw.pipeline)) {
      throw new DbError('INVALID_INPUT', 'operation.pipeline 必须是数组', { field: 'operation' })
    }
    operation.pipeline = raw.pipeline
  }
  if (raw.field !== undefined) operation.field = requireText(raw.field, 'operation.field', 256)
  if (op === 'distinct' && operation.field === undefined) {
    throw new DbError('INVALID_INPUT', 'distinct 需要 field', { field: 'operation' })
  }
  return operation
}

/** 校验 MongoDB 写操作。 */
export function readMongoWriteOperation(value: unknown): MongoWriteOperation {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new DbError('INVALID_INPUT', 'operation 必须是对象', { field: 'operation' })
  }
  const raw = value as Record<string, unknown>
  const allowed = ['insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany'] as const
  const op = raw.op
  if (typeof op !== 'string' || !(allowed as readonly string[]).includes(op)) {
    throw new DbError('INVALID_INPUT', `operation.op 只能是 ${allowed.join(' / ')}`, { field: 'operation' })
  }
  const collection = requireText(raw.collection, 'operation.collection', 256)
  const operation: MongoWriteOperation = { op: op as MongoWriteOperation['op'], collection }
  const asObject = (item: unknown, field: string): Record<string, unknown> => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new DbError('INVALID_INPUT', `operation.${field} 必须是对象`, { field: 'operation' })
    }
    return item as Record<string, unknown>
  }
  if (raw.document !== undefined) operation.document = asObject(raw.document, 'document')
  if (raw.filter !== undefined) operation.filter = asObject(raw.filter, 'filter')
  if (raw.update !== undefined) operation.update = asObject(raw.update, 'update')
  if (raw.documents !== undefined) {
    if (!Array.isArray(raw.documents) || raw.documents.some(item => typeof item !== 'object' || item === null || Array.isArray(item))) {
      throw new DbError('INVALID_INPUT', 'operation.documents 必须是对象数组', { field: 'operation' })
    }
    operation.documents = raw.documents as Record<string, unknown>[]
  }
  if (raw.upsert !== undefined) operation.upsert = readBoolean(raw.upsert)
  return operation
}

/** 创建 MongoDB 数据服务。 */
export function createMongoDataService(context: DataContext): MongoDataService {
  const { connections, pool, history, now } = context
  const timestamp = (): string => now().toISOString()

  return {
    async query(input) {
      const record = recordOf(connections, input.connectionId)
      const startedAt = timestamp()
      const started = Date.now()
      try {
        assertCapability(record, 'mongo')
        const operation = readMongoOperation(input.operation)
        const database = optionalText(input.database, 'database', 256) ?? record.database ?? 'admin'
        const maxRows = clampRows(input.maxRows, LIMITS.toolDefaultRows)
        const timeoutMs = clampTimeout(input.timeoutMs)
        const result = await pool.run(record, async adapter => {
          if (adapter.mongo === undefined) throw new DbError('UNSUPPORTED_OPERATION', 'MongoDB 适配器不可用')
          const base = {
            ...operation,
            database,
            maxRows,
            timeoutMs,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          }
          if (operation.op === 'find') return await adapter.mongo.find(base)
          if (operation.op === 'aggregate') return await adapter.mongo.aggregate(base)
          if (operation.op === 'count') {
            const count = await adapter.mongo.count(base)
            return {
              columns: [{ name: 'count', dataType: 'number' }],
              rows: [[count]],
              rowCount: 1,
              truncated: false,
              durationMs: Date.now() - started,
            } satisfies ResultSet
          }
          const values = await adapter.mongo.distinct(base)
          return {
            columns: [{ name: operation.field ?? 'value', dataType: 'string' }],
            rows: values.map(value => [value]),
            rowCount: values.length,
            truncated: values.length >= maxRows,
            durationMs: Date.now() - started,
          } satisfies ResultSet
        })
        await addHistory(history, record, {
          kind: 'mongo', text: JSON.stringify(operation), database, startedAt,
          durationMs: Date.now() - started, rowCount: result.rowCount, ok: true,
        })
        return { ok: true, result }
      } catch (error) {
        return failureOf(error)
      }
    },

    async write(input) {
      try {
        const record = recordOf(connections, input.connectionId)
        assertCapability(record, 'mongo')
        requireWrites(record)
        const operation = readMongoWriteOperation(input.operation)
        if (operation.op === 'deleteMany' || operation.op === 'updateMany') {
          requireDangerousApproval(
            readBoolean(input.approved, false),
            readBoolean(input.confirm, false),
            '批量修改 / 删除需要确认',
          )
        }
        const database = optionalText(input.database, 'database', 256) ?? record.database ?? 'admin'
        const result = await pool.run(record, async adapter => {
          if (adapter.mongo === undefined) throw new DbError('UNSUPPORTED_OPERATION', 'MongoDB 适配器不可用')
          return await adapter.mongo.write({
            ...operation,
            database,
            timeoutMs: clampTimeout(input.timeoutMs),
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          })
        })
        return { ok: true, ...result }
      } catch (error) {
        return failureOf(error)
      }
    },
  }
}

/** 创建 Redis 数据服务。 */
export function createRedisDataService(context: DataContext): RedisDataService {
  const { connections, pool, history, now } = context
  const timestamp = (): string => now().toISOString()

  return {
    async scan(input) {
      try {
        const record = recordOf(connections, input.connectionId)
        assertCapability(record, 'keyspace')
        const database = optionalText(input.database, 'database', 32)
        const pattern = optionalText(input.pattern, 'pattern', 512) ?? '*'
        const cursor = optionalText(input.cursor, 'cursor', 32) ?? '0'
        const count = Math.max(1, Math.min(
          typeof input.count === 'number' && Number.isFinite(input.count) ? Math.floor(input.count) : 100,
          LIMITS.redisScanMaxKeys,
        ))
        const result = await pool.run(record, async adapter => {
          if (adapter.keyspace === undefined) throw new DbError('UNSUPPORTED_OPERATION', 'Redis 键空间不可用')
          return await adapter.keyspace.scan({
            ...(database === undefined ? {} : { database }),
            pattern,
            cursor,
            count,
          })
        })
        return { ok: true, ...result }
      } catch (error) {
        return failureOf(error)
      }
    },

    async get(input) {
      try {
        const record = recordOf(connections, input.connectionId)
        assertCapability(record, 'keyspace')
        const database = optionalText(input.database, 'database', 32)
        const key = requireText(input.key, 'key', 1024)
        const cursor = optionalText(input.cursor, 'cursor', 32)
        const result = await pool.run(record, async adapter => {
          if (adapter.keyspace === undefined) throw new DbError('UNSUPPORTED_OPERATION', 'Redis 键空间不可用')
          return await adapter.keyspace.get({
            ...(database === undefined ? {} : { database }),
            key,
            ...(cursor === undefined ? {} : { cursor }),
            ...(typeof input.count === 'number' ? { count: input.count } : {}),
          })
        })
        return { ok: true, ...result }
      } catch (error) {
        return failureOf(error)
      }
    },

    async command(input) {
      const record = recordOf(connections, input.connectionId)
      const database = optionalText(input.database, 'database', 32)
      const startedAt = timestamp()
      const started = Date.now()
      try {
        assertCapability(record, 'command')
        const command = requireText(input.command, 'command', 10000)
        const tokens = parseCommandLine(command)
        if (tokens.length === 0) throw new DbError('INVALID_INPUT', '命令不能为空', { field: 'command' })
        const commandClass = classifyRedisCommand(tokens)
        if (commandClass !== 'read') requireWrites(record)
        if (commandClass === 'dangerous') {
          requireDangerousApproval(
            readBoolean(input.approved, false),
            readBoolean(input.confirm, false),
            '该 Redis 命令属于高危命令，需要确认',
          )
        }
        const result = await pool.run(record, async adapter => {
          if (adapter.keyspace === undefined) throw new DbError('UNSUPPORTED_OPERATION', 'Redis 键空间不可用')
          return await adapter.keyspace.command({
            ...(database === undefined ? {} : { database }),
            tokens,
            timeoutMs: clampTimeout(input.timeoutMs),
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          })
        })
        await addHistory(history, record, {
          kind: 'redis-command', text: command, database, startedAt,
          durationMs: Date.now() - started, rowCount: 1, ok: true,
        })
        return { ok: true, result, command }
      } catch (error) {
        const failure = failureOf(error)
        if (typeof input.command === 'string') {
          await addHistory(history, record, {
            kind: 'redis-command', text: input.command, database, startedAt,
            durationMs: Date.now() - started, rowCount: 0, ok: false, errorCode: failure.error.code,
          })
        }
        return failure
      }
    },

    async write(input) {
      try {
        const record = recordOf(connections, input.connectionId)
        assertCapability(record, 'keyspace')
        requireWrites(record)
        const allowed: readonly RedisWriteOp[] = [
          'set', 'hashSet', 'hashDel', 'listPush', 'listSet', 'listRemove',
          'setAdd', 'setRemove', 'zsetAdd', 'zsetRemove', 'expire', 'persist', 'del', 'rename', 'copy',
        ]
        const op = input.op
        if (typeof op !== 'string' || !(allowed as readonly string[]).includes(op)) {
          throw new DbError('INVALID_INPUT', '不支持的 Redis 写操作', { field: 'op' })
        }
        const key = requireText(input.key, 'key', 1024)
        const field = optionalText(input.field, 'field', 1024)
        const value = optionalText(input.value, 'value', 1024 * 1024)
        const newKey = optionalText(input.newKey, 'newKey', 1024)
        const side: 'left' | 'right' | undefined = input.side === 'left' || input.side === 'right' ? input.side : undefined
        const options = {
          op: op as RedisWriteOp,
          key,
          ...(field === undefined ? {} : { field }),
          ...(value === undefined ? {} : { value }),
          ...(typeof input.score === 'number' ? { score: input.score } : {}),
          ...(typeof input.index === 'number' ? { index: input.index } : {}),
          ...(typeof input.count === 'number' ? { count: input.count } : {}),
          ...(side === undefined ? {} : { side }),
          ...(typeof input.ttlMs === 'number' ? { ttlMs: input.ttlMs } : {}),
          ...(newKey === undefined ? {} : { newKey }),
        }
        const tokens = buildRedisWriteCommand(options)
        if (readBoolean(input.dryRun, false)) return { ok: true, affected: 0, command: tokens.join(' ') }
        const database = optionalText(input.database, 'database', 32)
        const result = await pool.run(record, async adapter => {
          if (adapter.keyspace === undefined) throw new DbError('UNSUPPORTED_OPERATION', 'Redis 键空间不可用')
          return await adapter.keyspace.write({
            ...(database === undefined ? {} : { database }),
            ...options,
            timeoutMs: clampTimeout(input.timeoutMs),
          })
        })
        return { ok: true, affected: result.affected, command: tokens.join(' ') }
      } catch (error) {
        return failureOf(error)
      }
    },
  }
}
