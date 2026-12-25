/**
 * SQLite 真实端到端回归：真实服务层（createDataService + 连接服务 + pool）+ 真实 node:sqlite
 * worker。不需要任何环境变量，临时库建在 /private/tmp 下，结束清理。
 *
 * 覆盖（与 HTTP 层同一执行路径，HTTP 的「票据」在数据层对应 `approved: true`）：
 * - 一次获批的 ATTACH 之后，下一次不带审批的 /script、/query 不能再访问 other；
 * - 重新 ATTACH（或对 other 建表）仍需再次审批（APPROVAL_REQUIRED / 语句失败）；
 * - PRAGMA / TEMP 对象的状态不跨请求；
 * - 无会话状态的连续读写仍复用同一 SQLite 连接，行为不变；
 * - allowWrites=false 的只读连接下 ATTACH 仍被拒绝（WRITES_DISABLED）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createJsonStore, STATE_VERSION } from '../../src/host/store.ts'
import { emptyConnections, sanitizeConnections, createConnectionsService } from '../../src/host/connections.ts'
import { createHistoryStore } from '../../src/host/history.ts'
import { createPoolManager } from '../../src/host/pool.ts'
import { createDataService } from '../../src/host/data.ts'
import { createSqliteFile } from '../../src/host/sqlite-create.ts'

/** 组装一套真实服务（连接配置 / 历史都在临时目录）。 */
async function harness() {
  const dir = mkdtempSync(join('/private/tmp', 'dsh-sqlite-live-service-'))
  const dbPath = join(dir, 'main.db')
  const otherPath = join(dir, 'other.db')
  assert.equal((await createSqliteFile(dbPath, true)).ok, true)
  const seed = new DatabaseSync(otherPath)
  seed.exec("CREATE TABLE secret (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO secret (note) VALUES ('top-secret')")
  seed.close()

  const store = createJsonStore({
    file: join(dir, 'connections.json'),
    version: STATE_VERSION,
    empty: emptyConnections,
    sanitize: sanitizeConnections,
  })
  await store.load()
  const history = createHistoryStore({ file: join(dir, 'history.json') })
  await history.load()
  const pool = createPoolManager()
  const connections = createConnectionsService({ store, pool })
  const data = createDataService({ connections, pool, history, now: () => new Date() })
  return {
    dir,
    dbPath,
    otherPath,
    pool,
    connections,
    data,
    async cleanup() {
      await pool.dispose()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** 读 other.db 文件里的表名。 */
function tableNamesOf(file) {
  const db = new DatabaseSync(file)
  try {
    return db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
      .map(row => row.name)
  } finally {
    db.close()
  }
}

test('SQLite 真实服务：ATTACH 别名不跨请求，后续不带审批的读写访问不到 other，重新 ATTACH 仍需审批', async () => {
  const ctx = await harness()
  try {
    const created = await ctx.connections.create({ name: 'live', type: 'sqlite', host: ctx.dbPath, allowWrites: true })
    assert.equal(created.ok, true)
    const id = created.connection.id

    // 「带票」：数据层等同 approved:true（HTTP 层核验票据后传 confirm:true）。同一请求内 ATTACH 后
    // 建表并写入是允许且落盘的。
    const attach = await ctx.data.script({
      connectionId: id,
      sql: `ATTACH DATABASE '${ctx.otherPath}' AS other; CREATE TABLE other.keep (id INTEGER); INSERT INTO other.keep (id) VALUES (1)`,
      approved: true,
    })
    assert.equal(attach.ok, true, JSON.stringify(attach.error))
    assert.equal(attach.failedCount, 0)
    assert.deepEqual(tableNamesOf(ctx.otherPath), ['keep', 'secret'])

    // 下一次请求（现实中不带票据）：别名消失 → SELECT other.secret 失败。
    const read = await ctx.data.query({ connectionId: id, sql: 'SELECT note FROM other.secret' })
    assert.equal(read.ok, false)
    assert.equal(read.error.code, 'QUERY_FAILED')

    // 后续写脚本（按分类只是 write，不需要危险审批）也不能写连接外的文件。
    const insert = await ctx.data.script({
      connectionId: id,
      sql: 'INSERT INTO other.keep (id) VALUES (2)',
    })
    assert.equal(insert.ok, false)
    assert.equal(insert.error.code, 'SCRIPT_PARTIAL_FAILURE')
    assert.equal(insert.results[0].ok, false)
    assert.match(insert.results[0].error.message, /no such table|unknown database/)

    const create = await ctx.data.script({
      connectionId: id,
      sql: 'CREATE TABLE other.leak (id INTEGER)',
      approved: true,
    })
    assert.equal(create.ok, false)
    assert.equal(create.error.code, 'SCRIPT_PARTIAL_FAILURE')
    assert.deepEqual(tableNamesOf(ctx.otherPath), ['keep', 'secret'])
    const db = new DatabaseSync(ctx.otherPath)
    try {
      assert.deepEqual(db.prepare('SELECT id FROM keep ORDER BY id').all().map(row => row.id), [1])
    } finally {
      db.close()
    }

    // 重新 ATTACH：不带审批 → APPROVAL_REQUIRED（需要重新走票据）；带审批 → 成功。
    const againDenied = await ctx.data.script({
      connectionId: id,
      sql: `ATTACH DATABASE '${ctx.otherPath}' AS other`,
    })
    assert.equal(againDenied.ok, false)
    assert.equal(againDenied.error.code, 'APPROVAL_REQUIRED')
    const again = await ctx.data.script({
      connectionId: id,
      sql: `ATTACH DATABASE '${ctx.otherPath}' AS other`,
      approved: true,
    })
    assert.equal(again.ok, true, JSON.stringify(again.error))

    // 再下一次请求，别名还是不在。
    const readAgain = await ctx.data.query({ connectionId: id, sql: 'SELECT note FROM other.secret' })
    assert.equal(readAgain.ok, false)
    assert.equal(readAgain.error.code, 'QUERY_FAILED')
  } finally {
    await ctx.cleanup()
  }
})

test('SQLite 真实服务：PRAGMA / TEMP 表状态不跨请求残留', async () => {
  const ctx = await harness()
  try {
    const created = await ctx.connections.create({ name: 'live', type: 'sqlite', host: ctx.dbPath, allowWrites: true })
    assert.equal(created.ok, true)
    const id = created.connection.id

    const table = await ctx.data.script({
      connectionId: id,
      sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)',
      approved: true,
    })
    assert.equal(table.ok, true)

    const readPragma = async sql => {
      const result = await ctx.data.script({ connectionId: id, sql, approved: true })
      assert.equal(result.ok, true, JSON.stringify(result.error))
      return result.results[0].rows?.[0]?.[0]
    }
    const busyTimeout = await readPragma('PRAGMA busy_timeout')
    const trustedSchema = await readPragma('PRAGMA trusted_schema')

    const setPragma = await ctx.data.script({
      connectionId: id,
      sql: 'PRAGMA busy_timeout = 123; PRAGMA trusted_schema = OFF; PRAGMA query_only = ON',
      approved: true,
      useTransaction: false,
    })
    assert.equal(setPragma.ok, true, JSON.stringify(setPragma.error))

    // 下一个请求已是新连接：PRAGMA 回到 worker 打开时的默认值。
    assert.equal(await readPragma('PRAGMA busy_timeout'), busyTimeout)
    assert.equal(await readPragma('PRAGMA trusted_schema'), trustedSchema)
    assert.equal(await readPragma('PRAGMA query_only'), 0)

    // query_only 若残留，下一步写入会失败；这里应能正常写入。
    const insert = await ctx.data.script({
      connectionId: id,
      sql: "INSERT INTO t (id, v) VALUES (1, 'ok')",
    })
    assert.equal(insert.ok, true, JSON.stringify(insert.error))

    // TEMP 表：本请求创建、本请求可用；下一请求已随连接消失。
    const temp = await ctx.data.script({
      connectionId: id,
      sql: 'CREATE TEMP TABLE scratch (x INTEGER); INSERT INTO scratch (x) VALUES (7)',
      approved: true,
    })
    assert.equal(temp.ok, true, JSON.stringify(temp.error))
    const tempMaster = await ctx.data.query({ connectionId: id, sql: 'SELECT name FROM sqlite_temp_master' })
    assert.equal(tempMaster.ok, true)
    assert.deepEqual(tempMaster.result.rows, [])
    const scratch = await ctx.data.query({ connectionId: id, sql: 'SELECT x FROM scratch' })
    assert.equal(scratch.ok, false)
  } finally {
    await ctx.cleanup()
  }
})

test('SQLite 真实服务：无会话状态的连续查询 / 写入仍复用同一连接，行为不变', async () => {
  const ctx = await harness()
  try {
    const created = await ctx.connections.create({ name: 'live', type: 'sqlite', host: ctx.dbPath, allowWrites: true })
    assert.equal(created.ok, true)
    const id = created.connection.id

    const table = await ctx.data.script({
      connectionId: id,
      sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)',
      approved: true,
    })
    assert.equal(table.ok, true)
    const insert = await ctx.data.script({
      connectionId: id,
      sql: "INSERT INTO t (id, v) VALUES (1, 'a'), (2, 'b')",
    })
    assert.equal(insert.ok, true)
    assert.equal(insert.results[0].affectedRows, 2)

    // total_changes() 是连接级计数；连续两次 SELECT 都读到 2 说明 worker 被复用。
    const first = await ctx.data.query({ connectionId: id, sql: 'SELECT total_changes() AS n FROM t LIMIT 1' })
    assert.equal(first.ok, true, JSON.stringify(first.error))
    assert.deepEqual(first.result.rows, [[2]])
    const second = await ctx.data.query({ connectionId: id, sql: 'SELECT total_changes() AS n FROM t LIMIT 1' })
    assert.equal(second.ok, true)
    assert.deepEqual(second.result.rows, [[2]])

    const updated = await ctx.data.updateRow({ connectionId: id, table: 't', key: { id: 1 }, changes: { v: 'z' } })
    assert.equal(updated.ok, true, JSON.stringify(updated.error))
    const rows = await ctx.data.query({ connectionId: id, sql: 'SELECT id, v FROM t ORDER BY id' })
    assert.equal(rows.ok, true)
    assert.deepEqual(rows.result.rows, [[1, 'z'], [2, 'b']])
  } finally {
    await ctx.cleanup()
  }
})

test('SQLite 真实服务：只读连接（allowWrites=false）下 ATTACH 仍被拒绝', async () => {
  const ctx = await harness()
  try {
    const created = await ctx.connections.create({ name: 'ro', type: 'sqlite', host: ctx.dbPath, allowWrites: false })
    assert.equal(created.ok, true)
    const id = created.connection.id

    const attach = await ctx.data.script({
      connectionId: id,
      sql: `ATTACH DATABASE '${ctx.otherPath}' AS other`,
      approved: true,
      confirm: true,
    })
    assert.equal(attach.ok, false)
    assert.equal(attach.error.code, 'WRITES_DISABLED')

    // 没有别名，也不能读 other。
    const read = await ctx.data.query({ connectionId: id, sql: 'SELECT note FROM other.secret' })
    assert.equal(read.ok, false)
    assert.equal(read.error.code, 'QUERY_FAILED')
  } finally {
    await ctx.cleanup()
  }
})
