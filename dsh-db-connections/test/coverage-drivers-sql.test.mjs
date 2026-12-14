/**
 * 覆盖补充：SQL 网络驱动（MySQL / PostgreSQL）与适配器连接池的未覆盖分支。
 *
 * 覆盖目标与重点：
 * - `src/host/drivers/mysql.ts`：列类型码映射的剩余分支、`#` 注释里的用户变量、流式读取的
 *   异常收尾（socket / `_removeFromPool` / 监听器与查询定时器抛错 / 同步抛错）、驱动与连接池
 *   创建失败、`query()` 缓冲路径的元数据映射与错误、`runStatements` 的预中止与归还异常；
 * - `src/host/drivers/postgres.ts`：多命令词法的字符串 / 标识符 / dollar-quote / 嵌套注释分支、
 *   `describe` 的索引与外键聚合、pg / pg-cursor 加载失败与重试、池创建失败与池 error 监听、
 *   查询中止、`runStatements` 的提交失败回滚与预中止；
 * - `src/host/pool.ts`：默认工厂五类适配器与不支持类型、容量淘汰、并发排队与等待超时、
 *   退役重试、空闲扫描与 dispose 清理定时器；
 * - `src/host/drivers/errors.ts`、`like.ts`、`endpoint.ts`、`ssl.ts` 的小缺口。
 *
 * 本机没有真实 MySQL / PostgreSQL：网络驱动一律用假驱动 / 假连接注入，只断言「传给驱动的参数」
 * 与「从驱动回复到结果的处理」。以下各项**未实测**（需要真实服务端）：
 * 真实 TLS 握手与 prefer 回落、`KILL QUERY` 是否真的终止服务端语句、`pg-cursor` 分批读取的
 * 网络行为、连接池在真实驱动下的排队耗时；另外 `mysql.ts` 里 `import('mysql2/promise')` 的
 * 默认加载路径（第 621 行）也未实测 —— 本机装有 mysql2，走该分支会真的去连 127.0.0.1。
 * 连接池的空闲扫描用 `node:test` 的模拟定时器覆盖。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createMysqlAdapter, columnsFromMysqlFields } from '../src/host/drivers/mysql.ts'
import { createPostgresAdapter } from '../src/host/drivers/postgres.ts'
import { createPoolManager } from '../src/host/pool.ts'
import { resolveNetworkEndpoint } from '../src/host/drivers/endpoint.ts'
import { wrapDriverError } from '../src/host/drivers/errors.ts'
import { createLikeMatcher } from '../src/host/drivers/like.ts'
import { isTlsUnsupportedError } from '../src/host/drivers/ssl.ts'
import { DbError } from '../src/host/errors.ts'
import { ADAPTER_CONCURRENCY, IDLE_ADAPTER_MS, IDLE_SWEEP_MS, MAX_ADAPTERS } from '../src/host/limits.ts'

/** 连接记录工厂。 */
function record(type, overrides = {}) {
  return {
    id: `cov_${type}_1`,
    name: `cov-${type}`,
    type,
    allowWrites: true,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  }
}

