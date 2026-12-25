/**
 * TLS / URL query 的真实实例复核修复回归（离线，假驱动）。
 *
 * 覆盖本轮由真机实测暴露的四个缺陷：
 * 1. MySQL verify-full 在 host 是 IP 字面量时，mysql2 会把证书身份校验做成「对 localhost」；
 *    适配器在拿到连接后按真实 endpoint.host 用 node:tls 的 checkServerIdentity 再校验一次，
 *    并处理 TLS 1.3 session 续用（续用连接不发送证书）。
 * 2. MySQL 明文分支（disable / prefer 回落）设 allowPublicKeyRetrieval，避免 caching_sha2_password
 *    冷缓存下明文认证直接失败。
 * 3. model 的严格 URL 校验：显式 sslMode 存在时 URL 的非法 ssl / tls 取值仍要 INVALID_INPUT。
 * 4. Redis URL query 的 ?db= 参与默认库选择（显式字段 > URL 路径 > query）。 
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createMysqlAdapter } from '../src/host/drivers/mysql.ts'
import { createRedisAdapter } from '../src/host/drivers/redis.ts'
import {
  createConnectionsService,
  emptyConnections,
  sanitizeConnections,
} from '../src/host/connections.ts'
import { STATE_VERSION, createJsonStore } from '../src/host/store.ts'
import {
  mergePatch,
  normalizeComplete,
  normalizeCreateInput,
  normalizePatchInput,
  normalizeStored,
} from '../src/host/model.ts'

function record(type, overrides = {}) {
  return {
    id: `c_${type}_tls`,
    name: `tls-${type}`,
    type,
    allowWrites: false,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  }
}

// ---------------------------------------------------------------------------
// MySQL 假驱动
// ---------------------------------------------------------------------------

/** 与 node:tls 的 PeerCertificate 形状对齐的最小证书对象。 */
const CERT_LOCALHOST_ONLY = { subject: { CN: 'localhost' }, subjectaltname: 'DNS:localhost' }
const CERT_LOCALHOST_AND_IP = {
  subject: { CN: 'localhost' },
  subjectaltname: 'DNS:localhost, IP Address:127.0.0.1',
}

/** 假 TLS socket：getPeerCertificate + isSessionReused 是 verifyPeerIdentity 实际用到的两个方法。 */
function fakeTlsStream(certificate, reused = false) {
  return {
    getPeerCertificate: () => certificate,
    isSessionReused: () => reused,
  }
}

function fakeMysqlConnection({ certificate = CERT_LOCALHOST_AND_IP, reused = false } = {}) {
  const calls = { release: 0, destroy: 0 }
  const connection = {
    calls,
    connection: {
      stream: fakeTlsStream(certificate, reused),
      // 原始连接 query() 返回句柄，句柄有 stream()（tryStreamStatement 用它读数据）。
      query() {
        const handle = new EventEmitter()
        const stream = new EventEmitter()
        handle.stream = () => stream
        setImmediate(() => {
          handle.emit('fields', [{ name: 'version', typeName: 'VAR_STRING' }])
          stream.emit('data', ['8.0.0'])
          stream.emit('end')
        })
        return handle
      },
    },
    async execute() {
      return [[], []]
    },
    async query() {
      return [[], []]
    },
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {
      calls.release += 1
    },
    destroy() {
      calls.destroy += 1
    },
  }
  return connection
}

/** 假 mysql2/promise 模块；记录每个池的选项与依次取出的连接。 */
function fakeMysqlModule(options = {}) {
  const pools = []
  const connections = []
  class FakePool {
    constructor(poolOptions) {
      this.options = poolOptions
      this.ended = false
      pools.push(this)
    }

    async getConnection() {
      if (options.getConnection !== undefined) return await options.getConnection(this, connections.length)
      const index = connections.length
      const connection = options.connectionFactory !== undefined
        ? options.connectionFactory(index, this)
        : fakeMysqlConnection()
      connections.push(connection)
      return connection
    }

    async end() {
      this.ended = true
    }
  }
  return { module: { createPool: poolOptions => new FakePool(poolOptions) }, pools, connections }
}

