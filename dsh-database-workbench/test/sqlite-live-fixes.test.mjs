/**
 * SQLite 会话状态残留修复回归（真实 node:sqlite + worker，临时目录在 /private/tmp）。
 *
 * 背景：适配器在 worker 里只打开一条 SQLite 连接并跨请求复用。一次带票据的 ATTACH 成功后，
 * 别名会一直留在连接上：后续不带票据的 SELECT / INSERT 也能读写连接之外的文件。
 * 同源的还有 PRAGMA 连接级开关（query_only / foreign_keys / busy_timeout / trusted_schema）、
 * TEMP 表 / 视图 / 触发器，以及脚本里显式 BEGIN 留下的未结束事务。
 *
 * 修复：只把「确定不会改动会话状态」的首关键字（SELECT / VALUES / TABLE / EXPLAIN / WITH /
 * INSERT / UPDATE / DELETE / REPLACE）留在白名单；ATTACH / DETACH / PRAGMA / 事务控制 /
 * 任意 DDL（可能带 TEMP 或指向 temp）都视为可能弄脏会话，请求结束即丢弃 worker。
 * 另外 `broken`（事务状态未知 / worker 失效）也统一丢弃 worker。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createSqliteAdapter } from '../src/host/drivers/sqlite.ts'

const TMP_ROOT = '/private/tmp'

/** 连接记录：host 是 SQLite 文件路径。 */
function recordOf(host, allowWrites = true) {
  return {
    id: 'c_live_sqlite',
    name: 'live-sqlite',
    type: 'sqlite',
    host,
    allowWrites,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  }
}

/** runStatements 选项工厂；默认开事务。 */
function options(statements, overrides = {}) {
  return {
    statements: statements.map(sql => (typeof sql === 'string' ? { sql } : sql)),
    useTransaction: true,
    stopOnError: true,
    maxRows: 50,
    timeoutMs: 10000,
    ...overrides,
  }
}

/** 新建一个 /private/tmp 下的临时目录。 */
function tempDir(prefix) {
  return mkdtempSync(join(TMP_ROOT, prefix))
}

