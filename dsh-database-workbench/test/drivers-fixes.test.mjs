/**
 * 驱动层修复回归：参数化行形状、SQLite 事务串行化、sslMode 语义、连接池排空、
 * Redis 库号 / 空串解析 / 连接态命令、错误分类、endpoint 合并与 truncated 贯穿。
 *
 * 本机没有真实 MySQL / PostgreSQL / MongoDB / Redis，除 SQLite 外的驱动都用假驱动注入，
 * 只验证「传给驱动的参数与选项」以及「从驱动回复到结果的处理」。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMysqlAdapter } from '../src/host/drivers/mysql.ts'
import { createPostgresAdapter } from '../src/host/drivers/postgres.ts'
import { createSqliteAdapter } from '../src/host/drivers/sqlite.ts'
import { createMongoAdapter } from '../src/host/drivers/mongodb.ts'
import { createRedisAdapter } from '../src/host/drivers/redis.ts'
import { addIpv6Brackets, resolveNetworkEndpoint, stripIpv6Brackets } from '../src/host/drivers/endpoint.ts'
import { wrapDriverError } from '../src/host/drivers/errors.ts'
import { createLikeMatcher } from '../src/host/drivers/like.ts'
import { isTlsUnsupportedError } from '../src/host/drivers/ssl.ts'
import { createPoolManager } from '../src/host/pool.ts'
import { DbError } from '../src/host/errors.ts'
import {
  classifyRedisCommand,
  isConnectionStateCommand,
  parseCommandLine,
} from '../src/host/redis/commands.ts'

/** 连接记录工厂：默认不带 sslMode，便于验证「URL query 兜底」。 */
function record(type, overrides = {}) {
  return {
    id: `c_${type}0000001`,
    name: `t-${type}`,
    type,
    allowWrites: false,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  }
}

/** 断言异步 / 同步调用抛出的错误码。 */
async function rejectsCode(fn, code) {
  await assert.rejects(fn, error => error instanceof DbError && error.code === code)
}

// ---------------------------------------------------------------------------
// MySQL：行形状、SSL 选项、超时销毁、只读事务、事务失败语义
// ---------------------------------------------------------------------------

