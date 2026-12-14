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
import { hasPhrase, keywordsOutsideQuotes } from '../sql/tokenize.ts'
import type { ConnectionRecord } from '../../protocol.ts'
import { resolveNetworkEndpoint } from './endpoint.ts'
import { wrapDriverError } from './errors.ts'
import { isTlsUnsupportedError } from './ssl.ts'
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

/**
 * MySQL 的 `COLUMN_KEY` 归一成契约 C 的主键标记：`PRI` → `'PK'`，其余一律 `null`。
 *
 * MySQL 还会给出 `UNI`（唯一索引）与 `MUL`（普通索引首列）这类非主键标记；
 * `ColumnInfo.key` 的语义只有「主键」，索引信息由 `indexes` 单独给出，所以这里不保留它们。
 */
export function columnKeyOfMysql(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return value.trim().toUpperCase() === 'PRI' ? 'PK' : null
}

/** 会改变物理连接会话状态的首关键字：这类语句执行后连接不能还回池。 */
const MYSQL_SESSION_KEYWORDS = new Set(['USE', 'SET', 'LOCK', 'UNLOCK'])

/**
 * 语句是否改变了会话状态（`USE` / `SET` / `LOCK` / 临时表）。
 *
 * 事务级回滚清不掉这些状态：`USE` 换库、`SET autocommit=0`、`LOCK TABLES` 都绑定在物理连接上，
 * 随 `release()` 泄漏给下一个请求。检测到就销毁连接而不是归还。
 */
