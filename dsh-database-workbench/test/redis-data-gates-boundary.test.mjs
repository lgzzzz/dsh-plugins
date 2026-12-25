/**
 * Redis 数据 / 闸门边界补充（task-4）。
 *
 * 覆盖模块：
 * - src/host/data-nosql.ts：createRedisDataService 的 scan / get / command / write 参数边界、
 *   写开关与危险审批顺序、历史记录细节、失败信封与连接池调用边界；
 * - src/host/data.ts：Redis 门面分派、SQL 专用路径拒绝文案、未知连接、元数据回落与异常包装、
 *   直通方法的 signal 转发与失败信封；
 * - src/host/model.ts + connections.ts：Redis database / 端口 / URL scheme / 库号校验层次，
 *   以及连接服务创建 / 更新 / 复制 Redis 连接的边界；
 * - src/host/http.ts：/redis/keys、/redis/value、/redis/command、/redis/write 的参数透传、
 *   方法闸门、高危命令与 del / rename 票据（大小写、复用、过期、kind 不匹配）与状态码映射；
 * - src/host/tools.ts：db_redis_scan / db_redis_get / db_redis_command 的 schema 与执行器边界。
 *
 * 与已有测试的分工：
 * - coverage-data-layer.test.mjs 已覆盖 scan count 基础钳制、get key trim、command 读 / 写 / 高危
 *   基础分类、write 的 op / rename 审批 / dryRun 基础 / 值不 trim；
 * - coverage-http-tools.test.mjs / http-confirmation.test.mjs 已覆盖 Redis 路由基础透传、
 *   FLUSHALL 票据与 del / rename 基础票据；
 * - coverage-host-core.test.mjs / unit.test.mjs 已覆盖 Redis 库号 0 / 15 / 16 / 01 / 1.0。
 * 这里只补长度上限（32 / 512 / 1024 / 10000）、数字与空白边界、审批先后顺序、历史条目字段、
 * 历史写入失败收口、dryRun 的 database 校验、listSchemas 库号校验、票据复用 / 过期 /
 * kind 不匹配、连接服务 CRUD 与工具 schema 等维度。
 *
 * 全部使用假连接记录、假适配器与假 req / res（不监听端口、不连接真实 Redis）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { API_PREFIX, createApiHandler } from '../src/host/http.ts'
import { createConfirmationStore } from '../src/host/http-confirmation.ts'
import { LIMITS } from '../src/protocol.ts'
import { DbError } from '../src/host/errors.ts'
import { createDataService } from '../src/host/data.ts'
import { createRedisDataService } from '../src/host/data-nosql.ts'
import { createConnectionsService } from '../src/host/connections.ts'
import { STATE_VERSION } from '../src/host/store.ts'
import { normalizeCreateInput, normalizePatchInput, normalizeStored } from '../src/host/model.ts'
import { createToolDefinitions } from '../src/host/tools.ts'

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

/** 断言抛出指定错误码 / 消息片段 / 字段的 DbError。 */
function throwsDb(fn, code, messagePart, field) {
  let caught
  assert.throws(fn, error => {
    caught = error
    return error instanceof DbError
      && error.code === code
      && (messagePart === undefined || error.message.includes(messagePart))
      && (field === undefined || error.field === field)
  })
  return caught
}

/** 构造连接记录。 */
function connRecord(id, type, extra = {}) {
  return {
    id,
    name: id,
    type,
    allowWrites: true,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

/** Redis 假适配器；calls 记录入参，options 注入返回 / 抛错。 */
function redisAdapter(options = {}) {
  const calls = { scan: [], get: [], command: [], write: [] }
  const adapter = {
    type: 'redis',
    calls,
    async test() { return { serverVersion: '7.2.0', latencyMs: 1 } },
    async listDatabases() {
      if (options.listDatabasesError !== undefined) throw options.listDatabasesError
      return options.databases ?? [{ name: '0' }, { name: '3' }]
    },
    async listSchemas() { return [{ name: '0' }] },
    async listTables() { return [] },
    async describe() { return { columns: [], indexes: [], foreignKeys: [] } },
    async runStatements() { return [] },
    async close() {},
    async scan(args) {
      calls.scan.push(args)
      if (options.scanError !== undefined) throw options.scanError
      return options.scanResult ?? {
        keys: [{ key: 'k', type: 'string', ttl: -1, size: 1 }],
        cursor: '0',
        scanned: 1,
        finished: true,
      }
    },
    async get(args) {
      calls.get.push(args)
      if (options.getError !== undefined) throw options.getError
      return options.getResult ?? { type: 'string', value: 'v', ttl: -1, length: 1 }
    },
    async command(args) {
      calls.command.push(args)
      if (options.commandError !== undefined) throw options.commandError
      return options.commandResult ?? { reply: 'PONG', class: 'read', durationMs: 1 }
    },
    async write(args) {
      calls.write.push(args)
      if (options.writeError !== undefined) throw options.writeError
      return options.writeResult ?? { affected: 1 }
    },
  }
  if (options.noKeyspace !== true) {
    adapter.keyspace = {
      scan: adapter.scan,
      get: adapter.get,
      command: adapter.command,
      write: adapter.write,
    }
  }
  return adapter
}

/**
 * Redis 数据服务夹具：假连接服务（requireRecord 行为对齐 connections.ts）、
 * 假连接池（记录 run 次数）、假历史存储（记录条目）与固定时钟。
 */
function redisHarness(records, options = {}) {
  const adapters = new Map()
  const history = []
  const pool = {
    runs: 0,
    async run(connection, task) {
      pool.runs += 1
      const adapter = adapters.get(connection.id)
      if (adapter === undefined) throw new Error(`缺少假适配器：${connection.id}`)
      return await task(adapter)
    },
  }
  const requireRecord = options.requireRecord ?? (id => {
    if (typeof id !== 'string' || id.trim() === '') {
      throw new DbError('INVALID_INPUT', '缺少连接 id', { field: 'id' })
    }
    const found = records.find(item => item.id === id.trim())
    if (found === undefined) {
      throw new DbError('NOT_FOUND', `找不到 id 为「${id.trim()}」的连接配置`, { field: 'id' })
    }
    return found
  })
  const context = {
    connections: { requireRecord },
    pool,
    history: { add: async entry => { history.push(entry) } },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  }
  return {
    adapters,
    history,
    pool,
    context,
    data: createDataService(context),
    redis: createRedisDataService(context),
  }
}

/** 内存连接存储（只实现连接服务用到的 snapshot / update / status）。 */
function memoryStore(initialRecords = []) {
  let state = {
    version: STATE_VERSION,
    updatedAt: '2026-01-01T00:00:00.000Z',
    connections: structuredClone(initialRecords),
  }
  return {
    file: '(memory)',
    status: () => ({ revision: 0 }),
    snapshot: () => structuredClone(state),
    async update(mutate) {
      const next = mutate(structuredClone(state))
      state = structuredClone(next)
      return structuredClone(next)
    },
  }
}

/** 连接服务用假连接池。 */
function servicePool() {
  const invalidated = []
  return {
    invalidated,
    async run(_record, task) {
      return await task({ async test() { return { serverVersion: 'fake', latencyMs: 1 } } })
    },
    async invalidate(id) { invalidated.push(id) },
  }
}

/** 假 IncomingMessage：POST 时在微任务里发 body（空串视为空体）。 */
function mockRequest({ url, method = 'GET', body, headers = {} } = {}) {
  const req = new EventEmitter()
  req.url = url
  req.method = method
  req.headers = headers
  req.complete = false
  req.resume = () => {}
  if (method === 'POST') {
    const text = body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body))
    queueMicrotask(() => {
      if (text !== '') req.emit('data', Buffer.from(text))
      req.emit('end')
      req.complete = true
    })
  }
  return req
}

/** 假 ServerResponse：记录状态码、响应头与 JSON 响应体。 */
function mockResponse() {
  const res = new EventEmitter()
  res.statusCode = 200
  res.writableEnded = false
  res.destroyed = false
  res.headers = {}
  res.payloads = []
  res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value }
  res.end = payload => {
    res.payloads.push(payload)
    res.writableEnded = true
  }
  return res
}

/** 路由层连接服务替身（Redis 路由只用 requireRecord / stateView）。 */
function httpConnections(records = []) {
  return {
    requireRecord(id) {
      const found = records.find(item => item.id === id)
      if (found === undefined) throw new DbError('NOT_FOUND', '没有这个连接')
      return found
    },
    stateView: () => ({ connections: [], types: [], stats: { count: 0, byType: {} }, revision: 0 }),
  }
}

/** 路由层数据服务替身：记录调用的方法名与入参。 */
function httpData(overrides = {}) {
  const calls = []
  const defaults = {
    redisScan: () => ({ ok: true, keys: [], cursor: '0', scanned: 0, finished: true }),
    redisGet: () => ({ ok: true, key: 'k', type: 'string', ttlMs: -1, length: 0, value: '', truncated: false }),
    redisCommand: () => ({ ok: true, result: { reply: 'PONG', class: 'read', durationMs: 1 }, command: 'PING' }),
    redisWrite: () => ({ ok: true, affected: 1, command: 'SET k v' }),
  }
  const data = {}
  for (const [name, impl] of Object.entries({ ...defaults, ...overrides })) {
    data[name] = async input => {
      calls.push({ name, input })
      return impl(input)
    }
  }
  return { data, calls }
}

/** 路由层历史替身。 */
function httpHistory() {
  return { load: async () => {}, list: () => [], add: async () => {}, async clear() {}, size: () => 0 }
}

/** 组装直接的 createApiHandler 夹具（不监听端口）。 */
function makeHttp(options = {}) {
  const { data, calls } = httpData(options.data ?? {})
  const deps = {
    connections: options.connections ?? httpConnections([
      { id: 'c_redis', name: '缓存', type: 'redis', allowWrites: true },
    ]),
    data,
    history: httpHistory(),
    ...(options.confirmations === undefined ? {} : { confirmations: options.confirmations }),
  }
  return { handler: createApiHandler(deps), calls }
}

/** 直接调用 handler 并解析 JSON 响应。 */
async function send(handler, { path, method = 'GET', body, headers } = {}) {
  const req = mockRequest({ url: `${API_PREFIX}${path}`, method, body, headers })
  const res = mockResponse()
  await handler(req, res)
  const payload = res.payloads.length === 0 ? undefined : JSON.parse(res.payloads.at(-1))
  return { status: res.statusCode, headers: res.headers, payload }
}

/** 签发一张确认票据。 */
async function issueTicket(handler, body, kind) {
  const { status, payload } = await send(handler, {
    method: 'POST',
    path: '/confirm/issue',
    body: { ...body, kind },
  })
  assert.equal(status, 200)
  assert.equal(payload.ok, true)
  return payload.ticket
}

/** 工具夹具：只实现 Redis 工具会用到的数据方法。 */
function toolHarness() {
  const calls = []
  const data = {}
  for (const name of ['redisScan', 'redisGet', 'redisCommand']) {
    data[name] = async input => {
      calls.push({ name, input })
      return { ok: true }
    }
  }
  const tools = createToolDefinitions({ connections: {}, data, history: {} })
  return {
    tools,
    calls,
    byName: name => tools.find(tool => tool.name === name),
  }
}

// ---------------------------------------------------------------------------
// data-nosql.ts：createRedisDataService
// ---------------------------------------------------------------------------