/** 一个可手动 resolve 的 promise。 */
function deferred() {
  let resolve
  const promise = new Promise(resolvePromise => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

/** 等一个 tick，让异步收尾有机会执行。 */
async function tick() {
  await new Promise(resolve => setImmediate(resolve))
}

// ===========================================================================
// MySQL：列类型码映射的剩余分支
// ===========================================================================

test('MySQL：列类型码剩余分支全部映射（DECIMAL / 数值宽度 / 时间精度 / BLOB-TEXT 变体 / 未知码）', () => {
  const columns = columnsFromMysqlFields([
    { name: 'dec', columnType: 0x00 },
    { name: 'dec_unsigned', columnType: 0x00, columnLength: 10, decimals: 0, flags: 32 | 64 },
    { name: 'small', columnType: 0x02 },
    { name: 'int', columnType: 0x03 },
    { name: 'float', columnType: 0x04 },
    { name: 'double', columnType: 0x05 },
    { name: 'null', columnType: 0x06, flags: ['NOT_NULL'] },
    { name: 'medium', columnType: 0x09 },
    { name: 'date', columnType: 0x0a },
    { name: 'newdate', columnType: 0x0e },
    { name: 'time', columnType: 0x0b, decimals: 3 },
    { name: 'time0', columnType: 0x0b },
    { name: 'datetime0', columnType: 0x0c },
    { name: 'year', columnType: 0x0d },
    { name: 'varchar0', columnType: 0x0f },
    { name: 'varbinary0', columnType: 0x0f, flags: 128 },
    { name: 'bit0', columnType: 0x10 },
    { name: 'vector', columnType: 0xf2 },
    { name: 'decimal0', columnType: 0xf6 },
    { name: 'decimal_unsigned', columnType: 0xf6, columnLength: 14, decimals: 0, flags: 32 },
    { name: 'enum', columnType: 0xf7 },
    { name: 'set', columnType: 0xf8 },
    { name: 'tinyblob', columnType: 0xf9, flags: 128 },
    { name: 'tinytext', columnType: 0xf9 },
    { name: 'mediumblob', columnType: 0xfa, flags: 128 },
    { name: 'mediumtext', columnType: 0xfa },
    { name: 'longblob', columnType: 0xfb, flags: 128 },
    { name: 'longtext', columnType: 0xfb },
    { name: 'mediumblob_len', columnType: 0xfc, columnLength: 16777215, flags: 128 },
    { name: 'longblob_len', columnType: 0xfc, columnLength: 4294967295, flags: 128 },
    { name: 'blob_len', columnType: 0xfc, columnLength: 100, flags: 128 },
    { name: 'blob0', columnType: 0xfc, flags: 128 },
    { name: 'mediumtext_len', columnType: 0xfc, columnLength: 67108860 },
    { name: 'longtext_len', columnType: 0xfc, columnLength: 4294967295 },
    { name: 'text_len', columnType: 0xfc, columnLength: 100 },
    { name: 'text0', columnType: 0xfc },
    { name: 'var_string0', columnType: 0xfd },
    { name: 'var_binary0', columnType: 0xfd, flags: 128 },
    { name: 'char_binary0', columnType: 0xfe, flags: 128 },
    { name: 'char_binary_len', columnType: 0xfe, columnLength: 8, flags: 128 },
    { name: 'char0', columnType: 0xfe },
    { name: 'geometry', columnType: 0xff },
    { name: 'unknown', columnType: 88 },
    { name: 'no_code' },
  ])
  assert.deepEqual(columns.map(column => column.dataType), [
    'DECIMAL',
    'DECIMAL unsigned zerofill',
    'SMALLINT',
    'INT',
    'FLOAT',
    'DOUBLE',
    'NULL',
    'MEDIUMINT',
    'DATE',
    'DATE',
    'TIME(3)',
    'TIME',
    'DATETIME',
    'YEAR',
    'VARCHAR',
    'VARBINARY',
    'BIT',
    'VECTOR',
    'DECIMAL',
    'DECIMAL(14) unsigned',
    'ENUM',
    'SET',
    'TINYBLOB',
    'TINYTEXT',
    'MEDIUMBLOB',
    'MEDIUMTEXT',
    'LONGBLOB',
    'LONGTEXT',
    'MEDIUMBLOB',
    'LONGBLOB',
    'BLOB(100)',
    'BLOB',
    'MEDIUMTEXT',
    'LONGTEXT',
    'TEXT(100)',
    'TEXT',
    'VARCHAR',
    'VARBINARY',
    'BINARY',
    'BINARY(8)',
    'CHAR',
    'GEOMETRY',
    '88',
    '',
  ])
  // flags 不是数字时按「没有 NOT_NULL flag」处理，即按可空。
  assert.equal(columns[6].nullable, true)
})

test('MySQL：columnsFromMysqlFields 对非数组 / 无名列 / 空 typeName 的兜底', () => {
  assert.deepEqual(columnsFromMysqlFields(undefined), [])
  assert.deepEqual(columnsFromMysqlFields(null), [])
  const [unnamed] = columnsFromMysqlFields([{ columnType: 0x03 }])
  assert.equal(unnamed.name, 'column_1')
  assert.equal(unnamed.dataType, 'INT')
  assert.equal(unnamed.nullable, true)
  const [typed] = columnsFromMysqlFields([{ name: 'v', typeName: '', columnType: 0xfd, columnLength: 480 }])
  assert.equal(typed.dataType, 'VARCHAR(120)')
})

// ===========================================================================
// MySQL：会话状态检测（`#` 注释边界）
// ===========================================================================

/** 造一个只有 promise 接口的假 mysql2 连接（无原始 stream 入口，走缓冲路径）。 */
function bufferedMysqlConnection(options = {}) {
  const calls = { promiseQuery: [], promiseExecute: [], release: 0, destroy: 0 }
  return {
    calls,
    async query(command) {
      if (typeof command === 'string') {
        calls.promiseQuery.push(command)
        const reply = options.onPromiseQuery?.(command)
        return reply === undefined ? [[], []] : await reply
      }
      calls.promiseQuery.push(command)
      const reply = options.onPromiseQueryObject?.(command)
      return reply === undefined ? [[], []] : await reply
    },
    async execute(command) {
      calls.promiseExecute.push(command)
      const reply = options.onPromiseExecute?.(command)
      return reply === undefined ? [[], []] : await reply
    },
    release() {
      if (options.releaseThrows === true) throw new Error('release failed')
      calls.release += 1
    },
    destroy() {
      calls.destroy += 1
      if (options.destroyThrows === true) throw new Error('destroy failed')
    },
  }
}

/** 假 mysql2 模块：固定返回同一个连接；createPool / end 行为可注入。 */
function mysqlModule(options = {}) {
  const pools = []
  class FakePool {
    constructor(poolOptions) {
      this.options = poolOptions
      this.ended = false
      pools.push(this)
    }

    async getConnection() {
      if (options.onGetConnection !== undefined) return await options.onGetConnection(this)
      return options.connection ?? bufferedMysqlConnection()
    }

    async end() {
      this.ended = true
      if (options.onEnd !== undefined) await options.onEnd(this)
    }
  }
  const module = {
    createPool: poolOptions => {
      if (options.onCreatePool !== undefined) {
        const created = options.onCreatePool(poolOptions)
        if (created !== undefined) return created
      }
      return new FakePool(poolOptions)
    },
  }
  return { module, pools }
}

/** 用假驱动建一个 MySQL 适配器。 */
function mysqlAdapterFor(connection, overrides = {}, moduleOptions = {}) {
  return createMysqlAdapter(record('mysql', { database: 'app', ...overrides }), {
    loadMysql: async () => mysqlModule({ connection, ...moduleOptions }).module,
  })
}

/** runStatements 的默认选项。 */
function mysqlOptions(sql, overrides = {}) {
  return {
    statements: [{ sql }],
    useTransaction: false,
    stopOnError: true,
    maxRows: 50,
    timeoutMs: 5000,
    ...overrides,
  }
}

test('MySQL（假驱动，未实测服务端）：`#` 注释里的 @ 不算会话状态，注释外的赋值算', async () => {
  const cases = [
    ['SELECT 1 # @leak := 1', 0],
    ['SELECT 1 # 注释到行尾', 0],
    ['SELECT 1 # 注释\nSET @leak := 1', 1],
    ['SELECT 1 # 注释\r\nSET @leak := 1', 1],
  ]
  for (const [sql, expectedDestroy] of cases) {
    const connection = bufferedMysqlConnection()
    const adapter = mysqlAdapterFor(connection)
    try {
      const results = await adapter.runStatements(mysqlOptions(sql))
      assert.equal(results[0].ok, true, sql)
      assert.equal(connection.calls.destroy, expectedDestroy, sql)
    } finally {
      await adapter.close()
    }
  }
})

// ===========================================================================
// MySQL：流式读取的异常收尾
// ===========================================================================

const MYSQL_FIELD = [{ name: 'n', columnType: 0x08, columnLength: 20 }]

/**
 * 造一个带原始连接（可 stream）的假 mysql2 连接，用于覆盖 `hardAbortConnection` 与
 * `tryStreamStatement` 的异常分支。
 */
function rawMysqlConnection(options = {}) {
  const calls = {
    rawQuery: [],
    rawExecute: [],
    promiseQuery: [],
    promiseExecute: [],
    release: 0,
    destroy: 0,
    removeFromPool: 0,
    sockets: 0,
    handles: [],
  }
  const active = new Set()
  const lostError = () => Object.assign(
    new Error('Connection lost: The server closed the connection.'),
    { code: 'PROTOCOL_CONNECTION_LOST' },
  )
  const failActive = error => {
    for (const stream of active) {
      if (stream.__ended === true) continue
      stream.__ended = true
      setImmediate(() => stream.emit('error', error))
    }
  }

  /** 造一次查询的命令对象与结果流。 */
  function makeHandle(command) {
    const handle = new EventEmitter()
    const stream = new EventEmitter()
    active.add(stream)
    calls.handles.push(handle)
    handle.stream = () => stream
    if (options.trackQueryTimeout === true) {
      const timer = setTimeout(() => {}, 5000)
      timer.unref?.()
      handle.queryTimeout = timer
    }
    const sql = typeof command === 'string' ? command : command?.sql
    const plan = options.plan?.(sql) ?? { fields: MYSQL_FIELD, rows: [[1]] }
    setImmediate(() => {
      if (stream.__ended === true || plan.neverEnd === true) return
      if (plan.error !== undefined) {
        stream.__ended = true
        active.delete(stream)
        stream.emit('error', plan.error)
        return
      }
      if (plan.fields !== undefined) handle.emit('fields', plan.fields)
      const rows = plan.rows ?? []
      let index = 0
      const step = () => {
        if (stream.__ended === true) return
        if (index >= rows.length) {
          stream.__ended = true
          active.delete(stream)
          stream.emit('end')
          return
        }
        stream.emit('data', rows[index])
        index += 1
        setImmediate(step)
      }
      step()
    })
    return handle
  }

  const raw = {
    threadId: options.threadId,
    on() {
      if (options.rawOnThrows === true) throw new Error('raw.on failed')
    },
    removeListener() {
      if (options.removeListenerThrows === true) throw new Error('raw.removeListener failed')
    },
    query(command) {
      calls.rawQuery.push(command)
      if (options.rawQueryThrows === true) throw new Error('raw.query failed')
      return makeHandle(command)
    },
    execute(command) {
      calls.rawExecute.push(command)
      return makeHandle(command)
    },
  }
  if (options.stream !== false) {
    raw.stream = {
      destroy() {
        calls.sockets += 1
        if (options.streamDestroyThrows === true) throw new Error('stream.destroy failed')
        failActive(lostError())
      },
    }
  }
  if (options.removeFromPoolThrows === true) {
    raw._removeFromPool = () => {
      throw new Error('_removeFromPool failed')
    }
  } else if (options.removeFromPool === true) {
    raw._removeFromPool = () => {
      calls.removeFromPool += 1
    }
  }

  const connection = {
    calls,
    connection: raw,
    async query(command) {
      if (typeof command === 'string') {
        calls.promiseQuery.push(command)
        const reply = options.onPromiseQuery?.(command)
        return reply === undefined ? [[], []] : await reply
      }
      calls.promiseQuery.push(command)
      const reply = options.onPromiseQueryObject?.(command)
      return reply === undefined ? [[], []] : await reply
    },
    async execute(command) {
      calls.promiseExecute.push(command)
      const reply = options.onPromiseExecute?.(command)
      return reply === undefined ? [[], []] : await reply
    },
    release() {
      if (options.releaseThrows === true) throw new Error('release failed')
      calls.release += 1
    },
    destroy() {
      calls.destroy += 1
      failActive(lostError())
      if (options.destroyThrows === true) throw new Error('destroy failed')
    },
  }
  return connection
}

test('MySQL（假驱动，未实测服务端）：流式读取结束后清理监听器与查询定时器，异常都被吞掉', async () => {
  const cases = [
    ['raw.on 抛错', { rawOnThrows: true }],
    ['removeListener 抛错', { removeListenerThrows: true }],
    ['查询定时器被清理', { trackQueryTimeout: true }],
  ]
  for (const [label, options] of cases) {
    const connection = rawMysqlConnection(options)
    const adapter = mysqlAdapterFor(connection)
    try {
      const results = await adapter.runStatements(mysqlOptions('SELECT 1 AS n'))
      assert.equal(results[0].ok, true, label)
      assert.equal(connection.calls.release, 1, label)
      if (options.trackQueryTimeout === true) {
        assert.equal(connection.calls.handles[0].queryTimeout, null, label)
      }
    } finally {
      await adapter.close()
    }
  }
})

test('MySQL（假驱动，未实测服务端）：原始连接同步抛错转成语句失败，连接照常归还', async () => {
  const connection = rawMysqlConnection({ rawQueryThrows: true })
  const adapter = mysqlAdapterFor(connection)
  try {
    const results = await adapter.runStatements(mysqlOptions('SELECT 1 AS n'))
    assert.equal(results[0].ok, false)
    assert.equal(typeof results[0].error.code, 'string')
    assert.equal(connection.calls.release, 1)
    assert.equal(connection.calls.destroy, 0)
  } finally {
    await adapter.close()
  }
})

/** 中止一个在途的 MySQL 语句，返回假连接以便断言收尾方式。 */
async function mysqlAbortCase(options) {
  const connection = rawMysqlConnection({
    plan: () => ({ fields: MYSQL_FIELD, rows: [], neverEnd: true }),
    ...options,
  })
  const adapter = mysqlAdapterFor(connection)
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 15)
  try {
    await assert.rejects(
      adapter.runStatements(mysqlOptions('SELECT SLEEP(30) AS s', { signal: controller.signal })),
      error => error instanceof DbError && error.code === 'CANCELLED',
    )
  } finally {
    await adapter.close()
  }
  return connection
}

test('MySQL（假驱动，未实测服务端）：中止时 _removeFromPool 成功 / 抛错都不再调 destroy', async () => {
  const removed = await mysqlAbortCase({ removeFromPool: true })
  assert.equal(removed.calls.removeFromPool, 1)
  assert.equal(removed.calls.destroy, 0)
  assert.equal(removed.calls.sockets, 1)

  const failed = await mysqlAbortCase({ removeFromPoolThrows: true })
  assert.equal(failed.calls.destroy, 0)
  assert.equal(failed.calls.sockets, 1)
})

test('MySQL（假驱动，未实测服务端）：socket 销毁失败时退回 destroy，destroy 再抛错也被吞掉', async () => {
  const socketFailed = await mysqlAbortCase({ streamDestroyThrows: true })
  assert.equal(socketFailed.calls.sockets, 1)
  assert.equal(socketFailed.calls.destroy, 1)

  const destroyFailed = await mysqlAbortCase({ stream: false, destroyThrows: true })
  assert.equal(destroyFailed.calls.destroy, 1)
  assert.equal(destroyFailed.calls.release, 0)
})

test('MySQL（假驱动，未实测服务端）：没有原始 socket 时退回 connection.destroy', async () => {
  const connection = await mysqlAbortCase({ stream: false })
  assert.equal(connection.calls.destroy, 1)
  assert.equal(connection.calls.release, 0)
})

test('MySQL（假驱动，未实测服务端）：重复触发中止回调只销毁一次连接', async () => {
  const connection = rawMysqlConnection({
    plan: () => ({ fields: MYSQL_FIELD, rows: [], neverEnd: true }),
  })
  const adapter = mysqlAdapterFor(connection)
  const listeners = []
  const signal = {
    aborted: false,
    addEventListener(type, listener) {
      assert.equal(type, 'abort')
      listeners.push(listener)
    },
    removeEventListener() {},
  }
  const pending = assert.rejects(adapter.test(signal), error => error.code === 'CANCELLED')
  await tick()
  // 驱动替身里信号只能被触发一次；这里手动触发两次，验证 destroy 的幂等守卫。
  signal.aborted = true
  for (const listener of listeners) listener()
  for (const listener of listeners) listener()
  await pending
  assert.equal(connection.calls.sockets, 1)
  assert.equal(connection.calls.destroy, 0)
  await adapter.close()
})

// ===========================================================================
// MySQL：驱动 / 连接池创建失败与 TLS 回落收尾
// ===========================================================================

test('MySQL（假驱动，未实测服务端）：loadMysql 抛错报 DRIVER_UNAVAILABLE，失败后清空缓存可重试', async () => {
  const connection = rawMysqlConnection()
  let attempts = 0
  const fake = mysqlModule({ connection })
  const adapter = createMysqlAdapter(record('mysql', { database: 'app' }), {
    loadMysql: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('no mysql2 module')
      return fake.module
    },
  })
  try {
    await assert.rejects(
      adapter.test(),
      error => error instanceof DbError
        && error.code === 'DRIVER_UNAVAILABLE'
        && error.detail.includes('no mysql2 module'),
    )
    const info = await adapter.test()
    assert.equal(info.serverVersion, '1')
  } finally {
    await adapter.close()
  }
})

