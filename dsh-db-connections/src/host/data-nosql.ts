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
import { resolveNetworkEndpoint } from './drivers/endpoint.ts'
import { buildResult } from './serialize.ts'
import type { RedisWriteOp, RedisWriteOptions } from './drivers/types.ts'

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
 * 结构化写入的输入：在共享类型上追加可选的取消信号。
 *
 * 共享的 `RedisWriteInput` 在 `data-shared.ts` 里（由别的工作流维护），这里不改它，
 * 只在本服务内部声明扩展类型，保证写路径能把 signal 透传到适配器。
 */
type RedisWriteInputWithSignal = RedisWriteInput & { signal?: AbortSignal }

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

/**
 * 写操作的 filter / update / document 里不允许出现的操作符（服务端 JavaScript）。
 *
 * 读路径用 {@link MONGO_FORBIDDEN_OPERATORS} 拒绝 `$where` / `$function` 等；
 * 写路径以前完全不扫描，`deleteOne({ $where: '…' })` 会被原样下发（审计 D-12）。
 * 这里按写路径的语义单独报 `INVALID_INPUT`（这是参数不允许，而不是不支持该操作）。
 */
const MONGO_WRITE_FORBIDDEN_OPERATORS: ReadonlyMap<string, string> = new Map([
  ['$where', '它会在服务端执行 JavaScript'],
  ['$function', '它会在服务端执行 JavaScript'],
  ['$accumulator', '它会在服务端执行 JavaScript'],
])

/**
 * 受保护的 MongoDB 写操作：必须给非空 filter，并且需要危险操作确认。
 *
 * - filter 缺省 / `{}` 等于「匹配集合内任意 / 全部文档」，与「按条件改一条」差得远（审计 D-4）；
 * - 单文档写同样会不可逆地删 / 改一整篇文档，不能只靠客户端确认（审计 D-4）。
 */