test('Redis 服务：connectionId 缺失 / 空白 / 非字符串与未知连接返回失败信封且不触碰连接池', async () => {
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', redisAdapter())
  const methods = [
    ['scan', id => h.redis.scan({ connectionId: id })],
    ['get', id => h.redis.get({ connectionId: id, key: 'k' })],
    ['command', id => h.redis.command({ connectionId: id, command: 'PING' })],
    ['write', id => h.redis.write({ connectionId: id, op: 'set', key: 'k', value: 'v' })],
  ]
  for (const [name, call] of methods) {
    for (const badId of [undefined, null, '', '   ', 42, ['r1']]) {
      const result = await call(badId)
      assert.equal(result.ok, false, `${name} badId=${String(badId)}`)
      assert.equal(result.error.code, 'INVALID_INPUT', `${name} badId=${String(badId)}`)
      assert.equal(result.error.field, 'id', name)
    }
    const missing = await call('c_missing')
    assert.equal(missing.ok, false, name)
    assert.equal(missing.error.code, 'NOT_FOUND', name)
  }
  assert.equal(h.pool.runs, 0, '参数校验失败不应进入连接池')
  assert.equal(h.history.length, 0, '连接记录未解析时 command 不写历史')
})

test('Redis 服务：非 Redis 记录按能力断言拒绝，未知类型给 UNSUPPORTED_OPERATION', async () => {
  const wrong = redisHarness([connRecord('m1', 'mysql')])
  wrong.adapters.set('m1', redisAdapter())
  const checks = [
    ['scan', () => wrong.redis.scan({ connectionId: 'm1' })],
    ['get', () => wrong.redis.get({ connectionId: 'm1', key: 'k' })],
    ['command', () => wrong.redis.command({ connectionId: 'm1', command: 'PING' })],
    ['write', () => wrong.redis.write({ connectionId: 'm1', op: 'set', key: 'k', value: 'v' })],
  ]
  for (const [name, call] of checks) {
    const result = await call()
    assert.equal(result.ok, false, name)
    assert.equal(result.error.code, 'UNSUPPORTED_OPERATION', name)
    assert.match(result.error.message, /MySQL 连接不支持该操作/, name)
  }
  assert.equal(wrong.pool.runs, 0)
  // command 在能力断言失败时仍写失败历史（连接已解析、命令是字符串）。
  assert.equal(wrong.history.length, 1)
  assert.equal(wrong.history[0].errorCode, 'UNSUPPORTED_OPERATION')

  const unknown = redisHarness([connRecord('o1', 'oracle')])
  unknown.adapters.set('o1', redisAdapter())
  const result = await unknown.redis.scan({ connectionId: 'o1' })
  assert.equal(result.error.code, 'UNSUPPORTED_OPERATION')
  assert.match(result.error.message, /不支持的连接类型：oracle/)
  assert.equal(unknown.pool.runs, 0)
})

test('Redis 服务：适配器缺少 keyspace 时四个操作都返回 UNSUPPORTED_OPERATION（command 也写失败历史）', async () => {
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', redisAdapter({ noKeyspace: true }))
  const checks = [
    ['scan', () => h.redis.scan({ connectionId: 'r1' })],
    ['get', () => h.redis.get({ connectionId: 'r1', key: 'k' })],
    ['command', () => h.redis.command({ connectionId: 'r1', command: 'PING' })],
    ['write', () => h.redis.write({ connectionId: 'r1', op: 'set', key: 'k', value: 'v' })],
  ]
  for (const [name, call] of checks) {
    const result = await call()
    assert.equal(result.ok, false, name)
    assert.equal(result.error.code, 'UNSUPPORTED_OPERATION', name)
    assert.match(result.error.message, /Redis 键空间不可用/, name)
  }
  assert.equal(h.pool.runs, 4)
  // command 的能力检查晚于连接解析，失败也会写入历史。
  assert.equal(h.history.length, 1)
  assert.equal(h.history[0].kind, 'redis-command')
  assert.equal(h.history[0].errorCode, 'UNSUPPORTED_OPERATION')
  assert.equal(h.history[0].rowCount, 0)
})

test('Redis 扫描：pattern / cursor / database 长度边界与 count 极值', async () => {
  const adapter = redisAdapter()
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', adapter)

  const full = await h.redis.scan({ connectionId: 'r1' })
  assert.deepEqual(full, {
    ok: true,
    keys: [{ key: 'k', type: 'string', ttl: -1, size: 1 }],
    cursor: '0',
    scanned: 1,
    finished: true,
  })
  assert.deepEqual(adapter.calls.scan.at(-1), { pattern: '*', cursor: '0', count: 100 })

  // 恰好达到上限的 pattern（512）/ cursor（32）/ database（32）都接受并原样透传。
  const pattern512 = 'p'.repeat(512)
  const cursor32 = 'c'.repeat(32)
  const database32 = 'd'.repeat(32)
  const atLimit = await h.redis.scan({
    connectionId: 'r1',
    pattern: pattern512,
    cursor: cursor32,
    database: database32,
  })
  assert.equal(atLimit.ok, true)
  assert.deepEqual(adapter.calls.scan.at(-1), {
    database: database32,
    pattern: pattern512,
    cursor: cursor32,
    count: 100,
  })

  // 空白 database 视为未提供。
  await h.redis.scan({ connectionId: 'r1', database: '   ' })
  assert.equal('database' in adapter.calls.scan.at(-1), false)

  // 超长 1 字符，或类型不对。
  const failures = [
    ['pattern', { pattern: 'p'.repeat(513) }],
    ['pattern', { pattern: 42 }],
    ['cursor', { cursor: 'c'.repeat(33) }],
    ['cursor', { cursor: 42 }],
    ['database', { database: 'd'.repeat(33) }],
    ['database', { database: 42 }],
  ]
  for (const [field, input] of failures) {
    const result = await h.redis.scan({ connectionId: 'r1', ...input })
    assert.equal(result.ok, false, `${field} ${JSON.stringify(input)}`)
    assert.equal(result.error.code, 'INVALID_INPUT')
    assert.equal(result.error.field, field)
  }

  // count：负数 / Infinity / 上限与小数的取整边界。
  for (const [count, expected] of [
    [-3, 1],
    [Number.POSITIVE_INFINITY, 100],
    [499.9, 499],
    [500, 500],
    [500.9, 500],
  ]) {
    await h.redis.scan({ connectionId: 'r1', count })
    assert.equal(adapter.calls.scan.at(-1).count, expected, `count=${String(count)}`)
  }
})

test('Redis 读取：key / cursor / database 长度极限与 count 原样透传', async () => {
  const adapter = redisAdapter()
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', adapter)

  const base = await h.redis.get({ connectionId: 'r1', key: 'k' })
  assert.deepEqual(base, { ok: true, type: 'string', value: 'v', ttl: -1, length: 1 })
  assert.deepEqual(adapter.calls.get.at(-1), { key: 'k' })

  // key 先 trim 再量长度：前后空白包着的 1024 字符 key 合法。
  const key1024 = 'k'.repeat(1024)
  const atLimit = await h.redis.get({
    connectionId: 'r1',
    key: `  ${key1024}  `,
    cursor: 'c'.repeat(32),
    database: 'd'.repeat(32),
  })
  assert.equal(atLimit.ok, true)
  assert.deepEqual(adapter.calls.get.at(-1), {
    database: 'd'.repeat(32),
    key: key1024,
    cursor: 'c'.repeat(32),
  })

  const failures = [
    ['key', { key: 'k'.repeat(1025) }],
    ['key', { key: 42 }],
    ['key', { key: ['k'] }],
    ['cursor', { key: 'k', cursor: 'c'.repeat(33) }],
    ['cursor', { key: 'k', cursor: 42 }],
    ['database', { key: 'k', database: 'd'.repeat(33) }],
    ['database', { key: 'k', database: 42 }],
  ]
  for (const [field, input] of failures) {
    const result = await h.redis.get({ connectionId: 'r1', ...input })
    assert.equal(result.ok, false, `${field} ${JSON.stringify(input)}`)
    assert.equal(result.error.code, 'INVALID_INPUT')
    assert.equal(result.error.field, field)
  }

  // count 只要是 number 就原样透传（包括负数 / NaN / Infinity / 小数），由驱动夹取。
  for (const count of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, 1.9]) {
    await h.redis.get({ connectionId: 'r1', key: 'k', count })
    const passed = adapter.calls.get.at(-1).count
    if (Number.isNaN(count)) assert.equal(Number.isNaN(passed), true, 'NaN 原样透传')
    else assert.equal(passed, count, `count=${String(count)}`)
  }
})

test('Redis 命令：command / database 长度边界、超时夹取与 signal / 参数透传', async () => {
  const adapter = redisAdapter()
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', adapter)
  const controller = new AbortController()

  const result = await h.redis.command({
    connectionId: 'r1',
    command: '  get k  ',
    database: ' 2 ',
    timeoutMs: 0,
    signal: controller.signal,
  })
  assert.deepEqual(result, {
    ok: true,
    result: { reply: 'PONG', class: 'read', durationMs: 1 },
    command: 'get k',
  })
  assert.deepEqual(adapter.calls.command.at(-1), {
    database: '2',
    tokens: ['get', 'k'],
    timeoutMs: 1000,
    signal: controller.signal,
  })

  const timeoutCases = [
    [700, 1000],
    [1000, 1000],
    [1500.9, 1500],
    [300000, 300000],
    [999999, 300000],
    [Number.NaN, 30000],
    [Number.POSITIVE_INFINITY, 30000],
    ['2000', 30000],
    [undefined, 30000],
  ]
  for (const [timeoutMs, expected] of timeoutCases) {
    await h.redis.command({ connectionId: 'r1', command: 'PING', timeoutMs })
    assert.equal(adapter.calls.command.at(-1).timeoutMs, expected, `timeoutMs=${String(timeoutMs)}`)
    assert.equal('signal' in adapter.calls.command.at(-1), false)
  }

  // command 长度上限 10000：恰好 10000 合法，10001 拒绝。
  const maxCommand = `GET ${'k'.repeat(9996)}`
  assert.equal(maxCommand.length, 10000)
  const longest = await h.redis.command({ connectionId: 'r1', command: maxCommand })
  assert.equal(longest.ok, true)
  const tooLong = await h.redis.command({ connectionId: 'r1', command: `${maxCommand}k` })
  assert.equal(tooLong.error.code, 'INVALID_INPUT')
  assert.equal(tooLong.error.field, 'command')
  assert.match(tooLong.error.message, /不能超过 10000/)

  for (const command of ['', '   ', 42, null, ['PING']]) {
    const invalid = await h.redis.command({ connectionId: 'r1', command })
    assert.equal(invalid.error.code, 'INVALID_INPUT', String(command))
    assert.equal(invalid.error.field, 'command', String(command))
  }

  for (const database of [7, 'd'.repeat(33)]) {
    const invalid = await h.redis.command({ connectionId: 'r1', command: 'PING', database })
    assert.equal(invalid.error.code, 'INVALID_INPUT')
    assert.equal(invalid.error.field, 'database')
  }

  // 只有引号的命令能过必填校验，但分类器 / 解析器拒绝。
  for (const command of ['""', "''", '"unclosed']) {
    const invalid = await h.redis.command({ connectionId: 'r1', command })
    assert.equal(invalid.ok, false, command)
    assert.equal(invalid.error.code, 'INVALID_INPUT', command)
    assert.equal(invalid.error.field, 'command', command)
  }
})

