/**
 * NoSQL 收口回归（审计 D 系列）：
 *
 * - P1-7：Redis 命令台 SELECT 不再污染共享客户端（连接态命令 + 缓存客户端库号校正）；
 * - P2-21：多键 DEL/UNLINK、RENAME、*STORE、LTRIM/ZREMRANGEBY*、LPOP k N、XTRIM 判 dangerous；
 * - P2-19/D-4：Mongo 单文档写需要审批，空 / 缺省 filter 直接拒绝，写 filter 拒绝 $where/$function；
 * - P2-20：Mongo 省略 database 不再落到 admin（连接默认库 → 报错）；
 * - P2-22/D-6：Redis 写超时 / 取消的文案说明「命令可能已在服务端执行」，写路径接 signal；
 * - P2-26/D-10：结构化 SET 遇到非 string 键返回 CONFLICT；set 的 ttlMs 生成 PX；
 * - D-13：结构化写不再 trim 值（空串 / 首尾空白原样写入）；
 * - D-14：ioredis autoResendUnfulfilledCommands 显式关闭。
 *
 * 本机没有真实 Redis / MongoDB：分类与拒绝逻辑是纯函数；驱动路径用假驱动 / 假适配器，
 * 相关结论标注「未实测」。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildRedisWriteCommand,
  classifyRedisCommand,
  isConnectionStateCommand,
  parseCommandLine,
} from '../src/host/redis/commands.ts'
import { readMongoWriteOperation } from '../src/host/data-nosql.ts'
import { createDataService } from '../src/host/data.ts'
import { createRedisAdapter } from '../src/host/drivers/redis.ts'
import { createMongoAdapter } from '../src/host/drivers/mongodb.ts'
import { DbError } from '../src/host/errors.ts'

/** 断言抛出的错误码（同时返回错误对象）。 */
function throwsCode(fn, code) {
  let caught
  assert.throws(fn, error => {
    caught = error
    return error instanceof DbError && error.code === code
  })
  return caught
}

