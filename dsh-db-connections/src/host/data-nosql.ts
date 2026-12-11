/**
 * 非 SQL 数据服务：MongoDB 文档查询 / 写入，Redis 键空间浏览 / 命令 / 结构化写入。
 */

import type {
  ConnectionRecord,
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

/**
 * 只读聚合阶段白名单。
 *
 * 只列「读集合、产出结果」的阶段；任何会写入集合或执行服务端脚本的阶段
 * （`$out`、`$merge`、`$function`、`$accumulator`、`$where`、`$documents`）
 * 都不在名单里，一律拒绝。
 */
const MONGO_READ_STAGES: ReadonlySet<string> = new Set([
  '$match',
  '$project',
  '$group',
  '$sort',
  '$limit',
  '$skip',
  '$count',
  '$unwind',
  '$lookup',
  '$graphLookup',
  '$addFields',
  '$set',
  '$unset',
  '$replaceRoot',
  '$replaceWith',
  '$facet',
  '$sample',
  '$sortByCount',
  '$bucket',
  '$bucketAuto',
  '$collStats',
  '$indexStats',
  '$geoNear',
  '$densify',
  '$fill',
  '$setWindowFields',
  '$unionWith',
  '$redact',
])

/** 只读查询里任何位置都不允许出现的操作符（写入集合或执行服务端 JS）。 */
const MONGO_FORBIDDEN_OPERATORS: ReadonlyMap<string, string> = new Map([
  ['$out', '它会写入或覆盖目标集合'],
  ['$merge', '它会写入或合并到目标集合'],
  ['$function', '它会在服务端执行 JavaScript'],
  ['$accumulator', '它会在服务端执行 JavaScript'],
  ['$where', '它会在服务端执行 JavaScript'],
  ['$documents', '它会绕过集合读取凭空注入文档'],
])

/** 是否为普通对象（排除 null 与数组）。 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 递归扫描只读查询里的禁用操作符（filter / pipeline 的任意嵌套层）。 */
function rejectMongoDangerousOperators(value: unknown, path: string, depth = 0): void {
  if (depth > 64) {
    throw new DbError('UNSUPPORTED_OPERATION', 'MongoDB 查询嵌套过深，无法确认是只读操作', { field: 'operation' })
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectMongoDangerousOperators(item, `${path}[${index}]`, depth + 1))
    return
  }
  if (!isPlainRecord(value)) return
  for (const [key, item] of Object.entries(value)) {
    const reason = MONGO_FORBIDDEN_OPERATORS.get(key)
    if (reason !== undefined) {
      throw new DbError('UNSUPPORTED_OPERATION', `只读查询不允许使用 ${key}：${reason}`, {
        field: 'operation',
        hint: '需要写入集合请在开启写操作后使用 MongoDB 写入接口。',
      })
    }
    rejectMongoDangerousOperators(item, `${path}.${key}`, depth + 1)
  }
}

/** 校验聚合 pipeline 的每个阶段都在只读白名单内（$facet / $lookup 等嵌套 pipeline 同样校验）。 */
function validateMongoPipeline(pipeline: readonly unknown[], path: string): void {
  pipeline.forEach((stage, index) => {
    if (!isPlainRecord(stage)) {
      throw new DbError('INVALID_INPUT', `${path}[${index}] 必须是对象`, { field: 'operation' })
    }
    const fields = Object.keys(stage)
    if (fields.length !== 1) {
      throw new DbError('INVALID_INPUT', `${path}[${index}] 必须是只含一个阶段名的对象`, { field: 'operation' })
    }
    const name = fields[0]
    if (!MONGO_READ_STAGES.has(name)) {
      throw new DbError('UNSUPPORTED_OPERATION', `只读查询不允许聚合阶段 ${name}`, {
        field: 'operation',
        hint: '只读查询只允许读取类阶段（$match / $project / $group / $sort / $limit 等）；请改用写入接口完成会改数据的操作。',
      })
    }
    const body = stage[name]
    if (name === '$facet' && isPlainRecord(body)) {
      for (const [key, sub] of Object.entries(body)) {
        if (!Array.isArray(sub)) {
          throw new DbError('INVALID_INPUT', `${path}[${index}].$facet.${key} 必须是 pipeline 数组`, { field: 'operation' })
        }
        validateMongoPipeline(sub, `${path}[${index}].$facet.${key}`)
      }
    }
    if ((name === '$lookup' || name === '$unionWith') && isPlainRecord(body) && Array.isArray(body.pipeline)) {
      validateMongoPipeline(body.pipeline, `${path}[${index}].${name}.pipeline`)
    }
  })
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
    if (op !== 'aggregate') {
      throw new DbError('INVALID_INPUT', '只有 aggregate 支持 operation.pipeline', { field: 'operation' })
    }
    if (!Array.isArray(raw.pipeline)) {
      throw new DbError('INVALID_INPUT', 'operation.pipeline 必须是数组', { field: 'operation' })
    }
    validateMongoPipeline(raw.pipeline, 'operation.pipeline')
    operation.pipeline = raw.pipeline
  }
  if (raw.field !== undefined) operation.field = requireText(raw.field, 'operation.field', 256)
  if (op === 'distinct' && operation.field === undefined) {
    throw new DbError('INVALID_INPUT', 'distinct 需要 field', { field: 'operation' })
  }
  // 只读操作里的 filter / projection / pipeline 任意层都不允许出现写集合或执行 JS 的操作符。
  rejectMongoDangerousOperators(operation, 'operation')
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
      const startedAt = timestamp()
      const started = Date.now()
      try {
        const record = recordOf(connections, input.connectionId)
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
          const rows = values.slice(0, maxRows).map(value => [value])
          const hasMore = values.length > maxRows
          return {
            columns: [{ name: operation.field ?? 'value', dataType: 'string' }],
            rows,
            rowCount: rows.length,
            truncated: hasMore,
            durationMs: Date.now() - started,
            ...(hasMore ? { hasMore: true } : {}),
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
      const startedAt = timestamp()
      const started = Date.now()
      let record: ConnectionRecord | undefined
      let database: string | undefined
      try {
        record = recordOf(connections, input.connectionId)
        database = optionalText(input.database, 'database', 32)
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
        // 历史记录需要连接记录；连接本身无效时没有可写入的历史。
        if (record !== undefined && typeof input.command === 'string') {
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