function mysqlAdapter(module, overrides = {}) {
  return createMysqlAdapter(record('mysql', { host: '127.0.0.1', port: 3306, database: 'app', ...overrides }), {
    loadMysql: async () => module,
  })
}

async function rejectsConnection(fn, pattern) {
  await assert.rejects(fn, error => {
    assert.equal(error.code, 'CONNECTION_FAILED')
    assert.match(String(error.message), pattern)
    return true
  })
}

test('MySQL verify-full：IP host 按真实 host 校验证书（只签给 localhost 的证书被拒）', async () => {
  const fake = fakeMysqlModule({
    connectionFactory: () => fakeMysqlConnection({ certificate: CERT_LOCALHOST_ONLY }),
  })
  const adapter = mysqlAdapter(fake.module, { host: '127.0.0.1', sslMode: 'verify-full' })
  try {
    await rejectsConnection(() => adapter.test(), /主机名不匹配/)
    // 报错里应是真实 host 的 IP，而不是 mysql2 内部默认的 localhost。
    await assert.rejects(() => adapter.test(), error => {
      assert.match(String(error.detail), /IP: 127\.0\.0\.1 is not in the cert/)
      return true
    })
    assert.ok(fake.connections.every(connection => connection.calls.destroy >= 1), '被拒连接必须销毁')
    assert.ok(fake.pools.every(pool => pool.ended === true), '被拒后旧池结束，避免复用未通过的 TLS session')
  } finally {
    await adapter.close()
  }
})

test('MySQL verify-full：证书 SAN 含真实 IP / DNS 时成功；require 不校验主机名', async () => {
  const okIp = fakeMysqlModule({
    connectionFactory: () => fakeMysqlConnection({ certificate: CERT_LOCALHOST_AND_IP }),
  })
  const ipAdapter = mysqlAdapter(okIp.module, { host: '127.0.0.1', sslMode: 'verify-full' })
  try {
    assert.equal((await ipAdapter.test()).serverVersion, '8.0.0')
  } finally {
    await ipAdapter.close()
  }

  const okDns = fakeMysqlModule({
    connectionFactory: () => fakeMysqlConnection({ certificate: CERT_LOCALHOST_ONLY }),
  })
  const dnsAdapter = mysqlAdapter(okDns.module, { host: 'localhost', sslMode: 'verify-full' })
  try {
    assert.equal((await dnsAdapter.test()).serverVersion, '8.0.0')
  } finally {
    await dnsAdapter.close()
  }

  // require 只加密不校验身份：证书只签给 localhost，host=127.0.0.1 仍应成功。
  const noVerify = fakeMysqlModule({
    connectionFactory: () => fakeMysqlConnection({ certificate: CERT_LOCALHOST_ONLY }),
  })
  const requireAdapter = mysqlAdapter(noVerify.module, { host: '127.0.0.1', sslMode: 'require' })
  try {
    assert.equal((await requireAdapter.test()).serverVersion, '8.0.0')
  } finally {
    await requireAdapter.close()
  }
})