function touchesSessionState(sql: string): boolean {
  const words = keywordsOutsideQuotes(sql, 'mysql')
  if (words.length === 0) return false
  if (MYSQL_SESSION_KEYWORDS.has(words[0])) return true
  return hasPhrase(words, ['CREATE', 'TEMPORARY', 'TABLE']) || hasPhrase(words, ['CREATE', 'TEMP', 'TABLE'])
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
      truncated: result.truncated,
      ...(result.hasMore === true ? { hasMore: true } : {}),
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
  /** 是否仍在尝试 TLS；prefer 只在服务器不支持 TLS 时回落一次明文。 */
  let tlsEnabled = endpoint.sslMode !== 'disable'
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
        if (tlsEnabled) {
          // prefer / require：只加密，不校验证书；verify-full：校验证书链与主机名。
          options.ssl = endpoint.sslMode === 'verify-full'
            ? { rejectUnauthorized: true, verifyIdentity: true }
            : { rejectUnauthorized: false }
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

  /** 丢弃一个池（失败 / 回落时调用），错误不影响调用方。 */
  const dropPool = async (pool: any): Promise<void> => {
    try {
      await pool.end()
    } catch {
      // 池已结束时忽略。
    }
  }

  /** 回落前清掉 TLS 池缓存：只清理仍指向该池的那个 promise。 */
  const resetPool = (pool: any): void => {
    const current = poolPromise
    poolPromise = undefined
    if (current === undefined) {
      void dropPool(pool)
      return
    }
    void current.then(value => (value === pool ? dropPool(value) : Promise.resolve())).catch(() => undefined)
  }

  /** 从池里借一条连接；prefer 模式下证书之外的不支持 TLS 错误回落一次明文。 */
  const acquireConnection = async (): Promise<any> => {
    const pool = await getPool()
    try {
      return await pool.getConnection()
    } catch (error) {
      if (endpoint.sslMode !== 'prefer' || !isTlsUnsupportedError(error)) throw error
      if (tlsEnabled) {
        // 只回落一次：标记后重建不加密的池。
        tlsEnabled = false
        resetPool(pool)
      }
      const plain = await getPool()
      return await plain.getConnection()
    }
  }

  /** 查询 / 操作超时后连接不能回池：标记后统一 destroy。 */
  const isTimeoutFailure = (error: unknown): boolean => {
    const wrapped = wrapDriverError(error)
    if (wrapped.code === 'TIMEOUT') return true
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()
    return message.includes('inactivity timeout') || message.includes('query inactivity timeout')
  }

  const query = async (
    sql: string,
    params: unknown[] | undefined,
    maxRows: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<ResultSet> => {
    const started = now()
    let connection: any
    try {
      connection = await acquireConnection()
    } catch (error) {
      throw wrapDriverError(error)
    }
    let destroyed = false
    const destroy = (): void => {
      destroyed = true
      try {
        connection.destroy()
      } catch {
        // 已断开时忽略。
      }
    }
    const onAbort = (): void => {
      destroy()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (params !== undefined && params.length > 0) {
        // mysql2 的 execute 默认返回对象行；buildResult 需要数组行，显式要求数组。
        const [rows, fields] = await connection.execute({
          sql,
          values: params,
          timeout: timeoutMs,
          rowsAsArray: true,
        })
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
        // mysql2/promise 的 connection.query 返回 Promise（没有 .stream()）；
        // 流式读取必须走它暴露的原始 callback 连接。
        const raw = connection.connection
        const queryHandle = typeof raw?.query === 'function'
          ? raw.query({ sql, timeout: timeoutMs, rowsAsArray: true })
          : connection.query({ sql, timeout: timeoutMs, rowsAsArray: true })
        queryHandle.on('fields', (value: unknown) => {
          fields = value
        })
        const stream = queryHandle.stream()
        stream.on('data', (row: unknown) => {
          if (rows.length >= maxRows) {
            hasMore = true
            destroy()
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
      if (isTimeoutFailure(error)) destroy()
      throw wrapDriverError(error)
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (destroyed) {
        try {
          connection.destroy()
        } catch {
          // 已断开时忽略。
        }
      } else {
        try {
          connection.release()
        } catch {
          // 连接已被销毁时 release 会抛错，忽略。
        }
      }
    }
  }

  const runStatements = async (options: RunStatementsOptions): Promise<StatementResult[]> => {
    let connection: any
    try {
      connection = await acquireConnection()
    } catch (error) {
      throw wrapDriverError(error)
    }
    const results: StatementResult[] = []
    let failed = false
    let destroyed = false
    /** 是否执行过会话级语句（USE/SET/LOCK/临时表）：连接不能还回池。 */
    let sessionDirty = false
    /** readOnly 单独使用时也要开事务，保证语句跑在只读事务里。 */
    const transactional = options.useTransaction || options.readOnly === true
    const destroy = (): void => {
      if (destroyed) return
      destroyed = true
      try {
        connection.destroy()
      } catch {
        // 已断开时忽略。
      }
    }
    const onAbort = (): void => {
      destroy()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (transactional) {
        if (options.readOnly === true) await connection.query('START TRANSACTION READ ONLY')
        else await connection.beginTransaction()
      }
      for (let index = 0; index < options.statements.length; index += 1) {
        if (options.signal?.aborted === true) {
          failed = true
          break
        }
        const statement = options.statements[index]
        // 会话级命令即使报错也可能已经生效一半，先标记，收尾时直接销毁连接。
        if (touchesSessionState(statement.sql)) sessionDirty = true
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
          // 与 PostgreSQL 一致：事务里任一条失败就整体回滚，除非调用方明确要求继续。
          failed = true
          if (isTimeoutFailure(error)) destroy()
          if (options.stopOnError || destroyed) break
        }
      }
      if (transactional && !destroyed) {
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
      // 归还前先清掉可能残留的事务：脚本里的显式 BEGIN、autocommit=0 或失败的提交都可能留下它。
      if (!destroyed) {
        try {
          await connection.query('ROLLBACK')
        } catch {
          // 回滚失败说明连接状态已不可信，只能销毁。
          destroy()
        }
      }
      // 会话级语句（USE/SET/LOCK/临时表）无法用 ROLLBACK 复位，必须销毁连接而不是还回池。
      if (sessionDirty) destroy()
      if (destroyed) {
        destroy()
      } else {
        try {
          connection.release()
        } catch {
          // 忽略。
        }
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
          key: columnKeyOfMysql(row[4]),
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
