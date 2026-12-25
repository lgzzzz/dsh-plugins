/**
 * 数据服务门面：按连接类型把请求分派给 SQL / MongoDB / Redis 子服务。
 *
 * 工具与 HTTP 只依赖这个门面；子服务共享同一套参数校验、写开关与危险操作确认。
 */

import type { RedisScanResult, RedisValue, ResultSet, ScriptRunPayload } from '../protocol.ts'
import { DbError, failureOf } from './errors.ts'
import {
  type DataContext,
  type DataResult,
  type ImportInput,
  type MongoQueryInput,
  type MongoWriteInput,
  type QueryInput,
  type RedisCommandInput,
  type RedisGetInput,
  type RedisScanInput,
  type RedisWriteInput,
  type RowWriteInput,
  type ScriptInput,
  type TablePageInput,
  recordOf,
} from './data-shared.ts'
import { createMongoDataService, createRedisDataService } from './data-nosql.ts'
import { createSqlDataService } from './data-sql.ts'
import { REDIS_MAX_DATABASE } from './model.ts'

/** 数据服务门面。 */
export interface DataService {
  listDatabases(input: { connectionId: unknown; signal?: AbortSignal }): Promise<DataResult<{ databases: { name: string }[] }>>
  listSchemas(input: { connectionId: unknown; database?: unknown; signal?: AbortSignal }): Promise<DataResult<{ schemas: { name: string }[] }>>
  listTables(input: { connectionId: unknown; database?: unknown; schema?: unknown; like?: unknown; signal?: AbortSignal }): Promise<DataResult<{ tables: { name: string; kind: string; schema?: string; database?: string }[] }>>
  describe(input: { connectionId: unknown; database?: unknown; schema?: unknown; table: unknown; signal?: AbortSignal }): Promise<DataResult<{ description: unknown }>>
  query(input: QueryInput): Promise<DataResult<{ result: ResultSet }>>
  tablePage(input: TablePageInput): Promise<DataResult<{
    columns: ResultSet['columns']
    rows: unknown[][]
    page: number
    pageSize: number
    hasMore: boolean
    total?: number
    durationMs: number
    truncated: boolean
    warnings?: string[]
  }>>
  insertRow(input: RowWriteInput): Promise<DataResult<{ affectedRows?: number; statements?: { sql: string; params: unknown[] }[] }>>
  updateRow(input: RowWriteInput): Promise<DataResult<{ affectedRows?: number; statements?: { sql: string; params: unknown[] }[] }>>
  deleteRow(input: RowWriteInput): Promise<DataResult<{ affectedRows?: number; statements?: { sql: string; params: unknown[] }[] }>>
  importRows(input: ImportInput): Promise<DataResult<{
    columns: string[]
    total: number
    inserted?: number
    preview?: unknown[][]
    errors?: { row: number; message: string }[]
  }>>
  script(input: ScriptInput): Promise<DataResult<ScriptRunPayload>>
  execute(input: ScriptInput): Promise<DataResult<ScriptRunPayload>>
  mongoQuery(input: MongoQueryInput): Promise<DataResult<{ result: ResultSet }>>
  mongoWrite(input: MongoWriteInput): Promise<DataResult<{ matched: number; modified: number; inserted: number; deleted: number }>>
  redisScan(input: RedisScanInput): Promise<DataResult<RedisScanResult>>
  redisGet(input: RedisGetInput): Promise<DataResult<RedisValue>>
  redisCommand(input: RedisCommandInput): Promise<DataResult<{ result: { reply: unknown; class: string; durationMs: number }; command: string }>>
  redisWrite(input: RedisWriteInput): Promise<DataResult<{ affected: number; command: string }>>
}

