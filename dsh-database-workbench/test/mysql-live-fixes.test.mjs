/**
 * MySQL 驱动真实缺陷修复回归（P3-1 / P2-1 / P2-2 / P2-3 / P2-4 / P3-2 / P2-9）。
 *
 * 本机测试不连真实 MySQL：用假驱动注入，断言「真正传给 mysql2 的东西」与「从流 / 回复到结果的
 * 处理」。真实服务端行为（SLEEP 中断耗时、20 万行 RSS、DATABASE()、库内 COUNT 不变）用未入仓的
 * 一次性验证脚本对真实实例跑过（36 项断言全通过），逐项结论见 `FIXLOG.md` 第 10 节；脚本不随仓库
 * 分发，这里只留结论索引，避免注释引用环境专属路径。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createMysqlAdapter, columnsFromMysqlFields } from '../src/host/drivers/mysql.ts'
import { DbError } from '../src/host/errors.ts'

/** 连接记录工厂。 */
function record(overrides = {}) {
  return {
    id: 'mysql_fixes',
    name: 'mysql-fixes',
    type: 'mysql',
    allowWrites: true,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  }
}

/** 带原始连接（可 stream）的假 mysql2 连接。 */
function streamingConnection(options = {}) {
  const calls = {
    rawQuery: [],
    rawExecute: [],
    promiseQuery: [],
    execute: [],
    begin: 0,
    commit: 0,
    rollback: 0,
    release: 0,
    destroy: 0,
    socketsDestroyed: 0,
  }
  const activeStreams = new Set()

  /** 按 SQL 生成一次查询的「播放计划」。 */
  const planFor = (command) => {
    const sql = typeof command === 'string' ? command : command.sql
    if (options.plan !== undefined) {
      const plan = options.plan({ ...command, sql })
      if (plan !== undefined) return plan
    }
    return { fields: [{ name: 'n', columnType: 8, columnLength: 20, flags: 129 }], rows: [[1]] }
  }

  /** 造命令对象 + 结果流。 */
  const makeHandle = (command) => {
    const handle = new EventEmitter()
    const stream = new EventEmitter()
    const plan = planFor(command)
    let ended = false
    let index = 0
    stream.destroy = (error) => {
      calls.socketsDestroyed += 1
      activeStreams.delete(stream)
      if (ended) return
      ended = true
      const lost = error ?? Object.assign(new Error('Connection lost: The server closed the connection.'), {
        code: 'PROTOCOL_CONNECTION_LOST',
      })
      setImmediate(() => stream.emit('error', lost))
    }
    activeStreams.add(stream)
    handle.stream = () => stream
    handle.on('error', () => {})
    setImmediate(() => {
      if (ended) return
      if (plan.error !== undefined) {
        const emit = () => {
          ended = true
          stream.emit('error', plan.error)
        }
        // 超时场景需要在查询真正开始一段时间后再报错（模拟 mysql2 的 query timeout）。
        if (plan.errorDelayMs > 0) setTimeout(emit, plan.errorDelayMs)
        else emit()
        return
      }
      if (plan.fields !== undefined) handle.emit('fields', plan.fields)
      const step = () => {
        if (ended) return
        if (plan.neverEnd === true) return
        if (index === 0 && plan.header !== undefined) {
          index += 1
          stream.emit('data', plan.header)
          setImmediate(step)
          return
        }
        const rows = plan.rows ?? []
        if (index < rows.length) {
          const row = rows[index]
          index += 1
          stream.emit('data', row)
          setImmediate(step)
          return
        }
        ended = true
        activeStreams.delete(stream)
        stream.emit('end')
      }
      step()
    })
    return handle
  }

  const raw = {
    threadId: options.threadId,
    on() {},
    query(command) {
      calls.rawQuery.push(command)
      return makeHandle(command)
    },
    execute(command) {
      calls.rawExecute.push(command)
      return makeHandle(command)
    },
  }

  const connection = {
    calls,
    connection: raw,
    async query(command) {
      if (typeof command === 'string') {
        calls.promiseQuery.push(command)
        if (options.onQueryString !== undefined) {
          const result = await options.onQueryString(command)
          if (result !== undefined) return result
        }
        return [[], []]
      }
      calls.rawQueryPush?.(command)
      calls.rawQuery.push(command)
      return [[], []]
    },
    async execute(command) {
      calls.execute.push(command)
      return [[], []]
    },
    async beginTransaction() {
      calls.begin += 1
    },
    async commit() {
      calls.commit += 1
    },
    async rollback() {
      calls.rollback += 1
    },
    release() {
      calls.release += 1
    },
    destroy() {
      calls.destroy += 1
      for (const stream of [...activeStreams]) stream.destroy()
    },
  }
  return connection
}

