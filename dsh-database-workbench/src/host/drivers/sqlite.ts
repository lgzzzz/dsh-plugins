/**
 * SQLite 适配器（`node:sqlite` + worker 线程）。
 *
 * - `node:sqlite` 是同步 API，所有数据库操作都交给 `./sqlite-worker.mjs`
 *   在独立线程里执行，主线程只负责超时、取消与结果归一化；
 * - `record.host` 是数据库文件路径；`allowWrites !== true` 时以只读方式打开，
 *   写权限由服务层与 SQLite 双重把关；
 * - 适配器按连接配置哈希复用，配置或写入开关变化会换新实例。
 */

import { Worker } from 'node:worker_threads'
import type {
  ColumnInfo,
  ColumnMeta,
  ConnectionRecord,
  DatabaseInfo,
  ForeignKeyInfo,
  IndexInfo,
  SchemaInfo,
  StatementResult,
  TableDescription,
  TableInfo,
  TestResult,
} from '../../protocol.ts'
import { CONNECT_TIMEOUT_MS } from '../limits.ts'
import { buildResult } from '../serialize.ts'
import { DbError } from '../errors.ts'
import { quoteIdentifier } from '../sql/identifiers.ts'
import { firstKeyword, scanTokens, splitStatements } from '../sql/tokenize.ts'
import { wrapDriverError } from './errors.ts'
import { createLikeMatcher } from './like.ts'
import type {
  DescribeOptions,
  DriverAdapter,
  DriverDeps,
  ListTablesOptions,
  RunStatementsOptions,
  SqliteWorkerLike,
} from './types.ts'

/** 元数据查询（PRAGMA / sqlite_master）的超时（毫秒）。 */
const METADATA_TIMEOUT_MS = 15000

/** 元数据查询最多读取的行数。 */
const METADATA_MAX_ROWS = 5000

/** worker 回传的行结果。 */
interface SqliteRowsPayload {
  kind: 'rows'
  columns: ColumnMeta[]
  rows: unknown[][]
  truncated: boolean
}

/** worker 回传的写结果。 */
interface SqliteWritePayload {
  kind: 'write'
  affectedRows: number
}

/** 一个挂起的 worker 请求。 */
interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
  timer: NodeJS.Timeout
}

/** 已失效（超时 / 崩溃 / 退出）的 worker 错误：适配器据此丢弃实例并重建。 */
const lostWorkers = new WeakSet<Error>()

/** 是否为普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 读取对象上的非空字符串字段。 */
function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** 构造一条“worker 已不可用”的错误，并登记到失效集合。 */
function lostWorkerError(message: string, detail?: string): DbError {
  const error = new DbError('CONNECTION_FAILED', message, detail === undefined ? {} : { detail })
  lostWorkers.add(error)
  return error
}

/** 构造 SQLite worker 查询超时错误。 */
function workerTimeoutError(): DbError {
  const error = new DbError('TIMEOUT', '查询超时，已终止 SQLite worker')
  lostWorkers.add(error)
  return error
}

/** 把任意异常收口成 DbError。 */
function toDbError(error: unknown): DbError {
  return error instanceof DbError ? error : wrapDriverError(error)
}

/** 把 worker 回传的错误载荷转成 DbError，交给统一映射得到错误码与中文提示。 */
function workerFailureError(failure: unknown): DbError {
  const record: Record<string, unknown> = isRecord(failure) ? failure : {}
  const error = new Error(stringField(record, 'message') ?? 'SQLite 操作失败') as Error & {
    code?: string
    errcode?: number
  }
  const code = stringField(record, 'code')
  if (code !== undefined) error.code = code
  const errcode = record.errcode
  if (typeof errcode === 'number') error.errcode = errcode
  return wrapDriverError(error)
}

/** 文件打开失败时，把 `SQLITE_CANTOPEN` 换成带路径提示的 `SQLITE_NOT_FOUND`。 */
function missingFileError(error: unknown, file: string): DbError | undefined {
  const wrapped = toDbError(error)
  const detail = wrapped.detail ?? wrapped.message
  const isMissing = wrapped.code === 'SQLITE_NOT_FOUND' || detail.includes('unable to open database file')
  if (!isMissing) return undefined
  return new DbError('SQLITE_NOT_FOUND', `SQLite 数据库文件不存在或无法打开：${file}`, {
    hint: '检查连接里填写的文件路径；只读连接不会自动创建新文件。',
    detail,
  })
}

/** 按列下标取单元格；下标无效时视为缺列。 */
function cellAt(row: unknown[], index: number): unknown {
  return index >= 0 && index < row.length ? row[index] : undefined
}

/** 按列名定位列下标；找不到时用回退下标（PRAGMA 的列顺序是固定的）。 */
function locateColumn(columns: readonly ColumnMeta[], name: string, fallback: number): number {
  const found = columns.findIndex(column => column.name.toLowerCase() === name)
  return found >= 0 ? found : fallback
}

/** 取数字单元格。 */
function numberOf(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'bigint') return Number(value)
  return fallback
}

