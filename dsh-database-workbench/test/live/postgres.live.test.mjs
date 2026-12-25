/**
 * PostgreSQL 真实实例回归（默认跳过；设置 DSH_DB_POSTGRES_URL 后运行）。
 *
 *   DSH_DB_POSTGRES_URL='postgres://user:pass@127.0.0.1:5432/db' \
 *     node --test test/live/postgres.live.test.mjs
 *
 * 可选环境变量：
 * - DSH_DB_POSTGRES_ADMIN_URL：另一个（超级用户 / 表 owner）连接串。用来创建「owner 不是当前用户」的
 *   表，验证非 owner 也能读到外键元数据（修复前 information_schema.constraint_column_usage 为空）。
 * - DSH_DB_POSTGRES_SSL_URL：启用 TLS 的同一实例连接串（验证 prefer / require / verify-full）。
 *   verify-full 是否带 CA 由进程环境 NODE_EXTRA_CA_CERTS 决定（带 CA 应成功、不带应失败）。
 *
 * 测试会在 DSH_DB_POSTGRES_URL 指向的库里建一个唯一的 schema（`pg_live_<pid>_<ts>`），
 * 结束时 DROP SCHEMA ... CASCADE；不依赖 seed 表 / 固定行数。账号没有 CREATE 权限时跳过
 * 依赖自建对象的用例（并给出原因），不会把别人的数据当测试夹具。
 */

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createPostgresAdapter } from '../../src/host/drivers/postgres.ts'

const url = process.env.DSH_DB_POSTGRES_URL
const skipAll = url === undefined
const adminUrl = process.env.DSH_DB_POSTGRES_ADMIN_URL
const sslUrl = process.env.DSH_DB_POSTGRES_SSL_URL
// 不能以 pg_ 开头（PostgreSQL 保留给系统 schema，CREATE SCHEMA 会报 unacceptable schema name）。
const schema = `dshpg_live_${process.pid}_${Date.now().toString(36)}`