test('Redis 命令闸门：写开关先于危险审批，多键 DEL / 大小写 / approved 布尔校验', async () => {
  const readOnly = redisHarness([connRecord('ro', 'redis', { allowWrites: false, name: '只读缓存' })])
  const roAdapter = redisAdapter()
  readOnly.adapters.set('ro', roAdapter)
  const read = await readOnly.redis.command({ connectionId: 'ro', command: 'get k' })
  assert.equal(read.ok, true)
  for (const command of ['SET k v', 'DEL k', 'RENAME a b', 'flushall', 'DEL a b']) {
    const denied = await readOnly.redis.command({ connectionId: 'ro', command })
    assert.equal(denied.ok, false, command)
    assert.equal(denied.error.code, 'WRITES_DISABLED', command)
    assert.match(denied.error.hint, /允许写操作/, command)
  }
  assert.equal(roAdapter.calls.command.length, 1, '被拒绝的命令不应下发')
  assert.equal(readOnly.history.at(-1).errorCode, 'WRITES_DISABLED')

  const h = redisHarness([connRecord('rw', 'redis', { name: '可写缓存' })])
  const adapter = redisAdapter()
  h.adapters.set('rw', adapter)

  // 单键 DEL / RENAMENX 只是写命令，不需要危险审批。
  for (const command of ['DEL k', 'del k', 'RENAMENX a b']) {
    const ok = await h.redis.command({ connectionId: 'rw', command })
    assert.equal(ok.ok, true, command)
  }
  assert.equal(adapter.calls.command.length, 3)

  // 多键 DEL、RENAME、FLUSHDB、CONFIG 大小写不敏感地要求审批。
  for (const command of [
    'DEL a b', 'del a b', 'RENAME a b', 'rename a b',
    'FLUSHDB', 'flushdb', 'CONFIG GET *', 'config get *',
  ]) {
    const before = adapter.calls.command.length
    const gated = await h.redis.command({ connectionId: 'rw', command })
    assert.equal(gated.ok, false, command)
    assert.equal(gated.error.code, 'APPROVAL_REQUIRED', command)
    assert.match(gated.error.hint, /批准/, command)
    assert.equal(adapter.calls.command.length, before, `被审批拦截的命令不应下发：${command}`)
  }
  assert.equal(h.history.at(-1).ok, false)
  assert.equal(h.history.at(-1).errorCode, 'APPROVAL_REQUIRED')

  // approved / confirm 任一为 true 即放行。
  const approved = await h.redis.command({ connectionId: 'rw', command: 'FLUSHDB', approved: true })
  assert.equal(approved.ok, true)
  assert.equal(adapter.calls.command.at(-1).tokens[0], 'FLUSHDB')
  const confirmed = await h.redis.command({ connectionId: 'rw', command: 'flushdb', confirm: true })
  assert.equal(confirmed.ok, true)

  // 非布尔 approved / confirm 是参数错误：不放行，也不当作「未批准」再落到审批。
  for (const flag of [{ approved: 'yes' }, { approved: 1 }, { approved: true, confirm: 'true' }]) {
    const before = adapter.calls.command.length
    const invalid = await h.redis.command({ connectionId: 'rw', command: 'FLUSHDB', ...flag })
    assert.equal(invalid.ok, false, JSON.stringify(flag))
    assert.equal(invalid.error.code, 'INVALID_INPUT', JSON.stringify(flag))
    assert.match(invalid.error.message, /布尔参数/, JSON.stringify(flag))
    assert.equal(adapter.calls.command.length, before)
  }
})

test('Redis 命令历史：成功 / 解析失败 / 校验失败的字段细节，连接无效不写', async () => {
  const h = redisHarness([connRecord('r1', 'redis', { name: '缓存' })])
  h.adapters.set('r1', redisAdapter())

  const ok = await h.redis.command({ connectionId: 'r1', command: '  GET k  ', database: ' 2 ' })
  assert.equal(ok.ok, true)
  assert.equal(h.history.length, 1)
  const success = h.history[0]
  assert.match(success.id, /^q_[a-z0-9]{10}$/)
  assert.equal(success.connectionId, 'r1')
  assert.equal(success.connectionName, '缓存')
  assert.equal(success.kind, 'redis-command')
  assert.equal(success.text, 'GET k')
  assert.equal(success.database, '2')
  assert.equal(success.startedAt, '2026-01-01T00:00:00.000Z')
  assert.equal(success.rowCount, 1)
  assert.equal(success.ok, true)
  assert.equal(typeof success.durationMs, 'number')
  assert.equal('errorCode' in success, false)

  const parseFailed = await h.redis.command({ connectionId: 'r1', command: 'GET "k', database: '1' })
  assert.equal(parseFailed.error.code, 'INVALID_INPUT')
  assert.equal(h.history.length, 2)
  const failed = h.history[1]
  assert.equal(failed.kind, 'redis-command')
  assert.equal(failed.text, 'GET "k')
  assert.equal(failed.database, '1')
  assert.equal(failed.rowCount, 0)
  assert.equal(failed.ok, false)
  assert.equal(failed.errorCode, 'INVALID_INPUT')
  assert.equal(failed.startedAt, '2026-01-01T00:00:00.000Z')

  // 参数校验阶段失败（空命令）仍写历史：文本是原始传入值（不 trim）。
  const empty = await h.redis.command({ connectionId: 'r1', command: '   ' })
  assert.equal(empty.error.code, 'INVALID_INPUT')
  const emptyEntry = h.history.at(-1)
  assert.equal(emptyEntry.text, '   ')
  assert.equal(emptyEntry.ok, false)
  assert.equal(emptyEntry.rowCount, 0)
  assert.equal(emptyEntry.errorCode, 'INVALID_INPUT')

  // database 类型错误发生在命令解析前，历史里不带 database。
  const badDatabase = await h.redis.command({ connectionId: 'r1', command: 'PING', database: 7 })
  assert.equal(badDatabase.error.code, 'INVALID_INPUT')
  assert.equal(badDatabase.error.field, 'database')
  const dbEntry = h.history.at(-1)
  assert.equal(dbEntry.errorCode, 'INVALID_INPUT')
  assert.equal('database' in dbEntry, false)

  // command 不是字符串时，即使连接有效也不写历史。
  const beforeNonString = h.history.length
  for (const command of [42, null, undefined, ['PING']]) {
    const invalid = await h.redis.command({ connectionId: 'r1', command })
    assert.equal(invalid.error.code, 'INVALID_INPUT')
  }
  assert.equal(h.history.length, beforeNonString)

  // 连接解析失败不写历史，也不进入连接池。
  const broken = redisHarness([connRecord('r1', 'redis')], {
    requireRecord: () => { throw new Error('backend down') },
  })
  const unavailable = await broken.redis.command({ connectionId: 'r1', command: 'PING' })
  assert.deepEqual(unavailable, {
    ok: false,
    error: { code: 'IO_ERROR', message: '服务器内部错误，请稍后重试' },
  })
  assert.equal(broken.history.length, 0)
  assert.equal(broken.pool.runs, 0)

  // 结构化写 / 扫描 / 读取不写历史。
  const beforeDataOps = h.history.length
  await h.redis.write({ connectionId: 'r1', op: 'set', key: 'k', value: 'v' })
  await h.redis.scan({ connectionId: 'r1' })
  await h.redis.get({ connectionId: 'r1', key: 'k' })
  assert.equal(h.history.length, beforeDataOps)
})

test('Redis 命令历史：history.add 抛错时成功命令仍成功且只记一次，失败命令保留原失败信封', async () => {
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', redisAdapter())
  let adds = 0
  h.context.history.add = async () => {
    adds += 1
    throw new Error('history disk full')
  }

  // 成功命令：历史写入异常不改变结果，不进入失败分支二次记录。
  const ok = await h.redis.command({ connectionId: 'r1', command: 'GET k', database: '2' })
  assert.deepEqual(ok, {
    ok: true,
    result: { reply: 'PONG', class: 'read', durationMs: 1 },
    command: 'GET k',
  })
  assert.equal(adds, 1)
  assert.equal(h.history.length, 0)

  // 解析阶段失败：历史写入异常仍返回原 INVALID_INPUT，不 reject、不二次 add。
  const parseFailed = await h.redis.command({ connectionId: 'r1', command: 'GET "k' })
  assert.equal(parseFailed.ok, false)
  assert.equal(parseFailed.error.code, 'INVALID_INPUT')
  assert.equal(parseFailed.error.field, 'command')
  assert.equal(adds, 2)

  // 适配器执行失败：同样只记一次失败历史，并保留驱动映射后的原失败信封。
  const failing = redisHarness([connRecord('r2', 'redis')])
  failing.adapters.set('r2', redisAdapter({
    commandError: new DbError('QUERY_FAILED', '命令执行失败', { detail: 'ERR boom' }),
  }))
  let failedAdds = 0
  failing.context.history.add = async () => {
    failedAdds += 1
    throw new Error('history disk full')
  }
  const failed = await failing.redis.command({ connectionId: 'r2', command: 'GET k' })
  assert.deepEqual(failed, {
    ok: false,
    error: { code: 'QUERY_FAILED', message: '命令执行失败', detail: 'ERR boom' },
  })
  assert.equal(failedAdds, 1)
  assert.equal(failing.history.length, 0)
})

test('Redis 结构化写：15 个 op 白名单与非法 op 的大小写 / 类型边界', async () => {
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', redisAdapter())
  const cases = [
    ['set', { key: 'k', value: 'v' }, 'SET k v'],
    ['hashSet', { key: 'k', field: 'f', value: 'v' }, 'HSET k f v'],
    ['hashDel', { key: 'k', field: 'f' }, 'HDEL k f'],
    ['listPush', { key: 'k', value: 'v' }, 'RPUSH k v'],
    ['listSet', { key: 'k', index: 0, value: 'v' }, 'LSET k 0 v'],
    ['listRemove', { key: 'k', count: 2, value: 'v' }, 'LREM k 2 v'],
    ['setAdd', { key: 'k', value: 'v' }, 'SADD k v'],
    ['setRemove', { key: 'k', value: 'v' }, 'SREM k v'],
    ['zsetAdd', { key: 'k', score: 1.5, value: 'v' }, 'ZADD k 1.5 v'],
    ['zsetRemove', { key: 'k', value: 'v' }, 'ZREM k v'],
    ['expire', { key: 'k', ttlMs: 1000 }, 'PEXPIRE k 1000'],
    ['persist', { key: 'k' }, 'PERSIST k'],
    ['del', { key: 'k' }, 'DEL k'],
    ['rename', { key: 'a', newKey: 'b' }, 'RENAME a b'],
    ['copy', { key: 'a', newKey: 'b' }, 'COPY a b'],
  ]
  for (const [op, args, expected] of cases) {
    const result = await h.redis.write({
      connectionId: 'r1',
      op,
      dryRun: true,
      ...(op === 'del' || op === 'rename' ? { approved: true } : {}),
      ...args,
    })
    assert.equal(result.ok, true, op)
    assert.equal(result.affected, 0, op)
    assert.equal(result.command, expected, op)
  }
  assert.equal(h.pool.runs, 0, 'dryRun 不连接池')

  for (const op of ['SET', 'Del', 'hset', '', ' set ', 42, null, ['set'], {}]) {
    const invalid = await h.redis.write({ connectionId: 'r1', op, key: 'k', value: 'v' })
    assert.equal(invalid.ok, false, String(op))
    assert.equal(invalid.error.code, 'INVALID_INPUT', String(op))
    assert.equal(invalid.error.field, 'op', String(op))
    assert.equal(invalid.error.message, '不支持的 Redis 写操作', String(op))
  }
  // op 校验先于 key：非法 op 缺 key 也报 op。
  const order = await h.redis.write({ connectionId: 'r1', op: 'bogus' })
  assert.equal(order.error.field, 'op')
  assert.equal(h.pool.runs, 0)
})

