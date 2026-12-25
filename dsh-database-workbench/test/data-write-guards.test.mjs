/**
 * F2 写路径守卫与结果信封回归：
 * 契约 A（失败语句 → ok:false + failedCount/rolledBack/irreversible）、
 * P1-5（key 必须覆盖主键、affectedRows>1 拒绝、删除上限按影响行数）、
 * A-3（/query 执行分类后的切片文本）、B-15（JSON 缺键 → DEFAULT / null → NULL、CSV 空字段 → NULL）。
 * 另外守住 parseJsonText 的接线：JSON 导入的大整数不能被 JSON.parse 静默舍入（P1-10）。
 *
 * 真实 SQLite 用 node:sqlite + 临时文件；本文件不连接任何已保存连接或真实数据库。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJsonStore, STATE_VERSION } from '../src/host/store.ts'
import { emptyConnections, sanitizeConnections, createConnectionsService } from '../src/host/connections.ts'
import { createHistoryStore } from '../src/host/history.ts'
import { createPoolManager } from '../src/host/pool.ts'
import { createDataService } from '../src/host/data.ts'
import { createSqliteFile } from '../src/host/sqlite-create.ts'
import { DbError } from '../src/host/errors.ts'

/** 临时文件统一写到 /private/tmp/fix-data/（非 macOS 回退到系统临时目录）。 */
function tempDir(prefix) {
  const root = existsSync('/private/tmp') ? '/private/tmp/fix-data' : tmpdir()
  mkdirSync(root, { recursive: true })
  return mkdtempSync(join(root, prefix))
}

/** 组装一套真实 SQLite 服务（与 sqlite.integration.test.mjs 相同的注入方式）。 */
async function sqliteHarness() {
  const dir = tempDir('write-guards-')
  const dbPath = join(dir, 'test.db')
  assert.equal((await createSqliteFile(dbPath, true)).ok, true)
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
  const created = await connections.create({ name: 'local', type: 'sqlite', host: dbPath, allowWrites: true })
  assert.equal(created.ok, true)
  return { dir, pool, data, history, connectionId: created.connection.id }
}

