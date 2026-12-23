/**
 * PostgreSQL 真实实例验证（2026-12-22，PostgreSQL 16.2 / 17.6）后补的离线回归（不连库）。
 *
 * 覆盖本轮在 postgres.ts 里的修复：
 * - 外键元数据改查 pg_constraint（information_schema.constraint_column_usage 只对表 owner 可见）；
 * - WITH 数据修改 CTE 的影响行数用事务级元组统计计量，maxAffectedRows 不再被绕过；
 * - 中止时另开连接发 pg_cancel_backend（只销毁 socket 不会让服务端停止查询）；
 * - schema 参数在 BEGIN 之前 SET search_path（此前 runStatements 完全忽略 schema）；
 * - useTransaction:false 脚本留下未提交事务时主动回滚并报错（此前 ok:true 但数据被 DISCARD ALL 失败连带回滚）。
 *
 * 真实库行为见 test/live/postgres.live.test.mjs；这些假驱动用例只锁住代码路径。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createPostgresAdapter } from '../src/host/drivers/postgres.ts'
import { DbError } from '../src/host/errors.ts'

/** 连接记录（默认 URL 带库名 app，没有 schema）。 */
function record(extra = {}) {
  return {
    id: 'c_pg00000001',
    name: 'pg-live-fixes',
    type: 'postgres',
    url: 'postgres://u:p@127.0.0.1:5432/app',
    allowWrites: true,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

/** 假 pg 客户端：字符串命令与带参数查询分别可注入回复。 */
function fakePgClient(options = {}) {
  const calls = { strings: [], configs: [], releases: [], cursors: [] }
  const client = {
    processID: options.processID ?? 4242,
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
  if (options.txStatus !== undefined) {
    client.getTransactionStatus = () => (typeof options.txStatus === 'function' ? options.txStatus() : options.txStatus)
  }
  return client
}

/** 假 pg-cursor 类。 */
function fakeCursorClass(options = {}) {
  return class FakeCursor {
    constructor(text, values, config) {
      this.text = text
      this.values = values
      this.config = config
      this.round = 0
      this.closed = 0
      options.created?.push(this)
    }

    get _result() {
      return { fields: options.fields ?? [{ name: 'n', dataTypeID: 23 }] }
    }

    async read() {
      const batches = options.batches ?? [[[1]], []]
      const batch = batches[Math.min(this.round, batches.length - 1)]
      this.round += 1
      return batch
    }

    async close() {
      this.closed += 1
    }
  }
}

/** 假 pg 模块（Pool 可选带 Client）。 */
function fakePgModule(options = {}) {
  const pools = []
  class FakePool {
    constructor(config) {
      this.config = config
      this.listeners = {}
      this.ended = false
      pools.push(this)
    }

    on(event, listener) {
      this.listeners[event] = listener
    }

    async connect() {
      return options.client ?? fakePgClient()
    }

    async end() {
      this.ended = true
    }
  }
  return {
    pools,
    module: {
      Pool: FakePool,
      ...(options.Client === undefined ? {} : { Client: options.Client }),
    },
  }
}

/** 用假驱动建 PostgreSQL 适配器。 */
function adapterFor(client) {
  return createPostgresAdapter(record(), {
    loadPg: async () => fakePgModule({ client }).module,
    loadPgCursor: async () => fakeCursorClass(),
  })
}

/** 轮询等待异步副作用（中止时的取消连接是 fire-and-forget）。 */
async function waitFor(check, timeoutMs = 1000) {
  const started = Date.now()
  while (!check() && Date.now() - started < timeoutMs) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return check()
}

// ---------------------------------------------------------------------------
// 外键元数据
// ---------------------------------------------------------------------------

test('PostgreSQL：describe 外键查 pg_constraint（非 owner 也可见），复合外键按列序号配对', async () => {
  const fkQueries = []
  const client = fakePgClient({
    onConfig: config => {
      const text = String(config.text)
      if (text.includes('pg_catalog.pg_constraint')) {
        fkQueries.push({ text, values: config.values })
        return Promise.resolve({
          rows: [
            { name: 'fk_pair', column: 'pa', refTable: 'parent', refColumn: 'a' },
            { name: 'fk_pair', column: 'pb', refTable: 'parent', refColumn: 'b' },
          ],
          rowCount: 2,
        })
      }
      return undefined
    },
  })
  const adapter = adapterFor(client)
  try {
    const description = await adapter.describe({ table: 'child', schema: 'app' })
    assert.deepEqual(description.foreignKeys, [
      { name: 'fk_pair', columns: ['pa', 'pb'], refTable: 'parent', refColumns: ['a', 'b'] },
    ])
    assert.equal(fkQueries.length, 1)
    assert.match(fkQueries[0].text, /pg_catalog\.pg_constraint/)
    // information_schema.constraint_column_usage 只包含「当前用户是 owner / 有 owner 角色」的列，
    // 只有表权限的业务账号会拿到空结果 —— 不再依赖它。
    assert.equal(fkQueries[0].text.includes('information_schema.constraint_column_usage'), false)
    assert.deepEqual(fkQueries[0].values, ['app', 'child'])
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// WITH 数据修改 CTE：影响行数与 maxAffectedRows
// ---------------------------------------------------------------------------

test('PostgreSQL：WITH 数据修改 CTE 超过 maxAffectedRows → 事务级统计计量后回滚并抛 MULTI_ROW_AFFECTED', async () => {
  const statsReplies = ['0', '10']
  const client = fakePgClient({
    onString: sql => {
      if (sql.startsWith('SELECT COALESCE(sum(pg_stat_get_xact_tuples_inserted')) {
        return Promise.resolve({ rows: [{ n: statsReplies.shift() ?? '10' }], rowCount: 1 })
      }
      return undefined
    },
  })
  const created = []
  const adapter = createPostgresAdapter(record(), {
    loadPg: async () => fakePgModule({ client }).module,
    loadPgCursor: async () => fakeCursorClass({ created, batches: [[[1], [2], [3]], []] }),
  })
  try {
    await assert.rejects(
      adapter.runStatements({
        statements: [{ sql: 'WITH d AS (DELETE FROM t RETURNING id) SELECT * FROM d' }],
        useTransaction: true,
        stopOnError: true,
        maxRows: 10,
        timeoutMs: 5000,
        maxAffectedRows: 5,
      }),
      error => error instanceof DbError
        && error.code === 'MULTI_ROW_AFFECTED'
        && error.message.includes('10'),
    )
    assert.equal(created.length, 1)
    assert.equal(client.calls.strings.includes('BEGIN'), true)
    assert.equal(client.calls.strings.includes('ROLLBACK'), true)
    assert.equal(client.calls.strings.includes('COMMIT'), false)
    assert.equal(
      client.calls.strings.filter(sql => sql.startsWith('SELECT COALESCE(sum(pg_stat_get_xact_tuples_inserted')).length,
      2,
    )
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL：WITH 数据修改 CTE 未超限时保留返回行并报告真实 affectedRows', async () => {
  const statsReplies = ['3', '5']
  const client = fakePgClient({
    onString: sql => {
      if (sql.startsWith('SELECT COALESCE(sum(pg_stat_get_xact_tuples_inserted')) {
        return Promise.resolve({ rows: [{ n: statsReplies.shift() ?? '5' }], rowCount: 1 })
      }
      return undefined
    },
  })
  const adapter = createPostgresAdapter(record(), {
    loadPg: async () => fakePgModule({ client }).module,
    loadPgCursor: async () => fakeCursorClass({ batches: [[[1], [2]], []] }),
  })
  try {
    const results = await adapter.runStatements({
      statements: [{ sql: 'WITH d AS (DELETE FROM t WHERE id <= 2 RETURNING id) SELECT * FROM d' }],
      useTransaction: true,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
      maxAffectedRows: 5,
    })
    assert.equal(results.length, 1)
    assert.equal(results[0].ok, true)
    assert.equal(results[0].rowCount, 2)
    assert.equal(results[0].affectedRows, 2)
    assert.equal(client.calls.strings.includes('COMMIT'), true)
    assert.equal(client.calls.strings.includes('ROLLBACK'), false)
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL：useTransaction:false 的 WITH 数据修改 CTE 无法估算 → 执行前拒绝，不发出语句', async () => {
  const client = fakePgClient()
  const created = []
  const adapter = createPostgresAdapter(record(), {
    loadPg: async () => fakePgModule({ client }).module,
    loadPgCursor: async () => fakeCursorClass({ created }),
  })
  try {
    await assert.rejects(
      adapter.runStatements({
        statements: [{ sql: 'WITH d AS (DELETE FROM t RETURNING id) SELECT * FROM d' }],
        useTransaction: false,
        stopOnError: true,
        maxRows: 10,
        timeoutMs: 5000,
        maxAffectedRows: 5,
      }),
      error => error instanceof DbError && error.code === 'MULTI_ROW_AFFECTED',
    )
    assert.equal(created.length, 0)
    assert.equal(client.calls.configs.some(config => String(config.text).startsWith('WITH')), false)
    assert.equal(client.calls.strings.some(sql => sql.startsWith('SET statement_timeout')), false)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// 中止：服务端取消
// ---------------------------------------------------------------------------

test('PostgreSQL：中止时另开连接发 pg_cancel_backend(processID)，再销毁原连接', async () => {
  const cancelCalls = []
  class FakeCancelClient {
    constructor(config) {
      this.config = config
    }

    async connect() {}

    async query(text, values) {
      cancelCalls.push({ text, values })
      return { rows: [{ pg_cancel_backend: true }], rowCount: 1 }
    }

    async end() {
      cancelCalls.push({ ended: true })
    }
  }
  let rejectPending
  const client = {
    processID: 9876,
    calls: { strings: [], configs: [], releases: [] },
    query(arg) {
      if (typeof arg === 'string') {
        this.calls.strings.push(arg)
        return Promise.resolve({ rows: [], rowCount: 0 })
      }
      this.calls.configs.push(arg)
      return new Promise((resolve, reject) => {
        rejectPending = reject
      })
    },
    release(destroy) {
      this.calls.releases.push(destroy === true)
      if (destroy === true) rejectPending?.(new Error('connection destroyed'))
    },
  }
  const adapter = createPostgresAdapter(record(), {
    loadPg: async () => fakePgModule({ client, Client: FakeCancelClient }).module,
  })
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
    assert.equal(await waitFor(() => cancelCalls.some(call => typeof call.text === 'string')), true)
    const cancel = cancelCalls.find(call => typeof call.text === 'string')
    assert.match(cancel.text, /pg_cancel_backend/)
    assert.deepEqual(cancel.values, [9876])
    assert.equal(cancelCalls.some(call => call.ended === true), true)
    assert.deepEqual(client.calls.releases, [true])
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL：元数据查询（test()）中止同样发 pg_cancel_backend', async () => {
  const cancelCalls = []
  class FakeCancelClient {
    async connect() {}

    async query(text, values) {
      cancelCalls.push({ text, values })
      return { rows: [{ pg_cancel_backend: true }], rowCount: 1 }
    }

    async end() {}
  }
  let rejectPending
  const client = {
    processID: 555,
    query(arg) {
      if (typeof arg === 'string') return Promise.resolve({ rows: [], rowCount: 0 })
      return new Promise((resolve, reject) => {
        rejectPending = reject
      })
    },
    release(destroy) {
      if (destroy === true) rejectPending?.(new Error('connection destroyed'))
    },
  }
  const adapter = createPostgresAdapter(record(), {
    loadPg: async () => fakePgModule({ client, Client: FakeCancelClient }).module,
  })
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 15)
  try {
    await assert.rejects(
      adapter.test(controller.signal),
      error => error instanceof DbError && error.code === 'CANCELLED',
    )
    assert.equal(await waitFor(() => cancelCalls.length > 0), true)
    assert.deepEqual(cancelCalls[0].values, [555])
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// schema → search_path
// ---------------------------------------------------------------------------

test('PostgreSQL：runStatements 的 schema 在 BEGIN 之前 SET search_path，标识符正确加引号', async () => {
  const client = fakePgClient()
  const adapter = createPostgresAdapter(
    record({ url: 'postgres://u:p@127.0.0.1:5432/app?schema=app' }),
    {
      loadPg: async () => fakePgModule({ client }).module,
      loadPgCursor: async () => fakeCursorClass(),
    },
  )
  try {
    await adapter.runStatements({
      statements: [{ sql: 'SELECT 1' }],
      useTransaction: true,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
    })
    const searchAt = client.calls.strings.indexOf('SET search_path = "app"')
    const beginAt = client.calls.strings.indexOf('BEGIN')
    assert.ok(searchAt >= 0, 'record/URL 的 schema 应 SET search_path')
    assert.ok(beginAt > searchAt, 'SET search_path 应在 BEGIN 之前（脚本自己的 ROLLBACK 不会撤掉它）')

    // options.schema 优先于记录 / URL 的 schema，并正确转义引号。
    await adapter.runStatements({
      statements: [{ sql: 'SELECT 1' }],
      schema: 'we"ird',
      useTransaction: true,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.equal(client.calls.strings.includes('SET search_path = "we""ird"'), true)
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL：没有配置 schema 时不发 SET search_path', async () => {
  const client = fakePgClient()
  const adapter = createPostgresAdapter(record(), {
    loadPg: async () => fakePgModule({ client }).module,
    loadPgCursor: async () => fakeCursorClass(),
  })
  try {
    await adapter.runStatements({
      statements: [{ sql: 'SELECT 1' }],
      useTransaction: true,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.equal(client.calls.strings.some(sql => sql.startsWith('SET search_path')), false)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// useTransaction:false 留下未提交事务
// ---------------------------------------------------------------------------

test('PostgreSQL：useTransaction:false 脚本留下未提交事务 → 回滚并报 QUERY_FAILED（不再 ok:true）', async () => {
  const client = fakePgClient({ txStatus: 'T' })
  const adapter = adapterFor(client)
  try {
    await assert.rejects(
      adapter.runStatements({
        statements: [{ sql: 'BEGIN' }, { sql: 'INSERT INTO t VALUES (1)' }],
        useTransaction: false,
        stopOnError: true,
        maxRows: 10,
        timeoutMs: 5000,
      }),
      error => error instanceof DbError
        && error.code === 'QUERY_FAILED'
        && /未提交的事务/.test(error.message),
    )
    assert.equal(client.calls.strings.includes('ROLLBACK'), true)
    assert.equal(client.calls.strings.includes('DISCARD ALL'), true)
    assert.deepEqual(client.calls.releases, [false])
  } finally {
    await adapter.close()
  }
})

test('PostgreSQL：useTransaction:false 事务内语句失败（状态 E）→ 回滚并返回语句失败结果，不额外抛错', async () => {
  const client = fakePgClient({
    txStatus: 'E',
    onConfig: config => {
      if (String(config.text).startsWith('INSERT')) {
        throw Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' })
      }
      return undefined
    },
  })
  const adapter = adapterFor(client)
  try {
    const results = await adapter.runStatements({
      statements: [{ sql: 'BEGIN' }, { sql: 'INSERT INTO t VALUES (1)' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.equal(results.length, 2)
    assert.equal(results[0].ok, true)
    assert.equal(results[1].ok, false)
    assert.equal(results[1].error.code, 'CONFLICT')
    assert.equal(client.calls.strings.includes('ROLLBACK'), true)
    assert.equal(client.calls.strings.includes('DISCARD ALL'), true)
    assert.deepEqual(client.calls.releases, [false])
  } finally {
    await adapter.close()
  }
})
