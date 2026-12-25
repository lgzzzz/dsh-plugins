/**
 * 审计 B PoC #2：COMMIT 失败后的连接状态污染、大整数读失败、导入精度。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createJsonStore, STATE_VERSION } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/store.ts'
import { emptyConnections, sanitizeConnections, createConnectionsService } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/connections.ts'
import { createHistoryStore } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/history.ts'
import { createPoolManager } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/pool.ts'
import { createDataService } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/data.ts'
import { createSqliteFile } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/sqlite-create.ts'

const dir = mkdtempSync(join(tmpdir(), 'audit-b3-'))
const dbPath = join(dir, 'test.db')
await createSqliteFile(dbPath, true)
const store = createJsonStore({ file: join(dir, 'connections.json'), version: STATE_VERSION, empty: emptyConnections, sanitize: sanitizeConnections })
await store.load()
const history = createHistoryStore({ file: join(dir, 'history.json') })
await history.load()
const pool = createPoolManager()
const connections = createConnectionsService({ store, pool })
const data = createDataService({ connections, pool, history, now: () => new Date() })
const rec = await connections.create({ name: 'poc', type: 'sqlite', host: dbPath, allowWrites: true })
const id = rec.connection.id
const show = (label, value) => console.log(`\n=== ${label} ===\n${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? String(v) : v), 2)}`)
const q = (sql) => data.query({ connectionId: id, sql })

// ---------- 先建表 ----------
await data.script({
  connectionId: id,
  sql: `PRAGMA foreign_keys = ON;
        CREATE TABLE parent (id INTEGER PRIMARY KEY);
        CREATE TABLE child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id));
        CREATE TABLE big (id INTEGER PRIMARY KEY, v TEXT);
        CREATE TABLE nums (id INTEGER PRIMARY KEY, n INTEGER);`,
  approved: true,
})
await data.script({ connectionId: id, sql: "INSERT INTO big (id, v) VALUES (9007199254740993, 'x')", approved: true })

// ---------- C. 大整数：读取直接失败 ----------
show('C1 tablePage 读取含 int64 的表', await data.tablePage({ connectionId: id, table: 'big', page: 1, pageSize: 10 }))
show('C2 只读查询含 int64 的表', await q('SELECT * FROM big'))
show('C3 绕过（CAST 成文本）才能读取', await q('SELECT CAST(id AS TEXT) AS id_text, v FROM big'))
show('C4 COUNT(*) 不读列', await q('SELECT COUNT(*) AS c FROM big'))
show('C5 deleteRow 用 CAST 读到的字符串主键删除', await data.deleteRow({ connectionId: id, table: 'big', keys: [{ id: '9007199254740993' }], approved: true }))
show('C6 剩余行（CAST 读取）', await q('SELECT CAST(id AS TEXT) AS id_text FROM big'))

// ---------- D. 导入精度：JSON 数字 vs CSV 字符串 ----------
await data.importRows({ connectionId: id, table: 'nums', format: 'json', text: '[{"id":1,"n":9007199254740993}]' })
await data.importRows({ connectionId: id, table: 'nums', format: 'csv', text: 'id,n\n2,9007199254740993\n' })
show('D1 用 CAST 查看落库值', await q('SELECT id, CAST(n AS TEXT) AS n_text FROM nums ORDER BY id'))
show('D2 直接读取会失败', await q('SELECT id, n FROM nums ORDER BY id'))

// ---------- B. COMMIT 失败 → 泄漏事务 ----------
const b1 = await data.script({ connectionId: id, sql: 'PRAGMA defer_foreign_keys = ON; INSERT INTO child (pid) VALUES (999);', approved: true, useTransaction: true })
show('B1 COMMIT 失败（deferred FK）', { ok: b1.ok, error: b1.error })
try {
  const other = new DatabaseSync(dbPath, { timeout: 400 })
  other.exec('CREATE TABLE external_probe (x)')
  console.log('\n=== B2 外部连接写入：意外成功（说明没有写锁）===')
  other.close()
} catch (error) {
  console.log('\n=== B2 外部连接写入（泄漏事务仍持写锁）===\n' + String(error.message))
}
const b3 = await data.script({ connectionId: id, sql: 'INSERT INTO parent (id) VALUES (7)', approved: true, useTransaction: false })
show('B3 泄漏事务内再执行“事务外” INSERT（调用方视角成功）', { ok: b3.ok, results: b3.results })
show('B3 同一连接可见（看似写入成功）', await q('SELECT COUNT(*) AS c FROM parent'))
const otherView = new DatabaseSync(dbPath, { timeout: 400, readOnly: true })
console.log('\n=== B3 另开连接（宿主重启视角）看到的 parent 行数 ===')
console.log(otherView.prepare('SELECT COUNT(*) AS c FROM parent').all())
otherView.close()
const b4 = await data.script({ connectionId: id, sql: 'INSERT INTO parent (id) VALUES (8)', approved: true, useTransaction: true })
show('B4 之后任何新事务都起不来', { ok: b4.ok, error: b4.error })
const b5 = await data.importRows({ connectionId: id, table: 'nums', format: 'csv', text: 'id,n\n3,5\n' })
show('B5 之后导入也失败（始终用事务）', { ok: b5.ok, error: b5.error })
const b6 = await data.script({ connectionId: id, sql: 'ROLLBACK', approved: true, useTransaction: false })
show('B6 手工 ROLLBACK 才能收尾', { ok: b6.ok, results: b6.results })
show('B6 之后 parent 行数（7 消失——“成功”的写入丢了）', await q('SELECT COUNT(*) AS c FROM parent'))
const b7 = await data.script({ connectionId: id, sql: 'INSERT INTO parent (id) VALUES (8)', approved: true, useTransaction: true })
show('B7 ROLLBACK 后事务恢复', { ok: b7.ok, error: b7.error })

await pool.dispose()
