/**
 * 驱动加固回归（F3）：SQLite 事务残留 / int64、JSON 导入大整数、PG 扩展协议与会话复位、
 * MySQL 会话状态泄漏销毁、describe 主键归一为 'PK'。
 *
 * 本机没有真实 MySQL / PostgreSQL：两种网络驱动用假驱动注入，只断言「传给驱动的参数与选项」
 * 以及「从驱动回复到结果的处理」；SQLite 用真实 `node:sqlite` + 临时文件。
 * 未实测项（MySQL / PG 真实服务端行为）在测试名与报告里标注。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSqliteAdapter } from '../src/host/drivers/sqlite.ts'
import { createMysqlAdapter } from '../src/host/drivers/mysql.ts'
import { createPostgresAdapter } from '../src/host/drivers/postgres.ts'
import { createDataService } from '../src/host/data.ts'
import { coerceRow, parseJsonText } from '../src/host/values.ts'
import { DbError } from '../src/host/errors.ts'

/** 连接记录工厂。 */
function record(type, overrides = {}) {
  return {
    id: `hardening_${type}`,
    name: `hardening-${type}`,
    type,
    allowWrites: true,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  }
}

/** 默认的 runStatements 选项：单条语句、事务包裹。 */
function statementOptions(sql, overrides = {}) {
  return {
    statements: [{ sql }],
    useTransaction: true,
    stopOnError: true,
    maxRows: 50,
    timeoutMs: 10000,
    ...overrides,
  }
}

/** 断言异步 / 同步调用抛出的错误码。 */
async function rejectsCode(fn, code) {
  await assert.rejects(fn, error => error instanceof DbError && error.code === code)
}

// ---------------------------------------------------------------------------
// JSON 大整数：解析阶段就保住原始数字
// ---------------------------------------------------------------------------

test('values：parseJsonText 把超 2^53-1 的整数字面量保留为字符串，其余类型不变', () => {
  const parsed = parseJsonText(
    '{"big":9007199254740993,"small":42,"float":1.5,"exp":1e3,'
    + '"negative":-9007199254740993,"text":"9007199254740993"}',
  )
  assert.deepEqual(parsed, {
    big: '9007199254740993',
    small: 42,
    float: 1.5,
    exp: 1000,
    negative: '-9007199254740993',
    text: '9007199254740993',
  })
})

test('values：parseJsonText 只改整数字面量，字符串内容与对象键原样保留', () => {
  const parsed = parseJsonText('[{"9007199254740993":"-9007199254740993","id":9007199254740993}]')
  assert.deepEqual(parsed, [{ '9007199254740993': '-9007199254740993', id: '9007199254740993' }])
  // 语法错误照常抛出，由调用方转成 INVALID_INPUT。
  assert.throws(() => parseJsonText('{bad json'), SyntaxError)
  // 恰好等于安全整数上界的值仍是 number。
  assert.equal(parseJsonText('9007199254740991'), 9007199254740991)
})