/** 把 PRAGMA 读出的默认值归一成 JSON 安全值（开启 readBigInts 后整数字面量可能是 BigInt）。 */
function defaultValueOf(value: unknown): unknown {
  if (typeof value === 'bigint') {
    const number = Number(value)
    return Number.isSafeInteger(number) ? number : value.toString()
  }
  return value ?? null
}

/** 是否已经取消。 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** 读取 worker 回传的行结果。 */
function readRowsPayload(raw: unknown): SqliteRowsPayload | undefined {
  if (!isRecord(raw) || raw.kind !== 'rows') return undefined
  const columns: ColumnMeta[] = Array.isArray(raw.columns)
    ? raw.columns.map((column, index) => ({
        name: isRecord(column) && typeof column.name === 'string' && column.name !== ''
          ? column.name
          : `column_${index + 1}`,
        dataType: isRecord(column) && typeof column.dataType === 'string' ? column.dataType : '',
      }))
    : []
  const rows: unknown[][] = Array.isArray(raw.rows)
    ? raw.rows.map(row => (Array.isArray(row) ? row : [row]))
    : []
  return { kind: 'rows', columns, rows, truncated: raw.truncated === true }
}

/** 读取 worker 回传的写结果。 */
function readWritePayload(raw: unknown): SqliteWritePayload | undefined {
  if (!isRecord(raw) || raw.kind !== 'write') return undefined
  const affectedRows = raw.affectedRows
  return {
    kind: 'write',
    affectedRows: typeof affectedRows === 'number' && Number.isFinite(affectedRows) ? affectedRows : 0,
  }
}