/** 用一条独立连接读 SQLite 文件里的对象 / 行（不经过被测适配器）。 */
function inspectFile(file, fn) {
  const db = new DatabaseSync(file)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

test('SQLite：ATTACH 别名只在本请求内有效，下一次请求不再可见，重新 ATTACH 需再次许可', async () => {
  const dir = tempDir('dsh-sqlite-live-attach-')
  const main = join(dir, 'main.db')
  const other = join(dir, 'other.db')
  const seed = new DatabaseSync(other)
  seed.exec("CREATE TABLE secret (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO secret (note) VALUES ('top-secret')")
  seed.close()
  const adapter = createSqliteAdapter(recordOf(main))
  try {
    // 1) 本请求内 ATTACH 后立即可用：在连接之外的文件里建表并写入，确实落盘。
    const attached = await adapter.runStatements(options([
      `ATTACH DATABASE '${other}' AS other`,
      'CREATE TABLE other.keep (id INTEGER)',
      'INSERT INTO other.keep (id) VALUES (1)',
    ]))
    assert.deepEqual(attached.map(item => item.ok), [true, true, true])

    // 2) 下一次请求（现实中不带任何票据）：别名已随 worker 消失，读 / 写都不行。
    const readSecret = await adapter.runStatements(options(['SELECT note FROM other.secret']))
    assert.equal(readSecret[0].ok, false)
    assert.equal(readSecret[0].error.code, 'QUERY_FAILED')
    assert.match(String(readSecret[0].error.message), /no such table|unknown database/)

    const createLeak = await adapter.runStatements(options(['CREATE TABLE other.leak (id int)']))
    assert.equal(createLeak[0].ok, false)
    assert.match(String(createLeak[0].error.message), /no such table|unknown database/)

    const insertLeak = await adapter.runStatements(options(['INSERT INTO other.leak (id) VALUES (1)']))
    assert.equal(insertLeak[0].ok, false)

    // PRAGMA database_list 只报 main（修复前会带 other 别名）。
    const databases = await adapter.runStatements(options(['PRAGMA database_list']))
    assert.deepEqual(databases[0].rows.map(row => row[1]), ['main'])

    // other.db 文件里只有本请求建的 keep，没有后续请求试图创建的 leak。
    inspectFile(other, db => {
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
        .map(row => row.name)
      assert.deepEqual(names, ['keep', 'secret'])
      assert.deepEqual(db.prepare('SELECT id FROM keep').all().map(row => row.id), [1])
    })
  } finally {
    await adapter.close()
    rmSync(dir, { recursive: true, force: true })
  }

  // 3) 重新走一次 ATTACH（等价于重新拿票据 / 审批）后，本次请求内又能用；请求结束再次消失。
  const dir2 = tempDir('dsh-sqlite-live-attach2-')
  const main2 = join(dir2, 'main.db')
  const other2 = join(dir2, 'other.db')
  const seed2 = new DatabaseSync(other2)
  seed2.exec("CREATE TABLE secret (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO secret (note) VALUES ('again')")
  seed2.close()
  const adapter2 = createSqliteAdapter(recordOf(main2))
  try {
    const reattached = await adapter2.runStatements(options([
      'ATTACH DATABASE ' + JSON.stringify(other2) + ' AS other',
      'SELECT count(*) FROM other.secret',
    ]))
    assert.equal(reattached[0].ok, true)
    assert.equal(reattached[1].ok, true)
    assert.deepEqual(reattached[1].rows, [[1]])

    const goneAgain = await adapter2.runStatements(options(['SELECT count(*) FROM other.secret']))
    assert.equal(goneAgain[0].ok, false)
  } finally {
    await adapter2.close()
    rmSync(dir2, { recursive: true, force: true })
  }
})

test('SQLite：ATTACH 后同请求内语句失败也不保留别名（别名不受 ROLLBACK 影响）', async () => {
  const dir = tempDir('dsh-sqlite-live-attach-fail-')
  const main = join(dir, 'main.db')
  const other = join(dir, 'other.db')
  new DatabaseSync(other).close()
  const adapter = createSqliteAdapter(recordOf(main))
  try {
    // useTransaction:false：ATTACH 自动提交，随后语句失败也不回滚 ATTACH。
    const results = await adapter.runStatements(options([
      `ATTACH DATABASE '${other}' AS other`,
      'SELECT * FROM no_such_table',
    ], { useTransaction: false }))
    assert.equal(results[0].ok, true)
    assert.equal(results[1].ok, false)

    const afterFailure = await adapter.runStatements(options(['SELECT name FROM other.sqlite_master']))
    assert.equal(afterFailure[0].ok, false)
    assert.match(String(afterFailure[0].error.message), /no such table|unknown database/)
  } finally {
    await adapter.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite：PRAGMA 连接级开关不跨请求残留（busy_timeout / foreign_keys / trusted_schema / query_only）', async () => {
  const dir = tempDir('dsh-sqlite-live-pragma-')
  const main = join(dir, 'main.db')
  const adapter = createSqliteAdapter(recordOf(main))
  try {
    await adapter.runStatements(options(['CREATE TABLE t (id INTEGER PRIMARY KEY)']))
    const readPragma = async sql => {
      const result = await adapter.runStatements(options([sql], { useTransaction: false }))
      assert.equal(result[0].ok, true, sql)
      return result[0].rows?.[0]?.[0]
    }
    const busyTimeout = await readPragma('PRAGMA busy_timeout')
    const foreignKeys = await readPragma('PRAGMA foreign_keys')
    const trustedSchema = await readPragma('PRAGMA trusted_schema')
    const queryOnly = await readPragma('PRAGMA query_only')
    // 记录基线确实是我们预期要改掉的默认值（node:sqlite 默认开启外键）。
    assert.equal(foreignKeys, 1)
    assert.equal(queryOnly, 0)

    const setPragma = async sql => {
      const result = await adapter.runStatements(options([sql], { useTransaction: false }))
      assert.equal(result[0].ok, true, sql)
    }
    await setPragma('PRAGMA busy_timeout = 123')
    await setPragma('PRAGMA foreign_keys = OFF')
    await setPragma('PRAGMA trusted_schema = OFF')
    await setPragma('PRAGMA query_only = ON')

    // 修复前这些都会原样留在同一连接上；修复后每个请求结束都换了新 worker。
    assert.equal(await readPragma('PRAGMA busy_timeout'), busyTimeout)
    assert.equal(await readPragma('PRAGMA foreign_keys'), foreignKeys)
    assert.equal(await readPragma('PRAGMA trusted_schema'), trustedSchema)
    assert.equal(await readPragma('PRAGMA query_only'), queryOnly)

    // query_only 被脚本打开后，下一个请求的写入仍应正常（没有被只读兜底卡死）。
    const inserted = await adapter.runStatements(options(['INSERT INTO t (id) VALUES (1)']))
    assert.equal(inserted[0].ok, true)
  } finally {
    await adapter.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite：TEMP 表 / 视图 / 触发器不跨请求残留', async () => {
  const dir = tempDir('dsh-sqlite-live-temp-')
  const main = join(dir, 'main.db')
  const adapter = createSqliteAdapter(recordOf(main))
  try {
    await adapter.runStatements(options([
      'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)',
      'CREATE TABLE log (id INTEGER)',
      "INSERT INTO t (id, v) VALUES (1, 'real')",
    ]))
    const tempObjects = await adapter.runStatements(options([
      'CREATE TEMP TABLE scratch (x INTEGER)',
      'CREATE TEMP TRIGGER trg AFTER INSERT ON t BEGIN INSERT INTO log (id) VALUES (NEW.id); END',
      'CREATE TEMP VIEW t AS SELECT 999 AS id, \'shadow\' AS v',
      'INSERT INTO scratch (x) VALUES (7)',
    ]))
    assert.deepEqual(tempObjects.map(item => item.ok), [true, true, true, true])

    // 下一请求：TEMP 对象全部不存在（修复前 temp 表 / 视图 / 触发器都还在，视图还会遮蔽 main.t）。
    const tempMaster = await adapter.runStatements(options([
      "SELECT name, type FROM sqlite_temp_master ORDER BY name",
    ]))
    assert.deepEqual(tempMaster[0].rows, [])

    const scratch = await adapter.runStatements(options(['SELECT x FROM scratch']))
    assert.equal(scratch[0].ok, false)

    const mainRow = await adapter.runStatements(options(['SELECT id, v FROM t']))
    assert.deepEqual(mainRow[0].rows, [[1, 'real']])

    // TEMP TRIGGER 不应在后续写入时触发（修复前 log 会多出一行）。
    const inserted = await adapter.runStatements(options(["INSERT INTO t (id, v) VALUES (2, 'new')"]))
    assert.equal(inserted[0].ok, true)
    const logged = await adapter.runStatements(options(['SELECT count(*) FROM log']))
    assert.deepEqual(logged[0].rows, [[0]])
  } finally {
    await adapter.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite：脚本里显式 BEGIN（useTransaction:false）不把未结束事务留给下一个请求', async () => {
  const dir = tempDir('dsh-sqlite-live-begin-')
  const main = join(dir, 'main.db')
  const adapter = createSqliteAdapter(recordOf(main))
  try {
    await adapter.runStatements(options(['CREATE TABLE t (id INTEGER PRIMARY KEY)']))
    const begun = await adapter.runStatements(options(['BEGIN'], { useTransaction: false }))
    assert.equal(begun[0].ok, true)
    // 修复前下一请求会报 cannot start a transaction within a transaction（连接上残留未结束事务）。
    const read = await adapter.runStatements(options(['SELECT count(*) FROM t']))
    assert.equal(read[0].ok, true, JSON.stringify(read[0].error))
    const inserted = await adapter.runStatements(options(['INSERT INTO t (id) VALUES (1)']))
    assert.equal(inserted[0].ok, true)
  } finally {
    await adapter.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite：无会话状态的连续 SELECT / DML 请求仍复用同一 worker', async () => {
  const dir = tempDir('dsh-sqlite-live-reuse-')
  const main = join(dir, 'main.db')
  const adapter = createSqliteAdapter(recordOf(main))
  try {
    await adapter.runStatements(options(['CREATE TABLE t (id INTEGER PRIMARY KEY)']))
    const inserted = await adapter.runStatements(options(['INSERT INTO t (id) VALUES (1)']))
    assert.equal(inserted[0].ok, true)

    // total_changes() 是连接级计数：同一 worker 连续 SELECT 应该一直读到 1。
    const first = await adapter.runStatements(options(['SELECT total_changes()']))
    assert.deepEqual(first[0].rows, [[1]])
    const second = await adapter.runStatements(options(['SELECT total_changes()']))
    assert.deepEqual(second[0].rows, [[1]])

    // 触碰会话状态的 PRAGMA 请求结束后换成新连接：计数归零。
    await adapter.runStatements(options(['PRAGMA busy_timeout = 123'], { useTransaction: false }))
    const afterDirty = await adapter.runStatements(options(['SELECT total_changes()']))
    assert.deepEqual(afterDirty[0].rows, [[0]])
  } finally {
    await adapter.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite：错误消息含 timeout 被映射成 TIMEOUT 时也丢弃 worker，不残留未结束事务', async () => {
  const dir = tempDir('dsh-sqlite-live-timeout-')
  const main = join(dir, 'main.db')
  const adapter = createSqliteAdapter(recordOf(main))
  try {
    await adapter.runStatements(options([
      'CREATE TABLE t (id INTEGER PRIMARY KEY)',
      "CREATE TRIGGER tmo BEFORE INSERT ON t WHEN NEW.id > 100 BEGIN SELECT RAISE(ABORT, 'statement timeout'); END",
    ]))
    const failed = await adapter.runStatements(options(['INSERT INTO t (id) VALUES (200)']))
    assert.equal(failed.length, 1)
    assert.equal(failed[0].ok, false)
    // 错误文本含 timeout → 通用映射判 TIMEOUT（不是真的 worker 超时）。
    assert.equal(failed[0].error.code, 'TIMEOUT')

    // 修复前 worker 没被丢弃、BEGIN IMMEDIATE 的事务还开着，下一请求报
    // cannot start a transaction within a transaction。
    const read = await adapter.runStatements(options(['SELECT count(*) FROM t']))
    assert.equal(read[0].ok, true, JSON.stringify(read[0].error))
    const inserted = await adapter.runStatements(options(['INSERT INTO t (id) VALUES (3)']))
    assert.equal(inserted[0].ok, true)
    assert.deepEqual(inserted[0].affectedRows, 1)
  } finally {
    await adapter.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