test('Redis 结构化写：key / field / newKey / value / database 的长度与类型边界', async () => {
  const adapter = redisAdapter({ writeResult: { affected: 3 } })
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', adapter)

  const written = await h.redis.write({
    connectionId: 'r1',
    op: 'set',
    key: '  k  ',
    value: '  padded  ',
    database: ' 3 ',
  })
  assert.deepEqual(written, { ok: true, affected: 3, command: 'SET k   padded  ' })
  assert.deepEqual(adapter.calls.write.at(-1), {
    database: '3',
    op: 'set',
    key: 'k',
    value: '  padded  ',
    timeoutMs: 30000,
  })

  // 空白 database 不下传；默认超时 30000。
  await h.redis.write({ connectionId: 'r1', op: 'set', key: 'k', value: 'v', database: '   ' })
  assert.equal('database' in adapter.calls.write.at(-1), false)
  assert.equal(adapter.calls.write.at(-1).timeoutMs, LIMITS.defaultTimeoutMs)

  // 必填 key 与长度上限。
  for (const key of [undefined, null, '', '   ', 42, 'k'.repeat(1025)]) {
    const invalid = await h.redis.write({ connectionId: 'r1', op: 'set', key, value: 'v' })
    assert.equal(invalid.error.code, 'INVALID_INPUT', String(key))
    assert.equal(invalid.error.field, 'key', String(key))
  }
  const key1024 = await h.redis.write({
    connectionId: 'r1',
    op: 'set',
    key: `  ${'k'.repeat(1024)}  `,
    value: 'v',
    dryRun: true,
  })
  assert.equal(key1024.ok, true)
  assert.equal(key1024.command, `SET ${'k'.repeat(1024)} v`)

  // field / newKey：可选，超长或非字符串报错。
  for (const [op, field, extra] of [
    ['hashSet', 'field', { field: 'f'.repeat(1025) }],
    ['hashSet', 'field', { field: 42 }],
    ['rename', 'newKey', { newKey: 'n'.repeat(1025) }],
    ['rename', 'newKey', { newKey: 42 }],
  ]) {
    const invalid = await h.redis.write({
      connectionId: 'r1',
      op,
      key: 'k',
      value: 'v',
      approved: true,
      ...extra,
    })
    assert.equal(invalid.error.code, 'INVALID_INPUT', `${op} ${field}`)
    assert.equal(invalid.error.field, field, `${op} ${field}`)
  }
  // field 空白视为缺失，由命令构造报 field。
  const emptyField = await h.redis.write({
    connectionId: 'r1',
    op: 'hashSet',
    key: 'k',
    field: '   ',
    value: 'v',
    dryRun: true,
  })
  assert.equal(emptyField.error.code, 'INVALID_INPUT')
  assert.equal(emptyField.error.field, 'field')

  // value：不 trim、允许空串；非字符串与超过 1 MiB 拒绝。
  const emptyValue = await h.redis.write({
    connectionId: 'r1',
    op: 'set',
    key: 'k',
    value: '',
    dryRun: true,
  })
  assert.equal(emptyValue.ok, true)
  assert.equal(emptyValue.command, 'SET k ')
  const notString = await h.redis.write({
    connectionId: 'r1',
    op: 'set',
    key: 'k',
    value: 42,
    dryRun: true,
  })
  assert.equal(notString.error.code, 'INVALID_INPUT')
  assert.equal(notString.error.field, 'value')
  assert.equal(notString.error.message, 'value 必须是字符串')
  const maxValue = 'v'.repeat(1024 * 1024)
  const big = await h.redis.write({
    connectionId: 'r1',
    op: 'set',
    key: 'k',
    value: maxValue,
    dryRun: true,
  })
  assert.equal(big.ok, true)
  assert.equal(big.command, `SET k ${maxValue}`)
  const tooBig = await h.redis.write({
    connectionId: 'r1',
    op: 'set',
    key: 'k',
    value: `${maxValue}v`,
    dryRun: true,
  })
  assert.equal(tooBig.error.code, 'INVALID_INPUT')
  assert.equal(tooBig.error.field, 'value')
  assert.match(tooBig.error.message, /不能超过 1048576/)

  // database：类型 / 长度边界（在命令构造之后、连接池之前校验；dryRun 同样校验）。
  const before = adapter.calls.write.length
  for (const database of [7, 'd'.repeat(33)]) {
    const invalid = await h.redis.write({ connectionId: 'r1', op: 'set', key: 'k', value: 'v', database })
    assert.equal(invalid.error.code, 'INVALID_INPUT')
    assert.equal(invalid.error.field, 'database')
  }
  assert.equal(adapter.calls.write.length, before)
})

test('Redis 结构化写：dryRun 也校验 database 且不连池', async () => {
  const adapter = redisAdapter()
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', adapter)

  for (const database of [42, 'd'.repeat(33)]) {
    const invalid = await h.redis.write({
      connectionId: 'r1',
      op: 'set',
      key: 'k',
      value: 'v',
      database,
      dryRun: true,
    })
    assert.equal(invalid.ok, false, String(database))
    assert.equal(invalid.error.code, 'INVALID_INPUT', String(database))
    assert.equal(invalid.error.field, 'database', String(database))
  }
  assert.equal(h.pool.runs, 0, 'dryRun 参数非法也不能连接池')

  const ok = await h.redis.write({
    connectionId: 'r1',
    op: 'set',
    key: 'k',
    value: 'v',
    database: ' 3 ',
    dryRun: true,
  })
  assert.deepEqual(ok, { ok: true, affected: 0, command: 'SET k v' })
  assert.equal(h.pool.runs, 0, 'dryRun 不连接池')
  assert.equal(adapter.calls.write.length, 0)
})

