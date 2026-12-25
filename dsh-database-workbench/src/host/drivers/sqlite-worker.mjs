/**
 * SQLite worker：把同步的 `node:sqlite` 调用放到独立线程执行，避免阻塞 host 主线程。
 *
 * 协议：主线程发 `{ id, op, ... }`，本线程回 `{ id, ok: true, result }`，
 * 失败回 `{ id, ok: false, error: { message, code?, errcode? } }`。
 * 消息按到达顺序串行处理，因此 `begin` / `statement` / `commit` 天然保持事务顺序。
 *
 * op：
 * - `open`：`{ file, readOnly }`，关闭旧库后按 `returnArrays` 方式打开；
 * - `statement`：`{ sql, params, maxRows }`，有结果列时最多读 `maxRows + 1` 行；
 * - `exec`：`{ sql }`，执行多条语句（不返回结果）；
 * - `begin`：`{ readOnly }`，开启事务（只读请求用延迟事务，不抢写锁）；
 * - `queryOnly`：`{ value }`，开关 `PRAGMA query_only`（可写连接上的数据库级只读兜底）；
 * - `commit` / `rollback`：结束事务；
 * - `close`：关闭数据库并退出线程。
 */

import { parentPort } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'

/** 打开数据库时的忙等超时（毫秒）。 */
const BUSY_TIMEOUT_MS = 5000

/**
 * SQLite 主错误码 → 符号名。
 *
 * `node:sqlite` 抛出的 `error.code` 恒为 `ERR_SQLITE_ERROR`，真正的错误码在
 * `error.errcode`（可能是扩展码，低 8 位才是主码），这里还原成上游认识的
 * `SQLITE_CANTOPEN` / `SQLITE_NOTADB` 等符号名。
 */
const SYMBOLIC_CODE_BY_ERRCODE = {
  1: 'SQLITE_ERROR',
  5: 'SQLITE_BUSY',
  6: 'SQLITE_LOCKED',
  8: 'SQLITE_READONLY',
  11: 'SQLITE_CORRUPT',
  13: 'SQLITE_FULL',
  14: 'SQLITE_CANTOPEN',
  19: 'SQLITE_CONSTRAINT',
  20: 'SQLITE_MISMATCH',
  21: 'SQLITE_MISUSE',
  23: 'SQLITE_AUTH',
  26: 'SQLITE_NOTADB',
}

/** 当前打开的数据库；未打开时为 `null`。 */
let db = null

/** 是否为普通对象。 */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 把绑定参数转成 `node:sqlite` 接受的值。 */
function normalizeParam(value) {
  if (value === undefined) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  return value
}

/** 归一化参数数组。 */
function normalizeParams(params) {
  return Array.isArray(params) ? params.map(normalizeParam) : []
}

/** 归一化行数上限（非负整数）。 */
function normalizeMaxRows(value) {
  const rows = Math.trunc(Number(value))
  return Number.isFinite(rows) && rows > 0 ? rows : 0
}

/**
 * 归一化 readBigInts 读出的 BigInt：
 * - 安全整数范围内转回 number，保持与未开启 readBigInts 时一致的展示 / 编辑体验；
 * - 超出 ±(2^53-1) 的保留为十进制字符串，绝不让 Number 舍入改值。
 */
function normalizeReadValue(value) {
  if (typeof value !== 'bigint') return value
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : value.toString()
}

/** 取已打开的数据库。 */
function requireDb() {
  if (db === null) {
    const error = new Error('SQLite 数据库尚未打开')
    error.code = 'SQLITE_CLOSED'
    throw error
  }
  return db
}

/** 关闭当前数据库（忽略已关闭的库）。 */
function closeDb() {
  if (db === null) return
  const current = db
  db = null
  try {
    current.close()
  } catch {
    // 数据库已关闭时忽略。
  }
}

/** 还原错误的符号码：已经是 `SQLITE_*` 时原样保留，否则按 errcode 查表。 */
function symbolicCode(error) {
  const code = isRecord(error) && typeof error.code === 'string' ? error.code : ''
  if (code.startsWith('SQLITE_')) return code
  if (!isRecord(error) || typeof error.errcode !== 'number') return code
  return SYMBOLIC_CODE_BY_ERRCODE[error.errcode & 0xff] ?? code
}

