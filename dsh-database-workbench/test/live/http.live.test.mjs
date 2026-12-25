/**
 * HTTP 接口 + Agent 工具层的真实数据库联调（默认全部 skip）。
 *
 * 需要的环境变量（按需提供；只跑某一种库就给对应的 URL）：
 *   DSH_DB_POSTGRES_URL       PostgreSQL 16（明文）
 *   DSH_DB_POSTGRES_SSL_URL   可选：PostgreSQL 17（SSL；会加 sslmode=require 测试）
 *   DSH_DB_MYSQL_URL          MySQL（自签 CA，若不是 REQUIRED 会补 ssl-mode=REQUIRED）
 *   DSH_DB_MONGO_URL          MongoDB（明文；默认显式 sslMode=disable，可用 DSH_DB_MONGO_SSL_MODE 覆盖）
 *   DSH_DB_REDIS_URL          Redis（明文）
 * 验证 verify-full 还需要在启动 node 前设置 NODE_EXTRA_CA_CERTS 指向自签 CA（证书 SAN 必须包含 localhost / 127.0.0.1）。
 *
 * 运行示例：
 *   DSH_DB_POSTGRES_URL='postgres://dsh:dsh-test-pass@127.0.0.1:5432/dsh_live' \
 *   DSH_DB_POSTGRES_SSL_URL='postgres://dsh:dsh-test-pass@localhost:5433/dsh_live' \
 *   DSH_DB_MYSQL_URL='mysql://dsh:dsh-test-pass@127.0.0.1:33306/dsh_live?ssl-mode=REQUIRED' \
 *   DSH_DB_MONGO_URL='mongodb://127.0.0.1:27017/dsh_live' \
 *   DSH_DB_REDIS_URL='redis://:dsh-test-pass@127.0.0.1:16390/0' \
 *   NODE_EXTRA_CA_CERTS=/private/tmp/dsh-live-db/certs/ca.crt \
 *   node --test test/live/http.live.test.mjs
 *
 * 安全：每次运行在 /private/tmp 下新建临时 DSH_HOME（connections / history 都是临时文件），
 * HTTP server 绑 127.0.0.1 的随机端口，不碰 ~/.dsh/state，也不使用运行中的 dsh web。
 * 可写测试只用带随机后缀的临时表 / 集合 / Redis 前缀，跑完清理。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'

import { createConnectionsService, emptyConnections, sanitizeConnections } from '../../src/host/connections.ts'
import { createDataService } from '../../src/host/data.ts'
import { createHistoryStore } from '../../src/host/history.ts'
import { createPoolManager } from '../../src/host/pool.ts'
import { createConfirmationStore } from '../../src/host/http-confirmation.ts'
import { connectionsFile, historyFile } from '../../src/host/paths.ts'
import { STATE_VERSION, createJsonStore } from '../../src/host/store.ts'
import { API_PREFIX, createApiHandler } from '../../src/host/http.ts'
import { createToolDefinitions } from '../../src/host/tools.ts'
import { decidePreExecute } from '../../src/host/approval.ts'

const PG_URL = process.env.DSH_DB_POSTGRES_URL
const PG_SSL_URL = process.env.DSH_DB_POSTGRES_SSL_URL
const MYSQL_URL = process.env.DSH_DB_MYSQL_URL
const MONGO_URL = process.env.DSH_DB_MONGO_URL
const REDIS_URL = process.env.DSH_DB_REDIS_URL
const MONGO_SSL_MODE = process.env.DSH_DB_MONGO_SSL_MODE ?? 'disable'
const HAS_ANY = [PG_URL, PG_SSL_URL, MYSQL_URL, MONGO_URL, REDIS_URL].some(Boolean)
const RUN = randomBytes(4).toString('hex')
const skipUnless = (name, url) => ({ skip: url === undefined ? `需要 ${name}` : false })

/** 往 URL 上追加 query 参数（保留原有 query / userinfo）。 */
function withQuery(url, key, value) {
  const parsed = new URL(url)
  parsed.searchParams.set(key, value)
  return parsed.toString()
}

/** MySQL 测试实例启了 TLS 但用的是自签证书：默认把 URL 补成 ssl-mode=REQUIRED（加密、不校验证书）。 */
function mysqlUrl(url) {
  const parsed = new URL(url)
  const hasSsl = [...parsed.searchParams.keys()].some(key => /^(ssl-?mode|sslmode|ssl|tls)$/i.test(key))
  return hasSsl ? url : withQuery(url, 'ssl-mode', 'REQUIRED')
}