test('Redis 结构化写：score / index / count / ttlMs / side 的类型边界（丢弃或拒绝）', async () => {
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', redisAdapter())
  const write = input => h.redis.write({
    connectionId: 'r1',
    op: 'set',
    key: 'k',
    value: 'v',
    dryRun: true,
    ...input,
  })

  // side 只接受 left / right 字面量，其它值被丢弃（回落 RPUSH）。
  for (const [side, expected] of [
    ['left', 'LPUSH k v'],
    ['right', 'RPUSH k v'],
    ['LEFT', 'RPUSH k v'],
    [5, 'RPUSH k v'],
  ]) {
    const result = await write({ op: 'listPush', side })
    assert.equal(result.ok, true, String(side))
    assert.equal(result.command, expected, String(side))
  }

  // score 非数字被丢弃、NaN / Infinity 透传后被命令构造拒绝。
  for (const score of ['1.5', undefined]) {
    const result = await write({ op: 'zsetAdd', value: 'm', score })
    assert.equal(result.error.code, 'INVALID_INPUT', String(score))
    assert.equal(result.error.field, 'score', String(score))
  }
  for (const score of [Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = await write({ op: 'zsetAdd', value: 'm', score })
    assert.equal(result.error.code, 'INVALID_INPUT', String(score))
    assert.equal(result.error.field, 'score', String(score))
  }
  const validScore = await write({ op: 'zsetAdd', value: 'm', score: 1.5 })
  assert.equal(validScore.command, 'ZADD k 1.5 m')

  // index：缺失 / 非整数拒绝，负数整数合法。
  for (const index of ['2', 1.5, Number.NaN]) {
    const result = await write({ op: 'listSet', value: 'v', index })
    assert.equal(result.error.code, 'INVALID_INPUT', String(index))
    assert.equal(result.error.field, 'index', String(index))
  }
  const negativeIndex = await write({ op: 'listSet', value: 'v', index: -2 })
  assert.equal(negativeIndex.command, 'LSET k -2 v')

  // count：非数字或非整数按 0 处理，整数（含负数）透传。
  for (const [count, expected] of [
    ['2', 'LREM k 0 v'],
    [2.5, 'LREM k 0 v'],
    [-3, 'LREM k -3 v'],
    [2, 'LREM k 2 v'],
  ]) {
    const result = await write({ op: 'listRemove', value: 'v', count })
    assert.equal(result.ok, true, String(count))
    assert.equal(result.command, expected, String(count))
  }

  // ttlMs：set 的非正整数被忽略；expire 要求正整数。
  for (const ttlMs of ['1000', 1.5, 0, -1]) {
    const result = await write({ op: 'set', value: 'v', ttlMs })
    assert.equal(result.ok, true, String(ttlMs))
    assert.equal(result.command, 'SET k v', String(ttlMs))
  }
  for (const ttlMs of ['1000', 1.5, 0, -1, Number.NaN]) {
    const result = await write({ op: 'expire', ttlMs })
    assert.equal(result.error.code, 'INVALID_INPUT', String(ttlMs))
    assert.equal(result.error.field, 'ttlMs', String(ttlMs))
  }
  const expire = await write({ op: 'expire', ttlMs: 1000 })
  assert.equal(expire.command, 'PEXPIRE k 1000')

  assert.equal(h.pool.runs, 0)
})

test('Redis 结构化写闸门：写开关、del / rename 审批与 copy 等免审批，且不写历史', async () => {
  const readonly = redisHarness([connRecord('ro', 'redis', { allowWrites: false })])
  const roAdapter = redisAdapter()
  readonly.adapters.set('ro', roAdapter)
  for (const op of ['set', 'del', 'rename']) {
    const denied = await readonly.redis.write({
      connectionId: 'ro',
      op,
      key: 'k',
      value: 'v',
      newKey: 'n',
    })
    assert.equal(denied.ok, false, op)
    assert.equal(denied.error.code, 'WRITES_DISABLED', op)
    assert.match(denied.error.hint, /允许写操作/, op)
  }
  assert.equal(roAdapter.calls.write.length, 0)
  assert.equal(readonly.history.length, 0)

  const h = redisHarness([connRecord('rw', 'redis', { name: '可写缓存' })])
  const adapter = redisAdapter()
  h.adapters.set('rw', adapter)

  // del / rename 需要审批；提示文案区分删除与覆盖目标键。
  const del = await h.redis.write({ connectionId: 'rw', op: 'del', key: 'k' })
  assert.equal(del.error.code, 'APPROVAL_REQUIRED')
  assert.equal(del.error.message, '删除 Redis 键需要确认')
  assert.match(del.error.hint, /批准/)
  const rename = await h.redis.write({ connectionId: 'rw', op: 'rename', key: 'a', newKey: 'b' })
  assert.equal(rename.error.code, 'APPROVAL_REQUIRED')
  assert.match(rename.error.message, /覆盖目标键/)
  assert.equal(adapter.calls.write.length, 0)

  const delApproved = await h.redis.write({ connectionId: 'rw', op: 'del', key: 'k', approved: true })
  assert.equal(delApproved.ok, true)
  assert.equal(delApproved.command, 'DEL k')
  const renameConfirmed = await h.redis.write({
    connectionId: 'rw',
    op: 'rename',
    key: 'a',
    newKey: 'b',
    confirm: true,
  })
  assert.equal(renameConfirmed.ok, true)
  assert.equal(renameConfirmed.command, 'RENAME a b')

  // 非布尔 approved / confirm 报参数错误。
  for (const flag of [{ approved: 'yes' }, { approved: 1 }, { approved: true, confirm: 'true' }]) {
    const before = adapter.calls.write.length
    const invalid = await h.redis.write({ connectionId: 'rw', op: 'del', key: 'k', ...flag })
    assert.equal(invalid.error.code, 'INVALID_INPUT', JSON.stringify(flag))
    assert.match(invalid.error.message, /布尔参数/, JSON.stringify(flag))
    assert.equal(adapter.calls.write.length, before)
  }

  // copy / expire / persist / set 不需要审批。
  for (const [op, extra, expected] of [
    ['copy', { newKey: 'b' }, 'COPY a b'],
    ['expire', { ttlMs: 1000 }, 'PEXPIRE a 1000'],
    ['persist', {}, 'PERSIST a'],
    ['set', { value: 'v' }, 'SET a v'],
  ]) {
    const result = await h.redis.write({ connectionId: 'rw', op, key: 'a', ...extra })
    assert.equal(result.ok, true, op)
    assert.equal(result.command, expected, op)
  }
  assert.equal(h.history.length, 0, '结构化写不写查询历史')
})

test('Redis 结构化写：timeoutMs 夹取、signal 透传、适配器异常保留 detail', async () => {
  const adapter = redisAdapter()
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', adapter)
  const controller = new AbortController()
  const cases = [
    [10, 1000],
    [1000, 1000],
    [1500.9, 1500],
    [300000, 300000],
    [999999, 300000],
    [Number.NaN, 30000],
    ['5000', 30000],
  ]
  for (const [timeoutMs, expected] of cases) {
    const result = await h.redis.write({
      connectionId: 'r1',
      op: 'set',
      key: 'k',
      value: 'v',
      timeoutMs,
      signal: controller.signal,
    })
    assert.equal(result.ok, true, String(timeoutMs))
    const options = adapter.calls.write.at(-1)
    assert.equal(options.timeoutMs, expected, String(timeoutMs))
    assert.equal(options.signal, controller.signal)
  }
  // 没有 signal 时不出现该字段。
  await h.redis.write({ connectionId: 'r1', op: 'set', key: 'k', value: 'v' })
  assert.equal('signal' in adapter.calls.write.at(-1), false)

  // 适配器异常：code / field / hint / detail 保留。
  const failing = redisHarness([connRecord('r2', 'redis')])
  failing.adapters.set('r2', redisAdapter({
    writeError: new DbError('CANCELLED', '写操作已取消', { field: 'key', hint: '重新执行', detail: '底层详情' }),
  }))
  assert.deepEqual(await failing.redis.write({ connectionId: 'r2', op: 'set', key: 'k', value: 'v' }), {
    ok: false,
    error: { code: 'CANCELLED', message: '写操作已取消', field: 'key', hint: '重新执行', detail: '底层详情' },
  })

  const failingScan = redisHarness([connRecord('r3', 'redis')])
  failingScan.adapters.set('r3', redisAdapter({
    scanError: new DbError('TIMEOUT', '扫描超时', { field: 'pattern', hint: '缩小范围', detail: 'slow' }),
  }))
  assert.deepEqual(await failingScan.redis.scan({ connectionId: 'r3' }), {
    ok: false,
    error: { code: 'TIMEOUT', message: '扫描超时', field: 'pattern', hint: '缩小范围', detail: 'slow' },
  })

  const failingGet = redisHarness([connRecord('r4', 'redis')])
  failingGet.adapters.set('r4', redisAdapter({
    getError: new DbError('CONNECTION_FAILED', '连接断开', { detail: 'ECONNRESET' }),
  }))
  assert.deepEqual(await failingGet.redis.get({ connectionId: 'r4', key: 'k' }), {
    ok: false,
    error: { code: 'CONNECTION_FAILED', message: '连接断开', detail: 'ECONNRESET' },
  })

  const failingCommand = redisHarness([connRecord('r5', 'redis')])
  failingCommand.adapters.set('r5', redisAdapter({
    commandError: new DbError('TIMEOUT', '慢查询', { field: 'command', hint: '重试', detail: '耗时 30s' }),
  }))
  assert.deepEqual(await failingCommand.redis.command({ connectionId: 'r5', command: 'GET k' }), {
    ok: false,
    error: { code: 'TIMEOUT', message: '慢查询', field: 'command', hint: '重试', detail: '耗时 30s' },
  })
  assert.equal(failingCommand.history.at(-1).errorCode, 'TIMEOUT')
})

// ---------------------------------------------------------------------------
// data.ts：门面
// ---------------------------------------------------------------------------

test('门面：Redis 在导入 / 脚本 / SQL 执行三条 SQL 专用路径上以 UNSUPPORTED_OPERATION 拒绝', async () => {
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', redisAdapter())
  const cases = [
    ['importRows', () => h.data.importRows({ connectionId: 'r1', table: 't', format: 'csv', text: 'a\n1' }), '只有 SQL 连接支持导入'],
    ['script', () => h.data.script({ connectionId: 'r1', sql: 'SELECT 1' }), '只有 SQL 连接支持脚本执行'],
    ['execute', () => h.data.execute({ connectionId: 'r1', sql: 'INSERT INTO t VALUES (1)' }), '只有 SQL 连接支持 SQL 执行'],
  ]
  for (const [name, call, message] of cases) {
    const result = await call()
    assert.equal(result.ok, false, name)
    assert.equal(result.error.code, 'UNSUPPORTED_OPERATION', name)
    assert.equal(result.error.message, message, name)
    assert.equal('field' in result.error, false, name)
  }
  assert.equal(h.pool.runs, 0)
  assert.equal(h.history.length, 0)
})

test('门面：Redis 的表 / 结构 / 查询 / 分页 / 行写路径以 UNSUPPORTED_OPERATION 拒绝且不触碰连接池', async () => {
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', redisAdapter())
  const cases = [
    ['listTables', () => h.data.listTables({ connectionId: 'r1', database: '0' }), 'Redis 连接请使用键空间浏览'],
    ['describe', () => h.data.describe({ connectionId: 'r1', table: 'k' }), 'Redis 连接没有表结构'],
    ['query', () => h.data.query({ connectionId: 'r1', sql: 'SELECT 1' }), 'Redis 连接请使用命令台（db_redis_command）'],
    ['tablePage', () => h.data.tablePage({ connectionId: 'r1', table: 't' }), '该连接不支持表格分页'],
    ['insertRow', () => h.data.insertRow({ connectionId: 'r1', table: 't', values: { a: 1 } }), 'Redis 连接不支持该操作'],
    ['updateRow', () => h.data.updateRow({ connectionId: 'r1', table: 't', key: { id: 1 }, changes: { a: 1 } }), 'Redis 连接不支持该操作'],
    ['deleteRow', () => h.data.deleteRow({ connectionId: 'r1', table: 't', keys: [{ id: 1 }] }), 'Redis 连接不支持该操作'],
  ]
  for (const [name, call, message] of cases) {
    const result = await call()
    assert.equal(result.ok, false, name)
    assert.equal(result.error.code, 'UNSUPPORTED_OPERATION', name)
    assert.equal(result.error.message, message, name)
    assert.equal('field' in result.error, false, name)
    assert.equal('hint' in result.error, false, name)
  }
  assert.equal(h.pool.runs, 0)
  assert.equal(h.history.length, 0)
})

test('门面：Redis 端点对缺失 / 未知 connectionId 一律返回失败信封（含直通方法）', async () => {
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', redisAdapter())
  const methods = [
    ['listDatabases', id => h.data.listDatabases({ connectionId: id })],
    ['listSchemas', id => h.data.listSchemas({ connectionId: id })],
    ['listTables', id => h.data.listTables({ connectionId: id })],
    ['describe', id => h.data.describe({ connectionId: id, table: 't' })],
    ['query', id => h.data.query({ connectionId: id, sql: 'SELECT 1' })],
    ['redisScan', id => h.data.redisScan({ connectionId: id })],
    ['redisGet', id => h.data.redisGet({ connectionId: id, key: 'k' })],
    ['redisCommand', id => h.data.redisCommand({ connectionId: id, command: 'PING' })],
    ['redisWrite', id => h.data.redisWrite({ connectionId: id, op: 'set', key: 'k', value: 'v' })],
  ]
  for (const [name, call] of methods) {
    const missing = await call('c_missing')
    assert.equal(missing.ok, false, name)
    assert.equal(missing.error.code, 'NOT_FOUND', name)
    const invalid = await call(undefined)
    assert.equal(invalid.ok, false, name)
    assert.equal(invalid.error.code, 'INVALID_INPUT', name)
    assert.equal(invalid.error.field, 'id', name)
  }
  assert.equal(h.pool.runs, 0)
  assert.equal(h.history.length, 0)
})

test('门面：Redis 库 / schema 回落边界、库号校验与 listDatabases 异常信封', async () => {
  const adapter = redisAdapter()
  const h = redisHarness([
    connRecord('has', 'redis', { database: '3', name: '有默认库' }),
    connRecord('none', 'redis', { name: '无默认库' }),
    connRecord('legacy', 'redis', { database: '16', name: '脏数据默认库' }),
  ])
  h.adapters.set('has', adapter)
  h.adapters.set('none', adapter)

  for (const database of [undefined, '', '   ', null, 9, {}]) {
    const result = await h.data.listSchemas({ connectionId: 'has', database })
    assert.equal(result.ok, true, String(database))
    assert.deepEqual(result.schemas, [{ name: '3' }], String(database))
  }
  for (const database of [undefined, '', '   ', null, 9, {}]) {
    const result = await h.data.listSchemas({ connectionId: 'none', database })
    assert.deepEqual(result.schemas, [{ name: '0' }], String(database))
  }
  assert.deepEqual(
    (await h.data.listSchemas({ connectionId: 'has', database: ' 7 ' })).schemas,
    [{ name: '7' }],
  )
  assert.deepEqual(
    (await h.data.listSchemas({ connectionId: 'has', database: '0' })).schemas,
    [{ name: '0' }],
  )
  assert.deepEqual(
    (await h.data.listSchemas({ connectionId: 'has', database: '15' })).schemas,
    [{ name: '15' }],
  )

  // 显式库号必须是 0–15 的规范整数串；非法值返回 INVALID_INPUT field=database，且不经过连接池。
  for (const database of ['16', 'abc', '-1', ' 16 ', '00', '01', '+1', '1.5', '1e1']) {
    const invalid = await h.data.listSchemas({ connectionId: 'has', database })
    assert.deepEqual(invalid, {
      ok: false,
      error: {
        code: 'INVALID_INPUT',
        message: 'Redis 的 database 必须是 0–15 的整数（库编号）',
        field: 'database',
      },
    }, JSON.stringify(database))
  }
  // 显式值非法时也不能回落到记录默认库。
  assert.equal((await h.data.listSchemas({ connectionId: 'none', database: ' 16 ' })).ok, false)
  // 记录里的回落值同样要合法。
  const legacy = await h.data.listSchemas({ connectionId: 'legacy' })
  assert.equal(legacy.ok, false)
  assert.equal(legacy.error.code, 'INVALID_INPUT')
  assert.equal(legacy.error.field, 'database')
  assert.equal(h.pool.runs, 0, 'listSchemas 不经过连接池')

  const dbOk = await h.data.listDatabases({ connectionId: 'has' })
  assert.equal(dbOk.ok, true)
  assert.deepEqual(dbOk.databases, [{ name: '0' }, { name: '3' }])

  // 适配器抛 DbError：字段与 hint/detail 原样进失败信封。
  const failing = redisHarness([connRecord('bad', 'redis')])
  failing.adapters.set('bad', redisAdapter({
    listDatabasesError: new DbError('CONNECTION_FAILED', '连接失败', {
      field: 'host',
      hint: '检查网络',
      detail: 'ECONNREFUSED',
    }),
  }))
  assert.deepEqual(await failing.data.listDatabases({ connectionId: 'bad' }), {
    ok: false,
    error: { code: 'CONNECTION_FAILED', message: '连接失败', field: 'host', hint: '检查网络', detail: 'ECONNREFUSED' },
  })
  const broken = redisHarness([connRecord('bad2', 'redis')])
  broken.adapters.set('bad2', redisAdapter({ listDatabasesError: new Error('list boom') }))
  assert.deepEqual(await broken.data.listDatabases({ connectionId: 'bad2' }), {
    ok: false,
    error: { code: 'IO_ERROR', message: '服务器内部错误，请稍后重试' },
  })
})

test('门面：Redis 直通方法把 signal 透传到适配器，失败信封不被包装', async () => {
  const adapter = redisAdapter()
  const h = redisHarness([connRecord('r1', 'redis')])
  h.adapters.set('r1', adapter)
  const controller = new AbortController()

  await h.data.redisCommand({ connectionId: 'r1', command: 'GET k', signal: controller.signal })
  assert.equal(adapter.calls.command.at(-1).signal, controller.signal)
  await h.data.redisWrite({ connectionId: 'r1', op: 'set', key: 'k', value: 'v', signal: controller.signal })
  assert.equal(adapter.calls.write.at(-1).signal, controller.signal)

  assert.deepEqual(await h.data.redisScan({ connectionId: 'r1', cursor: 5 }), {
    ok: false,
    error: { code: 'INVALID_INPUT', message: 'cursor 必须是字符串', field: 'cursor' },
  })
  assert.deepEqual(await h.data.redisGet({ connectionId: 'r1', key: 'k', database: 42 }), {
    ok: false,
    error: { code: 'INVALID_INPUT', message: 'database 必须是字符串', field: 'database' },
  })
  assert.deepEqual(await h.data.redisWrite({ connectionId: 'r1', op: 'nope', key: 'k' }), {
    ok: false,
    error: { code: 'INVALID_INPUT', message: '不支持的 Redis 写操作', field: 'op' },
  })
  assert.deepEqual(await h.data.redisCommand({ connectionId: 'r1', command: 'GET "k' }), {
    ok: false,
    error: { code: 'INVALID_INPUT', message: '命令里的引号没有闭合', field: 'command' },
  })
})

// ---------------------------------------------------------------------------
// model.ts / connections.ts：Redis 记录校验
// ---------------------------------------------------------------------------

test('模型：Redis database 的数字 / 空白 / 范围边界与 patch 分层校验', () => {
  const base = { name: 'redis-main', type: 'redis', host: 'cache' }
  for (const [database, expected] of [
    ['0', '0'],
    ['15', '15'],
    [' 3 ', '3'],
    ['15 ', '15'],
    [0, '0'],
    [2, '2'],
    [15, '15'],
  ]) {
    assert.equal(normalizeCreateInput({ ...base, database }).database, expected, String(database))
  }
  for (const empty of ['', '   ', null, undefined]) {
    const parsed = normalizeCreateInput({ ...base, database: empty })
    assert.equal(parsed.database, undefined, String(empty))
    assert.equal('database' in parsed, false, String(empty))
  }
  // 空白梳理后不是合法整数串 / 超出 0–15 的字符串。
  for (const bad of [' 16 ', '00', '+1', '-0', '1e1', '1.5']) {
    throwsDb(() => normalizeCreateInput({ ...base, database: bad }), 'INVALID_INPUT', 'Redis 的 database', 'database')
  }
  // 数字先过通用层：负数 / 小数在那里被拒；16 通过通用层后被 Redis 范围拒绝。
  for (const bad of [-1, 1.5]) {
    throwsDb(() => normalizeCreateInput({ ...base, database: bad }), 'INVALID_INPUT', 'database 必须是字符串或非负整数', 'database')
  }
  for (const bad of [16, 17, 99]) {
    throwsDb(() => normalizeCreateInput({ ...base, database: bad }), 'INVALID_INPUT', 'Redis 的 database', 'database')
  }
  throwsDb(() => normalizeCreateInput({ ...base, database: true }), 'INVALID_INPUT', 'database 必须是字符串', 'database')
  throwsDb(
    () => normalizeCreateInput({ ...base, database: 'd'.repeat(129) }),
    'INVALID_INPUT',
    '不能超过 128',
    'database',
  )

  // patch 只做通用规范化，Redis 范围检查留给合并后的 normalizeComplete。
  assert.equal(normalizePatchInput({ database: 3 }).database, '3')
  assert.equal(normalizePatchInput({ database: ' 16 ' }).database, '16')
  assert.equal(normalizePatchInput({ database: '' }).database, undefined)
  assert.equal(Object.hasOwn(normalizePatchInput({ database: '' }), 'database'), true)
  throwsDb(() => normalizePatchInput({ database: true }), 'INVALID_INPUT', undefined, 'database')
  throwsDb(() => normalizePatchInput({ database: 1.5 }), 'INVALID_INPUT', undefined, 'database')
  throwsDb(() => normalizePatchInput({ database: -1 }), 'INVALID_INPUT', undefined, 'database')

  // 落盘旧记录按宽松迁移保留原值（不在加载时因库号越界让整份配置失效）。
  assert.equal(normalizeStored({
    id: 'c_abcdefghij',
    name: 'old',
    type: 'redis',
    database: '99',
  }).database, '99')
})

test('模型：Redis 默认端口 6379、端口边界与 URL scheme / URL 内库号校验', () => {
  const base = { name: 'redis-main', type: 'redis', host: 'cache' }
  const defaults = normalizeCreateInput(base)
  assert.equal(defaults.port, 6379)
  assert.equal(defaults.sslMode, 'prefer')
  assert.equal(defaults.allowWrites, false)
  assert.equal(defaults.color, 'default')
  assert.equal('database' in defaults, false)

  for (const [port, expected] of [
    [6380, 6380],
    ['6380', 6380],
    [' 6380 ', 6380],
    ['', 6379],
    [null, 6379],
    [undefined, 6379],
  ]) {
    assert.equal(normalizeCreateInput({ ...base, port }).port, expected, String(port))
  }
  for (const port of [0, 65536, 6379.5, 'abc', '6379.5']) {
    throwsDb(() => normalizeCreateInput({ ...base, port }), 'INVALID_INPUT', '端口必须是 1–65535 的整数', 'port')
  }

  // URL scheme：redis / rediss 大小写不敏感；其它 scheme 拒绝。
  for (const url of ['redis://cache:6379/0', 'rediss://cache:6379/0', 'REDIS://cache/0', 'ReDiSs://cache/0']) {
    const parsed = normalizeCreateInput({ name: 'u', type: 'redis', url })
    assert.equal(parsed.url, url)
    assert.equal(parsed.port, 6379, '模型层不解析 URL 里的端口，落默认 6379')
  }
  for (const url of ['http://cache', 'mysql://cache', 'mongodb://cache']) {
    throwsDb(() => normalizeCreateInput({ name: 'u', type: 'redis', url }), 'INVALID_INPUT', 'scheme 必须是', 'url')
  }
  throwsDb(
    () => normalizeCreateInput({ name: 'u', type: 'redis', url: 'redis:/cache' }),
    'INVALID_INPUT',
    'URL 必须形如',
    'url',
  )
  throwsDb(
    () => normalizeCreateInput({ name: 'u', type: 'redis' }),
    'INVALID_INPUT',
    '至少填一个',
    'host',
  )

  // URL 里的库号不在模型层校验（由适配器连接时校验），也不会回填到 database。
  for (const url of ['redis://cache:6379/20', 'redis://cache:6379/not-a-number', 'redis://cache:6379/?db=99']) {
    const parsed = normalizeCreateInput({ name: 'u', type: 'redis', url })
    assert.equal(parsed.url, url)
    assert.equal('database' in parsed, false, url)
  }
  // 显式 database 字段仍按 0–15 校验，且与 URL 内的库号互不影响。
  const withDb = normalizeCreateInput({ name: 'u', type: 'redis', url: 'redis://cache:6379/20', database: ' 3 ' })
  assert.equal(withDb.database, '3')
  throwsDb(
    () => normalizeCreateInput({ name: 'u', type: 'redis', url: 'redis://cache:6379/20', database: '16' }),
    'INVALID_INPUT',
    'Redis 的 database',
    'database',
  )

  // 旧记录迁移：非法端口回落 Redis 默认端口 6379。
  assert.equal(normalizeStored({ id: 'c_abcdefghij', name: 'r', type: 'redis', port: 0 }).port, 6379)
  assert.equal(normalizeStored({ id: 'c_abcdefghij', name: 'r', type: 'redis' }).port, 6379)
})

test('连接服务：Redis 创建 / 更新 / 复制校验库号、默认端口与允许写开关', async () => {
  let clock = new Date('2026-01-01T00:00:00.000Z')
  const pool = servicePool()
  const store = memoryStore()
  const service = createConnectionsService({ store, pool, now: () => clock })

  const created = await service.create({
    name: 'redis-main',
    type: 'redis',
    host: ' cache ',
    database: ' 3 ',
    allowWrites: false,
  })
  assert.equal(created.ok, true)
  const id = created.connection.id
  assert.match(id, /^c_[a-z0-9]{10}$/)
  assert.equal(created.connection.type, 'redis')
  assert.equal(created.connection.host, 'cache')
  assert.equal(created.connection.port, 6379)
  assert.equal(created.connection.database, '3')
  assert.equal(created.connection.allowWrites, false)
  assert.equal(created.connection.hasPassword, false)
  assert.equal(created.connection.createdAt, '2026-01-01T00:00:00.000Z')

  // 名称唯一性大小写不敏感（trim 后比较）。
  const duplicateName = await service.create({ name: '  REDIS-MAIN ', type: 'redis', host: 'other' })
  assert.equal(duplicateName.ok, false)
  assert.equal(duplicateName.error.code, 'NAME_TAKEN')
  assert.equal(duplicateName.error.field, 'name')

  // 非法库号 / 写开关 / 缺 host+url 都不落盘。
  for (const [profile, field] of [
    [{ name: 'bad-db', type: 'redis', host: 'h', database: '16' }, 'database'],
    [{ name: 'bad-db-number', type: 'redis', host: 'h', database: 16 }, 'database'],
    [{ name: 'bad-writes', type: 'redis', host: 'h', allowWrites: 'yes' }, 'allowWrites'],
    [{ name: 'no-target', type: 'redis' }, 'host'],
  ]) {
    const result = await service.create(profile)
    assert.equal(result.ok, false, profile.name)
    assert.equal(result.error.code, 'INVALID_INPUT', profile.name)
    assert.equal(result.error.field, field, profile.name)
  }
  assert.equal(service.records().length, 1)

  clock = new Date('2026-01-02T00:00:00.000Z')
  const updated = await service.update(id, { database: ' 15 ', allowWrites: true })
  assert.equal(updated.ok, true)
  assert.equal(updated.connection.id, id)
  assert.equal(updated.connection.database, '15')
  assert.equal(updated.connection.allowWrites, true)
  assert.equal(updated.connection.createdAt, '2026-01-01T00:00:00.000Z')
  assert.equal(updated.connection.updatedAt, '2026-01-02T00:00:00.000Z')
  assert.deepEqual(pool.invalidated, [id])

  const badUpdate = await service.update(id, { database: '16' })
  assert.equal(badUpdate.ok, false)
  assert.equal(badUpdate.error.code, 'INVALID_INPUT')
  assert.equal(badUpdate.error.field, 'database')
  assert.equal(service.records()[0].database, '15', '失败的更新不改动已有记录')

  const cleared = await service.update(id, { database: '', allowWrites: false })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.connection.allowWrites, false)
  assert.equal('database' in cleared.connection, false)

  // 复制保留库号 / 写开关 / 默认端口，并生成新 id 与新名称。
  const restored = await service.update(id, { database: '7', allowWrites: true })
  assert.equal(restored.ok, true)
  const copy = await service.duplicate(id)
  assert.equal(copy.ok, true)
  assert.equal(copy.connection.name, 'redis-main 副本')
  assert.notEqual(copy.connection.id, id)
  assert.match(copy.connection.id, /^c_[a-z0-9]{10}$/)
  assert.equal(copy.connection.database, '7')
  assert.equal(copy.connection.allowWrites, true)
  assert.equal(copy.connection.port, 6379)
  assert.equal(copy.connection.host, 'cache')

  const named = await service.duplicate(id, '  备用缓存  ')
  assert.equal(named.ok, true)
  assert.equal(named.connection.name, '备用缓存')
})