/** 只有 promise 接口的假连接（无原始 stream 入口，走缓冲路径）。 */
function bufferedConnection() {
  const calls = { query: [], execute: [], rollback: 0, begin: 0, commit: 0, release: 0, destroy: 0 }
  return {
    calls,
    async query(command) {
      calls.query.push(command)
      return [[], []]
    },
    async execute(command) {
      calls.execute.push(command)
      return [[], []]
    },
    async beginTransaction() {
      calls.begin += 1
    },
    async commit() {
      calls.commit += 1
    },
    async rollback() {
      calls.rollback += 1
    },
    release() {
      calls.release += 1
    },
    destroy() {
      calls.destroy += 1
    },
  }
}

/** 假 mysql2 模块：固定返回同一个连接。 */
function fakeModule(connection) {
  class FakePool {
    async getConnection() {
      return connection
    }

    async end() {}
  }
  return { createPool: () => new FakePool() }
}

/** 假 mysql2 模块：按顺序把 getConnection 分给不同连接（用于「主连接 + KILL 专用连接」）。 */
function sequencedModule(connections) {
  let index = 0
  class FakePool {
    async getConnection() {
      const connection = connections[Math.min(index, connections.length - 1)]
      index += 1
      return connection
    }

    async end() {}
  }
  return { createPool: () => new FakePool() }
}

/** 建适配器（默认库 app）。 */
function adapterFor(connection, overrides = {}) {
  return createMysqlAdapter(record({ database: 'app', ...overrides }), {
    loadMysql: async () => fakeModule(connection),
  })
}