/** 给标识符加双引号（测试里只用于自己生成的 schema 名 / 从 current_user 读到的角色名）。 */
function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`
}

/** 由 URL 构造一条临时连接记录。 */
function record(connectionUrl, extra = {}) {
  return {
    id: 'c_pglive00001',
    name: 'pg-live',
    type: 'postgres',
    url: connectionUrl,
    allowWrites: true,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...extra,
  }
}

/** 执行单条语句的简写。 */
function run(connection, sql, extra = {}) {
  return connection.runStatements({
    statements: [{ sql }],
    useTransaction: false,
    stopOnError: true,
    maxRows: 100,
    timeoutMs: 10000,
    ...extra,
  })
}

/** 断言 promise 以某个 DbError code 拒绝。 */
async function rejectsCode(promise, code) {
  await assert.rejects(promise, error => error !== null && typeof error === 'object' && error.code === code)
}

/** 给 URL 追加 query 参数（已有 query 时用 &）。 */
function withQuery(connectionUrl, key, value) {
  return `${connectionUrl}${connectionUrl.includes('?') ? '&' : '?'}${key}=${encodeURIComponent(value)}`
}

let adapter
let setupError
let dbUser
let adminAdapter
let adminSchema
let schemaCreated = false
let adminSchemaCreated = false

before(async () => {
  if (skipAll) return
  adapter = createPostgresAdapter(record(url))
  try {
    const created = await adapter.runStatements({
      statements: [
        { sql: `CREATE SCHEMA ${quoteIdent(schema)}` },
        { sql: `CREATE TABLE ${quoteIdent(schema)}.t (id serial PRIMARY KEY, big bigint, num numeric(10,2), flag boolean, tags text[], meta jsonb, ts timestamptz, bin bytea, uid uuid, note text)` },
        { sql: `CREATE TABLE ${quoteIdent(schema)}.w (id serial PRIMARY KEY, n int, u text UNIQUE)` },
        { sql: `CREATE TABLE ${quoteIdent(schema)}.bulk (id serial PRIMARY KEY, n int)` },
        { sql: `CREATE TABLE ${quoteIdent(schema)}.parent (a int, b int, PRIMARY KEY (a, b))` },
        { sql: `CREATE TABLE ${quoteIdent(schema)}.child (id serial PRIMARY KEY, pa int, pb int, x text, CONSTRAINT child_parent_fk FOREIGN KEY (pa, pb) REFERENCES ${quoteIdent(schema)}.parent (a, b))` },
        { sql: `CREATE VIEW ${quoteIdent(schema)}.v AS SELECT id, n FROM ${quoteIdent(schema)}.bulk WHERE n > 0` },
        { sql: `INSERT INTO ${quoteIdent(schema)}.w (n, u) VALUES (1,'a'),(2,'b'),(3,'c')` },
        { sql: `INSERT INTO ${quoteIdent(schema)}.bulk (n) SELECT generate_series(1, 10)` },
      ],
      useTransaction: false,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 15000,
    })
    const failed = created.find(item => item.ok !== true)
    schemaCreated = created[0]?.ok === true
    if (failed !== undefined) {
      setupError = Object.assign(new Error(failed.error?.message ?? '测试 schema 准备失败'), { code: failed.error?.code })
    }
    if (setupError === undefined) {
      const user = await run(adapter, 'SELECT current_user AS u')
      if (user[0].ok === true) dbUser = user[0].rows[0][0]
    }
  } catch (error) {
    setupError = error
  }
})

after(async () => {
  if (skipAll) return
  try {
    if (adapter !== undefined && schemaCreated) {
      await run(adapter, `DROP SCHEMA IF EXISTS ${quoteIdent(schema)} CASCADE`).catch(() => {})
    }
    if (adminAdapter !== undefined && adminSchema !== undefined && adminSchemaCreated) {
      await run(adminAdapter, `DROP SCHEMA IF EXISTS ${quoteIdent(adminSchema)} CASCADE`).catch(() => {})
    }
  } finally {
    if (adminAdapter !== undefined) await adminAdapter.close().catch(() => {})
    if (adapter !== undefined) await adapter.close().catch(() => {})
  }
})

/** 定义真实库用例：没配 URL 时整组 skip；账号不能建 schema 时 skip 并说明原因。 */
function liveTest(name, fn) {
  test(name, { skip: skipAll }, async t => {
    if (setupError !== undefined) {
      if (setupError.code === 'FORBIDDEN') {
        t.skip(`当前账号不能在目标库 CREATE SCHEMA，跳过依赖自建对象的用例：${setupError.message}`)
        return
      }
      assert.fail(`测试准备失败：${setupError.code ?? ''} ${setupError.message}`)
    }
    await fn(t)
  })
}

// ---------------------------------------------------------------------------
// 连接 / 元数据
// ---------------------------------------------------------------------------

liveTest('PostgreSQL：test() 版本与延迟；默认 prefer 在明文服务器回落、在 TLS 服务器加密', async () => {
  const info = await adapter.test()
  assert.match(info.serverVersion, /PostgreSQL/)
  assert.ok(info.latencyMs >= 0)
  assert.equal(typeof info.database, 'string')
  assert.ok(info.database.length > 0)

  // 默认 sslMode=prefer：服务端 ssl=off 时必须回落成明文并连上；ssl=on 时必须走 TLS。
  const result = await run(adapter, "SELECT current_setting('ssl') AS server_ssl, (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS conn_ssl")
  assert.equal(result[0].ok, true)
  const [serverSsl, connSsl] = result[0].rows[0]
  assert.equal(connSsl, serverSsl === 'on')
})

liveTest('PostgreSQL：listSchemas / listTables（表 + 视图）/ describe（列类型、主键、索引、复合外键）', async () => {
  const schemas = await adapter.listSchemas()
  assert.ok(schemas.some(item => item.name === schema))

  const tables = await adapter.listTables({ schema })
  const byName = new Map(tables.map(item => [item.name, item.kind]))
  assert.deepEqual([...byName.keys()].sort(), ['bulk', 'child', 'parent', 't', 'v', 'w'])
  assert.equal(byName.get('v'), 'view')
  assert.equal(byName.get('t'), 'table')
  assert.ok(tables.every(item => item.schema === schema))

  const t = await adapter.describe({ schema, table: 't' })
  assert.deepEqual(t.columns.map(column => column.name), ['id', 'big', 'num', 'flag', 'tags', 'meta', 'ts', 'bin', 'uid', 'note'])
  assert.deepEqual(t.columns.map(column => column.dataType), [
    'integer', 'bigint', 'numeric(10,2)', 'boolean', 'text[]', 'jsonb',
    'timestamp with time zone', 'bytea', 'uuid', 'text',
  ])
  assert.equal(t.columns[0].key, 'PK')
  assert.equal(t.columns[0].nullable, false)
  assert.equal(t.columns[9].nullable, true)
  assert.equal(t.columns[0].defaultValue, `nextval('${schema}.t_id_seq'::regclass)`)
  assert.ok(t.indexes.some(index => index.primary === true && index.columns.join(',') === 'id'))

  const child = await adapter.describe({ schema, table: 'child' })
  assert.deepEqual(child.foreignKeys, [
    { name: 'child_parent_fk', columns: ['pa', 'pb'], refTable: 'parent', refColumns: ['a', 'b'] },
  ])
})

// ---------------------------------------------------------------------------
// 读查询：类型 / maxRows / 截断 / 只读事务
// ---------------------------------------------------------------------------

liveTest('PostgreSQL：列类型与值（int8 / numeric 字符串、timestamptz ISO、jsonb、text[]、bytea、uuid、NULL）', async () => {
  const inserted = await run(adapter,
    `INSERT INTO ${quoteIdent(schema)}.t (big, num, flag, tags, meta, ts, bin, uid, note)
     VALUES (9223372036854775807, 1.23, true, ARRAY['a','b'], '{"a":1,"b":[1,2]}'::jsonb,
             '2026-01-02 03:04:05.678+00'::timestamptz, '\\xdeadbeef'::bytea,
             '11111111-2222-3333-4444-555555555555'::uuid, NULL)`)
  assert.equal(inserted[0].ok, true)
  assert.equal(inserted[0].affectedRows, 1)

  const result = await run(adapter, `SELECT big, num, flag, tags, meta, ts, bin, uid, note FROM ${quoteIdent(schema)}.t`)
  assert.equal(result[0].ok, true)
  assert.deepEqual(result[0].columns.map(column => column.dataType), [
    'int8', 'numeric', 'bool', 'text[]', 'jsonb', 'timestamptz', 'bytea', 'uuid', 'text',
  ])
  const row = result[0].rows[0]
  assert.equal(row[0], '9223372036854775807')
  assert.equal(row[1], '1.23')
  assert.equal(row[2], true)
  assert.deepEqual(row[3], ['a', 'b'])
  assert.deepEqual(row[4], { a: 1, b: [1, 2] })
  assert.equal(row[5], '2026-01-02T03:04:05.678Z')
  assert.deepEqual(row[6], { type: 'binary', bytes: 4, base64: '3q2+7w==', truncated: false })
  assert.equal(row[7], '11111111-2222-3333-4444-555555555555')
  assert.equal(row[8], null)
})

liveTest('PostgreSQL：maxRows + hasMore 与单元格截断', async () => {
  let result = await run(adapter, 'SELECT generate_series(1, 100) AS g', { maxRows: 10 })
  assert.equal(result[0].ok, true)
  assert.equal(result[0].rowCount, 10)
  assert.equal(result[0].rows.length, 10)
  assert.equal(result[0].hasMore, true)

  result = await run(adapter, 'SELECT generate_series(1, 10) AS g', { maxRows: 10 })
  assert.equal(result[0].rowCount, 10)
  assert.equal(result[0].hasMore, undefined)

  result = await run(adapter, "SELECT repeat('x', 70000) AS big", { maxRows: 1 })
  assert.equal(result[0].truncated, true)
  assert.ok(result[0].rows[0][0].endsWith('…[truncated]'))
  assert.equal(result[0].rows[0][0].length, 65536 + '…[truncated]'.length)
})

liveTest('PostgreSQL：只读事务挡写（DML / DDL / 数据修改 CTE 都返回 WRITES_DISABLED），WITH … SELECT 可读', async () => {
  for (const sql of [
    `UPDATE ${quoteIdent(schema)}.w SET n = 0`,
    `INSERT INTO ${quoteIdent(schema)}.w (n, u) VALUES (99, 'ro')`,
    `DELETE FROM ${quoteIdent(schema)}.w`,
    `WITH d AS (DELETE FROM ${quoteIdent(schema)}.w RETURNING id) SELECT * FROM d`,
    `CREATE TABLE ${quoteIdent(schema)}.ro_ddl (x int)`,
  ]) {
    const result = await run(adapter, sql, { readOnly: true })
    assert.equal(result[0].ok, false, sql)
    assert.equal(result[0].error.code, 'WRITES_DISABLED', sql)
  }
  const count = await run(adapter, `SELECT count(*)::int FROM ${quoteIdent(schema)}.w`)
  assert.equal(count[0].rows[0][0], 3)

  const cte = await run(adapter, 'WITH x AS (SELECT 1 AS n) SELECT n FROM x')
  assert.equal(cte[0].ok, true)
  assert.equal(cte[0].rows[0][0], 1)
})

// ---------------------------------------------------------------------------
// 写 / 事务 / 错误映射 / 影响行数
// ---------------------------------------------------------------------------

liveTest('PostgreSQL：写入 affectedRows、事务失败回滚、错误映射（23505→CONFLICT、42P01→QUERY_FAILED）', async () => {
  let result = await run(adapter, `INSERT INTO ${quoteIdent(schema)}.w (n, u) VALUES (4, 'd')`)
  assert.equal(result[0].ok, true)
  assert.equal(result[0].affectedRows, 1)
  result = await run(adapter, `UPDATE ${quoteIdent(schema)}.w SET n = n + 10 WHERE u IN ('a','b')`)
  assert.equal(result[0].affectedRows, 2)
  result = await run(adapter, `DELETE FROM ${quoteIdent(schema)}.w WHERE u = 'd'`)
  assert.equal(result[0].affectedRows, 1)

  // 事务内第二条失败：第一条必须回滚。
  const rolled = await adapter.runStatements({
    statements: [
      { sql: `INSERT INTO ${quoteIdent(schema)}.w (n, u) VALUES (90, 'rollback-me')` },
      { sql: `INSERT INTO ${quoteIdent(schema)}.w (n, u) VALUES (91, 'a')` },
    ],
    useTransaction: true,
    stopOnError: true,
    maxRows: 10,
    timeoutMs: 10000,
  })
  assert.equal(rolled.length, 2)
  assert.equal(rolled[0].ok, true)
  assert.equal(rolled[1].ok, false)
  assert.equal(rolled[1].error.code, 'CONFLICT')
  const after = await run(adapter, `SELECT count(*)::int FROM ${quoteIdent(schema)}.w WHERE u = 'rollback-me'`)
  assert.equal(after[0].rows[0][0], 0)

  const missing = await run(adapter, `SELECT * FROM ${quoteIdent(schema)}.no_such_table`)
  assert.equal(missing[0].ok, false)
  assert.equal(missing[0].error.code, 'QUERY_FAILED')

  // 单条语句里的多条命令（含 `\r` 行注释走私）在驱动层就被拒绝。
  const smuggled = await run(adapter, `UPDATE ${quoteIdent(schema)}.w SET n = 1 -- x\r; DELETE FROM ${quoteIdent(schema)}.w`)
  assert.equal(smuggled[0].ok, false)
  assert.equal(smuggled[0].error.code, 'MULTIPLE_STATEMENTS')
})

liveTest('PostgreSQL：maxAffectedRows 事务内回滚；useTransaction:false 超限在执行前拒绝', async () => {
  await rejectsCode(
    adapter.runStatements({
      statements: [{ sql: `UPDATE ${quoteIdent(schema)}.w SET n = n + 100 WHERE id > 0` }],
      useTransaction: true,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 10000,
      maxAffectedRows: 2,
    }),
    'MULTI_ROW_AFFECTED',
  )
  const unchanged = await run(adapter, `SELECT count(*)::int FROM ${quoteIdent(schema)}.w WHERE n > 100`)
  assert.equal(unchanged[0].rows[0][0], 0)

  // useTransaction:false 下驱动用 SELECT COUNT(*) 估算超限 → 抛 MULTI_ROW_AFFECTED（未执行）。
  await rejectsCode(
    run(adapter, `UPDATE ${quoteIdent(schema)}.w SET n = n + 1 WHERE id > 0`, {
      useTransaction: false,
      maxAffectedRows: 2,
    }),
    'MULTI_ROW_AFFECTED',
  )
})

liveTest('PostgreSQL：WITH 数据修改 CTE 超过 maxAffectedRows 会回滚（修复前直接提交）', async () => {
  // 10 行 bulk，限制 5。
  await rejectsCode(
    adapter.runStatements({
      statements: [{ sql: `WITH d AS (DELETE FROM ${quoteIdent(schema)}.bulk RETURNING id) SELECT * FROM d` }],
      useTransaction: true,
      stopOnError: true,
      maxRows: 100,
      timeoutMs: 10000,
      maxAffectedRows: 5,
    }),
    'MULTI_ROW_AFFECTED',
  )
  let count = await run(adapter, `SELECT count(*)::int FROM ${quoteIdent(schema)}.bulk`)
  assert.equal(count[0].rows[0][0], 10)

  // 外层聚合（rowCount 只是外层 1 行）也必须按真实删除行数计量。
  await rejectsCode(
    adapter.runStatements({
      statements: [{ sql: `WITH d AS (DELETE FROM ${quoteIdent(schema)}.bulk WHERE id > 0 RETURNING id) SELECT count(*) FROM d` }],
      useTransaction: true,
      stopOnError: true,
      maxRows: 100,
      timeoutMs: 10000,
      maxAffectedRows: 5,
    }),
    'MULTI_ROW_AFFECTED',
  )
  count = await run(adapter, `SELECT count(*)::int FROM ${quoteIdent(schema)}.bulk`)
  assert.equal(count[0].rows[0][0], 10)

  // 未超限：保留返回行，并报告真实 affectedRows。
  const under = await adapter.runStatements({
    statements: [{ sql: `WITH d AS (DELETE FROM ${quoteIdent(schema)}.bulk WHERE id <= 2 RETURNING id) SELECT * FROM d` }],
    useTransaction: true,
    stopOnError: true,
    maxRows: 100,
    timeoutMs: 10000,
    maxAffectedRows: 5,
  })
  assert.equal(under[0].ok, true)
  assert.equal(under[0].rowCount, 2)
  assert.equal(under[0].affectedRows, 2)
  count = await run(adapter, `SELECT count(*)::int FROM ${quoteIdent(schema)}.bulk`)
  assert.equal(count[0].rows[0][0], 8)

  // 自动提交模式 + 上限：无法估算，执行前拒绝（抛 MULTI_ROW_AFFECTED），不删数据。
  await rejectsCode(
    run(adapter,
      `WITH d AS (DELETE FROM ${quoteIdent(schema)}.bulk WHERE id > 0 RETURNING id) SELECT count(*) FROM d`,
      { useTransaction: false, maxAffectedRows: 5 }),
    'MULTI_ROW_AFFECTED',
  )
  count = await run(adapter, `SELECT count(*)::int FROM ${quoteIdent(schema)}.bulk`)
  assert.equal(count[0].rows[0][0], 8)
})

// ---------------------------------------------------------------------------
// schema → search_path
// ---------------------------------------------------------------------------

liveTest('PostgreSQL：schema（记录 / 请求参数）切 search_path；下一条请求复位', async () => {
  let result = await run(adapter, 'SELECT current_schema() AS s', { schema })
  assert.equal(result[0].ok, true)
  assert.equal(result[0].rows[0][0], schema)
  result = await run(adapter, 'SELECT count(*)::int FROM w', { schema })
  assert.equal(result[0].ok, true)
  assert.equal(result[0].rows[0][0], 3)

  result = await run(adapter, 'SELECT current_schema() AS s')
  assert.equal(result[0].ok, true)
  assert.equal(result[0].rows[0][0], 'public')

  const recordSchema = createPostgresAdapter(record(url, { schema }))
  try {
    result = await run(recordSchema, 'SELECT current_schema() AS s')
    assert.equal(result[0].ok, true)
    assert.equal(result[0].rows[0][0], schema)
    result = await run(recordSchema, 'SELECT count(*)::int FROM w')
    assert.equal(result[0].ok, true)
    assert.equal(result[0].rows[0][0], 3)
  } finally {
    await recordSchema.close()
  }
})

// ---------------------------------------------------------------------------
// 会话状态 / 超时 / 取消
// ---------------------------------------------------------------------------

liveTest('PostgreSQL：会话状态（SET / 临时表 / PREPARE / advisory lock / LISTEN）不跨请求泄漏', async () => {
  const setup = await adapter.runStatements({
    statements: [
      { sql: `SET search_path TO ${quoteIdent(schema)}` },
      { sql: 'CREATE TEMP TABLE leak_state (x int)' },
      { sql: 'INSERT INTO leak_state VALUES (1)' },
      { sql: 'PREPARE leak_state_query AS SELECT 1' },
      { sql: 'SELECT pg_advisory_lock(987654321)' },
      { sql: 'LISTEN leak_state_event' },
    ],
    useTransaction: true,
    stopOnError: true,
    maxRows: 10,
    timeoutMs: 10000,
  })
  assert.ok(setup.every(item => item.ok === true))

  const state = await run(adapter, `SELECT current_setting('search_path') AS sp,
    to_regclass('pg_temp.leak_state') IS NULL AS no_temp,
    (SELECT count(*)::int FROM pg_prepared_statements) AS prepared,
    (SELECT count(*)::int FROM pg_listening_channels()) AS listening,
    (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()) AS advisory`)
  assert.equal(state[0].ok, true)
  const [searchPath, noTemp, prepared, listening, advisory] = state[0].rows[0]
  assert.equal(searchPath, '"$user", public')
  assert.equal(noTemp, true)
  assert.equal(prepared, 0)
  assert.equal(listening, 0)
  assert.equal(advisory, 0)
})

liveTest('PostgreSQL：statement_timeout 生效（读 / 写都返回 TIMEOUT 并回滚），下一条请求不受影响', async () => {
  let result = await run(adapter, 'SELECT pg_sleep(2)', { timeoutMs: 200 })
  assert.equal(result[0].ok, false)
  assert.equal(result[0].error.code, 'TIMEOUT')

  result = await run(adapter,
    `UPDATE ${quoteIdent(schema)}.w SET n = n + 100 WHERE (SELECT true FROM pg_sleep(0.5))`,
    { useTransaction: true, timeoutMs: 200 })
  assert.equal(result[0].ok, false)
  assert.equal(result[0].error.code, 'TIMEOUT')
  const changed = await run(adapter, `SELECT count(*)::int FROM ${quoteIdent(schema)}.w WHERE n > 100`)
  assert.equal(changed[0].rows[0][0], 0)

  // 上一条请求的 200ms 超时不能留在池连接上。
  result = await run(adapter, 'SELECT pg_sleep(0.4)', { timeoutMs: 5000 })
  assert.equal(result[0].ok, true)
})

liveTest('PostgreSQL：AbortSignal 取消会中断服务端查询（pg_cancel_backend），连接仍可继续用', async () => {
  const marker = `pg_live_abort_${Date.now().toString(36)}`
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 150)
  const started = Date.now()
  await rejectsCode(
    run(adapter, `SELECT pg_sleep(5) /* ${marker} */`, { signal: controller.signal, timeoutMs: 30000 }),
    'CANCELLED',
  )
  assert.ok(Date.now() - started < 1500, '中止应立即返回 CANCELLED')

  // 修复前只销毁客户端 socket：后端 pg_sleep 仍在 pg_stat_activity 里 active 到 5 秒。
  let active = -1
  const deadline = Date.now() + 1500
  while (Date.now() < deadline) {
    const result = await run(adapter, `SELECT count(*)::int FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
        AND query LIKE '%${marker}%'`)
    if (result[0].ok === true) active = result[0].rows[0][0]
    if (active === 0) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.equal(active, 0)

  const usable = await run(adapter, 'SELECT 1 AS n')
  assert.equal(usable[0].ok, true)
})

liveTest('PostgreSQL：useTransaction:false 脚本 BEGIN 后没 COMMIT → 回滚并报 QUERY_FAILED（不再 ok:true）', async () => {
  await rejectsCode(
    adapter.runStatements({
      statements: [
        { sql: 'BEGIN' },
        { sql: `INSERT INTO ${quoteIdent(schema)}.w (n, u) VALUES (77, 'leftover-tx')` },
      ],
      useTransaction: false,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 10000,
    }),
    'QUERY_FAILED',
  )
  const count = await run(adapter, `SELECT count(*)::int FROM ${quoteIdent(schema)}.w WHERE u = 'leftover-tx'`)
  assert.equal(count[0].rows[0][0], 0)

  // 显式 COMMIT 的脚本正常提交。
  const committed = await adapter.runStatements({
    statements: [
      { sql: 'BEGIN' },
      { sql: `INSERT INTO ${quoteIdent(schema)}.w (n, u) VALUES (78, 'explicit-commit')` },
      { sql: 'COMMIT' },
    ],
    useTransaction: false,
    stopOnError: true,
    maxRows: 10,
    timeoutMs: 10000,
  })
  assert.ok(committed.every(item => item.ok === true))
  const after = await run(adapter, `SELECT count(*)::int FROM ${quoteIdent(schema)}.w WHERE u = 'explicit-commit'`)
  assert.equal(after[0].rows[0][0], 1)
})

// ---------------------------------------------------------------------------
// 非 owner 的外键元数据（需要 ADMIN_URL）
// ---------------------------------------------------------------------------

liveTest('PostgreSQL：非表 owner 的账号也能从 describe 读到外键（需要 DSH_DB_POSTGRES_ADMIN_URL）', async t => {
  if (adminUrl === undefined) {
    t.skip('未设置 DSH_DB_POSTGRES_ADMIN_URL：跳过「非 owner 外键可见」用例')
    return
  }
  if (dbUser === undefined) {
    t.skip('无法读取 current_user')
    return
  }
  adminAdapter = createPostgresAdapter(record(adminUrl))
  adminSchema = `dshpg_owner_${process.pid}_${Date.now().toString(36)}`
  const prepared = await adminAdapter.runStatements({
    statements: [
      { sql: `CREATE SCHEMA ${quoteIdent(adminSchema)}` },
      { sql: `CREATE TABLE ${quoteIdent(adminSchema)}.parent (a int, b int, PRIMARY KEY (a, b))` },
      { sql: `CREATE TABLE ${quoteIdent(adminSchema)}.child (id int PRIMARY KEY, pa int, pb int, CONSTRAINT adm_child_fk FOREIGN KEY (pa, pb) REFERENCES ${quoteIdent(adminSchema)}.parent (a, b))` },
      { sql: `GRANT USAGE ON SCHEMA ${quoteIdent(adminSchema)} TO ${quoteIdent(dbUser)}` },
      { sql: `GRANT SELECT ON ALL TABLES IN SCHEMA ${quoteIdent(adminSchema)} TO ${quoteIdent(dbUser)}` },
    ],
    useTransaction: false,
    stopOnError: true,
    maxRows: 10,
    timeoutMs: 15000,
  })
  adminSchemaCreated = prepared[0]?.ok === true
  assert.ok(prepared.every(item => item.ok === true), JSON.stringify(prepared.filter(item => !item.ok)))

  // 修复前：information_schema.constraint_column_usage 只对表 owner 可见 → 这里返回 []。
  const description = await adapter.describe({ schema: adminSchema, table: 'child' })
  assert.deepEqual(description.foreignKeys, [
    { name: 'adm_child_fk', columns: ['pa', 'pb'], refTable: 'parent', refColumns: ['a', 'b'] },
  ])
})

// ---------------------------------------------------------------------------
// TLS（需要 DSH_DB_POSTGRES_SSL_URL）
// ---------------------------------------------------------------------------

liveTest('PostgreSQL TLS：prefer / require 走加密，verify-full 无 CA 失败、带 CA 成功', async t => {
  if (sslUrl === undefined) {
    t.skip('未设置 DSH_DB_POSTGRES_SSL_URL：跳过 TLS 用例')
    return
  }
  for (const mode of ['prefer', 'require']) {
    const sslAdapter = createPostgresAdapter(record(withQuery(sslUrl, 'sslmode', mode)))
    try {
      const result = await run(sslAdapter, 'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')
      assert.equal(result[0].ok, true, `${mode}: ${result[0].error?.message ?? ''}`)
      assert.equal(result[0].rows[0][0], true, `${mode} 应使用 TLS`)
    } finally {
      await sslAdapter.close()
    }
  }

  const verifyAdapter = createPostgresAdapter(record(withQuery(sslUrl, 'sslmode', 'verify-full')))
  try {
    if (process.env.NODE_EXTRA_CA_CERTS === undefined || process.env.NODE_EXTRA_CA_CERTS === '') {
      await rejectsCode(verifyAdapter.test(), 'CONNECTION_FAILED')
    } else {
      const info = await verifyAdapter.test()
      assert.match(info.serverVersion, /PostgreSQL/)
      const result = await run(verifyAdapter, 'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()')
      assert.equal(result[0].rows[0][0], true)
    }
  } finally {
    await verifyAdapter.close()
  }
})