test('MySQL verify-full：TLS session 续用（无证书）仅在同一 ssl 配置通过过校验后放行', async () => {
  const fake = fakeMysqlModule({
    connectionFactory: index => {
      if (index === 0) return fakeMysqlConnection({ certificate: CERT_LOCALHOST_AND_IP })
      if (index === 1) return fakeMysqlConnection({ certificate: {}, reused: true })
      if (index === 2) return fakeMysqlConnection({ certificate: {}, reused: false })
      return fakeMysqlConnection({ certificate: CERT_LOCALHOST_AND_IP })
    },
  })
  const adapter = mysqlAdapter(fake.module, { host: '127.0.0.1', sslMode: 'verify-full' })
  try {
    await adapter.test() // 完整握手 + 身份校验通过 → 该 ssl 配置被标记
    await adapter.test() // 同一池的续用连接（无证书）放行
    await rejectsConnection(() => adapter.test(), /无法读取服务器证书/)
    assert.equal(fake.connections.length, 3)
    assert.ok(fake.connections[2].calls.destroy >= 1, '读不到证书又没有已校验的完整握手 → 销毁')
  } finally {
    await adapter.close()
  }

  // 没有任何「已校验的完整握手」时，续用连接（无证书）必须被拒；随后重建池可正常拿到证书。
  const fresh = fakeMysqlModule({
    connectionFactory: index => (index === 0
      ? fakeMysqlConnection({ certificate: {}, reused: true })
      : fakeMysqlConnection({ certificate: CERT_LOCALHOST_AND_IP })),
  })
  const freshAdapter = mysqlAdapter(fresh.module, { host: '127.0.0.1', sslMode: 'verify-full' })
  try {
    await rejectsConnection(() => freshAdapter.test(), /无法读取服务器证书/)
    assert.equal((await freshAdapter.test()).serverVersion, '8.0.0')
    assert.equal(fresh.pools.length, 2, '失败后重建池（新 ssl 对象 = 空 session 缓存）')
  } finally {
    await freshAdapter.close()
  }
})

test('MySQL：明文分支设置 allowPublicKeyRetrieval，TLS 分支不设置', async () => {
  // disable：明文，设置
  const disableFake = fakeMysqlModule()
  const disable = mysqlAdapter(disableFake.module, { sslMode: 'disable' })
  try {
    await disable.test()
    assert.equal(disableFake.pools[0].options.ssl, undefined)
    assert.equal(disableFake.pools[0].options.allowPublicKeyRetrieval, true)
  } finally {
    await disable.close()
  }

  // prefer 回落：第一次 TLS 尝试不设置，回落后的明文池设置
  const fallbackFake = fakeMysqlModule({
    getConnection: async pool => {
      if (pool.options.ssl !== undefined) {
        const error = new Error('Server does not support secure connection')
        error.code = 'HANDSHAKE_NO_SSL_SUPPORT'
        throw error
      }
      return fakeMysqlConnection()
    },
  })
  const fallback = mysqlAdapter(fallbackFake.module, { sslMode: 'prefer' })
  try {
    await fallback.test()
    assert.equal(fallbackFake.pools.length, 2)
    assert.notEqual(fallbackFake.pools[0].options.ssl, undefined)
    assert.equal(fallbackFake.pools[0].options.allowPublicKeyRetrieval, undefined)
    assert.equal(fallbackFake.pools[1].options.ssl, undefined)
    assert.equal(fallbackFake.pools[1].options.allowPublicKeyRetrieval, true)
  } finally {
    await fallback.close()
  }

  // require / verify-full：走 TLS，不设置
  for (const sslMode of ['require', 'verify-full']) {
    const fake = fakeMysqlModule()
    const adapter = mysqlAdapter(fake.module, { sslMode })
    try {
      await adapter.test()
      assert.equal(fake.pools[0].options.allowPublicKeyRetrieval, undefined, sslMode)
      assert.deepEqual(fake.pools[0].options.ssl, sslMode === 'verify-full'
        ? { rejectUnauthorized: true, verifyIdentity: true }
        : { rejectUnauthorized: false }, sslMode)
    } finally {
      await adapter.close()
    }
  }
})

// ---------------------------------------------------------------------------
// model：URL 的 ssl / tls 取值严格校验
// ---------------------------------------------------------------------------

const MYSQL_URL = 'mysql://u:p@127.0.0.1:3306/app'
const MYSQL_PROFILE = { name: 'tls-model', type: 'mysql', host: '127.0.0.1', port: 3306 }

function rejectsInvalidUrl(fn) {
  assert.throws(fn, error => {
    assert.equal(error.code, 'INVALID_INPUT')
    assert.equal(error.field, 'url')
    return true
  })
}