/** runStatements 的默认选项。 */
function options(sql, overrides = {}) {
  return {
    statements: [{ sql }],
    useTransaction: false,
    stopOnError: true,
    maxRows: 50,
    timeoutMs: 5000,
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// P3-1 列类型：数字码 → 可读类型名
// ---------------------------------------------------------------------------

test('MySQL：dataType 把 mysql2 数字类型码映射成可读类型名', () => {
  const fields = [
    { name: 'one', columnType: 8, columnLength: 2, decimals: 0, flags: 129 },
    { name: 'big', columnType: 8, columnLength: 20, decimals: 0, flags: 0 },
    { name: 'big_u', columnType: 8, columnLength: 20, decimals: 0, flags: 32 },
    { name: 'i', columnType: 3, columnLength: 11, decimals: 0, flags: 0 },
    { name: 'ti_u', columnType: 1, columnLength: 3, decimals: 0, flags: 32 },
    { name: 'dec', columnType: 246, columnLength: 12, decimals: 2, flags: 0 },
    { name: 'dec0', columnType: 246, columnLength: 14, decimals: 0, flags: 0 },
    { name: 'js', columnType: 245, columnLength: 4294967295, decimals: 0, flags: 144 },
    { name: 'vc', columnType: 253, columnLength: 480, decimals: 0, flags: 0, characterSet: 224 },
    { name: 'vb', columnType: 253, columnLength: 120, decimals: 0, flags: 128, characterSet: 63 },
    { name: 'ch', columnType: 254, columnLength: 40, decimals: 0, flags: 0, characterSet: 224 },
    { name: 'tt', columnType: 252, columnLength: 1020, decimals: 0, flags: 16 },
    { name: 'tx', columnType: 252, columnLength: 262140, decimals: 0, flags: 16 },
    { name: 'lt', columnType: 252, columnLength: 4294967295, decimals: 0, flags: 16 },
    { name: 'tb', columnType: 252, columnLength: 255, decimals: 0, flags: 144 },
    { name: 'bl', columnType: 252, columnLength: 65535, decimals: 0, flags: 144 },
    { name: 'dt', columnType: 12, columnLength: 26, decimals: 6, flags: 128 },
    { name: 'ts', columnType: 7, columnLength: 26, decimals: 6, flags: 128 },
    { name: 'bt', columnType: 16, columnLength: 8, decimals: 0, flags: 32 },
    { name: 'en', columnType: 254, columnLength: 4, decimals: 0, flags: 256 },
    { name: 'st', columnType: 254, columnLength: 12, decimals: 0, flags: 2048 },
  ]
  const columns = columnsFromMysqlFields(fields)
  assert.deepEqual(columns.map(column => column.dataType), [
    'BIGINT',
    'BIGINT',
    'BIGINT unsigned',
    'INT',
    'TINYINT unsigned',
    'DECIMAL(10,2)',
    'DECIMAL(13)',
    'JSON',
    'VARCHAR(120)',
    'VARBINARY(120)',
    'CHAR(10)',
    'TINYTEXT',
    'TEXT',
    'LONGTEXT',
    'TINYBLOB',
    'BLOB',
    'DATETIME(6)',
    'TIMESTAMP(6)',
    'BIT(8)',
    'ENUM',
    'SET',
  ])
  // nullable 仍按 NOT_NULL flag 判断。
  assert.equal(columns[0].nullable, false)
  assert.equal(columns[1].nullable, true)
})

test('MySQL：FieldPacket 自带 typeName 时优先使用（MariaDB 扩展协议 / 测试替身）', () => {
  const [column] = columnsFromMysqlFields([{ name: 'v', typeName: 'VAR_STRING', columnType: 253, columnLength: 480 }])
  assert.equal(column.dataType, 'VAR_STRING')
})

// ---------------------------------------------------------------------------
// P2-1 database 参数：执行前 USE，结束后切回默认库
// ---------------------------------------------------------------------------

test('MySQL：database 参数先 USE 目标库，结束后切回默认库再还池', async () => {
  const connection = streamingConnection()
  const adapter = adapterFor(connection, { database: 'app' })
  try {
    const results = await adapter.runStatements(options('SELECT 1 AS n', {
      database: 'other_db',
      useTransaction: false,
    }))
    assert.equal(results[0].ok, true)
    assert.equal(connection.calls.promiseQuery[0], 'USE `other_db`')
    assert.equal(connection.calls.promiseQuery.at(-1), 'USE `app`')
    // 切库本身不该让连接变成「会话脏」而被销毁。
    assert.equal(connection.calls.release, 1)
    assert.equal(connection.calls.destroy, 0)
  } finally {
    await adapter.close()
  }
})

test('MySQL：database 与连接默认库相同时不发多余 USE', async () => {
  const connection = streamingConnection()
  const adapter = adapterFor(connection, { database: 'app' })
  try {
    await adapter.runStatements(options('SELECT 1 AS n', { database: 'app' }))
    assert.deepEqual(connection.calls.promiseQuery.filter(sql => sql.startsWith('USE')), [])
  } finally {
    await adapter.close()
  }
})

test('MySQL：切库失败抛出含库名的错误，且不执行任何语句、不静默用默认库', async () => {
  const connection = streamingConnection({
    onQueryString: (sql) => {
      if (sql.startsWith('USE `missing_db`')) {
        const error = new Error("Unknown database 'missing_db'")
        error.code = 'ER_BAD_DB_ERROR'
        error.errno = 1049
        throw error
      }
      return undefined
    },
  })
  const adapter = adapterFor(connection, { database: 'app' })
  try {
    await assert.rejects(
      adapter.runStatements(options('SELECT 1 AS n', { database: 'missing_db' })),
      error => error instanceof DbError
        && error.message.includes('missing_db')
        && error.message.includes('切换'),
    )
    assert.equal(connection.calls.rawQuery.length, 0)
    assert.equal(connection.calls.rawExecute.length, 0)
  } finally {
    await adapter.close()
  }
})

test('MySQL：切库后请求被中断，连接销毁且不回池（不带着错误库状态还池）', async () => {
  const connection = streamingConnection({
    plan: ({ sql }) => (sql === 'SELECT SLEEP(5)'
      ? { fields: [{ name: 's', columnType: 8 }], rows: [], neverEnd: true }
      : undefined),
  })
  const adapter = adapterFor(connection, { database: 'app' })
  try {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 20)
    await assert.rejects(
      adapter.runStatements(options('SELECT SLEEP(5)', {
        database: 'other_db',
        signal: controller.signal,
      })),
      error => error instanceof DbError && error.code === 'CANCELLED',
    )
    assert.equal(connection.calls.destroy, 1)
    assert.equal(connection.calls.release, 0)
    // 连接已销毁，不能再去执行「切回默认库」把状态留在别的库。
    assert.equal(connection.calls.promiseQuery.includes('USE `app`'), false)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// P2-2 AbortSignal 真中断
// ---------------------------------------------------------------------------

test('MySQL：AbortSignal 销毁底层 socket 真中断，抛 CANCELLED 且不还池', async () => {
  const connection = streamingConnection({
    plan: () => ({ fields: [{ name: 's', columnType: 8 }], rows: [], neverEnd: true }),
  })
  const adapter = adapterFor(connection)
  try {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 20)
    await assert.rejects(
      adapter.runStatements(options('SELECT SLEEP(5)', { signal: controller.signal })),
      error => error instanceof DbError && error.code === 'CANCELLED',
    )
    assert.equal(connection.calls.socketsDestroyed, 1)
    assert.equal(connection.calls.destroy, 1)
    assert.equal(connection.calls.release, 0)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// P2-3 maxRows 命中：真中断 + hasMore
// ---------------------------------------------------------------------------

test('MySQL：读满 maxRows 立即销毁 socket，hasMore=true 且不把半截结果当完整结果', async () => {
  const rows = Array.from({ length: 5000 }, (_, index) => [index])
  const connection = streamingConnection({
    plan: () => ({ fields: [{ name: 'n', columnType: 3, columnLength: 11 }], rows }),
  })
  const adapter = adapterFor(connection)
  try {
    const results = await adapter.runStatements(options('SELECT n FROM big_table', { maxRows: 5 }))
    assert.equal(results[0].ok, true)
    assert.equal(results[0].rowCount, 5)
    assert.deepEqual(results[0].rows, [[0], [1], [2], [3], [4]])
    assert.equal(results[0].hasMore, true)
    // 读满就中断：socket 被销毁，连接不回池。
    assert.equal(connection.calls.socketsDestroyed, 1)
    assert.equal(connection.calls.destroy, 1)
    assert.equal(connection.calls.release, 0)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// P2-4 会话状态漏检
// ---------------------------------------------------------------------------

test('MySQL：@变量 / INTO @ / 命名锁 / PREPARE 执行后销毁连接而不是还池', async () => {
  const cases = [
    'SELECT @x := 42',
    'SELECT 7 INTO @v',
    "SELECT GET_LOCK('lock_a', 1)",
    "SELECT RELEASE_LOCK('lock_a')",
    "SELECT IS_USED_LOCK('lock_a')",
    'PREPARE stmt FROM "SELECT 1"',
    'DEALLOCATE PREPARE stmt',
  ]
  for (const sql of cases) {
    const connection = bufferedConnection()
    const adapter = adapterFor(connection)
    try {
      const results = await adapter.runStatements(options(sql))
      assert.equal(results[0].ok, true, sql)
      assert.equal(connection.calls.destroy, 1, sql)
      assert.equal(connection.calls.release, 0, sql)
    } finally {
      await adapter.close()
    }
  }
})

test('MySQL：系统变量 @@ 与字符串 / 注释里的 @ 不算会话状态', async () => {
  const cases = [
    'SELECT @@sql_mode',
    "SELECT '@leak' AS s",
    'SELECT 1 /* @leak := 1 */',
    'SELECT 1 -- @leak := 1\n',
    'SELECT `weird@col` FROM t',
  ]
  for (const sql of cases) {
    const connection = bufferedConnection()
    const adapter = adapterFor(connection)
    try {
      const results = await adapter.runStatements(options(sql))
      assert.equal(results[0].ok, true, sql)
      assert.equal(connection.calls.destroy, 0, sql)
      assert.equal(connection.calls.release, 1, sql)
    } finally {
      await adapter.close()
    }
  }
})

// ---------------------------------------------------------------------------
// P3-2 元数据上限提高（契约未改，超过上限仍是已知限制）
// ---------------------------------------------------------------------------

test('MySQL：listTables 不再在 2000 条截断（上限 10000）', async () => {
  const rows = Array.from({ length: 3000 }, (_, index) => [`t_${index}`, 'BASE TABLE'])
  const connection = streamingConnection({
    plan: ({ sql }) => (sql.includes('information_schema.TABLES')
      ? { fields: [{ name: 'name', columnType: 253, columnLength: 256 }, { name: 'type', columnType: 253 }], rows }
      : undefined),
  })
  const adapter = adapterFor(connection, { database: 'app' })
  try {
    const tables = await adapter.listTables({ database: 'app' })
    assert.equal(tables.length, 3000)
    assert.equal(tables.at(-1).name, 't_2999')
    // 契约没变：数组上不挂截断标记（协议之外的属性会被 JSON 序列化丢掉）。
    assert.equal(Object.hasOwn(tables, 'truncated'), false)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// P2-9 maxAffectedRows（仅 MySQL、仅事务内保证可回滚）
// ---------------------------------------------------------------------------

test('MySQL：事务内累计影响行数超 maxAffectedRows → 回滚并抛 MULTI_ROW_AFFECTED', async () => {
  const connection = streamingConnection({
    plan: ({ sql }) => (sql.startsWith('UPDATE')
      ? { header: { affectedRows: 600 } }
      : { fields: [{ name: 'n', columnType: 3 }], rows: [[1]] }),
  })
  const adapter = adapterFor(connection)
  try {
    await assert.rejects(
      adapter.runStatements(options('UPDATE t SET n = 1', {
        useTransaction: true,
        maxAffectedRows: 500,
      })),
      error => error instanceof DbError
        && error.code === 'MULTI_ROW_AFFECTED'
        && error.message.includes('600')
        && error.message.includes('500'),
    )
    assert.equal(connection.calls.begin, 1)
    assert.equal(connection.calls.rollback, 1)
    assert.equal(connection.calls.commit, 0)
  } finally {
    await adapter.close()
  }
})

test('MySQL：useTransaction=false 无法估算影响行数时执行前拦截，驱动收不到写语句', async () => {
  // 假驱动先在「库里」放一行：若 UPDATE 真的下发，这里会被改掉。
  const db = { n: 1 }
  const connection = streamingConnection({
    plan: ({ sql }) => {
      if (sql.startsWith('UPDATE')) {
        db.n = 600
        return { header: { affectedRows: 600 } }
      }
      return undefined
    },
  })
  const adapter = adapterFor(connection)
  try {
    await assert.rejects(
      adapter.runStatements(options('UPDATE t SET n = 1', { maxAffectedRows: 500 })),
      error => error instanceof DbError && error.code === 'MULTI_ROW_AFFECTED',
    )
    // 执行前拒绝：任何写语句都没到驱动，库内数据不变，也没有回滚可做。
    const statements = [
      ...connection.calls.rawQuery,
      ...connection.calls.rawExecute,
      ...connection.calls.execute,
    ].map(command => (typeof command === 'string' ? command : command.sql))
    assert.equal(
      statements.some(sql => /^\s*(?:UPDATE|INSERT|DELETE|REPLACE)\b/i.test(sql)),
      false,
      '执行前拦截时不应把写语句下发给驱动',
    )
    assert.equal(db.n, 1)
    assert.equal(connection.calls.rollback, 0)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// P2-2（兄弟问题）timeoutMs 超时也要 KILL 服务端查询、销毁连接、不还池
// ---------------------------------------------------------------------------

test('MySQL：timeoutMs 超时发 KILL QUERY、销毁 socket 且等待 KILL 落地后才返回', async () => {
  const events = []
  const timeoutError = Object.assign(new Error('Query inactivity timeout'), {
    code: 'PROTOCOL_SEQUENCE_TIMEOUT',
    errorno: 'PROTOCOL_SEQUENCE_TIMEOUT',
  })
  const primary = streamingConnection({
    threadId: 4242,
    plan: () => ({ fields: [{ name: 's', columnType: 8 }], error: timeoutError, errorDelayMs: 10 }),
  })
  // KILL 专用连接：记录 KILL 语句，也承担超时后的下一次查询。
  const killer = streamingConnection({
    plan: () => ({ fields: [{ name: 'n', columnType: 8, columnLength: 20, flags: 129 }], rows: [[7]] }),
  })
  killer.query = async (command) => {
    killer.calls.promiseQuery.push(command)
    events.push('kill-issued')
    return [[], []]
  }
  const adapter = createMysqlAdapter(
    record({ database: 'app' }),
    { loadMysql: async () => sequencedModule([primary, killer]) },
  )
  try {
    const results = await adapter.runStatements(options('SELECT SLEEP(5) AS s', { timeoutMs: 20 }))
    events.push('returned')
    assert.equal(results[0].ok, false)
    assert.equal(results[0].error.code, 'TIMEOUT')
    // KILL QUERY 用的是被放弃连接的真实 threadId。
    assert.deepEqual(killer.calls.promiseQuery, ['KILL QUERY 4242'])
    // KILL 在结果返回前已发出（不是 fire-and-forget）。
    assert.deepEqual(events, ['kill-issued', 'returned'])
    // 原连接被销毁、不还池。
    assert.equal(primary.calls.destroy, 1)
    assert.equal(primary.calls.release, 0)
    // 超时后适配器仍可用（下一条查询走池里的新连接）。
    const after = await adapter.runStatements(options('SELECT 7 AS n'))
    assert.deepEqual(after[0].rows, [[7]])
  } finally {
    await adapter.close()
  }
})
