/**
 * TLS / URL query 真实实例测试（默认跳过）。
 *
 * 需要按场景设置环境变量：
 *   DSH_DB_MYSQL_URL='mysql://user:pass@host:port/db'       已启用 TLS 的 MySQL
 *   DSH_DB_MYSQL_PLAIN_URL='mysql://…'                      明文-only 的 MySQL（可选）
 *   DSH_DB_MYSQL_WRONG_NAME_URL='mysql://…'                 TLS 证书 SAN 不含连接 host 的 MySQL（可选）
 *   DSH_DB_REDIS_URL='redis://…'                            明文 Redis
 *   DSH_DB_REDIS_TLS_URL='rediss://…'                       只接受 TLS 的 Redis（redis:// 或 rediss:// 均可）
 *   DSH_DB_REDIS_WRONG_NAME_URL='rediss://…'                TLS 证书 SAN 不含连接 host 的 Redis（可选）
 *   DSH_DB_TLS_VERIFY=1                                     进程已通过 NODE_EXTRA_CA_CERTS 信任测试 CA，
 *                                                           运行 verify-full 成功用例与错名失败用例
 *
 * 例：
 *   DSH_DB_TLS_VERIFY=1 NODE_EXTRA_CA_CERTS=/path/ca.crt \
 *   DSH_DB_MYSQL_URL='mysql://dsh:pass@127.0.0.1:33306/dsh_live' \
 *   DSH_DB_MYSQL_PLAIN_URL='mysql://dsh:pass@127.0.0.1:33307/dsh_live' \
 *   DSH_DB_MYSQL_WRONG_NAME_URL='mysql://dsh:pass@127.0.0.1:33309/dsh_live' \
 *   DSH_DB_REDIS_URL='redis://:pass@127.0.0.1:16390' \
 *   DSH_DB_REDIS_TLS_URL='rediss://:pass@127.0.0.1:16391' \
 *   DSH_DB_REDIS_WRONG_NAME_URL='rediss://:pass@127.0.0.1:16392' \
 *   node --test test/live/tls.live.test.mjs
 *
 * 测试里只用临时键（带 TTL，结束 DEL），不写入共享数据。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createMysqlAdapter } from '../../src/host/drivers/mysql.ts'
import { createRedisAdapter } from '../../src/host/drivers/redis.ts'

const MYSQL_URL = process.env.DSH_DB_MYSQL_URL
const MYSQL_PLAIN_URL = process.env.DSH_DB_MYSQL_PLAIN_URL
const MYSQL_WRONG_NAME_URL = process.env.DSH_DB_MYSQL_WRONG_NAME_URL
const REDIS_URL = process.env.DSH_DB_REDIS_URL
const REDIS_TLS_URL = process.env.DSH_DB_REDIS_TLS_URL
const REDIS_WRONG_NAME_URL = process.env.DSH_DB_REDIS_WRONG_NAME_URL
const VERIFY_CA = process.env.DSH_DB_TLS_VERIFY === '1'

function recordOf(type, overrides = {}) {
  return {
    id: `c_${type}_tls_live`,
    name: `tls-live-${type}`,
    type,
    allowWrites: false,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  }
}

const SSL_QUERY_KEYS = ['sslmode', 'ssl-mode', 'ssl_mode', 'sslMode', 'tls', 'ssl']

/** 在 URL 上去掉已有的 ssl / tls query，再写入指定 query。 */
function sslQueryUrl(url, entries) {
  const parsed = new URL(url)
  for (const key of SSL_QUERY_KEYS) parsed.searchParams.delete(key)
  for (const [key, value] of Object.entries(entries)) parsed.searchParams.set(key, value)
  return parsed.toString()
}

/** 改 URL scheme（redis / rediss）。 */
function withScheme(url, scheme) {
  const parsed = new URL(url)
  parsed.protocol = `${scheme}:`
  return parsed.toString()
}

function withPassword(url, password) {
  const parsed = new URL(url)
  parsed.password = password
  return parsed.toString()
}

/** 把 Redis URL 的路径库号清掉，只留 `?db=<db>`。 */
function queryDbUrl(url, db) {
  const parsed = new URL(url)
  parsed.pathname = '/'
  parsed.searchParams.delete('db')
  parsed.searchParams.set('db', db)
  return parsed.toString()
}

async function rejectWithin(fn, maxMs) {
  const started = performance.now()
  let caught
  try {
    await fn()
  } catch (error) {
    caught = error
  }
  const elapsed = performance.now() - started
  assert.ok(caught !== undefined, '应当失败，但成功了')
  assert.ok(elapsed < maxMs, `应在 ${maxMs}ms 内失败，实际 ${Math.round(elapsed)}ms`)
  return caught
}