test('model：显式 sslMode 存在时 URL 的非法 ssl/tls 取值仍报 INVALID_INPUT（新建路径）', () => {
  for (const sslMode of ['disable', 'prefer', 'require', 'verify-full']) {
    rejectsInvalidUrl(() => normalizeCreateInput({ ...MYSQL_PROFILE, sslMode, url: `${MYSQL_URL}?sslmode=nope` }))
    rejectsInvalidUrl(() => normalizeCreateInput({ ...MYSQL_PROFILE, sslMode, url: `${MYSQL_URL}?tls=maybe` }))
  }
  // 合法 query 与显式字段并存：不报错，显式字段优先（query 被忽略）。
  assert.equal(normalizeCreateInput({ ...MYSQL_PROFILE, sslMode: 'disable', url: `${MYSQL_URL}?sslmode=require` }).sslMode, 'disable')
  assert.equal(normalizeCreateInput({ ...MYSQL_PROFILE, sslMode: 'require', url: `${MYSQL_URL}?ssl-mode=disable` }).sslMode, 'require')
  // 省略显式字段时仍从 URL 推断。
  assert.equal(normalizeCreateInput({ ...MYSQL_PROFILE, url: `${MYSQL_URL}?sslmode=REQUIRED` }).sslMode, 'require')
})