/** 构造连接记录。 */
function record(id, type = 'sqlite') {
  return {
    id,
    name: id,
    type,
    allowWrites: true,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

/** 构造门面 + 假适配器（只用于服务层逻辑断言，不碰真实数据库）。 */
function fakeHarness(connectionRecord, adapter) {
  const history = []
  const context = {
    connections: {
      requireRecord(id) {
        if (id !== connectionRecord.id) throw new DbError('NOT_FOUND', `找不到连接 ${String(id)}`)
        return connectionRecord
      },
    },
    pool: {
      async run(connection, task) {
        assert.equal(connection.id, connectionRecord.id)
        return await task(adapter)
      },
    },
    history: { add: async entry => { history.push(entry) } },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  }
  return { data: createDataService(context), history }
}

/** SQL 假适配器：记录 runStatements 入参，结果由调用方提供。 */
function fakeSqlAdapter({ description, results }) {
  const calls = { runStatements: [] }
  return {
    type: 'sqlite',
    calls,
    async test() { return { serverVersion: '3.0', latencyMs: 1 } },
    async listDatabases() { return [{ name: 'main' }] },
    async listSchemas() { return [{ name: 'main' }] },
    async listTables() { return [] },
    async describe() {
      return description ?? {
        columns: [{ name: 'id', dataType: 'INTEGER', nullable: false, defaultValue: null, key: 'PK', position: 1 }],
        indexes: [{ name: 'PRIMARY', unique: true, primary: true, columns: ['id'] }],
        foreignKeys: [],
      }
    },
    async runStatements(options) {
      calls.runStatements.push(options)
      return await results(options)
    },
    async close() {},
  }
}

/** 失败语句结果。 */
function failedStatement(index, message = 'boom') {
  return { index, ok: false, error: { code: 'QUERY_FAILED', message }, durationMs: 1 }
}

/** 成功语句结果。 */
function okStatement(index, extra = {}) {
  return { index, ok: true, affectedRows: 1, durationMs: 1, ...extra }
}

test('SQLite：失败脚本返回 ok:false + failedCount，并整体回滚', async () => {
  const { dir, pool, data, history, connectionId } = await sqliteHarness()
  try {
    const setup = await data.script({
      connectionId,
      sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL);',
      approved: true,
    })
    assert.equal(setup.ok, true)

    // 事务内第二条失败：整体回滚，但信封必须是失败 + 逐条保留。
    const script = await data.script({
      connectionId,
      sql: "INSERT INTO t (v) VALUES ('kept?'); INSERT INTO t (v) VALUES (NULL);",
    })
    assert.equal(script.ok, false, '有语句失败时信封必须是 ok:false')
    assert.equal(script.error.code, 'SCRIPT_PARTIAL_FAILURE')
    assert.equal(script.failedCount, 1)
    assert.equal(script.rolledBack, true)
    assert.equal(script.irreversible, undefined, 'SQLite 的 DDL/DML 在事务内可回滚')
    assert.equal(script.statements.length, 2)
    assert.equal(script.results.length, 2)
    assert.equal(script.results[0].ok, true)
    assert.equal(script.results[1].ok, false)
    assert.equal(script.useTransaction, true)

    const count = await data.query({ connectionId, sql: 'SELECT COUNT(*) AS n FROM t' })
    assert.equal(count.ok, true)
    assert.equal(Number(count.result.rows[0][0]), 0, '失败事务必须整体回滚')

    // 历史按真实结果记录。
    const failedEntry = history.list({ limit: 10 }).find(entry => entry.text.includes('kept?'))
    assert.ok(failedEntry, '应写入失败脚本的历史')
    assert.equal(failedEntry.ok, false)
    assert.equal(failedEntry.errorCode, 'SCRIPT_PARTIAL_FAILURE')

    // 单语句执行（db_execute）同样返回失败信封。
    const single = await data.execute({ connectionId, sql: 'INSERT INTO t (v) VALUES (NULL)' })
    assert.equal(single.ok, false)
    assert.equal(single.error.code, 'SCRIPT_PARTIAL_FAILURE')
    assert.equal(single.failedCount, 1)
    assert.equal(single.rolledBack, true)

    // 不开事务时失败不可回滚：失败之前的语句已经提交，信封必须标注 irreversible。
    const noTransaction = await data.script({
      connectionId,
      sql: "INSERT INTO t (v) VALUES ('already committed'); INSERT INTO t (v) VALUES (NULL);",
      useTransaction: false,
    })
    assert.equal(noTransaction.ok, false)
    assert.equal(noTransaction.failedCount, 1)
    assert.equal(noTransaction.rolledBack, false)
    assert.equal(noTransaction.irreversible, true)
    const committed = await data.query({ connectionId, sql: "SELECT v FROM t WHERE v = 'already committed'" })
    assert.equal(committed.result.rows.length, 1, '事务外的失败不会撤销之前的写入')

    // 全部成功时仍返回 ok:true 且 failedCount:0。
    const good = await data.script({ connectionId, sql: "INSERT INTO t (v) VALUES ('ok');" })
    assert.equal(good.ok, true)
    assert.equal(good.failedCount, 0)
    assert.equal(good.rolledBack, false)
  } finally {
    await pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite：key 必须覆盖全部主键列，缺失即拒绝且不执行语句', async () => {
  const { dir, pool, data, connectionId } = await sqliteHarness()
  try {
    await data.script({
      connectionId,
      sql: `CREATE TABLE pair (a INTEGER NOT NULL, b TEXT NOT NULL, v TEXT, PRIMARY KEY (a, b));
            INSERT INTO pair (a, b, v) VALUES (1, 'x', 'one'), (1, 'y', 'two');`,
      approved: true,
    })

    const deleted = await data.deleteRow({ connectionId, table: 'pair', keys: [{ a: 1 }] })
    assert.equal(deleted.ok, false)
    assert.equal(deleted.error.code, 'INVALID_INPUT')
    assert.match(deleted.error.message, /b/, '错误文案要指出缺少的主键列')
    assert.match(deleted.error.hint ?? '', /a, b/)

    const updated = await data.updateRow({ connectionId, table: 'pair', key: { a: 1 }, changes: { v: 'bulk' } })
    assert.equal(updated.ok, false)
    assert.equal(updated.error.code, 'INVALID_INPUT')
    assert.match(updated.error.message, /b/)

    const untouched = await data.query({ connectionId, sql: 'SELECT v FROM pair ORDER BY b' })
    assert.deepEqual(untouched.result.rows, [['one'], ['two']], '被拒绝的写不能影响任何行')

    // 大小写不同的 key 列名会对齐到真实列名，并正常执行。
    const ok = await data.updateRow({ connectionId, table: 'pair', key: { A: 1, B: 'x' }, changes: { v: 'renamed' } })
    assert.equal(ok.ok, true)
    assert.equal(ok.affectedRows, 1)
    const renamed = await data.query({ connectionId, sql: "SELECT v FROM pair WHERE b = 'x'" })
    assert.equal(renamed.result.rows[0][0], 'renamed')

    // 没有主键的表拒绝行级删除 / 更新。
    await data.script({ connectionId, sql: 'CREATE TABLE no_pk (x INTEGER);', approved: true })
    const noPk = await data.deleteRow({ connectionId, table: 'no_pk', keys: [{ x: 1 }] })
    assert.equal(noPk.ok, false)
    assert.equal(noPk.error.code, 'INVALID_INPUT')
    assert.match(noPk.error.message, /没有主键/)
  } finally {
    await pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite：删除 / 更新返回真实 affectedRows', async () => {
  const { dir, pool, data, connectionId } = await sqliteHarness()
  try {
    await data.script({
      connectionId,
      sql: "CREATE TABLE rows_ (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO rows_ (v) VALUES ('a'), ('b');",
      approved: true,
    })

    const update = await data.updateRow({ connectionId, table: 'rows_', key: { id: 1 }, changes: { v: 'a2' } })
    assert.equal(update.ok, true)
    assert.equal(update.affectedRows, 1)

    const remove = await data.deleteRow({ connectionId, table: 'rows_', keys: [{ id: 2 }] })
    assert.equal(remove.ok, true)
    assert.equal(remove.affectedRows, 1)

    // 主键不存在：删除影响 0 行，如实返回而不是虚报。
    const missing = await data.deleteRow({ connectionId, table: 'rows_', keys: [{ id: 999 }] })
    assert.equal(missing.ok, true)
    assert.equal(missing.affectedRows, 0)
  } finally {
    await pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite：导入区分 NULL 与 DEFAULT', async () => {
  const { dir, pool, data, connectionId } = await sqliteHarness()
  try {
    await data.script({
      connectionId,
      sql: "CREATE TABLE imp (id INTEGER PRIMARY KEY, note TEXT DEFAULT 'dft', n INTEGER DEFAULT 7);",
      approved: true,
    })

    // JSON 缺键 → 数据库 DEFAULT；显式 null → NULL。
    const json = await data.importRows({
      connectionId,
      table: 'imp',
      format: 'json',
      text: JSON.stringify([{ n: 5 }, { note: null, n: 6 }]),
    })
    assert.equal(json.ok, true)
    assert.equal(json.inserted, 2)

    // CSV 空字段 → NULL（不会套用 DEFAULT）。
    const csv = await data.importRows({
      connectionId,
      table: 'imp',
      format: 'csv',
      text: 'note,n\n,7\n',
      header: true,
    })
    assert.equal(csv.ok, true)
    assert.equal(csv.inserted, 1)

    // 用 CAST 读整数，避免依赖驱动当前把 INTEGER 读成 number 还是字符串（那是 W3 的范围）。
    const rows = await data.query({ connectionId, sql: 'SELECT note, CAST(n AS TEXT) FROM imp ORDER BY id' })
    assert.deepEqual(rows.result.rows, [['dft', '5'], [null, '6'], [null, '7']])

    // JSON 导入的大整数按字符串保留，不经过 JSON.parse 的 double 舍入（P1-10 的接线）。
    await data.script({ connectionId, sql: 'CREATE TABLE big (id INTEGER PRIMARY KEY, n INTEGER);', approved: true })
    const big = await data.importRows({
      connectionId,
      table: 'big',
      format: 'json',
      text: '[{"n":9007199254740993}]',
    })
    assert.equal(big.ok, true)
    const bigRows = await data.query({ connectionId, sql: 'SELECT CAST(n AS TEXT) FROM big' })
    assert.deepEqual(bigRows.result.rows, [['9007199254740993']])
  } finally {
    await pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('服务层：affectedRows>1 的删 / 改被 MULTI_ROW_AFFECTED 拒绝', async () => {
  const connection = record('s1')
  const adapter = fakeSqlAdapter({
    results: async options => options.statements.map((_, index) => okStatement(index, { affectedRows: 2 })),
  })
  const { data } = fakeHarness(connection, adapter)

  const update = await data.updateRow({ connectionId: 's1', table: 'users', key: { id: 1 }, changes: { name: 'x' } })
  assert.equal(update.ok, false)
  assert.equal(update.error.code, 'MULTI_ROW_AFFECTED')

  const remove = await data.deleteRow({ connectionId: 's1', table: 'users', keys: [{ id: 1 }] })
  assert.equal(remove.ok, false)
  assert.equal(remove.error.code, 'MULTI_ROW_AFFECTED')
})

test('服务层：key 缺主键列时不会下发任何语句', async () => {
  const connection = record('s1')
  const adapter = fakeSqlAdapter({ results: async options => options.statements.map((_, index) => okStatement(index)) })
  // 复合主键，只给一半。
  adapter.describe = async () => ({
    columns: [
      { name: 'tenant', dataType: 'TEXT', nullable: false, defaultValue: null, key: 'PK', position: 1 },
      { name: 'id', dataType: 'INTEGER', nullable: false, defaultValue: null, key: 'PK', position: 2 },
    ],
    indexes: [{ name: 'PRIMARY', unique: true, primary: true, columns: ['tenant', 'id'] }],
    foreignKeys: [],
  })
  const { data } = fakeHarness(connection, adapter)

  const deleted = await data.deleteRow({ connectionId: 's1', table: 'users', keys: [{ tenant: 't1' }] })
  assert.equal(deleted.ok, false)
  assert.equal(deleted.error.code, 'INVALID_INPUT')
  assert.match(deleted.error.message, /id/)
  assert.equal(adapter.calls.runStatements.length, 0, '校验失败不能执行 SQL')

  const updated = await data.updateRow({ connectionId: 's1', table: 'users', key: { tenant: 't1' }, changes: { x: 1 } })
  assert.equal(updated.ok, false)
  assert.equal(updated.error.code, 'INVALID_INPUT')
  assert.equal(adapter.calls.runStatements.length, 0)
})

test('服务层：/query 执行分类后的切片文本（分类文本 == 执行文本）', async () => {
  const connection = record('s1')
  const adapter = fakeSqlAdapter({
    results: async options => options.statements.map((_, index) => okStatement(index, {
      columns: [{ name: 'n', dataType: 'INTEGER' }],
      rows: [[42]],
      rowCount: 1,
      affectedRows: undefined,
    })),
  })
  const { data, history } = fakeHarness(connection, adapter)

  const result = await data.query({ connectionId: 's1', sql: '  SELECT 42 AS n ;  ' })
  assert.equal(result.ok, true)
  assert.equal(adapter.calls.runStatements.length, 1)
  assert.equal(adapter.calls.runStatements[0].statements[0].sql, 'SELECT 42 AS n', '执行与历史都必须用切片文本')
  assert.equal(history.at(-1).text, 'SELECT 42 AS n')
})

test('服务层：MySQL 下 DDL 之后失败标注 irreversible，SQLite 不标注', async () => {
  const results = async options => [okStatement(0), failedStatement(1, 'boom')]

  const mysql = fakeHarness(record('m1', 'mysql'), fakeSqlAdapter({ results }))
  const mysqlScript = await mysql.data.script({
    connectionId: 'm1',
    sql: 'CREATE TABLE x (id int); INSERT INTO x VALUES (NULL);',
    approved: true,
  })
  assert.equal(mysqlScript.ok, false)
  assert.equal(mysqlScript.failedCount, 1)
  assert.equal(mysqlScript.rolledBack, true)
  assert.equal(mysqlScript.irreversible, true, 'MySQL 的 DDL 会隐式提交，回滚不可靠')
  assert.equal(mysql.history.at(-1).ok, false)
  assert.equal(mysql.history.at(-1).errorCode, 'SCRIPT_PARTIAL_FAILURE')

  const sqlite = fakeHarness(record('s2', 'sqlite'), fakeSqlAdapter({ results }))
  const sqliteScript = await sqlite.data.script({
    connectionId: 's2',
    sql: 'CREATE TABLE x (id int); INSERT INTO x VALUES (NULL);',
    approved: true,
  })
  assert.equal(sqliteScript.ok, false)
  assert.equal(sqliteScript.irreversible, undefined, 'SQLite 的 DDL 可回滚')
})
