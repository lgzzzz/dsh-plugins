/**
 * MySQL 适配器（mysql2/promise）。
 *
 * - 读路径用 mysql2 原始连接的 `query()/execute().stream()` 逐行读取：到 `maxRows` 立即销毁底层
 *   socket 真中断，不把整张表读进内存；单语句请求才启用该路径，多语句脚本保持「先读完再截断」，
 *   避免中断把事务一起丢掉；
 * - 写路径在单连接事务里执行，`execute` 走预处理语句；
 * - `database` 参数用 `USE` 切换，结束后切回连接默认库（无默认库则销毁连接），切换失败直接报错；
 * - 列类型把 mysql2 的数字类型码映射成可读的 MySQL 类型名（`BIGINT` / `DECIMAL(10,2)` / `JSON` …）。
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
  /** MariaDB 扩展协议会给；MySQL 8 运行时不带（只有 typings 声明）。 */
  typeName?: string
  columnType?: number
  type?: number
  /** 列显示长度：字符串类型是字节数，数字类型是显示宽度。 */
  columnLength?: number
  decimals?: number
  flags?: number | string[]
  characterSet?: number
}

/**
 * mysql2 的数字类型码 → 类型名。
 *
 * 来源：`mysql2@3.26.6` 的 `lib/constants/types.js`（CJS，`toPacket()` 不会把类型名放进 FieldPacket，
 * 运行时只有 `columnType` 数字码；`typeName` 只在 `column_definition.js` 的 inspect() 里合成）。
 * 这里在本地维护一份，避免 ESM 下直接 `require` CJS 包内路径；升级 mysql2 时对照该文件更新。
 */
const MYSQL_TYPE_NAMES: Record<number, string> = {
  0x00: 'DECIMAL',
  0x01: 'TINY',
  0x02: 'SHORT',
  0x03: 'LONG',
  0x04: 'FLOAT',
  0x05: 'DOUBLE',
  0x06: 'NULL',
  0x07: 'TIMESTAMP',
  0x08: 'LONGLONG',
  0x09: 'INT24',
  0x0a: 'DATE',
  0x0b: 'TIME',
  0x0c: 'DATETIME',
  0x0d: 'YEAR',
  0x0e: 'NEWDATE',
  0x0f: 'VARCHAR',
  0x10: 'BIT',
  0xf2: 'VECTOR',
  0xf5: 'JSON',
  0xf6: 'NEWDECIMAL',
  0xf7: 'ENUM',
  0xf8: 'SET',
  0xf9: 'TINY_BLOB',
  0xfa: 'MEDIUM_BLOB',
  0xfb: 'LONG_BLOB',
  0xfc: 'BLOB',
  0xfd: 'VAR_STRING',
  0xfe: 'STRING',
  0xff: 'GEOMETRY',
}

/** field_flags.js 里的位（与 mysql2@3.26.6 一致）。 */
const FLAG_UNSIGNED = 32
const FLAG_ZEROFILL = 64
const FLAG_BINARY = 128
const FLAG_ENUM = 256
const FLAG_SET = 2048

/** MySQL 的二进制字符集编号。 */
const BINARY_CHARSET = 63

/** 数字类型码里会出现 UNSIGNED / ZEROFILL 修饰的那些。 */
const NUMERIC_TYPES = new Set([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x08, 0x09, 0xf6])

/**
 * 把 mysql2 的字段元数据映射成可读的 MySQL 类型名（与 `describe` 的 `COLUMN_TYPE` 风格一致）。
 *
 * 字符串长度按 utf8mb4 的 4 字节上限还原（`VARCHAR(120)` 的 `columnLength` 是 480）；二进制列
 * 用 `BINARY` flag 区分 `VARBINARY` / `BINARY`，不按 4 字节折算。BLOB / TEXT 变体按 mysql2
 * `column_definition.js` 的 inspect() 同一张长度表还原。
 */
