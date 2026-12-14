/**
 * 驱动层审核修复回归（A-3 驱动侧 / A-4 可执行注释与会话基线 / B-1 例程副作用）。
 *
 * 本机没有真实 MySQL / PostgreSQL：除 SQLite 外都用假驱动注入，断言「真正发给驱动的
 * 语句与参数」以及「连接最后是被归还还是销毁」；SQLite 用真实 node:sqlite + 临时目录
 * 验证事务内超限回滚后库内数据不变。
 *
 * 关键契约（与宿主侧一致）：
 * - `maxAffectedRows` 由宿主在所有含写语句的 runStatements 上传入；只读路径不传。
 * - 事务内：累计真实影响行数，超限立即回滚并抛 `MULTI_ROW_AFFECTED`。
 * - 事务外（`useTransaction:false`）：无法回滚，MySQL / PG 用 `SELECT COUNT(*)` 执行前
 *   估算，估算不出来 fail-closed；SQLite 没有可靠估算手段，写语句一律拒绝。
 * - 含 `/*!` / `/*M!` 可执行注释、`CALL`、白名单外函数调用的语句执行后销毁连接；
 *   归还前比对 `DATABASE()` / `@@sql_mode` / `@@autocommit` / `@@time_zone` 基线，
 *   不一致也销毁。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMysqlAdapter } from '../src/host/drivers/mysql.ts'
import { createPostgresAdapter } from '../src/host/drivers/postgres.ts'
import { createSqliteAdapter } from '../src/host/drivers/sqlite.ts'
import { DbError } from '../src/host/errors.ts'

/** 连接记录工厂。 */
function record(type, overrides = {}) {
  return {
    id: `c_${type}_review`,
    name: `review-${type}`,
    type,
    allowWrites: true,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  }
}

/** runStatements 选项工厂。 */
function options(statements, overrides = {}) {
  return {
    statements: statements.map(sql => (typeof sql === 'string' ? { sql } : sql)),
    useTransaction: true,
    stopOnError: true,
    maxRows: 50,
    timeoutMs: 5000,
    ...overrides,
  }
}

/** 断言异步调用抛出的 `DbError` 错误码。 */
async function rejectsCode(fn, code) {
  await assert.rejects(fn, error => error instanceof DbError && error.code === code)
}

// ---------------------------------------------------------------------------
// MySQL 假驱动
// ---------------------------------------------------------------------------

const MYSQL_BASELINE_PREFIX = 'SELECT DATABASE() AS dsh_db, @@SESSION.sql_mode'

/**
 * 假 mysql2/promise 连接。
 *
 * - `query(string)` 负责会话基线 / `USE` / `ROLLBACK`；`query({sql})` 与 `execute()` 是
 *   语句执行路径，可由 `onStatement` 注入服务端行为（含返回影响行数）。
 * - `state` 模拟服务端会话：`onStatement` 里改它就能模拟「可执行注释 / 例程改了会话」。
 */