test('model：历史记录宽松加载，但下次保存（更新 / 原样保存）对非法 URL 取值报 INVALID_INPUT', () => {
  const historical = normalizeStored({
    id: 'c_tls_hist',
    name: 'tls-hist',
    type: 'mysql',
    url: `${MYSQL_URL}?sslmode=nope`,
    allowWrites: false,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  assert.equal(historical.sslMode, 'prefer', '读取历史记录仍宽松，不因未知取值让整份配置失效')
  rejectsInvalidUrl(() => normalizeComplete(historical))
  rejectsInvalidUrl(() => normalizeComplete(mergePatch(historical, normalizePatchInput({ notes: 'touched' }))))

  // 更新 path：干净的存量记录 + 只改 url（带非法取值）也要被拒。
  const clean = normalizeStored({
    id: 'c_tls_clean',
    name: 'tls-clean',
    type: 'mysql',
    url: MYSQL_URL,
    sslMode: 'prefer',
    allowWrites: false,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  rejectsInvalidUrl(() => normalizeComplete(mergePatch(clean, normalizePatchInput({ url: `${MYSQL_URL}?sslmode=nope` }))))
  // 合法更新照常通过。
  const updated = normalizeComplete(mergePatch(clean, normalizePatchInput({ url: `${MYSQL_URL}?sslmode=require` })))
  assert.equal(updated.sslMode, 'prefer', '显式字段仍然优先')
})

test('连接服务：新建 / 更新 / 历史记录三条路径对非法 URL ssl 取值一致报 INVALID_INPUT', async () => {
  const dir = mkdtempSync(join('/private/tmp', 'dsh-tls-model-'))
  try {
    const store = createJsonStore({
      file: join(dir, 'connections.json'),
      version: STATE_VERSION,
      empty: emptyConnections,
      sanitize: sanitizeConnections,
    })
    await store.load()
    const service = createConnectionsService({
      store,
      pool: {
        run: async (_record, task) => await task({ test: async () => ({ serverVersion: 'fake', latencyMs: 1 }) }),
        invalidate: async () => {},
        start: () => {},
        dispose: async () => {},
        size: () => 0,
      },
    })

    // 新建：显式 sslMode（面板默认 prefer）不妨碍非法 URL 取值报 INVALID_INPUT。
    const badCreate = await service.create({
      name: 'tls-bad-url',
      type: 'mysql',
      host: 'db.example',
      sslMode: 'prefer',
      url: 'mysql://db.example/app?sslmode=nope',
    })
    assert.equal(badCreate.ok, false)
    assert.equal(badCreate.error.code, 'INVALID_INPUT')

    // 新建：合法 URL query 与显式字段并存时，显式字段优先且保存成功。
    const created = await service.create({
      name: 'tls-good-url',
      type: 'mysql',
      host: 'db.example',
      sslMode: 'disable',
      url: 'mysql://db.example/app?sslmode=require',
    })
    assert.equal(created.ok, true)
    assert.equal(created.connection.sslMode, 'disable')

    // 更新：只改 URL 为非法取值 → 400 INVALID_INPUT，旧记录不被覆盖。
    const updated = await service.update(created.connection.id, {
      url: 'mysql://db.example/app?sslmode=nope',
    })
    assert.equal(updated.ok, false)
    assert.equal(updated.error.code, 'INVALID_INPUT')
    const still = await service.get(created.connection.id)
    assert.equal(still.ok, true)
    assert.equal(still.connection.url, 'mysql://db.example/app?sslmode=require')

    // 历史脏记录（旧版本落盘）：读取不崩，但下一次编辑保存被拒。
    await store.update(current => ({
      ...current,
      connections: [...current.connections, {
        id: 'c_tls_hist0001',
        name: 'tls-historical',
        type: 'mysql',
        host: 'db.example',
        port: 3306,
        url: 'mysql://db.example/app?sslmode=nope',
        sslMode: 'prefer',
        allowWrites: false,
        color: 'default',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }],
    }))
    const loaded = await service.get('c_tls_hist0001')
    assert.equal(loaded.ok, true)
    const saved = await service.update('c_tls_hist0001', { notes: 'touched' })
    assert.equal(saved.ok, false)
    assert.equal(saved.error.code, 'INVALID_INPUT')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Redis：URL query ?db=
// ---------------------------------------------------------------------------

function fakeRedisModule() {
  const instances = []
  class FakeRedis {
    constructor(arg, options) {
      this.arg = arg
      this.options = typeof arg === 'object' && arg !== null ? arg : options
      this.url = typeof arg === 'string' ? arg : undefined
      this.status = 'wait'
      this.calls = []
      this.disconnects = 0
      instances.push(this)
    }

    on() {
      return this
    }

    async connect() {
      this.status = 'ready'
    }

    async select(index) {
      this.calls.push(['SELECT', String(index)])
      this.condition = { select: Number(index) }
      return 'OK'
    }

    async call(...tokens) {
      this.calls.push(tokens)
      if (tokens[0] === 'PING') return 'PONG'
      return null
    }

    async ping() {
      return 'PONG'
    }

    async info() {
      return 'redis_version:8.0.0\r\n'
    }

    disconnect() {
      this.disconnects += 1
      this.status = 'end'
    }
  }
  return { module: { default: FakeRedis }, instances }
}

function redisAdapter(module, overrides = {}) {
  return createRedisAdapter(record('redis', { host: '127.0.0.1', port: 6379, ...overrides }), {
    loadRedis: async () => module,
  })
}

test('Redis：URL query ?db= 参与默认库选择（路径 > query；显式字段优先；非法值 INVALID_INPUT）', async () => {
  // 无路径、无显式库号、无 record.database → query db 生效；连接选项与 test() 同口径。
  const viaQuery = fakeRedisModule()
  const queryAdapter = redisAdapter(viaQuery.module, { database: undefined, url: 'redis://h:6379?db=4' })
  try {
    assert.deepEqual(await queryAdapter.listSchemas(), [{ name: '4' }])
    assert.equal((await queryAdapter.test()).database, '4')
    assert.equal(viaQuery.instances[0].options.db, 4)
    assert.equal(viaQuery.instances[0].calls.some(tokens => tokens[0] === 'SELECT'), false, '目标库就是 options.db，无需 SELECT')
  } finally {
    await queryAdapter.close()
  }

  // URL 路径优先于 query。
  const pathWins = fakeRedisModule()
  const pathAdapter = redisAdapter(pathWins.module, { database: undefined, url: 'redis://h:6379/2?db=4' })
  try {
    assert.deepEqual(await pathAdapter.listSchemas(), [{ name: '2' }])
    assert.equal((await pathAdapter.test()).database, '2')
    assert.equal(pathWins.instances[0].options.db, 2)
  } finally {
    await pathAdapter.close()
  }

  // 显式 record.database 优先于 query：连接后用 SELECT 切到 5。
  const explicit = fakeRedisModule()
  const explicitAdapter = redisAdapter(explicit.module, {
    database: '5',
    sslMode: 'disable',
    url: 'redis://h:6379?db=4',
  })
  try {
    assert.deepEqual(await explicitAdapter.listSchemas(), [{ name: '5' }])
    assert.equal((await explicitAdapter.test()).database, '5')
    assert.equal(explicit.instances[0].options.db, 5)
    assert.deepEqual(explicit.instances[0].calls.filter(tokens => tokens[0] === 'SELECT'), [['SELECT', '5']])
  } finally {
    await explicitAdapter.close()
  }

  // 非法 query db：入口即报 INVALID_INPUT，不建立连接。
  const invalid = fakeRedisModule()
  const invalidAdapter = redisAdapter(invalid.module, { database: undefined, url: 'redis://h:6379?db=99' })
  try {
    await assert.rejects(() => invalidAdapter.test(), error => {
      assert.equal(error.code, 'INVALID_INPUT')
      assert.equal(error.field, 'database')
      return true
    })
    assert.equal(invalid.instances.length, 0)
  } finally {
    await invalidAdapter.close()
  }

  // rediss:// + query db：默认 prefer 走 TLS，库号同样生效。
  const tlsQuery = fakeRedisModule()
  const tlsAdapter = redisAdapter(tlsQuery.module, { database: undefined, url: 'rediss://h:6379?db=3' })
  try {
    assert.equal((await tlsAdapter.test()).database, '3')
    assert.equal(tlsQuery.instances[0].options.db, 3)
    assert.deepEqual(tlsQuery.instances[0].options.tls, { rejectUnauthorized: false })
  } finally {
    await tlsAdapter.close()
  }
})

// ---------------------------------------------------------------------------
// MySQL：useTransaction:false 遗留事务（同 PG D5）
// ---------------------------------------------------------------------------

const SERVER_STATUS_IN_TRANS = 1
const SERVER_STATUS_AUTOCOMMIT = 2

/**
 * 会维护 serverStatus 事务位的假 MySQL 连接。
 * BEGIN → IN_TRANS；COMMIT / ROLLBACK → 清除；autocommit=0 后的写 → 隐式 IN_TRANS。
 * options.failOn 命中的语句抛 ER_DUP_ENTRY（errno 1062 → CONFLICT）。
 */
function fakeTxMysqlConnection(options = {}) {
  const state = { status: SERVER_STATUS_AUTOCOMMIT, queries: [], commits: 0, rollbacks: 0, released: 0, destroyed: 0 }
  const setInTrans = on => {
    state.status = on ? (state.status | SERVER_STATUS_IN_TRANS) : (state.status & ~SERVER_STATUS_IN_TRANS)
  }
  const apply = sql => {
    const upper = String(sql).trim().toUpperCase()
    if (/^(BEGIN|START\s+TRANSACTION)\b/.test(upper)) {
      setInTrans(true)
      return
    }
    if (upper === 'COMMIT') {
      setInTrans(false)
      state.commits += 1
      return
    }
    if (upper === 'ROLLBACK') {
      setInTrans(false)
      state.rollbacks += 1
      return
    }
    if (/^SET\s+(?:SESSION\s+)?AUTOCOMMIT\s*=\s*0\b/.test(upper)) {
      state.status &= ~SERVER_STATUS_AUTOCOMMIT
      return
    }
    if (/^SET\s+(?:SESSION\s+)?AUTOCOMMIT\s*=\s*1\b/.test(upper)) {
      state.status |= SERVER_STATUS_AUTOCOMMIT
      return
    }
    if (/^(INSERT|UPDATE|DELETE|REPLACE)\b/.test(upper) && (state.status & SERVER_STATUS_AUTOCOMMIT) === 0) {
      setInTrans(true)
    }
  }
  const executeStatement = sql => {
    const text = String(sql)
    if (options.failOn !== undefined && text.includes(options.failOn)) {
      throw Object.assign(new Error('Duplicate entry (fake)'), { code: 'ER_DUP_ENTRY', errno: 1062 })
    }
    apply(text)
    state.queries.push(text)
    return /^(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(text.trim()) ? { affectedRows: 1 } : {}
  }
  return {
    state,
    get serverStatus() {
      return state.status
    },
    connection: {
      get serverStatus() {
        return state.status
      },
    },
    async query(command) {
      if (typeof command === 'string') {
        // 会话基线查询返回空 → baseline undefined（不参与比对）。
        if (command.includes('dsh_db')) return [[], []]
        return [executeStatement(command), []]
      }
      return [executeStatement(command.sql), []]
    },
    async execute(command) {
      return await this.query(command)
    },
    async beginTransaction() {
      setInTrans(true)
    },
    async commit() {
      setInTrans(false)
      state.commits += 1
    },
    async rollback() {
      setInTrans(false)
      state.rollbacks += 1
    },
    release() {
      state.released += 1
    },
    destroy() {
      state.destroyed += 1
    },
  }
}

function mysqlTxAdapter(module) {
  return createMysqlAdapter(record('mysql', {
    host: '127.0.0.1',
    port: 3306,
    database: 'app',
    sslMode: 'disable',
    allowWrites: true,
  }), { loadMysql: async () => module })
}

function txOptions(sqls, overrides = {}) {
  return {
    statements: sqls.map(sql => ({ sql })),
    useTransaction: false,
    stopOnError: true,
    maxRows: 20,
    timeoutMs: 5000,
    ...overrides,
  }
}

test('MySQL：useTransaction:false + BEGIN 未 COMMIT → 先回滚并报 QUERY_FAILED（不再 ok:true）', async () => {
  const fake = fakeMysqlModule({ connectionFactory: () => fakeTxMysqlConnection() })
  const adapter = mysqlTxAdapter(fake.module)
  try {
    await assert.rejects(
      () => adapter.runStatements(txOptions(['BEGIN', 'INSERT INTO t VALUES (1)'])),
      error => {
        assert.equal(error.code, 'QUERY_FAILED')
        assert.match(error.message, /脚本在未提交的事务中结束/)
        assert.match(String(error.hint), /显式 COMMIT/)
        return true
      },
    )
    const state = fake.connections[0].state
    assert.equal(state.status & SERVER_STATUS_IN_TRANS, 0, '回滚后服务端事务状态位已清')
    assert.ok(state.rollbacks >= 1, '回滚已发出')
  } finally {
    await adapter.close()
  }
})

test('MySQL：useTransaction:false 下 BEGIN; INSERT; COMMIT 正常提交；显式 ROLLBACK 也正常返回', async () => {
  const committedFake = fakeMysqlModule({ connectionFactory: () => fakeTxMysqlConnection() })
  const committedAdapter = mysqlTxAdapter(committedFake.module)
  try {
    const results = await committedAdapter.runStatements(txOptions(['BEGIN', 'INSERT INTO t VALUES (1)', 'COMMIT']))
    assert.deepEqual(results.map(result => result.ok), [true, true, true])
    assert.equal(results[1].affectedRows, 1)
    const state = committedFake.connections[0].state
    assert.equal(state.commits, 1, 'COMMIT 正常执行')
    assert.equal(state.status & SERVER_STATUS_IN_TRANS, 0)
  } finally {
    await committedAdapter.close()
  }

  const rolledFake = fakeMysqlModule({ connectionFactory: () => fakeTxMysqlConnection() })
  const rolledAdapter = mysqlTxAdapter(rolledFake.module)
  try {
    const results = await rolledAdapter.runStatements(txOptions(['BEGIN', 'INSERT INTO t VALUES (1)', 'ROLLBACK']))
    assert.deepEqual(results.map(result => result.ok), [true, true, true], '显式 ROLLBACK 是完整脚本，不报错')
    assert.equal(rolledFake.connections[0].state.status & SERVER_STATUS_IN_TRANS, 0)
  } finally {
    await rolledAdapter.close()
  }

  // 先 COMMIT 再开第二个未提交事务：已提交的保留，整体报 QUERY_FAILED。
  const partialFake = fakeMysqlModule({ connectionFactory: () => fakeTxMysqlConnection() })
  const partialAdapter = mysqlTxAdapter(partialFake.module)
  try {
    await assert.rejects(
      () => partialAdapter.runStatements(txOptions([
        'BEGIN', 'INSERT INTO t VALUES (1)', 'COMMIT', 'BEGIN', 'INSERT INTO t VALUES (2)',
      ])),
      error => error.code === 'QUERY_FAILED',
    )
    const state = partialFake.connections[0].state
    assert.equal(state.commits, 1, '第一次 COMMIT 已执行')
    assert.equal(state.status & SERVER_STATUS_IN_TRANS, 0, '第二个事务已被回滚')
  } finally {
    await partialAdapter.close()
  }
})

test('MySQL：useTransaction:false 的失败脚本留下事务时不覆盖原失败结果，但仍回滚', async () => {
  const fake = fakeMysqlModule({ connectionFactory: () => fakeTxMysqlConnection({ failOn: 'FAIL_SQL' }) })
  const adapter = mysqlTxAdapter(fake.module)
  try {
    const results = await adapter.runStatements(txOptions([
      'BEGIN',
      'INSERT INTO t VALUES (1)',
      'INSERT INTO t (FAIL_SQL) VALUES (2)',
      'COMMIT',
    ]))
    assert.equal(results.length, 3, 'stopOnError 在失败语句后停下')
    assert.deepEqual(results.map(result => result.ok), [true, true, false])
    assert.equal(results[2].error.code, 'CONFLICT')
    const state = fake.connections[0].state
    assert.equal(state.status & SERVER_STATUS_IN_TRANS, 0, '失败脚本的遗留事务仍被回滚')
    assert.ok(state.rollbacks >= 1)
  } finally {
    await adapter.close()
  }
})

test('MySQL：useTransaction:false + SET autocommit=0 后 INSERT 的隐式事务也报错；只 SET 不写数据不报错', async () => {
  const writeFake = fakeMysqlModule({ connectionFactory: () => fakeTxMysqlConnection() })
  const writeAdapter = mysqlTxAdapter(writeFake.module)
  try {
    await assert.rejects(
      () => writeAdapter.runStatements(txOptions(['SET autocommit=0', 'INSERT INTO t VALUES (1)'])),
      error => {
        assert.equal(error.code, 'QUERY_FAILED')
        assert.match(error.message, /未提交的事务中结束/)
        return true
      },
    )
    assert.equal(writeFake.connections[0].state.status & SERVER_STATUS_IN_TRANS, 0)
  } finally {
    await writeAdapter.close()
  }

  const setOnlyFake = fakeMysqlModule({ connectionFactory: () => fakeTxMysqlConnection() })
  const setOnlyAdapter = mysqlTxAdapter(setOnlyFake.module)
  try {
    const results = await setOnlyAdapter.runStatements(txOptions(['SET autocommit=0']))
    assert.deepEqual(results.map(result => result.ok), [true], '没有进行中的事务，不误报')
  } finally {
    await setOnlyAdapter.close()
  }
})

test('MySQL：useTransaction:true 的提交路径不受遗留事务检查影响', async () => {
  const fake = fakeMysqlModule({ connectionFactory: () => fakeTxMysqlConnection() })
  const adapter = mysqlTxAdapter(fake.module)
  try {
    const results = await adapter.runStatements(txOptions(['INSERT INTO t VALUES (1)'], { useTransaction: true }))
    assert.equal(results[0].ok, true)
    const state = fake.connections[0].state
    assert.equal(state.status & SERVER_STATUS_IN_TRANS, 0)
    assert.equal(state.commits, 1)
  } finally {
    await adapter.close()
  }
})