/** 把单条语句的执行结果转成 {@link StatementResult}。 */
function statementResultOf(index: number, raw: unknown, durationMs: number, maxRows: number): StatementResult {
  const rowsPayload = readRowsPayload(raw)
  if (rowsPayload !== undefined) {
    const result = buildResult(rowsPayload.rows, rowsPayload.columns, {
      maxRows,
      durationMs,
      hasMore: rowsPayload.truncated,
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
  return {
    index,
    ok: true,
    affectedRows: readWritePayload(raw)?.affectedRows ?? 0,
    durationMs: Math.max(0, Math.round(durationMs)),
  }
}

/** 会按行影响数据的写语句首关键字。 */
const SQLITE_ROW_WRITE_KEYWORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE', 'MERGE'])

/** 语句是否可能按行改写数据（只有这类语句才需要「执行前拦截」判断）。 */
function appearsToAffectRows(sql: string): boolean {
  if (firstKeyword(sql, 'sqlite') === 'WITH') {
    // `WITH … UPDATE / DELETE / INSERT`：主语句关键字可能在 CTE 括号之外。
    return scanTokens(sql, 'sqlite').some(
      token => token.depth === 0 && SQLITE_ROW_WRITE_KEYWORDS.has(token.word),
    )
  }
  return SQLITE_ROW_WRITE_KEYWORDS.has(firstKeyword(sql, 'sqlite'))
}

/**
 * 可以确定不会改动 SQLite 连接级会话状态的语句首关键字。
 *
 * - 只读：SELECT / VALUES / TABLE / EXPLAIN（EXPLAIN 只编译、不执行）/ WITH；
 * - 普通 DML：INSERT / UPDATE / DELETE / REPLACE（WITH 前缀的 DML 也走 WITH）。
 *
 * SQLite 没有 PostgreSQL 的 `DISCARD ALL`，也没有 MySQL 那种「归还连接前逐项复位」的廉价手段。
 * ATTACH / DETACH（数据库别名）、PRAGMA（连接级开关，例如 query_only / foreign_keys /
 * busy_timeout）、CREATE TEMP …（TEMP 表 / 视图 / 触发器会遮蔽 main 表、在后续写入时触发）、
 * BEGIN / COMMIT / ROLLBACK（显式事务控制）以及所有 DDL（可能带 TEMP 关键字或指向 temp /
 * 已 ATTACH 的 schema）都会把状态保存在物理连接上，因此一律不在白名单里，请求结束后丢弃 worker。
 *
 * 读取类 pragma 表值函数（`SELECT * FROM pragma_busy_timeout`）在 SQLite 中只能查询、不能赋值
 * （含参数的 `pragma_xxx(value)` 会报「too many arguments」），所以 SELECT 仍可留在白名单。
 */
const SQLITE_SESSION_SAFE_KEYWORDS = new Set([
  'SELECT',
  'VALUES',
  'TABLE',
  'EXPLAIN',
  'WITH',
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
])

/**
 * 一段 SQL 里是否可能有语句改动连接级会话状态。
 *
 * 按 `splitStatements` 逐条对照白名单：切分失败（failClosed）、不是已知无状态首关键字
 * （ATTACH / DETACH / PRAGMA / 事务控制 / 任意 DDL / VACUUM 等）都算「可能弄脏」。
 * 宁可多销毁一次 worker，也不能把 ATTACH 别名、TEMP 对象或 PRAGMA 开关留给下一个请求：
 * 那会让下一次不需要票据的读写继承上一次已获许可的会话状态，绕过 ATTACH 的票据门禁。
 */
function mayTouchSessionState(sql: string): boolean {
  return splitStatements(sql, 'sqlite').some(
    slice => slice.failClosed === true || !SQLITE_SESSION_SAFE_KEYWORDS.has(slice.keyword),
  )
}

/** 跳过一个带括号的片段，返回右括号之后的偏移；结构不完整时返回 undefined。 */
function skipParenthesized(sql: string, start: number): number | undefined {
  let depth = 0
  let index = start
  while (index < sql.length) {
    const char = sql[index]
    if (char === '\'' || char === '"' || char === '`') {
      const quote = char
      index += 1
      while (index < sql.length) {
        if (sql[index] === quote) {
          // SQLite 的字符串 / 标识符用双写引号转义。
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
    if (char === '[') {
      const end = sql.indexOf(']', index + 1)
      if (end === -1) return undefined
      index = end + 1
      continue
    }
    if (char === '-' && sql[index + 1] === '-') {
      const end = sql.indexOf('\n', index)
      index = end === -1 ? sql.length : end + 1
      continue
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2)
      if (end === -1) return undefined
      index = end + 2
      continue
    }
    if (char === '(') {
      depth += 1
      index += 1
      continue
    }
    if (char === ')') {
      depth -= 1
      index += 1
      if (depth === 0) return index
      if (depth < 0) return undefined
      continue
    }
    index += 1
  }
  return undefined
}

/**
 * 静态估算 `INSERT / REPLACE … VALUES (…), (…)` 的字面量元组数；形状无法静态确认
 * （`INSERT … SELECT`、`INSERT … DEFAULT VALUES` 等）时返回 undefined。
 *
 * SQLite 没有可靠的执行前行数估算手段，字面量元组数是唯一能确定影响行数的写语句形状：
 * 事务外（`useTransaction:false`）无法回滚，只能让这类语句通过，其余写语句 fail-closed。
 */
function literalInsertRowCount(sql: string): number | undefined {
  const tokens = scanTokens(sql, 'sqlite')
  const head = tokens[0]
  if (head === undefined) return undefined
  if (head.word !== 'INSERT' && head.word !== 'REPLACE') return undefined
  let valuesAt: { end: number } | undefined
  let setAttached = false
  for (const token of tokens) {
    if (token.depth !== 0) continue
    if (token.word === 'VALUES' || token.word === 'VALUE') {
      valuesAt = token
      break
    }
    if (token.word === 'SET') {
      setAttached = true
      break
    }
    if (token.word === 'SELECT' || token.word === 'TABLE' || token.word === 'WITH') return undefined
  }
  if (valuesAt === undefined) return setAttached ? 1 : undefined
  let index = valuesAt.end
  let tuples = 0
  let expectTuple = true
  while (index < sql.length) {
    const char = sql[index]
    if (char === undefined) break
    if (/\s/u.test(char)) {
      index += 1
      continue
    }
    if (char === '-' && sql[index + 1] === '-') {
      const end = sql.indexOf('\n', index)
      index = end === -1 ? sql.length : end + 1
      continue
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2)
      if (end === -1) return undefined
      index = end + 2
      continue
    }
    if (expectTuple) {
      if (char !== '(') return undefined
      const end = skipParenthesized(sql, index)
      if (end === undefined) return undefined
      tuples += 1
      index = end
      expectTuple = false
      continue
    }
    if (char === ',') {
      index += 1
      expectTuple = true
      continue
    }
    // 元组之后是 ON CONFLICT / RETURNING 等其它子句或语句结束：行数已确定。
    break
  }
  return tuples > 0 && !expectTuple ? tuples : undefined
}

/** `MULTI_ROW_AFFECTED` 的两种语义用 hint 分开（详见 mysql.ts 同名常量）。 */
const MULTI_ROW_HINT = '该错误码有两种语义，按本条消息处置：影响行数超过单次上限'
  + '（缩小 WHERE 范围、拆分执行，或改用事务以便超限回滚）；主键定位不唯一命中多行'
  + '（修正 key / WHERE 条件，不要当成行数超限）。'

/** 构造影响行数超限错误。 */
function multiRowAffectedError(
  message: string,
  options: { hint?: string; detail?: string } = {},
): DbError {
  return new DbError('MULTI_ROW_AFFECTED', message, {
    hint: options.hint ?? MULTI_ROW_HINT,
    ...(options.detail === undefined ? {} : { detail: options.detail }),
  })
}

/**
 * 用真实 worker 线程实现 {@link SqliteWorkerLike}：请求带超时与递增 id，
 * worker 出错 / 退出时拒绝全部挂起请求。
 */
function createNodeSqliteWorker(): SqliteWorkerLike {
  const worker = new Worker(new URL('./sqlite-worker.mjs', import.meta.url))
  const pending = new Map<number, PendingRequest>()
  const lostListeners: Array<(error: Error) => void> = []
  let seq = 0
  let closed = false
  let terminating = false

  /** 通知适配器：实例已自行失效，缓存里该清掉。主动 terminate 不通知（调用方已知情）。 */
  const notifyLost = (error: Error): void => {
    if (terminating) return
    const listeners = lostListeners.splice(0)
    for (const listener of listeners) {
      try {
        listener(error)
      } catch {
        // 监听器自身异常不影响线程收尾。
      }
    }
  }

  /** 拒绝全部挂起请求。 */
  const settleAll = (error: DbError): void => {
    for (const [id, entry] of pending) {
      pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(error)
    }
  }

  /** 收到回复：按 id 找到挂起请求并结算。 */
  const onMessage = (reply: unknown): void => {
    if (!isRecord(reply) || typeof reply.id !== 'number') return
    const entry = pending.get(reply.id)
    if (entry === undefined) return
    pending.delete(reply.id)
    clearTimeout(entry.timer)
    if (reply.ok === true) {
      entry.resolve(reply.result)
      return
    }
    entry.reject(workerFailureError(reply.error))
  }

  worker.on('message', onMessage)
  worker.on('error', (error: Error) => {
    closed = true
    settleAll(lostWorkerError('SQLite worker 异常退出', error.message))
    notifyLost(error)
  })
  worker.on('exit', (code: number) => {
    closed = true
    settleAll(lostWorkerError(`SQLite worker 已退出（code ${String(code)}）`))
    notifyLost(new Error(`SQLite worker 已退出（code ${String(code)}）`))
  })

  /** 终止线程；超时与关闭路径共用。 */
  const terminate = async (): Promise<void> => {
    terminating = true
    closed = true
    settleAll(lostWorkerError('SQLite worker 已终止'))
    try {
      await worker.terminate()
    } catch {
      // 线程已退出时忽略。
    }
  }

  return {
    request(message: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
      if (closed) return Promise.reject(lostWorkerError('SQLite worker 已终止'))
      seq += 1
      const id = seq
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!pending.delete(id)) return
          void terminate()
          reject(workerTimeoutError())
        }, Math.max(1, Math.round(timeoutMs)))
        timer.unref()
        pending.set(id, { resolve, reject, timer })
        try {
          worker.postMessage({ ...message, id })
        } catch (error) {
          pending.delete(id)
          clearTimeout(timer)
          reject(lostWorkerError('SQLite worker 不可用', error instanceof Error ? error.message : String(error)))
        }
      })
    },

    terminate,

    onLost(listener: (error: Error) => void): void {
      if (closed) {
        listener(new Error('SQLite worker 已退出'))
        return
      }
      lostListeners.push(listener)
    },
  }
}

