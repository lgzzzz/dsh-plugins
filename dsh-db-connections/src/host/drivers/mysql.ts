/**
 * MySQL 适配器（mysql2/promise）。
 *
 * - 只读查询用 `query().stream()` 逐行读取，到上限后销毁该连接（不把整张表读进内存）；
 * - 写路径在单连接事务里执行，`execute` 走预处理语句；
 * - 列类型来自 mysql2 的 `FieldPacket.typeName`（MariaDB 扩展类型也能拿到）。
 */

import type {
  ColumnMeta,
  DatabaseInfo,
  ResultSet,
  SchemaInfo,
  StatementResult,
  TableDescription,
  TableInfo,
  TestResult,
} from '../../protocol.ts'
import { CONNECT_TIMEOUT_MS } from '../limits.ts'
import { buildResult } from '../serialize.ts'
import { DbError } from '../errors.ts'
import type { ConnectionRecord } from '../../protocol.ts'
import { resolveNetworkEndpoint } from './endpoint.ts'
import { wrapDriverError } from './errors.ts'
import type {
  DescribeOptions,
  DriverAdapter,
  DriverDeps,
  ListTablesOptions,
  RunStatementsOptions,
} from './types.ts'

/** mysql2 FieldPacket 的最小形状。 */
interface MysqlField {
  name?: string
  typeName?: string
  columnType?: number
  type?: number
  flags?: number | string[]
}

/** 把字段元数据转成列元数据。 */
export function columnsFromMysqlFields(fields: unknown): ColumnMeta[] {
  if (!Array.isArray(fields)) return []
  return (fields as MysqlField[]).map((field, index) => ({
    name: typeof field.name === 'string' ? field.name : `column_${index + 1}`,
    dataType: field.typeName ?? (field.columnType ?? field.type)?.toString() ?? '',
    nullable: typeof field.flags === 'number' ? (field.flags & 1) === 0 : true,
  }))
}

/** 把 mysql2 的查询结果转成 StatementResult。 */
function statementResultOf(
  index: number,
  raw: unknown,
  fields: unknown,
  durationMs: number,
  maxRows: number,
): StatementResult {
  if (Array.isArray(raw)) {
    const result = buildResult(raw as unknown[][], columnsFromMysqlFields(fields), { maxRows, durationMs })
    return {
      index,
      ok: true,
      columns: result.columns,
      rows: result.rows,
      rowCount: result.rowCount,
      durationMs: result.durationMs,
    }
  }
  const affected = typeof (raw as { affectedRows?: unknown })?.affectedRows === 'number'
    ? (raw as { affectedRows: number }).affectedRows
    : 0
  return { index, ok: true, affectedRows: affected, durationMs }
}

