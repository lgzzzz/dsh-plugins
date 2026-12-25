/**
 * 审计 C 的取证脚本：直接调用导出的 createApiHandler（真实数据层 + 真实 sqlite 驱动），
 * 验证 HTTP 通道的写能力、allowWrites 门槛、confirm 自证、事务与超时行为。
 * 只使用 /private/tmp 下自建 sqlite；不触碰任何用户连接或真实数据库。
 */
import { mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'

const ROOT = '/Users/lz/dsh-plugins/dsh-database-workbench/src/host'
const { createApiHandler, API_PREFIX } = await import(`${ROOT}/http.ts`)
const { createJsonStore, STATE_VERSION } = await import(`${ROOT}/store.ts`)
const { emptyConnections, sanitizeConnections, createConnectionsService } = await import(`${ROOT}/connections.ts`)
const { createHistoryStore } = await import(`${ROOT}/history.ts`)
const { createPoolManager } = await import(`${ROOT}/pool.ts`)
const { createDataService } = await import(`${ROOT}/data.ts`)
const { createSqliteFile } = await import(`${ROOT}/sqlite-create.ts`)

const DIR = '/private/tmp/audit-c/run'
rmSync(DIR, { recursive: true, force: true })
mkdirSync(DIR, { recursive: true })

const dbPath = join(DIR, 'app.db')
const victimPath = join(DIR, 'victim.db')
const out = []
const log = (...args) => { out.push(args.join(' ')); console.log(...args) }

function pass(name, detail = '') { log(`PASS  ${name}${detail === '' ? '' : `  — ${detail}`}`) }
function fail(name, detail = '') { log(`FAIL  ${name}${detail === '' ? '' : `  — ${detail}`}`) }
function expect(cond, name, detail = '') { cond ? pass(name, detail) : fail(name, detail) }

const store = createJsonStore({
  file: join(DIR, 'connections.json'),
  version: STATE_VERSION,
  empty: emptyConnections,
  sanitize: sanitizeConnections,
})
await store.load()
const history = createHistoryStore({ file: join(DIR, 'history.json') })
await history.load()
const pool = createPoolManager()
const connections = createConnectionsService({ store, pool, history })
const data = createDataService({ connections, pool, history, now: () => new Date() })

// 准备两个库：app.db（被测主库）与 victim.db（证明任意 sqlite 文件可被挂载读取）。
expect((await createSqliteFile(dbPath, true)).ok === true, '准备 app.db')
expect((await createSqliteFile(victimPath, true)).ok === true, '准备 victim.db')

const created = await connections.create({ name: 'app', type: 'sqlite', host: dbPath, allowWrites: true })
const connId = created.connection.id
// 直接用数据层造表（不是被测面），随后 HTTP 只读/写验证。
await data.script({
  connectionId: connId,
  sql: `CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);
        INSERT INTO users (name) VALUES ('alice'),('bob'),('carol');`,
  approved: true,
})
const { DatabaseSync } = await import('node:sqlite')
{
  const direct = new DatabaseSync(victimPath)
  direct.exec("CREATE TABLE other (id INTEGER PRIMARY KEY, secret TEXT); INSERT INTO other (secret) VALUES ('victim-secret-42');")
  direct.close()
}
await data.script({
  connectionId: connId,
  sql: `CREATE TABLE other (id INTEGER PRIMARY KEY, secret TEXT);
        INSERT INTO other (secret) VALUES ('local-secret-1');`,
  approved: true,
})
await connections.update(connId, { allowWrites: false })

const handler = createApiHandler({ connections, data, history })
const server = createServer((req, res) => { void handler(req, res) })
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
const BASE = `http://127.0.0.1:${port}${API_PREFIX}`

async function post(path, body, headers = {}) {
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
  let payload
  try { payload = await response.json() } catch { payload = { raw: 'not-json' } }
  return { status: response.status, body: payload }
}
async function get(path) {
  const response = await fetch(`${BASE}${path}`)
  return { status: response.status, body: await response.json() }
}

log('=== 1. allowWrites=false 时 /script 危险 SQL 被拒 ===')
let r = await post('/script', { connectionId: connId, sql: 'DROP TABLE users', confirm: true })
expect(r.status === 403 && r.body.error.code === 'WRITES_DISABLED', '/script DROP with allowWrites=false → 403 WRITES_DISABLED', JSON.stringify(r.body))

log('=== 2. /action update 可无确认打开 allowWrites ===')
r = await post('/action', { action: 'update', id: connId, patch: { allowWrites: true } })
expect(r.status === 200 && r.body.ok === true, '/action update allowWrites:true → 200（无任何 confirm/审批字段）', JSON.stringify(r.body.connection ?? {}))
const state = await get('/state')
const view = state.body.connections.find(item => item.id === connId)
expect(view?.allowWrites === true, 'GET /state 确认 allowWrites 已被打开', JSON.stringify(view ?? {}))

log('=== 3. 普通 DELETE 只需 allowWrites，不需要 confirm（批量删除零确认） ===')
r = await post('/script', { connectionId: connId, sql: 'DELETE FROM users' })
expect(r.status === 200 && r.body.ok === true, '/script "DELETE FROM users"（无 confirm、无 WHERE）→ 200', `statements=${JSON.stringify(r.body.statements ?? [])}`)
const count = await data.query({ connectionId: connId, sql: 'SELECT COUNT(*) AS n FROM other' })
const usersLeft = await data.query({ connectionId: connId, sql: 'SELECT COUNT(*) AS n FROM users' })
expect(usersLeft.ok === true && Number(usersLeft.result.rows[0][0]) === 0, 'users 表已被清空', JSON.stringify(usersLeft))

r = await post('/script', { connectionId: connId, sql: 'DELETE FROM no_such_table' })
expect(r.status === 200 && r.body.ok === true && r.body.results?.[0]?.ok === false, '/script 单条语句失败仍返回 HTTP 200 + ok:true（失败只在 results[] 里）', JSON.stringify(r.body))
log('=== 4. DROP 缺 confirm 时被拦；confirm:true 即可执行 ===')
r = await post('/script', { connectionId: connId, sql: 'DROP TABLE users' })
expect(r.status === 403 && r.body.error.code === 'APPROVAL_REQUIRED', '/script DROP（无 confirm）→ 403 APPROVAL_REQUIRED', JSON.stringify(r.body))
r = await post('/script', { connectionId: connId, sql: 'DROP TABLE users', confirm: true })
expect(r.status === 200 && r.body.ok === true, '/script DROP（confirm:true 由请求体自填）→ 200', `statements=${JSON.stringify(r.body.statements ?? [])}`)
const gone = await data.query({ connectionId: connId, sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='users'" })
expect(gone.ok === true && gone.result.rows.length === 0, 'users 表已从 sqlite_master 消失（不可逆）')

log('=== 5. /rows/delete 批量删除（500 行/次）无 confirm ===')
await data.script({ connectionId: connId, sql: 'CREATE TABLE bulk (id INTEGER PRIMARY KEY);', approved: true })
const bulkRows = Array.from({ length: 500 }, (_, i) => ({ id: i + 1 }))
await data.script({
  connectionId: connId,
  sql: `INSERT INTO bulk (id) VALUES ${bulkRows.map(row => `(${row.id})`).join(',')};`,
  approved: true,
})
r = await post('/rows/delete', { connectionId: connId, table: 'bulk', keys: bulkRows })
expect(r.status === 200 && r.body.affectedRows === 500, '/rows/delete 500 行一次清空，无 confirm 字段', `affectedRows=${r.body.affectedRows}`)
const bulkLeft = await data.query({ connectionId: connId, sql: 'SELECT COUNT(*) FROM bulk' })
expect(Number(bulkLeft.result.rows[0][0]) === 0, 'bulk 表已被清空（可重复调用直至全表清空）')

log('=== 6. /query 的只读兜底 ===')
r = await post('/query', { connectionId: connId, sql: 'DELETE FROM other' })
expect(r.status === 403 && r.body.error.code === 'DANGEROUS_SQL', '/query DELETE → 403 DANGEROUS_SQL（只读分类兜底）', JSON.stringify(r.body))
r = await post('/query', { connectionId: connId, sql: "ATTACH DATABASE '/private/tmp/audit-c/run/evil.db' AS e" })
expect(r.status === 403 && r.body.error.code === 'DANGEROUS_SQL', '/query ATTACH → 403（分类兜底，但 /script 可 confirm 后执行）')

log('=== 7. /script useTransaction:false + stopOnError:false 部分提交 ===')
r = await post('/script', {
  connectionId: connId,
  sql: "CREATE TABLE partial (id INTEGER PRIMARY KEY); INSERT INTO partial (id) VALUES (1); INSERT INTO no_such_table (id) VALUES (2); INSERT INTO partial (id) VALUES (3);",
  useTransaction: false,
  stopOnError: false,
  confirm: true,
})
const partialOk = r.status === 200 && Array.isArray(r.body.results) && r.body.results.some(item => item.ok === false)
expect(partialOk, '/script useTransaction:false + stopOnError:false 返回 200 且含失败语句', JSON.stringify(r.body.results?.map(item => ({ ok: item.ok, msg: item.error?.message ?? null })) ?? r.body))
const partialRows = await data.query({ connectionId: connId, sql: 'SELECT id FROM partial ORDER BY id' })
expect(partialRows.ok === true && partialRows.result.rows.length === 2, '失败前/后的语句已各自提交（部分提交，无整体回滚）', JSON.stringify(partialRows.result?.rows))

log('=== 8. /history/clear 无 allowWrites、无 confirm ===')
r = await post('/history/clear', {})
expect(r.status === 200 && r.body.entries.length === 0, '/history/clear 清空审计历史（无任何门槛）', `entries=${r.body.entries.length}`)

log('=== 9. /sqlite/create：仅新建、confirm 自填、路径限制 ===')
r = await post('/sqlite/create', { path: dbPath, confirm: true })
expect(r.body.ok === false && /已存在/.test(r.body.error.message), '/sqlite/create 指向已有库 → 拒绝覆盖', JSON.stringify(r.body))
const fresh = join(DIR, 'fresh.db')
r = await post('/sqlite/create', { path: fresh, confirm: true })
expect(r.status === 200 && r.body.ok === true && existsSync(fresh), '/sqlite/create 任意绝对路径新建空库成功', fresh)
const sshTarget = '/Users/lz/.ssh/audit-c-poc.db'
r = await post('/sqlite/create', { path: sshTarget, confirm: true })
expect(r.body.ok === false && r.body.error.code === 'INVALID_INPUT', '/sqlite/create 敏感目录被拒（~/.ssh）', JSON.stringify(r.body))
expect(existsSync(sshTarget) === false, '确认 ~/.ssh 下没有产生文件')
r = await post('/sqlite/create', { path: join(DIR, 'noconfirm.db') })
expect(r.body.ok === false && r.body.error.code === 'CONFIRM_MISMATCH', '/sqlite/create 缺 confirm → CONFIRM_MISMATCH（但 HTTP 调用方自己填 true）', JSON.stringify(r.body))

log('=== 10. /action create 可挂载任意 sqlite 文件并读取（无路径白名单） ===')
const victimConn = await post('/action', {
  action: 'create',
  profile: { name: 'victim', type: 'sqlite', host: victimPath, allowWrites: false },
})
expect(victimConn.status === 200 && victimConn.body.ok === true, '/action create 指向任意 sqlite 绝对路径 → 200', victimConn.body.connection?.endpoint ?? '')
const victimTables = await get(`/tables?connectionId=${encodeURIComponent(victimConn.body.connection.id)}`)
expect(victimTables.body.ok === true && victimTables.body.tables.some(t => t.name === 'other'), '只读方式列出该文件中的表', JSON.stringify(victimTables.body.tables ?? []))
const victimQuery = await post('/query', { connectionId: victimConn.body.connection.id, sql: 'SELECT secret FROM other' })
expect(victimQuery.status === 200 && victimQuery.body.result.rows[0][0] === 'victim-secret-42', '读取任意 sqlite 文件中的数据（allowWrites=false 也可读）', JSON.stringify(victimQuery.body.result?.rows ?? []))
// 打开写开关后可直接写该文件（不需要重新确认）
await post('/action', { action: 'update', id: victimConn.body.connection.id, patch: { allowWrites: true } })
r = await post('/script', { connectionId: victimConn.body.connection.id, sql: 'CREATE TABLE written (x);', confirm: true })
expect(r.status === 200, '对该任意 sqlite 文件执行 CREATE（confirm:true 自填）', JSON.stringify(r.body.statements ?? r.body.error ?? {}))

log('=== 11. /action delete 只校验 confirmName（无审批） ===')
r = await post('/action', { action: 'delete', id: victimConn.body.connection.id, confirmName: 'wrong-name' })
expect(r.body.ok === false && r.body.error.code === 'CONFIRM_MISMATCH', '/action delete 错名被拒', JSON.stringify(r.body))
r = await post('/action', { action: 'delete', id: victimConn.body.connection.id, confirmName: 'victim' })
expect(r.status === 200 && r.body.ok === true, '/action delete 正确名称即删除连接配置（无审批）', JSON.stringify(r.body.deleted ?? {}))

log('=== 12. 请求体上限与超时（独立于执行） ===')
const big = await fetch(`${BASE}/query`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ connectionId: connId, sql: 'SELECT 1', pad: 'x'.repeat(300 * 1024) }),
})
expect(big.status === 413 && (await big.json()).error.code === 'PAYLOAD_TOO_LARGE', '普通端点 256 KiB 上限 → 413（未执行）')