// ---------------------------------------------------------------------------
// http.ts：Redis 路由
// ---------------------------------------------------------------------------

test('HTTP：/redis/keys 查询参数透传与 Redis 路由方法闸门', async () => {
  const { handler, calls } = makeHttp()

  let response = await send(handler, {
    path: '/redis/keys?connectionId=c_redis&database=3&pattern=user%3A%2A&cursor=9&count=0',
  })
  assert.equal(response.status, 200)
  assert.equal(response.payload.ok, true)
  assert.equal(calls.at(-1).name, 'redisScan')
  let input = calls.at(-1).input
  assert.equal(input.connectionId, 'c_redis')
  assert.equal(input.database, '3')
  assert.equal(input.pattern, 'user:*')
  assert.equal(input.cursor, '9')
  assert.equal(input.count, 0)
  assert.equal(input.signal instanceof AbortSignal, true)

  response = await send(handler, { path: '/redis/keys' })
  assert.equal(response.status, 200)
  input = calls.at(-1).input
  assert.deepEqual(
    {
      connectionId: input.connectionId,
      database: input.database,
      pattern: input.pattern,
      cursor: input.cursor,
      count: input.count,
    },
    { connectionId: undefined, database: undefined, pattern: undefined, cursor: undefined, count: undefined },
  )

  await send(handler, { path: '/redis/keys?connectionId=c_redis&count=' })
  assert.equal(calls.at(-1).input.count, undefined, 'count 空串等同未提供')
  await send(handler, { path: '/redis/keys?connectionId=c_redis&count=1.9' })
  assert.equal(calls.at(-1).input.count, 1.9, 'HTTP 层不 clamp，交给数据层')
  await send(handler, { path: '/redis/keys?connectionId=c_redis&count=-1' })
  assert.equal(calls.at(-1).input.count, -1)

  // 方法闸门与未知端点（均不进入数据层）。
  const beforeCalls = calls.length
  response = await send(handler, { method: 'POST', path: '/redis/keys', body: {} })
  assert.equal(response.status, 405)
  assert.equal(response.headers.allow, 'GET')
  assert.equal(response.payload.error.code, 'INVALID_INPUT')
  assert.match(response.payload.error.message, /只接受 GET/)

  for (const path of ['/redis/value', '/redis/command', '/redis/write']) {
    response = await send(handler, { path })
    assert.equal(response.status, 405, path)
    assert.equal(response.headers.allow, 'POST', path)
    assert.equal(response.payload.error.code, 'INVALID_INPUT', path)
    assert.match(response.payload.error.message, /不支持 GET/, path)
  }
  response = await send(handler, { path: '/redis/unknown' })
  assert.equal(response.status, 404)
  assert.equal(response.payload.error.code, 'NOT_FOUND')
  assert.match(response.payload.error.message, /没有这个端点：\/redis\/unknown/)
  assert.equal(calls.length, beforeCalls)
})