/** 创建 SQLite 适配器。 */
export function createSqliteAdapter(record: ConnectionRecord, deps: DriverDeps = {}): DriverAdapter {
  /** 数据库文件路径。 */
  const file = typeof record.host === 'string' ? record.host.trim() : ''
  /** 只读模式：未显式允许写入时一律只读。 */
  const readOnly = record.allowWrites !== true
  const now = deps.now ?? Date.now
  let worker: SqliteWorkerLike | null = null
  let opening: Promise<SqliteWorkerLike> | null = null
  let closed = false

  // --- 请求互斥：worker 只有一条连接，事务又跨多条消息，必须整体独占 ---
  interface LockWaiter {
    grant: () => void
    fail: (error: unknown) => void
  }
  let lockHeld = false
  const lockWaiters: LockWaiter[] = []

  /** 生成一个幂等的锁释放函数：释放后把锁直接交给下一个等待者。 */
  const makeReleaser = (): (() => void) => {
    let released = false
    return () => {
      if (released) return
      released = true
      const next = lockWaiters.shift()
      if (next === undefined) {
        lockHeld = false
        return
      }
      next.grant()
    }
  }

  /** 申请适配器独占权；等待中的请求被取消时从队列摘除并抛 CANCELLED，返回幂等的释放函数。 */
  const acquireLock = (signal?: AbortSignal): Promise<() => void> => {
    if (isAborted(signal)) return Promise.reject(new DbError('CANCELLED', '操作已取消'))
    if (!lockHeld) {
      lockHeld = true
      return Promise.resolve(makeReleaser())
    }
    return new Promise<() => void>((resolve, reject) => {
      let onAbort: (() => void) | undefined
      const waiter: LockWaiter = {
        grant: () => {
          cleanup()
          resolve(makeReleaser())
        },
        fail: (error: unknown) => {
          cleanup()
          reject(error)
        },
      }
      function cleanup(): void {
        const index = lockWaiters.indexOf(waiter)
        if (index >= 0) lockWaiters.splice(index, 1)
        if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
      }
      if (signal !== undefined) {
        onAbort = (): void => {
          waiter.fail(new DbError('CANCELLED', '操作已取消'))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      lockWaiters.push(waiter)
    })
  }

  /** 创建 worker（测试可注入假实现）。 */
  const spawnWorker = (): SqliteWorkerLike =>
    deps.createSqliteWorker === undefined
      ? createNodeSqliteWorker()
      : deps.createSqliteWorker({ file, readOnly })

  /** 终止并丢弃 worker 实例；传 `target` 时只丢弃调用方手里的那个。 */
  const dropWorker = async (target?: SqliteWorkerLike): Promise<void> => {
    const instance = target ?? worker
    if (instance === null || instance === undefined) return
    if (worker === instance) worker = null
    try {
      await instance.terminate()
    } catch {
      // 关闭失败不改变插件卸载结果。
    }
  }

  /** 懒启动：第一次请求时创建 worker 并打开数据库文件。 */
  const openWorker = async (): Promise<SqliteWorkerLike> => {
    if (closed) throw new DbError('CONNECTION_FAILED', '连接已关闭')
    if (file === '') throw new DbError('INVALID_INPUT', 'SQLite 连接缺少数据库文件路径', { field: 'host' })
    if (worker !== null) return worker
    if (opening === null) {
      opening = (async () => {
        let created: SqliteWorkerLike
        try {
          created = spawnWorker()
        } catch (error) {
          throw new DbError('DRIVER_UNAVAILABLE', '无法启动 SQLite worker 线程：请确认插件文件完整', {
            detail: error instanceof Error ? error.message : String(error),
          })
        }
        try {
          await created.request({ op: 'open', file, readOnly }, CONNECT_TIMEOUT_MS)
        } catch (error) {
          await dropWorker(created)
          throw missingFileError(error, file) ?? toDbError(error)
        }
        // 线程自己退出 / 崩溃时清掉缓存：下次请求会重建，不会一直用一个死实例。
        created.onLost?.(() => {
          if (worker === created) worker = null
        })
        worker = created
        return created
      })()
    }
    try {
      return await opening
    } finally {
      opening = null
    }
  }

  /** 用指定实例发一条 worker 请求；实例失效（超时 / 崩溃）时丢弃该实例。 */
  const sendRequest = async (
    active: SqliteWorkerLike,
    message: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> => {
    try {
      return await active.request(message, timeoutMs)
    } catch (error) {
      // 不等待线程真正退出：卡在原生 sqlite3_step 里的线程可能过很久才被回收，
      // 超时应当立刻把错误交给调用方，回收在后台完成。
      if (error instanceof Error && lostWorkers.has(error)) void dropWorker(active)
      throw toDbError(error)
    }
  }

  /** 执行一条只读查询，返回列与行。 */
  const readRows = async (
    sql: string,
    params: unknown[],
    maxRows: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<SqliteRowsPayload> => {
    const release = await acquireLock(signal)
    try {
      return await withAbort(signal, async (active) => {
        const raw = await sendRequest(active, { op: 'statement', sql, params, maxRows }, timeoutMs)
        return readRowsPayload(raw) ?? { kind: 'rows', columns: [], rows: [], truncated: false }
      })
    } finally {
      release()
    }
  }

  /** 包一次可取消的操作：中止时只终止这次操作持有的实例并抛 CANCELLED。 */
  const withAbort = async <T>(
    signal: AbortSignal | undefined,
    task: (active: SqliteWorkerLike) => Promise<T>,
  ): Promise<T> => {
    if (isAborted(signal)) throw new DbError('CANCELLED', '操作已取消')
    const active = await openWorker()
    if (isAborted(signal)) {
      await dropWorker(active)
      throw new DbError('CANCELLED', '操作已取消')
    }
    const onAbort = (): void => {
      void dropWorker(active)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const value = await task(active)
      if (isAborted(signal)) throw new DbError('CANCELLED', '操作已取消')
      return value
    } catch (error) {
      if (isAborted(signal)) throw new DbError('CANCELLED', '操作已取消')
      throw error
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /** 按顺序执行多条语句，返回每条的结果。 */
  const runStatements = async (options: RunStatementsOptions): Promise<StatementResult[]> => {
    const maxRows = Math.max(0, Math.trunc(options.maxRows))
    const results: StatementResult[] = []
    /** 本次请求是否要求数据库级只读（读路径必须传）。 */
    const requestReadOnly = options.readOnly === true
    /** 只读请求也包一层事务（与 MySQL / PG 一致），但用延迟事务避免抢写锁。 */
    const transactional = options.useTransaction || requestReadOnly
    let failed = false
    let broken = false
    let inTransaction = false
    /** 是否已把可写连接切到 `PRAGMA query_only`（只读兜底）。 */
    let queryOnlySet = false
    /**
     * 影响行数上限：事务内按 worker 回报的 `changes` 累计，超限立即 ROLLBACK 并抛
     * `MULTI_ROW_AFFECTED`；事务外无法回滚，且 SQLite 没有可靠的「执行前估算」手段
     * （`EXPLAIN` 只给虚拟机指令、不给行数），因此只放行字面量行数可静态确定的
     * `INSERT / REPLACE … VALUES`，其余写语句 fail-closed 拒绝。
     */
    const affectedLimit = options.maxAffectedRows
    let affectedTotal = 0
    /**
     * 本次脚本是否可能出现连接级会话状态（ATTACH / PRAGMA / TEMP 对象 / 显式事务控制 / DDL）。
     * 即使语句执行失败也不能假设状态没留下：ATTACH 别名不受 ROLLBACK 影响，PRAGMA 可能已生效。
     */
    const sessionStateRisk = options.statements.some(statement => mayTouchSessionState(statement.sql))
    // 事务期间独占适配器：别的请求（读或写）不会插进 BEGIN…COMMIT 之间。
    const release = await acquireLock(options.signal)
    try {
      if (isAborted(options.signal)) throw new DbError('CANCELLED', '操作已取消')
      const active = await openWorker()
      const onAbort = (): void => {
        void dropWorker(active)
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      try {
        if (requestReadOnly && !readOnly) {
          // 连接以可写模式打开（allowWrites=true）：只读请求再加上数据库级兜底，
          // 即使文本分类器漏判，SQLite 也会以 SQLITE_READONLY 拒绝写入。
          await sendRequest(active, { op: 'queryOnly', value: true }, options.timeoutMs)
          queryOnlySet = true
        }
        if (transactional) {
          // 写请求用 BEGIN IMMEDIATE 提前暴露锁冲突；只读请求用延迟 BEGIN，不阻塞外部写入。
          await sendRequest(active, { op: 'begin', readOnly: requestReadOnly }, options.timeoutMs)
          inTransaction = true
        }
        if (affectedLimit !== undefined && !transactional) {
          // 事务外无法回滚：只有字面量行数可静态确定的 INSERT / REPLACE … VALUES 能安全执行，
          // 形状无法估算的写语句一律 fail-closed（执行前拒绝，库内不留变更）。
          let estimatedTotal = 0
          for (const statement of options.statements) {
            if (!appearsToAffectRows(statement.sql)) continue
            const estimate = literalInsertRowCount(statement.sql)
            if (estimate === undefined) {
              throw multiRowAffectedError(
                'SQLite 无法在执行前估算写语句的影响行数，事务外又无法回滚：已拒绝执行，未修改数据。',
                {
                  hint: 'SQLite 没有可靠的执行前行数估算手段（EXPLAIN 只给虚拟机指令）：'
                    + '事务外只放行「INSERT / REPLACE … VALUES」这类字面量行数可数的写语句。'
                    + '需要影响行数上限时请改用事务执行（useTransaction:true，默认值），'
                    + '超限会在事务内回滚；或把改写拆小后分批执行。',
                  detail: `maxAffectedRows=${affectedLimit}`,
                },
              )
            }
            estimatedTotal += estimate
            if (estimatedTotal > affectedLimit) {
              throw multiRowAffectedError(
                `预估将影响约 ${estimatedTotal} 行，超过单次上限 ${affectedLimit} 行：已在执行前拒绝，库内没有留下本次变更。`,
                {
                  hint: '该错误码有两种语义：影响行数超过单次上限（缩小 WHERE 范围、拆分执行，'
                    + '或改用事务以便超限时回滚）；主键定位不唯一命中多行（修正 key）。这里属于前者。',
                  detail: `estimatedAffectedRows=${estimatedTotal}, maxAffectedRows=${affectedLimit}`,
                },
              )
            }
          }
        }
        for (let index = 0; index < options.statements.length; index += 1) {
          if (isAborted(options.signal)) {
            failed = true
            broken = true
            break
          }
          const statement = options.statements[index]
          const started = now()
          try {
            const raw = await sendRequest(
              active,
              { op: 'statement', sql: statement.sql, params: statement.params ?? [], maxRows },
              options.timeoutMs,
            )
            const result = statementResultOf(index, raw, now() - started, maxRows)
            results.push(result)
            affectedTotal += result.affectedRows ?? 0
          } catch (error) {
            const wrapped = toDbError(error)
            results.push({
              index,
              ok: false,
              error: { code: wrapped.code, message: wrapped.message },
              durationMs: Math.max(0, Math.round(now() - started)),
            })
            // 与 PostgreSQL 一致：事务里任一条失败就整体回滚，除非显式要求跳过失败继续。
            failed = true
            // worker 已不可用（超时 / 崩溃 / 取消）：事务随连接一起消失，不再补发回滚。
            if (wrapped.code === 'TIMEOUT' || wrapped.code === 'CANCELLED' || lostWorkers.has(wrapped)) broken = true
            if (options.stopOnError || broken) break
          }
          if (transactional && affectedLimit !== undefined && affectedTotal > affectedLimit) {
            // 事务内已执行、尚未提交：回滚后抛错，库内不留下本次变更。
            failed = true
            let rolledBack = true
            try {
              await sendRequest(active, { op: 'rollback' }, options.timeoutMs)
              inTransaction = false
            } catch {
              rolledBack = false
              broken = true
              await dropWorker(active)
            }
            throw multiRowAffectedError(
              rolledBack
                ? `本次操作累计影响 ${affectedTotal} 行，超过单次上限 ${affectedLimit} 行：已在事务内回滚，库内没有留下本次变更。`
                : `本次操作累计影响 ${affectedTotal} 行，超过单次上限 ${affectedLimit} 行；回滚失败、连接已丢弃，请复核库内数据。`,
              {
                hint: '该错误码有两种语义：影响行数超过单次上限（缩小 WHERE 范围、拆分执行，或分批提交）；'
                  + '主键定位不唯一命中多行（修正 key）。这里属于前者。',
                ...(rolledBack ? {} : { detail: `affectedRows=${affectedTotal}, maxAffectedRows=${affectedLimit}` }),
              },
            )
          }
          if (!transactional && affectedLimit !== undefined && affectedTotal > affectedLimit) {
            throw multiRowAffectedError(
              `本次操作累计影响 ${affectedTotal} 行，超过单次上限 ${affectedLimit} 行：语句已在事务外执行并提交，无法回滚，请复核库内数据。`,
              {
                hint: '该错误码有两种语义：影响行数超过单次上限（下次改用事务执行，超限即可回滚）；'
                  + '主键定位不唯一命中多行（修正 key）。这里属于前者，且本次变更已经落库。',
                detail: `affectedRows=${affectedTotal}, maxAffectedRows=${affectedLimit}, irreversible=true`,
              },
            )
          }
        }
        if (inTransaction && !broken) {
          try {
            await sendRequest(active, { op: failed ? 'rollback' : 'commit' }, options.timeoutMs)
            inTransaction = false
          } catch (error) {
            // COMMIT / ROLLBACK 失败时 SQLite 不会自动结束事务：连接状态未知，绝不能继续复用。
            // 丢弃 worker（关闭数据库连接 = 由 SQLite 回滚未提交事务），并明确上报。
            broken = true
            const wrapped = toDbError(error)
            await dropWorker(active)
            throw new DbError(
              'TRANSACTION_STATE_UNKNOWN',
              '事务提交或回滚失败，已丢弃该 SQLite 连接（事务是否生效未知）',
              {
                hint: '请重新读取数据确认写入结果后再决定是否重试，不要假设本次写入已成功或已回滚。',
                detail: wrapped.message,
              },
            )
          }
        }
      } finally {
        options.signal?.removeEventListener('abort', onAbort)
        // 只读兜底必须复位，否则后续写入会被静默拒绝；复位失败就丢弃 worker（新连接默认关闭）。
        if (queryOnlySet && !broken) {
          try {
            await sendRequest(active, { op: 'queryOnly', value: false }, options.timeoutMs)
          } catch {
            broken = true
          }
        }
        // 两类情况连接都不能继续复用：
        // - broken：worker 失效或事务状态未知（例如错误消息含 timeout 被映射成 TIMEOUT、但
        //   worker 其实还活着），连接里可能留着未提交事务或 query_only=ON；
        // - sessionStateRisk：本次脚本可能出现 ATTACH 别名、PRAGMA 开关、TEMP 对象或未结束的
        //   事务。SQLite 没有 DISCARD ALL，彻底复位只能关闭连接（连同别名 / TEMP 对象 / 事务一起消失）。
        if (broken || sessionStateRisk) await dropWorker(active)
      }
      if (isAborted(options.signal)) throw new DbError('CANCELLED', '操作已取消')
      return results
    } catch (error) {
      if (isAborted(options.signal)) throw new DbError('CANCELLED', '操作已取消')
      throw toDbError(error)
    } finally {
      release()
    }
  }

  return {
    type: 'sqlite',

    async test(signal?: AbortSignal): Promise<TestResult> {
      const started = now()
      const result = await readRows('SELECT sqlite_version() AS version', [], 1, CONNECT_TIMEOUT_MS, signal)
      return {
        serverVersion: String(result.rows[0]?.[0] ?? ''),
        latencyMs: now() - started,
        database: 'main',
      }
    },

    async listDatabases(): Promise<DatabaseInfo[]> {
      // PRAGMA database_list 的列是 seq / name / file，name 在第 2 列。
      const result = await readRows('PRAGMA database_list', [], METADATA_MAX_ROWS, METADATA_TIMEOUT_MS)
      const nameIndex = locateColumn(result.columns, 'name', 1)
      const databases: DatabaseInfo[] = []
      for (const row of result.rows) {
        const name = String(cellAt(row, nameIndex) ?? '')
        if (name !== '') databases.push({ name })
      }
      return databases.length === 0 ? [{ name: 'main' }] : databases
    },

    async listSchemas(): Promise<SchemaInfo[]> {
      return [{ name: 'main' }]
    },

    async listTables(options: ListTablesOptions): Promise<TableInfo[]> {
      const result = await readRows(
        "SELECT name, type FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
        [],
        METADATA_MAX_ROWS,
        METADATA_TIMEOUT_MS,
      )
      const nameIndex = locateColumn(result.columns, 'name', 0)
      const typeIndex = locateColumn(result.columns, 'type', 1)
      const like = typeof options.like === 'string' ? options.like.trim() : ''
      const matches = like === '' ? undefined : createLikeMatcher(like)
      const tables: TableInfo[] = []
      for (const row of result.rows) {
        const name = String(cellAt(row, nameIndex) ?? '')
        if (name === '') continue
        if (matches !== undefined && !matches(name)) continue
        const kind = String(cellAt(row, typeIndex) ?? '').toLowerCase() === 'view' ? 'view' : 'table'
        tables.push({ name, kind })
      }
      return tables
    },

    async describe(options: DescribeOptions): Promise<TableDescription> {
      const table = quoteIdentifier(options.table, 'sqlite')

      // 列：PRAGMA table_xinfo 给出 cid / name / type / notnull / dflt_value / pk / hidden。
      const columnRows = await readRows(`PRAGMA table_xinfo(${table})`, [], METADATA_MAX_ROWS, METADATA_TIMEOUT_MS)
      const columnIndex = {
        cid: locateColumn(columnRows.columns, 'cid', 0),
        name: locateColumn(columnRows.columns, 'name', 1),
        type: locateColumn(columnRows.columns, 'type', 2),
        notnull: locateColumn(columnRows.columns, 'notnull', 3),
        defaultValue: locateColumn(columnRows.columns, 'dflt_value', 4),
        pk: locateColumn(columnRows.columns, 'pk', 5),
        hidden: locateColumn(columnRows.columns, 'hidden', 6),
      }
      const columns: ColumnInfo[] = []
      for (const row of columnRows.rows) {
        const hidden = numberOf(cellAt(row, columnIndex.hidden), 0)
        // hidden = 1 是虚拟表的隐藏列（如 FTS 内部列），不对外展示。
        if (hidden === 1) continue
        const name = String(cellAt(row, columnIndex.name) ?? '')
        if (name === '') continue
        const pk = numberOf(cellAt(row, columnIndex.pk), 0)
        let extra: string | undefined
        if (hidden === 2) extra = 'generated virtual'
        else if (hidden === 3) extra = 'generated stored'
        columns.push({
          name,
          dataType: String(cellAt(row, columnIndex.type) ?? ''),
          nullable: numberOf(cellAt(row, columnIndex.notnull), 0) === 0,
          defaultValue: defaultValueOf(cellAt(row, columnIndex.defaultValue)),
          key: pk > 0 ? 'PK' : null,
          ...(extra === undefined ? {} : { extra }),
          position: numberOf(cellAt(row, columnIndex.cid), columns.length),
        })
      }

      // 索引：index_list 给出 seq / name / unique / origin / partial，列顺序再查 index_info。
      const indexRows = await readRows(`PRAGMA index_list(${table})`, [], METADATA_MAX_ROWS, METADATA_TIMEOUT_MS)
      const indexIndex = {
        name: locateColumn(indexRows.columns, 'name', 1),
        unique: locateColumn(indexRows.columns, 'unique', 2),
        origin: locateColumn(indexRows.columns, 'origin', 3),
      }
      const indexes: IndexInfo[] = []
      for (const row of indexRows.rows) {
        const name = String(cellAt(row, indexIndex.name) ?? '')
        if (name === '') continue
        const infoRows = await readRows(
          `PRAGMA index_info(${quoteIdentifier(name, 'sqlite')})`,
          [],
          METADATA_MAX_ROWS,
          METADATA_TIMEOUT_MS,
        )
        const infoName = locateColumn(infoRows.columns, 'name', 2)
        const indexColumns: string[] = []
        for (const infoRow of infoRows.rows) {
          const column = String(cellAt(infoRow, infoName) ?? '')
          if (column !== '') indexColumns.push(column)
        }
        indexes.push({
          name,
          unique: numberOf(cellAt(row, indexIndex.unique), 0) === 1,
          primary: String(cellAt(row, indexIndex.origin) ?? '') === 'pk',
          columns: indexColumns,
        })
      }

      // 外键：foreign_key_list 给出 id / seq / table / from / to / ...，同一 id 的多行合成为一个外键。
      const foreignRows = await readRows(`PRAGMA foreign_key_list(${table})`, [], METADATA_MAX_ROWS, METADATA_TIMEOUT_MS)
      const foreignIndex = {
        id: locateColumn(foreignRows.columns, 'id', 0),
        table: locateColumn(foreignRows.columns, 'table', 2),
        from: locateColumn(foreignRows.columns, 'from', 3),
        to: locateColumn(foreignRows.columns, 'to', 4),
      }
      const foreignKeys = new Map<number, ForeignKeyInfo>()
      for (const row of foreignRows.rows) {
        const id = numberOf(cellAt(row, foreignIndex.id), -1)
        if (id < 0) continue
        const entry = foreignKeys.get(id) ?? {
          name: `fk_${String(id)}`,
          columns: [],
          refTable: String(cellAt(row, foreignIndex.table) ?? ''),
          refColumns: [],
        }
        entry.columns.push(String(cellAt(row, foreignIndex.from) ?? ''))
        entry.refColumns.push(String(cellAt(row, foreignIndex.to) ?? ''))
        foreignKeys.set(id, entry)
      }

      // 选项：SQLite 只有 AUTOINCREMENT 能从建表语句里可靠识别。
      const ddlRows = await readRows(
        "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        [options.table],
        1,
        METADATA_TIMEOUT_MS,
      )
      const tableOptions: Record<string, unknown> = {}
      const ddl = ddlRows.rows[0]?.[0]
      if (typeof ddl === 'string' && /\bAUTOINCREMENT\b/i.test(ddl)) tableOptions.autoincrement = true

      return {
        columns,
        indexes,
        foreignKeys: [...foreignKeys.values()],
        options: tableOptions,
      }
    },

    runStatements,

    async close(): Promise<void> {
      closed = true
      if (opening !== null) {
        try {
          await opening
        } catch {
          // 打开失败时实例已在 openWorker 里清理。
        }
      }
      await dropWorker()
    },
  }
}