const MONGO_GUARDED_WRITE_OPS: ReadonlySet<string> = new Set([
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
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

/**
 * 递归扫描写操作参数里的禁用操作符（服务端 JavaScript）。
 *
 * 写路径的 filter / update / document / documents 都是调用方自由提供的文档，
 * 任意嵌套层都可能藏 `$where`（例如 `{ $and: [{ $where: '…' }] }`），因此与读路径一样递归检查。
 */
function rejectMongoWriteOperators(value: unknown, path: string, depth = 0): void {
  if (depth > 64) {
    throw new DbError('INVALID_INPUT', 'MongoDB 写操作嵌套过深，无法确认参数安全', { field: 'operation' })
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => rejectMongoWriteOperators(item, `${path}[${index}]`, depth + 1))
    return
  }
  if (!isPlainRecord(value)) return
  for (const [key, item] of Object.entries(value)) {
    const reason = MONGO_WRITE_FORBIDDEN_OPERATORS.get(key)
    if (reason !== undefined) {
      throw new DbError('INVALID_INPUT', `MongoDB 写操作不允许使用 ${key}：${reason}`, {
        field: 'operation',
        hint: '请用普通字段条件表达筛选，不要依赖服务端 JavaScript。',
      })
    }
    rejectMongoWriteOperators(item, `${path}.${key}`, depth + 1)
  }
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
  // updateOne / updateMany / replaceOne / deleteOne / deleteMany 必须给出非空 filter：
  // 省略 filter 或传 {} 都会匹配集合内任意 / 全部文档，与「按条件改一条」的语义完全不同（审计 D-4）。
  if (MONGO_GUARDED_WRITE_OPS.has(operation.op)) {
    const filter = operation.filter
    if (filter === undefined || Object.keys(filter).length === 0) {
      throw new DbError(
        'INVALID_INPUT',
        `${operation.op} 必须提供非空 filter：空 filter 等于匹配集合内任意 / 全部文档`,
        {
          field: 'operation.filter',
          hint: '如需处理整批文档，请写出明确条件（例如 { status: "inactive" }），不要省略 filter。',
        },
      )
    }
  }
  // 写路径同样拒绝服务端 JavaScript 操作符（与读路径保持一致，审计 D-12）。
  rejectMongoWriteOperators(operation, 'operation')
  return operation
}

/**
 * 解析 MongoDB 目标库：请求值 > 连接配置 / 连接串里的默认库 > 报错。
 *
 * 以前回落 `'admin'` 并把它当「显式库」传给适配器，覆盖了适配器自己的默认值：
 * 连接串写的是 `mongodb://host/app` 时，省略 database 的写操作实际打到 `admin`（审计 D-3）。
 */
function mongoDatabaseOf(record: ConnectionRecord, value: unknown): string {
  const explicit = optionalText(value, 'database', 256)
  if (explicit !== undefined) return explicit
  const endpoint = resolveNetworkEndpoint(record)
  if (endpoint.database !== undefined && endpoint.database !== '') return endpoint.database
  throw new DbError(
    'INVALID_INPUT',
    `连接「${record.name}」没有默认数据库：请显式指定 database，或在连接配置 / 连接串里写库名`,
    {
      field: 'database',
      hint: '省略 database 不再默认落到 admin 库；库选择必须明确，避免删改到错误的库。',
    },
  )
}

/** 截断过长的参数预览，避免审批 / 错误文案里塞进整份文档。 */
function previewOf(value: unknown, max = 200): string {
  let text: string
  try {
    text = JSON.stringify(value) ?? 'undefined'
  } catch {
    text = String(value)
  }
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/**
 * 不做 trim 的可选字符串（专供 Redis 值）。
 *
 * `optionalText` 会把 `"  padded  "` 改成 `"padded"`、把空串当成缺参，
 * 于是结构化写入会静默改写数据且无法把值清空（审计 D-13）。
 */
function rawOptionalText(value: unknown, field: string, max = 100000): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new DbError('INVALID_INPUT', `${field} 必须是字符串`, { field })
  if (value.length > max) throw new DbError('INVALID_INPUT', `${field} 不能超过 ${max} 个字符`, { field })
  return value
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
        const database = mongoDatabaseOf(record, input.database)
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
          // distinct 也是把任意 BSON 值（经 EJSON 序列化）当单元格返回：
          // 必须交给 buildResult 统一做单元格 64 KiB / 二进制 4 KiB / 整次 8 MiB 截断，
          // 并让 maxRows 截断只体现在 `hasMore` 上，不再把「还有更多行」误报成 `truncated`
          // （`truncated` 只表示单元格 / 字节预算真的被切掉；与 find / aggregate 一致）。
          return buildResult(
            values.map(value => [value]),
            [{ name: operation.field ?? 'value', dataType: 'string' }],
            { maxRows, durationMs: Date.now() - started },
          )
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
        const database = mongoDatabaseOf(record, input.database)
        // 单文档写同样要确认：deleteOne / updateOne / replaceOne 都能不可逆地改 / 删掉一整篇文档，
        // 以前只有批量写才弹审批（审计 D-4）。客户端确认不能替代服务端这道检查。
        if (MONGO_GUARDED_WRITE_OPS.has(operation.op)) {
          requireDangerousApproval(
            readBoolean(input.approved, false),
            readBoolean(input.confirm, false),
            `MongoDB 写操作需要确认：${operation.op} ${database}.${operation.collection}，filter=${previewOf(operation.filter)}`,
          )
        }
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

    async write(input: RedisWriteInputWithSignal) {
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
        // 删除 / 重命名键是不可逆的（RENAME 还会覆盖目标键）：与命令台的 DEL / RENAME 同等对待，
        // 需要审批或服务端票据（审计 D-5 / P2-21）。其它结构化写只受「允许写操作」约束。
        if (op === 'del' || op === 'rename') {
          requireDangerousApproval(
            readBoolean(input.approved, false),
            readBoolean(input.confirm, false),
            op === 'del' ? '删除 Redis 键需要确认' : '重命名 Redis 键会覆盖目标键，需要确认',
          )
        }
        const key = requireText(input.key, 'key', 1024)
        const field = optionalText(input.field, 'field', 1024)
        // 值不做 trim：空串与首尾空白都要原样写入（审计 D-13）。
        const value = rawOptionalText(input.value, 'value', 1024 * 1024)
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
        // database 的校验放在 dryRun 提前返回之前：预览与真实执行必须接受同样的参数检查。
        const database = optionalText(input.database, 'database', 32)
        if (readBoolean(input.dryRun, false)) return { ok: true, affected: 0, command: tokens.join(' ') }
        // 写路径以前不接 signal：调用方断开后命令照样执行并返回「成功」（审计 D-6 / P2-22）。
        const writeOptions: RedisWriteOptions & { signal?: AbortSignal } = {
          ...(database === undefined ? {} : { database }),
          ...options,
          timeoutMs: clampTimeout(input.timeoutMs),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        }
        const result = await pool.run(record, async adapter => {
          if (adapter.keyspace === undefined) throw new DbError('UNSUPPORTED_OPERATION', 'Redis 键空间不可用')
          return await adapter.keyspace.write(writeOptions)
        })
        return { ok: true, affected: result.affected, command: tokens.join(' ') }
      } catch (error) {
        return failureOf(error)
      }
    },
  }
}