/** 把异常转成可结构化克隆的错误载荷。 */
function describeError(error) {
  const payload = { message: error instanceof Error ? error.message : String(error) }
  const code = symbolicCode(error)
  if (typeof code === 'string' && code !== '') payload.code = code
  if (isRecord(error) && typeof error.errcode === 'number') payload.errcode = error.errcode
  return payload
}

/** 打开数据库文件。 */
function open(message) {
  const file = typeof message.file === 'string' ? message.file : ''
  if (file === '') {
    const error = new Error('SQLite 连接缺少数据库文件路径')
    error.code = 'SQLITE_CANTOPEN'
    throw error
  }
  closeDb()
  // 未显式声明 readOnly:false 时一律按只读打开，避免误改用户数据。
  db = new DatabaseSync(file, {
    readOnly: message.readOnly !== false,
    timeout: BUSY_TIMEOUT_MS,
    returnArrays: true,
    // 整数一律按 BigInt 读出：否则超过 2^53-1 的列会直接抛
    // 「Value is too large to be represented as a JavaScript number」。
    // 读出后再按 normalizeReadValue 归一：安全范围转 number，超出保留字符串。
    readBigInts: true,
  })
  return {}
}

/** 执行一条语句：有结果列时返回行，否则返回受影响行数。 */
function statement(message) {
  const database = requireDb()
  const sql = typeof message.sql === 'string' ? message.sql : ''
  if (sql.trim() === '') {
    const error = new Error('SQL 语句不能为空')
    error.code = 'SQLITE_ERROR'
    throw error
  }
  const params = normalizeParams(message.params)
  const maxRows = normalizeMaxRows(message.maxRows)
  const prepared = database.prepare(sql)
  const columns = prepared.columns()
  if (columns.length === 0) {
    const result = prepared.run(...params)
    return { kind: 'write', affectedRows: Number(result.changes ?? 0) }
  }
  const rows = []
  let truncated = false
  for (const row of prepared.iterate(...params)) {
    // 多读一行用于判断是否还有更多；行本身不入结果。
    if (rows.length >= maxRows) {
      truncated = true
      break
    }
    rows.push(Array.isArray(row) ? row.map(normalizeReadValue) : row)
  }
  return {
    kind: 'rows',
    columns: columns.map(column => ({ name: column.name, dataType: column.type ?? '' })),
    rows,
    truncated,
  }
}

/** 执行一段可以包含多条语句的 SQL。 */
function exec(message) {
  requireDb().exec(typeof message.sql === 'string' ? message.sql : '')
  return {}
}

/** 开启事务：写请求用 `IMMEDIATE` 先拿写锁；只读请求用延迟事务，不阻塞外部写入。 */
function begin(message) {
  requireDb().exec(message.readOnly === true ? 'BEGIN' : 'BEGIN IMMEDIATE')
  return {}
}

/** 开关 `PRAGMA query_only`：读请求即使跑在可写连接上，也由 SQLite 自己拒绝写入。 */
function queryOnly(message) {
  requireDb().exec(message.value === true ? 'PRAGMA query_only = ON' : 'PRAGMA query_only = OFF')
  return {}
}

/** 提交事务。 */
function commit() {
  requireDb().exec('COMMIT')
  return {}
}

/** 回滚事务。 */
function rollback() {
  requireDb().exec('ROLLBACK')
  return {}
}

/** 关闭数据库。 */
function close() {
  closeDb()
  return {}
}

/** 按 op 分发。 */
function dispatch(message) {
  switch (message.op) {
    case 'open':
      return open(message)
    case 'statement':
      return statement(message)
    case 'exec':
      return exec(message)
    case 'begin':
      return begin(message)
    case 'queryOnly':
      return queryOnly(message)
    case 'commit':
      return commit()
    case 'rollback':
      return rollback()
    case 'close':
      return close()
    default: {
      const error = new Error(`未知的 SQLite worker 操作：${String(message.op)}`)
      error.code = 'SQLITE_ERROR'
      throw error
    }
  }
}

if (parentPort === null) {
  process.stderr.write('sqlite-worker 必须作为 worker_threads 的 Worker 运行\n')
  process.exit(1)
}

const port = parentPort

port.on('message', message => {
  if (!isRecord(message) || typeof message.id !== 'number') return
  const { id } = message
  try {
    const result = dispatch(message)
    port.postMessage({ id, ok: true, result })
    // close 先回消息再退出，保证主线程拿得到结果。
    if (message.op === 'close') setImmediate(() => process.exit(0))
  } catch (error) {
    port.postMessage({ id, ok: false, error: describeError(error) })
  }
})