test('values：JSON 导入的大整数经 coerceRow 后按字符串落到 SQLite，读回数值不变', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hardening-json-'))
  const file = join(dir, 'import.db')
  const adapter = createSqliteAdapter(record('sqlite', { host: file }))
  try {
    await adapter.runStatements(statementOptions('CREATE TABLE big (id INTEGER PRIMARY KEY, v INTEGER)'))
    const source = parseJsonText('[{"id":1,"v":9007199254740993}]')
    const row = coerceRow(source[0], [
      { name: 'id', dataType: 'INTEGER', nullable: false, defaultValue: null, key: 'PK', position: 1 },
      { name: 'v', dataType: 'INTEGER', nullable: true, defaultValue: null, key: null, position: 2 },
    ], 'sqlite')
    // 安全范围外的整数保留字符串，SQLite 的整数亲和性再无损转成 INTEGER。
    assert.equal(row.v, '9007199254740993')
    const inserted = await adapter.runStatements({
      statements: [{ sql: 'INSERT INTO big (id, v) VALUES (?, ?)', params: [row.id, row.v] }],
      useTransaction: true,
      stopOnError: true,
      maxRows: 50,
      timeoutMs: 10000,
    })
    assert.equal(inserted[0].ok, true)
    const selected = await adapter.runStatements(statementOptions('SELECT v FROM big'))
    assert.deepEqual(selected[0].rows, [['9007199254740993']])
  } finally {
    await adapter.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('JSON 导入端到端：data-sql 的 parseJsonSource 走 parseJsonText 后参数保留原始大整数', async () => {
  /** 假 SQL 适配器：只记录 runStatements 收到的语句与参数。 */
  const adapter = {
    type: 'sqlite',
    calls: [],
    async test() {
      return { serverVersion: '3', latencyMs: 1 }
    },
    async listDatabases() {
      return [{ name: 'main' }]
    },
    async listSchemas() {
      return [{ name: 'main' }]
    },
    async listTables() {
      return []
    },
    async describe() {
      return {
        columns: [{ name: 'id', dataType: 'INTEGER', nullable: false, defaultValue: null, key: 'PK', position: 1 }],
        indexes: [{ name: 'PRIMARY', unique: true, primary: true, columns: ['id'] }],
        foreignKeys: [],
      }
    },
    async runStatements(options) {
      adapter.calls.push(options)
      return options.statements.map((_, index) => ({ index, ok: true, affectedRows: 1, durationMs: 1 }))
    },
    async close() {},
  }
  const connection = record('sqlite', { host: '/private/tmp/unused.db' })
  const data = createDataService({
    connections: { requireRecord: () => connection },
    pool: { run: async (_record, task) => await task(adapter) },
    history: { add: async () => {} },
    now: () => 0,
  })
  const result = await data.importRows({
    connectionId: connection.id,
    database: 'main',
    table: 'big',
    format: 'json',
    text: '[{"id":9007199254740993}]',
  })
  assert.equal(result.ok, true)
  const statement = adapter.calls[0].statements[0]
  // JSON.parse 直接解析会得到 9007199254740992；这里必须保持原始数字文本。
  assert.deepEqual(statement.params, ['9007199254740993'])
})

// ---------------------------------------------------------------------------
// SQLite：int64 读取 / COMMIT 失败后丢弃 worker / per-request 只读
// ---------------------------------------------------------------------------

/** 建一个真实 SQLite 临时库并返回适配器与清理函数。 */
async function sqliteHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hardening-sqlite-'))
  const file = join(dir, 'test.db')
  const adapter = createSqliteAdapter(record('sqlite', { host: file }))
  return {
    dir,
    file,
    adapter,
    async cleanup() {
      await adapter.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('SQLite：int64 读取不再失败，超安全范围按字符串无损返回，小整数仍是 number', async () => {
  const { adapter, cleanup } = await sqliteHarness()
  try {
    await adapter.runStatements(statementOptions('CREATE TABLE big (id INTEGER PRIMARY KEY, v INTEGER)'))
    await adapter.runStatements(statementOptions('INSERT INTO big (id, v) VALUES (1, 9007199254740993)'))
    const result = await adapter.runStatements(statementOptions('SELECT id, v FROM big'))
    assert.equal(result[0].ok, true)
    // 小整数保持 number；超出 2^53-1 的按字符串返回，数值一位不差。
    assert.equal(typeof result[0].rows[0][0], 'number')
    assert.equal(result[0].rows[0][0], 1)
    assert.equal(result[0].rows[0][1], '9007199254740993')
    // 表分页 / describe 同样不应该被 int64 弄挂。
    const description = await adapter.describe({ table: 'big' })
    assert.equal(description.columns[1].name, 'v')
  } finally {
    await cleanup()
  }
})

test('SQLite：COMMIT 失败后丢弃 worker，下一次事务可用且没有泄漏的未提交事务', async () => {
  const { adapter, file, cleanup } = await sqliteHarness()
  try {
    await adapter.runStatements(statementOptions('CREATE TABLE parent (id INTEGER PRIMARY KEY)'))
    await adapter.runStatements(statementOptions(
      'CREATE TABLE child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id))',
    ))
    // defer_foreign_keys 让外键检查推迟到 COMMIT：COMMIT 必然失败，事务留在连接里。
    await rejectsCode(async () => {
      await adapter.runStatements({
        statements: [
          { sql: 'PRAGMA defer_foreign_keys = ON' },
          { sql: 'INSERT INTO child (id, pid) VALUES (1, 999)' },
        ],
        useTransaction: true,
        stopOnError: true,
        maxRows: 50,
        timeoutMs: 10000,
      })
    }, 'TRANSACTION_STATE_UNKNOWN')

    // 若 worker 没有被丢弃，这里会报 “cannot start a transaction within a transaction”。
    const next = await adapter.runStatements(statementOptions('INSERT INTO parent (id) VALUES (1)'))
    assert.equal(next[0].ok, true)
    // 未提交的 child 行随连接关闭被回滚，不会出现在新事务里（也没有写锁残留）。
    const child = await adapter.runStatements(statementOptions('SELECT count(*) FROM child'))
    assert.deepEqual(child[0].rows, [[0]])

    // 另开一个适配器（模拟宿主重启视角）也能读到已提交的 parent 行：没有泄漏事务。
    const second = createSqliteAdapter(record('sqlite', { host: file }))
    try {
      const rows = await second.runStatements(statementOptions('SELECT count(*) FROM parent'))
      assert.deepEqual(rows[0].rows, [[1]])
    } finally {
      await second.close()
    }
  } finally {
    await cleanup()
  }
})

test('SQLite：readOnly 请求由数据库拒绝写入，且结束后 query_only 已复位', async () => {
  const { adapter, cleanup } = await sqliteHarness()
  try {
    await adapter.runStatements(statementOptions('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)'))
    const denied = await adapter.runStatements({
      ...statementOptions("INSERT INTO t (v) VALUES ('leak')"),
      useTransaction: false,
      readOnly: true,
    })
    assert.equal(denied[0].ok, false)
    assert.match(denied[0].error.message, /readonly/i)
    // 只读兜底不能影响后续正常写入：query_only 必须已复位。
    const pragma = await adapter.runStatements(statementOptions('PRAGMA query_only', { useTransaction: false }))
    assert.deepEqual(pragma[0].rows, [[0]])
    const write = await adapter.runStatements(statementOptions("INSERT INTO t (v) VALUES ('ok')"))
    assert.equal(write[0].ok, true)
    const read = await adapter.runStatements({
      ...statementOptions('SELECT count(*) AS c FROM t'),
      useTransaction: false,
      readOnly: true,
    })
    assert.equal(read[0].ok, true)
    assert.deepEqual(read[0].rows, [[1]])
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------
// MySQL：describe 主键归一 / 会话状态泄漏销毁 / 归还前 ROLLBACK
// ---------------------------------------------------------------------------

/** 造一个最小 mysql2/promise 连接；`execute` / query('ROLLBACK') 行为可注入。 */
function fakeMysqlConnection(options = {}) {
  const calls = { execute: [], query: [], release: 0, destroy: 0 }
  const connection = {
    calls,
    async execute(command) {
      calls.execute.push(command)
      if (options.execute !== undefined) return await options.execute(command)
      return [[], []]
    },
    async query(command) {
      calls.query.push(command)
      if (options.query !== undefined) return await options.query(command)
      return [[], []]
    },
    async beginTransaction() {
      calls.query.push('BEGIN')
    },
    async commit() {
      calls.query.push('COMMIT')
    },
    async rollback() {
      calls.query.push('ROLLBACK(method)')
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

/** 造一个假 mysql2/promise 模块，固定返回同一个连接。 */
function fakeMysqlModule(connection) {
  class FakePool {
    async getConnection() {
      return connection
    }

    async end() {}
  }
  return { createPool: () => new FakePool() }
}

/** 用假驱动建一个 MySQL 适配器。 */
function mysqlAdapter(connection) {
  return createMysqlAdapter(
    record('mysql', { host: '127.0.0.1', port: 3306, database: 'app' }),
    { loadMysql: async () => fakeMysqlModule(connection) },
  )
}

test('MySQL（假驱动，未实测服务端）：describe 的 COLUMN_KEY 归一成 PK / null', async () => {
  const connection = fakeMysqlConnection({
    execute: async command => {
      if (command.sql.includes('information_schema.COLUMNS')) {
        return [[
          ['id', 'int', 'NO', null, 'PRI', 'auto_increment', '', 1],
          ['email', 'varchar(64)', 'YES', null, 'UNI', null, '', 2],
          ['name', 'varchar(64)', 'YES', null, 'MUL', null, '', 3],
          ['flag', 'int', 'YES', null, '', null, '', 4],
        ], []]
      }
      return [[], []]
    },
  })
  const adapter = mysqlAdapter(connection)
  try {
    const description = await adapter.describe({ database: 'app', table: 'users' })
    assert.deepEqual(description.columns.map(column => column.key), ['PK', null, null, null])
    // 索引信息不受影响：主键索引仍然由 indexes 的 primary 标记表达。
    assert.equal(description.columns[0].key, 'PK')
  } finally {
    await adapter.close()
  }
})

test('MySQL（假驱动，未实测服务端）：普通脚本归还前发 ROLLBACK，连接回池', async () => {
  const connection = fakeMysqlConnection()
  const adapter = mysqlAdapter(connection)
  try {
    const results = await adapter.runStatements({
      statements: [{ sql: 'UPDATE t SET v = 1 WHERE id = 1' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 50,
      timeoutMs: 5000,
    })
    assert.equal(results[0].ok, true)
    assert.equal(connection.calls.release, 1)
    assert.equal(connection.calls.destroy, 0)
    assert.equal(connection.calls.query.filter(item => item === 'ROLLBACK').length, 1)
  } finally {
    await adapter.close()
  }
})

test('MySQL（假驱动，未实测服务端）：USE / SET / LOCK / 临时表检测后销毁连接而不是归还', async () => {
  const cases = [
    'USE other_db',
    'SET autocommit = 0',
    'SET SESSION sql_mode = ""',
    'LOCK TABLES t WRITE',
    'CREATE TEMPORARY TABLE tmp (id INT)',
  ]
  for (const sql of cases) {
    const connection = fakeMysqlConnection()
    const adapter = mysqlAdapter(connection)
    try {
      const results = await adapter.runStatements({
        statements: [{ sql }],
        useTransaction: false,
        stopOnError: true,
        maxRows: 50,
        timeoutMs: 5000,
      })
      assert.equal(results[0].ok, true, sql)
      // 仍先尝试 ROLLBACK 收尾，然后销毁：会话状态无法复位。
      assert.equal(connection.calls.query.includes('ROLLBACK'), true, sql)
      assert.equal(connection.calls.destroy, 1, sql)
      assert.equal(connection.calls.release, 0, sql)
    } finally {
      await adapter.close()
    }
  }
})

test('MySQL（假驱动，未实测服务端）：兜底 ROLLBACK 失败时销毁连接', async () => {
  const connection = fakeMysqlConnection({
    query: async command => {
      if (command === 'ROLLBACK') throw new Error('connection terminated unexpectedly')
      return [[], []]
    },
  })
  const adapter = mysqlAdapter(connection)
  try {
    await adapter.runStatements({
      statements: [{ sql: 'INSERT INTO t VALUES (1)' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 50,
      timeoutMs: 5000,
    })
    assert.equal(connection.calls.destroy, 1)
    assert.equal(connection.calls.release, 0)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// PostgreSQL：强制扩展协议 / 多命令切片拒绝 / DISCARD ALL / 主键归一
// ---------------------------------------------------------------------------

/** 造一个 pg 客户端；`onQuery` 可覆盖单条查询的回复（含抛错）。 */
function fakePgClient(onQuery) {
  const calls = { queries: [], configs: [], released: 0, destroyed: 0 }
  return {
    calls,
    query(textOrConfig) {
      const text = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text
      calls.queries.push(text)
      if (typeof textOrConfig === 'object' && textOrConfig !== null) calls.configs.push(textOrConfig)
      if (onQuery !== undefined) return onQuery(text, textOrConfig)
      return Promise.resolve({ rows: [], rowCount: 0 })
    },
    release(destroy) {
      calls.released += 1
      if (destroy === true) calls.destroyed += 1
    },
  }
}

/** 造一个假 pg 模块，固定返回同一个客户端。 */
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

/** 用假驱动建一个 PostgreSQL 适配器。 */
function pgAdapter(client) {
  return createPostgresAdapter(
    record('postgres', { host: '127.0.0.1', port: 5432, database: 'app' }),
    { loadPg: async () => fakePgModule(client) },
  )
}

test('PostgreSQL（假驱动，未实测服务端）：写语句强制扩展协议，且归还前执行 DISCARD ALL', async () => {
  const client = fakePgClient(() => Promise.resolve({ rows: [], rowCount: 1 }))
  const adapter = pgAdapter(client)
  try {
    const results = await adapter.runStatements({
      statements: [{ sql: 'INSERT INTO t (v) VALUES (1)' }],
      useTransaction: true,
      stopOnError: true,
      maxRows: 50,
      timeoutMs: 5000,
    })
    assert.equal(results[0].ok, true)
    const writeConfig = client.calls.configs.find(config => config.text === 'INSERT INTO t (v) VALUES (1)')
    // 无参数时 pg 会退回简单查询协议；显式 queryMode 强制走 Parse/Bind/Execute。
    assert.equal(writeConfig.queryMode, 'extended')
    assert.deepEqual(writeConfig.values, [])
    // 会话状态在事务之外复位：DISCARD ALL 必须排在 COMMIT 之后。
    assert.equal(client.calls.queries.includes('DISCARD ALL'), true)
    assert.equal(client.calls.queries.indexOf('DISCARD ALL') > client.calls.queries.indexOf('COMMIT'), true)
    assert.equal(client.calls.released, 1)
    assert.equal(client.calls.destroyed, 0)
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：\\r 行注释走私的多命令切片被前置拒绝', async () => {
  const client = fakePgClient(() => Promise.resolve({ rows: [], rowCount: 1 }))
  const adapter = pgAdapter(client)
  const smuggled = 'DELETE FROM t -- x\r; DROP TABLE victim; -- '
  try {
    const results = await adapter.runStatements({
      statements: [{ sql: smuggled }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 50,
      timeoutMs: 5000,
    })
    assert.equal(results[0].ok, false)
    assert.equal(results[0].error.code, 'MULTIPLE_STATEMENTS')
    // 走私内容一条都没有发给服务端。
    assert.equal(client.calls.queries.some(text => text.includes('DROP TABLE victim')), false)
    assert.equal(client.calls.queries.some(text => text.includes('DELETE FROM t')), false)

    // 用 \n 结束注释的多条命令同样拒绝；CRLF 与字符串里的 \r 属于单条语句，不误杀。
    const newlineSmuggle = await adapter.runStatements({
      statements: [{ sql: 'DELETE FROM t -- x\n; DROP TABLE victim; -- ' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 50,
      timeoutMs: 5000,
    })
    assert.equal(newlineSmuggle[0].error.code, 'MULTIPLE_STATEMENTS')
    const benign = await adapter.runStatements({
      statements: [
        { sql: 'DELETE FROM t -- 行注释\r\nWHERE id = 1' },
        { sql: "INSERT INTO t (v) VALUES ('a\rb')" },
      ],
      useTransaction: false,
      stopOnError: true,
      maxRows: 50,
      timeoutMs: 5000,
    })
    assert.deepEqual(benign.map(result => result.ok), [true, true])
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：合法分号 / 字符串内分号 / 注释内分号不误杀', async () => {
  const client = fakePgClient(() => Promise.resolve({ rows: [], rowCount: 1 }))
  const adapter = pgAdapter(client)
  const statements = [
    'INSERT INTO t (v) VALUES (1);',
    "INSERT INTO t (v) VALUES ('a;b')",
    'INSERT INTO t (v) VALUES (2) /* ; DROP TABLE victim; */',
    'INSERT INTO t (v) VALUES (3) -- 注释里的分号 ; 不算\n',
  ]
  try {
    const results = await adapter.runStatements({
      statements: statements.map(sql => ({ sql })),
      useTransaction: false,
      stopOnError: false,
      maxRows: 50,
      timeoutMs: 5000,
    })
    assert.deepEqual(results.map(result => result.ok), [true, true, true, true])
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：DISCARD ALL 失败时销毁连接而不是回池', async () => {
  const client = fakePgClient(text => {
    if (text === 'DISCARD ALL') throw new Error('connection terminated unexpectedly')
    return Promise.resolve({ rows: [], rowCount: 0 })
  })
  const adapter = pgAdapter(client)
  try {
    await adapter.runStatements({
      statements: [{ sql: 'INSERT INTO t (v) VALUES (1)' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 50,
      timeoutMs: 5000,
    })
    assert.equal(client.calls.destroyed, 1)
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL（假驱动，未实测服务端）：describe 的 key 是 PK，不再产出 PRI', async () => {
  const client = fakePgClient(text => {
    if (text.includes('AS "key"')) {
      return Promise.resolve({
        rows: [{
          name: 'id',
          dataType: 'integer',
          nullable: false,
          defaultValue: null,
          key: 'PK',
          comment: null,
          position: 1,
        }],
        rowCount: 1,
      })
    }
    return Promise.resolve({ rows: [], rowCount: 0 })
  })
  const adapter = pgAdapter(client)
  try {
    const description = await adapter.describe({ database: 'app', schema: 'public', table: 'users' })
    assert.equal(description.columns[0].key, 'PK')
    const columnsSql = client.calls.queries.find(text => text.includes('AS "key"'))
    assert.equal(columnsSql.includes("'PK'"), true)
    assert.equal(columnsSql.includes("'PRI'"), false)
  } finally {
    await adapter.close()
  }
})