export function mysqlDataTypeName(field: MysqlField): string {
  const code = field.columnType ?? field.type
  if (code === undefined) return ''
  const flags = typeof field.flags === 'number' ? field.flags : 0
  const length = typeof field.columnLength === 'number' ? field.columnLength : undefined
  const decimals = typeof field.decimals === 'number' ? field.decimals : 0
  const binary = (flags & FLAG_BINARY) !== 0 || field.characterSet === BINARY_CHARSET
  const name = MYSQL_TYPE_NAMES[code]
  const textLength = length === undefined ? undefined : Math.ceil(length / 4)

  let out: string
  switch (code) {
    case 0x00:
      out = 'DECIMAL'
      break
    case 0x01:
      out = 'TINYINT'
      break
    case 0x02:
      out = 'SMALLINT'
      break
    case 0x03:
      out = 'INT'
      break
    case 0x04:
      out = 'FLOAT'
      break
    case 0x05:
      out = 'DOUBLE'
      break
    case 0x06:
      out = 'NULL'
      break
    case 0x07:
      out = decimals > 0 ? `TIMESTAMP(${decimals})` : 'TIMESTAMP'
      break
    case 0x08:
      out = 'BIGINT'
      break
    case 0x09:
      out = 'MEDIUMINT'
      break
    case 0x0a:
    case 0x0e:
      out = 'DATE'
      break
    case 0x0b:
      out = decimals > 0 ? `TIME(${decimals})` : 'TIME'
      break
    case 0x0c:
      out = decimals > 0 ? `DATETIME(${decimals})` : 'DATETIME'
      break
    case 0x0d:
      out = 'YEAR'
      break
    case 0x0f:
      out = binary
        ? (length === undefined ? 'VARBINARY' : `VARBINARY(${length})`)
        : (textLength === undefined ? 'VARCHAR' : `VARCHAR(${textLength})`)
      break
    case 0x10:
      out = length === undefined ? 'BIT' : `BIT(${length})`
      break
    case 0xf2:
      out = 'VECTOR'
      break
    case 0xf5:
      out = 'JSON'
      break
    case 0xf6: {
      // mysql2 inspect()：DECIMAL 的 columnLength = 精度 + 符号位 + 小数点。
      if (length === undefined) {
        out = 'DECIMAL'
      } else if (decimals === 0) {
        const precision = (flags & FLAG_UNSIGNED) !== 0 ? length : length - 1
        out = `DECIMAL(${Math.max(1, precision)})`
      } else {
        out = `DECIMAL(${Math.max(1, length - 2)},${decimals})`
      }
      break
    }
    case 0xf7:
      out = 'ENUM'
      break
    case 0xf8:
      out = 'SET'
      break
    case 0xf9:
      out = binary ? 'TINYBLOB' : 'TINYTEXT'
      break
    case 0xfa:
      out = binary ? 'MEDIUMBLOB' : 'MEDIUMTEXT'
      break
    case 0xfb:
      out = binary ? 'LONGBLOB' : 'LONGTEXT'
      break
    case 0xfc: {
      // BLOB / TEXT 共用类型码，靠 BINARY flag 区分；长度表来自 mysql2 inspect()。
      if (binary) {
        if (length === 255) out = 'TINYBLOB'
        else if (length === 65535) out = 'BLOB'
        else if (length === 16777215) out = 'MEDIUMBLOB'
        else if (length === 4294967295) out = 'LONGBLOB'
        else out = length === undefined ? 'BLOB' : `BLOB(${length})`
      } else if (length === 1020) out = 'TINYTEXT'
      else if (length === 262140) out = 'TEXT'
      else if (length === 67108860) out = 'MEDIUMTEXT'
      else if (length === 4294967295) out = 'LONGTEXT'
      else out = length === undefined ? 'TEXT' : `TEXT(${length})`
      break
    }
    case 0xfd:
      out = binary
        ? (length === undefined ? 'VARBINARY' : `VARBINARY(${length})`)
        : (textLength === undefined ? 'VARCHAR' : `VARCHAR(${textLength})`)
      break
    case 0xfe:
      if ((flags & FLAG_ENUM) !== 0) out = 'ENUM'
      else if ((flags & FLAG_SET) !== 0) out = 'SET'
      else if (binary) out = length === undefined ? 'BINARY' : `BINARY(${length})`
      else out = textLength === undefined ? 'CHAR' : `CHAR(${textLength})`
      break
    case 0xff:
      out = 'GEOMETRY'
      break
    default:
      return name ?? String(code)
  }
  if (NUMERIC_TYPES.has(code)) {
    if ((flags & FLAG_UNSIGNED) !== 0) out += ' unsigned'
    if ((flags & FLAG_ZEROFILL) !== 0) out += ' zerofill'
  }
  return out
}