/** MySQL：在同一会话里问服务端 Ssl_version / Ssl_cipher（'' 表示明文）。 */
async function mysqlSessionTls(adapter) {
  const results = await adapter.runStatements({
    statements: [{ sql: "SHOW SESSION STATUS WHERE Variable_name IN ('Ssl_version','Ssl_cipher')" }],
    useTransaction: false,
    stopOnError: true,
    maxRows: 10,
    timeoutMs: 10000,
    readOnly: true,
  })
  assert.equal(results[0].ok, true, JSON.stringify(results[0].error ?? null))
  const values = new Map((results[0].rows ?? []).map(row => [String(row[0]), String(row[1] ?? '')]))
  return { version: values.get('Ssl_version') ?? '', cipher: values.get('Ssl_cipher') ?? '' }
}

async function mysqlSessionFor(url, sslMode) {
  const adapter = createMysqlAdapter(recordOf('mysql', {
    url,
    ...(sslMode === undefined ? {} : { sslMode }),
  }))
  try {
    const info = await adapter.test()
    const tls = await mysqlSessionTls(adapter)
    return { adapter, info, tls }
  } catch (error) {
    await adapter.close().catch(() => undefined)
    throw error
  }
}

// ---------------------------------------------------------------------------
// MySQL
// ---------------------------------------------------------------------------

test('MySQL：disable / prefer / require 的 Ssl_version（真实服务端会话状态）', {
  skip: MYSQL_URL === undefined,
}, async () => {
  const expectations = [
    ['disable', false],
    ['prefer', true],
    ['require', true],
  ]
  for (const [sslMode, encrypted] of expectations) {
    const { adapter, tls } = await mysqlSessionFor(MYSQL_URL, sslMode)
    try {
      if (encrypted) {
        assert.notEqual(tls.version, '', `${sslMode} 应加密`)
        assert.match(tls.cipher, /TLS_/, `${sslMode} 应有 cipher`)
      } else {
        assert.equal(tls.version, '', 'disable 不应加密')
      }
    } finally {
      await adapter.close()
    }
  }
})

test('MySQL：URL query 的 ssl-mode / tls / ssl 在没有显式 sslMode 时生效，显式字段优先', {
  skip: MYSQL_URL === undefined,
}, async () => {
  const cases = [
    // [URL, 显式 sslMode?, 期望是否加密]
    [sslQueryUrl(MYSQL_URL, { 'ssl-mode': 'REQUIRED' }), undefined, true],
    [sslQueryUrl(MYSQL_URL, { sslmode: 'verify-full' }), 'prefer', true], // 显式 prefer 优先，不做证书校验
    [sslQueryUrl(MYSQL_URL, { ssl_mode: 'DISABLED' }), undefined, false],
    [sslQueryUrl(MYSQL_URL, { tls: 'true' }), undefined, true],
    [sslQueryUrl(MYSQL_URL, { ssl: 'false' }), undefined, false],
    [sslQueryUrl(MYSQL_URL, { 'ssl-mode': 'REQUIRED' }), 'disable', false],
  ]
  for (const [url, sslMode, encrypted] of cases) {
    const { adapter, tls } = await mysqlSessionFor(url, sslMode)
    try {
      assert.equal(tls.version !== '', encrypted, `${url} sslMode=${sslMode ?? '(none)'}`)
    } finally {
      await adapter.close()
    }
  }
})

test('MySQL：verify-full 成功（需要 DSH_DB_TLS_VERIFY=1 且进程信任测试 CA）', {
  skip: MYSQL_URL === undefined || !VERIFY_CA,
}, async () => {
  const { adapter, tls } = await mysqlSessionFor(MYSQL_URL, 'verify-full')
  try {
    assert.notEqual(tls.version, '', 'verify-full 连接应加密')
  } finally {
    await adapter.close()
  }
})