test('MySQL（假驱动，未实测服务端）：createPool 抛错包装成 DbError，池缓存被清空后可重试', async () => {
  const connection = rawMysqlConnection()
  let createAttempts = 0
  const fake = mysqlModule({
    connection,
    onCreatePool: () => {
      createAttempts += 1
      if (createAttempts === 1) throw new Error('createPool failed')
      return undefined
    },
  })
  const adapter = createMysqlAdapter(record('mysql', { database: 'app' }), {
    loadMysql: async () => fake.module,
  })
  try {
    await assert.rejects(adapter.test(), error => error instanceof DbError)
    const info = await adapter.test()
    assert.equal(info.serverVersion, '1')
    assert.equal(createAttempts, 2)
  } finally {
    await adapter.close()
  }
})

test('MySQL（假驱动，未实测服务端）：TLS 回落时旧池 end 失败被吞掉，close 时池 end 失败同样被吞', async () => {
  let index = 0
  const connection = rawMysqlConnection()
  const fake = mysqlModule({
    connection,
    onGetConnection: async () => {
      index += 1
      if (index === 1) {
        const error = new Error('Server does not support secure connection')
        error.code = 'HANDSHAKE_NO_SSL_SUPPORT'
        throw error
      }
      return connection
    },
    onEnd: async () => {
      throw new Error('pool end failed')
    },
  })
  const adapter = createMysqlAdapter(record('mysql', { database: 'app', sslMode: 'prefer' }), {
    loadMysql: async () => fake.module,
  })
  try {
    const info = await adapter.test()
    assert.equal(info.serverVersion, '1')
    assert.equal(fake.pools.length, 2)
    assert.notEqual(fake.pools[0].options.ssl, undefined)
    assert.equal(fake.pools[1].options.ssl, undefined)
  } finally {
    await adapter.close()
  }
})

// ===========================================================================
// MySQL：query() 缓冲路径（元数据 / 错误 / 归还异常）
// ===========================================================================

/** 造一个只走缓冲路径的 MySQL 适配器。 */
function bufferedMysqlAdapter(options, overrides = {}) {
  const connection = bufferedMysqlConnection(options)
  return { connection, adapter: mysqlAdapterFor(connection, overrides) }
}