/** 把字段元数据转成列元数据。 */
export function columnsFromMysqlFields(fields: unknown): ColumnMeta[] {
  if (!Array.isArray(fields)) return []
  return (fields as MysqlField[]).map((field, index) => ({
    name: typeof field.name === 'string' ? field.name : `column_${index + 1}`,
    dataType: typeof field.typeName === 'string' && field.typeName !== ''
      ? field.typeName
      : mysqlDataTypeName(field),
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
const MYSQL_SESSION_KEYWORDS = new Set([
  'USE', 'SET', 'LOCK', 'UNLOCK', 'PREPARE', 'EXECUTE', 'DEALLOCATE',
])

/** 会持有 / 释放命名锁的函数：命名锁绑定在物理连接上，不能用 ROLLBACK 复位。 */
const MYSQL_LOCK_FUNCTIONS = new Set([
  'GET_LOCK', 'RELEASE_LOCK', 'RELEASE_ALL_LOCKS', 'IS_USED_LOCK', 'IS_FREE_LOCK',
])

/**
 * 引号 / 注释之外是否出现用户变量 `@x`。
 *
 * `@@` 是系统变量（只读引用，不改变会话状态），`@x := 1`、`INTO @x` 才是写会话状态；
 * 字符串与注释里的 `@`、反引号标识符里的 `@` 都跳过。
 */
function hasUserVariable(sql: string): boolean {
  let index = 0
  while (index < sql.length) {
    const char = sql[index]
    if (char === "'" || char === '"') {
      const quote = char
      index += 1
      while (index < sql.length) {
        if (sql[index] === '\\' && quote === "'") {
          index += 2
          continue
        }
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === '`') {
      index += 1
      while (index < sql.length) {
        if (sql[index] === '`') {
          if (sql[index + 1] === '`') {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === '#') {
      const end = sql.indexOf('\n', index)
      index = end === -1 ? sql.length : end + 1
      continue
    }
    if (char === '-' && sql[index + 1] === '-') {
      // MySQL 的 `--` 注释要求后面是空白 / 控制字符（或到结尾），否则是两个减号。
      const next = sql[index + 2]
      if (next === undefined || /[\s\u0000-\u001f]/.test(next)) {
        const end = sql.indexOf('\n', index)
        index = end === -1 ? sql.length : end + 1
        continue
      }
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2)
      index = end === -1 ? sql.length : end + 2
      continue
    }
    if (char === '@') {
      if (sql[index + 1] === '@') {
        index += 2
        continue
      }
      return true
    }
    index += 1
  }
  return false
}

/**
 * 语句是否改变了会话状态（`USE` / `SET` / `LOCK` / 临时表 / 用户变量 / 命名锁 / 预处理语句）。
 *
 * 事务级回滚清不掉这些状态：`USE` 换库、`SET autocommit=0`、`LOCK TABLES`、`@x :=`、`GET_LOCK()`
 * 都绑定在物理连接上，随 `release()` 泄漏给下一个请求。检测到就销毁连接而不是归还。
 *
 * 注意 `SELECT @@sql_mode` 只是读系统变量，不算会话状态；`SELECT @x` 读用户变量虽然本身无副作用，
 * 但读到的值来自上一个请求的泄漏，所以与赋值一起按会话脏处理（宁可多销毁一次连接）。
 */
function touchesSessionState(sql: string): boolean {
  if (hasUserVariable(sql)) return true
  const words = keywordsOutsideQuotes(sql, 'mysql')
  if (words.length === 0) return false
  if (MYSQL_SESSION_KEYWORDS.has(words[0])) return true
  if (words.some(word => MYSQL_LOCK_FUNCTIONS.has(word))) return true
  return hasPhrase(words, ['CREATE', 'TEMPORARY', 'TABLE']) || hasPhrase(words, ['CREATE', 'TEMP', 'TABLE'])
}

/**
 * 给连接挂一个「吞掉后续 error」的空监听（每个连接最多一个）。
 *
 * mysql2 废弃连接、或原始 query 出错后可能再发 'error'；没有监听者时 Node 会抛进程级未捕获异常。
 * 用标记位保证只挂一次，避免连接复用后监听器越积越多（11 个就会触发 MaxListenersExceededWarning）。
 */
function ensureQuietErrorListener(emitter: any): void {
  if (emitter === undefined || typeof emitter.on !== 'function' || emitter.__dshQuietError === true) return
  try {
    emitter.on('error', () => {})
    emitter.__dshQuietError = true
  } catch {
    // 忽略。
  }
}

/**
 * 真正中断在途查询。
 *
 * mysql2@3.26.6 的 `Connection#destroy()` 只是 `close()`（`lib/base/connection.js:1056`：
 * `stream.end()` 半关闭），不发送 COM_QUIT、也不打断已经发出的命令 —— 服务端会继续把语句跑完，
 * `await` 要等结果才 settle。真正的中断必须销毁底层 socket：promise 包装连接是
 * `connection.connection.stream`（`lib/pool_connection.js` 里 `this.connection = 核心 Connection`）。
 *
 * 顺序很关键：**先销毁 socket，不能先调 `connection.destroy()`**。`close()` 会把 `_closing` 置 true，
 * 而 socket 的 `close` 事件处理器在 `_closing` 为 true 时直接 return（`lib/base/connection.js:137`），
 * 在途命令就永远不 settle（只能等查询超时）。socket 销毁后再用 mysql2 内部的
 * `PoolConnection._removeFromPool()`（`lib/pool_connection.js:66`）把连接从池里摘掉：它只清引用、
 * 不会 set `_closing`，池的 `releaseConnection()` 会走「已移除」分支，不会把连接放回空闲列表。
 * 这条连接不会再被复用。
 */
function hardAbortConnection(connection: any): void {
  const core = connection?.connection ?? connection
  const stream = core?.stream ?? core?.connection?.stream ?? connection?.stream
  let socketDestroyed = false
  if (stream !== undefined && typeof stream.destroy === 'function') {
    try {
      stream.destroy()
      socketDestroyed = true
    } catch {
      // 已销毁时忽略。
    }
  }
  // 丢弃中的连接可能再触发一次 'error'；挂一个（每连接仅一次的）空监听，避免无监听导致进程级未捕获异常。
  ensureQuietErrorListener(core !== undefined && core !== connection ? core : undefined)
  try {
    if (typeof core?._removeFromPool === 'function') {
      core._removeFromPool()
      return
    }
  } catch {
    // 私有方法在其它版本可能不存在，退回公开 destroy()。
  }
  if (!socketDestroyed) {
    try {
      connection?.destroy?.()
    } catch {
      // 已断开时忽略。
    }
  }
}

/** 流式读取一条语句的结果。 */
interface StreamedStatement {
  rows: unknown[][]
  fields: unknown
  affectedRows: number
  hasMore: boolean
  /** 是否返回过行（区分 SELECT 与 INSERT/UPDATE/DDL）。 */
  rowResult: boolean
}

/**
 * 用 mysql2 原始连接的 `stream()` 读取一条语句。
 *
 * 返回 `undefined` 表示当前连接没有可用的原始连接（测试替身 / 旧版驱动），调用方走缓冲路径。
 * `maxRows` 命中时调用 `abort()` 真中断并返回 `hasMore: true`，不会把半截结果当完整结果。
 */
function tryStreamStatement(
  connection: any,
  sql: string,
  params: unknown[] | undefined,
  timeoutMs: number,
  maxRows: number,
  abort: () => void,
): Promise<StreamedStatement> | undefined {
  const raw = connection?.connection
  const hasParams = params !== undefined && params.length > 0
  if (typeof raw?.query !== 'function') return undefined
  if (hasParams && typeof raw.execute !== 'function') return undefined

  return new Promise<StreamedStatement>((resolve, reject) => {
    const rows: unknown[][] = []
    let fields: unknown
    let affectedRows = 0
    let hasMore = false
    let rowResult = false
    let settled = false
    let handle: any
    // 原始 query（不带回调）出错时 mysql2 不会回调命令，而是把错误发到连接的 'error' 事件
    // （lib/base/connection.js `_notifyError`：命令没有 onResult 就 bubbleErrorToConnection）。
    // 只听 stream 的 'error' 会在取消 / 断连时永远不 settle，所以同时监听连接错误。
    const onConnectionError = (error: unknown): void => finish(error)
    const finish = (error?: unknown): void => {
      if (settled) return
      settled = true
      try {
        raw.removeListener?.('error', onConnectionError)
        // 提前清掉 mysql2 的查询超时定时器：网络中断不会走 done()，不清会白占事件循环到 timeoutMs
        // （默认 30s），也会在之后触发一次无意义的超时处理。
        if (handle?.queryTimeout !== undefined && handle?.queryTimeout !== null) {
          clearTimeout(handle.queryTimeout)
          handle.queryTimeout = null
        }
      } catch {
        // 忽略。
      }
      ensureQuietErrorListener(raw)
      if (error === undefined) resolve({ rows, fields, affectedRows, hasMore, rowResult })
      else reject(error)
    }
    // 连接级别的兜底空监听只挂一次；本请求的错误监听在 finish 时移除。
    ensureQuietErrorListener(raw)
    try {
      raw.on?.('error', onConnectionError)
    } catch {
      // 忽略。
    }
    try {
      handle = hasParams
        ? raw.execute({ sql, values: params, timeout: timeoutMs, rowsAsArray: true })
        : raw.query({ sql, timeout: timeoutMs, rowsAsArray: true })
    } catch (error) {
      finish(error)
      return
    }
    // 命令对象本身可能发 'error'；stream() 会接管错误，但销毁后命令仍可能再抛一次。
    handle.on('error', () => {})
    handle.on('fields', (value: unknown) => {
      fields = value
      // 有字段列表就是结果集（哪怕 0 行）；INSERT/UPDATE/DDL 的 fields 是 undefined。
      if (Array.isArray(value)) rowResult = true
    })
    const stream = handle.stream()
    stream.on('data', (row: unknown) => {
      if (settled) return
      if (Array.isArray(row)) {
        if (rows.length >= maxRows) {
          // 已经读满：真中断，不再接收后续行。
          hasMore = true
          abort()
          finish()
          return
        }
        rows.push(row as unknown[])
        return
      }
      // 非结果集（INSERT/UPDATE/DDL）的 ResultSetHeader。
      if (row !== null && typeof row === 'object') {
        const affected = (row as { affectedRows?: unknown }).affectedRows
        if (typeof affected === 'number') affectedRows = affected
      }
    })
    stream.on('error', (error: unknown) => finish(error))
    stream.on('end', () => finish())
  })
}

/** 引号：`USE` 的库名用反引号，内部反引号双写。 */
function quoteMysqlIdentifier(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``
}

/**
 * 元数据列表的硬上限：正常库远达不到；命中时说明被截断。
 *
 * 已知限制：`TableInfo[]` / `DatabaseInfo[]` 的契约（`protocol.ts`）没有截断字段，本轮不改契约，
 * 所以超过 10000 个对象时结果仍会被静默截断、调用方拿不到标志。选 10000 而不是无限，
 * 是为了给 information_schema 全量查询一个上界（几万张表时单次 `listTables` 的 JSON 也会很大）。
 */
const MYSQL_TABLE_LIMIT = 10000
const MYSQL_DATABASE_LIMIT = 10000

/** 把流式读取结果转成 StatementResult。 */
function streamedStatementResult(
  index: number,
  streamed: StreamedStatement,
  durationMs: number,
  maxRows: number,
): StatementResult {
  if (!streamed.rowResult) {
    return { index, ok: true, affectedRows: streamed.affectedRows, durationMs }
  }
  const result = buildResult(streamed.rows, columnsFromMysqlFields(streamed.fields), {
    maxRows,
    durationMs,
    hasMore: streamed.hasMore,
  })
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

/** 把 mysql2 的查询结果转成 StatementResult（缓冲路径）。 */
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

  /**
   * 服务端 KILL QUERY（best-effort）。
   *
   * 只销毁客户端 socket 时，MySQL 的 SLEEP / 长查询线程不会立刻发现对端已断开，会继续跑完 ——
   * 取消后服务端仍有残留查询。这里用一个独立池连接发 `KILL QUERY <threadId>` 显式杀掉语句
   * （同一账号可杀自己的线程，权限不足时静默忽略）。与 socket 销毁并行发出，不阻塞取消返回。
   */
  const killRemoteQuery = (threadId: unknown): Promise<void> => {
    if (typeof threadId !== 'number' || !Number.isSafeInteger(threadId) || threadId <= 0) return Promise.resolve()
    return (async () => {
      let killer: any
      try {
        const pool = await getPool()
        killer = await pool.getConnection()
        await killer.query(`KILL QUERY ${threadId}`)
      } catch {
        // 权限不足 / 线程已结束：忽略，客户端 socket 已经销毁。
      } finally {
        try {
          killer?.release()
        } catch {
          // 忽略。
        }
      }
    })()
  }

  const threadIdOf = (connection: any): unknown => (connection?.connection ?? connection)?.threadId

  /**
   * 放弃一条连接：先发服务端 KILL QUERY，再销毁客户端 socket 并把连接摘出池。
   *
   * `waitKillMs > 0` 时等 KILL 落地（或到预算）再 resolve。超时路径用它保证调用方拿到 TIMEOUT 时
   * 服务端语句已经终止 —— 否则 KILL 是异步的，紧跟着采样 processlist 还能看到残留查询。
   */
  const abandonConnection = (connection: any, waitKillMs = 0): Promise<void> => {
    const kill = killRemoteQuery(threadIdOf(connection))
    hardAbortConnection(connection)
    if (waitKillMs <= 0) return Promise.resolve()
    return new Promise<void>(resolve => {
      let timer: NodeJS.Timeout | undefined
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        resolve()
      }
      timer = setTimeout(done, waitKillMs)
      void kill.then(done, done)
    })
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
      if (destroyed) return
      destroyed = true
      void abandonConnection(connection)
    }
    const onAbort = (): void => {
      destroy()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const streamed = tryStreamStatement(connection, sql, params, timeoutMs, maxRows, destroy)
      if (streamed !== undefined) {
        const outcome = await streamed
        if (signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
        return buildResult(outcome.rows, columnsFromMysqlFields(outcome.fields), {
          maxRows,
          durationMs: now() - started,
          hasMore: outcome.hasMore,
          ...(outcome.rowResult ? {} : { affectedRows: outcome.affectedRows }),
        })
      }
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
      const [rows, fields] = await connection.query({ sql, timeout: timeoutMs, rowsAsArray: true })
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
    } catch (error) {
      if (signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      if (isTimeoutFailure(error)) {
        // 超时：等 KILL 落地（最多 250ms），保证返回 TIMEOUT 时服务端语句已被终止。
        if (!destroyed) {
          destroyed = true
          await abandonConnection(connection, 250)
        }
      }
      throw wrapDriverError(error)
    } finally {
      signal?.removeEventListener('abort', onAbort)
      // 中断路径由 hardAbortConnection 把连接摘出池；这里只需要归还正常完成的连接。
      if (!destroyed) {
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
    /** 是否执行过会话级语句（USE/SET/LOCK/临时表/用户变量/命名锁）：连接不能还回池。 */
    let sessionDirty = false
    /** readOnly 单独使用时也要开事务，保证语句跑在只读事务里。 */
    const transactional = options.useTransaction || options.readOnly === true
    /** 请求里显式指定的库与连接默认库不同：执行前 USE，结束后切回默认库。 */
    const targetDatabase = options.database
    const switchedDatabase = targetDatabase !== undefined && targetDatabase !== endpoint.database
    /**
     * 只有单语句请求才用「读满即真中断」的流式路径：多语句脚本（`data.script`）在事务里，
     * 中途销毁连接会把事务一起丢掉（未提交的写入全部回滚、后续语句失败），所以保持缓冲读取。
     */
    const streamTruncation = options.statements.length === 1
    /**
     * 影响行数上限只有在事务里才有意义：事务外已经提交，无法回滚，事后报错是「假安全」。
     * 事务外不做检查（调用方要防大范围改写必须用 useTransaction:true）。
     */
    const enforceAffectedLimit = options.maxAffectedRows !== undefined && options.useTransaction === true
    let affectedTotal = 0
    const destroy = (): void => {
      if (destroyed) return
      destroyed = true
      void abandonConnection(connection)
    }
    const onAbort = (): void => {
      destroy()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (switchedDatabase) {
        // 切库失败必须报错：静默用默认库会把写语句打到错误的库。
        try {
          await connection.query(`USE ${quoteMysqlIdentifier(targetDatabase)}`)
        } catch (error) {
          const wrapped = wrapDriverError(error)
          throw new DbError(
            wrapped.code,
            `切换到数据库 ${targetDatabase} 失败：${wrapped.message}`,
            { ...(wrapped.detail === undefined ? {} : { detail: wrapped.detail }) },
          )
        }
      }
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
          const streamed = streamTruncation
            ? tryStreamStatement(connection, statement.sql, statement.params, options.timeoutMs, options.maxRows, destroy)
            : undefined
          if (streamed !== undefined) {
            const outcome = await streamed
            const result = streamedStatementResult(index, outcome, now() - started, options.maxRows)
            results.push(result)
            affectedTotal += result.affectedRows ?? 0
          } else if (statement.params !== undefined && statement.params.length > 0) {
            const [raw, fields] = await connection.execute({
              sql: statement.sql,
              values: statement.params,
              timeout: options.timeoutMs,
              rowsAsArray: true,
            })
            const result = statementResultOf(index, raw, fields, now() - started, options.maxRows)
            results.push(result)
            affectedTotal += result.affectedRows ?? 0
          } else {
            const [raw, fields] = await connection.query({
              sql: statement.sql,
              timeout: options.timeoutMs,
              rowsAsArray: true,
            })
            const result = statementResultOf(index, raw, fields, now() - started, options.maxRows)
            results.push(result)
            affectedTotal += result.affectedRows ?? 0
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
          if (isTimeoutFailure(error) && !destroyed) {
            // 超时：等 KILL 落地（最多 250ms），保证超时结果返回时服务端语句已被终止。
            destroyed = true
            await abandonConnection(connection, 250)
          }
          if (options.stopOnError || destroyed) break
        }
        if (
          enforceAffectedLimit
          && options.maxAffectedRows !== undefined
          && affectedTotal > options.maxAffectedRows
        ) {
          // 事务内已执行完、尚未提交：回滚后抛错，库内不留下本次变更。
          failed = true
          let rolledBack = true
          try {
            await connection.rollback()
          } catch {
            rolledBack = false
            destroy()
          }
          throw new DbError(
            'MULTI_ROW_AFFECTED',
            rolledBack
              ? `本次操作累计影响 ${affectedTotal} 行，超过单次上限 ${options.maxAffectedRows} 行：已在事务内回滚，库内没有留下本次变更。`
              : `本次操作累计影响 ${affectedTotal} 行，超过单次上限 ${options.maxAffectedRows} 行；回滚失败、连接已断开，请复核库内数据。`,
            {
              hint: '缩小 WHERE 范围，或拆分多次执行；确需批量改写请显式确认。',
              ...(rolledBack ? {} : { detail: `affectedRows=${affectedTotal}, maxAffectedRows=${options.maxAffectedRows}` }),
            },
          )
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
      // 切过库的连接要切回默认库才能回池；连接没有默认库时无法复位，只能销毁。
      if (!destroyed && switchedDatabase) {
        if (endpoint.database === undefined) {
          destroy()
        } else {
          try {
            await connection.query(`USE ${quoteMysqlIdentifier(endpoint.database)}`)
          } catch {
            destroy()
          }
        }
      }
      // 会话级语句（USE/SET/LOCK/临时表/用户变量/命名锁）无法用 ROLLBACK 复位，必须销毁连接而不是还回池。
      if (sessionDirty) destroy()
      if (!destroyed) {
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
      const result = await query('SHOW DATABASES', undefined, MYSQL_DATABASE_LIMIT, 15000, undefined)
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
        MYSQL_TABLE_LIMIT,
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