/** 构造连接记录。 */
function record(id, type, extra = {}) {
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

// ---------------------------------------------------------------------------
// P2-21：Redis 命令分类（命令 → read / write / dangerous）
// ---------------------------------------------------------------------------

test('Redis 分类：单键 DEL/UNLINK 是 write，多键是 dangerous', () => {
  assert.equal(classifyRedisCommand(['DEL', 'k']), 'write')
  assert.equal(classifyRedisCommand(['UNLINK', 'k']), 'write')
  assert.equal(classifyRedisCommand(['DEL', 'k1', 'k2']), 'dangerous')
  assert.equal(classifyRedisCommand(['UNLINK', 'k1', 'k2', 'k3']), 'dangerous')
  // 大小写不敏感。
  assert.equal(classifyRedisCommand(['del', 'a', 'b']), 'dangerous')
})

test('Redis 分类：RENAME 覆盖目标判 dangerous，RENAMENX 保持 write', () => {
  assert.equal(classifyRedisCommand(['RENAME', 'src', 'dest']), 'dangerous')
  assert.equal(classifyRedisCommand(['RENAMENX', 'src', 'dest']), 'write')
})

test('Redis 分类：*STORE 系列整体替换目标键，判 dangerous', () => {
  for (const command of ['SINTERSTORE', 'SUNIONSTORE', 'SDIFFSTORE', 'ZUNIONSTORE', 'ZINTERSTORE', 'ZDIFFSTORE']) {
    assert.equal(classifyRedisCommand([command, 'dest', 'a', 'b']), 'dangerous', command)
  }
})

test('Redis 分类：范围清理命令判 dangerous，普通单成员写保持 write', () => {
  for (const tokens of [
    ['LTRIM', 'k', '0', '0'],
    ['XTRIM', 'k', 'MAXLEN', '0'],
    ['ZREMRANGEBYRANK', 'k', '0', '-1'],
    ['ZREMRANGEBYSCORE', 'k', '-inf', '+inf'],
    ['ZREMRANGEBYLEX', 'k', '-', '+'],
    ['LPOP', 'k', '100000'],
    ['RPOP', 'k', '2'],
  ]) {
    assert.equal(classifyRedisCommand(tokens), 'dangerous', tokens.join(' '))
  }
  // 不带 count 的单元素弹出保持 write（破坏面只有一个元素）。
  assert.equal(classifyRedisCommand(['LPOP', 'k']), 'write')
  assert.equal(classifyRedisCommand(['RPOP', 'k']), 'write')
  // 普通写仍是 write：需要写开关但不弹审批。
  for (const tokens of [
    ['SET', 'k', 'v'],
    ['HSET', 'k', 'f', 'v'],
    ['LREM', 'k', '1', 'v'],
    ['SREM', 'k', 'm'],
    ['ZREM', 'k', 'm'],
    ['PEXPIRE', 'k', '1000'],
    ['COPY', 'a', 'b'],
    ['GETDEL', 'k'],
  ]) {
    assert.equal(classifyRedisCommand(tokens), 'write', tokens.join(' '))
  }
})

test('Redis 分类：读白名单与 SORT STORE 升级语义不变', () => {
  for (const command of ['GET', 'MGET', 'KEYS', 'SCAN', 'TYPE', 'TTL', 'HGETALL', 'LRANGE', 'ZRANGE', 'DBSIZE']) {
    assert.equal(classifyRedisCommand([command, 'k'].slice(0, command === 'MGET' || command === 'DBSIZE' ? 1 : 2)), 'read', command)
  }
  assert.equal(classifyRedisCommand(['SORT', 'k']), 'read')
  assert.equal(classifyRedisCommand(['SORT', 'k', 'STORE', 'dest']), 'dangerous')
  // 未知命令 fail-closed 到 write（不落 read）。
  assert.equal(classifyRedisCommand(['XADD', 'stream', '*', 'f', 'v']), 'write')
})

// ---------------------------------------------------------------------------
// P1-7：SELECT 是连接态命令 + 缓存客户端库号校正
// ---------------------------------------------------------------------------

test('Redis：SELECT 被标记为连接态命令，执行后丢弃共享客户端', async () => {
  assert.equal(classifyRedisCommand(['SELECT', '3']), 'dangerous')
  assert.equal(isConnectionStateCommand(['SELECT', '3']), true)
  assert.equal(isConnectionStateCommand(['GET', 'k']), false)

  const fake = fakeRedisModule()
  const adapter = createRedisAdapter(record('r1', 'redis', { host: '127.0.0.1', port: 6379, database: '0' }), {
    loadRedis: async () => fake.module,
  })
  try {
    const result = await adapter.keyspace.command({ tokens: ['SELECT', '3'], timeoutMs: 1000 })
    assert.equal(result.reply, 'OK')
    assert.equal(fake.instances.length, 1)
    assert.equal(fake.instances[0].disconnects >= 1, true, 'SELECT 执行后必须断开该客户端')
    // 之后按库 0 的 scan 会重新建客户端，而不是复用停在库 3 的那条。
    await adapter.keyspace.scan({ database: '0', pattern: '*', cursor: '0', count: 10 })
    assert.equal(fake.instances.length, 2)
    assert.equal(fake.instances[1].options.db, 0)
  } finally {
    await adapter.close()
  }
})

test('Redis：缓存客户端停在别的库时校正回请求的库（防御 SELECT 类污染）', async () => {
  const fake = fakeRedisModule({ initialSelect: 3 })
  const adapter = createRedisAdapter(record('r1', 'redis', { host: '127.0.0.1', port: 6379, database: '0' }), {
    loadRedis: async () => fake.module,
  })
  try {
    await adapter.keyspace.scan({ database: '0', pattern: '*', cursor: '0', count: 10 })
    const client = fake.instances[0]
    assert.deepEqual(client.calls.filter(item => item[0] === 'SELECT'), [['SELECT', '0']])
    assert.equal(client.condition.select, 0)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// P2-22 / D-6：Redis 写超时 / 取消的「结果未知」语义
// ---------------------------------------------------------------------------

test('Redis：写超时的文案说明命令可能已执行，读超时保持普通文案', async () => {
  const hanging = fakeRedisModule({ call: () => new Promise(() => {}) })
  const adapter = createRedisAdapter(record('r1', 'redis', { host: '127.0.0.1', port: 6379, database: '0' }), {
    loadRedis: async () => hanging.module,
  })
  try {
    const write = await rejectsAsync(() => adapter.keyspace.write({ op: 'del', key: 'k', timeoutMs: 10 }))
    assert.equal(write.code, 'TIMEOUT')
    assert.match(write.message, /可能已在服务端执行/)
    assert.match(write.hint ?? '', /EXISTS/)

    const read = await rejectsAsync(() => adapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 10 }))
    assert.equal(read.code, 'TIMEOUT')
    assert.doesNotMatch(read.message, /可能已在服务端执行/)

    // 高危命令超时同样说明可能已执行。
    const dangerous = await rejectsAsync(() => adapter.keyspace.command({ tokens: ['FLUSHDB'], timeoutMs: 10 }))
    assert.equal(dangerous.code, 'TIMEOUT')
    assert.match(dangerous.message, /可能已在服务端执行/)
  } finally {
    await adapter.close()
  }
})

test('Redis：写路径接取消信号，取消后不静默当作成功', async () => {
  const hanging = fakeRedisModule({ call: () => new Promise(() => {}) })
  const adapter = createRedisAdapter(record('r1', 'redis', { host: '127.0.0.1', port: 6379, database: '0' }), {
    loadRedis: async () => hanging.module,
  })
  try {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 10)
    const failure = await rejectsAsync(() => adapter.keyspace.write({
      op: 'del',
      key: 'k',
      timeoutMs: 5000,
      signal: controller.signal,
    }))
    assert.equal(failure.code, 'CANCELLED')
    assert.match(failure.message, /可能已在服务端执行/)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// P2-26 / D-10 / D-13：结构化 SET 的类型检查、ttlMs、值不 trim
// ---------------------------------------------------------------------------

test('Redis：结构化 SET 遇到 hash/list/zset 键返回 CONFLICT 且不下发 SET', async () => {
  const fake = fakeRedisModule({ types: { 'hash:1': 'hash', 'list:1': 'list', 'zset:1': 'zset', 'str:1': 'string' } })
  const adapter = createRedisAdapter(record('r1', 'redis', { host: '127.0.0.1', port: 6379, database: '0' }), {
    loadRedis: async () => fake.module,
  })
  try {
    for (const key of ['hash:1', 'list:1', 'zset:1']) {
      const failure = await rejectsAsync(() => adapter.keyspace.write({ op: 'set', key, value: 'v', timeoutMs: 1000 }))
      assert.equal(failure.code, 'CONFLICT', key)
      assert.match(failure.message, new RegExp(key))
      assert.match(failure.message, /覆盖/)
    }
    assert.equal(fake.instances[0].calls.some(tokens => tokens[0] === 'SET'), false, '被拒的 SET 不应下发')

    // 已存在的 string 键与不存在的键都允许 SET。
    const overwriteString = await adapter.keyspace.write({ op: 'set', key: 'str:1', value: 'v', timeoutMs: 1000 })
    assert.equal(overwriteString.affected, 0)
    await adapter.keyspace.write({ op: 'set', key: 'new:1', value: 'v', timeoutMs: 1000 })
    const sets = fake.instances[0].calls.filter(tokens => tokens[0] === 'SET')
    assert.deepEqual(sets, [['SET', 'str:1', 'v'], ['SET', 'new:1', 'v']])
  } finally {
    await adapter.close()
  }
})

test('Redis：buildRedisWriteCommand 不 trim 值、允许空串，set 的 ttlMs 生成 PX', () => {
  assert.deepEqual(buildRedisWriteCommand({ op: 'set', key: 'k', value: '' }), ['SET', 'k', ''])
  assert.deepEqual(buildRedisWriteCommand({ op: 'set', key: 'k', value: '  padded  ' }), ['SET', 'k', '  padded  '])
  assert.deepEqual(buildRedisWriteCommand({ op: 'set', key: 'k', value: 'a\nb' }), ['SET', 'k', 'a\nb'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'set', key: 'k', value: 'v', ttlMs: 1000 }), ['SET', 'k', 'v', 'PX', '1000'])
  assert.deepEqual(buildRedisWriteCommand({ op: 'hashSet', key: 'h', field: 'f', value: '' }), ['HSET', 'h', 'f', ''])
  assert.deepEqual(buildRedisWriteCommand({ op: 'setAdd', key: 's', value: ' ' }), ['SADD', 's', ' '])
  // 值缺失仍然报错；key 缺失同理。
  throwsCode(() => buildRedisWriteCommand({ op: 'set', key: 'k' }), 'INVALID_INPUT')
  throwsCode(() => buildRedisWriteCommand({ op: 'set', key: '', value: 'v' }), 'INVALID_INPUT')
})

test('Redis：数据层结构化写透传未 trim 的值与取消信号', async () => {
  const harness = dataHarness([record('r1', 'redis', { host: '127.0.0.1', port: 6379, database: '0' })])
  const keyspace = harness.keyspaceFor('r1')
  harness.adapters.get('r1').keyspace = {
    async scan() { return { keys: [], cursor: '0', scanned: 0, finished: true } },
    async get() { throw new Error('未使用') },
    async command() { throw new Error('未使用') },
    async write(options) {
      keyspace.push(options)
      return { affected: 1 }
    },
  }
  const data = createDataService(harness.context)

  const empty = await data.redisWrite({ connectionId: 'r1', op: 'set', key: 'k', value: '' })
  assert.equal(empty.ok, true)
  assert.equal(keyspace[0].value, '')

  const padded = await data.redisWrite({ connectionId: 'r1', op: 'set', key: 'k', value: '  padded  ' })
  assert.equal(padded.ok, true)
  assert.equal(keyspace[1].value, '  padded  ')

  const controller = new AbortController()
  // 删除键是不可逆操作：数据层要求审批（工具传 approved / HTTP 层票据通过后传 confirm）。
  const unconfirmed = await data.redisWrite({ connectionId: 'r1', op: 'del', key: 'k', signal: controller.signal })
  assert.equal(unconfirmed.ok, false)
  assert.equal(unconfirmed.error.code, 'APPROVAL_REQUIRED')

  const signaled = await data.redisWrite({
    connectionId: 'r1',
    op: 'del',
    key: 'k',
    confirm: true,
    signal: controller.signal,
  })
  assert.equal(signaled.ok, true)
  assert.equal(keyspace[2].signal, controller.signal, '写路径必须把 signal 透传给适配器')
})

// ---------------------------------------------------------------------------
// D-14：ioredis 不重发未完成的命令
// ---------------------------------------------------------------------------

test('Redis：客户端显式关闭 autoResendUnfulfilledCommands', async () => {
  const fake = fakeRedisModule()
  const adapter = createRedisAdapter(record('r1', 'redis', { host: '127.0.0.1', port: 6379, database: '0' }), {
    loadRedis: async () => fake.module,
  })
  try {
    await adapter.test()
    assert.equal(fake.instances[0].options.autoResendUnfulfilledCommands, false)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// P2-19 / D-4 / D-12：Mongo 写操作参数校验
// ---------------------------------------------------------------------------

test('Mongo 写参数：filter 缺省或 {} 一律拒绝（含单文档写）', () => {
  for (const op of ['updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany']) {
    const patch = op === 'replaceOne' || op === 'updateOne' || op === 'updateMany'
      ? (op === 'replaceOne' ? { document: { a: 1 } } : { update: { $set: { a: 1 } } })
      : {}
    throwsCode(() => readMongoWriteOperation({ op, collection: 'users', ...patch }), 'INVALID_INPUT')
    throwsCode(() => readMongoWriteOperation({ op, collection: 'users', filter: {}, ...patch }), 'INVALID_INPUT')
    // 有显式条件就通过。
    const accepted = readMongoWriteOperation({ op, collection: 'users', filter: { _id: 'u1' }, ...patch })
    assert.equal(accepted.op, op)
    assert.deepEqual(accepted.filter, { _id: 'u1' })
  }
  // 插入类不需要 filter。
  assert.equal(readMongoWriteOperation({ op: 'insertOne', collection: 'users', document: { a: 1 } }).op, 'insertOne')
  assert.equal(readMongoWriteOperation({ op: 'insertMany', collection: 'users', documents: [{ a: 1 }] }).op, 'insertMany')
})

test('Mongo 写参数：filter / update / document 里的 $where、$function 判 INVALID_INPUT', () => {
  throwsCode(() => readMongoWriteOperation({
    op: 'deleteMany',
    collection: 'users',
    filter: { $where: 'this.admin' },
  }), 'INVALID_INPUT')
  throwsCode(() => readMongoWriteOperation({
    op: 'deleteOne',
    collection: 'users',
    filter: { $and: [{ active: false }, { $where: 'sleep(1000)' }] },
  }), 'INVALID_INPUT')
  throwsCode(() => readMongoWriteOperation({
    op: 'updateOne',
    collection: 'users',
    filter: { _id: 'u1' },
    update: [{ $set: { x: { $function: { body: 'return 1', args: [], lang: 'js' } } } }],
  }), 'INVALID_INPUT')
  throwsCode(() => readMongoWriteOperation({
    op: 'insertOne',
    collection: 'users',
    document: { nested: { $where: 'this.x' } },
  }), 'INVALID_INPUT')
  // 普通 $set / $inc 等不受影响。
  const ok = readMongoWriteOperation({
    op: 'updateMany',
    collection: 'users',
    filter: { status: 'inactive' },
    update: { $set: { status: 'archived' }, $inc: { version: 1 } },
  })
  assert.deepEqual(ok.update, { $set: { status: 'archived' }, $inc: { version: 1 } })
})

test('Mongo 写服务：单文档写同样需要危险操作确认', async () => {
  const harness = dataHarness([record('m1', 'mongodb', { database: 'app' })])
  const calls = []
  harness.adapters.get('m1').mongo = {
    async find() { throw new Error('未使用') },
    async aggregate() { throw new Error('未使用') },
    async count() { return 0 },
    async distinct() { return [] },
    async write(options) {
      calls.push(options)
      return { matched: 1, modified: 1, inserted: 0, deleted: 1 }
    },
  }
  const data = createDataService(harness.context)

  for (const [op, patch] of [
    ['deleteOne', {}],
    ['updateOne', { update: { $set: { a: 1 } } }],
    ['replaceOne', { document: { a: 1 } }],
    ['deleteMany', {}],
    ['updateMany', { update: { $set: { a: 1 } } }],
  ]) {
    const denied = await data.mongoWrite({
      connectionId: 'm1',
      operation: { op, collection: 'users', filter: { _id: 'u1' }, ...patch },
    })
    assert.equal(denied.ok, false, op)
    assert.equal(denied.error.code, 'APPROVAL_REQUIRED', op)
    assert.match(denied.error.message, new RegExp(`users`), op)
  }
  assert.equal(calls.length, 0, '未确认的写不应调用驱动')

  const approved = await data.mongoWrite({
    connectionId: 'm1',
    operation: { op: 'deleteOne', collection: 'users', filter: { _id: 'u1' } },
    confirm: true,
  })
  assert.equal(approved.ok, true)
  assert.equal(approved.deleted, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].database, 'app')

  // insertOne 不需要确认。
  const inserted = await data.mongoWrite({
    connectionId: 'm1',
    operation: { op: 'insertOne', collection: 'users', document: { _id: 'u2' } },
  })
  assert.equal(inserted.ok, true)
  assert.equal(calls.length, 2)
})

// ---------------------------------------------------------------------------
// P2-20 / D-3：Mongo 省略 database 不再落到 admin
// ---------------------------------------------------------------------------

test('Mongo 目标库：请求值 > 连接配置 / 连接串 > 报错（不再默认 admin）', async () => {
  const harness = dataHarness([
    record('cfg', 'mongodb', { database: 'app' }),
    record('url', 'mongodb', { url: 'mongodb://127.0.0.1:27017/urldb?tls=false' }),
    record('none', 'mongodb', { host: '127.0.0.1', port: 27017 }),
  ])
  const seen = []
  for (const id of ['cfg', 'url', 'none']) {
    harness.adapters.get(id).mongo = {
      async find() { throw new Error('未使用') },
      async aggregate() { throw new Error('未使用') },
      async count() { return 0 },
      async distinct() { return [] },
      async write(options) {
        seen.push([id, options.database])
        return { matched: 0, modified: 0, inserted: 0, deleted: 0 }
      },
    }
  }
  const data = createDataService(harness.context)
  const write = (connectionId, extra = {}) => data.mongoWrite({
    connectionId,
    operation: { op: 'deleteMany', collection: 'users', filter: { _id: 'u1' } },
    confirm: true,
    ...extra,
  })

  assert.equal((await write('cfg')).ok, true)
  assert.equal((await write('url')).ok, true)
  assert.deepEqual(seen, [['cfg', 'app'], ['url', 'urldb']])

  const missing = await write('none')
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'INVALID_INPUT')
  assert.match(missing.error.message, /没有默认数据库/)
  // 显式 database 覆盖默认库。
  assert.equal((await write('none', { database: 'explicit' })).ok, true)
  assert.deepEqual(seen.at(-1), ['none', 'explicit'])

  // 读路径与写路径一致：省略 database 且没有默认库时同样报错。
  const query = await data.mongoQuery({ connectionId: 'none', operation: { op: 'find', collection: 'users' } })
  assert.equal(query.ok, false)
  assert.equal(query.error.code, 'INVALID_INPUT')

  // 适配器层兜底：没有默认库时 resolveCollection 报错，不会静默用 admin。
  const fake = fakeMongoModule()
  const adapter = createMongoAdapter(record('none', 'mongodb', { host: '127.0.0.1', port: 27017 }), {
    loadMongo: async () => fake.module,
  })
  try {
    await rejectsAsync(() => adapter.mongo.find({ database: undefined, collection: 'users', maxRows: 10, timeoutMs: 1000 }))
    const result = await adapter.mongo.find({ database: 'app', collection: 'users', maxRows: 10, timeoutMs: 1000 })
    assert.equal(result.rowCount, 1)
    assert.deepEqual(fake.databases, ['app'])
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// 假驱动与假适配器
// ---------------------------------------------------------------------------

/** 造一个假 ioredis 模块；记录实例、构造选项与命令调用。 */
function fakeRedisModule(options = {}) {
  const instances = []
  class FakeRedis {
    constructor(arg, constructorOptions) {
      this.arg = arg
      this.options = typeof arg === 'object' && arg !== null ? arg : constructorOptions
      this.status = 'wait'
      this.calls = []
      this.disconnects = 0
      this.types = options.types ?? {}
      this.condition = options.initialSelect === undefined ? undefined : { select: options.initialSelect }
      instances.push(this)
    }

    on() {
      return this
    }

    async connect() {
      this.status = 'ready'
      if (options.connect !== undefined) await options.connect(this)
    }

    async select(index) {
      this.calls.push(['SELECT', String(index)])
      this.condition = { ...(this.condition ?? {}), select: Number(index) }
      return 'OK'
    }

    async call(...tokens) {
      this.calls.push(tokens)
      if (options.call !== undefined) return await options.call(this, tokens)
      const name = String(tokens[0]).toUpperCase()
      if (name === 'TYPE') return this.types[tokens[1]] ?? 'none'
      if (name === 'SET') return 'OK'
      if (name === 'DEL') return 1
      if (name === 'SELECT') {
        this.condition = { ...(this.condition ?? {}), select: Number(tokens[1]) }
        return 'OK'
      }
      return null
    }

    async type(key) {
      this.calls.push(['TYPE', key])
      return this.types[key] ?? 'none'
    }

    async scan() {
      this.calls.push(['SCAN'])
      // 空页：适配器会直接返回，不再取 TYPE / PTTL。
      return ['0', []]
    }

    async ping() {
      return 'PONG'
    }

    async info() {
      return 'redis_version:7.2.0\r\n'
    }

    disconnect() {
      this.disconnects += 1
      this.status = 'end'
    }
  }
  return { module: { default: FakeRedis }, instances }
}

/** 造一个假 mongodb 模块。 */
function fakeMongoModule() {
  const databases = []
  class FakeMongoClient {
    constructor(uri) {
      this.uri = uri
    }

    async connect() {}

    async close() {}

    db(name) {
      databases.push(name)
      return {
        collection: () => ({
          find() {
            return {
              async toArray() {
                return [{ _id: '1', database: name }]
              },
              async close() {},
            }
          },
        }),
      }
    }
  }
  return {
    module: {
      MongoClient: FakeMongoClient,
      BSON: { EJSON: { serialize: value => value, deserialize: value => value } },
    },
    databases,
  }
}

/** 数据服务门面 + 假适配器（与 data-fixes 测试同样的注入方式）。 */
function dataHarness(records) {
  const adapters = new Map()
  const keyspace = new Map()
  const history = []
  for (const item of records) {
    adapters.set(item.id, {
      type: item.type,
      async test() { return { serverVersion: 'x', latencyMs: 1 } },
      async listDatabases() { return [] },
      async listSchemas() { return [] },
      async listTables() { return [] },
      async describe() { return { columns: [], indexes: [], foreignKeys: [] } },
      async runStatements() { return [] },
      async close() {},
      mongo: {
        async find() { throw new Error('未使用') },
        async aggregate() { throw new Error('未使用') },
        async count() { return 0 },
        async distinct() { return [] },
        async write() { throw new Error('未使用') },
      },
    })
    keyspace.set(item.id, [])
  }
  const context = {
    connections: {
      requireRecord(id) {
        const found = records.find(item => item.id === id)
        if (found === undefined) throw new DbError('NOT_FOUND', `找不到连接 ${String(id)}`)
        return found
      },
    },
    pool: {
      async run(connection, task) {
        const adapter = adapters.get(connection.id)
        if (adapter === undefined) throw new Error(`缺少假适配器：${connection.id}`)
        return await task(adapter)
      },
    },
    history: { add: async entry => { history.push(entry) } },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  }
  return { adapters, keyspace, history, context, keyspaceFor: id => keyspace.get(id) }
}

/** 等待一个异步操作失败并返回错误对象。 */
async function rejectsAsync(fn) {
  try {
    await fn()
  } catch (error) {
    return error
  }
  assert.fail('预期操作失败，但它成功了')
}

// 保持 parseCommandLine 在回归里被覆盖：分类与执行必须用同一份 token。
test('Redis：分类使用与执行相同的 token（多键 DEL 的解析结果）', () => {
  assert.deepEqual(parseCommandLine('DEL k1 k2 k3'), ['DEL', 'k1', 'k2', 'k3'])
  assert.equal(classifyRedisCommand(parseCommandLine('DEL k1 k2 k3')), 'dangerous')
})