/** 造一个最小 mysql2/promise 连接（promise 方法 + 原始 stream 入口）。 */
function fakeMysqlConnection(options = {}) {
  const calls = {
    execute: [],
    query: [],
    beginTransaction: 0,
    readOnlyStart: 0,
    commit: 0,
    rollback: 0,
    release: 0,
    destroy: 0,
  }
  const connection = {
    calls,
    connection: {
      query(command) {
        const handle = new EventEmitter()
        const stream = new EventEmitter()
        handle.stream = () => stream
        setImmediate(() => {
          handle.emit('fields', options.streamFields ?? [{ name: 'version', typeName: 'VAR_STRING' }])
          for (const row of options.streamRows ?? [['8.0.0']]) stream.emit('data', row)
          stream.emit('end')
        })
        return handle
      },
    },
    async execute(command) {
      calls.execute.push(command)
      if (options.execute !== undefined) return await options.execute(command)
      return [[], []]
    },
    async query(command) {
      if (typeof command === 'string') {
        calls.query.push(command)
        if (command.startsWith('START TRANSACTION')) calls.readOnlyStart += 1
        if (command === 'COMMIT') calls.commit += 1
        if (command === 'ROLLBACK') calls.rollback += 1
        return [[], []]
      }
      calls.query.push(command)
      if (options.query !== undefined) return await options.query(command)
      return [[], []]
    },
    async beginTransaction() {
      calls.beginTransaction += 1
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

/** 造一个假 mysql2/promise 模块；记录每次 createPool 的选项与连接。 */
function fakeMysqlModule(options = {}) {
  const pools = []
  const connections = []
  class FakePool {
    constructor(poolOptions) {
      this.options = poolOptions
      this.ended = false
      pools.push(this)
    }

    async getConnection() {
      if (options.getConnection !== undefined) return await options.getConnection(this, pools)
      const connection = options.connection ?? fakeMysqlConnection()
      connections.push(connection)
      return connection
    }

    async end() {
      this.ended = true
    }
  }
  return { module: { createPool: poolOptions => new FakePool(poolOptions) }, pools, connections }
}

/** 用假驱动建一个 MySQL 适配器。 */
function mysqlAdapter(module, overrides = {}) {
  return createMysqlAdapter(record('mysql', { host: '127.0.0.1', port: 3306, database: 'app', ...overrides }), {
    loadMysql: async () => module,
  })
}

test('MySQL：参数化 execute 带 rowsAsArray，行按数组交给 buildResult', async () => {
  const fake = fakeMysqlModule({
    connection: fakeMysqlConnection({
      execute: async () => [
        [['users', 'BASE TABLE'], ['user_view', 'VIEW']],
        [{ name: 'name', typeName: 'VAR_STRING' }, { name: 'type', typeName: 'VAR_STRING' }],
      ],
    }),
  })
  const adapter = mysqlAdapter(fake.module)
  try {
    const tables = await adapter.listTables({ database: 'app' })
    assert.deepEqual(tables.map(table => table.name), ['users', 'user_view'])
    assert.deepEqual(tables.map(table => table.kind), ['table', 'view'])
    const command = fake.connections[0].calls.execute[0]
    assert.equal(command.rowsAsArray, true)
    assert.deepEqual(command.values, ['app'])
  } finally {
    await adapter.close()
  }
})

test('MySQL：无参查询从原始连接流式读取（promise 连接的 query 没有 stream）', async () => {
  const fake = fakeMysqlModule()
  const adapter = mysqlAdapter(fake.module)
  try {
    const info = await adapter.test()
    assert.equal(info.serverVersion, '8.0.0')
  } finally {
    await adapter.close()
  }
})

test('MySQL：StatementResult 保留 truncated / hasMore', async () => {
  const fake = fakeMysqlModule({
    connection: fakeMysqlConnection({
      execute: async () => [
        [['a'], ['b']],
        [{ name: 'n', typeName: 'VAR_STRING' }],
      ],
    }),
  })
  const adapter = mysqlAdapter(fake.module)
  try {
    const results = await adapter.runStatements({
      statements: [{ sql: 'SELECT n FROM t WHERE n = ?', params: ['a'] }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 1,
      timeoutMs: 5000,
    })
    assert.equal(results[0].ok, true)
    assert.equal(results[0].rowCount, 1)
    assert.equal(results[0].truncated, false)
    assert.equal(results[0].hasMore, true)
  } finally {
    await adapter.close()
  }
})

test('MySQL：sslMode → mysql2 的 ssl 选项（verify-full 额外校验主机名）', async () => {
  const cases = [
    ['disable', undefined],
    ['prefer', { rejectUnauthorized: false }],
    ['require', { rejectUnauthorized: false }],
    ['verify-full', { rejectUnauthorized: true, verifyIdentity: true }],
  ]
  for (const [sslMode, expected] of cases) {
    const fake = fakeMysqlModule()
    const adapter = mysqlAdapter(fake.module, { sslMode })
    try {
      await adapter.test()
      assert.deepEqual(fake.pools[0].options.ssl, expected, `sslMode=${sslMode}`)
    } finally {
      await adapter.close()
    }
  }
})

test('MySQL：prefer 只在服务器不支持 TLS 时回落一次明文', async () => {
  const fake = fakeMysqlModule({
    getConnection: async pool => {
      if (pool.options.ssl !== undefined) {
        const error = new Error('Server does not support secure connection')
        error.code = 'HANDSHAKE_NO_SSL_SUPPORT'
        throw error
      }
      return fakeMysqlConnection()
    },
  })
  const adapter = mysqlAdapter(fake.module, { sslMode: 'prefer' })
  try {
    const info = await adapter.test()
    assert.equal(info.serverVersion, '8.0.0')
    assert.equal(fake.pools.length, 2)
    assert.notEqual(fake.pools[0].options.ssl, undefined)
    assert.equal(fake.pools[1].options.ssl, undefined)
  } finally {
    await adapter.close()
  }
})

test('MySQL：认证错误不触发 TLS 回落', async () => {
  const fake = fakeMysqlModule({
    getConnection: async () => {
      const error = new Error('Access denied for user')
      error.code = 'ER_ACCESS_DENIED_ERROR'
      throw error
    },
  })
  const adapter = mysqlAdapter(fake.module, { sslMode: 'prefer' })
  try {
    await rejectsCode(() => adapter.test(), 'AUTH_FAILED')
    assert.equal(fake.pools.length, 1)
  } finally {
    await adapter.close()
  }
})

test('MySQL：查询超时 destroy 连接而不是 release 回池', async () => {
  const connection = fakeMysqlConnection({
    execute: async () => {
      const error = new Error('Query inactivity timeout')
      error.code = 'PROTOCOL_SEQUENCE_TIMEOUT'
      throw error
    },
  })
  const fake = fakeMysqlModule({ connection })
  const adapter = mysqlAdapter(fake.module, { allowWrites: true })
  try {
    const results = await adapter.runStatements({
      statements: [{ sql: 'SELECT SLEEP(60)', params: [1] }],
      useTransaction: true,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 50,
    })
    assert.equal(results[0].ok, false)
    assert.equal(results[0].error.code, 'TIMEOUT')
    assert.equal(connection.calls.destroy >= 1, true)
    assert.equal(connection.calls.release, 0)
    assert.equal(connection.calls.rollback, 0)
  } finally {
    await adapter.close()
  }
})

test('MySQL：readOnly 用 START TRANSACTION READ ONLY 包裹并提交', async () => {
  const connection = fakeMysqlConnection()
  const fake = fakeMysqlModule({ connection })
  const adapter = mysqlAdapter(fake.module, { allowWrites: true })
  try {
    const results = await adapter.runStatements({
      statements: [{ sql: 'INSERT INTO t VALUES (1)' }],
      useTransaction: false,
      readOnly: true,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.equal(results[0].ok, true)
    assert.equal(connection.calls.readOnlyStart, 1)
    assert.equal(connection.calls.beginTransaction, 0)
    assert.equal(connection.calls.commit, 1)
    assert.equal(connection.calls.release, 1)
  } finally {
    await adapter.close()
  }
})

test('MySQL：stopOnError=false 时事务里任一条失败仍整体回滚', async () => {
  let executed = 0
  const connection = fakeMysqlConnection({
    execute: async () => {
      executed += 1
      if (executed === 2) throw new Error('bad statement')
      return [[], []]
    },
  })
  const fake = fakeMysqlModule({ connection })
  const adapter = mysqlAdapter(fake.module, { allowWrites: true })
  try {
    const results = await adapter.runStatements({
      statements: [
        { sql: 'INSERT INTO t VALUES (1)', params: [1] },
        { sql: 'INSERT INTO missing VALUES (2)', params: [2] },
        { sql: 'INSERT INTO t VALUES (3)', params: [3] },
      ],
      useTransaction: true,
      stopOnError: false,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.equal(results.length, 3)
    assert.deepEqual(results.map(item => item.ok), [true, false, true])
    // 1 次是事务内语句失败后的整体回滚，另 1 次是归还连接前的兜底 ROLLBACK（P2-10）。
    assert.equal(connection.calls.rollback, 2)
    assert.equal(connection.calls.commit, 0)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// SQLite：真实并发事务串行化、失败回滚、truncated、worker 失效重建
// ---------------------------------------------------------------------------

/** 建一个真实 SQLite 临时库并返回适配器。 */
async function sqliteHarness(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-drivers-sqlite-'))
  const file = join(dir, 'test.db')
  const adapter = createSqliteAdapter(record('sqlite', { host: file, allowWrites: true, ...overrides }))
  const setup = await adapter.runStatements({
    statements: [{ sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER NOT NULL)' }],
    useTransaction: true,
    stopOnError: true,
    maxRows: 10,
    timeoutMs: 10000,
  })
  assert.equal(setup[0].ok, true)
  return {
    adapter,
    async cleanup() {
      await adapter.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** 足够慢、能把事务窗口拉开的只读语句。 */
const SLOW_SELECT = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1500000) SELECT sum(x) FROM c'

test('SQLite：并发事务串行化，B 不会插进 A 的 BEGIN…COMMIT', async () => {
  const { adapter, cleanup } = await sqliteHarness()
  try {
    const a = adapter.runStatements({
      statements: [{ sql: 'INSERT INTO t (v) VALUES (1)' }, { sql: SLOW_SELECT }],
      useTransaction: true,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 30000,
    })
    const b = adapter.runStatements({
      statements: [{ sql: 'INSERT INTO t (v) VALUES (2)' }],
      useTransaction: true,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 30000,
    })
    const [resultsA, resultsB] = await Promise.all([a, b])
    assert.deepEqual(resultsA.map(item => item.ok), [true, true])
    assert.deepEqual(resultsB.map(item => item.ok), [true])
    for (const result of [...resultsA, ...resultsB]) {
      assert.equal(/cannot start a transaction within a transaction/i.test(result.error?.message ?? ''), false)
    }
    const rows = await adapter.runStatements({
      statements: [{ sql: 'SELECT v FROM t ORDER BY v' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.deepEqual(rows[0].rows, [[1], [2]])
  } finally {
    await cleanup()
  }
})

test('SQLite：stopOnError=false 时事务里任一条失败仍整体回滚', async () => {
  const { adapter, cleanup } = await sqliteHarness()
  try {
    const results = await adapter.runStatements({
      statements: [
        { sql: 'INSERT INTO t (v) VALUES (10)' },
        { sql: 'INSERT INTO missing_table (v) VALUES (1)' },
        { sql: 'INSERT INTO t (v) VALUES (11)' },
      ],
      useTransaction: true,
      stopOnError: false,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.equal(results.length, 3)
    assert.equal(results[1].ok, false)
    const remaining = await adapter.runStatements({
      statements: [{ sql: 'SELECT count(*) FROM t WHERE v IN (10, 11)' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.deepEqual(remaining[0].rows, [[0]])
  } finally {
    await cleanup()
  }
})

test('SQLite：StatementResult 保留 truncated / hasMore', async () => {
  const { adapter, cleanup } = await sqliteHarness()
  try {
    const seeded = await adapter.runStatements({
      statements: [{ sql: 'INSERT INTO t (v) VALUES (1), (2), (3)' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.equal(seeded[0].ok, true)
    const page = await adapter.runStatements({
      statements: [{ sql: 'SELECT v FROM t ORDER BY v' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 2,
      timeoutMs: 5000,
    })
    assert.equal(page[0].rowCount, 2)
    assert.equal(page[0].truncated, false)
    assert.equal(page[0].hasMore, true)
  } finally {
    await cleanup()
  }
})

test('SQLite：worker 自行失效后清掉缓存实例并重建', async () => {
  const workers = []
  const adapter = createSqliteAdapter(record('sqlite', { host: '/tmp/ignored.db' }), {
    createSqliteWorker: () => {
      const listeners = []
      const worker = {
        lost: 0,
        terminated: 0,
        request: async message => {
          if (message.op === 'open') return {}
          if (message.op === 'statement') {
            return { kind: 'rows', columns: [{ name: 'n', dataType: 'INTEGER' }], rows: [[1]], truncated: false }
          }
          return {}
        },
        terminate: async () => {
          worker.terminated += 1
        },
        onLost: listener => listeners.push(listener),
        lose() {
          worker.lost += 1
          for (const listener of listeners) listener(new Error('boom'))
        },
      }
      workers.push(worker)
      return worker
    },
  })
  try {
    await adapter.test()
    assert.equal(workers.length, 1)
    workers[0].lose()
    await adapter.test()
    assert.equal(workers.length, 2)
    assert.equal(workers[0].terminated, 0)
  } finally {
    await adapter.close()
  }
})

test('SQLite：语句超时会终止实例，下一次请求重建', async () => {
  const { adapter, cleanup } = await sqliteHarness()
  try {
    const results = await adapter.runStatements({
      statements: [{ sql: SLOW_SELECT }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5,
    })
    assert.equal(results[0].ok, false)
    assert.equal(results[0].error.code, 'TIMEOUT')
    // 超时后实例被丢弃，下一次请求能重建并成功。
    const info = await adapter.test()
    assert.equal(typeof info.serverVersion, 'string')
    assert.equal(info.serverVersion.startsWith('3.'), true)
  } finally {
    await cleanup()
  }
})

// ---------------------------------------------------------------------------
// PostgreSQL：池排空 / LRU 淘汰、prefer 回落、readOnly、truncated
// ---------------------------------------------------------------------------

/** 造一个 pg 客户端；`onQuery` 可覆盖单条 SQL 的回复。 */
function fakePgClient(onQuery) {
  const calls = { queries: [], released: 0, destroyed: 0 }
  return {
    calls,
    query(textOrConfig) {
      const text = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text
      calls.queries.push(text)
      if (onQuery !== undefined) {
        // 游标入口必须同步返回 Cursor 实例（真实 pg 也是这样）。
        const handled = onQuery(text, textOrConfig)
        if (handled !== undefined) return handled
      }
      if (text.startsWith('SELECT datname')) return Promise.resolve({ rows: [{ datname: 'app' }], rowCount: 1 })
      return Promise.resolve({ rows: [], rowCount: 0 })
    },
    release(destroy) {
      calls.released += 1
      if (destroy === true) calls.destroyed += 1
    },
  }
}

/** 造一个假 pg 模块；`connect` 可覆写连接行为。 */
function fakePgModule(options = {}) {
  const pools = []
  class FakePool {
    constructor(config) {
      this.config = config
      this.ended = false
      pools.push(this)
    }

    on() {}

    async connect() {
      if (options.connect !== undefined) return await options.connect(this, pools)
      return fakePgClient()
    }

    async end() {
      this.ended = true
    }
  }
  return { module: { Pool: FakePool }, pools }
}

/** pg-cursor 假实现：第一次 read 返回一行，第二次返回空。 */
class FakePgCursor {
  constructor(text) {
    this.text = text
    this.done = false
    this.closed = false
    this.fields = [{ name: 'n', dataTypeID: 23 }]
  }

  get _result() {
    return { fields: this.fields }
  }

  async read() {
    if (this.done) return []
    this.done = true
    return [[1]]
  }

  async close() {
    this.closed = true
  }
}

/** 造一个 PostgreSQL 适配器；游标默认用假实现。 */
function pgAdapter(module, overrides = {}) {
  return createPostgresAdapter(record('postgres', { host: '127.0.0.1', port: 5432, database: 'app', ...overrides }), {
    loadPg: async () => module,
    loadPgCursor: async () => ({ default: FakePgCursor }),
  })
}

test('PostgreSQL：sslMode → pg 的 ssl 选项（verify-full 才校验证书）', async () => {
  const cases = [
    ['disable', false],
    ['prefer', { rejectUnauthorized: false }],
    ['require', { rejectUnauthorized: false }],
    ['verify-full', { rejectUnauthorized: true }],
  ]
  for (const [sslMode, expected] of cases) {
    const fake = fakePgModule()
    const adapter = pgAdapter(fake.module, { sslMode })
    try {
      const databases = await adapter.listDatabases()
      assert.deepEqual(databases, [{ name: 'app' }])
      assert.deepEqual(fake.pools[0].config.ssl, expected, `sslMode=${sslMode}`)
    } finally {
      await adapter.close()
    }
  }
})

test('PostgreSQL：prefer 在服务器不支持 TLS 时回落明文一次', async () => {
  const fake = fakePgModule({
    connect: async pool => {
      if (pool.config.ssl !== false) throw new Error('The server does not support SSL connections')
      return fakePgClient()
    },
  })
  const adapter = pgAdapter(fake.module, { sslMode: 'prefer' })
  try {
    const databases = await adapter.listDatabases()
    assert.deepEqual(databases, [{ name: 'app' }])
    assert.equal(fake.pools.length, 2)
    assert.notEqual(fake.pools[0].config.ssl, false)
    assert.equal(fake.pools[1].config.ssl, false)
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL：readOnly 用 BEGIN READ ONLY 包裹并提交', async () => {
  const client = fakePgClient((text, config) => {
    if (config instanceof FakePgCursor) return config
    return undefined
  })
  const fake = fakePgModule({ connect: async () => client })
  const adapter = pgAdapter(fake.module)
  try {
    const results = await adapter.runStatements({
      statements: [{ sql: 'SELECT 1 AS n' }],
      useTransaction: false,
      readOnly: true,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.equal(results[0].ok, true)
    assert.deepEqual(results[0].rows, [[1]])
    assert.notEqual(results[0].hasMore, true)
    assert.deepEqual(client.calls.queries[0], 'BEGIN READ ONLY')
    assert.equal(client.calls.queries.includes('COMMIT'), true)
    assert.equal(client.calls.queries.includes('BEGIN'), false)
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL：StatementResult 保留 hasMore（读满 maxRows+1 行）', async () => {
  class TwoRowCursor extends FakePgCursor {
    constructor(text) {
      super(text)
      this.round = 0
    }

    async read() {
      this.round += 1
      if (this.round === 1) return [[1], [2]]
      return []
    }
  }
  const client = fakePgClient((text, config) => {
    if (config instanceof TwoRowCursor) return config
    return undefined
  })
  const fake = fakePgModule({ connect: async () => client })
  const adapter = createPostgresAdapter(
    record('postgres', { host: '127.0.0.1', database: 'app' }),
    { loadPg: async () => fake.module, loadPgCursor: async () => ({ default: TwoRowCursor }) },
  )
  try {
    const results = await adapter.runStatements({
      statements: [{ sql: 'SELECT n FROM t' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 1,
      timeoutMs: 5000,
    })
    assert.equal(results[0].rowCount, 1)
    assert.equal(results[0].hasMore, true)
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL：超过 MAX_POOLS 时淘汰最旧池；在途池等排空再 end', async () => {
  let releaseSlow
  const slow = new Promise(resolve => {
    releaseSlow = resolve
  })
  const fake = fakePgModule({
    connect: async pool => {
      const database = pool.config.database
      return fakePgClient(async text => {
        if (database === 'd0' && text.includes('information_schema.tables')) return slow
        return { rows: [], rowCount: 0 }
      })
    },
  })
  const adapter = pgAdapter(fake.module)
  try {
    const slowTable = adapter.listTables({ database: 'd0' })
    // 让 d0 先拿到连接、进入查询，再依次创建 d1…d4 触发 LRU 淘汰。
    await new Promise(resolve => setImmediate(resolve))
    for (const database of ['d1', 'd2', 'd3', 'd4']) {
      await adapter.listTables({ database })
    }
    assert.equal(fake.pools.length, 5)
    assert.equal(fake.pools[0].ended, false, '在途池不应被立即 end')
    releaseSlow({ rows: [], rowCount: 0 })
    await slowTable
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fake.pools[0].ended, true)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// MongoDB：URI（IPv6 / authSource / TLS）、prefer 回落、元数据超时
// ---------------------------------------------------------------------------

/** 造一个假 mongodb 模块：记录每个 URI，TLS URI 可被配置为连接失败。 */
function fakeMongoModule(options = {}) {
  const instances = []
  class FakeMongoClient {
    constructor(uri, clientOptions) {
      this.uri = uri
      this.options = clientOptions
      this.closed = false
      this.databases = []
      this.listCollectionsOptions = []
      instances.push(this)
    }

    async connect() {
      if (options.connect !== undefined) await options.connect(this)
    }

    async close() {
      this.closed = true
    }

    db(name) {
      const cursor = {
        toArray: async () => [{ name: 'users' }],
      }
      return {
        listCollections: (filter, listOptions) => {
          this.listCollectionsOptions.push(listOptions)
          return cursor
        },
        admin: () => ({
          listDatabases: async () => ({ databases: [{ name: 'admin' }] }),
        }),
        collection: () => ({
          indexes: async indexOptions => {
            this.indexOptions = indexOptions
            return [{ name: '_id_', key: { _id: 1 }, unique: true }]
          },
          estimatedDocumentCount: async countOptions => {
            this.countOptions = countOptions
            return 3
          },
        }),
      }
    }
  }
  return {
    module: {
      MongoClient: FakeMongoClient,
      BSON: { EJSON: { serialize: value => value, deserialize: value => value } },
    },
    instances,
  }
}

/** 用假驱动建一个 MongoDB 适配器。 */
function mongoAdapter(module, overrides = {}) {
  return createMongoAdapter(record('mongodb', { host: '127.0.0.1', port: 27017, ...overrides }), {
    loadMongo: async () => module,
  })
}

test('MongoDB：URL 的 authSource / tls 合并进连接参数，IPv6 保留方括号', async () => {
  const fake = fakeMongoModule()
  const adapter = mongoAdapter(fake.module, {
    url: 'mongodb://[::1]:27017/app?authSource=admin&tls=false',
  })
  try {
    const databases = await adapter.listDatabases()
    assert.deepEqual(databases, [{ name: 'admin' }])
    assert.equal(fake.instances.length, 1)
    const uri = fake.instances[0].uri
    assert.equal(uri.includes('[::1]'), true)
    assert.equal(uri.includes('authSource=admin'), true)
    assert.equal(/[?&]tls=false/.test(uri), true)
  } finally {
    await adapter.close()
  }
})

test('MongoDB：prefer 先 TLS，服务器不支持时回落明文一次', async () => {
  const fake = fakeMongoModule({
    connect: async client => {
      if (/[?&]tls=true/.test(client.uri)) {
        const error = new Error('wrong version number')
        error.name = 'MongoNetworkError'
        throw error
      }
    },
  })
  const adapter = mongoAdapter(fake.module, { url: 'mongodb://127.0.0.1:27017/app' })
  try {
    const databases = await adapter.listDatabases()
    assert.deepEqual(databases, [{ name: 'admin' }])
    assert.equal(fake.instances.length, 2)
    assert.equal(/[?&]tls=true/.test(fake.instances[0].uri), true)
    assert.equal(/[?&]tls=false/.test(fake.instances[1].uri), true)
  } finally {
    await adapter.close()
  }
})

test('MongoDB：无 URL 时按 host 补 IPv6 方括号', async () => {
  const fake = fakeMongoModule()
  const adapter = mongoAdapter(fake.module, { host: '::1' })
  try {
    await adapter.listDatabases()
    assert.equal(fake.instances[0].uri.startsWith('mongodb://[::1]:27017'), true)
  } finally {
    await adapter.close()
  }
})

test('MongoDB：listTables / describe 的元数据查询带命令级超时', async () => {
  const fake = fakeMongoModule()
  const adapter = mongoAdapter(fake.module, { url: 'mongodb://127.0.0.1:27017/app?tls=false' })
  try {
    const tables = await adapter.listTables({ database: 'app' })
    assert.deepEqual(tables.map(table => table.name), ['users'])
    const listOptions = fake.instances[0].listCollectionsOptions[0]
    assert.equal(typeof listOptions.maxTimeMS, 'number')
    assert.equal(listOptions.signal instanceof AbortSignal, true)

    const description = await adapter.describe({ database: 'app', table: 'users' })
    assert.equal(description.indexes.length, 1)
    assert.equal(typeof fake.instances[0].indexOptions.maxTimeMS, 'number')
    assert.equal(typeof fake.instances[0].countOptions.maxTimeMS, 'number')
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// Redis：库号校验、空串解析、TLS 语义、连接态命令丢弃客户端、命令超时参数
// ---------------------------------------------------------------------------

/** 造一个假 ioredis 模块；记录实例与构造选项。 */
function fakeRedisModule(options = {}) {
  const instances = []
  class FakeRedis {
    constructor(arg, constructorOptions) {
      this.arg = arg
      this.options = typeof arg === 'object' && arg !== null ? arg : constructorOptions
      this.status = 'wait'
      this.calls = []
      this.disconnects = 0
      instances.push(this)
    }

    on() {
      return this
    }

    async connect() {
      this.status = 'ready'
      if (options.connect !== undefined) await options.connect(this)
    }

    async call(...tokens) {
      this.calls.push(tokens)
      if (options.call !== undefined) return await options.call(this, tokens)
      const name = String(tokens[0]).toUpperCase()
      if (name === 'AUTH') return 'OK'
      if (name === 'PING') return 'PONG'
      return null
    }

    async ping() {
      this.calls.push(['PING'])
      return 'PONG'
    }

    async info() {
      return 'redis_version:7.2.0\r\n'
    }

    disconnect() {
      this.disconnects += 1
      this.status = 'end'
    }
  }
  return { module: { default: FakeRedis }, instances }
}

/** 用假驱动建一个 Redis 适配器。 */
function redisAdapter(module, overrides = {}) {
  return createRedisAdapter(record('redis', { host: '127.0.0.1', port: 6379, database: '0', ...overrides }), {
    loadRedis: async () => module,
  })
}

test('Redis：库号越界 / 非法报 INVALID_INPUT，不再静默截断', async () => {
  const fake = fakeRedisModule()
  const adapter = redisAdapter(fake.module)
  try {
    await rejectsCode(() => adapter.listSchemas('20'), 'INVALID_INPUT')
    await rejectsCode(() => adapter.listSchemas('-1'), 'INVALID_INPUT')
    await rejectsCode(() => adapter.listSchemas('abc'), 'INVALID_INPUT')
    await rejectsCode(
      () => adapter.keyspace.scan({ database: '99', pattern: '*', cursor: '0', count: 10 }),
      'INVALID_INPUT',
    )
    assert.equal(fake.instances.length, 0, '校验失败不应建立连接')
  } finally {
    await adapter.close()
  }
})

test('Redis：URL 里的库号同样校验', async () => {
  const fake = fakeRedisModule()
  const adapter = redisAdapter(fake.module, { url: 'redis://127.0.0.1:6379/20', database: undefined })
  try {
    await rejectsCode(() => adapter.listSchemas(), 'INVALID_INPUT')
  } finally {
    await adapter.close()
  }
})

test('Redis：sslMode 覆盖 URL 的 TLS 设置', async () => {
  const cases = [
    ['disable', 'redis://127.0.0.1:6379/0', false],
    ['disable', 'rediss://127.0.0.1:6379/0', false],
    ['prefer', 'redis://127.0.0.1:6379/0', false],
    ['prefer', 'rediss://127.0.0.1:6379/0', { rejectUnauthorized: false }],
    ['require', 'redis://127.0.0.1:6379/0', { rejectUnauthorized: false }],
    ['verify-full', 'rediss://127.0.0.1:6379/0', { rejectUnauthorized: true }],
  ]
  for (const [sslMode, url, expected] of cases) {
    const fake = fakeRedisModule()
    const adapter = redisAdapter(fake.module, { sslMode, url, database: undefined })
    try {
      const info = await adapter.test()
      assert.equal(info.serverVersion, 'Redis 7.2.0')
      assert.deepEqual(fake.instances[0].options.tls, expected, `sslMode=${sslMode}`)
    } finally {
      await adapter.close()
    }
  }
})

test('Redis：prefer 跟随 URL scheme，redis:// 与未填 URL 默认明文且不尝试 TLS', async () => {
  const cases = [
    ['redis://127.0.0.1:6379/0', false],
    [undefined, false],
  ]
  for (const [url, expected] of cases) {
    const fake = fakeRedisModule()
    const adapter = redisAdapter(fake.module, {
      sslMode: 'prefer',
      ...(url === undefined ? {} : { url }),
      database: url === undefined ? '0' : undefined,
    })
    try {
      const info = await adapter.test()
      assert.equal(info.serverVersion, 'Redis 7.2.0')
      assert.equal(fake.instances.length, 1, `不应先试 TLS 再回落：${url ?? '无 URL'}`)
      assert.equal(fake.instances[0].options.tls, expected, `url=${url ?? '无 URL'}`)
    } finally {
      await adapter.close()
    }
  }
})

test('Redis：prefer + redis:// 下真实认证错误直接上抛，不回落、不超时', async () => {
  const fake = fakeRedisModule({
    connect: async () => {
      const error = new Error('WRONGPASS invalid username-password pair or user is disabled.')
      error.name = 'ReplyError'
      throw error
    },
  })
  const adapter = redisAdapter(fake.module, {
    sslMode: 'prefer',
    url: 'redis://127.0.0.1:6379/0',
    database: undefined,
  })
  try {
    await rejectsCode(() => adapter.test(), 'AUTH_FAILED')
    assert.equal(fake.instances.length, 1)
    assert.equal(fake.instances[0].options.tls, false)
  } finally {
    await adapter.close()
  }
})

test('Redis：URL 的 tls / ssl query 只用于解析 sslMode，不交给 ioredis 覆盖显式 tls', async () => {
  const cases = [
    [undefined, 'rediss://127.0.0.1:6379/0?tls=false', false],
    [undefined, 'redis://127.0.0.1:6379/0?tls=0', false],
    [undefined, 'redis://127.0.0.1:6379/0?ssl=false', false],
    [undefined, 'rediss://127.0.0.1:6379/0?sslmode=disable', false],
    [undefined, 'redis://127.0.0.1:6379/0?tls=true', { rejectUnauthorized: false }],
    // 显式字段优先于 URL query：disable 盖过 tls=true。
    ['disable', 'redis://127.0.0.1:6379/0?tls=true', false],
  ]
  for (const [sslMode, url, expected] of cases) {
    const fake = fakeRedisModule()
    const adapter = redisAdapter(fake.module, { sslMode, url, database: undefined })
    try {
      const info = await adapter.test()
      assert.equal(info.serverVersion, 'Redis 7.2.0')
      assert.equal(fake.instances.length, 1, `${sslMode} ${url}`)
      assert.deepEqual(fake.instances[0].options.tls, expected, `${sslMode} ${url}`)
      // TLS 相关 query 已从交给 ioredis 的连接串里去掉。
      assert.equal(/[?&](?:tls|ssl|ssl[-_]?mode)=/i.test(String(fake.instances[0].arg)), false, `${sslMode} ${url}`)
    } finally {
      await adapter.close()
    }
  }
})

test('Redis：prefer 在 rediss:// 服务器不支持 TLS 时回落明文一次', async () => {
  const fake = fakeRedisModule({
    connect: async client => {
      if (client.options.tls !== false) {
        const error = new Error('ERR_SSL_WRONG_VERSION_NUMBER wrong version number')
        error.code = 'ERR_SSL_WRONG_VERSION_NUMBER'
        throw error
      }
    },
  })
  const adapter = redisAdapter(fake.module, {
    sslMode: 'prefer',
    url: 'rediss://127.0.0.1:6379/0',
    database: undefined,
  })
  try {
    const info = await adapter.test()
    assert.equal(info.serverVersion, 'Redis 7.2.0')
    assert.equal(fake.instances.length, 2)
    assert.notEqual(fake.instances[0].options.tls, false)
    assert.equal(fake.instances[1].options.tls, false)
  } finally {
    await adapter.close()
  }
})

test('Redis：连接态命令执行后丢弃共享客户端，下一条命令用新连接', async () => {
  const fake = fakeRedisModule()
  const adapter = redisAdapter(fake.module)
  try {
    const auth = await adapter.keyspace.command({ tokens: ['AUTH', 'secret'], timeoutMs: 1000 })
    assert.equal(auth.reply, 'OK')
    assert.equal(fake.instances.length, 1)
    assert.equal(fake.instances[0].disconnects >= 1, true)
    const ping = await adapter.keyspace.command({ tokens: ['PING'], timeoutMs: 1000 })
    assert.equal(ping.reply, 'PONG')
    assert.equal(fake.instances.length, 2)
  } finally {
    await adapter.close()
  }
})

test('Redis：命令解析保留空字符串参数', () => {
  assert.deepEqual(parseCommandLine('SET k ""'), ['SET', 'k', ''])
  assert.deepEqual(parseCommandLine("SET k ''"), ['SET', 'k', ''])
  assert.deepEqual(parseCommandLine('SET k "a b"'), ['SET', 'k', 'a b'])
  assert.deepEqual(parseCommandLine('SET k "a\\ b"'), ['SET', 'k', 'a b'])
  assert.deepEqual(parseCommandLine('   '), [])
})

test('Redis：连接态命令判 dangerous，且标记为需要丢弃客户端', () => {
  for (const command of ['MULTI', 'EXEC', 'DISCARD', 'WATCH', 'UNWATCH', 'SUBSCRIBE', 'PSUBSCRIBE',
    'UNSUBSCRIBE', 'AUTH', 'HELLO', 'RESET', 'MONITOR', 'CLIENT', 'SLOWLOG']) {
    const tokens = [command]
    assert.equal(classifyRedisCommand(tokens), 'dangerous', command)
    assert.equal(isConnectionStateCommand(tokens), true, command)
  }
  assert.equal(classifyRedisCommand(['GET', 'k']), 'read')
  assert.equal(isConnectionStateCommand(['GET', 'k']), false)
})

// ---------------------------------------------------------------------------
// 连接池：draining（失效 / 配置变化 / dispose 都等在途任务结束再关）
// ---------------------------------------------------------------------------

/** 造一个池任务用的最小适配器。 */
function fakeAdapter(log, label) {
  return {
    type: 'sqlite',
    async close() {
      log.push(label)
    },
  }
}

/** 等一个 tick，让异步关闭有机会执行。 */
async function tick() {
  await new Promise(resolve => setImmediate(resolve))
}

test('连接池：invalidate 等在途任务结束再关闭适配器', async () => {
  const closed = []
  let sequence = 0
  const pool = createPoolManager({
    createAdapter: () => {
      sequence += 1
      return fakeAdapter(closed, sequence)
    },
  })
  let releaseTask
  const gate = new Promise(resolve => {
    releaseTask = resolve
  })
  let markStarted
  const started = new Promise(resolve => {
    markStarted = resolve
  })
  const connection = record('sqlite', { host: '/tmp/pool.db' })
  const running = pool.run(connection, async () => {
    markStarted()
    await gate
    return 'done'
  })
  await started
  const invalidation = pool.invalidate(connection.id)
  await tick()
  assert.deepEqual(closed, [], '在途任务未结束时不应关闭')
  releaseTask()
  assert.equal(await running, 'done')
  await invalidation
  assert.deepEqual(closed, [1])
  assert.equal(pool.size(), 0)
  await pool.dispose()
})

test('连接池：配置变化时新任务用新适配器，旧适配器等在途任务结束再关', async () => {
  const closed = []
  let sequence = 0
  const pool = createPoolManager({
    createAdapter: () => {
      sequence += 1
      return fakeAdapter(closed, sequence)
    },
  })
  let releaseTask
  const gate = new Promise(resolve => {
    releaseTask = resolve
  })
  let markStarted
  const started = new Promise(resolve => {
    markStarted = resolve
  })
  const first = record('sqlite', { host: '/tmp/pool-a.db', database: 'a' })
  const second = record('sqlite', { host: '/tmp/pool-a.db', database: 'b' })
  const running = pool.run(first, async () => {
    markStarted()
    await gate
    return 'first'
  })
  await started
  const switched = await pool.run(second, async adapter => adapter === undefined ? 'never' : 'second')
  assert.equal(switched, 'second')
  assert.equal(sequence, 2)
  await tick()
  assert.deepEqual(closed, [], '旧适配器仍有在途任务')
  releaseTask()
  assert.equal(await running, 'first')
  await tick()
  assert.deepEqual(closed, [1])
  await pool.dispose()
})

test('连接池：dispose 等待在途任务，之后不再接新任务', async () => {
  const closed = []
  let sequence = 0
  const pool = createPoolManager({
    createAdapter: () => {
      sequence += 1
      return fakeAdapter(closed, sequence)
    },
  })
  let releaseTask
  const gate = new Promise(resolve => {
    releaseTask = resolve
  })
  let markStarted
  const started = new Promise(resolve => {
    markStarted = resolve
  })
  const connection = record('sqlite', { host: '/tmp/pool-dispose.db' })
  const running = pool.run(connection, async () => {
    markStarted()
    await gate
    return 'ok'
  })
  await started
  const disposing = pool.dispose()
  releaseTask()
  assert.equal(await running, 'ok')
  await disposing
  assert.deepEqual(closed, [1])
  await rejectsCode(() => pool.run(connection, async () => 'x'), 'CONNECTION_FAILED')
})

// ---------------------------------------------------------------------------
// 错误分类：name / 数字 code / 消息前缀
// ---------------------------------------------------------------------------

test('错误分类：Mongo name 与数字 code', () => {
  const auth = new Error('Authentication failed.')
  auth.name = 'MongoServerError'
  auth.code = 18
  assert.equal(wrapDriverError(auth).code, 'AUTH_FAILED')

  const network = new Error('connect ECONNREFUSED')
  network.name = 'MongoNetworkError'
  assert.equal(wrapDriverError(network).code, 'CONNECTION_FAILED')
})

test('错误分类：ioredis 消息前缀', () => {
  const readonly = new Error("READONLY You can't write against a read only replica.")
  readonly.name = 'ReplyError'
  assert.equal(wrapDriverError(readonly).code, 'WRITES_DISABLED')

  const loading = new Error('LOADING Redis is loading the dataset in memory')
  loading.name = 'ReplyError'
  assert.equal(wrapDriverError(loading).code, 'BUSY')

  const wrongpass = new Error('WRONGPASS invalid username-password pair or user is disabled.')
  wrongpass.name = 'ReplyError'
  assert.equal(wrapDriverError(wrongpass).code, 'AUTH_FAILED')
})

test('错误分类：PG 断连文案与 MySQL 数字 errno', () => {
  assert.equal(
    wrapDriverError(new Error('Connection terminated unexpectedly')).code,
    'CONNECTION_FAILED',
  )
  const denied = new Error('Access denied for user')
  denied.errno = 1045
  assert.equal(wrapDriverError(denied).code, 'AUTH_FAILED')
})

// ---------------------------------------------------------------------------
// endpoint：IPv6、URL query 合并与优先级
// ---------------------------------------------------------------------------

test('endpoint：去掉 IPv6 方括号，Mongo URI 再补回', () => {
  assert.equal(stripIpv6Brackets('[::1]'), '::1')
  assert.equal(stripIpv6Brackets('::1'), '::1')
  assert.equal(addIpv6Brackets('::1'), '[::1]')
  assert.equal(addIpv6Brackets('[::1]'), '[::1]')

  const fromField = resolveNetworkEndpoint(record('postgres', { host: '[::1]', port: 5432 }))
  assert.equal(fromField.host, '::1')
  const fromUrl = resolveNetworkEndpoint(record('postgres', { url: 'postgres://[::1]:5432/app' }))
  assert.equal(fromUrl.host, '::1')
})

test('endpoint：URL query 的 schema / sslmode / authSource 合并，显式字段优先', () => {
  const inferred = resolveNetworkEndpoint(record('postgres', {
    url: 'postgres://u@db:5432/app?schema=analytics&sslmode=disable',
  }))
  assert.equal(inferred.schema, 'analytics')
  assert.equal(inferred.sslMode, 'disable')

  const explicit = resolveNetworkEndpoint(record('postgres', {
    url: 'postgres://u@db:5432/app?sslmode=disable',
    sslMode: 'verify-full',
  }))
  assert.equal(explicit.sslMode, 'verify-full')

  const mongo = resolveNetworkEndpoint(record('mongodb', {
    url: 'mongodb://db:27017/app?authSource=admin',
  }))
  assert.equal(mongo.authSource, 'admin')
})

// ---------------------------------------------------------------------------
// TLS 辅助与 prefers 语义
// ---------------------------------------------------------------------------

test('TLS 判定：不支持 TLS 才允许回落，认证 / 证书错误不回落', () => {
  const noSsl = new Error('Server does not support secure connection')
  noSsl.code = 'HANDSHAKE_NO_SSL_SUPPORT'
  assert.equal(isTlsUnsupportedError(noSsl), true)
  assert.equal(isTlsUnsupportedError(new Error('The server does not support SSL connections')), true)

  const auth = new Error('authentication failed')
  auth.name = 'MongoAuthenticationError'
  assert.equal(isTlsUnsupportedError(auth), false)

  const wrongpass = new Error('WRONGPASS invalid username-password pair')
  wrongpass.name = 'ReplyError'
  assert.equal(isTlsUnsupportedError(wrongpass), false)

  assert.equal(isTlsUnsupportedError(new Error('self-signed certificate')), false)
})

// ---------------------------------------------------------------------------
// LIKE 过滤：线性匹配，避免 % 数量放大成正则回溯
// ---------------------------------------------------------------------------

test('LIKE 过滤：通配符语义正确且按字面处理正则元字符', () => {
  const prefix = createLikeMatcher('user%')
  assert.equal(prefix('users'), true)
  assert.equal(prefix('Users'), true)
  assert.equal(prefix('admin'), false)

  const single = createLikeMatcher('user_')
  assert.equal(single('users'), true)
  assert.equal(single('user'), false)

  const literal = createLikeMatcher('a.b%')
  assert.equal(literal('a.bc'), true)
  assert.equal(literal('axbc'), false)
})

test('LIKE 过滤：大量 % 不会触发正则回溯放大', () => {
  const heavy = createLikeMatcher(`${'%'.repeat(120)}x${'%'.repeat(120)}`)
  const started = Date.now()
  assert.equal(heavy('a'.repeat(64)), false)
  assert.equal(Date.now() - started < 100, true)

  const adversarial = createLikeMatcher(`${'%a'.repeat(120)}b`)
  const startedAt = Date.now()
  assert.equal(adversarial('a'.repeat(64)), false)
  assert.equal(Date.now() - startedAt < 200, true)
})

test('SQLite：listTables 的 LIKE 过滤走线性匹配且结果正确', async () => {
  const { adapter, cleanup } = await sqliteHarness()
  try {
    const created = await adapter.runStatements({
      statements: [
        { sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY)' },
        { sql: 'CREATE TABLE orders (id INTEGER PRIMARY KEY)' },
      ],
      useTransaction: false,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.deepEqual(created.map(item => item.ok), [true, true])
    assert.deepEqual((await adapter.listTables({ like: 'us%' })).map(table => table.name), ['users'])
    assert.deepEqual((await adapter.listTables({ like: 'USER_' })).map(table => table.name), ['users'])
    assert.deepEqual((await adapter.listTables({ like: '%der%' })).map(table => table.name), ['orders'])
  } finally {
    await cleanup()
  }
})
