/**
 * 审计 B PoC #3：SQLite 只读连接上的 BEGIN IMMEDIATE、外键默认关闭、批量插入变量上限。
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

const dir = mkdtempSync(join(tmpdir(), 'audit-b4-'))
const dbPath = join(dir, 'test.db')
await createSqliteFile(dbPath, true)
const store = createJsonStore({ file: join(dir, 'connections.json'), version: STATE_VERSION, empty: emptyConnections, sanitize: sanitizeConnections })
await store.load()
const history = createHistoryStore({ file: join(dir, 'history.json') })
await history.load()
const pool = createPoolManager()
const connections = createConnectionsService({ store, pool })
const data = createDataService({ connections, pool, history, now: () => new Date() })
const show = (label, value) => console.log(`\n=== ${label} ===\n${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? String(v) : v), 2)}`)
const q = (id, sql) => data.query({ connectionId: id, sql })

// 可写连接建库
const rw = await connections.create({ name: 'rw', type: 'sqlite', host: dbPath, allowWrites: true })
const rwId = rw.connection.id
await data.script({
  connectionId: rwId,
  sql: `CREATE TABLE parent (id INTEGER PRIMARY KEY);
        CREATE TABLE child (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES parent(id) ON DELETE CASCADE);
        INSERT INTO parent (id) VALUES (1);
        INSERT INTO child (id, pid) VALUES (10, 1);`,
  approved: true,
})
show('SQLite 版本', await q(rwId, 'SELECT sqlite_version() AS v'))

// A. 外键默认是否开启
show('A1 PRAGMA foreign_keys（只读查询，白名单）', await data.query({ connectionId: rwId, sql: 'PRAGMA foreign_keys' }))
const a2 = await data.deleteRow({ connectionId: rwId, table: 'parent', keys: [{ id: 1 }] })
show('A2 删除父行（期望 CASCADE 删 child）', { ok: a2.ok, affectedRows: a2.affectedRows })
show('A2 child 剩余行（1 = 级联没生效，留下孤儿行）', await q(rwId, 'SELECT COUNT(*) AS c FROM child'))
show('A2 外键完整性检查', await data.query({ connectionId: rwId, sql: 'PRAGMA foreign_key_check' }))

// B. 只读连接上执行“纯读脚本”（GUI 默认 useTransaction=true）
const ro = await connections.create({ name: 'ro', type: 'sqlite', host: dbPath, allowWrites: false })
const roId = ro.connection.id
show('B1 只读连接 db_query', await q(roId, 'SELECT COUNT(*) AS c FROM parent'))
show('B2 只读连接 /script（纯 SELECT，默认 useTransaction=true）', await data.script({ connectionId: roId, sql: 'SELECT COUNT(*) AS c FROM child', approved: true }))
show('B3 只读连接 /script（显式 useTransaction=false）', await data.script({ connectionId: roId, sql: 'SELECT COUNT(*) AS c FROM child', approved: true, useTransaction: false }))
show('B4 只读连接 tablePage', { ok: (await data.tablePage({ connectionId: roId, table: 'child', page: 1, pageSize: 10 })).ok })

// C. 500 行 × 66 列批量插入是否触发 SQLite 变量上限
const cols = Array.from({ length: 66 }, (_, i) => `c${i} INTEGER`)
await data.script({ connectionId: rwId, sql: `CREATE TABLE wide (${cols.join(', ')})`, approved: true })
const header = Array.from({ length: 66 }, (_, i) => `c${i}`).join(',')
const rows = Array.from({ length: 500 }, () => Array.from({ length: 66 }, () => '1').join(','))
const c1 = await data.importRows({ connectionId: rwId, table: 'wide', format: 'csv', text: `${header}\n${rows.join('\n')}\n` })
show('C1 导入 500×66 列', { ok: c1.ok, inserted: c1.inserted, error: c1.error })
show('C1 之后 wide 行数（回滚后应为 0）', await q(rwId, 'SELECT COUNT(*) AS c FROM wide'))

await pool.dispose()