/** 创建 MySQL 适配器。 */
export function createMysqlAdapter(record: ConnectionRecord, deps: DriverDeps = {}): DriverAdapter {
  const endpoint = resolveNetworkEndpoint(record)
  const now = deps.now ?? Date.now
  let poolPromise: Promise<any> | undefined
  let closed = false

  const loadDriver = async (): Promise<any> => {
    if (deps.loadMysql !== undefined) return await deps.loadMysql()
    return await import('mysql2/promise')
  }

  const getPool = async (): Promise<any> => {
    if (closed) throw new DbError('CONNECTION_FAILED', '连接已关闭')
    if (poolPromise === undefined) {
      poolPromise = (async () => {
        let mysql: any
        try {
          mysql = await loadDriver()
        } catch (error) {
          throw new DbError(
            'DRIVER_UNAVAILABLE',
            '缺少 mysql2 驱动：在插件仓库根目录执行 pnpm install 后重试',
            { detail: error instanceof Error ? error.message : String(error) },
          )
        }
        const options: Record<string, unknown> = {
          host: endpoint.host,
          port: endpoint.port,
          user: endpoint.username,
          password: endpoint.password,
          database: endpoint.database,
          connectTimeout: CONNECT_TIMEOUT_MS,
          connectionLimit: 4,
          waitForConnections: true,
          queueLimit: 8,
          dateStrings: true,
          supportBigNumbers: true,
          bigNumberStrings: true,
          decimalNumbers: false,
          multipleStatements: false,
          charset: 'utf8mb4',
        }
        if (endpoint.sslMode !== 'disable') {
          options.ssl = { rejectUnauthorized: endpoint.sslMode === 'verify-full' }
        }
        try {
          return mysql.createPool(options)
        } catch (error) {
          throw wrapDriverError(error)
        }
      })()
    }
    try {
      return await poolPromise
    } catch (error) {
      poolPromise = undefined
      throw wrapDriverError(error)
    }
  }

  const query = async (
    sql: string,
    params: unknown[] | undefined,
    maxRows: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<ResultSet> => {
    const pool = await getPool()
    const started = now()
    let connection: any
    try {
      connection = await pool.getConnection()
    } catch (error) {
      throw wrapDriverError(error)
    }
    const onAbort = (): void => {
      try {
        connection.destroy()
      } catch {
        // 已断开时忽略。
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (params !== undefined && params.length > 0) {
        const [rows, fields] = await connection.execute({ sql, values: params, timeout: timeoutMs })
        if (!Array.isArray(rows)) {
          return buildResult([], [], {
            maxRows,
            durationMs: now() - started,
            affectedRows: typeof rows?.affectedRows === 'number' ? rows.affectedRows : 0,
          })
        }
        return buildResult(rows as unknown[][], columnsFromMysqlFields(fields), {
          maxRows,
          durationMs: now() - started,
        })
      }
      const rows: unknown[][] = []
      let fields: unknown
      let hasMore = false
      await new Promise<void>((resolve, reject) => {
        const queryHandle = connection.query({ sql, timeout: timeoutMs, rowsAsArray: true })
        queryHandle.on('fields', (value: unknown) => {
          fields = value
        })
        const stream = queryHandle.stream()
        stream.on('data', (row: unknown) => {
          if (rows.length >= maxRows) {
            hasMore = true
            try {
              connection.destroy()
            } catch {
              // 忽略。
            }
            resolve()
            return
          }
          rows.push(row as unknown[])
        })
        stream.on('error', (error: unknown) => reject(error))
        stream.on('end', () => resolve())
      })
      if (signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      return buildResult(rows, columnsFromMysqlFields(fields), {
        maxRows,
        durationMs: now() - started,
        hasMore,
      })
    } catch (error) {
      if (signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      throw wrapDriverError(error)
    } finally {
      signal?.removeEventListener('abort', onAbort)
      try {
        connection.release()
      } catch {
        // 连接已被销毁时 release 会抛错，忽略。
      }
    }
  }

  const runStatements = async (options: RunStatementsOptions): Promise<StatementResult[]> => {
    const pool = await getPool()
    let connection: any
    try {
      connection = await pool.getConnection()
    } catch (error) {
      throw wrapDriverError(error)
    }
    const results: StatementResult[] = []
    let failed = false
    const onAbort = (): void => {
      try {
        connection.destroy()
      } catch {
        // 忽略。
      }
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (options.useTransaction) await connection.beginTransaction()
      for (let index = 0; index < options.statements.length; index += 1) {
        if (options.signal?.aborted === true) {
          failed = true
          break
        }
        const statement = options.statements[index]
        const started = now()
        try {
          if (statement.params !== undefined && statement.params.length > 0) {
            const [raw, fields] = await connection.execute({
              sql: statement.sql,
              values: statement.params,
              timeout: options.timeoutMs,
              rowsAsArray: true,
            })
            results.push(statementResultOf(index, raw, fields, now() - started, options.maxRows))
          } else {
            const [raw, fields] = await connection.query({
              sql: statement.sql,
              timeout: options.timeoutMs,
              rowsAsArray: true,
            })
            results.push(statementResultOf(index, raw, fields, now() - started, options.maxRows))
          }
        } catch (error) {
          const wrapped = wrapDriverError(error)
          results.push({
            index,
            ok: false,
            error: { code: wrapped.code, message: wrapped.message },
            durationMs: now() - started,
          })
          if (options.stopOnError) {
            failed = true
            break
          }
        }
      }
      if (options.useTransaction) {
        if (failed || options.signal?.aborted === true) await connection.rollback()
        else await connection.commit()
      }
      if (options.signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      return results
    } catch (error) {
      if (options.signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      throw wrapDriverError(error)
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      try {
        connection.release()
      } catch {
        // 忽略。
      }
    }
  }

  return {
    type: 'mysql',

    async test(signal?: AbortSignal): Promise<TestResult> {
      const started = now()
      const result = await query('SELECT VERSION() AS version', undefined, 1, CONNECT_TIMEOUT_MS, signal)
      return {
        serverVersion: String(result.rows[0]?.[0] ?? ''),
        latencyMs: now() - started,
        ...(endpoint.database === undefined ? {} : { database: endpoint.database }),
      }
    },

    async listDatabases(): Promise<DatabaseInfo[]> {
      const result = await query('SHOW DATABASES', undefined, 500, 15000, undefined)
      return result.rows
        .map(row => String(row[0] ?? ''))
        .filter(name => name !== '')
        .map(name => ({ name }))
    },

    async listSchemas(database?: string): Promise<SchemaInfo[]> {
      const name = database ?? endpoint.database
      return name === undefined ? [] : [{ name }]
    },

    async listTables(options: ListTablesOptions): Promise<TableInfo[]> {
      const database = options.database ?? endpoint.database
      if (database === undefined) {
        throw new DbError('INVALID_INPUT', '请先选择数据库', { field: 'database' })
      }
      const params: unknown[] = [database]
      let like = ''
      if (typeof options.like === 'string' && options.like.trim() !== '') {
        like = ' AND TABLE_NAME LIKE ?'
        params.push(options.like.trim())
      }
      const result = await query(
        'SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES'
        + ` WHERE TABLE_SCHEMA = ?${like} ORDER BY TABLE_NAME`,
        params,
        2000,
        15000,
        undefined,
      )
      return result.rows.map(row => ({
        name: String(row[0] ?? ''),
        kind: String(row[1] ?? '').toUpperCase().includes('VIEW') ? 'view' as const : 'table' as const,
        database,
      }))
    },

    async describe(options: DescribeOptions): Promise<TableDescription> {
      const database = options.database ?? endpoint.database
      if (database === undefined) {
        throw new DbError('INVALID_INPUT', '请先选择数据库', { field: 'database' })
      }
      const columnsResult = await query(
        'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT, ORDINAL_POSITION'
        + ' FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
        [database, options.table],
        2000,
        15000,
        undefined,
      )
      const indexesResult = await query(
        'SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME FROM information_schema.STATISTICS'
        + ' WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX',
        [database, options.table],
        2000,
        15000,
        undefined,
      )
      const foreignResult = await query(
        'SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME'
        + ' FROM information_schema.KEY_COLUMN_USAGE'
        + ' WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL'
        + ' ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION',
        [database, options.table],
        2000,
        15000,
        undefined,
      )
      const optionsResult = await query(
        'SELECT ENGINE, TABLE_COLLATION, TABLE_COMMENT, TABLE_TYPE FROM information_schema.TABLES'
        + ' WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
        [database, options.table],
        1,
        15000,
        undefined,
      )
      const indexes = new Map<string, { unique: boolean; primary: boolean; columns: string[] }>()
      for (const row of indexesResult.rows) {
        const name = String(row[0] ?? '')
        const unique = Number(row[1] ?? 1) === 0
        const entry = indexes.get(name) ?? { unique, primary: name === 'PRIMARY', columns: [] }
        entry.columns.push(String(row[2] ?? ''))
        indexes.set(name, entry)
      }
      const foreignKeys = new Map<string, { columns: string[]; refTable: string; refColumns: string[] }>()
      for (const row of foreignResult.rows) {
        const name = String(row[0] ?? '')
        const entry = foreignKeys.get(name) ?? { columns: [], refTable: String(row[2] ?? ''), refColumns: [] }
        entry.columns.push(String(row[1] ?? ''))
        entry.refColumns.push(String(row[3] ?? ''))
        foreignKeys.set(name, entry)
      }
      const optionRow = optionsResult.rows[0]
      return {
        columns: columnsResult.rows.map(row => ({
          name: String(row[0] ?? ''),
          dataType: String(row[1] ?? ''),
          nullable: String(row[2] ?? 'YES').toUpperCase() === 'YES',
          defaultValue: row[3] ?? null,
          key: row[4] === undefined || row[4] === null || row[4] === '' ? null : String(row[4]),
          extra: row[5] === undefined || row[5] === null ? undefined : String(row[5]),
          comment: row[6] === undefined || row[6] === null || row[6] === '' ? undefined : String(row[6]),
          position: Number(row[7] ?? 0),
        })),
        indexes: [...indexes.entries()].map(([name, value]) => ({
          name,
          unique: value.unique,
          primary: value.primary,
          columns: value.columns,
        })),
        foreignKeys: [...foreignKeys.entries()].map(([name, value]) => ({
          name,
          columns: value.columns,
          refTable: value.refTable,
          refColumns: value.refColumns,
        })),
        options: optionRow === undefined
          ? {}
          : {
            engine: optionRow[0] ?? null,
            collation: optionRow[1] ?? null,
            comment: optionRow[2] ?? null,
            tableType: optionRow[3] ?? null,
          },
      }
    },

    runStatements,

    async close(): Promise<void> {
      closed = true
      if (poolPromise === undefined) return
      try {
        const pool = await poolPromise
        await pool.end()
      } catch {
        // 关闭失败不改变插件卸载结果。
      }
      poolPromise = undefined
    },
  }
}