test('MySQL（假驱动，未实测服务端）：listDatabases / listSchemas / listTables / describe 的元数据映射', async () => {
  const { adapter } = bufferedMysqlAdapter({
    onPromiseQueryObject: command => {
      const sql = String(command.sql)
      if (sql === 'SHOW DATABASES') return [[['app'], [''], ['analytics']], [{ name: 'Database', typeName: 'VAR_STRING' }]]
      return [[], []]
    },
    onPromiseExecute: command => {
      const sql = String(command.sql)
      if (sql.includes('information_schema.COLUMNS')) {
        return [[
          ['id', 'int', 'NO', null, 'PRI', null, '主键', 1],
          ['name', 'varchar(64)', 'YES', null, '', null, '', 2],
        ], []]
      }
      if (sql.includes('information_schema.STATISTICS')) {
        return [[
          ['PRIMARY', 0, 'id'],
          ['idx_name', 1, 'name'],
          ['idx_name', 1, 'email'],
        ], []]
      }
      if (sql.includes('KEY_COLUMN_USAGE')) {
        return [[
          ['fk_owner', 'owner_id', 'users', 'id'],
          ['fk_owner', 'tenant_id', 'tenants', 'id'],
        ], []]
      }
      if (sql.includes('ENGINE')) {
        return [[['InnoDB', 'utf8mb4_general_ci', '用户表', 'BASE TABLE']], []]
      }
      if (sql.includes('information_schema.TABLES')) {
        return [[['users', 'BASE TABLE'], ['user_view', 'VIEW']], []]
      }
      return [[], []]
    },
  })
  try {
    assert.deepEqual(await adapter.listDatabases(), [{ name: 'app' }, { name: 'analytics' }])
    const tables = await adapter.listTables({ database: 'app', like: ' us% ' })
    assert.deepEqual(tables.map(table => [table.name, table.kind]), [['users', 'table'], ['user_view', 'view']])
    const description = await adapter.describe({ database: 'app', table: 'users' })
    assert.deepEqual(description.columns.map(column => column.key), ['PK', null])
    assert.equal(description.columns[0].extra, undefined)
    assert.equal(description.columns[0].comment, '主键')
    assert.equal(description.columns[1].comment, undefined)
    assert.equal(description.columns[1].position, 2)
    assert.deepEqual(description.indexes, [
      { name: 'PRIMARY', unique: true, primary: true, columns: ['id'] },
      { name: 'idx_name', unique: false, primary: false, columns: ['name', 'email'] },
    ])
    assert.deepEqual(description.foreignKeys, [
      { name: 'fk_owner', columns: ['owner_id', 'tenant_id'], refTable: 'users', refColumns: ['id', 'id'] },
    ])
    assert.deepEqual(description.options, {
      engine: 'InnoDB',
      collation: 'utf8mb4_general_ci',
      comment: '用户表',
      tableType: 'BASE TABLE',
    })
  } finally {
    await adapter.close()
  }
})

test('MySQL（假驱动，未实测服务端）：listTables 带 LIKE 时参数被 trim 并追加到 SQL', async () => {
  const executed = []
  const { adapter } = bufferedMysqlAdapter({
    onPromiseExecute: command => {
      executed.push(command)
      return [[], []]
    },
  })
  try {
    await adapter.listTables({ database: 'app', like: ' us% ' })
    assert.equal(executed[0].sql.includes('AND TABLE_NAME LIKE ?'), true)
    assert.deepEqual(executed[0].values, ['app', 'us%'])
  } finally {
    await adapter.close()
  }
})

test('MySQL（假驱动，未实测服务端）：缺少库时 listTables / describe 报 INVALID_INPUT，listSchemas 回退空', async () => {
  const connection = bufferedMysqlConnection()
  const adapter = createMysqlAdapter(record('mysql', { database: undefined }), {
    loadMysql: async () => mysqlModule({ connection }).module,
  })
  try {
    assert.deepEqual(await adapter.listSchemas(), [])
    assert.deepEqual(await adapter.listSchemas('manual_db'), [{ name: 'manual_db' }])
    await assert.rejects(
      adapter.listTables({}),
      error => error instanceof DbError && error.code === 'INVALID_INPUT',
    )
    await assert.rejects(
      adapter.describe({ table: 'users' }),
      error => error instanceof DbError && error.code === 'INVALID_INPUT',
    )
  } finally {
    await adapter.close()
  }
})

test('MySQL（假驱动，未实测服务端）：缓冲路径拿到非数组回复时按 affectedRows 兜底', async () => {
  const { adapter } = bufferedMysqlAdapter({
    onPromiseQueryObject: () => [{ affectedRows: 5 }, []],
    onPromiseExecute: () => [{ affectedRows: 2 }, []],
  })
  try {
    assert.deepEqual(await adapter.listDatabases(), [])
    assert.deepEqual(await adapter.listTables({ database: 'app' }), [])
  } finally {
    await adapter.close()
  }
})