test('HTTP：/redis/value 与 /redis/command 缺 body / 类型异常时原样透传且不拦截', async () => {
  const { handler, calls } = makeHttp()

  let response = await send(handler, { method: 'POST', path: '/redis/value' })
  assert.equal(response.status, 200)
  let input = calls.at(-1).input
  assert.equal(calls.at(-1).name, 'redisGet')
  assert.deepEqual(
    {
      connectionId: input.connectionId,
      database: input.database,
      key: input.key,
      cursor: input.cursor,
      count: input.count,
    },
    { connectionId: undefined, database: undefined, key: undefined, cursor: undefined, count: undefined },
  )
  assert.equal(input.signal instanceof AbortSignal, true)

  response = await send(handler, {
    method: 'POST',
    path: '/redis/value',
    body: { connectionId: 42, database: 7, key: ['k'], cursor: 3, count: '5' },
  })
  assert.equal(response.status, 200)
  input = calls.at(-1).input
  assert.equal(input.connectionId, 42)
  assert.equal(input.database, 7)
  assert.deepEqual(input.key, ['k'])
  assert.equal(input.cursor, 3)
  assert.equal(input.count, '5')

  response = await send(handler, { method: 'POST', path: '/redis/command' })
  assert.equal(response.status, 200)
  input = calls.at(-1).input
  assert.equal(calls.at(-1).name, 'redisCommand')
  assert.equal(input.command, undefined)
  assert.equal(input.confirm, false)
  assert.equal(input.timeoutMs, undefined)
  assert.equal(input.connectionId, undefined)

  response = await send(handler, {
    method: 'POST',
    path: '/redis/command',
    body: { connectionId: 'c_redis', command: 42, database: 2, timeoutMs: '1000' },
  })
  assert.equal(response.status, 200)
  input = calls.at(-1).input
  assert.equal(input.command, 42)
  assert.equal(input.database, 2)
  assert.equal(input.timeoutMs, '1000')
  assert.equal(input.confirm, false)

  // 解析 / 分类异常在 HTTP 层降级为不拦，交给数据层报参数错误。
  for (const command of ['"unclosed', '""']) {
    response = await send(handler, {
      method: 'POST',
      path: '/redis/command',
      body: { connectionId: 'c_redis', command },
    })
    assert.equal(response.status, 200, command)
    assert.equal(calls.at(-1).input.command, command, command)
    assert.equal(calls.at(-1).input.confirm, false, command)
  }
  // 只读命令与单键写命令不需要票据。
  for (const command of ['GET k', 'del k', 'SET k v']) {
    response = await send(handler, {
      method: 'POST',
      path: '/redis/command',
      body: { connectionId: 'c_redis', command },
    })
    assert.equal(response.status, 200, command)
    assert.equal(calls.at(-1).input.confirm, false, command)
  }
})

test('HTTP：/redis/command 高危命令票据（大小写 / 多键 DEL / RENAME）与复用 / 请求体绑定', async () => {
  const { handler, calls } = makeHttp()
  const dangerous = [
    'flushall', '  FLUSHDB  ', 'DEL a b', 'del a b',
    'rename a b', 'RENAME a b', 'config get *', 'EVAL "return 1" 0',
  ]
  for (const command of dangerous) {
    const before = calls.length
    const response = await send(handler, {
      method: 'POST',
      path: '/redis/command',
      body: { connectionId: 'c_redis', command },
    })
    assert.equal(response.status, 403, command)
    assert.equal(response.payload.error.code, 'CONFIRM_REQUIRED', command)
    assert.match(response.payload.error.hint, /先 POST \/confirm\/issue/, command)
    assert.equal(calls.length, before, `无票据时不应进入数据层：${command}`)
  }
  for (const command of ['del k', 'RENAMENX a b']) {
    const response = await send(handler, {
      method: 'POST',
      path: '/redis/command',
      body: { connectionId: 'c_redis', command },
    })
    assert.equal(response.status, 200, command)
    assert.equal(calls.at(-1).input.confirm, false, command)
  }

  const body = { connectionId: 'c_redis', command: 'DEL a b' }
  const ticket = await issueTicket(handler, body, 'redis-command')
  let response = await send(handler, {
    method: 'POST',
    path: '/redis/command',
    body: { ...body, ticket },
  })
  assert.equal(response.status, 200)
  assert.equal(calls.at(-1).name, 'redisCommand')
  assert.equal(calls.at(-1).input.confirm, true)
  const callsAfterExecute = calls.length

  // 一次性：同一票据再次使用被拒。
  response = await send(handler, {
    method: 'POST',
    path: '/redis/command',
    body: { ...body, ticket },
  })
  assert.equal(response.status, 403)
  assert.equal(response.payload.error.code, 'CONFIRM_INVALID')
  assert.equal(calls.length, callsAfterExecute)

  // 票据绑定请求体：换一条命令不能用。
  const otherTicket = await issueTicket(handler, { connectionId: 'c_redis', command: 'FLUSHALL' }, 'redis-command')
  response = await send(handler, {
    method: 'POST',
    path: '/redis/command',
    body: { ...body, ticket: otherTicket },
  })
  assert.equal(response.status, 403)
  assert.equal(response.payload.error.code, 'CONFIRM_INVALID')
  assert.equal(calls.length, callsAfterExecute)

  // 请求体里的 approved:true 不能替代票据。
  response = await send(handler, {
    method: 'POST',
    path: '/redis/command',
    body: { connectionId: 'c_redis', command: 'FLUSHALL', approved: true },
  })
  assert.equal(response.status, 403)
  assert.equal(response.payload.error.code, 'CONFIRM_REQUIRED')
  assert.equal(calls.length, callsAfterExecute)
})

test('HTTP：/redis/write 仅 del / rename 要票据（含大小写 / 非字符串 / copy），不能自证确认', async () => {
  const { handler, calls } = makeHttp()
  // 缺少 body：不做票据拦截，全部字段以 undefined 交给数据层。
  let response = await send(handler, { method: 'POST', path: '/redis/write' })
  assert.equal(response.status, 200)
  assert.equal(calls.at(-1).name, 'redisWrite')
  assert.equal(calls.at(-1).input.op, undefined)
  assert.equal('confirm' in calls.at(-1).input, false)

  // 字段类型原样透传（HTTP 层不做业务校验，由数据层报参数错误）。
  response = await send(handler, {
    method: 'POST',
    path: '/redis/write',
    body: {
      connectionId: 42,
      database: 7,
      op: 'set',
      key: 42,
      field: 5,
      value: {},
      score: '1',
      index: '2',
      count: '3',
      side: 4,
      ttlMs: '5',
      newKey: [],
      dryRun: 'yes',
      timeoutMs: '9',
    },
  })
  assert.equal(response.status, 200)
  const forwarded = calls.at(-1).input
  assert.equal(forwarded.connectionId, 42)
  assert.equal(forwarded.database, 7)
  assert.equal(forwarded.op, 'set')
  assert.equal(forwarded.key, 42)
  assert.equal(forwarded.field, 5)
  assert.deepEqual(forwarded.value, {})
  assert.equal(forwarded.score, '1')
  assert.equal(forwarded.index, '2')
  assert.equal(forwarded.count, '3')
  assert.equal(forwarded.side, 4)
  assert.equal(forwarded.ttlMs, '5')
  assert.deepEqual(forwarded.newKey, [])
  assert.equal(forwarded.dryRun, 'yes')
  assert.equal(forwarded.timeoutMs, '9')

  // 自证 confirm / approved 都不算授权。
  for (const body of [
    { connectionId: 'c_redis', op: 'del', key: 'k', approved: true },
    { connectionId: 'c_redis', op: 'del', key: 'k', confirm: true },
    { connectionId: 'c_redis', op: 'rename', key: 'a', newKey: 'b', confirm: true },
  ]) {
    const before = calls.length
    const response = await send(handler, { method: 'POST', path: '/redis/write', body })
    assert.equal(response.status, 403, body.op)
    assert.equal(response.payload.error.code, 'CONFIRM_REQUIRED', body.op)
    assert.equal(calls.length, before)
  }

  const renameBody = { connectionId: 'c_redis', op: 'rename', key: 'a', newKey: 'b' }
  const ticket = await issueTicket(handler, renameBody, 'redis-write')
  response = await send(handler, {
    method: 'POST',
    path: '/redis/write',
    body: { ...renameBody, ticket },
  })
  assert.equal(response.status, 200)
  assert.equal(calls.at(-1).input.confirm, true)
  assert.equal(calls.at(-1).input.op, 'rename')
  assert.equal(calls.at(-1).input.newKey, 'b')
  const callsAfterExecute = calls.length

  // 票据复用被拒；kind 不匹配被拒。
  response = await send(handler, {
    method: 'POST',
    path: '/redis/write',
    body: { ...renameBody, ticket },
  })
  assert.equal(response.status, 403)
  assert.equal(response.payload.error.code, 'CONFIRM_INVALID')
  assert.equal(calls.length, callsAfterExecute)

  const delBody = { connectionId: 'c_redis', op: 'del', key: 'k' }
  const wrongKind = await issueTicket(handler, delBody, 'redis-command')
  response = await send(handler, {
    method: 'POST',
    path: '/redis/write',
    body: { ...delBody, ticket: wrongKind },
  })
  assert.equal(response.status, 403)
  assert.equal(response.payload.error.code, 'CONFIRM_INVALID')
  assert.equal(calls.length, callsAfterExecute)

  // 大小写不同 / 非字符串 / 其它 op 不拦截，原样交给数据层（数据层只接受小写白名单）。
  for (const op of ['DEL', 'del ', 42, 'copy', 'set']) {
    const body = { connectionId: 'c_redis', op, key: 'k', value: 'v', newKey: 'n' }
    response = await send(handler, { method: 'POST', path: '/redis/write', body })
    assert.equal(response.status, 200, String(op))
    assert.equal(calls.at(-1).input.op, op, String(op))
    assert.equal('confirm' in calls.at(-1).input, false, String(op))
  }
})