/** 建一整套临时服务栈：临时 DSH_HOME + 临时 store + 随机端口 HTTP server + 19 个工具。 */
async function createStack() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-http-live-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const warnings = []
  const report = message => warnings.push(String(message))
  const store = createJsonStore({
    file: connectionsFile(),
    version: STATE_VERSION,
    empty: emptyConnections,
    sanitize: sanitizeConnections,
    onError: report,
  })
  await store.load()
  const history = createHistoryStore({ file: historyFile(), onError: report })
  await history.load()
  const pool = createPoolManager()
  const connections = createConnectionsService({ store, pool, history, onWarn: report })
  const data = createDataService({ connections, pool, history, now: () => new Date() })
  const confirmations = createConfirmationStore()
  const handler = createApiHandler({ connections, data, history, confirmations, onError: report })
  const server = createServer((req, res) => {
    void handler(req, res)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${API_PREFIX}`
  const tools = createToolDefinitions({ connections, data, history })
  const byName = name => tools.find(tool => tool.name === name)

  async function post(path, body, headers = {}) {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    let json = null
    try {
      json = await response.json()
    } catch {
      // 非 JSON 响应（不应发生）；断言里用 status 报出来。
    }
    return { status: response.status, json, headers: response.headers }
  }
  async function get(path, headers = {}) {
    const response = await fetch(base + path, { headers })
    let json = null
    try {
      json = await response.json()
    } catch {}
    return { status: response.status, json, headers: response.headers }
  }
  async function issue(body, kind) {
    const response = await post('/confirm/issue', { ...body, kind })
    assert.equal(response.status, 200, `签票失败：${JSON.stringify(response.json)}`)
    return response.json.ticket
  }
  /** 先按 kind 签票，再执行同一份 body。 */
  async function confirmed(path, body, kind) {
    const ticket = await issue(body, kind)
    return await post(path, { ...body, ticket })
  }
  async function close() {
    await new Promise(resolve => server.close(resolve))
    await pool.dispose().catch(() => {})
    await history.flush().catch(() => {})
    history.dispose?.()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true }).catch(() => {})
  }
  return { home, base, post, get, issue, confirmed, close, connections, data, history, tools, byName, confirmations, pool, warnings }
}

test('HTTP 接口 + 工具：真实数据库联调', { skip: HAS_ANY ? false : '没有设置 DSH_DB_*_URL（见文件头）' }, async t => {
  const ctx = await createStack()
  const suffix = `h${RUN}`
  try {
    await t.test('连接生命周期：create / test / update / duplicate / delete / state 脱敏', skipUnless('DSH_DB_POSTGRES_URL', PG_URL), async () => {
      const post = ctx.post
      const get = ctx.get
      let r = await post('/action', {
        action: 'create',
        profile: { name: `${suffix}-ro`, type: 'postgres', url: PG_URL },
      })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const ro = r.json.connection
      assert.equal(ro.type, 'postgres')
      assert.equal(ro.allowWrites, false)
      assert.equal(ro.hasPassword, true)
      assert.ok(ro.url.includes('***'), '连接 URL 的 userinfo 必须脱敏')
      assert.ok(!JSON.stringify(r.json).includes('dsh-test-pass'), '响应里不能回显密码')

      r = await get('/state')
      assert.equal(r.status, 200)
      assert.equal(r.json.ok, true)
      assert.ok(Number.isInteger(r.json.revision), 'state.revision 应是整数')
      assert.ok(r.json.connections.some(item => item.id === ro.id))
      assert.ok(!JSON.stringify(r.json).includes('dsh-test-pass'), '/state 不能回显密码')

      // /test：已保存连接 + 未保存表单（真实连库，返回版本与延迟）
      r = await post('/test', { id: ro.id })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.match(r.json.result.serverVersion, /PostgreSQL/)
      assert.ok(r.json.result.latencyMs >= 0)
      r = await post('/test', { profile: { name: `${suffix}-form`, type: 'postgres', url: PG_URL } })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.match(r.json.result.serverVersion, /PostgreSQL/)

      // 错误密码 → 502 AUTH_FAILED；未知数据库 → 502 CONNECTION_FAILED
      const badPass = new URL(PG_URL)
      badPass.password = 'definitely-wrong-password'
      r = await post('/test', { profile: { name: `${suffix}-badpass`, type: 'postgres', url: badPass.toString() } })
      assert.equal(r.status, 502, JSON.stringify(r.json))
      assert.equal(r.json.error.code, 'AUTH_FAILED')
      const missingDb = new URL(PG_URL)
      missingDb.pathname = `/no_such_db_${suffix}`
      r = await post('/test', { profile: { name: `${suffix}-nodb`, type: 'postgres', url: missingDb.toString() } })
      assert.equal(r.status, 502, JSON.stringify(r.json))
      assert.equal(r.json.error.code, 'CONNECTION_FAILED')

      // 名称冲突 / 未知类型 / URL 里无法识别的 sslmode → 400
      r = await post('/action', { action: 'create', profile: { name: `${suffix}-ro`, type: 'postgres', url: PG_URL } })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'NAME_TAKEN')
      r = await post('/action', { action: 'create', profile: { name: `${suffix}-oracle`, type: 'oracle' } })
      assert.equal(r.status, 400)
      assert.ok(['UNKNOWN_TYPE', 'INVALID_INPUT'].includes(r.json.error.code))
      r = await post('/action', {
        action: 'create',
        profile: { name: `${suffix}-badssl`, type: 'postgres', url: withQuery(PG_URL, 'sslmode', 'bogus') },
      })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'INVALID_INPUT')

      // 新建连接同时打开写开关：必须带 config 票据（confirm:true 不算）
      const createWritable = {
        action: 'create',
        profile: { name: `${suffix}-rw`, type: 'postgres', url: PG_URL, allowWrites: true },
      }
      r = await post('/action', createWritable)
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
      r = await post('/action', { ...createWritable, confirm: true })
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
      r = await ctx.confirmed('/action', createWritable, 'config')
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const rw = r.json.connection
      assert.equal(rw.allowWrites, true)

      // 改名字 / 颜色：不动写开关 → 不要票据
      r = await post('/action', { action: 'update', id: rw.id, patch: { name: `${suffix}-rw2`, color: 'blue' } })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.equal(r.json.connection.name, `${suffix}-rw2`)
      assert.equal(r.json.connection.color, 'blue')

      // 关闭写开关也要票据；打开还要求 confirmName 逐字相等
      r = await post('/action', { action: 'update', id: rw.id, patch: { allowWrites: false } })
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
      r = await ctx.confirmed('/action', { action: 'update', id: rw.id, patch: { allowWrites: false } }, 'config')
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.equal(r.json.connection.allowWrites, false)
      const enableBody = { action: 'update', id: rw.id, patch: { allowWrites: true }, confirmName: `${suffix}-rw2` }
      r = await post('/action', enableBody)
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
      const enableTicket = await ctx.issue(enableBody, 'config')
      r = await post('/action', { ...enableBody, confirmName: 'wrong-name', ticket: enableTicket })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'CONFIRM_MISMATCH')
      r = await ctx.confirmed('/action', enableBody, 'config')
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.equal(r.json.connection.allowWrites, true)
      // PG 唯一冲突：/rows/insert 保留驱动的 CONFLICT 码（409），不塌缩成 400 QUERY_FAILED
      r = await post('/rows/insert', { connectionId: rw.id, table: 'items', values: { id: 1, name: `dup-${suffix}` } })
      assert.equal(r.status, 409, JSON.stringify(r.json))
      assert.equal(r.json.error.code, 'CONFLICT')

      // 改 endpoint 且没显式给新密码 → 旧密码清空（passwordCleared）
      r = await post('/action', {
        action: 'create',
        profile: {
          name: `${suffix}-cred`, type: 'postgres', host: '127.0.0.1', port: 5432,
          username: 'dsh', password: 'dsh-test-pass', database: 'dsh_live',
        },
      })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const cred = r.json.connection
      assert.equal(cred.hasPassword, true)
      r = await post('/action', { action: 'update', id: cred.id, patch: { host: 'localhost' } })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.equal(r.json.passwordCleared, true)
      assert.equal(r.json.connection.hasPassword, false)
      r = await ctx.confirmed('/action', { action: 'delete', id: cred.id, confirmName: `${suffix}-cred` }, 'config')
      assert.equal(r.status, 200)

      // duplicate（含密码）→ 查询产生历史 → 删除要票据 + 精确 confirmName，并清掉该连接历史
      r = await post('/action', { action: 'duplicate', id: ro.id, newName: `${suffix}-dup` })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const dup = r.json.connection
      assert.equal(dup.name, `${suffix}-dup`)
      assert.equal(dup.hasPassword, true)
      r = await post('/query', { connectionId: dup.id, sql: 'SELECT 1 AS n' })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      r = await get(`/history?connectionId=${dup.id}`)
      assert.ok(r.json.entries.length >= 1)
      r = await post('/action', { action: 'delete', id: dup.id, confirmName: `${suffix}-dup` })
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
      r = await ctx.confirmed('/action', { action: 'delete', id: dup.id, confirmName: 'nope' }, 'config')
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'CONFIRM_MISMATCH')
      r = await ctx.confirmed('/action', { action: 'delete', id: dup.id, confirmName: `${suffix}-dup` }, 'config')
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.equal(r.json.deleted.id, dup.id)
      r = await get('/state')
      assert.ok(!r.json.connections.some(item => item.id === dup.id))
      r = await get(`/history?connectionId=${dup.id}`)
      assert.equal(r.json.entries.length, 0, '删除连接应清掉它的历史')

      // 畸形 action → 400；不存在连接 → 404
      r = await post('/action', { })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'INVALID_INPUT')
      r = await post('/query', { connectionId: 'c_missing', sql: 'SELECT 1' })
      assert.equal(r.status, 404)
      assert.equal(r.json.error.code, 'NOT_FOUND')
      r = await get('/databases')
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'INVALID_INPUT')
      r = await get('/databases?connectionId=c_missing')
      assert.equal(r.status, 404)
    })

    await t.test('PostgreSQL 只读：目录 / describe / query / rows / 错误映射 / schema 隔离', skipUnless('DSH_DB_POSTGRES_URL', PG_URL), async () => {
      const post = ctx.post
      const get = ctx.get
      let r = await post('/action', { action: 'create', profile: { name: `${suffix}-pgread`, type: 'postgres', url: PG_URL } })
      assert.equal(r.status, 200)
      const id = r.json.connection.id

      r = await get(`/databases?connectionId=${id}`)
      assert.equal(r.status, 200)
      assert.ok(r.json.databases.some(db => db.name === 'dsh_live'))
      r = await get(`/schemas?connectionId=${id}&database=dsh_live`)
      assert.equal(r.status, 200)
      assert.ok(r.json.schemas.some(schema => schema.name === 'public'))
      r = await get(`/tables?connectionId=${id}`)
      assert.equal(r.status, 200)
      assert.ok(r.json.tables.some(table => table.name === 'items' && table.kind === 'table'))
      assert.ok(r.json.tables.some(table => table.name === 'cheap_items' && table.kind === 'view'))
      r = await get(`/tables?connectionId=${id}&like=cheap`)
      assert.equal(r.status, 200)
      assert.ok(r.json.tables.every(table => table.name.includes('cheap')))

      r = await post('/describe', { connectionId: id, table: 'items' })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const columns = r.json.description.columns
      assert.ok(columns.some(column => column.name === 'id' && column.key === 'PK'))
      assert.ok(r.json.description.indexes.some(index => index.primary === true))

      r = await post('/query', { connectionId: id, sql: 'SELECT id, name FROM items ORDER BY id' })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.ok(r.json.result.rowCount >= 3)
      assert.ok(Array.isArray(r.json.result.rows))
      r = await post('/query', { connectionId: id, sql: 'SELECT id, name FROM items ORDER BY id', maxRows: 1 })
      assert.equal(r.status, 200)
      assert.equal(r.json.result.hasMore, true, 'maxRows 截断应显式带 hasMore')
      assert.equal(r.json.result.rowCount, 1)

      // 多语句 / 未知表 / 权限 / 除零 / 超时
      r = await post('/query', { connectionId: id, sql: 'SELECT 1; SELECT 2' })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'MULTIPLE_STATEMENTS')
      r = await post('/query', { connectionId: id, sql: `SELECT * FROM no_such_table_${suffix}` })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'QUERY_FAILED')
      r = await post('/query', { connectionId: id, sql: 'SELECT * FROM pg_authid' })
      assert.equal(r.status, 403, JSON.stringify(r.json))
      assert.equal(r.json.error.code, 'FORBIDDEN')
      r = await post('/query', { connectionId: id, sql: 'SELECT 1/0' })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'QUERY_FAILED')
      r = await post('/query', { connectionId: id, sql: 'SELECT pg_sleep(3)', timeoutMs: 1000 })
      assert.equal(r.status, 504, JSON.stringify(r.json))
      assert.equal(r.json.error.code, 'TIMEOUT')
      // 写 SQL 走 /query → 403 DANGEROUS_SQL；/script 未开写 → 403 WRITES_DISABLED
      r = await post('/query', { connectionId: id, sql: 'DELETE FROM items WHERE id = 999999' })
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'DANGEROUS_SQL')
      r = await post('/script', { connectionId: id, sql: 'DELETE FROM items WHERE id = 999999' })
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'WRITES_DISABLED')

      // schema 参数决定 search_path，且请求结束复位（不在连接池里泄漏）
      r = await post('/query', { connectionId: id, schema: 'app', sql: 'SELECT * FROM settings' })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.ok(r.json.result.rowCount >= 1)
      r = await post('/query', { connectionId: id, sql: 'SELECT * FROM settings' })
      assert.equal(r.status, 400, '默认 schema 不应看到 app.settings（search_path 跨请求泄漏）')
      r = await post('/query', { connectionId: id, sql: 'SELECT * FROM app.settings' })
      assert.equal(r.status, 200)
      r = await post('/describe', { connectionId: id, schema: 'app', table: 'settings' })
      assert.equal(r.status, 200)

      // 分页 / 排序 / 筛选 / count
      r = await post('/rows', { connectionId: id, table: 'items', page: 1, pageSize: 2 })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.equal(r.json.rows.length, 2)
      assert.equal(r.json.page, 1)
      assert.equal(r.json.pageSize, 2)
      r = await post('/rows', { connectionId: id, table: 'items', count: true })
      assert.equal(r.status, 200)
      assert.equal(typeof r.json.total, 'number')
      assert.ok(r.json.total >= 3)
      r = await post('/rows', { connectionId: id, table: 'items', sort: { column: 'id', direction: 'desc' } })
      assert.equal(r.status, 200)
      assert.ok(Number(r.json.rows[0][0]) > Number(r.json.rows.at(-1)[0]))
      r = await post('/rows', { connectionId: id, table: 'items', filters: [{ column: 'id', operator: '=', value: '1' }] })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.equal(r.json.rows.length, 1)
      assert.equal(Number(r.json.rows[0][0]), 1)
      r = await post('/rows', { connectionId: id, table: `no_such_table_${suffix}` })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'QUERY_FAILED')
    })

    await t.test('PostgreSQL 17 SSL：URL sslmode 合并且 require / verify-full 可用', skipUnless('DSH_DB_POSTGRES_SSL_URL', PG_SSL_URL), async () => {
      const post = ctx.post
      let r = await post('/action', {
        action: 'create',
        profile: { name: `${suffix}-pgssl`, type: 'postgres', url: withQuery(PG_SSL_URL, 'sslmode', 'require') },
      })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const id = r.json.connection.id
      assert.equal(r.json.connection.sslMode, 'require', 'URL query 的 sslmode 应并入连接字段')
      r = await post('/test', { id })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.match(r.json.result.serverVersion, /PostgreSQL 17/)
      r = await post('/query', { connectionId: id, sql: 'SELECT current_database() AS db' })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.equal(r.json.result.rows[0][0], 'dsh_live')

      if (process.env.NODE_EXTRA_CA_CERTS !== undefined) {
        r = await post('/action', {
          action: 'create',
          profile: { name: `${suffix}-pgverify`, type: 'postgres', url: withQuery(PG_SSL_URL, 'sslmode', 'verify-full') },
        })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        r = await post('/test', { id: r.json.connection.id })
        assert.equal(r.status, 200, `verify-full 需要 CA 与主机名匹配：${JSON.stringify(r.json)}`)
        assert.match(r.json.result.serverVersion, /PostgreSQL 17/)
      }
    })

    await t.test('MySQL 只读：连接 / 目录 / query / describe / database 参数切换后复位', skipUnless('DSH_DB_MYSQL_URL', MYSQL_URL), async () => {
      const post = ctx.post
      const get = ctx.get
      let r = await post('/action', { action: 'create', profile: { name: `${suffix}-myread`, type: 'mysql', url: mysqlUrl(MYSQL_URL) } })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const id = r.json.connection.id
      r = await post('/test', { id })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.match(r.json.result.serverVersion, /26\.10|MariaDB|MySQL/)
      r = await get(`/databases?connectionId=${id}`)
      assert.equal(r.status, 200)
      assert.ok(r.json.databases.some(db => db.name === 'dsh_live'))
      r = await get(`/tables?connectionId=${id}`)
      assert.equal(r.status, 200)
      assert.ok(r.json.tables.some(table => table.name === 'items'))
      r = await post('/describe', { connectionId: id, table: 'items' })
      assert.equal(r.status, 200)
      assert.ok(r.json.description.columns.some(column => column.name === 'id' && column.key === 'PK'))
      r = await post('/query', { connectionId: id, sql: 'SELECT id, name FROM items ORDER BY id' })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.ok(r.json.result.rowCount >= 3)
      r = await post('/query', { connectionId: id, sql: `SELECT * FROM no_such_table_${suffix}` })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'QUERY_FAILED')
      // database 参数真的切库，且下一个请求回到默认库
      r = await post('/query', { connectionId: id, database: 'information_schema', sql: 'SELECT DATABASE() AS db' })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.equal(r.json.result.rows[0][0], 'information_schema')
      r = await post('/query', { connectionId: id, sql: 'SELECT DATABASE() AS db' })
      assert.equal(r.json.result.rows[0][0], 'dsh_live')
    })

    await t.test('MongoDB 只读：find / aggregate / count / distinct / EJSON / 只读白名单', skipUnless('DSH_DB_MONGO_URL', MONGO_URL), async () => {
      const post = ctx.post
      const get = ctx.get
      let r = await post('/action', {
        action: 'create',
        profile: { name: `${suffix}-moread`, type: 'mongodb', url: MONGO_URL, sslMode: MONGO_SSL_MODE },
      })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const id = r.json.connection.id
      r = await post('/test', { id })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.match(r.json.result.serverVersion, /^8\./)
      // 默认 prefer 对明文 Mongo 应能回落成功（mongo-live 修复前这里是 10s/ CONNECTION_FAILED）
      r = await post('/test', { profile: { name: `${suffix}-mongo-prefer`, type: 'mongodb', url: MONGO_URL } })
      assert.equal(r.status, 200, `Mongo 默认 prefer 应回落明文：${JSON.stringify(r.json)}`)
      r = await get(`/databases?connectionId=${id}`)
      assert.equal(r.status, 200)
      assert.ok(r.json.databases.some(db => db.name === 'dsh_live'))
      r = await get(`/tables?connectionId=${id}`)
      assert.equal(r.status, 200)
      assert.ok(r.json.tables.some(item => item.name === 'items' && item.kind === 'collection'))
      r = await post('/describe', { connectionId: id, table: 'items' })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.ok(r.json.description.columns.some(column => column.name === '_id' && column.key === 'PK'))

      r = await post('/query', { connectionId: id, operation: { op: 'find', collection: 'items', sort: { _id: 1 }, limit: 3 } })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.ok(r.json.result.rowCount >= 1)
      // EJSON：Decimal128 / Date / Binary / Long 等不直接变成 JS 原生值
      assert.ok(JSON.stringify(r.json).includes('$numberDecimal'), 'Decimal128 应按 EJSON 返回')
      r = await post('/query', { connectionId: id, operation: { op: 'aggregate', collection: 'items', pipeline: [{ $match: {} }, { $count: 'n' }] } })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      r = await post('/query', { connectionId: id, operation: { op: 'count', collection: 'items' } })
      assert.equal(r.status, 200)
      assert.equal(Number(r.json.result.rows[0][0]), 3)
      r = await post('/query', { connectionId: id, operation: { op: 'distinct', collection: 'items', field: 'name' } })
      assert.equal(r.status, 200)
      assert.ok(r.json.result.rows.length >= 3)
      // 写阶段 / 服务端 JS 被白名单拒绝
      r = await post('/query', { connectionId: id, operation: { op: 'aggregate', collection: 'items', pipeline: [{ $out: `no_${suffix}` }] } })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'UNSUPPORTED_OPERATION')
      r = await post('/query', { connectionId: id, operation: { op: 'find', collection: 'items', filter: { $where: 'return true' } } })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'UNSUPPORTED_OPERATION')
      r = await post('/query', { connectionId: id, operation: { op: 'bogus', collection: 'items' } })
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'INVALID_INPUT')
    })

    await t.test('票据链：危险 /script 一次性、换 body / 换 kind / 重放 / 过期都拒绝，confirm:true 不算授权', skipUnless('DSH_DB_POSTGRES_URL', PG_URL), async () => {
      const post = ctx.post
      let r = await ctx.confirmed('/action', {
        action: 'create',
        profile: { name: `${suffix}-ticket`, type: 'postgres', url: PG_URL, allowWrites: true },
      }, 'config')
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const id = r.json.connection.id
      const sql = `CREATE TEMP TABLE ticket_${suffix} (id int)`
      const body = { connectionId: id, sql }

      r = await post('/script', body)
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
      r = await post('/script', { ...body, confirm: true })
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')

      // 错 kind：rows-write 票据不能用于 script
      r = await ctx.issue(body, 'rows-write')
      r = await post('/script', { ...body, ticket: r })
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'CONFIRM_INVALID')

      // 换 body：摘要不符 → 拒绝；随后原 body 仍可用（错 body 不消耗票据）
      let ticket = await ctx.issue(body, 'script')
      r = await post('/script', { ...body, sql: `CREATE TEMP TABLE other_${suffix} (id int)`, ticket })
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'CONFIRM_INVALID')
      // 键序无关：同一份语义、不同顶层键序 → 同一摘要
      r = await post('/script', { sql, connectionId: id, ticket })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.equal(r.json.ok, true)
      r = await post('/script', { ...body, ticket })
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'CONFIRM_INVALID', '票据应一次性')

      // 过期票据（独立 handler，30ms TTL）
      const shortStore = createConfirmationStore({ ttlMs: 30 })
      const shortHandler = createApiHandler({ connections: ctx.connections, data: ctx.data, history: ctx.history, confirmations: shortStore })
      const shortServer = createServer((req, res) => {
        void shortHandler(req, res)
      })
      await new Promise(resolve => shortServer.listen(0, '127.0.0.1', resolve))
      try {
        const shortBase = `http://127.0.0.1:${shortServer.address().port}${API_PREFIX}`
        const issued = await fetch(`${shortBase}/confirm/issue`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...body, kind: 'script' }),
        }).then(response => response.json())
        assert.equal(issued.ok, true)
        await new Promise(resolve => setTimeout(resolve, 80))
        const expired = await fetch(`${shortBase}/script`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...body, ticket: issued.ticket }),
        })
        assert.equal(expired.status, 403)
        assert.equal((await expired.json()).error.code, 'CONFIRM_EXPIRED')
      } finally {
        await new Promise(resolve => shortServer.close(resolve))
      }
    })

    await t.test('MySQL 行数据 / 导入 / 脚本：dryRun、事务回滚、多 key 删除票据、DDL 票据', skipUnless('DSH_DB_MYSQL_URL', MYSQL_URL), async () => {
      const post = ctx.post
      let r = await ctx.confirmed('/action', {
        action: 'create',
        profile: { name: `${suffix}-mywrite`, type: 'mysql', url: mysqlUrl(MYSQL_URL), allowWrites: true },
      }, 'config')
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const id = r.json.connection.id
      const table = `http_live_${suffix}`
      const ddl = `CREATE TABLE IF NOT EXISTS ${table} (id INT PRIMARY KEY, name VARCHAR(64) NOT NULL, note VARCHAR(64) NULL)`
      try {
        // 危险 DDL：不带票据 403；带 script 票据成功，逐条结果标 dangerous
        r = await post('/script', { connectionId: id, sql: ddl })
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
        r = await ctx.confirmed('/script', { connectionId: id, sql: ddl }, 'script')
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.statements[0].statementClass, 'dangerous')
        assert.equal(r.json.ok, true)

        // 行插入：dryRun 只返回语句 / 参数，不写库
        r = await post('/rows/insert', { connectionId: id, table, values: { id: 1, name: 'alpha' }, dryRun: true })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.statements.length, 1)
        assert.ok(Array.isArray(r.json.statements[0].params))
        r = await post('/query', { connectionId: id, sql: `SELECT COUNT(*) AS n FROM ${table}` })
        assert.equal(Number(r.json.result.rows[0][0]), 0)

        for (const [rowId, name] of [[1, 'alpha'], [2, 'beta'], [3, 'gamma']]) {
          r = await post('/rows/insert', { connectionId: id, table, values: { id: rowId, name } })
          assert.equal(r.status, 200, JSON.stringify(r.json))
          assert.equal(r.json.affectedRows, 1)
        }
        r = await post('/rows/update', { connectionId: id, table, key: { id: 1 }, changes: { name: 'alpha2' }, dryRun: true })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.ok(r.json.statements[0].sql.includes('UPDATE'))
        r = await post('/query', { connectionId: id, sql: `SELECT name FROM ${table} WHERE id = 1` })
        assert.equal(r.json.result.rows[0][0], 'alpha', 'dryRun 不能真的修改数据')
        r = await post('/rows/update', { connectionId: id, table, key: { id: 1 }, changes: { name: 'alpha2' } })
        assert.equal(r.status, 200)
        assert.equal(r.json.affectedRows, 1)
        r = await post('/rows/update', { connectionId: id, table, key: { id: 999 }, changes: { name: 'nope' } })
        assert.equal(r.status, 409)
        assert.equal(r.json.error.code, 'CONFLICT')
        // 重复主键插入：必须失败；错误码由 data 层保留（修好前可能是 QUERY_FAILED，修好后是 CONFLICT）
        r = await post('/rows/insert', { connectionId: id, table, values: { id: 1, name: 'dup' } })
        assert.equal(r.status, 409, JSON.stringify(r.json))
        assert.equal(r.json.error.code, 'CONFLICT')

        // 多 key 删除：票据；单 key 不需要
        r = await post('/rows/insert', { connectionId: id, table, values: { id: 4, name: 'delta' } })
        assert.equal(r.status, 200)
        r = await post('/rows/delete', { connectionId: id, table, keys: [{ id: 2 }, { id: 3 }] })
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
        r = await post('/rows/delete', { connectionId: id, table, keys: [{ id: 2 }, { id: 3 }], confirm: true })
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
        r = await ctx.confirmed('/rows/delete', { connectionId: id, table, keys: [{ id: 2 }, { id: 3 }] }, 'rows-write')
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.affectedRows, 2)
        r = await post('/rows/delete', { connectionId: id, table, keys: [{ id: 4 }] })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.affectedRows, 1)

        // CSV 导入：dryRun 预览 / 正式写入 / 重复键整批回滚
        const csv = 'id,name,note\n10,imp-a,first\n11,imp-b,second\n'
        r = await post('/import', { connectionId: id, table, format: 'csv', text: csv, header: true, dryRun: true })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.total, 2)
        assert.equal(r.json.preview.length, 2)
        r = await post('/query', { connectionId: id, sql: `SELECT COUNT(*) AS n FROM ${table}` })
        assert.equal(Number(r.json.result.rows[0][0]), 1, 'dryRun 导入不能落库')
        r = await post('/import', { connectionId: id, table, format: 'csv', text: csv, header: true })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.inserted, 2)
        r = await post('/import', { connectionId: id, table, format: 'csv', text: 'id,name\n10,dup\n12,imp-c\n', header: true, stopOnError: true })
        assert.equal(r.status, 400, JSON.stringify(r.json))
        assert.equal(r.json.error.code, 'IMPORT_FAILED')
        // JSON 导入：缺键走 DEFAULT，显式 null 写 NULL
        r = await post('/import', {
          connectionId: id, table, format: 'json',
          text: JSON.stringify([{ id: 20, name: 'json-a' }, { id: 21, name: 'json-b', note: null }]),
        })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.inserted, 2)
        r = await post('/query', { connectionId: id, sql: `SELECT note FROM ${table} WHERE id = 21` })
        assert.equal(r.json.result.rows[0][0], null)

        // 脚本部分失败：第二条失败时第一条回滚
        r = await post('/script', {
          connectionId: id,
          sql: `UPDATE ${table} SET note = 'should-rollback' WHERE id = 1; INSERT INTO no_such_table_${suffix} (id) VALUES (1)`,
        })
        assert.equal(r.status, 400, JSON.stringify(r.json))
        assert.equal(r.json.ok, false)
        assert.equal(r.json.error.code, 'SCRIPT_PARTIAL_FAILURE')
        assert.equal(r.json.failedCount, 1)
        assert.equal(r.json.rolledBack, true)
        assert.equal(r.json.results[0].ok, true)
        assert.equal(r.json.results[1].ok, false)
        r = await post('/query', { connectionId: id, sql: `SELECT note FROM ${table} WHERE id = 1` })
        assert.notEqual(r.json.result.rows[0][0], 'should-rollback', '失败后第一条写应随事务回滚')
        // 无 WHERE 的 UPDATE 判 dangerous，要票据
        r = await post('/script', { connectionId: id, sql: `UPDATE ${table} SET note = 'danger'` })
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
      } finally {
        // 清理：DROP TABLE 也是 dangerous → 带票据；失败也不让测试进程留下表。
        await ctx.confirmed('/script', { connectionId: id, sql: `DROP TABLE IF EXISTS ${table}` }, 'script').catch(() => {})
      }
    })

    await t.test('MongoDB 写入：insert 免票、update / replace / delete 五种写都要 mongo-write 票据', skipUnless('DSH_DB_MONGO_URL', MONGO_URL), async () => {
      const post = ctx.post
      let r = await ctx.confirmed('/action', {
        action: 'create',
        profile: { name: `${suffix}-mowrite`, type: 'mongodb', url: MONGO_URL, sslMode: MONGO_SSL_MODE, allowWrites: true },
      }, 'config')
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const id = r.json.connection.id
      const collection = `http_live_${suffix}`
      try {
        r = await post('/mongo/write', { connectionId: id, operation: { op: 'insertOne', collection, document: { _id: 'a', v: 1 } } })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.inserted, 1)
        r = await post('/mongo/write', { connectionId: id, operation: { op: 'insertMany', collection, documents: [{ _id: 'b', v: 2 }, { _id: 'c', v: 3 }] } })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.inserted, 2)

        const updateOne = { connectionId: id, operation: { op: 'updateOne', collection, filter: { _id: 'a' }, update: { $set: { v: 7 } } } }
        r = await post('/mongo/write', updateOne)
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
        r = await post('/mongo/write', { ...updateOne, confirm: true })
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
        r = await ctx.confirmed('/mongo/write', updateOne, 'mongo-write')
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.modified, 1)

        const replaceOne = { connectionId: id, operation: { op: 'replaceOne', collection, filter: { _id: 'b' }, document: { v: 9 } } }
        r = await post('/mongo/write', replaceOne)
        assert.equal(r.status, 403)
        r = await ctx.confirmed('/mongo/write', replaceOne, 'mongo-write')
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.modified, 1)

        const deleteOne = { connectionId: id, operation: { op: 'deleteOne', collection, filter: { _id: 'c' } } }
        r = await post('/mongo/write', deleteOne)
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
        r = await ctx.confirmed('/mongo/write', deleteOne, 'mongo-write')
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.deleted, 1)

        const updateMany = { connectionId: id, operation: { op: 'updateMany', collection, filter: { _id: { $in: ['a', 'b'] } }, update: { $set: { tag: 'x' } } } }
        r = await post('/mongo/write', updateMany)
        assert.equal(r.status, 403)
        r = await ctx.confirmed('/mongo/write', updateMany, 'mongo-write')
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.modified, 2)

        // 空 filter 在所有受保护写里都被拒绝（即使带了票据）
        r = await ctx.confirmed('/mongo/write', { connectionId: id, operation: { op: 'deleteMany', collection, filter: {} } }, 'mongo-write')
        assert.equal(r.status, 400, JSON.stringify(r.json))
        assert.equal(r.json.error.code, 'INVALID_INPUT')

        r = await ctx.confirmed('/mongo/write', { connectionId: id, operation: { op: 'deleteMany', collection, filter: { _id: { $in: ['a', 'b'] } } } }, 'mongo-write')
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.deleted, 2)
        r = await post('/query', { connectionId: id, operation: { op: 'count', collection } })
        assert.equal(Number(r.json.result.rows[0][0]), 0)
      } finally {
        await ctx.confirmed('/mongo/write', {
          connectionId: id,
          operation: { op: 'deleteMany', collection, filter: { _id: { $exists: true } } },
        }, 'mongo-write').catch(() => {})
      }
    })

    await t.test('Redis：keys / value / command 读，写门禁，危险命令与结构化删除 / 重命名票据', skipUnless('DSH_DB_REDIS_URL', REDIS_URL), async () => {
      const post = ctx.post
      const get = ctx.get
      let r = await post('/action', { action: 'create', profile: { name: `${suffix}-redis`, type: 'redis', url: REDIS_URL } })
      assert.equal(r.status, 200, JSON.stringify(r.json))
      const id = r.json.connection.id
      const prefix = `http-live:${suffix}:`
      const key = `${prefix}str`
      const key2 = `${prefix}renamed`
      try {
        r = await post('/test', { id })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.match(r.json.result.serverVersion, /Redis/)
        r = await get(`/databases?connectionId=${id}`)
        assert.equal(r.status, 200)
        assert.equal(r.json.databases.length, 16)
        r = await post('/redis/command', { connectionId: id, command: 'PING' })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.result.reply, 'PONG')
        assert.equal(r.json.result.class, 'read')
        // 没开写操作：写命令 403 WRITES_DISABLED
        r = await post('/redis/command', { connectionId: id, command: `SET ${key} hello` })
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'WRITES_DISABLED')

        r = await ctx.confirmed('/action', { action: 'update', id, patch: { allowWrites: true }, confirmName: `${suffix}-redis` }, 'config')
        assert.equal(r.status, 200)

        r = await post('/redis/command', { connectionId: id, command: `SET ${key} hello` })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        r = await post('/redis/value', { connectionId: id, key })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.type, 'string')
        assert.equal(r.json.value, 'hello')
        r = await get(`/redis/keys?connectionId=${id}&pattern=${encodeURIComponent(prefix + '*')}&count=100`)
        assert.equal(r.status, 200)
        assert.ok(r.json.keys.some(item => item.key === key && item.type === 'string'))
        r = await post('/redis/value', { connectionId: id, key: `${prefix}missing` })
        assert.equal(r.status, 200)
        assert.equal(r.json.type, 'none')

        // 危险命令：无票 403；EUAL 带票成功；confirm:true 不算
        r = await post('/redis/command', { connectionId: id, command: 'FLUSHDB' })
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
        r = await post('/redis/command', { connectionId: id, command: 'EVAL "return 1" 0', confirm: true })
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
        r = await post('/redis/command', { connectionId: id, command: 'SELECT 1' })
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
        r = await ctx.confirmed('/redis/command', { connectionId: id, command: 'EVAL "return 1" 0' }, 'redis-command')
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.ok, true)

        // 结构化写：set 免票；del / rename 要 redis-write 票据
        r = await post('/redis/write', { connectionId: id, op: 'set', key: `${prefix}s2`, value: 'v2' })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        r = await post('/redis/write', { connectionId: id, op: 'del', key })
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
        r = await ctx.confirmed('/redis/write', { connectionId: id, op: 'del', key }, 'redis-write')
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(r.json.affected, 1)
        r = await post('/redis/write', { connectionId: id, op: 'rename', key: `${prefix}s2`, newKey: key2 })
        assert.equal(r.status, 403)
        assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
        r = await ctx.confirmed('/redis/write', { connectionId: id, op: 'rename', key: `${prefix}s2`, newKey: key2 }, 'redis-write')
        assert.equal(r.status, 200, JSON.stringify(r.json))
        r = await post('/redis/value', { connectionId: id, key: key2 })
        assert.equal(r.json.value, 'v2')

        // 历史：命令成功 / 失败都记录（kind redis-command）
        r = await get(`/history?connectionId=${id}&limit=50`)
        assert.equal(r.status, 200)
        assert.ok(r.json.entries.some(entry => entry.kind === 'redis-command' && entry.ok === true))
        assert.ok(r.json.entries.some(entry => entry.kind === 'redis-command' && entry.ok === false && entry.errorCode === 'WRITES_DISABLED'))
      } finally {
        await ctx.confirmed('/redis/write', { connectionId: id, op: 'del', key: key2 }, 'redis-write').catch(() => {})
      }
    })

    await t.test('19 个 db_* 工具：schema / 真实 handler（连接、只读、写、Mongo、Redis、历史）', skipUnless('DSH_DB_POSTGRES_URL', PG_URL), async () => {
      const { tools, byName } = ctx
      assert.equal(tools.length, 19)
      const expected = [
        'db_connection_types', 'db_connection_list', 'db_connection_get', 'db_connection_create',
        'db_connection_update', 'db_connection_duplicate', 'db_connection_delete', 'db_connection_test',
        'db_list_databases', 'db_list_tables', 'db_describe_table', 'db_schema_context', 'db_query',
        'db_execute', 'db_mongo_write', 'db_redis_scan', 'db_redis_get', 'db_redis_command', 'db_query_history',
      ]
      assert.deepEqual(tools.map(tool => tool.name), expected)
      for (const tool of tools) {
        assert.equal(typeof tool.description, 'string')
        assert.equal(tool.parameters.type, 'object')
        assert.equal(typeof tool.execute, 'function')
        assert.equal(tool.output.schema.type, 'object')
      }
      // 与 README / approval.ts 一致的描述（http-live 修复：Mongo 单文档写也 ask；删除 / 写开关要审批）
      assert.match(byName('db_mongo_write').description, /单文档/)
      assert.match(byName('db_mongo_write').description, /updateOne/)
      assert.match(byName('db_connection_delete').description, /审批|批准/)
      assert.match(byName('db_connection_create').description, /审批|批准/)
      // 参数 schema 必填项
      assert.deepEqual(byName('db_connection_create').parameters.required, ['name', 'type'])
      assert.deepEqual(byName('db_connection_update').parameters.required, ['id'])
      assert.deepEqual(byName('db_connection_delete').parameters.required, ['id', 'confirmName'])
      assert.deepEqual(byName('db_query').parameters.required, ['id'])
      assert.deepEqual(byName('db_execute').parameters.required, ['id', 'sql'])
      assert.deepEqual(byName('db_mongo_write').parameters.required, ['id', 'operation'])
      assert.deepEqual(byName('db_redis_command').parameters.required, ['id', 'command'])
      assert.ok(!byName('db_query_history').parameters.required)

      let r = await byName('db_connection_types').execute({})
      assert.equal(r.ok, true)
      assert.equal(r.types.length, 5)
      assert.ok(r.types.some(type => type.key === 'postgres' && type.defaultPort === 5432))

      const name = `${suffix}-tool`
      r = await byName('db_connection_create').execute({ name, type: 'postgres', url: PG_URL })
      assert.equal(r.ok, true, JSON.stringify(r))
      const id = r.connection.id
      assert.equal(r.connection.allowWrites, false)
      r = await byName('db_connection_list').execute({})
      assert.equal(r.ok, true)
      assert.ok(r.connections.some(item => item.id === id))
      assert.ok(!JSON.stringify(r).includes('dsh-test-pass'), '工具列表不能回显密码')
      r = await byName('db_connection_get').execute({ id })
      assert.equal(r.ok, true)
      assert.equal(r.connection.id, id)
      assert.equal(r.connection.hasPassword, true)
      r = await byName('db_connection_test').execute({ id })
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.match(r.result.serverVersion, /PostgreSQL/)
      r = await byName('db_connection_update').execute({ id, color: 'green' })
      assert.equal(r.ok, true)
      assert.equal(r.connection.color, 'green')

      r = await byName('db_list_databases').execute({ id })
      assert.equal(r.ok, true)
      assert.ok(r.databases.some(db => db.name === 'dsh_live'))
      r = await byName('db_list_tables').execute({ id, schema: 'app' })
      assert.equal(r.ok, true)
      assert.ok(r.tables.some(table => table.name === 'settings'))
      r = await byName('db_describe_table').execute({ id, table: 'items' })
      assert.equal(r.ok, true)
      assert.ok(r.description.columns.some(column => column.name === 'id' && column.key === 'PK'))
      r = await byName('db_schema_context').execute({ id, tables: ['items'] })
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.equal(r.tableCount, 1)
      assert.match(r.context, /^items\(/)
      r = await byName('db_query').execute({ id, sql: 'SELECT COUNT(*) AS n FROM items' })
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.ok(Number(r.result.rows[0][0]) >= 3)
      r = await byName('db_query').execute({ id, sql: 'DELETE FROM items WHERE id = 999999' })
      assert.equal(r.ok, false)
      assert.equal(r.error.code, 'DANGEROUS_SQL')
      r = await byName('db_query').execute({ id, sql: `SELECT * FROM no_such_table_${suffix}` })
      assert.equal(r.ok, false)
      assert.equal(r.error.code, 'QUERY_FAILED')

      // 只读连接上 db_execute 拒绝，库里不产生写入
      const marker = `tool_probe_${suffix}`
      r = await byName('db_execute').execute({ id, sql: `DELETE FROM items WHERE name = '${marker}'` })
      assert.equal(r.ok, false)
      assert.equal(r.error.code, 'WRITES_DISABLED')

      // 模拟审批通过：把连接改成允许写（真实执行 update 工具），再走真实写入
      r = await byName('db_connection_update').execute({ id, allowWrites: true })
      assert.equal(r.ok, true)
      assert.equal(r.connection.allowWrites, true)
      r = await byName('db_execute').execute({ id, sql: `INSERT INTO items (name) VALUES ('${marker}')` })
      assert.equal(r.ok, true, JSON.stringify(r))
      r = await byName('db_query').execute({ id, sql: `SELECT COUNT(*) AS n FROM items WHERE name = '${marker}'` })
      assert.equal(Number(r.result.rows[0][0]), 1)
      r = await byName('db_execute').execute({ id, sql: `DELETE FROM items WHERE name = '${marker}'` })
      assert.equal(r.ok, true, JSON.stringify(r))
      r = await byName('db_execute').execute({ id, sql: `DELETE FROM items WHERE name = '${marker}'; SELECT 1` })
      assert.equal(r.ok, false)
      assert.equal(r.error.code, 'MULTIPLE_STATEMENTS')

      // duplicate → delete（confirmName 必须精确）
      r = await byName('db_connection_duplicate').execute({ id, newName: `${suffix}-toold` })
      assert.equal(r.ok, true)
      const dupId = r.connection.id
      r = await byName('db_connection_delete').execute({ id: dupId, confirmName: 'wrong' })
      assert.equal(r.ok, false)
      assert.equal(r.error.code, 'CONFIRM_MISMATCH')
      r = await byName('db_connection_delete').execute({ id: dupId, confirmName: `${suffix}-toold` })
      assert.equal(r.ok, true)

      // 可选：Mongo / Redis 工具走真实库
      if (MONGO_URL) {
        r = await byName('db_connection_create').execute({ name: `${suffix}-toolmongo`, type: 'mongodb', url: MONGO_URL, sslMode: MONGO_SSL_MODE, allowWrites: true })
        assert.equal(r.ok, true, JSON.stringify(r))
        const mid = r.connection.id
        const collection = `http_live_tool_${suffix}`
        r = await byName('db_mongo_write').execute({ id: mid, operation: { op: 'insertOne', collection, document: { _id: 't', v: 1 } } })
        assert.equal(r.ok, true, JSON.stringify(r))
        r = await byName('db_query').execute({ id: mid, operation: { op: 'count', collection } })
        assert.equal(r.ok, true)
        assert.equal(Number(r.result.rows[0][0]), 1)
        r = await byName('db_mongo_write').execute({ id: mid, operation: { op: 'deleteMany', collection, filter: { _id: { $exists: true } } } })
        assert.equal(r.ok, true, JSON.stringify(r))
      }
      if (REDIS_URL) {
        r = await byName('db_connection_create').execute({ name: `${suffix}-toolredis`, type: 'redis', url: REDIS_URL, allowWrites: true })
        assert.equal(r.ok, true, JSON.stringify(r))
        const rid = r.connection.id
        const key = `http-live:${suffix}:tool`
        r = await byName('db_redis_command').execute({ id: rid, command: `SET ${key} v` })
        assert.equal(r.ok, true, JSON.stringify(r))
        r = await byName('db_redis_scan').execute({ id: rid, pattern: `http-live:${suffix}:*`, count: 100 })
        assert.equal(r.ok, true, JSON.stringify(r))
        assert.ok(r.keys.some(item => item.key === key))
        r = await byName('db_redis_get').execute({ id: rid, key })
        assert.equal(r.ok, true, JSON.stringify(r))
        assert.equal(r.value, 'v')
        r = await byName('db_redis_command').execute({ id: rid, command: `DEL ${key}` })
        assert.equal(r.ok, true, JSON.stringify(r))
      }

      r = await byName('db_query_history').execute({ limit: 5 })
      assert.equal(r.ok, true)
      assert.ok(Array.isArray(r.entries))
      assert.ok(r.entries.length >= 1)
    })

    await t.test('审批 decidePreExecute：写开关 / 删除 / 危险 SQL / Mongo / Redis 的 ask、deny 与「拒绝后未写库」', skipUnless('DSH_DB_POSTGRES_URL', PG_URL), async () => {
      const post = ctx.post
      const byName = ctx.byName
      let r = await post('/action', { action: 'create', profile: { name: `${suffix}-appr`, type: 'postgres', url: PG_URL } })
      assert.equal(r.status, 200)
      const id = r.json.connection.id

      // 只读连接上的 db_execute：deny（不是 ask）；没有调用数据层 → 历史不增长、库里不变
      const before = (await ctx.get('/history?limit=200')).json.entries.length
      let d = decidePreExecute({ name: 'db_execute', arguments: { id, sql: "DELETE FROM items WHERE name = 'approval-probe'" } }, ctx.connections)
      assert.equal(d?.kind, 'deny')
      assert.match(d.reason, /允许写操作/)
      const after = (await ctx.get('/history?limit=200')).json.entries.length
      assert.equal(after, before, '被拒的调用不应触发数据层（也不记历史）')
      const probeCount = await byName('db_query').execute({ id, sql: "SELECT COUNT(*) AS n FROM items WHERE name = 'approval-probe'" })
      assert.equal(Number(probeCount.result.rows[0][0]), 0)

      // 打开已有连接的写开关 → ask；不执行时连接仍是只读
      d = decidePreExecute({ name: 'db_connection_update', arguments: { id, allowWrites: true } }, ctx.connections)
      assert.equal(d?.kind, 'ask')
      assert.match(d.reason, /允许写操作/)
      assert.ok(d.displayReason.zh.length > 0 && d.displayReason.en.length > 0)
      r = await ctx.get('/state')
      assert.equal(r.json.connections.find(item => item.id === id).allowWrites, false)

      // 模拟批准后执行 update 工具（真实落盘；之后 db_execute 才不再 deny）
      const updateResult = await byName('db_connection_update').execute({ id, allowWrites: true })
      assert.equal(updateResult.ok, true)
      d = decidePreExecute({ name: 'db_execute', arguments: { id, sql: "DELETE FROM items WHERE name = 'approval-probe'" } }, ctx.connections)
      assert.equal(d, undefined, '已开写 + 普通 DML 应放行')
      // 危险 DDL → ask；未执行前库内没有这张临时表
      d = decidePreExecute({ name: 'db_execute', arguments: { id, sql: `DROP TABLE items` } }, ctx.connections)
      assert.equal(d?.kind, 'ask')
      assert.match(d.reason, /危险 SQL/)
      d = decidePreExecute({ name: 'db_connection_delete', arguments: { id, confirmName: `${suffix}-appr` } }, ctx.connections)
      assert.equal(d?.kind, 'ask')
      assert.match(d.reason, /不可恢复/)
      d = decidePreExecute({ name: 'db_connection_create', arguments: { name: `${suffix}-new`, type: 'postgres', url: PG_URL, allowWrites: true } }, ctx.connections)
      assert.equal(d?.kind, 'ask')
      d = decidePreExecute({ name: 'db_connection_create', arguments: { name: `${suffix}-new`, type: 'postgres', url: PG_URL } }, ctx.connections)
      assert.equal(d, undefined)
      // 只读连接上的写 SQL → deny（而非 ask）
      d = decidePreExecute({ name: 'db_execute', arguments: { id: 'c_missing', sql: 'DROP TABLE items' } }, ctx.connections)
      assert.equal(d, undefined)

      if (MYSQL_URL) {
        r = await ctx.confirmed('/action', {
          action: 'create',
          profile: { name: `${suffix}-apprmy`, type: 'mysql', url: mysqlUrl(MYSQL_URL), allowWrites: true },
        }, 'config')
        assert.equal(r.status, 200, JSON.stringify(r.json))
        const mysqlId = r.json.connection.id
        const table = `http_approval_${suffix}`
        d = decidePreExecute({ name: 'db_execute', arguments: { id: mysqlId, sql: `CREATE TABLE ${table} (id INT)` } }, ctx.connections)
        assert.equal(d?.kind, 'ask', 'MySQL DDL 必须 ask')
        // 「用户拒绝」→ 不调用 execute：库内不存在该表
        r = await ctx.post('/query', { connectionId: mysqlId, sql: `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'dsh_live' AND table_name = '${table}'` })
        assert.equal(r.status, 200, JSON.stringify(r.json))
        assert.equal(Number(r.json.result.rows[0][0]), 0, '拒绝审批后不能写入')
        // 批准后执行（tools 层走 approved:true；真实审批由上面的 decidePreExecute 模拟）
        r = await ctx.byName('db_execute').execute({ id: mysqlId, sql: `CREATE TABLE ${table} (id INT)` })
        assert.equal(r.ok, true, JSON.stringify(r))
        r = await ctx.post('/query', { connectionId: mysqlId, sql: `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'dsh_live' AND table_name = '${table}'` })
        assert.equal(Number(r.json.result.rows[0][0]), 1)
        r = await ctx.byName('db_execute').execute({ id: mysqlId, sql: `DROP TABLE ${table}` })
        assert.equal(r.ok, true, JSON.stringify(r))
      }

      if (MONGO_URL) {
        r = await ctx.confirmed('/action', {
          action: 'create',
          profile: { name: `${suffix}-apprmo`, type: 'mongodb', url: MONGO_URL, sslMode: MONGO_SSL_MODE, allowWrites: true },
        }, 'config')
        assert.equal(r.status, 200)
        const mongoId = r.json.connection.id
        d = decidePreExecute({ name: 'db_mongo_write', arguments: { id: mongoId, operation: { op: 'updateOne', collection: 'x', filter: { _id: 1 }, update: { $set: { v: 1 } } } } }, ctx.connections)
        assert.equal(d?.kind, 'ask')
        assert.match(d.reason, /filter/)
        d = decidePreExecute({ name: 'db_mongo_write', arguments: { id: mongoId, operation: { op: 'insertOne', collection: 'x', document: { v: 1 } } } }, ctx.connections)
        assert.equal(d, undefined)
      }

      if (REDIS_URL) {
        r = await ctx.confirmed('/action', {
          action: 'create',
          profile: { name: `${suffix}-apprredis`, type: 'redis', url: REDIS_URL, allowWrites: true },
        }, 'config')
        assert.equal(r.status, 200)
        const redisId = r.json.connection.id
        d = decidePreExecute({ name: 'db_redis_command', arguments: { id: redisId, command: 'EVAL "return 1" 0' } }, ctx.connections)
        assert.equal(d?.kind, 'ask')
        d = decidePreExecute({ name: 'db_redis_command', arguments: { id: redisId, command: 'SET k v' } }, ctx.connections)
        assert.equal(d, undefined)
        const roRedis = await ctx.post('/action', { action: 'duplicate', id: redisId, newName: `${suffix}-apprredis-ro` })
        assert.equal(roRedis.status, 200)
        // duplicate 会复制写开关；显式关掉再验证只读连接上的写命令 deny
        r = await ctx.confirmed('/action', {
          action: 'update', id: roRedis.json.connection.id, patch: { allowWrites: false },
        }, 'config')
        assert.equal(r.status, 200)
        d = decidePreExecute({ name: 'db_redis_command', arguments: { id: roRedis.json.connection.id, command: 'SET k v' } }, ctx.connections)
        assert.equal(d?.kind, 'deny')
      }
    })

    await t.test('历史：成功 / 失败都记、写操作（db_execute / redis）记、文本脱敏、按连接与全局清空', skipUnless('DSH_DB_POSTGRES_URL', PG_URL), async () => {
      const post = ctx.post
      const get = ctx.get
      let r = await get('/history?limit=200')
      assert.equal(r.status, 200)
      const entries = r.json.entries
      assert.ok(entries.length >= 5, `历史条目太少：${entries.length}`)
      for (const entry of entries) {
        assert.equal(typeof entry.id, 'string')
        assert.equal(typeof entry.connectionId, 'string')
        assert.equal(typeof entry.ok, 'boolean')
        assert.ok(['sql', 'mongo', 'redis-command'].includes(entry.kind), `未知 history kind: ${entry.kind}`)
      }
      assert.ok(entries.some(entry => entry.ok === false && typeof entry.errorCode === 'string'), '失败查询应有 ok:false + errorCode')
      if (MYSQL_URL !== undefined) {
        assert.ok(entries.some(entry => entry.kind === 'sql' && entry.ok === false && entry.errorCode === 'SCRIPT_PARTIAL_FAILURE'))
      }
      r = await get('/history?limit=2')
      assert.equal(r.status, 200)
      assert.ok(r.json.entries.length <= 2)
      r = await get(`/history?connectionId=${entries[0].connectionId}&limit=200`)
      assert.ok(r.json.entries.every(entry => entry.connectionId === entries[0].connectionId))

      // 脱敏：SQL 文本里的凭据字面量写进历史前要打码（用会因权限失败但会被记录的 CREATE USER）
      r = await ctx.confirmed('/action', {
        action: 'create',
        profile: { name: `${suffix}-histpg`, type: 'postgres', url: PG_URL, allowWrites: true },
      }, 'config')
      assert.equal(r.status, 200)
      const histId = r.json.connection.id
      const secret = `http-live-secret-${suffix}`
      r = await ctx.byName('db_execute').execute({ id: histId, sql: `CREATE USER http_live_probe_${suffix} IDENTIFIED BY '${secret}'` })
      assert.equal(r.ok, false, 'dsh 不是超管，CREATE USER 应因权限失败')
      r = await get(`/history?connectionId=${histId}&limit=5`)
      const first = r.json.entries[0]
      assert.equal(first.kind, 'sql')
      assert.equal(first.ok, false)
      assert.equal(JSON.stringify(r.json).includes(secret), false, '历史文本必须对凭据脱敏')
      assert.match(first.text, /IDENTIFIED BY '\*\*\*'/)

      // 按连接清空（要票据、只清该连接）
      r = await post('/history/clear', { connectionId: histId })
      assert.equal(r.status, 403)
      assert.equal(r.json.error.code, 'CONFIRM_REQUIRED')
      r = await ctx.get('/history?limit=200')
      const otherCount = r.json.entries.filter(entry => entry.connectionId !== histId).length
      r = await ctx.confirmed('/history/clear', { connectionId: histId }, 'history-clear')
      assert.equal(r.status, 200, JSON.stringify(r.json))
      r = await get(`/history?connectionId=${histId}`)
      assert.equal(r.json.entries.length, 0)
      r = await get('/history?limit=200')
      assert.equal(r.json.entries.length, otherCount, '按连接清空不能影响其它连接的历史')
      // 畸形 connectionId 必须 400，不能升级成清空全部
      r = await ctx.confirmed('/history/clear', { connectionId: 123 }, 'history-clear')
      assert.equal(r.status, 400)
      assert.equal(r.json.error.code, 'INVALID_INPUT')
      r = await get('/history?limit=200')
      assert.equal(r.json.entries.length, otherCount)

      // 全局清空：{} + history-clear 票据
      r = await ctx.confirmed('/history/clear', {}, 'history-clear')
      assert.equal(r.status, 200, JSON.stringify(r.json))
      assert.equal(r.json.entries.length, 0)
      r = await get('/history')
      assert.equal(r.json.entries.length, 0)
    })

    await t.test('HTTP 边界：405 / 403 Sec-Fetch-Site / 413 / 非法 JSON / 404 / GET-only', skipUnless('DSH_DB_POSTGRES_URL', PG_URL), async () => {
      const base = ctx.base
      let response = await fetch(`${base}/state`, { method: 'PUT' })
      assert.equal(response.status, 405)
      response = await fetch(`${base}/state`, { method: 'DELETE' })
      assert.equal(response.status, 405)
      response = await fetch(`${base}/action`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'create' }) })
      assert.equal(response.status, 400)
      response = await fetch(`${base}/action`, { method: 'GET' })
      assert.equal(response.status, 405)
      assert.equal(response.headers.get('allow'), 'POST')
      response = await fetch(`${base}/nope`)
      assert.equal(response.status, 404)
      response = await fetch(`${base}/state`, { headers: { 'sec-fetch-site': 'same-origin' } })
      assert.equal(response.status, 200)
      response = await fetch(`${base}/state`, { headers: { 'sec-fetch-site': 'cross-site' } })
      assert.equal(response.status, 403)
      assert.equal((await response.json()).error.code, 'FORBIDDEN')
      response = await fetch(`${base}/query`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'not json' })
      assert.equal(response.status, 400)
      assert.equal((await response.json()).error.code, 'INVALID_INPUT')
      response = await fetch(`${base}/query`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[1,2]' })
      assert.equal(response.status, 400)
      assert.equal((await response.json()).error.code, 'INVALID_INPUT')
      response = await fetch(`${base}/query`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ connectionId: 'c_missing', sql: 'SELECT 1', pad: 'x'.repeat(300 * 1024) }) })
      assert.equal(response.status, 413)
      assert.equal((await response.json()).error.code, 'PAYLOAD_TOO_LARGE')
      response = await fetch(`${base}/confirm/issue`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...({ connectionId: 'c_missing', sql: 'SELECT 1' }), kind: 'nope' }) })
      assert.equal(response.status, 400)
      assert.equal((await response.json()).error.code, 'INVALID_INPUT')
    })
  } finally {
    await ctx.close()
  }
})