function fakeMysqlConnection(overrides = {}) {
  const calls = {
    queries: [],
    statements: [],
    execute: [],
    begin: 0,
    commit: 0,
    rollback: 0,
    release: 0,
    destroy: 0,
  }
  const state = {
    database: overrides.database ?? 'app',
    sqlMode: overrides.sqlMode ?? 'STRICT_TRANS_TABLES',
    autocommit: overrides.autocommit ?? '1',
    timeZone: overrides.timeZone ?? 'SYSTEM',
  }
  const onStatement = overrides.onStatement

  const connection = {
    calls,
    state,
    async query(command) {
      if (typeof command === 'string') {
        calls.queries.push(command)
        if (command.startsWith(MYSQL_BASELINE_PREFIX)) {
          return [[{
            dsh_db: state.database,
            dsh_sql_mode: state.sqlMode,
            dsh_autocommit: state.autocommit,
            dsh_time_zone: state.timeZone,
          }], []]
        }
        if (command === 'ROLLBACK') return [[], []]
        const use = /^USE `([^`]+)`$/u.exec(command)
        if (use !== null) {
          state.database = use[1]
          return [[], []]
        }
        return [[], []]
      }
      calls.statements.push(command)
      if (overrides.onCount !== undefined && String(command.sql).startsWith('SELECT COUNT(*) AS dsh_affected')) {
        return [[{ dsh_affected: overrides.onCount(command.sql) }], []]
      }
      if (onStatement !== undefined) {
        const reply = await onStatement(command, state)
        if (reply !== undefined) return reply
      }
      return [[], []]
    },
    async execute(command) {
      calls.execute.push(command)
      if (onStatement !== undefined) {
        const reply = await onStatement(command, state)
        if (reply !== undefined) return reply
      }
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
  return connection
}

/** 假 mysql2/promise 模块：固定返回同一个连接。 */
function fakeMysqlModule(connection) {
  class FakePool {
    async getConnection() {
      return connection
    }

    async end() {}
  }
  return { createPool: () => new FakePool() }
}

/** 建 MySQL 适配器。 */
function mysqlAdapter(connection, overrides = {}) {
  return createMysqlAdapter(
    record('mysql', { host: '127.0.0.1', port: 3306, database: 'app', ...overrides }),
    { loadMysql: async () => fakeMysqlModule(connection) },
  )
}

// ---------------------------------------------------------------------------
// A-4：可执行注释与会话基线
// ---------------------------------------------------------------------------

test('MySQL：/*!…*/ 可执行注释执行后销毁连接（USE / SET 两种形态）', async () => {
  const cases = [
    {
      sql: '/*!50000 USE db2 */',
      mutate: state => { state.database = 'db2' },
    },
    {
      sql: '/*!50000 SET @rt_x := 777 */',
      mutate: state => {},
    },
    {
      sql: '/*!50000 SET SESSION sql_mode = "ANSI_QUOTES" */',
      mutate: state => { state.sqlMode = 'ANSI_QUOTES' },
    },
  ]
  for (const item of cases) {
    const connection = fakeMysqlConnection({
      onStatement: (_command, state) => {
        item.mutate(state)
        return undefined
      },
    })
    const adapter = mysqlAdapter(connection)
    try {
      const results = await adapter.runStatements(options([item.sql], { useTransaction: false }))
      assert.equal(results[0].ok, true, item.sql)
      // 不依赖词法扫描：只要是可执行注释，连接一律销毁、不回池。
      assert.equal(connection.calls.destroy, 1, item.sql)
      assert.equal(connection.calls.release, 0, item.sql)
    } finally {
      await adapter.close()
    }
  }
})

test('MySQL：词法漏判的会话变化由归还前基线比对兜住（DATABASE / sql_mode / autocommit）', async () => {
  const cases = [
    state => { state.database = 'db2' },
    state => { state.sqlMode = 'ANSI_QUOTES' },
    state => { state.autocommit = '0' },
    state => { state.timeZone = '+08:00' },
  ]
  for (const mutate of cases) {
    const connection = fakeMysqlConnection({
      // 普通 INSERT 不在词法扫描的会话关键字里，只能靠执行前后基线比对发现。
      onStatement: (_command, state) => {
        mutate(state)
        return undefined
      },
    })
    const adapter = mysqlAdapter(connection)
    try {
      await adapter.runStatements(options(['INSERT INTO t (v) VALUES (1)']))
      assert.equal(connection.calls.destroy, 1)
      assert.equal(connection.calls.release, 0)
    } finally {
      await adapter.close()
    }
  }
})

test('MySQL：会话未变化时连接照常回池（基线不误杀）', async () => {
  const connection = fakeMysqlConnection()
  const adapter = mysqlAdapter(connection)
  try {
    const results = await adapter.runStatements(options(['INSERT INTO t (v) VALUES (1)']))
    assert.equal(results[0].ok, true)
    assert.equal(connection.calls.destroy, 0)
    assert.equal(connection.calls.release, 1)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// B-1：CALL / 存储函数
// ---------------------------------------------------------------------------

test('MySQL：CALL 存储过程后销毁连接（过程体可能改会话或写数据）', async () => {
  const connection = fakeMysqlConnection({
    onStatement: (_command, state) => {
      state.autocommit = '0'
      return undefined
    },
  })
  const adapter = mysqlAdapter(connection)
  try {
    const results = await adapter.runStatements(options(['CALL do_something(1)'], { useTransaction: false }))
    assert.equal(results[0].ok, true)
    assert.equal(connection.calls.destroy, 1)
    assert.equal(connection.calls.release, 0)
  } finally {
    await adapter.close()
  }
})

test('MySQL：SELECT 里调用非内置函数后销毁连接，@x 不会泄漏到下一个请求', async () => {
  let leaked = 0
  const connection = fakeMysqlConnection({
    onStatement: (command, state) => {
      // 模拟存储函数内部执行 `SET @x := 777`：会话变量不在基线里，只能靠「未知函数
      // 调用 → 销毁连接」兜住。
      if (String(command.sql).includes('leaky_func')) {
        leaked += 1
        state.sqlMode = state.sqlMode
      }
      return undefined
    },
  })
  const adapter = mysqlAdapter(connection)
  try {
    const results = await adapter.runStatements(options(['SELECT leaky_func() AS v'], { useTransaction: false }))
    assert.equal(results[0].ok, true)
    assert.equal(leaked, 1)
    // 连接被销毁而不是还回池：下一个请求不会拿到带 @x 的会话。
    assert.equal(connection.calls.destroy, 1)
    assert.equal(connection.calls.release, 0)
  } finally {
    await adapter.close()
  }
})

test('MySQL：内置函数白名单（COUNT / NOW / JSON_EXTRACT）不触发销毁', async () => {
  for (const sql of ['SELECT COUNT(*) FROM t', 'SELECT NOW() AS n', "SELECT JSON_EXTRACT('{}', '$.a') AS j"]) {
    const connection = fakeMysqlConnection()
    const adapter = mysqlAdapter(connection)
    try {
      const results = await adapter.runStatements(options([sql], { useTransaction: false }))
      assert.equal(results[0].ok, true, sql)
      assert.equal(connection.calls.destroy, 0, sql)
      assert.equal(connection.calls.release, 1, sql)
    } finally {
      await adapter.close()
    }
  }
})

// ---------------------------------------------------------------------------
// A-3：MySQL 影响行数上限
// ---------------------------------------------------------------------------

test('MySQL：事务内 600 行 UPDATE → 回滚并抛 MULTI_ROW_AFFECTED，不提交', async () => {
  const connection = fakeMysqlConnection({
    onStatement: command => (String(command.sql).startsWith('UPDATE') ? [{ affectedRows: 600 }, []] : undefined),
  })
  const adapter = mysqlAdapter(connection)
  try {
    await assert.rejects(
      adapter.runStatements(options(['UPDATE t SET v = 1'], { maxAffectedRows: 500 })),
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

test('MySQL：INSERT … SELECT 5000 行（单条语句）同样回滚', async () => {
  const connection = fakeMysqlConnection({
    onStatement: command => (String(command.sql).startsWith('INSERT') ? [{ affectedRows: 5000 }, []] : undefined),
  })
  const adapter = mysqlAdapter(connection)
  try {
    await rejectsCode(
      () => adapter.runStatements(options(['INSERT INTO t (v) SELECT v FROM big'], { maxAffectedRows: 500 })),
      'MULTI_ROW_AFFECTED',
    )
    assert.equal(connection.calls.rollback, 1)
    assert.equal(connection.calls.commit, 0)
  } finally {
    await adapter.close()
  }
})

test('MySQL：事务内多条小改写累计超限也回滚（按语句 + 累计两条口径）', async () => {
  const connection = fakeMysqlConnection({
    onStatement: command => (String(command.sql).startsWith('UPDATE') ? [{ affectedRows: 300 }, []] : undefined),
  })
  const adapter = mysqlAdapter(connection)
  try {
    await rejectsCode(
      () => adapter.runStatements(options(
        ['UPDATE t SET v = 1 WHERE id = 1', 'UPDATE t SET v = 2 WHERE id = 2'],
        { maxAffectedRows: 500 },
      )),
      'MULTI_ROW_AFFECTED',
    )
    assert.equal(connection.calls.rollback, 1)
    assert.equal(connection.calls.commit, 0)
  } finally {
    await adapter.close()
  }
})

test('MySQL：useTransaction=false 估算超限 → 执行前拒绝，语句一条都没发出去', async () => {
  const connection = fakeMysqlConnection({ onCount: () => 600 })
  const adapter = mysqlAdapter(connection)
  try {
    await rejectsCode(
      () => adapter.runStatements(options(['UPDATE t SET v = 1 WHERE id > 0'], {
        useTransaction: false,
        maxAffectedRows: 500,
      })),
      'MULTI_ROW_AFFECTED',
    )
    // 只发了估算查询：原 UPDATE 没有被执行，库内不可能已经改了 600 行。
    assert.equal(
      connection.calls.statements.some(command => String(command.sql).startsWith('UPDATE')),
      false,
    )
    assert.equal(connection.calls.commit, 0)
  } finally {
    await adapter.close()
  }
})

test('MySQL：useTransaction=false 无法估算的写语句 fail-closed（多表 UPDATE）', async () => {
  const connection = fakeMysqlConnection()
  const adapter = mysqlAdapter(connection)
  try {
    await assert.rejects(
      adapter.runStatements(options(['UPDATE a JOIN b ON a.id = b.id SET a.v = b.v'], {
        useTransaction: false,
        maxAffectedRows: 500,
      })),
      error => error instanceof DbError
        && error.code === 'MULTI_ROW_AFFECTED'
        && error.message.includes('已拒绝执行'),
    )
    assert.equal(
      connection.calls.statements.some(command => String(command.sql).startsWith('UPDATE')),
      false,
    )
  } finally {
    await adapter.close()
  }
})

test('MySQL：useTransaction=false 的 INSERT … VALUES 按元组数估算，未超限正常执行', async () => {
  const connection = fakeMysqlConnection()
  const adapter = mysqlAdapter(connection)
  try {
    const results = await adapter.runStatements(options(
      ['INSERT INTO t (v) VALUES (1), (2), (3)'],
      { useTransaction: false, maxAffectedRows: 500 },
    ))
    assert.equal(results[0].ok, true)
    assert.equal(connection.calls.destroy, 0)
    assert.equal(connection.calls.release, 1)
  } finally {
    await adapter.close()
  }
})

test('MySQL：只读语句不受 maxAffectedRows 影响（缺省不误拦）', async () => {
  const connection = fakeMysqlConnection()
  const adapter = mysqlAdapter(connection)
  try {
    const results = await adapter.runStatements(options(['SELECT v FROM t'], {
      useTransaction: false,
      maxAffectedRows: 500,
    }))
    assert.equal(results[0].ok, true)
    assert.equal(connection.calls.commit, 0)
    assert.equal(connection.calls.release, 1)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// PostgreSQL 假驱动
// ---------------------------------------------------------------------------

/** 假 pg 客户端：`onQuery` 返回给定回复（按文本），返回 undefined 时用默认回复。 */
function fakePgClient(overrides = {}) {
  const calls = { queries: [], configs: [], release: 0, destroy: 0 }
  return {
    calls,
    query(command) {
      const text = typeof command === 'string' ? command : command.text
      calls.queries.push(text)
      if (typeof command === 'object' && command !== null) calls.configs.push(command)
      if (overrides.onQuery !== undefined) {
        const reply = overrides.onQuery(text, command)
        if (reply !== undefined) return Promise.resolve(reply)
      }
      return Promise.resolve({ rows: [], rowCount: overrides.rowCount ?? 1 })
    },
    release(destroy) {
      calls.release += 1
      if (destroy === true) calls.destroy += 1
    },
  }
}

/** 假 pg 模块。 */
function fakePgModule(client) {
  class FakePool {
    on() {}

    async connect() {
      return client
    }

    async end() {}
  }
  return { Pool: FakePool }
}

/** 建 PostgreSQL 适配器。 */
function pgAdapter(client) {
  return createPostgresAdapter(
    record('postgres', { host: '127.0.0.1', port: 5432, database: 'app' }),
    { loadPg: async () => fakePgModule(client) },
  )
}

test('PostgreSQL：事务内 600 行 UPDATE → ROLLBACK 并抛 MULTI_ROW_AFFECTED', async () => {
  const client = fakePgClient({
    onQuery: (text) => {
      if (text.startsWith('UPDATE')) return { rows: [], rowCount: 600 }
      return undefined
    },
  })
  const adapter = pgAdapter(client)
  try {
    await assert.rejects(
      adapter.runStatements(options(['UPDATE t SET v = 1'], { maxAffectedRows: 500 })),
      error => error instanceof DbError
        && error.code === 'MULTI_ROW_AFFECTED'
        && error.message.includes('600'),
    )
    assert.equal(client.calls.queries.includes('ROLLBACK'), true)
    assert.equal(client.calls.queries.includes('COMMIT'), false)
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL：useTransaction=false 估算超限 → 执行前拒绝，UPDATE 没发出去', async () => {
  const client = fakePgClient({
    onQuery: (text) => {
      if (text.startsWith('SELECT COUNT(*) AS dsh_affected FROM t WHERE id > 0')) {
        return { rows: [{ dsh_affected: 600 }], rowCount: 1 }
      }
      return undefined
    },
  })
  const adapter = pgAdapter(client)
  try {
    await rejectsCode(
      () => adapter.runStatements(options(['UPDATE t SET v = 1 WHERE id > 0'], {
        useTransaction: false,
        maxAffectedRows: 500,
      })),
      'MULTI_ROW_AFFECTED',
    )
    assert.equal(
      client.calls.configs.some(config => config.text === 'UPDATE t SET v = 1 WHERE id > 0'),
      false,
    )
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL：useTransaction=false 无法估算（UPDATE … FROM）fail-closed', async () => {
  const client = fakePgClient()
  const adapter = pgAdapter(client)
  try {
    await assert.rejects(
      adapter.runStatements(options(['UPDATE t SET v = o.v FROM other o WHERE o.id = t.id'], {
        useTransaction: false,
        maxAffectedRows: 500,
      })),
      error => error instanceof DbError && error.code === 'MULTI_ROW_AFFECTED',
    )
    assert.equal(client.calls.configs.some(config => config.text.startsWith('UPDATE t')), false)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// SQLite（真实 node:sqlite + 临时目录）
// ---------------------------------------------------------------------------

/** 建一个真实 SQLite 临时库，预置 3 行数据。 */
async function sqliteHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-review-driver-'))
  const file = join(dir, 'test.db')
  const adapter = createSqliteAdapter(record('sqlite', { host: file, allowWrites: true }))
  const setup = await adapter.runStatements(options(['CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER NOT NULL)']))
  assert.equal(setup[0].ok, true)
  const seeded = await adapter.runStatements(options([
    'INSERT INTO t (id, v) VALUES (1, 1), (2, 2), (3, 3)',
  ]))
  assert.equal(seeded[0].ok, true)
  return {
    adapter,
    async values() {
      const selected = await adapter.runStatements(options(['SELECT v FROM t ORDER BY id']))
      return selected[0].rows.map(row => row[0])
    },
    async cleanup() {
      await adapter.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('SQLite：事务内影响 3 行超过上限 2 → 回滚且库内数据不变', async () => {
  const { adapter, values, cleanup } = await sqliteHarness()
  try {
    await assert.rejects(
      adapter.runStatements(options(['UPDATE t SET v = v + 10'], { maxAffectedRows: 2 })),
      error => error instanceof DbError
        && error.code === 'MULTI_ROW_AFFECTED'
        && error.message.includes('3'),
    )
    assert.deepEqual(await values(), [1, 2, 3])
  } finally {
    await cleanup()
  }
})

test('SQLite：事务内未超限正常提交', async () => {
  const { adapter, values, cleanup } = await sqliteHarness()
  try {
    const results = await adapter.runStatements(options(
      ['UPDATE t SET v = v + 10 WHERE id = 1'],
      { maxAffectedRows: 2 },
    ))
    assert.equal(results[0].ok, true)
    assert.deepEqual(await values(), [11, 2, 3])
  } finally {
    await cleanup()
  }
})

test('SQLite：useTransaction=false 的写语句 fail-closed，库内数据不变', async () => {
  const { adapter, values, cleanup } = await sqliteHarness()
  try {
    await assert.rejects(
      adapter.runStatements(options(['UPDATE t SET v = v + 10'], {
        useTransaction: false,
        maxAffectedRows: 2,
      })),
      error => error instanceof DbError
        && error.code === 'MULTI_ROW_AFFECTED'
        && error.message.includes('无法在执行前估算'),
    )
    assert.deepEqual(await values(), [1, 2, 3])
  } finally {
    await cleanup()
  }
})

test('SQLite：只读语句带 maxAffectedRows 不被误拦', async () => {
  const { adapter, values, cleanup } = await sqliteHarness()
  try {
    const results = await adapter.runStatements(options(['SELECT v FROM t'], {
      useTransaction: false,
      maxAffectedRows: 2,
    }))
    assert.equal(results[0].ok, true)
    assert.deepEqual(await values(), [1, 2, 3])
  } finally {
    await cleanup()
  }
})