/** 创建数据服务门面。 */
export function createDataService(context: DataContext): DataService {
  const sql = createSqlDataService(context)
  const mongo = createMongoDataService(context)
  const redis = createRedisDataService(context)

  const typeOf = (connectionId: unknown): string => recordOf(context.connections, connectionId).type

  /** 先解析连接类型；连接不存在时直接给失败信封，保证门面不 reject。 */
  const typeResult = (connectionId: unknown): DataResult<{ type: string }> => {
    try {
      return { ok: true, type: typeOf(connectionId) }
    } catch (error) {
      return failureOf(error)
    }
  }

  const unsupported = (message: string): { ok: false; error: { code: 'UNSUPPORTED_OPERATION'; message: string } } => ({
    ok: false,
    error: { code: 'UNSUPPORTED_OPERATION', message },
  })

  const isSqlType = (type: string): boolean => type === 'mysql' || type === 'postgres' || type === 'sqlite'

  /** Redis 库号校验：只接受 0–15 的规范整数串，规则与错误文案对齐 model.ts。 */
  const assertRedisDatabase = (database: string): void => {
    if (!/^(0|[1-9][0-9]?)$/.test(database) || Number(database) > REDIS_MAX_DATABASE) {
      throw new DbError(
        'INVALID_INPUT',
        `Redis 的 database 必须是 0–${REDIS_MAX_DATABASE} 的整数（库编号）`,
        { field: 'database' },
      )
    }
  }

  return {
    async listDatabases(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (typed.type === 'redis') {
        try {
          const record = recordOf(context.connections, input.connectionId)
          const databases = await context.pool.run(record, adapter => adapter.listDatabases())
          return { ok: true, databases }
        } catch (error) {
          return failureOf(error)
        }
      }
      return sql.listDatabases(input)
    },

    async listSchemas(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (typed.type === 'redis') {
        try {
          const record = recordOf(context.connections, input.connectionId)
          const database = typeof input.database === 'string' && input.database.trim() !== ''
            ? input.database.trim()
            : record.database ?? '0'
          // 最终使用的库号（显式值或回落值）都要过 0–15 校验，不能把非法值原样当 schema 名返回。
          assertRedisDatabase(database)
          return { ok: true, schemas: [{ name: database }] }
        } catch (error) {
          return failureOf(error)
        }
      }
      return sql.listSchemas(input)
    },

    async listTables(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (typed.type === 'redis') return unsupported('Redis 连接请使用键空间浏览')
      return sql.listTables(input)
    },

    async describe(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (typed.type === 'redis') return unsupported('Redis 连接没有表结构')
      return sql.describe(input)
    },

    async query(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (typed.type === 'mongodb') return mongo.query(input)
      if (typed.type === 'redis') return unsupported('Redis 连接请使用命令台（db_redis_command）')
      return sql.query(input)
    },

    async tablePage(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (!isSqlType(typed.type)) return unsupported('该连接不支持表格分页')
      return sql.tablePage(input)
    },

    async insertRow(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (typed.type === 'mongodb') return unsupported('MongoDB 请使用文档写入接口')
      return sql.insertRow(input)
    },

    async updateRow(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (typed.type === 'mongodb') return unsupported('MongoDB 请使用文档写入接口')
      return sql.updateRow(input)
    },

    async deleteRow(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (typed.type === 'mongodb') return unsupported('MongoDB 请使用文档写入接口')
      return sql.deleteRow(input)
    },

    async importRows(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (!isSqlType(typed.type)) return unsupported('只有 SQL 连接支持导入')
      return sql.importRows(input)
    },

    async script(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (!isSqlType(typed.type)) return unsupported('只有 SQL 连接支持脚本执行')
      return sql.script(input)
    },

    async execute(input) {
      const typed = typeResult(input.connectionId)
      if (typed.ok !== true) return typed
      if (!isSqlType(typed.type)) return unsupported('只有 SQL 连接支持 SQL 执行')
      return sql.execute(input)
    },

    mongoQuery(input) {
      return mongo.query(input)
    },

    mongoWrite(input) {
      return mongo.write(input)
    },

    redisScan(input) {
      return redis.scan(input)
    },

    redisGet(input) {
      return redis.get(input)
    },

    redisCommand(input) {
      return redis.command(input)
    },

    redisWrite(input) {
      return redis.write(input)
    },
  }
}

/** 断言一个信封成功；失败时抛出原始 DbError。 */
export function unwrap<T extends object>(
  result: DataResult<T>,
): ({ ok: true } & T) {
  if (result.ok !== true) {
    throw new DbError(result.error.code, result.error.message, {
      ...(result.error.field === undefined ? {} : { field: result.error.field }),
      ...(result.error.hint === undefined ? {} : { hint: result.error.hint }),
      ...(result.error.detail === undefined ? {} : { detail: result.error.detail }),
    })
  }
  return result
}