test('index.apply 装配：tools/pre-execute 审批接入真实写入（拒绝未写库 / 批准后执行 / 删除连接）', { skip: MYSQL_URL === undefined ? '需要 DSH_DB_MYSQL_URL' : false }, async () => {
  const suffix = `apply${RUN}`
  const { apply } = await import('../../index.ts')
  const home = await mkdtemp(join(tmpdir(), 'dsh-apply-live-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const tools = []
  const listeners = []
  const effects = []
  let route
  const webServer = {
    register(registered) {
      route = registered
      return () => {}
    },
  }
  const fakeCtx = {
    effect(callback) {
      const disposer = callback()
      if (typeof disposer === 'function') effects.push(disposer)
      return () => {}
    },
    inject(_names, callback) {
      callback(fakeCtx)
    },
    get(name) {
      return name === 'webServer' ? webServer : undefined
    },
    on(event, listener) {
      listeners.push({ event, listener })
      return () => {}
    },
    logger: { warn() {} },
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {}
      },
    },
  }
  let server
  try {
    await apply(fakeCtx, undefined)
    assert.equal(tools.length, 19)
    assert.equal(route?.kind, 'prefix')
    assert.equal(route?.path, '/db-connections-api')
    const preExecute = listeners.find(item => item.event === 'tools/pre-execute')?.listener
    assert.equal(typeof preExecute, 'function', '必须注册 tools/pre-execute 审批监听')
    const next = async () => ({ kind: 'allow' })

    server = createServer((req, res) => {
      void route.handler(req, res)
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/db-connections-api`
    const post = async (path, body) => {
      const response = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: response.status, json: await response.json() }
    }
    const byName = name => tools.find(tool => tool.name === name)

    let r = await post('/action', { action: 'create', profile: { name: `${suffix}-apply`, type: 'mysql', url: mysqlUrl(MYSQL_URL) } })
    assert.equal(r.status, 200, JSON.stringify(r.json))
    const id = r.json.connection.id
    const table = `http_apply_${suffix}`
    // 只读连接上的 db_execute → deny
    let decision = await preExecute({ name: 'db_execute', arguments: { id, sql: `CREATE TABLE ${table} (id INT)` } }, next)
    assert.equal(decision.kind, 'deny')
    // 只读查询不是审批目标 → 调 next()
    decision = await preExecute({ name: 'db_query', arguments: { id, sql: 'SELECT 1' } }, next)
    assert.deepEqual(decision, { kind: 'allow' })
    // 打开写开关 → ask；用户拒绝（不调用 update）→ /state 仍是 false
    const enable = { name: 'db_connection_update', arguments: { id, allowWrites: true } }
    decision = await preExecute(enable, next)
    assert.equal(decision.kind, 'ask')
    assert.match(decision.reason, /allow|允许写操作|允许写/i)
    r = await fetch(`${base}/state`).then(response => response.json())
    assert.equal(r.connections.find(item => item.id === id).allowWrites, false, 'ask 不执行时不能改配置')
    // 「用户批准」→ 执行 update；再 db_execute 危险 DDL → ask → 不执行时表不存在 → 批准后建表
    r = await byName('db_connection_update').execute(enable.arguments)
    assert.equal(r.ok, true)
    const create = { name: 'db_execute', arguments: { id, sql: `CREATE TABLE ${table} (id INT)` } }
    decision = await preExecute(create, next)
    assert.equal(decision.kind, 'ask')
    assert.match(decision.reason, /危险 SQL/)
    r = await byName('db_query').execute({ id, sql: `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'dsh_live' AND table_name = '${table}'` })
    assert.equal(Number(r.result.rows[0][0]), 0, '审批被拒 / 未批准时不能建表')
    r = await byName('db_execute').execute(create.arguments)
    assert.equal(r.ok, true, JSON.stringify(r))
    r = await byName('db_query').execute({ id, sql: `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = 'dsh_live' AND table_name = '${table}'` })
    assert.equal(Number(r.result.rows[0][0]), 1)
    decision = await preExecute({ name: 'db_execute', arguments: { id, sql: `DROP TABLE ${table}` } }, next)
    assert.equal(decision.kind, 'ask')
    r = await byName('db_execute').execute({ id, sql: `DROP TABLE ${table}` })
    assert.equal(r.ok, true, JSON.stringify(r))
    // 删除连接 → ask；（批准后）执行删除
    decision = await preExecute({ name: 'db_connection_delete', arguments: { id, confirmName: `${suffix}-apply` } }, next)
    assert.equal(decision.kind, 'ask')
    r = await byName('db_connection_delete').execute({ id, confirmName: `${suffix}-apply` })
    assert.equal(r.ok, true)
    r = await fetch(`${base}/state`).then(response => response.json())
    assert.ok(!r.connections.some(item => item.id === id))
  } finally {
    // 失败兜底：尽力删掉可能残留的表（连接可能已被删除，失败也无妨）。
    try {
      const exec = tools.find(tool => tool.name === 'db_execute')
      const state = await fetch(`http://127.0.0.1:${server?.address()?.port}/db-connections-api/state`).then(response => response.json())
      const live = state.connections.find(item => item.name === `${suffix}-apply`)
      if (exec && live) await exec.execute({ id: live.id, sql: `DROP TABLE IF EXISTS http_apply_${suffix}` })
    } catch {}
    if (server) await new Promise(resolve => server.close(resolve))
    for (const disposer of effects.reverse()) {
      try {
        disposer()
      } catch {}
    }
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true }).catch(() => {})
  }
})
