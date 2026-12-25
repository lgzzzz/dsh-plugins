/**
 * 审计 B PoC：只操作 /private/tmp 下自建 SQLite 文件。
 * 直接 import 插件的 host 源码，构造真实 connections / pool / data 服务。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJsonStore, STATE_VERSION } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/store.ts'
import { emptyConnections, sanitizeConnections, createConnectionsService } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/connections.ts'
import { createHistoryStore } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/history.ts'
import { createPoolManager } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/pool.ts'
import { createDataService } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/data.ts'
import { createSqliteFile } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/sqlite-create.ts'

const dir = mkdtempSync(join(tmpdir(), 'audit-b-'))
const dbPath = join(dir, 'test.db')
console.log('DB:', dbPath)
const created = await createSqliteFile(dbPath, true)
if (!created.ok) throw new Error(JSON.stringify(created))
const store = createJsonStore({ file: join(dir, 'connections.json'), version: STATE_VERSION, empty: emptyConnections, sanitize: sanitizeConnections })
await store.load()
const history = createHistoryStore({ file: join(dir, 'history.json') })
await history.load()
const pool = createPoolManager()
const connections = createConnectionsService({ store, pool })
const data = createDataService({ connections, pool, history, now: () => new Date() })
const rec = await connections.create({ name: 'poc', type: 'sqlite', host: dbPath, allowWrites: true })
if (!rec.ok) throw new Error(JSON.stringify(rec))
const id = rec.connection.id

const show = (label, value) => {
  console.log(`\n=== ${label} ===`)
  console.log(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? String(v) : v), 2))
}
const q = (sql) => data.query({ connectionId: id, sql })

// ---------- A. 脚本部分失败仍返回 ok:true ----------
await data.script({ connectionId: id, sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)', approved: true })
const a1 = await data.script({
  connectionId: id,
  sql: "INSERT INTO t (v) VALUES ('ok'); INSERT INTO t (v) VALUES (NULL);",
  approved: true,
  useTransaction: true,
  stopOnError: true,
})
show('A1 script 部分失败(useTransaction=true) 信封', { ok: a1.ok, statements: a1.statements?.length, results: a1.results })
show('A1 之后 t 的行数（应为 0，说明事务回滚生效）', await q('SELECT COUNT(*) AS c FROM t'))

const a2 = await data.script({
  connectionId: id,
  sql: "INSERT INTO t (v) VALUES ('no-tx'); INSERT INTO t (v) VALUES (NULL);",
  approved: true,
  useTransaction: false,
  stopOnError: true,
})
show('A2 script 部分失败(useTransaction=false) 信封', { ok: a2.ok, results: a2.results })
show('A2 之后 t 的行数（应为 1：前一条已 autocommit）', await q('SELECT COUNT(*) AS c FROM t'))

const a3 = await data.execute({
  connectionId: id,
  sql: "INSERT INTO t (v) VALUES (NULL)",
  approved: true,
  useTransaction: true,
  stopOnError: true,
})
show('A3 db_execute 单条失败 信封', { ok: a3.ok, results: a3.results })
show('A3 历史记录（最近 4 条）', history.list({ connectionId: id, limit: 4 }).map(e => ({ kind: e.kind, ok: e.ok, errorCode: e.errorCode, text: e.text.slice(0, 60) })))

// ---------- B. SQLite COMMIT 失败 → 事务泄漏 ----------
await data.script({
  connectionId: id,
  sql: 'CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id));',
  approved: true,
})
await data.script({ connectionId: id, sql: 'PRAGMA foreign_keys = ON', approved: true })
const b1 = await data.script({
  connectionId: id,
  sql: 'PRAGMA defer_foreign_keys = ON; INSERT INTO child (pid) VALUES (999);',
  approved: true,
  useTransaction: true,
  stopOnError: true,
})
show('B1 事务中插入悬空外键（COMMIT 时才能发现）信封', { ok: b1.ok, error: b1.error, results: b1.results })
show('B1 泄漏事务内可见的未提交行（应为 1）', await q('SELECT COUNT(*) AS c FROM child'))
const b2 = await data.script({
  connectionId: id,
  sql: "INSERT INTO parent (id) VALUES (1)",
  approved: true,
  useTransaction: true,
})
show('B2 COMMIT 失败后同一 worker 上的下一次事务（预期被泄漏事务挡住）', { ok: b2.ok, error: b2.error })
const b3 = await q('PRAGMA foreign_keys')
show('B3 会话状态仍在（foreign_keys）', { ok: b3.ok, rows: b3.result?.rows })
const b4 = await data.script({ connectionId: id, sql: 'ROLLBACK', approved: true, useTransaction: false })
show('B4 尝试手工 ROLLBACK 收尾', { ok: b4.ok, results: b4.results, error: b4.error })
show('B4 之后 child 行数', await q('SELECT COUNT(*) AS c FROM child'))

// ---------- C. 复合主键 / 任意 key 的删除与更新 ----------
await data.script({
  connectionId: id,
  sql: `CREATE TABLE c (a INTEGER NOT NULL, b INTEGER NOT NULL, val TEXT, PRIMARY KEY (a, b));
        INSERT INTO c VALUES (1,1,'r11'),(1,2,'r12'),(2,1,'r21'),(2,2,'r22');`,
  approved: true,
})
const cDel = await data.deleteRow({ connectionId: id, table: 'c', keys: [{ a: 1 }], approved: true })
show('C1 只给复合主键的一半（a=1）删除', { ok: cDel.ok, affectedRows: cDel.affectedRows })
show('C1 剩余行', await q('SELECT a,b,val FROM c ORDER BY a,b'))
const cUpd = await data.updateRow({ connectionId: id, table: 'c', key: { a: 2 }, changes: { val: 'BULK' }, approved: true })
show('C2 只给复合主键的一半（a=2）更新', { ok: cUpd.ok, affectedRows: cUpd.affectedRows })
show('C2 之后的行（两行都被改）', await q('SELECT a,b,val FROM c ORDER BY a,b'))
const cNoKey = await data.deleteRow({ connectionId: id, table: 'c', keys: [{ val: 'BULK' }], approved: true })
show('C3 用非主键列当 key 删除', { ok: cNoKey.ok, affectedRows: cNoKey.affectedRows })
show('C3 剩余行', await q('SELECT a,b,val FROM c ORDER BY a,b'))

// NULL 主键
await data.script({ connectionId: id, sql: "CREATE TABLE npk (id TEXT PRIMARY KEY, v TEXT); INSERT INTO npk VALUES (NULL,'n1'),(NULL,'n2');", approved: true })
const cNull = await data.deleteRow({ connectionId: id, table: 'npk', keys: [{ id: null }], approved: true })
show('C4 NULL 主键删除（WHERE id = NULL 永远不匹配）', { ok: cNull.ok, affectedRows: cNull.affectedRows })
show('C4 剩余行（2 行都还在）', await q('SELECT id, v FROM npk'))

// 大整数主键：读回被四舍五入 → 删除/更新定位不到
await data.script({ connectionId: id, sql: 'CREATE TABLE big (id INTEGER PRIMARY KEY, v TEXT); INSERT INTO big (id, v) VALUES (9007199254740993, \'x\');', approved: true })
const bigPage = await data.tablePage({ connectionId: id, table: 'big', page: 1, pageSize: 10 })
show('C5 读取 big 表（实际 9007199254740993）', { rows: bigPage.rows })
const bigKey = { id: bigPage.rows?.[0]?.[0] }
const cBigDel = await data.deleteRow({ connectionId: id, table: 'big', keys: [bigKey], approved: true })
show('C5 用读回的值删除', { key: bigKey, ok: cBigDel.ok, affectedRows: cBigDel.affectedRows })
show('C5 剩余行', await q('SELECT id, v, typeof(id) AS t FROM big'))

// ---------- D. 导入类型 / 精度 / 默认值 ----------
await data.script({ connectionId: id, sql: 'CREATE TABLE nums (id INTEGER PRIMARY KEY, n INTEGER NOT NULL DEFAULT 42, d DECIMAL(30,2))', approved: true })
const dJson = await data.importRows({
  connectionId: id, table: 'nums', format: 'json',
  text: '[{"id":1,"n":9007199254740993},{"id":2,"n":"9007199254740993"}]',
})
show('D1 JSON 导入 int64（数字 vs 字符串）', { ok: dJson.ok, inserted: dJson.inserted })
show('D1 落库值', await q('SELECT id, n, typeof(n) AS t FROM nums ORDER BY id'))
const dCsv = await data.importRows({
  connectionId: id, table: 'nums', format: 'csv',
  text: 'id,n\n3,9007199254740993\n',
})
show('D2 CSV 导入 int64', { ok: dCsv.ok, inserted: dCsv.inserted })
show('D2 落库值', await q('SELECT id, n, typeof(n) AS t FROM nums ORDER BY id'))
const dEmpty = await data.importRows({
  connectionId: id, table: 'nums', format: 'csv',
  text: 'id,n\n4,\n',
})
show('D3 CSV 空单元格导入带 DEFAULT 的 NOT NULL 列', { ok: dEmpty.ok, error: dEmpty.error, inserted: dEmpty.inserted, total: dEmpty.total })
const dDup = await data.importRows({
  connectionId: id, table: 'nums', format: 'csv',
  text: 'id,n\n10,1\n11,2\n10,3\n',
})
show('D4 CSV 重复主键（第 3 行冲突）', { ok: dDup.ok, error: dDup.error, inserted: dDup.inserted })
show('D4 之后 nums 行（应为原有 3 行 + 无新增）', await q('SELECT COUNT(*) AS c FROM nums'))

await pool.dispose()