test('MySQL（假驱动，未实测服务端）：query() 的普通错误 / 超时销毁 / 归还抛错', async () => {
  const boom = bufferedMysqlAdapter({
    onPromiseQueryObject: () => {
      throw new Error('boom')
    },
  })
  try {
    await assert.rejects(boom.adapter.listDatabases(), error => error instanceof DbError)
  } finally {
    await boom.adapter.close()
  }

  const timeout = bufferedMysqlAdapter({
    onPromiseQueryObject: () => {
      throw Object.assign(new Error('Query inactivity timeout'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' })
    },
  })
  try {
    await assert.rejects(timeout.adapter.listDatabases(), error => error.code === 'TIMEOUT')
    // 超时后连接不再可信：走 abandon 而不是还池。
    assert.equal(timeout.connection.calls.destroy, 1)
  } finally {
    await timeout.adapter.close()
  }

  const releaseFail = bufferedMysqlAdapter({
    releaseThrows: true,
    onPromiseQueryObject: () => [[['app']], []],
  })
  try {
    assert.deepEqual(await releaseFail.adapter.listDatabases(), [{ name: 'app' }])
  } finally {
    await releaseFail.adapter.close()
  }
})

// ===========================================================================
// MySQL：runStatements 的预中止、归还异常与取连接失败
// ===========================================================================

test('MySQL（假驱动，未实测服务端）：预中止信号不执行任何语句，直接 CANCELLED', async () => {
  const connection = rawMysqlConnection()
  const adapter = mysqlAdapterFor(connection)
  const controller = new AbortController()
  controller.abort()
  try {
    await assert.rejects(
      adapter.runStatements(mysqlOptions('INSERT INTO t VALUES (1)', {
        statements: [{ sql: 'INSERT INTO t VALUES (1)' }, { sql: 'INSERT INTO t VALUES (2)' }],
        signal: controller.signal,
      })),
      error => error instanceof DbError && error.code === 'CANCELLED',
    )
    assert.deepEqual(connection.calls.rawQuery, [])
    assert.deepEqual(connection.calls.rawExecute, [])
    assert.deepEqual(connection.calls.promiseExecute, [])
    assert.equal(connection.calls.release, 1)
  } finally {
    await adapter.close()
  }
})

test('MySQL（假驱动，未实测服务端）：归还连接抛错不影响语句结果', async () => {
  const connection = bufferedMysqlConnection({ releaseThrows: true })
  const adapter = mysqlAdapterFor(connection)
  try {
    const results = await adapter.runStatements(mysqlOptions('INSERT INTO t VALUES (1)'))
    assert.equal(results[0].ok, true)
  } finally {
    await adapter.close()
  }
})

test('MySQL（假驱动，未实测服务端）：取连接失败按驱动错误码抛出', async () => {
  const fake = mysqlModule({
    onGetConnection: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:3306')
    },
  })
  const adapter = createMysqlAdapter(record('mysql', { database: 'app' }), {
    loadMysql: async () => fake.module,
  })
  try {
    await assert.rejects(
      adapter.runStatements(mysqlOptions('SELECT 1 AS n')),
      error => error instanceof DbError && error.code === 'CONNECTION_FAILED',
    )
  } finally {
    await adapter.close()
  }
})

// ===========================================================================
// PostgreSQL：多命令词法的各分支
// ===========================================================================

/** 造一个 PostgreSQL 假客户端：可注入字符串命令与带参数的查询回复。 */
function pgClient(options = {}) {
  const calls = { strings: [], configs: [], releases: [], cursors: [] }
  const client = {
    calls,
    query(arg) {
      if (arg !== null && typeof arg === 'object' && typeof arg.read === 'function') {
        calls.cursors.push(arg)
        return arg
      }
      if (typeof arg === 'string') {
        calls.strings.push(arg)
        const reply = options.onString?.(arg)
        return reply === undefined ? Promise.resolve({ rows: [], rowCount: 0 }) : reply
      }
      calls.configs.push(arg)
      const reply = options.onConfig?.(arg)
      return reply === undefined ? Promise.resolve({ rows: [], rowCount: 0 }) : reply
    },
    release(destroy) {
      calls.releases.push(destroy === true)
      options.onRelease?.(destroy === true)
    },
  }
  return client
}

/** 造一个假 pg 模块；Pool 的构造 / connect / end 与 on 监听都可注入。 */
function pgModule(options = {}) {
  const pools = []
  class FakePool {
    constructor(config) {
      if (options.poolThrows?.() === true) throw new Error('invalid pool config')
      this.config = config
      this.ended = false
      this.listeners = {}
      pools.push(this)
      if (options.omitOn !== true) {
        this.on = (event, listener) => {
          this.listeners[event] = listener
        }
      }
    }

    async connect() {
      options.onConnect?.(this)
      if (options.connectThrows?.() === true) throw options.connectError ?? new Error('connect failed')
      return options.client ?? pgClient()
    }

    async end() {
      this.ended = true
      if (options.endThrows === true) throw new Error('pool end failed')
    }
  }
  return {
    module: options.defaultExport === true ? { default: { Pool: FakePool } } : { Pool: FakePool },
    pools,
  }
}

/** 造一个假 pg-cursor 类；读取批次与 close 行为可注入。 */
function pgCursorClass(options = {}) {
  return class FakeCursor {
    constructor(text, values, config) {
      this.text = text
      this.values = values
      this.config = config
      this.round = 0
      this.closed = 0
      this.fields = options.fields ?? [{ name: 'n', dataTypeID: 23 }]
      options.created?.push(this)
    }

    get _result() {
      return { fields: this.fields }
    }

    async read() {
      if (options.readError !== undefined) throw options.readError
      const batches = options.batches ?? [[[1]], []]
      const batch = batches[Math.min(this.round, batches.length - 1)]
      this.round += 1
      return batch
    }

    async close() {
      this.closed += 1
      if (options.closeError !== undefined) throw options.closeError
    }
  }
}

/** 用假驱动建一个 PostgreSQL 适配器。 */
function pgAdapterFor(module, overrides = {}, deps = {}) {
  return createPostgresAdapter(record('postgres', { database: 'app', ...overrides }), {
    loadPg: async () => module,
    ...deps,
  })
}

test('PostgreSQL（假驱动，未实测服务端）：多命令词法的字符串 / 标识符 / dollar-quote / 嵌套注释', async () => {
  const singleCommands = [
    "UPDATE t SET v = E'a\\';b'",
    "UPDATE t SET v = 'a''b; c'",
    "UPDATE t SET v = 'unterminated; still",
    'UPDATE "we;ird" SET v = 1',
    'UPDATE t SET v = "a""b;c" = 1',
    'UPDATE t SET v = $$a;b$$',
    'UPDATE t SET v = $tag$ x;y $tag$',
    'UPDATE t SET v = $tag$unterminated; still',
    'UPDATE t /* a /* b; c */ d */ SET v = 1',
    'UPDATE t SET "unterminated = 1',
    'UPDATE t SET v = $1',
    'UPDATE t SET v = $tag',
    'UPDATE t SET v = 1 -- trailing comment',
    '-- leading comment\nUPDATE t SET v = 1',
    '-- leading comment\rUPDATE t SET v = 1',
    '\n\nUPDATE t SET v = 1;',
  ]
  const client = pgClient()
  const adapter = pgAdapterFor(pgModule({ client }).module)
  try {
    for (const sql of singleCommands) {
      const results = await adapter.runStatements({
        statements: [{ sql }],
        useTransaction: false,
        stopOnError: true,
        maxRows: 10,
        timeoutMs: 5000,
      })
      assert.equal(results[0].ok, true, sql)
    }
    const smuggled = [
      'UPDATE t SET v = 1 -- x\r; UPDATE t SET v = 2',
      'UPDATE t SET v = 1; UPDATE t SET v = 2',
    ]
    for (const sql of smuggled) {
      const results = await adapter.runStatements({
        statements: [{ sql }],
        useTransaction: false,
        stopOnError: true,
        maxRows: 10,
        timeoutMs: 5000,
      })
      assert.equal(results[0].ok, false, sql)
      assert.equal(results[0].error.code, 'MULTIPLE_STATEMENTS', sql)
    }
  } finally {
    await adapter.close()
  }
})

// ===========================================================================
// PostgreSQL：describe 聚合
// ===========================================================================

test('PostgreSQL（假驱动，未实测服务端）：describe 聚合索引与外键，忽略空名并去重', async () => {
  const client = pgClient({
    onConfig: config => {
      const text = String(config.text)
      if (text.includes('AS "key"')) {
        return Promise.resolve({
          rows: [
            { name: 'id', dataType: 'integer', nullable: false, defaultValue: null, key: 'PK', comment: '主键', position: 1 },
            { name: 'nick', dataType: 'text', nullable: true, defaultValue: null, key: '', comment: '', position: '2' },
            { name: 'extra', dataType: 'text', nullable: true, defaultValue: null, key: null, comment: null, position: 'oops' },
          ],
          rowCount: 3,
        })
      }
      if (text.includes('pg_catalog.pg_index')) {
        return Promise.resolve({
          rows: [
            { name: '', unique: true, primary: false, column: 'ghost' },
            { name: 'users_pkey', unique: true, primary: true, column: 'id' },
            { name: 'users_name_idx', unique: false, primary: false, column: 'name' },
            { name: 'users_name_idx', unique: false, primary: false, column: '' },
            { name: 'users_name_idx', unique: false, primary: false, column: 'email' },
          ],
          rowCount: 5,
        })
      }
      if (text.includes('constraint_type')) {
        return Promise.resolve({
          rows: [
            { name: '', column: 'x', refTable: 'y', refColumn: 'z' },
            { name: 'fk_owner', column: 'owner_id', refTable: 'users', refColumn: 'id' },
            { name: 'fk_owner', column: 'owner_id', refTable: 'users', refColumn: 'id' },
            { name: 'fk_owner', column: '', refTable: 'users', refColumn: '' },
            { name: 'fk_owner', column: 'tenant_id', refTable: 'users', refColumn: 'tenant_id' },
          ],
          rowCount: 5,
        })
      }
      if (text.includes('information_schema.tables')) {
        return Promise.resolve({ rows: [{ tableType: 'BASE TABLE' }], rowCount: 1 })
      }
      return undefined
    },
  })
  const adapter = pgAdapterFor(pgModule({ client }).module)
  try {
    const description = await adapter.describe({ table: 'users' })
    assert.deepEqual(description.columns.map(column => column.key), ['PK', null, null])
    assert.equal(description.columns[0].comment, '主键')
    assert.equal(description.columns[1].comment, undefined)
    assert.equal(description.columns[1].position, 2)
    // 非法 position 回退到序号（第 3 列 → 3）。
    assert.equal(description.columns[2].position, 3)
    assert.deepEqual(description.indexes, [
      { name: 'users_pkey', unique: true, primary: true, columns: ['id'] },
      { name: 'users_name_idx', unique: false, primary: false, columns: ['name', 'email'] },
    ])
    assert.deepEqual(description.foreignKeys, [
      { name: 'fk_owner', columns: ['owner_id', 'tenant_id'], refTable: 'users', refColumns: ['id', 'tenant_id'] },
    ])
    assert.deepEqual(description.options, { tableType: 'BASE TABLE' })
  } finally {
    await adapter.close()
  }
})

// ===========================================================================
// PostgreSQL：驱动 / 游标加载与连接池错误
// ===========================================================================

test('PostgreSQL（假驱动，未实测服务端）：pg 模块非 Error 异常 / 缺 Pool 都报 DRIVER_UNAVAILABLE，失败后可重试', async () => {
  let attempts = 0
  const fake = pgModule({
    client: pgClient({
      onConfig: () => Promise.resolve({ rows: [{ datname: 'app' }], rowCount: 1 }),
    }),
  })
  const adapter = createPostgresAdapter(record('postgres', { database: 'app' }), {
    loadPg: async () => {
      attempts += 1
      if (attempts === 1) throw 'boom'
      if (attempts === 2) return {}
      return fake.module
    },
  })
  try {
    await assert.rejects(
      adapter.listDatabases(),
      error => error instanceof DbError
        && error.code === 'DRIVER_UNAVAILABLE'
        && error.detail === 'boom',
    )
    await assert.rejects(
      adapter.listDatabases(),
      error => error instanceof DbError
        && error.code === 'DRIVER_UNAVAILABLE'
        && error.detail.includes('Pool'),
    )
    assert.deepEqual(await adapter.listDatabases(), [{ name: 'app' }])
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：ESM 默认导出上的 Pool 也能识别', async () => {
  const client = pgClient({
    onConfig: () => Promise.resolve({ rows: [{ datname: 'app' }], rowCount: 1 }),
  })
  const adapter = pgAdapterFor(pgModule({ client, defaultExport: true }).module)
  try {
    assert.deepEqual(await adapter.listDatabases(), [{ name: 'app' }])
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：pg-cursor 加载失败报 DRIVER_UNAVAILABLE，重试成功且 close 抛错不影响结果', async () => {
  const created = []
  const cursorClass = pgCursorClass({ created, closeError: new Error('close failed') })
  const client = pgClient()
  const fake = pgModule({ client })
  let cursorAttempts = 0
  const adapter = createPostgresAdapter(record('postgres', { database: 'app' }), {
    loadPg: async () => fake.module,
    loadPgCursor: async () => {
      cursorAttempts += 1
      if (cursorAttempts === 1) return {}
      return { default: cursorClass }
    },
  })
  const readOptions = {
    statements: [{ sql: 'SELECT n FROM t' }],
    useTransaction: false,
    stopOnError: true,
    maxRows: 10,
    timeoutMs: 5000,
  }
  try {
    await assert.rejects(
      adapter.runStatements(readOptions),
      error => error instanceof DbError && error.code === 'DRIVER_UNAVAILABLE',
    )
    const results = await adapter.runStatements(readOptions)
    assert.equal(results[0].ok, true)
    assert.deepEqual(results[0].rows, [[1]])
    assert.equal(created.length, 1)
    // close 抛错被吞掉，游标仍被关闭过一次。
    assert.equal(created[0].closed, 1)
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：Pool 构造抛错包装成 DbError，池 error 监听被挂上且可触发', async () => {
  let poolAttempts = 0
  const client = pgClient({
    onConfig: () => Promise.resolve({ rows: [{ datname: 'app' }], rowCount: 1 }),
  })
  const fake = pgModule({
    client,
    poolThrows: () => {
      poolAttempts += 1
      return poolAttempts === 1
    },
  })
  const adapter = pgAdapterFor(fake.module)
  try {
    await assert.rejects(adapter.listDatabases(), error => error instanceof DbError)
    assert.deepEqual(await adapter.listDatabases(), [{ name: 'app' }])
    // 池上挂着 error 兜底监听：触发时不抛出去。
    assert.equal(typeof fake.pools[0].listeners.error, 'function')
    fake.pools[0].listeners.error(new Error('idle client error'))
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：池没有 on() 时跳过 error 监听', async () => {
  const client = pgClient({
    onConfig: () => Promise.resolve({ rows: [{ datname: 'app' }], rowCount: 1 }),
  })
  const fake = pgModule({ client, omitOn: true })
  const adapter = pgAdapterFor(fake.module)
  try {
    assert.deepEqual(await adapter.listDatabases(), [{ name: 'app' }])
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：close 时池 end 抛错被吞掉', async () => {
  const client = pgClient({
    onConfig: () => Promise.resolve({ rows: [{ datname: 'app' }], rowCount: 1 }),
  })
  const adapter = pgAdapterFor(pgModule({ client, endThrows: true }).module)
  await adapter.listDatabases()
  await adapter.close()
})

// ===========================================================================
// PostgreSQL：查询中止与 runStatements 的事务异常
// ===========================================================================

test('PostgreSQL（假驱动，未实测服务端）：查询中止时销毁连接并抛 CANCELLED', async () => {
  let rejectPending
  const calls = { strings: [], configs: [], releases: [] }
  const client = {
    calls,
    query(arg) {
      if (typeof arg === 'string') {
        calls.strings.push(arg)
        return Promise.resolve({ rows: [], rowCount: 0 })
      }
      calls.configs.push(arg)
      return new Promise((resolve, reject) => {
        rejectPending = reject
      })
    },
    release(destroy) {
      calls.releases.push(destroy === true)
      if (destroy === true && rejectPending !== undefined) rejectPending(new Error('connection destroyed'))
    },
  }
  const adapter = pgAdapterFor(pgModule({ client }).module)
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 15)
  try {
    await assert.rejects(
      adapter.test(controller.signal),
      error => error instanceof DbError && error.code === 'CANCELLED',
    )
    // 中止时用 release(true) 销毁连接；finally 的归还幂等，不会重复释放。
    assert.deepEqual(calls.releases, [true])
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：runStatements 中止后销毁连接、不再 DISCARD', async () => {
  const calls = { strings: [], configs: [], releases: [] }
  let rejectStatement
  const client = {
    calls,
    query(arg) {
      if (typeof arg === 'string') {
        calls.strings.push(arg)
        if (arg.startsWith('SET statement_timeout')) {
          return new Promise((resolve, reject) => {
            rejectStatement = reject
          })
        }
        return Promise.resolve({ rows: [], rowCount: 0 })
      }
      calls.configs.push(arg)
      return Promise.resolve({ rows: [], rowCount: 1 })
    },
    release(destroy) {
      calls.releases.push(destroy === true)
      if (destroy === true && rejectStatement !== undefined) rejectStatement(new Error('connection destroyed'))
    },
  }
  const adapter = pgAdapterFor(pgModule({ client }).module)
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 15)
  try {
    await assert.rejects(
      adapter.runStatements({
        statements: [{ sql: 'UPDATE t SET v = 1' }],
        useTransaction: false,
        stopOnError: true,
        maxRows: 10,
        timeoutMs: 5000,
        signal: controller.signal,
      }),
      error => error instanceof DbError && error.code === 'CANCELLED',
    )
    assert.equal(calls.strings.includes('DISCARD ALL'), false)
    assert.deepEqual(calls.releases, [true])
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：事务内预中止回滚后抛 CANCELLED，语句不执行', async () => {
  const calls = { strings: [], configs: [] }
  const controller = new AbortController()
  const client = {
    calls,
    query(arg) {
      if (typeof arg === 'string') {
        calls.strings.push(arg)
        if (arg === 'BEGIN') controller.abort()
        return Promise.resolve({ rows: [], rowCount: 0 })
      }
      calls.configs.push(arg)
      return Promise.resolve({ rows: [], rowCount: 1 })
    },
    release() {},
  }
  const adapter = pgAdapterFor(pgModule({ client }).module)
  try {
    await assert.rejects(
      adapter.runStatements({
        statements: [{ sql: 'UPDATE t SET v = 1' }],
        useTransaction: true,
        stopOnError: true,
        maxRows: 10,
        timeoutMs: 5000,
        signal: controller.signal,
      }),
      error => error instanceof DbError && error.code === 'CANCELLED',
    )
    assert.equal(calls.strings.includes('BEGIN'), true)
    assert.equal(calls.strings.includes('ROLLBACK'), true)
    assert.equal(calls.configs.length, 0)
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：COMMIT 失败回滚后抛错，回滚也失败仍保留原错误', async () => {
  for (const rollbackThrows of [false, true]) {
    const calls = { strings: [], configs: [] }
    const client = {
      calls,
      query(arg) {
        if (typeof arg === 'string') {
          calls.strings.push(arg)
          if (arg === 'COMMIT') return Promise.reject(new Error('commit failed'))
          if (arg === 'ROLLBACK' && rollbackThrows) return Promise.reject(new Error('rollback failed'))
          return Promise.resolve({ rows: [], rowCount: 0 })
        }
        calls.configs.push(arg)
        return Promise.resolve({ rows: [], rowCount: 1 })
      },
      release() {},
    }
    const adapter = pgAdapterFor(pgModule({ client }).module)
    try {
      await assert.rejects(
        adapter.runStatements({
          statements: [{ sql: 'UPDATE t SET v = 1' }],
          useTransaction: true,
          stopOnError: true,
          maxRows: 10,
          timeoutMs: 5000,
        }),
        error => error instanceof DbError && error.code === 'QUERY_FAILED',
      )
      assert.equal(calls.strings.includes('ROLLBACK'), true)
    } finally {
      await adapter.close()
    }
  }
})

// ===========================================================================
// PostgreSQL：test / listSchemas / listTables 元数据路径
// ===========================================================================

test('PostgreSQL（假驱动，未实测服务端）：test / listSchemas / listTables 的元数据路径与默认库', async () => {
  const client = pgClient({
    onConfig: config => {
      const text = String(config.text)
      if (text.includes('version()')) {
        return Promise.resolve({ rows: [{ version: 'PostgreSQL 16.2' }], rowCount: 1 })
      }
      if (text.includes('pg_namespace')) {
        return Promise.resolve({
          rows: [{ nspname: 'public' }, { nspname: '' }, { nspname: 'analytics' }],
          rowCount: 3,
        })
      }
      if (text.includes('information_schema.tables')) {
        return Promise.resolve({
          rows: [
            { table_name: 'users', table_type: 'BASE TABLE' },
            { table_name: 'v_users', table_type: 'VIEW' },
          ],
          rowCount: 2,
        })
      }
      return undefined
    },
  })
  const adapter = pgAdapterFor(pgModule({ client }).module, { database: undefined, schema: 'analytics' })
  try {
    const info = await adapter.test()
    assert.equal(info.serverVersion, 'PostgreSQL 16.2')
    // 连接没填库时 PostgreSQL 仍要求一个库名，默认 postgres。
    assert.equal(info.database, 'postgres')
    assert.deepEqual(await adapter.listSchemas(), [{ name: 'public' }, { name: 'analytics' }])
    const tables = await adapter.listTables({ like: ' us% ' })
    assert.deepEqual(tables.map(table => [table.name, table.kind]), [['users', 'table'], ['v_users', 'view']])
    assert.equal(tables[0].schema, 'analytics')
    assert.equal(tables[0].database, 'postgres')
    const tableConfig = client.calls.configs.find(config => String(config.text).includes('information_schema.tables'))
    assert.deepEqual(tableConfig.values, ['postgres', 'analytics', 'us%'])
    assert.equal(String(tableConfig.text).includes('table_name LIKE $3'), true)
  } finally {
    await adapter.close()
  }
})

// ===========================================================================
// 连接池：默认工厂、容量淘汰、并发排队、退役重试、空闲扫描
// ===========================================================================

/** 造一个池任务用的最小适配器。 */
function poolAdapter(log, label, options = {}) {
  return {
    type: 'sqlite',
    async close() {
      log.push(label)
      if (options.closeThrows === true) throw new Error('close failed')
    },
  }
}

test('连接池：默认工厂按类型创建五类适配器，不支持的类型报 UNSUPPORTED_OPERATION', async () => {
  const pool = createPoolManager()
  try {
    for (const type of ['mysql', 'postgres', 'sqlite', 'mongodb', 'redis']) {
      const connection = record(type, { id: `cov_default_${type}`, host: '/private/tmp/cov-pool-unused.db' })
      const created = await pool.run(connection, async adapter => adapter.type)
      assert.equal(created, type)
    }
    assert.equal(pool.size(), 5)
    await assert.rejects(
      pool.run(record('mysql', { id: 'cov_default_unknown', type: 'unknown' }), async () => 'never'),
      error => error instanceof DbError && error.code === 'UNSUPPORTED_OPERATION',
    )
  } finally {
    await pool.dispose()
  }
})

test('连接池：超过容量上限时按最久未使用淘汰，在途适配器等归零再关闭', async () => {
  const closed = []
  let sequence = 0
  const pool = createPoolManager({
    createAdapter: () => {
      sequence += 1
      return poolAdapter(closed, sequence)
    },
  })
  const connections = Array.from({ length: MAX_ADAPTERS + 1 }, (_, index) => (
    record('sqlite', { id: `cov_cap_${index}`, host: `/private/tmp/cov-cap-${index}.db` })
  ))
  try {
    for (const connection of connections) {
      assert.equal(await pool.run(connection, async () => 'ok'), 'ok')
    }
    await tick()
    assert.equal(pool.size(), MAX_ADAPTERS)
    // 最早的适配器被淘汰并关闭，其余保留。
    assert.deepEqual(closed, [1])
    assert.equal(sequence, MAX_ADAPTERS + 1)
  } finally {
    await pool.dispose()
  }
})

test('连接池：适配器 close 抛错不影响池状态', async () => {
  const closed = []
  const pool = createPoolManager({
    createAdapter: () => poolAdapter(closed, 1, { closeThrows: true }),
  })
  const connection = record('sqlite', { id: 'cov_close_throw', host: '/private/tmp/cov-close.db' })
  try {
    await pool.run(connection, async () => 'ok')
    await pool.dispose()
    assert.deepEqual(closed, [1])
    assert.equal(pool.size(), 0)
  } finally {
    await pool.dispose()
  }
})

test('连接池：同一适配器超过并发上限时排队，释放槽位后按 FIFO 唤醒', async () => {
  const pool = createPoolManager({ createAdapter: () => poolAdapter([], 'x') })
  const connection = record('sqlite', { id: 'cov_queue', host: '/private/tmp/cov-queue.db' })
  const order = []
  const gates = []
  const tasks = []
  try {
    for (let index = 0; index < ADAPTER_CONCURRENCY; index += 1) {
      const gate = deferred()
      gates.push(gate)
      tasks.push(pool.run(connection, async () => {
        order.push(`run-${index}`)
        await gate.promise
        order.push(`done-${index}`)
        return index
      }))
    }
    await tick()
    assert.equal(order.filter(item => item.startsWith('run-')).length, ADAPTER_CONCURRENCY)
    const queued = deferred()
    const ninth = pool.run(connection, async () => {
      order.push('run-queued')
      queued.resolve()
      return 'queued'
    })
    await tick()
    assert.equal(order.includes('run-queued'), false)
    gates[0].resolve()
    assert.equal(await ninth, 'queued')
    await queued.promise
    assert.equal(order.includes('run-queued'), true)
    for (const gate of gates.slice(1)) gate.resolve()
    await Promise.all(tasks)
  } finally {
    await pool.dispose()
  }
})

test('连接池：排队等待超时返回 BUSY，不执行任务', async () => {
  const pool = createPoolManager({ createAdapter: () => poolAdapter([], 'x') })
  const connection = record('sqlite', { id: 'cov_busy', host: '/private/tmp/cov-busy.db' })
  const gates = []
  const tasks = []
  try {
    for (let index = 0; index < ADAPTER_CONCURRENCY; index += 1) {
      const gate = deferred()
      gates.push(gate)
      tasks.push(pool.run(connection, async () => {
        await gate.promise
        return index
      }))
    }
    await tick()
    let executed = false
    await assert.rejects(
      pool.run(connection, async () => {
        executed = true
        return 'never'
      }, 20),
      error => error instanceof DbError && error.code === 'BUSY',
    )
    assert.equal(executed, false)
    for (const gate of gates) gate.resolve()
    await Promise.all(tasks)
  } finally {
    await pool.dispose()
  }
})

test('连接池：排队期间适配器被退役时换新适配器重试一次', async () => {
  const closed = []
  let sequence = 0
  const pool = createPoolManager({
    createAdapter: () => {
      sequence += 1
      return poolAdapter(closed, sequence)
    },
  })
  const connection = record('sqlite', { id: 'cov_drain', host: '/private/tmp/cov-drain.db' })
  const gates = []
  const tasks = []
  try {
    for (let index = 0; index < ADAPTER_CONCURRENCY; index += 1) {
      const gate = deferred()
      gates.push(gate)
      tasks.push(pool.run(connection, async () => {
        await gate.promise
        return index
      }))
    }
    await tick()
    // 第 9 个任务在旧条目上排队。
    const queued = pool.run(connection, async () => 'queued')
    await tick()
    // 退役旧条目：已经排队的任务拿到槽位后发现 draining，会换新条目重试。
    const invalidation = pool.invalidate(connection.id)
    await tick()
    gates[0].resolve()
    assert.equal(await queued, 'queued')
    assert.equal(sequence, 2)
    for (const gate of gates.slice(1)) gate.resolve()
    await Promise.all(tasks)
    await invalidation
    await tick()
    assert.deepEqual(closed, [1])
    assert.equal(pool.size(), 1)
  } finally {
    await pool.dispose()
  }
})

test('连接池：两次都拿到退役条目时返回 BUSY', async () => {
  const pool = createPoolManager({
    createAdapter: connection => {
      const adapter = poolAdapter([], 'x')
      // 每次创建完都在微任务里退役自己，模拟「配置一直变」的抖动。
      queueMicrotask(() => {
        void pool.invalidate(connection.id)
      })
      return adapter
    },
  })
  const connection = record('sqlite', { id: 'cov_flapping', host: '/private/tmp/cov-flapping.db' })
  try {
    await assert.rejects(
      pool.run(connection, async () => 'never'),
      error => error instanceof DbError && error.code === 'BUSY',
    )
  } finally {
    await pool.dispose()
  }
})

test('连接池：start 幂等、空闲扫描回收空闲适配器、dispose 清理扫描定时器', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const closed = []
  let clock = 0
  const pool = createPoolManager({
    now: () => clock,
    createAdapter: () => poolAdapter(closed, 'idle'),
  })
  const connection = record('sqlite', { id: 'cov_idle', host: '/private/tmp/cov-idle.db' })
  try {
    await pool.run(connection, async () => 'ok')
    assert.equal(pool.size(), 1)
    pool.start()
    pool.start()
    // 超过空闲阈值后的一次扫描会回收适配器。
    clock = IDLE_ADAPTER_MS + 1
    t.mock.timers.tick(IDLE_SWEEP_MS)
    await tick()
    assert.equal(pool.size(), 0)
    assert.deepEqual(closed, ['idle'])
    await pool.dispose()
    // dispose 幂等：定时器已清理，再调用一次不报错。
    await pool.dispose()
  } finally {
    await pool.dispose()
  }
})

// ===========================================================================
// 错误分类：补齐未覆盖的驱动信号
// ===========================================================================

test('错误分类：Mongo 认证 / 超时 name、MySQL 网络 errno、Redis MISCONF 与重试耗尽', () => {
  const authNames = ['MongoAuthenticationError', 'MongoMissingCredentialsError']
  for (const name of authNames) {
    const error = new Error('authentication failed')
    error.name = name
    assert.equal(wrapDriverError(error).code, 'AUTH_FAILED', name)
  }
  const timeoutNames = ['MongoNetworkTimeoutError', 'MongoOperationTimeoutError']
  for (const name of timeoutNames) {
    const error = new Error('operation timed out')
    error.name = name
    assert.equal(wrapDriverError(error).code, 'TIMEOUT', name)
  }
  const network = new Error('Connection lost')
  network.errno = 2003
  assert.equal(wrapDriverError(network).code, 'CONNECTION_FAILED')

  const misconf = new Error('MISCONF Errors writing to the AOF file')
  misconf.name = 'ReplyError'
  assert.equal(wrapDriverError(misconf).code, 'WRITES_DISABLED')

  const retries = new Error('Reached the max retries per request limit')
  retries.name = 'MaxRetriesPerRequestError'
  assert.equal(wrapDriverError(retries).code, 'CONNECTION_FAILED')

  // 已经是 DbError 的原样返回（不重复包装）。
  const original = new DbError('CANCELLED', '操作已取消')
  assert.equal(wrapDriverError(original), original)
})

test('错误分类：明文服务器不支持 TLS 与 TimeoutError / ABORT_ERR 的映射', () => {
  assert.equal(
    wrapDriverError(new Error('The server does not support secure connection')).code,
    'CONNECTION_FAILED',
  )
  assert.equal(
    wrapDriverError(new Error('Server does not support SSL connections')).code,
    'CONNECTION_FAILED',
  )
  const timeoutError = new Error('socket timeout')
  timeoutError.name = 'TimeoutError'
  assert.equal(wrapDriverError(timeoutError).code, 'TIMEOUT')

  const aborted = new Error('operation timeout')
  aborted.code = 'ABORT_ERR'
  assert.equal(wrapDriverError(aborted).code, 'TIMEOUT')

  // 非 Error 的异常也能收口，消息原样保留在 detail 里。
  const wrapped = wrapDriverError('plain text failure')
  assert.equal(wrapped instanceof DbError, true)
  assert.equal(wrapped.detail.includes('plain text failure'), true)
})

// ===========================================================================
// LIKE：大小写敏感与边界模式
// ===========================================================================

test('LIKE 过滤：大小写敏感模式不做小写归一', () => {
  const sensitive = createLikeMatcher('User%', true)
  assert.equal(sensitive('UserX'), true)
  assert.equal(sensitive('userX'), false)
  const exact = createLikeMatcher('users', true)
  assert.equal(exact('users'), true)
  assert.equal(exact('Users'), false)
})

test('LIKE 过滤：空模式 / 纯通配符 / 尾部 % / 中间多段通配', () => {
  const empty = createLikeMatcher('')
  assert.equal(empty(''), true)
  assert.equal(empty('x'), false)
  const all = createLikeMatcher('%')
  assert.equal(all(''), true)
  assert.equal(all('anything'), true)
  const many = createLikeMatcher('%%%')
  assert.equal(many('a'), true)
  const trailing = createLikeMatcher('abc%')
  assert.equal(trailing('abc'), true)
  assert.equal(trailing('abcd'), true)
  assert.equal(trailing('ab'), false)
  const middle = createLikeMatcher('a%b%c')
  assert.equal(middle('a-x-b-y-c'), true)
  assert.equal(middle('a-b-c'), true)
  assert.equal(middle('a-b'), false)
  const underscore = createLikeMatcher('_')
  assert.equal(underscore(''), false)
  assert.equal(underscore('x'), true)
  const trailingEmpty = createLikeMatcher('100%')
  assert.equal(trailingEmpty('100%'), true)
  assert.equal(trailingEmpty('100'), true)
  assert.equal(trailingEmpty('10'), false)
})

// ===========================================================================
// endpoint / ssl 小缺口
// ===========================================================================

test('endpoint：畸形 URL 回落字段，非法百分号编码按原文保留', () => {
  const fallback = resolveNetworkEndpoint(record('postgres', { url: '::bad', host: 'db.internal', port: 5433 }))
  assert.equal(fallback.host, 'db.internal')
  assert.equal(fallback.port, 5433)
  assert.equal(fallback.sslMode, 'prefer')

  const malformed = resolveNetworkEndpoint(record('mysql', {
    url: 'mysql://a%b@db:3306/app',
  }))
  // decodeURIComponent 抛错时保留原始文本，而不是让连接配置整体失效。
  assert.equal(malformed.username, 'a%b')
  assert.equal(malformed.host, 'db')
  assert.equal(malformed.database, 'app')
})

test('TLS 判定：AggregateError.errors 里的不支持 TLS 也认，cause 链同样生效', () => {
  const aggregate = new Error('multiple failures')
  aggregate.errors = [
    new Error('first: connection refused'),
    new Error('The server does not support TLS'),
    new Error('third'),
    new Error('fourth'),
  ]
  assert.equal(isTlsUnsupportedError(aggregate), true)

  const nested = new Error('outer')
  nested.cause = { code: 'HANDSHAKE_NO_SSL_SUPPORT', message: 'handshake failed' }
  assert.equal(isTlsUnsupportedError(nested), true)

  // errors 不是数组或为空时不误判。
  const empty = new Error('nothing here')
  empty.errors = []
  assert.equal(isTlsUnsupportedError(empty), false)
})