test('HTTP：Redis 路由失败信封按错误码映射状态码且保留字段', async () => {
  const failures = {
    redisWrite: { ok: false, error: { code: 'APPROVAL_REQUIRED', message: '写需要确认', hint: '请确认' } },
    redisCommand: { ok: false, error: { code: 'WRITES_DISABLED', message: '连接未开启写操作', hint: '打开写开关' } },
    redisGet: { ok: false, error: { code: 'NOT_FOUND', message: '键不存在', field: 'key' } },
    redisScan: { ok: false, error: { code: 'INVALID_INPUT', message: '参数不合法', field: 'pattern' } },
  }
  const overrides = Object.fromEntries(
    Object.entries(failures).map(([name, failure]) => [name, () => failure]),
  )
  const { handler } = makeHttp({ data: overrides })

  let response = await send(handler, {
    method: 'POST',
    path: '/redis/write',
    body: { connectionId: 'c_redis', op: 'set', key: 'k', value: 'v' },
  })
  assert.equal(response.status, 403)
  assert.deepEqual(response.payload, failures.redisWrite)

  response = await send(handler, {
    method: 'POST',
    path: '/redis/command',
    body: { connectionId: 'c_redis', command: 'SET k v' },
  })
  assert.equal(response.status, 403)
  assert.deepEqual(response.payload, failures.redisCommand)

  response = await send(handler, {
    method: 'POST',
    path: '/redis/value',
    body: { connectionId: 'c_redis', key: 'k' },
  })
  assert.equal(response.status, 404)
  assert.deepEqual(response.payload, failures.redisGet)

  response = await send(handler, { path: '/redis/keys?connectionId=c_redis' })
  assert.equal(response.status, 400)
  assert.deepEqual(response.payload, failures.redisScan)
})

test('HTTP：Redis 确认票据 89,999ms 仍有效、90,000ms 过期，kind 不匹配拒绝', async () => {
  let now = 1_000_000
  const confirmations = createConfirmationStore({ ttlMs: 90_000, now: () => now })
  const { handler, calls } = makeHttp({ confirmations })
  const body = { connectionId: 'c_redis', command: 'FLUSHDB' }

  const first = await issueTicket(handler, body, 'redis-command')
  now += 89_999
  let response = await send(handler, {
    method: 'POST',
    path: '/redis/command',
    body: { ...body, ticket: first },
  })
  assert.equal(response.status, 200)
  assert.equal(calls.at(-1).input.confirm, true)
  assert.equal(calls.length, 1)

  // 已消费：即使未过期也不能再用。
  response = await send(handler, {
    method: 'POST',
    path: '/redis/command',
    body: { ...body, ticket: first },
  })
  assert.equal(response.status, 403)
  assert.equal(response.payload.error.code, 'CONFIRM_INVALID')
  assert.equal(calls.length, 1)

  const second = await issueTicket(handler, body, 'redis-command')
  now += 90_000
  response = await send(handler, {
    method: 'POST',
    path: '/redis/command',
    body: { ...body, ticket: second },
  })
  assert.equal(response.status, 403)
  assert.equal(response.payload.error.code, 'CONFIRM_EXPIRED')
  assert.equal(calls.length, 1)

  // kind 不匹配：redis-command 票据不能拿来执行 del。
  const delBody = { connectionId: 'c_redis', op: 'del', key: 'k' }
  const commandTicket = await issueTicket(handler, delBody, 'redis-command')
  response = await send(handler, {
    method: 'POST',
    path: '/redis/write',
    body: { ...delBody, ticket: commandTicket },
  })
  assert.equal(response.status, 403)
  assert.equal(response.payload.error.code, 'CONFIRM_INVALID')
  assert.equal(calls.length, 1)
})

// ---------------------------------------------------------------------------
// tools.ts：Redis 工具
// ---------------------------------------------------------------------------

test('工具 schema：Redis 三工具的必填、长度与数值边界，且不接受 approved / confirm 字段', () => {
  const { byName } = toolHarness()
  const params = name => byName(name).parameters

  const scan = params('db_redis_scan')
  assert.equal(scan.additionalProperties, false)
  assert.deepEqual(scan.required, ['id'])
  assert.deepEqual(Object.keys(scan.properties).sort(), ['count', 'cursor', 'database', 'id', 'pattern'])
  assert.equal(scan.properties.id.type, 'string')
  assert.equal(scan.properties.id.minLength, 1)
  assert.equal(scan.properties.id.maxLength, 64)
  assert.equal(scan.properties.database.maxLength, 32)
  assert.equal(scan.properties.pattern.maxLength, 512)
  assert.equal(scan.properties.cursor.maxLength, 32)
  assert.equal(scan.properties.count.type, 'integer')
  assert.equal(scan.properties.count.minimum, 1)
  assert.equal(scan.properties.count.maximum, LIMITS.redisScanMaxKeys)

  const get = params('db_redis_get')
  assert.equal(get.additionalProperties, false)
  assert.deepEqual(get.required, ['id', 'key'])
  assert.deepEqual(Object.keys(get.properties).sort(), ['count', 'cursor', 'database', 'id', 'key'])
  assert.equal(get.properties.key.type, 'string')
  assert.equal(get.properties.key.minLength, 1)
  assert.equal(get.properties.key.maxLength, 1024)
  assert.equal(get.properties.database.maxLength, 32)
  assert.equal(get.properties.cursor.maxLength, 32)
  assert.equal(get.properties.count.minimum, 1)
  assert.equal(get.properties.count.maximum, LIMITS.redisValueMaxItems)

  const command = params('db_redis_command')
  assert.equal(command.additionalProperties, false)
  assert.deepEqual(command.required, ['id', 'command'])
  assert.deepEqual(Object.keys(command.properties).sort(), ['command', 'database', 'id'])
  assert.equal(command.properties.command.type, 'string')
  assert.equal(command.properties.command.minLength, 1)
  assert.equal(command.properties.command.maxLength, 10000)
  assert.equal(command.properties.database.maxLength, 32)
  assert.equal(command.properties.id.maxLength, 64)

  for (const name of ['db_redis_scan', 'db_redis_get', 'db_redis_command']) {
    assert.equal('approved' in params(name).properties, false, name)
    assert.equal('confirm' in params(name).properties, false, name)
  }
})

test('工具：db_redis_scan / get 的 count 夹取边界、key 不 trim、未知字段不透传', async () => {
  const { calls, byName } = toolHarness()
  const scan = byName('db_redis_scan')
  const get = byName('db_redis_get')

  for (const [count, expected] of [
    [1, 1],
    [500, 500],
    [500.9, 500],
    [-1, 1],
    [Number.POSITIVE_INFINITY, undefined],
    [Number.NaN, undefined],
  ]) {
    await scan.execute({ id: 'c1', count })
    assert.equal(calls.at(-1).name, 'redisScan')
    assert.equal(calls.at(-1).input.count, expected, String(count))
  }
  await scan.execute({ id: 'c1', database: '3', pattern: 'u*', cursor: '9', extra: 'ignored', ticket: 'ignored' })
  assert.deepEqual(calls.at(-1).input, {
    connectionId: 'c1',
    database: '3',
    pattern: 'u*',
    cursor: '9',
    count: undefined,
  })
  // scan / get 未传 exec 时不附加 signal 字段；未知参数不透传。
  assert.equal('signal' in calls.at(-1).input, false)
  assert.equal('extra' in calls.at(-1).input, false)
  assert.equal('ticket' in calls.at(-1).input, false)

  for (const [count, expected] of [
    [1, 1],
    [200, 200],
    [-5, 1],
    [0.4, 1],
    [Number.POSITIVE_INFINITY, undefined],
    [Number.NaN, undefined],
  ]) {
    await get.execute({ id: 'c1', key: 'k', count })
    assert.equal(calls.at(-1).name, 'redisGet')
    assert.equal(calls.at(-1).input.count, expected, String(count))
  }
  await get.execute({ id: 'c1', key: '  user:1  ', extra: 'ignored', approved: false })
  assert.deepEqual(calls.at(-1).input, {
    connectionId: 'c1',
    database: undefined,
    key: '  user:1  ',
    cursor: undefined,
    count: undefined,
  })
  assert.equal('extra' in calls.at(-1).input, false)
  assert.equal('approved' in calls.at(-1).input, false)
})

test('工具：db_redis_command 固定 approved 语义、忽略 confirm、signal 透传', async () => {
  const { calls, byName } = toolHarness()
  const command = byName('db_redis_command')
  const signal = new AbortController().signal

  await command.execute(
    { id: 'c1', command: 'FLUSHALL', approved: false, confirm: false },
    { signal },
  )
  assert.equal(calls.at(-1).name, 'redisCommand')
  let input = calls.at(-1).input
  assert.equal(input.connectionId, 'c1')
  assert.equal(input.command, 'FLUSHALL')
  assert.equal(input.approved, true, '工具通道始终置 approved=true，真实授权由 tools/pre-execute 完成')
  assert.equal('confirm' in input, false)
  assert.equal(input.signal, signal)
  assert.equal(input.database, undefined)

  await command.execute({ id: 'c1', command: '  GET k  ', approved: 'no' })
  input = calls.at(-1).input
  assert.equal(input.command, '  GET k  ', 'command 原样交给数据层 trim / 解析')
  assert.equal(input.approved, true)
  assert.equal(input.signal, undefined, '未传 exec 时 signal 字段为 undefined')

  // 超过 10000 字符的 command 在工具层不截断，由数据层校验报错。
  const long = `GET ${'k'.repeat(9996)}x`
  await command.execute({ id: 'c1', command: long })
  assert.equal(calls.at(-1).input.command, long)
})