const { readJsonBody } = await import(`${ROOT}/http.ts`)
const { EventEmitter } = await import('node:events')
const fakeReq = new EventEmitter()
fakeReq.resume = () => {}
const timeoutError = await readJsonBody(fakeReq, 1024, 20).catch(error => error)
expect(timeoutError.status === 408 && timeoutError.code === 'REQUEST_TIMEOUT', 'readJsonBody 超时 → 408 REQUEST_TIMEOUT（handler 常量 10s）')

log('=== 13. 客户端断开：事务内 vs useTransaction:false ===')
// 13a 事务内：脚本包含一条慢语句，断开后应回滚。
const txCtrl = new AbortController()
const txFetch = fetch(`${BASE}/script`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    connectionId: connId,
    sql: "CREATE TABLE cancel_tx (id INTEGER); INSERT INTO cancel_tx SELECT x FROM (WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x<4000000) SELECT x FROM c);",
    confirm: true,
  }),
  signal: txCtrl.signal,
}).catch(() => 'aborted')
setTimeout(() => txCtrl.abort(), 30)
await txFetch
await new Promise(resolve => setTimeout(resolve, 800))
const txTable = await data.query({ connectionId: connId, sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='cancel_tx'" })
log(`INFO  事务内慢脚本被断开后 cancel_tx 存在：${JSON.stringify(txTable.result?.rows ?? [])}（预期为空 → 事务回滚）`)

// 13b 无事务：第一条已提交，第二条慢语句被断开 → 第一条保留。
const ntCtrl = new AbortController()
const ntFetch = fetch(`${BASE}/script`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({
    connectionId: connId,
    sql: "CREATE TABLE cancel_nt (id INTEGER); INSERT INTO cancel_nt VALUES (7); INSERT INTO cancel_nt SELECT x FROM (WITH RECURSIVE c(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM c WHERE x<4000000) SELECT x FROM c);",
    useTransaction: false,
    confirm: true,
  }),
  signal: ntCtrl.signal,
}).catch(() => 'aborted')
setTimeout(() => ntCtrl.abort(), 30)
await ntFetch
await new Promise(resolve => setTimeout(resolve, 800))
const ntTable = await data.query({ connectionId: connId, sql: "SELECT name FROM sqlite_master WHERE type='table' AND name='cancel_nt'" })
const ntRows = await data.query({ connectionId: connId, sql: 'SELECT id FROM cancel_nt ORDER BY id' }).catch(error => ({ ok: false, error }))
log(`INFO  无事务慢脚本被断开后 cancel_nt 存在：${JSON.stringify(ntTable.result?.rows ?? [])}；行：${JSON.stringify(ntRows.result?.rows ?? ntRows.error ?? [])}（若为 [[7]] → 已提交的写不随断开撤销）`)

server.close()
await pool.dispose()
log('=== 结果 ===')
const passed = out.filter(line => line.startsWith('PASS')).length
const failed = out.filter(line => line.startsWith('FAIL')).length
log(`PASS=${passed} FAIL=${failed}`)
log(`DB dir: ${DIR}`)