test('MySQL：verify-full 对证书 SAN 不匹配的 host 失败，不得回落明文', {
  skip: MYSQL_WRONG_NAME_URL === undefined || !VERIFY_CA,
}, async () => {
  const adapter = createMysqlAdapter(recordOf('mysql', { url: MYSQL_WRONG_NAME_URL, sslMode: 'verify-full' }))
  try {
    const error = await rejectWithin(() => adapter.test(), 5000)
    assert.equal(error.code, 'CONNECTION_FAILED')
    assert.match(String(error.detail ?? ''), /altnames|not in the cert|not in the cert's/i)
    // 若回落了明文，对这个启用了 TLS 的实例会成功；必须仍然失败。
  } finally {
    await adapter.close().catch(() => undefined)
  }
})

test('MySQL：prefer 对明文-only 服务回落一次明文并成功；require 明确失败不回落', {
  skip: MYSQL_PLAIN_URL === undefined,
}, async () => {
  const fallback = await mysqlSessionFor(MYSQL_PLAIN_URL, 'prefer')
  try {
    assert.equal(fallback.tls.version, '', 'prefer 应回落到明文')
    assert.equal(fallback.info.serverVersion.length > 0, true)
  } finally {
    await fallback.adapter.close()
  }

  const requireAdapter = createMysqlAdapter(recordOf('mysql', { url: MYSQL_PLAIN_URL, sslMode: 'require' }))
  try {
    const error = await rejectWithin(() => requireAdapter.test(), 5000)
    assert.equal(error.code, 'CONNECTION_FAILED')
    assert.match(`${error.message} ${error.detail ?? ''}`, /不支持 TLS|does not support secure connection/i)
  } finally {
    await requireAdapter.close().catch(() => undefined)
  }
})

test('MySQL：prefer 下认证失败快速 AUTH_FAILED，不回落', {
  skip: MYSQL_URL === undefined,
}, async () => {
  const adapter = createMysqlAdapter(recordOf('mysql', {
    url: withPassword(MYSQL_URL, 'dsh-definitely-wrong-password'),
    sslMode: 'prefer',
  }))
  try {
    const error = await rejectWithin(() => adapter.test(), 5000)
    assert.equal(error.code, 'AUTH_FAILED')
  } finally {
    await adapter.close().catch(() => undefined)
  }
})

// ---------------------------------------------------------------------------
// Redis
// ---------------------------------------------------------------------------

async function redisPing(adapter) {
  const result = await adapter.keyspace.command({ tokens: ['PING'], timeoutMs: 10000 })
  assert.equal(result.reply, 'PONG')
}

test('Redis：rediss:// 默认 prefer 走 TLS；redis:// + 显式 require 走 TLS；rediss + disable 失败', {
  skip: REDIS_TLS_URL === undefined,
}, async () => {
  const redissUrl = withScheme(REDIS_TLS_URL, 'rediss')

  // 无显式 sslMode：prefer 跟随 rediss:// scheme → TLS（端口只接受 TLS，连通即说明加密）。
  const rediss = createRedisAdapter(recordOf('redis', { url: redissUrl }))
  try {
    const info = await rediss.test()
    assert.ok(info.serverVersion.startsWith('Redis'))
    await redisPing(rediss)
  } finally {
    await rediss.close()
  }

  // redis:// scheme + 显式 require → 强制 TLS。
  const forced = createRedisAdapter(recordOf('redis', { url: withScheme(REDIS_TLS_URL, 'redis'), sslMode: 'require' }))
  try {
    await forced.test()
    await redisPing(forced)
  } finally {
    await forced.close()
  }

  // rediss:// + 显式 disable → 明文连 TLS-only 端口，应快速 CONNECTION_FAILED（不是挂到 TIMEOUT）。
  const disabled = createRedisAdapter(recordOf('redis', { url: redissUrl, sslMode: 'disable' }))
  try {
    const error = await rejectWithin(() => disabled.test(), 3000)
    assert.equal(error.code, 'CONNECTION_FAILED')
  } finally {
    await disabled.close().catch(() => undefined)
  }
})

test('Redis：verify-full 成功（需要 DSH_DB_TLS_VERIFY=1 且进程信任测试 CA）', {
  skip: REDIS_TLS_URL === undefined || !VERIFY_CA,
}, async () => {
  const adapter = createRedisAdapter(recordOf('redis', {
    url: withScheme(REDIS_TLS_URL, 'rediss'),
    sslMode: 'verify-full',
  }))
  try {
    await adapter.test()
    await redisPing(adapter)
  } finally {
    await adapter.close()
  }
})

test('Redis：verify-full 对证书 SAN 不匹配的 host 失败，不得回落明文', {
  skip: REDIS_WRONG_NAME_URL === undefined || !VERIFY_CA,
}, async () => {
  const adapter = createRedisAdapter(recordOf('redis', {
    url: withScheme(REDIS_WRONG_NAME_URL, 'rediss'),
    sslMode: 'verify-full',
  }))
  try {
    const error = await rejectWithin(() => adapter.test(), 5000)
    assert.equal(error.code, 'CONNECTION_FAILED')
    assert.match(String(error.detail ?? ''), /altnames|not in the cert|not in the cert's/i)
  } finally {
    await adapter.close().catch(() => undefined)
  }
})

test('Redis：TLS 上错误密码快速 AUTH_FAILED（不挂到 TIMEOUT）', {
  skip: REDIS_TLS_URL === undefined,
}, async () => {
  const adapter = createRedisAdapter(recordOf('redis', {
    url: withPassword(withScheme(REDIS_TLS_URL, 'rediss'), 'dsh-definitely-wrong-password'),
  }))
  try {
    const error = await rejectWithin(() => adapter.test(), 3000)
    assert.equal(error.code, 'AUTH_FAILED')
  } finally {
    await adapter.close().catch(() => undefined)
  }
})

test('Redis：URL query ?db=13 真正选到 DB13（CLIENT INFO 佐证），结束后删临时键', {
  skip: REDIS_URL === undefined,
}, async () => {
  const url = queryDbUrl(REDIS_URL, '13')
  const adapter = createRedisAdapter(recordOf('redis', { url }))
  const key = `dsh:tls-live:${process.pid}:${Date.now()}`
  try {
    const info = await adapter.test()
    assert.equal(info.database, '13')
    await adapter.keyspace.command({ tokens: ['SET', key, '1', 'EX', '60'], timeoutMs: 5000 })
    const clientInfo = await adapter.keyspace.command({ tokens: ['CLIENT', 'INFO'], timeoutMs: 5000 })
    assert.match(String(clientInfo.reply), /(?:^|\s)db=13(?:\s|$)/, 'CLIENT INFO 应显示 db=13')
  } finally {
    await adapter.keyspace.command({ tokens: ['DEL', key], timeoutMs: 5000 }).catch(() => undefined)
    await adapter.close().catch(() => undefined)
  }
})

// ---------------------------------------------------------------------------
// MySQL：useTransaction:false 遗留事务（同 PG D5）
// ---------------------------------------------------------------------------

test('MySQL：useTransaction:false 下未 COMMIT 的 BEGIN 被回滚并报 QUERY_FAILED；已 COMMIT 的正常提交', {
  skip: MYSQL_URL === undefined,
}, async () => {
  const adapter = createMysqlAdapter(recordOf('mysql', {
    url: MYSQL_URL,
    sslMode: 'prefer',
    allowWrites: true,
  }))
  const table = `tls_tx_live_${process.pid}`
  const run = (statements, extra = {}) => adapter.runStatements({
    statements: statements.map(item => (typeof item === 'string' ? { sql: item } : item)),
    useTransaction: false,
    stopOnError: true,
    maxRows: 10,
    timeoutMs: 10000,
    ...extra,
  })
  const countRows = async id => {
    const [result] = await run([{ sql: `SELECT COUNT(*) AS n FROM ${table} WHERE id = ?`, params: [id] }])
    return Number(result.rows[0][0])
  }
  try {
    await run([`DROP TABLE IF EXISTS ${table}`])
    await run([`CREATE TABLE ${table} (id INT PRIMARY KEY, note VARCHAR(64)) ENGINE=InnoDB`])

    // A 未提交：修复前返回 ok:true 但 finally 的 ROLLBACK 把行撤掉；现在应报 QUERY_FAILED 且无行。
    await assert.rejects(
      () => run(['BEGIN', { sql: `INSERT INTO ${table} (id, note) VALUES (?, ?)`, params: [1, 'uncommitted'] }]),
      error => {
        assert.equal(error.code, 'QUERY_FAILED')
        assert.match(error.message, /脚本在未提交的事务中结束/)
        return true
      },
    )
    assert.equal(await countRows(1), 0, '未提交事务已回滚，库内不留数据')

    // B 已 COMMIT：正常返回 ok，行保留（INSERT 走 execute / prepared 路径）。
    const committed = await run([
      'BEGIN',
      { sql: `INSERT INTO ${table} (id, note) VALUES (?, ?)`, params: [2, 'committed'] },
      'COMMIT',
    ])
    assert.deepEqual(committed.map(item => item.ok), [true, true, true])
    assert.equal(await countRows(2), 1, 'COMMIT 后的行应保留')

    // C 显式 ROLLBACK：完整脚本，正常返回 ok，行不在。
    const rolled = await run([
      'BEGIN',
      { sql: `INSERT INTO ${table} (id, note) VALUES (?, ?)`, params: [3, 'rolled'] },
      'ROLLBACK',
    ])
    assert.deepEqual(rolled.map(item => item.ok), [true, true, true])
    assert.equal(await countRows(3), 0)

    // D 单个 BEGIN 语句（单语句流式路径）同样检测到遗留事务并回滚。
    await assert.rejects(() => run(['BEGIN']), error => error.code === 'QUERY_FAILED')

    // E SET autocommit=0 后的 INSERT 留下隐式事务：同样报 QUERY_FAILED 且不落库。
    await assert.rejects(
      () => run(['SET autocommit=0', { sql: `INSERT INTO ${table} (id, note) VALUES (?, ?)`, params: [4, 'implicit'] }]),
      error => error.code === 'QUERY_FAILED',
    )
    assert.equal(await countRows(4), 0, '隐式事务已回滚，库内不留数据')

    // 回滚后连接可复用。
    const after = await run(['SELECT 1 AS n'])
    assert.equal(after[0].ok, true)
  } finally {
    await run([`DROP TABLE IF EXISTS ${table}`]).catch(() => undefined)
    await adapter.close().catch(() => undefined)
  }
})
