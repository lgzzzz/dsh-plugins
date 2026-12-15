/**
 * 覆盖率补强：MongoDB / Redis 驱动（无真实服务，假驱动注入，结论「未实测」）、
 * SQLite 驱动（真实 node:sqlite + 临时目录）、sqlite-create 与 sqlite-worker。
 *
 * 关注低覆盖分支而不是重复已有回归：
 * - mongodb.ts：URI / TLS 参数拼装、驱动加载失败与重试、游标分页与中止、
 *   BSON → 表格的列并集、写操作计数回落、错误分类、关闭语义；
 * - redis.ts：URL 库号解析与切库、连接参数、错误根因还原、SCAN / 各类型取值、
 *   命令通道（call / sendCommand）、库缓存 LRU、关闭与库号校正；
 * - sqlite.ts / sqlite-worker.mjs：缺失文件、关闭后调用、真实 schema 的 describe、
 *   只读连接、锁等待取消、worker 异常载荷、原始 worker 协议；
 * - sqlite-create.ts：路径 / 确认校验、敏感目录与符号链接绕过、非 EEXIST 的 IO 错误。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { createMongoAdapter } from '../src/host/drivers/mongodb.ts'
import { createRedisAdapter } from '../src/host/drivers/redis.ts'
import { createSqliteAdapter } from '../src/host/drivers/sqlite.ts'
import { createSqliteFile } from '../src/host/sqlite-create.ts'
import { DbError } from '../src/host/errors.ts'

/** 连接记录工厂。 */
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

/** 临时目录（结束后显式清理）。 */
function tempDir(prefix = 'dsh-cov-nosql-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** 等待调用失败并返回错误对象。 */
async function rejectsAsync(fn) {
  try {
    await fn()
  } catch (error) {
    return error
  }
  assert.fail('预期调用失败，但它成功了')
}

/** 等待调用失败并断言是 DbError + 指定错误码。 */
async function rejectsCode(fn, code) {
  const error = await rejectsAsync(fn)
  assert.ok(error instanceof DbError, `预期 DbError，实际是 ${error?.constructor?.name ?? typeof error}`)
  assert.equal(error.code, code, `错误码不匹配：${String(error?.message)}`)
  return error
}

/** 数字时钟：每次调用自增，便于断言 durationMs / latencyMs。 */
function steppingClock(start = 1000) {
  let value = start
  return (step = 5) => {
    value += step
    return value
  }
}

// ---------------------------------------------------------------------------
// MongoDB：假驱动注入
// ---------------------------------------------------------------------------

/**
 * 造一个假的 mongodb 模块。
 *
 * `options.collection(ctx)` 返回集合 API；`options.listCollections(ctx)` 返回游标；
 * `options.admin` / `options.command` / `options.listDatabases` 覆盖元数据入口。
 */
function fakeMongoModule(options = {}) {
  const instances = []
  const dbNames = []
  const ejsonLog = { serialize: [], deserialize: [] }
  const ejson = options.ejson ?? {
    serialize(value, serializeOptions) {
      ejsonLog.serialize.push({ value, options: serializeOptions })
      return value
    },
    deserialize(value) {
      ejsonLog.deserialize.push(value)
      return value
    },
  }
  class FakeMongoClient {
    constructor(uri, clientOptions) {
      this.uri = uri
      this.options = clientOptions
      this.closedCount = 0
      instances.push(this)
    }

    async connect() {
      if (options.connect !== undefined) await options.connect(this)
    }

    async close() {
      this.closedCount += 1
      if (options.close !== undefined) await options.close(this)
    }

    db(name) {
      dbNames.push(name)
      return {
        command: async command => {
          if (options.command !== undefined) return await options.command(command, this)
          return command.ping === 1 ? { ok: 1 } : { version: '7.0.0' }
        },
        listCollections: (filter, listOptions) => {
          if (options.listCollections !== undefined) {
            const result = options.listCollections({ db: name, filter, options: listOptions, client: this })
            if (result !== undefined) return result
          }
          return { toArray: async () => [] }
        },
        collection: collectionName => {
          if (options.collection !== undefined) {
            const result = options.collection({ db: name, collection: collectionName, client: this })
            if (result !== undefined) return result
          }
          throw new Error(`未预期的 collection 调用：${name}.${collectionName}`)
        },
        admin: () => ({
          command: async command => {
            if (options.command !== undefined) return await options.command(command, this)
            return command.ping === 1 ? { ok: 1 } : { version: '7.0.0' }
          },
          listDatabases: async adminOptions => {
            if (options.listDatabases !== undefined) return await options.listDatabases(adminOptions, this)
            return { databases: [{ name: 'admin' }] }
          },
        }),
      }
    }
  }
  const module = options.module ?? { MongoClient: FakeMongoClient, EJSON: ejson }
  return { module, instances, dbNames, ejsonLog }
}

/** 一个会记录关闭次数的游标。 */
function mongoCursor(docs, hooks = {}) {
  const cursor = {
    closeCalls: 0,
    async toArray() {
      if (hooks.toArray !== undefined) return await hooks.toArray()
      return docs
    },
    async close() {
      cursor.closeCalls += 1
      if (hooks.close !== undefined) await hooks.close()
    },
  }
  return cursor
}

// ---------------------------------------------------------------------------
// MongoDB：URI / TLS 参数
// ---------------------------------------------------------------------------

test('MongoDB（假驱动，未实测）：连接串按 host / 认证库拼接，sslMode 覆盖 TLS 参数', async () => {
  // 空主机且没有 URL：直接报输入错误，不尝试加载驱动。
  const empty = createMongoAdapter(record('m0', 'mongodb', { host: '', url: undefined }), {
    loadMongo: async () => fakeMongoModule().module,
  })
  const emptyFailure = await rejectsCode(() => empty.listDatabases(), 'INVALID_INPUT')
  assert.match(emptyFailure.message, /请填写主机名/)
  assert.equal(emptyFailure.field, 'host')
  await empty.close()

  // 用户名 / 密码做 URL 编码；默认库作为 authSource；端口 0 回落到 27017。
  const built = fakeMongoModule()
  const builtAdapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    port: 0,
    username: 'user',
    password: 'p@ss',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => built.module })
  await builtAdapter.listDatabases()
  assert.equal(
    built.instances[0].uri,
    'mongodb://user:p%40ss@127.0.0.1:27017/?authSource=app&tls=false',
  )
  await builtAdapter.close()

  // 空用户名不拼 userinfo；没有默认库就不带 authSource。
  const anonymous = fakeMongoModule()
  const anonymousAdapter = createMongoAdapter(record('m2', 'mongodb', {
    host: '127.0.0.1',
    username: '',
    database: undefined,
    sslMode: 'disable',
  }), { loadMongo: async () => anonymous.module })
  await anonymousAdapter.listDatabases()
  assert.equal(anonymous.instances[0].uri, 'mongodb://127.0.0.1:27017?tls=false')
  await anonymousAdapter.close()

  // verify-full 才校验证书；require 不校验。
  for (const [sslMode, expected] of [
    ['require', 'tlsAllowInvalidCertificates=true'],
    ['verify-full', 'tlsAllowInvalidCertificates=false'],
  ]) {
    const transport = fakeMongoModule()
    const adapter = createMongoAdapter(
      record('m3', 'mongodb', { host: '127.0.0.1', database: 'app', sslMode }),
      { loadMongo: async () => transport.module },
    )
    await adapter.listDatabases()
    assert.match(transport.instances[0].uri, /[?&]tls=true/, sslMode)
    assert.equal(transport.instances[0].uri.includes(expected), true, sslMode)
    await adapter.close()
  }

  // URL 上已有的 tls / ssl 参数会被覆盖，其余 query 与 hash 片段保留。
  const urlTransport = fakeMongoModule()
  const urlAdapter = createMongoAdapter(record('m4', 'mongodb', {
    url: 'mongodb://127.0.0.1:27017/app'
      + '?tls=true&ssl=true&tlsAllowInvalidCertificates=true&retryWrites=true#frag',
    sslMode: 'disable',
  }), { loadMongo: async () => urlTransport.module })
  await urlAdapter.listDatabases()
  assert.equal(
    urlTransport.instances[0].uri,
    'mongodb://127.0.0.1:27017/app?retryWrites=true&tls=false#frag',
  )
  await urlAdapter.close()
})

// ---------------------------------------------------------------------------
// MongoDB：驱动加载 / 连接建立失败
// ---------------------------------------------------------------------------

test('MongoDB（假驱动，未实测）：驱动缺失、模块形状不对、构造函数抛错的分类', async () => {
  const missing = createMongoAdapter(record('m1', 'mongodb', { host: '127.0.0.1' }), {
    loadMongo: async () => {
      throw new Error('Cannot find module mongodb')
    },
  })
  const missingFailure = await rejectsCode(() => missing.listDatabases(), 'DRIVER_UNAVAILABLE')
  assert.match(missingFailure.message, /缺少 mongodb 驱动/)
  assert.match(String(missingFailure.detail), /Cannot find module mongodb/)
  await missing.close()

  // 模块既没有 EJSON 也没有 BSON.EJSON。
  const badShape = createMongoAdapter(record('m2', 'mongodb', { host: '127.0.0.1' }), {
    loadMongo: async () => ({ MongoClient: class {}, BSON: {} }),
  })
  const shapeFailure = await rejectsCode(() => badShape.listDatabases(), 'DRIVER_UNAVAILABLE')
  assert.match(String(shapeFailure.detail), /模块未导出 MongoClient 或 EJSON/)
  await badShape.close()

  // MongoClient 构造函数抛错（连接串非法）→ 走驱动错误包装。
  const brokenCtor = createMongoAdapter(record('m3', 'mongodb', { host: '127.0.0.1', sslMode: 'disable' }), {
    loadMongo: async () => ({
      MongoClient: class {
        constructor() {
          throw new Error('bad uri')
        }
      },
      BSON: { EJSON: { serialize: value => value, deserialize: value => value } },
    }),
  })
  const ctorFailure = await rejectsAsync(() => brokenCtor.listDatabases())
  assert.ok(ctorFailure instanceof DbError)
  assert.match(String(ctorFailure.detail), /bad uri/)
  await brokenCtor.close()
})

test('MongoDB（假驱动，未实测）：连接失败后清空句柄允许重试，关闭错误被吞掉', async () => {
  let connects = 0
  const transport = fakeMongoModule({
    connect: async () => {
      connects += 1
      if (connects === 1) {
        const error = new Error('ECONNREFUSED 127.0.0.1:27017')
        error.name = 'MongoNetworkError'
        throw error
      }
    },
    close: async () => {
      throw new Error('close 失败')
    },
  })
  let loads = 0
  const adapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), {
    loadMongo: async () => {
      loads += 1
      return transport.module
    },
  })
  const failure = await rejectsCode(() => adapter.listDatabases(), 'CONNECTION_FAILED')
  assert.match(String(failure.detail), /ECONNREFUSED/)
  assert.equal(transport.instances.length, 1)
  assert.equal(transport.instances[0].closedCount, 1, '连接失败的客户端必须关闭')

  const databases = await adapter.listDatabases()
  assert.deepEqual(databases, [{ name: 'admin' }])
  assert.equal(loads, 2, '失败后应重新加载驱动 / 重建连接')
  assert.equal(transport.instances.length, 2)
  await adapter.close()
})

// ---------------------------------------------------------------------------
// MongoDB：目标库 / 集合名校验
// ---------------------------------------------------------------------------

test('MongoDB（假驱动，未实测）：空集合名与缺少默认库都在驱动调用前报输入错误', async () => {
  let loads = 0
  const transport = fakeMongoModule()
  const adapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: undefined,
    sslMode: 'disable',
  }), {
    loadMongo: async () => {
      loads += 1
      return transport.module
    },
  })

  const blank = await rejectsCode(
    () => adapter.mongo.find({ collection: '  ', maxRows: 5, timeoutMs: 100 }),
    'INVALID_INPUT',
  )
  assert.equal(blank.field, 'collection')
  assert.equal(loads, 0, '空集合名不应加载驱动')

  const noDatabase = await rejectsCode(
    () => adapter.mongo.find({ collection: 'users', maxRows: 5, timeoutMs: 100 }),
    'INVALID_INPUT',
  )
  assert.equal(noDatabase.field, 'database')
  assert.equal(transport.dbNames.length, 0, '缺少库名时不应调用 client.db')

  await adapter.close()
  await rejectsCode(
    () => adapter.mongo.count({ database: 'app', collection: 'users', maxRows: 1, timeoutMs: 10 }),
    'CONNECTION_FAILED',
  )
})

// ---------------------------------------------------------------------------
// MongoDB：find / 文档 → 表格
// ---------------------------------------------------------------------------

test('MongoDB（假驱动，未实测）：find 的列并集、_id 首列、hasMore 与游标关闭', async () => {
  const docs = [
    { _id: 'u1', name: 'a', extra: null },
    { _id: 'u2', name: 'b', onlySecond: 1 },
    7,
  ]
  const seen = []
  const cursor = mongoCursor(docs)
  const transport = fakeMongoModule({
    collection: ({ db, collection }) => ({
      find(filter, findOptions) {
        seen.push({ db, collection, filter, findOptions })
        return cursor
      },
    }),
  })
  const clock = steppingClock()
  const adapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => transport.module, now: clock })

  const result = await adapter.mongo.find({
    database: 'app',
    collection: 'users',
    filter: { active: true },
    projection: { name: 1 },
    sort: { name: 1 },
    skip: 2,
    maxRows: 2,
    timeoutMs: 500,
  })
  assert.equal(seen[0].db, 'app')
  assert.equal(seen[0].collection, 'users')
  assert.deepEqual(seen[0].filter, { active: true })
  assert.deepEqual(seen[0].findOptions.projection, { name: 1 })
  assert.deepEqual(seen[0].findOptions.sort, { name: 1 })
  assert.equal(seen[0].findOptions.skip, 2)
  assert.equal(seen[0].findOptions.limit, 3, '多取一行用于判断 hasMore')
  assert.equal(seen[0].findOptions.maxTimeMS, 500)
  assert.deepEqual(result.columns.map(column => column.name), ['_id', 'name', 'extra', 'onlySecond'])
  assert.deepEqual(result.rows, [
    ['u1', 'a', null, null],
    ['u2', 'b', null, 1],
  ])
  assert.equal(result.rowCount, 2)
  assert.equal(result.hasMore, true)
  assert.equal(result.durationMs, 5)
  assert.equal(cursor.closeCalls, 1, '游标在操作结束后必须关闭')
  assert.equal(transport.ejsonLog.serialize.length, 2, '只序列化返回的行')
  assert.deepEqual(transport.ejsonLog.serialize[0].options, { relaxed: false })
  await adapter.close()
})

test('MongoDB（假驱动，未实测）：标量文档包成 value 列，maxRows=0 时只留 hasMore', async () => {
  const scalarTransport = fakeMongoModule({
    collection: () => ({
      find: () => mongoCursor([{ _id: 'x' }, 42]),
    }),
  })
  const scalarAdapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => scalarTransport.module })
  const scalar = await scalarAdapter.mongo.find({
    database: 'app',
    collection: 'users',
    maxRows: 5,
    timeoutMs: 100,
  })
  assert.deepEqual(scalar.columns.map(column => column.name), ['_id', 'value'])
  assert.deepEqual(scalar.rows, [
    ['x', null],
    [null, 42],
  ])
  assert.equal(scalar.hasMore, undefined)
  await scalarAdapter.close()

  const zeroTransport = fakeMongoModule({
    collection: () => ({
      find: () => mongoCursor([{ _id: 1 }, { _id: 2 }]),
    }),
  })
  const zeroAdapter = createMongoAdapter(record('m2', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => zeroTransport.module })
  const zero = await zeroAdapter.mongo.find({
    database: 'app',
    collection: 'users',
    maxRows: 0,
    timeoutMs: 100,
  })
  assert.deepEqual(zero.rows, [])
  assert.deepEqual(zero.columns, [])
  assert.equal(zero.hasMore, true)
  await zeroAdapter.close()
})

test('MongoDB（假驱动，未实测）：find 的中止、预中止、游标关闭异常与驱动错误', async () => {
  // 执行中中止：abort 监听关闭游标，最终映射成 CANCELLED。
  const controller = new AbortController()
  let closeCalls = 0
  const abortTransport = fakeMongoModule({
    collection: () => ({
      find: () => ({
        toArray: () => new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true })
        }),
        async close() {
          closeCalls += 1
        },
      }),
    }),
  })
  const abortAdapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => abortTransport.module })
  const pending = abortAdapter.mongo.find({
    database: 'app',
    collection: 'users',
    maxRows: 10,
    timeoutMs: 1000,
    signal: controller.signal,
  })
  setTimeout(() => controller.abort(), 5)
  const abortFailure = await rejectsAsync(() => pending)
  assert.equal(abortFailure.code, 'CANCELLED')
  assert.equal(closeCalls, 1, '中止时应关闭游标')
  await abortAdapter.close()

  // 已经中止：直接 CANCELLED，不接触驱动。
  const preAborted = new AbortController()
  preAborted.abort()
  let preLoads = 0
  const preAdapter = createMongoAdapter(record('m2', 'mongodb', { host: '127.0.0.1', database: 'app' }), {
    loadMongo: async () => {
      preLoads += 1
      return {}
    },
  })
  await rejectsCode(
    () => preAdapter.mongo.find({
      database: 'app',
      collection: 'users',
      maxRows: 10,
      timeoutMs: 100,
      signal: preAborted.signal,
    }),
    'CANCELLED',
  )
  assert.equal(preLoads, 0)
  await preAdapter.close()

  // 游标关闭抛错被吞掉，结果仍然返回。
  const closeThrowTransport = fakeMongoModule({
    collection: () => ({
      find: () => mongoCursor([{ _id: 1 }], {
        close: async () => {
          throw new Error('already closed')
        },
      }),
    }),
  })
  const closeThrowAdapter = createMongoAdapter(record('m3', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => closeThrowTransport.module })
  const ok = await closeThrowAdapter.mongo.find({
    database: 'app',
    collection: 'users',
    maxRows: 5,
    timeoutMs: 100,
  })
  assert.equal(ok.rowCount, 1)
  await closeThrowAdapter.close()

  // 驱动错误按 Mongo 错误名分类。
  const errorTransport = fakeMongoModule({
    collection: () => ({
      find: () => mongoCursor([], {
        toArray: async () => {
          const error = new Error('socket 断了')
          error.name = 'MongoNetworkError'
          throw error
        },
      }),
    }),
  })
  const errorAdapter = createMongoAdapter(record('m4', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => errorTransport.module })
  const wrapped = await rejectsAsync(() => errorAdapter.mongo.find({
    database: 'app',
    collection: 'users',
    maxRows: 5,
    timeoutMs: 100,
  }))
  assert.equal(wrapped.code, 'CONNECTION_FAILED')
  assert.match(wrapped.message, /MongoDB 连接失败/)
  await errorAdapter.close()
})

// ---------------------------------------------------------------------------
// MongoDB：aggregate / count / distinct
// ---------------------------------------------------------------------------

test('MongoDB（假驱动，未实测）：aggregate 的默认 pipeline 与多取一行提前结束', async () => {
  const seen = []
  const docs = [{ _id: 1 }, { _id: 2 }, { _id: 3 }]
  const transport = fakeMongoModule({
    collection: () => ({
      aggregate(pipeline, aggregateOptions) {
        seen.push({ pipeline, aggregateOptions })
        return (async function* generate() {
          for (const doc of docs) yield doc
        })()
      },
    }),
  })
  const adapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => transport.module })
  const result = await adapter.mongo.aggregate({
    database: 'app',
    collection: 'users',
    maxRows: 2,
    timeoutMs: 300,
  })
  assert.deepEqual(seen[0].pipeline, [])
  assert.equal(seen[0].aggregateOptions.maxTimeMS, 300)
  assert.equal(result.rowCount, 2)
  assert.equal(result.hasMore, true)
  await adapter.close()

  // pipeline 透传 + 驱动异常包装。
  const failing = fakeMongoModule({
    collection: () => ({
      aggregate() {
        return {
          [Symbol.asyncIterator]() {
            return {
              next: async () => {
                throw new Error('boom')
              },
            }
          },
          async close() {},
        }
      },
    }),
  })
  const failingAdapter = createMongoAdapter(record('m2', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => failing.module })
  const failure = await rejectsAsync(() => failingAdapter.mongo.aggregate({
    database: 'app',
    collection: 'users',
    pipeline: [{ $match: { a: 1 } }],
    maxRows: 5,
    timeoutMs: 100,
  }))
  assert.ok(failure instanceof DbError)
  assert.equal(failure.code, 'QUERY_FAILED')
  await failingAdapter.close()
})

test('MongoDB（假驱动，未实测）：count / distinct 的回落值、空回复与错误映射', async () => {
  let mode = 'number'
  const controller = new AbortController()
  const transport = fakeMongoModule({
    collection: () => ({
      async countDocuments() {
        if (mode === 'throw') throw new Error('boom')
        if (mode === 'abort') {
          controller.abort()
          return 3
        }
        if (mode === 'infinite') return Number.POSITIVE_INFINITY
        return mode === 'number' ? 5 : 'not-a-number'
      },
      async distinct() {
        if (mode === 'throw') throw new Error('boom')
        if (mode === 'abort') {
          controller.abort()
          return [1]
        }
        return mode === 'non-array' ? 'x' : [1, null]
      },
    }),
  })
  const adapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => transport.module })

  assert.equal(await adapter.mongo.count({
    database: 'app',
    collection: 'users',
    maxRows: 1,
    timeoutMs: 100,
  }), 5)
  mode = 'string'
  assert.equal(await adapter.mongo.count({
    database: 'app',
    collection: 'users',
    maxRows: 1,
    timeoutMs: 100,
  }), 0)
  mode = 'infinite'
  assert.equal(await adapter.mongo.count({
    database: 'app',
    collection: 'users',
    maxRows: 1,
    timeoutMs: 100,
  }), 0)
  mode = 'abort'
  const abortCount = await rejectsCode(() => adapter.mongo.count({
    database: 'app',
    collection: 'users',
    maxRows: 1,
    timeoutMs: 100,
    signal: controller.signal,
  }), 'CANCELLED')
  assert.equal(abortCount.code, 'CANCELLED')
  mode = 'throw'
  const countError = await rejectsAsync(() => adapter.mongo.count({
    database: 'app',
    collection: 'users',
    maxRows: 1,
    timeoutMs: 100,
  }))
  assert.equal(countError.code, 'QUERY_FAILED')

  // distinct：字段名校验在连接之前。
  const noField = await rejectsCode(() => adapter.mongo.distinct({
    database: 'app',
    collection: 'users',
    maxRows: 1,
    timeoutMs: 100,
  }), 'INVALID_INPUT')
  assert.equal(noField.field, 'field')

  mode = 'list'
  const values = await adapter.mongo.distinct({
    database: 'app',
    collection: 'users',
    field: 'tag',
    maxRows: 1,
    timeoutMs: 100,
  })
  assert.deepEqual(values, [1, null])
  mode = 'non-array'
  assert.deepEqual(await adapter.mongo.distinct({
    database: 'app',
    collection: 'users',
    field: 'tag',
    maxRows: 1,
    timeoutMs: 100,
  }), [])
  mode = 'throw'
  const distinctError = await rejectsAsync(() => adapter.mongo.distinct({
    database: 'app',
    collection: 'users',
    field: 'tag',
    maxRows: 1,
    timeoutMs: 100,
  }))
  assert.equal(distinctError.code, 'QUERY_FAILED')
  await adapter.close()
})

// ---------------------------------------------------------------------------
// MongoDB：write
// ---------------------------------------------------------------------------

test('MongoDB（假驱动，未实测）：write 各操作的结果计数与缺字段回落', async () => {
  const calls = []
  const transport = fakeMongoModule({
    collection: () => ({
      async insertOne(document, options) {
        calls.push(['insertOne', document, options])
        return {}
      },
      async insertMany(documents, options) {
        calls.push(['insertMany', documents, options])
        return {}
      },
      async updateOne(filter, update, options) {
        calls.push(['updateOne', filter, update, options])
        return { matchedCount: 'x', modifiedCount: 2, upsertedCount: 1 }
      },
      async updateMany(filter, update, options) {
        calls.push(['updateMany', filter, update, options])
        return { matchedCount: 3 }
      },
      async replaceOne(filter, replacement, options) {
        calls.push(['replaceOne', filter, replacement, options])
        return { matchedCount: 1, modifiedCount: 1 }
      },
      async deleteOne(filter, options) {
        calls.push(['deleteOne', filter, options])
        return {}
      },
      async deleteMany(filter, options) {
        calls.push(['deleteMany', filter, options])
        return { deletedCount: 4 }
      },
    }),
  })
  const adapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => transport.module })

  assert.deepEqual(await adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'insertOne',
    document: { a: 1 },
    timeoutMs: 100,
  }), { matched: 0, modified: 0, inserted: 1, deleted: 0 })

  assert.deepEqual(await adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'insertMany',
    documents: [{ a: 1 }, { a: 2 }],
    timeoutMs: 100,
  }), { matched: 0, modified: 0, inserted: 2, deleted: 0 })

  assert.deepEqual(await adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'updateOne',
    filter: { _id: 1 },
    update: { $set: { a: 1 } },
    timeoutMs: 100,
  }), { matched: 0, modified: 2, inserted: 1, deleted: 0 })

  assert.deepEqual(await adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'updateMany',
    filter: { _id: { $exists: true } },
    update: { $inc: { n: 1 } },
    upsert: true,
    timeoutMs: 100,
  }), { matched: 3, modified: 0, inserted: 0, deleted: 0 })

  assert.deepEqual(await adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'replaceOne',
    filter: { _id: 1 },
    document: { a: 2 },
    timeoutMs: 100,
  }), { matched: 1, modified: 1, inserted: 0, deleted: 0 })

  // replaceOne 没有 document 时回退到 update。
  assert.deepEqual(await adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'replaceOne',
    filter: { _id: 1 },
    update: { a: 3 },
    timeoutMs: 100,
  }), { matched: 1, modified: 1, inserted: 0, deleted: 0 })

  assert.deepEqual(await adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'deleteOne',
    filter: { _id: 1 },
    timeoutMs: 100,
  }), { matched: 0, modified: 0, inserted: 0, deleted: 0 })

  assert.deepEqual(await adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'deleteMany',
    filter: { stale: true },
    timeoutMs: 100,
  }), { matched: 0, modified: 0, inserted: 0, deleted: 4 })

  // filter / update / document 都会先经 EJSON.deserialize。
  assert.equal(transport.ejsonLog.deserialize.length > 0, true)
  assert.equal(calls.length, 8)
  await adapter.close()
})

test('MongoDB（假驱动，未实测）：write 的参数校验、上限、取消与错误', async () => {
  const transport = fakeMongoModule({
    collection: () => ({
      async insertOne() {
        const error = new Error('write 失败')
        error.name = 'MongoNetworkError'
        throw error
      },
    }),
  })
  const adapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => transport.module })

  const missingDocument = await rejectsCode(() => adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'insertOne',
    timeoutMs: 100,
  }), 'INVALID_INPUT')
  assert.equal(missingDocument.field, 'document')

  for (const documents of [undefined, [], 'not-array']) {
    const failure = await rejectsCode(() => adapter.mongo.write({
      database: 'app',
      collection: 'users',
      op: 'insertMany',
      documents,
      timeoutMs: 100,
    }), 'INVALID_INPUT')
    assert.equal(failure.field, 'documents')
  }

  const tooMany = await rejectsCode(() => adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'insertMany',
    documents: Array.from({ length: 1001 }, () => ({ a: 1 })),
    timeoutMs: 100,
  }), 'LIMIT_REACHED')
  assert.match(tooMany.message, /单次最多插入 1000 个文档/)

  const missingUpdate = await rejectsCode(() => adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'updateOne',
    filter: { _id: 1 },
    timeoutMs: 100,
  }), 'INVALID_INPUT')
  assert.equal(missingUpdate.field, 'update')

  const missingReplacement = await rejectsCode(() => adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'replaceOne',
    filter: { _id: 1 },
    timeoutMs: 100,
  }), 'INVALID_INPUT')
  assert.equal(missingReplacement.field, 'document')

  const unknown = await rejectsCode(() => adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'dropDatabase',
    timeoutMs: 100,
  }), 'INVALID_INPUT')
  assert.match(unknown.message, /不支持的写操作/)

  const preAborted = new AbortController()
  preAborted.abort()
  await rejectsCode(() => adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'deleteOne',
    filter: { _id: 1 },
    timeoutMs: 100,
    signal: preAborted.signal,
  }), 'CANCELLED')

  // 驱动异常按 Mongo 错误名分类。
  const driverError = await rejectsAsync(() => adapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'insertOne',
    document: { a: 1 },
    timeoutMs: 100,
  }))
  assert.equal(driverError.code, 'CONNECTION_FAILED')

  // 执行中取消：signal 中止后不把结果当成成功。
  const abortController = new AbortController()
  const abortTransport = fakeMongoModule({
    collection: () => ({
      async insertOne() {
        abortController.abort()
        throw new Error('interrupted')
      },
    }),
  })
  const abortAdapter = createMongoAdapter(record('m2', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => abortTransport.module })
  await rejectsCode(() => abortAdapter.mongo.write({
    database: 'app',
    collection: 'users',
    op: 'insertOne',
    document: { a: 1 },
    timeoutMs: 100,
    signal: abortController.signal,
  }), 'CANCELLED')
  await abortAdapter.close()
  await adapter.close()
})

// ---------------------------------------------------------------------------
// MongoDB：连接测试与元数据
// ---------------------------------------------------------------------------

test('MongoDB（假驱动，未实测）：连接测试的版本 / 库名 / 中止与错误', async () => {
  const transport = fakeMongoModule({
    command: async command => (command.ping === 1 ? { ok: 1 } : { version: '7.0.2' }),
  })
  const clock = steppingClock(100)
  const adapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => transport.module, now: clock })
  const info = await adapter.test()
  assert.equal(info.serverVersion, '7.0.2')
  assert.equal(info.database, 'app')
  assert.equal(info.latencyMs, 5)
  assert.deepEqual(transport.dbNames, ['admin'])
  await adapter.close()

  // buildInfo 没有 version、记录也没有默认库：空版本且不带 database 字段。
  const quietTransport = fakeMongoModule({ command: async () => ({}) })
  let quietClock = 0
  const quietAdapter = createMongoAdapter(record('m2', 'mongodb', {
    host: '127.0.0.1',
    sslMode: 'disable',
  }), {
    loadMongo: async () => quietTransport.module,
    now: () => {
      quietClock += 1
      return quietClock
    },
  })
  const quiet = await quietAdapter.test()
  assert.equal(quiet.serverVersion, '')
  assert.equal('database' in quiet, false)
  await quietAdapter.close()

  // 已经中止：直接 CANCELLED，不加载驱动。
  const preAborted = new AbortController()
  preAborted.abort()
  let loads = 0
  const preAdapter = createMongoAdapter(record('m3', 'mongodb', { host: '127.0.0.1' }), {
    loadMongo: async () => {
      loads += 1
      return {}
    },
  })
  await rejectsCode(() => preAdapter.test(preAborted.signal), 'CANCELLED')
  assert.equal(loads, 0)
  await preAdapter.close()

  // 命令抛错 → 驱动错误包装。
  const failing = fakeMongoModule({
    command: async () => {
      throw new Error('auth failed')
    },
  })
  const failingAdapter = createMongoAdapter(record('m4', 'mongodb', {
    host: '127.0.0.1',
    sslMode: 'disable',
  }), { loadMongo: async () => failing.module })
  const failure = await rejectsAsync(() => failingAdapter.test())
  assert.ok(failure instanceof DbError)
  await failingAdapter.close()

  // ping 之后中止：仍算取消。
  const controller = new AbortController()
  const abortTransport = fakeMongoModule({
    command: async command => {
      if (command.ping === 1) {
        controller.abort()
        return { ok: 1 }
      }
      return { version: '7.0.0' }
    },
  })
  const abortAdapter = createMongoAdapter(record('m5', 'mongodb', {
    host: '127.0.0.1',
    sslMode: 'disable',
  }), { loadMongo: async () => abortTransport.module })
  await rejectsCode(() => abortAdapter.test(controller.signal), 'CANCELLED')
  await abortAdapter.close()
})

test('MongoDB（假驱动，未实测）：listDatabases / listSchemas / listTables 的过滤与错误', async () => {
  const transport = fakeMongoModule({
    listDatabases: async () => ({
      databases: [{ name: 'app' }, { name: '' }, { name: 42 }, {}],
    }),
    listCollections: ({ db, options: listOptions }) => ({
      toArray: async () => {
        if (db === 'boom') throw new Error('boom')
        assert.equal(listOptions.nameOnly, true)
        assert.equal(typeof listOptions.maxTimeMS, 'number')
        assert.equal(listOptions.signal instanceof AbortSignal, true)
        return [{ name: 'users' }, { name: '' }, { name: 7 }, { name: 'orders' }]
      },
    }),
  })
  const adapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    sslMode: 'disable',
  }), { loadMongo: async () => transport.module })
  assert.deepEqual(await adapter.listDatabases(), [{ name: 'app' }])
  assert.deepEqual(await adapter.listSchemas(), [{ name: 'admin' }])
  assert.deepEqual(await adapter.listSchemas('explicit'), [{ name: 'explicit' }])
  assert.deepEqual(
    (await adapter.listTables({ database: 'app', like: ' us% ' })).map(table => table.name),
    ['users'],
  )
  assert.deepEqual(
    (await adapter.listTables({ database: 'app' })).map(table => table.name),
    ['users', 'orders'],
  )
  assert.equal((await adapter.listTables({ database: 'app' }))[0].kind, 'collection')
  const failure = await rejectsAsync(() => adapter.listTables({ database: 'boom' }))
  assert.equal(failure.code, 'QUERY_FAILED')
  await adapter.close()

  // 记录里有默认库时 listSchemas 用它。
  const withDatabase = createMongoAdapter(record('m2', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => fakeMongoModule().module })
  assert.deepEqual(await withDatabase.listSchemas(), [{ name: 'app' }])
  await withDatabase.close()
})

test('MongoDB（假驱动，未实测）：describe 的索引 / 选项 / 统计失败回落与错误', async () => {
  let throwIndexes = false
  let throwCount = false
  const transport = fakeMongoModule({
    listCollections: ({ filter }) => ({
      toArray: async () => (filter?.name === 'missing'
        ? []
        : [{ name: 'users', options: { capped: true, size: 4096 }, info: { readOnly: true } }]),
    }),
    collection: () => ({
      async indexes() {
        if (throwIndexes) throw new Error('indexes boom')
        return [
          { name: '_id_', key: { _id: 1 }, unique: true },
          {},
          { name: 'byName', key: 'bad', unique: false },
        ]
      },
      async estimatedDocumentCount() {
        if (throwCount) throw new Error('count boom')
        return 3
      },
    }),
  })
  const adapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => transport.module })

  const description = await adapter.describe({ database: 'app', table: 'users' })
  assert.deepEqual(description.columns.map(column => column.name), ['_id'])
  assert.equal(description.columns[0].dataType, 'ObjectId')
  assert.equal(description.columns[0].key, 'PK')
  assert.equal(description.options.capped, true)
  assert.equal(description.options.readOnly, true)
  assert.deepEqual(description.collection, { count: 3 })
  assert.deepEqual(description.indexes[0], {
    name: '_id_',
    unique: true,
    primary: true,
    columns: ['_id'],
  })
  assert.deepEqual(description.indexes[1], {
    name: '',
    unique: false,
    primary: false,
    columns: [],
  })
  assert.deepEqual(description.indexes[2], {
    name: 'byName',
    unique: false,
    primary: false,
    columns: [],
  })

  // 集合不存在：没有 options / readOnly，索引与统计仍查询。
  const missing = await adapter.describe({ database: 'app', table: 'missing' })
  assert.deepEqual(missing.options, {})
  assert.deepEqual(missing.collection, { count: 3 })

  // 统计失败不影响结构展示。
  throwCount = true
  const withoutCount = await adapter.describe({ database: 'app', table: 'users' })
  assert.equal('collection' in withoutCount, false)

  throwIndexes = true
  const indexFailure = await rejectsAsync(() => adapter.describe({ database: 'app', table: 'users' }))
  assert.equal(indexFailure.code, 'QUERY_FAILED')

  // 空表名走集合名校验。
  const blank = await rejectsCode(() => adapter.describe({ database: 'app', table: '' }), 'INVALID_INPUT')
  assert.equal(blank.field, 'collection')
  await adapter.close()
})

test('MongoDB（假驱动，未实测）：runStatements 不支持 SQL，关闭后调用直接失败', async () => {
  const transport = fakeMongoModule()
  const adapter = createMongoAdapter(record('m1', 'mongodb', {
    host: '127.0.0.1',
    database: 'app',
    sslMode: 'disable',
  }), { loadMongo: async () => transport.module })
  const unsupported = await rejectsCode(() => adapter.runStatements({
    statements: [{ sql: 'SELECT 1' }],
    useTransaction: false,
    stopOnError: true,
    maxRows: 10,
    timeoutMs: 100,
  }), 'UNSUPPORTED_OPERATION')
  assert.match(unsupported.message, /不支持 SQL/)
  assert.match(String(unsupported.hint), /find \/ aggregate/)

  // 未连接时关闭是幂等的。
  const silent = createMongoAdapter(record('m2', 'mongodb', { host: '127.0.0.1' }), {
    loadMongo: async () => fakeMongoModule().module,
  })
  await silent.close()
  await silent.close()

  await adapter.test()
  await adapter.close()
  assert.equal(transport.instances[0].closedCount, 1)
  await rejectsCode(() => adapter.test(), 'CONNECTION_FAILED')
})

// ---------------------------------------------------------------------------
// Redis：假 ioredis 注入（本机无真实 Redis，结论「未实测」）
// ---------------------------------------------------------------------------

/**
 * 造一个可按需改写的假 ioredis 模块。
 *
 * - `options.methods`：覆盖实例方法（如 `type` / `hscan` / `scan`）；
 * - `options.without`：构造后删掉的方法名（用于验证 call / sendCommand 回落）；
 * - `options.connectError`：`connect()` 抛出的错误；
 * - `options.emitOnConnect`：连接后主动 emit 的事件（模拟驱动 error 事件）。
 */
function fakeRedisFactory(options = {}) {
  const instances = []
  class FakeRedis {
    constructor(arg, ctorOptions) {
      this.arg = arg
      this.options = typeof arg === 'object' && arg !== null ? arg : ctorOptions
      this.url = typeof arg === 'string' ? arg : undefined
      this.status = options.status ?? 'wait'
      this.calls = []
      this.disconnects = 0
      this.listeners = new Map()
      this.condition = options.condition
      this.types = options.types ?? {}
      instances.push(this)
      for (const [name, fn] of Object.entries(options.methods ?? {})) {
        this[name] = fn.bind(this)
      }
      if (options.constructError !== undefined) throw options.constructError
      // 类方法是原型上的：置 undefined 才真的模拟「没有这个方法」。
      for (const name of options.without ?? []) this[name] = undefined
    }

    on(event, handler) {
      const list = this.listeners.get(event) ?? []
      list.push(handler)
      this.listeners.set(event, list)
      return this
    }

    emit(event, payload) {
      for (const handler of this.listeners.get(event) ?? []) handler(payload)
    }

    async connect() {
      if (options.connectError !== undefined) throw options.connectError
      this.status = 'ready'
      if (options.connect !== undefined) await options.connect(this)
      if (options.emitOnConnect !== undefined) this.emit(options.emitOnConnect.event, options.emitOnConnect.error)
    }

    async select(index) {
      this.calls.push(['SELECT', String(index)])
      this.condition = { ...(this.condition ?? {}), select: Number(index) }
      return 'OK'
    }

    async call(...tokens) {
      this.calls.push(tokens)
      if (options.call !== undefined) return await options.call(this, tokens)
      return null
    }

    async sendCommand(tokens) {
      this.calls.push(tokens)
      if (options.sendCommand !== undefined) return await options.sendCommand(this, tokens)
      return null
    }

    async type(key) {
      this.calls.push(['TYPE', key])
      return this.types[key] ?? 'none'
    }

    async pttl() {
      return -1
    }

    async strlen() {
      return 0
    }

    async get() {
      return null
    }

    async getrange() {
      return ''
    }

    async hlen() {
      return 0
    }

    async hscan() {
      return ['0', []]
    }

    async llen() {
      return 0
    }

    async lrange() {
      return []
    }

    async scard() {
      return 0
    }

    async sscan() {
      return ['0', []]
    }

    async zcard() {
      return 0
    }

    async zrange() {
      return []
    }

    async xlen() {
      return 0
    }

    async xrange() {
      return []
    }

    async scan(cursor, ...rest) {
      this.calls.push(['SCAN', cursor, ...rest])
      return ['0', []]
    }

    pipeline() {
      const queue = []
      const pipeline = {
        type: key => {
          queue.push(['TYPE', key])
          return pipeline
        },
        pttl: key => {
          queue.push(['PTTL', key])
          return pipeline
        },
        exec: async () => {
          if (options.pipelineExec !== undefined) return await options.pipelineExec(queue, this)
          return queue.map(([name, key]) => [null, name === 'TYPE' ? (this.types[key] ?? 'none') : -1])
        },
      }
      return pipeline
    }

    async ping() {
      this.calls.push(['PING'])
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
  return { module: options.module ?? { default: FakeRedis }, instances }
}

/** 用假驱动建一个 Redis 适配器。 */
function redisAdapterOf(module, extra = {}, deps = {}) {
  return createRedisAdapter(record('r1', 'redis', { host: '127.0.0.1', port: 6379, database: '0', ...extra }), {
    loadRedis: async () => module,
    ...deps,
  })
}

test('Redis（假驱动，未实测）：库号来源与 URL 路径 / query 的解析', async () => {
  // 记录里的库号。
  const base = fakeRedisFactory()
  const baseAdapter = redisAdapterOf(base.module, { database: '3' })
  assert.deepEqual(await baseAdapter.listSchemas(), [{ name: '3' }])
  await baseAdapter.close()

  // URL 路径 / query 的库号，以及无法解析的 URL 回落库 0。
  for (const [url, expected] of [
    ['redis://127.0.0.1:6379/2', '2'],
    // query 的 db 只影响连接后切库，不参与 listSchemas 的目标库选择。
    ['redis://127.0.0.1:6379?db=4', '0'],
    ['redis://127.0.0.1:6379/', '0'],
    ['not a url', '0'],
  ]) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapterOf(fake.module, { database: undefined, url })
    assert.deepEqual(await adapter.listSchemas(), [{ name: expected }], url)
    await adapter.close()
  }

  // 非法库号：请求值入口全部拒绝，且不建立连接。
  const invalid = fakeRedisFactory()
  const invalidAdapter = redisAdapterOf(invalid.module)
  for (const value of ['16', '-1', '1.5', 'abc', ' 不可解析 ']) {
    const failure = await rejectsCode(() => invalidAdapter.listSchemas(value), 'INVALID_INPUT')
    assert.equal(failure.field, 'database')
  }
  assert.equal(invalid.instances.length, 0, '库号校验失败不应建立连接')
  await invalidAdapter.close()

  // 记录 / URL 里的非法库号在 test() 入口同样拒绝。
  const badRecord = fakeRedisFactory()
  const badRecordAdapter = redisAdapterOf(badRecord.module, { database: '99' })
  await rejectsCode(() => badRecordAdapter.test(), 'INVALID_INPUT')
  await badRecordAdapter.close()

  const badUrl = fakeRedisFactory()
  const badUrlAdapter = redisAdapterOf(badUrl.module, { database: undefined, url: 'redis://127.0.0.1:6379/abc' })
  const urlFailure = await rejectsCode(() => badUrlAdapter.test(), 'INVALID_INPUT')
  assert.match(urlFailure.message, /0–15/)
  assert.equal(badUrl.instances.length, 0)
  await badUrlAdapter.close()
})

test('Redis（假驱动，未实测）：驱动加载失败的分类与重试', async () => {
  let attempts = 0
  const retried = createRedisAdapter(record('r1', 'redis', { host: '127.0.0.1', database: '0' }), {
    loadRedis: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('Cannot find module ioredis')
      return fakeRedisFactory().module
    },
  })
  const missing = await rejectsCode(() => retried.test(), 'DRIVER_UNAVAILABLE')
  assert.match(String(missing.detail), /Cannot find module ioredis/)
  // 失败后清空缓存的构造函数 promise，允许下一次重试成功。
  const info = await retried.test()
  assert.equal(info.serverVersion, 'Redis 7.2.0')
  assert.equal(attempts, 2)
  await retried.close()

  // 模块导出不是构造函数。
  const notCtor = createRedisAdapter(record('r2', 'redis', { host: '127.0.0.1', database: '0' }), {
    loadRedis: async () => ({ default: 'not-a-constructor' }),
  })
  const shapeFailure = await rejectsCode(() => notCtor.test(), 'DRIVER_UNAVAILABLE')
  assert.match(String(shapeFailure.detail), /没有 Redis 构造函数/)
  await notCtor.close()

  // { Redis } / 裸函数两种导出形状都能用。
  const fake = fakeRedisFactory()
  const { default: RedisCtor } = fake.module
  for (const module of [{ Redis: RedisCtor }, RedisCtor]) {
    const adapter = redisAdapterOf(module)
    assert.equal((await adapter.test()).serverVersion, 'Redis 7.2.0')
    await adapter.close()
  }

  // 构造函数抛错（连接串非法）→ 驱动错误包装。
  const brokenCtor = redisAdapterOf(fakeRedisFactory({ constructError: new Error('bad url') }).module, {
    url: 'redis://127.0.0.1:6379/0',
  })
  const ctorFailure = await rejectsAsync(() => brokenCtor.test())
  assert.ok(ctorFailure instanceof DbError)
  assert.match(String(ctorFailure.detail), /bad url/)
  await brokenCtor.close()
})

test('Redis（假驱动，未实测）：连接参数、TLS 选项与 already-connected 容错', async () => {
  const plain = fakeRedisFactory()
  const plainAdapter = redisAdapterOf(plain.module, { sslMode: 'disable', username: 'u', password: 'p' })
  await plainAdapter.test()
  const options = plain.instances[0].options
  assert.equal(options.host, '127.0.0.1')
  assert.equal(options.port, 6379)
  assert.equal(options.db, 0)
  assert.equal(options.username, 'u')
  assert.equal(options.password, 'p')
  assert.equal(options.lazyConnect, true)
  assert.equal(options.enableReadyCheck, true)
  assert.equal(options.maxRetriesPerRequest, 1)
  assert.equal(options.autoResendUnfulfilledCommands, false)
  assert.equal(options.tls, false)
  assert.equal(typeof options.connectTimeout, 'number')
  // retryStrategy：前三次退避，之后放弃。
  assert.equal(options.retryStrategy(1), 200)
  assert.equal(options.retryStrategy(2), 400)
  assert.equal(options.retryStrategy(3), null)
  assert.equal(options.retryStrategy(10), null)
  await plainAdapter.close()

  // 未给用户名 / 密码时不写进选项。
  const anonymous = fakeRedisFactory()
  const anonymousAdapter = redisAdapterOf(anonymous.module, { sslMode: 'disable' })
  await anonymousAdapter.test()
  assert.equal('username' in anonymous.instances[0].options, false)
  assert.equal('password' in anonymous.instances[0].options, false)
  await anonymousAdapter.close()

  // TLS 对象：verify-full 才校验证书；prefer 对 Redis 跟随 URL scheme。
  for (const [sslMode, url, expected] of [
    ['require', undefined, { rejectUnauthorized: false }],
    ['prefer', 'rediss://127.0.0.1:6379/0', { rejectUnauthorized: false }],
    ['prefer', undefined, false],
    ['verify-full', undefined, { rejectUnauthorized: true }],
  ]) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapterOf(fake.module, {
      sslMode,
      ...(url === undefined ? {} : { url }),
    })
    await adapter.test()
    assert.deepEqual(fake.instances[0].options.tls, expected, `${sslMode} ${url ?? ''}`)
    await adapter.close()
  }

  // URL 分支：连接串作为第一个参数，选项里仍带 tls。
  const urlFake = fakeRedisFactory()
  const urlAdapter = redisAdapterOf(urlFake.module, {
    url: 'rediss://127.0.0.1:6379/0',
    database: '0',
    sslMode: 'require',
  })
  await urlAdapter.test()
  assert.equal(urlFake.instances[0].url, 'rediss://127.0.0.1:6379/0')
  assert.deepEqual(urlFake.instances[0].options.tls, { rejectUnauthorized: false })
  await urlAdapter.close()

  // 已经是 ready 时不再 connect。
  const ready = fakeRedisFactory({ status: 'ready' })
  const readyAdapter = redisAdapterOf(ready.module, { sslMode: 'disable' })
  await readyAdapter.test()
  assert.equal(ready.instances[0].status, 'ready')
  await readyAdapter.close()

  // connect 报 already connecting / connected：视为已连接。
  for (const message of ['Redis is already connecting', 'already connected to server']) {
    const fake = fakeRedisFactory({ connectError: new Error(message) })
    const adapter = redisAdapterOf(fake.module, { sslMode: 'disable' })
    assert.equal((await adapter.test()).serverVersion, 'Redis 7.2.0', message)
    await adapter.close()
  }
})

test('Redis（假驱动，未实测）：URL 库号与请求库不同时回切', async () => {
  // URL 写的是库 3，请求库 0 → 连接后 SELECT 0。
  const switched = fakeRedisFactory()
  const switchedAdapter = redisAdapterOf(switched.module, {
    url: 'redis://127.0.0.1:6379/3',
    database: '0',
    sslMode: 'disable',
  })
  await switchedAdapter.test()
  assert.deepEqual(switched.instances[0].calls.filter(tokens => tokens[0] === 'SELECT'), [['SELECT', '0']])
  assert.equal(switched.instances[0].condition.select, 0)
  await switchedAdapter.close()

  // URL 没有库号：沿用 options.db，不再 SELECT。
  const noDb = fakeRedisFactory()
  const noDbAdapter = redisAdapterOf(noDb.module, {
    url: 'redis://127.0.0.1:6379',
    database: '0',
    sslMode: 'disable',
  })
  await noDbAdapter.test()
  assert.equal(noDb.instances[0].calls.some(tokens => tokens[0] === 'SELECT'), false)
  await noDbAdapter.close()

  // URL query 的 db 与请求库不同同样回切（路径为空时读 query）。
  const querySwitched = fakeRedisFactory()
  const queryAdapter = redisAdapterOf(querySwitched.module, {
    url: 'redis://127.0.0.1:6379?db=4',
    database: '0',
    sslMode: 'disable',
  })
  await queryAdapter.test()
  assert.deepEqual(querySwitched.instances[0].calls.filter(tokens => tokens[0] === 'SELECT'), [['SELECT', '0']])
  await queryAdapter.close()
})

test('Redis（假驱动，未实测）：SCAN 的 count 夹取、空页与 pipeline 元数据', async () => {
  const fake = fakeRedisFactory({
    methods: {
      async scan(cursor, ...rest) {
        this.calls.push(['SCAN', cursor, ...rest])
        return ['12', ['a', 'b']]
      },
    },
    pipelineExec: async queue => queue.map(([name, key]) => [
      null,
      name === 'TYPE' ? (key === 'a' ? 'string' : 'hash') : key === 'a' ? -1 : 1500,
    ]),
  })
  const adapter = redisAdapterOf(fake.module, { sslMode: 'disable' })

  const page = await adapter.keyspace.scan({ pattern: '*', cursor: '7', count: 10000 })
  assert.equal(page.cursor, '12')
  assert.equal(page.scanned, 2)
  assert.equal(page.finished, false)
  assert.deepEqual(page.keys, [
    { key: 'a', type: 'string', ttlMs: -1 },
    { key: 'b', type: 'hash', ttlMs: 1500 },
  ])
  assert.deepEqual(fake.instances[0].calls[0], ['SCAN', '7', 'MATCH', '*', 'COUNT', 500])

  // count 0 / 负数 / 非数字：夹到 1 或回落 100；空 pattern 与空 cursor 回落默认值。
  await adapter.keyspace.scan({ pattern: '', cursor: '', count: 0 })
  assert.deepEqual(fake.instances[0].calls.at(-1), ['SCAN', '0', 'MATCH', '*', 'COUNT', 1])
  await adapter.keyspace.scan({ pattern: '*', cursor: '0', count: -8 })
  assert.deepEqual(fake.instances[0].calls.at(-1), ['SCAN', '0', 'MATCH', '*', 'COUNT', 1])
  await adapter.keyspace.scan({ pattern: '*', cursor: '0', count: Number.NaN })
  assert.deepEqual(fake.instances[0].calls.at(-1), ['SCAN', '0', 'MATCH', '*', 'COUNT', 100])
  await adapter.close()

  // 空页：直接返回，不取 TYPE / PTTL。
  const empty = fakeRedisFactory({ methods: { async scan() { return ['0', []] } } })
  const emptyAdapter = redisAdapterOf(empty.module, { sslMode: 'disable' })
  const emptyPage = await emptyAdapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 })
  assert.deepEqual(emptyPage.keys, [])
  assert.equal(emptyPage.finished, true)
  assert.equal(emptyPage.cursor, '0')
  await emptyAdapter.close()

  // 非数组回复：游标 '0'，空页。
  const garbage = fakeRedisFactory({ methods: { async scan() { return 'oops' } } })
  const garbageAdapter = redisAdapterOf(garbage.module, { sslMode: 'disable' })
  assert.deepEqual(
    await garbageAdapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 }),
    { keys: [], cursor: '0', scanned: 0, finished: true },
  )
  await garbageAdapter.close()

  // pipeline.exec 返回非数组：每个键退回 none / -1。
  const oddPipeline = fakeRedisFactory({
    methods: { async scan() { return ['0', ['x']] } },
    pipelineExec: async () => 'not-an-array',
  })
  const oddAdapter = redisAdapterOf(oddPipeline.module, { sslMode: 'disable' })
  assert.deepEqual(
    (await oddAdapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 })).keys,
    [{ key: 'x', type: 'none', ttlMs: -1 }],
  )
  await oddAdapter.close()

  // SCAN 抛错 → 驱动错误包装。
  const failing = fakeRedisFactory({
    methods: {
      async scan() {
        throw new Error('Connection is closed')
      },
    },
  })
  const failingAdapter = redisAdapterOf(failing.module, { sslMode: 'disable' })
  const failure = await rejectsAsync(() => failingAdapter.keyspace.scan({
    pattern: '*',
    cursor: '0',
    count: 10,
  }))
  assert.equal(failure.code, 'CONNECTION_FAILED')
  await failingAdapter.close()
})

test('Redis（假驱动，未实测）：string / hash / list / set / zset / stream 与未知类型', async () => {
  const fake = fakeRedisFactory({
    methods: {
      async type(key) {
        this.calls.push(['TYPE', key])
        return key.split(':')[0]
      },
      async pttl() {
        return '1500'
      },
      async strlen() {
        return 70000
      },
      async get() {
        return 'full'
      },
      async getrange(key, start, end) {
        this.calls.push(['GETRANGE', key, start, end])
        return 'x'.repeat(10)
      },
      async hlen() {
        return 3
      },
      async hscan(key, cursor, ...rest) {
        this.calls.push(['HSCAN', key, cursor, ...rest])
        return ['9', ['f1', 'v1', 'f2', 'v2', 'dangling']]
      },
      async llen() {
        return 5
      },
      async lrange(key, start, end) {
        this.calls.push(['LRANGE', key, start, end])
        return [1, null]
      },
      async scard() {
        return 4
      },
      async sscan(key, cursor, ...rest) {
        this.calls.push(['SSCAN', key, cursor, ...rest])
        return ['3', ['m1', 'm2']]
      },
      async zcard() {
        return 3
      },
      async zrange(key, start, end, ...rest) {
        this.calls.push(['ZRANGE', key, start, end, ...rest])
        return ['a', '1.5', 'b', '2']
      },
      async xlen() {
        return 2
      },
      async xrange(key, start, end, ...rest) {
        this.calls.push(['XRANGE', key, start, end, ...rest])
        return [['1-1', ['f', 'v']], 'bad-entry', ['2-2', 'not-fields']]
      },
    },
  })
  const adapter = redisAdapterOf(fake.module, { sslMode: 'disable' })

  const stringValue = await adapter.keyspace.get({ key: 'string:1', count: 0 })
  assert.equal(stringValue.type, 'string')
  assert.equal(stringValue.ttlMs, 1500)
  assert.equal(stringValue.length, 70000)
  assert.equal(stringValue.truncated, true)
  assert.equal(stringValue.value, 'x'.repeat(10))
  assert.deepEqual(fake.instances[0].calls.at(-1), ['GETRANGE', 'string:1', 0, 65535])

  const hashValue = await adapter.keyspace.get({ key: 'hash:1', cursor: '4', count: 2 })
  assert.deepEqual(hashValue.value, { fields: [['f1', 'v1'], ['f2', 'v2']] })
  assert.equal(hashValue.truncated, true)
  assert.equal(hashValue.cursor, '9')
  assert.deepEqual(fake.instances[0].calls.at(-1), ['HSCAN', 'hash:1', '4', 'COUNT', 2])

  const listValue = await adapter.keyspace.get({ key: 'list:1', count: 10 })
  assert.deepEqual(listValue.value, { items: ['1', 'null'] })
  assert.equal(listValue.truncated, true)

  const setValue = await adapter.keyspace.get({ key: 'set:1', count: 5 })
  assert.deepEqual(setValue.value, { members: ['m1', 'm2'] })
  assert.equal(setValue.truncated, true)

  const zsetValue = await adapter.keyspace.get({ key: 'zset:1', count: 5 })
  assert.deepEqual(zsetValue.value, { members: [{ member: 'a', score: 1.5 }, { member: 'b', score: 2 }] })
  assert.equal(zsetValue.truncated, true)

  const streamValue = await adapter.keyspace.get({ key: 'stream:1', count: 5 })
  assert.deepEqual(streamValue.value, {
    entries: [
      { id: '1-1', fields: ['f', 'v'] },
      { id: '2-2', fields: [] },
    ],
  })
  assert.equal(streamValue.truncated, false)

  // 未知 / 模块类型只给键元数据。
  const unknown = await adapter.keyspace.get({ key: 'json:1' })
  assert.deepEqual(unknown, {
    key: 'json:1',
    type: 'json',
    ttlMs: 1500,
    length: 0,
    value: null,
    truncated: false,
  })
  await adapter.close()

  // 空串值 / 缺失值 / 残缺回复：全部按空处理，不抛错。
  const plain = fakeRedisFactory({
    methods: {
      async type(key) {
        return key.split(':')[0]
      },
      async pttl() {
        return null
      },
      async strlen() {
        return 'abc'
      },
      async get() {
        return null
      },
      async hlen() {
        return 'x'
      },
      async hscan() {
        return 'oops'
      },
      async llen() {
        return 'x'
      },
      async lrange() {
        return 'oops'
      },
      async scard() {
        return 'x'
      },
      async sscan() {
        return 'oops'
      },
      async zcard() {
        return 'x'
      },
      async zrange() {
        return 'oops'
      },
      async xlen() {
        return 'x'
      },
      async xrange() {
        return 'oops'
      },
    },
  })
  const plainAdapter = redisAdapterOf(plain.module, { sslMode: 'disable' })
  const untruncated = await plainAdapter.keyspace.get({ key: 'string:2' })
  assert.equal(untruncated.ttlMs, -1)
  assert.equal(untruncated.length, 0)
  assert.equal(untruncated.truncated, false)
  assert.equal(untruncated.value, null)
  assert.deepEqual((await plainAdapter.keyspace.get({ key: 'hash:2' })).value, { fields: [] })
  assert.deepEqual((await plainAdapter.keyspace.get({ key: 'list:2' })).value, { items: [] })
  assert.deepEqual((await plainAdapter.keyspace.get({ key: 'set:2' })).value, { members: [] })
  assert.deepEqual((await plainAdapter.keyspace.get({ key: 'zset:2' })).value, { members: [] })
  assert.deepEqual((await plainAdapter.keyspace.get({ key: 'stream:2' })).value, { entries: [] })
  await plainAdapter.close()
})

test('Redis（假驱动，未实测）：读取失败按驱动错误映射', async () => {
  const fake = fakeRedisFactory({
    methods: {
      async type() {
        throw new Error('READONLY 只读副本')
      },
    },
  })
  const adapter = redisAdapterOf(fake.module, { sslMode: 'disable' })
  const failure = await rejectsAsync(() => adapter.keyspace.get({ key: 'k' }))
  assert.equal(failure.code, 'WRITES_DISABLED')
  await adapter.close()
})

test('Redis（假驱动，未实测）：命令通道 call / sendCommand / 都不支持与回复归一化', async () => {
  // call 优先。
  const callFake = fakeRedisFactory({
    call: async (client, tokens) => (tokens[0] === 'GET' ? 'value' : 42),
  })
  const callAdapter = redisAdapterOf(callFake.module, { sslMode: 'disable' })
  const callResult = await callAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 })
  assert.equal(callResult.reply, 'value')
  assert.equal(callResult.class, 'read')
  assert.equal(typeof callResult.durationMs, 'number')
  await callAdapter.close()

  // 只有 sendCommand：按 token 数组发送。
  const sendFake = fakeRedisFactory({
    without: ['call'],
    sendCommand: async (client, tokens) => `sent:${tokens.join('|')}`,
  })
  const sendAdapter = redisAdapterOf(sendFake.module, { sslMode: 'disable' })
  const sent = await sendAdapter.keyspace.command({ tokens: ['SET', 'k', 'v'], timeoutMs: 1000 })
  assert.equal(sent.reply, 'sent:SET|k|v')
  assert.equal(sent.class, 'write')
  await sendAdapter.close()

  // 两者都没有：QUERY_FAILED。
  const noneFake = fakeRedisFactory({ without: ['call', 'sendCommand'] })
  const noneAdapter = redisAdapterOf(noneFake.module, { sslMode: 'disable' })
  const noneFailure = await rejectsCode(
    () => noneAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 }),
    'QUERY_FAILED',
  )
  assert.match(noneFailure.message, /不支持发送命令/)
  await noneAdapter.close()

  // 回复归一化：Buffer / BigInt / 嵌套数组 / 对象 / undefined。
  const richFake = fakeRedisFactory({
    call: async () => ({
      buffer: Buffer.from('hi'),
      big: 10n,
      list: [1, 'two', { nested: true }],
      missing: undefined,
      when: null,
    }),
  })
  const richAdapter = redisAdapterOf(richFake.module, { sslMode: 'disable' })
  const rich = await richAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 })
  assert.deepEqual(rich.reply, {
    buffer: { type: 'binary', bytes: 2, base64: Buffer.from('hi').toString('base64') },
    big: '10',
    list: [1, 'two', { nested: true }],
    missing: null,
    when: null,
  })
  await richAdapter.close()
})

test('Redis（假驱动，未实测）：命令超时 / 取消与连接态命令丢弃客户端', async () => {
  const hanging = fakeRedisFactory({ call: () => new Promise(() => {}) })
  const hangingAdapter = redisAdapterOf(hanging.module, { sslMode: 'disable' })

  const readTimeout = await rejectsCode(
    () => hangingAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 10 }),
    'TIMEOUT',
  )
  assert.doesNotMatch(readTimeout.message, /可能已在服务端执行/)

  const dangerTimeout = await rejectsCode(
    () => hangingAdapter.keyspace.command({ tokens: ['FLUSHALL'], timeoutMs: 10 }),
    'TIMEOUT',
  )
  assert.match(dangerTimeout.message, /可能已在服务端执行/)
  assert.match(String(dangerTimeout.hint), /EXISTS/)
  assert.equal(hanging.instances[0].disconnects >= 1, true, '超时后断开客户端')
  await hangingAdapter.close()

  // 已经中止：不发送命令。
  const preAborted = new AbortController()
  preAborted.abort()
  const idle = fakeRedisFactory()
  const idleAdapter = redisAdapterOf(idle.module, { sslMode: 'disable' })
  await rejectsCode(
    () => idleAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 100, signal: preAborted.signal }),
    'CANCELLED',
  )
  assert.equal(idle.instances[0].calls.some(tokens => tokens[0] === 'GET'), false)
  await idleAdapter.close()

  // 执行中取消：CANCELLED 且断开客户端。
  const controller = new AbortController()
  const abortFake = fakeRedisFactory({ call: () => new Promise(() => {}) })
  const abortAdapter = redisAdapterOf(abortFake.module, { sslMode: 'disable' })
  setTimeout(() => controller.abort(), 5)
  const cancelled = await rejectsCode(() => abortAdapter.keyspace.command({
    tokens: ['GET', 'k'],
    timeoutMs: 5000,
    signal: controller.signal,
  }), 'CANCELLED')
  assert.equal(cancelled.message, '操作已取消')
  assert.equal(abortFake.instances[0].disconnects >= 1, true)
  await abortAdapter.close()

  // 连接态命令（AUTH）执行后丢弃客户端，下一条命令换新连接。
  const stateFake = fakeRedisFactory({
    call: async (client, tokens) => (tokens[0] === 'AUTH' ? 'OK' : 'PONG'),
  })
  const stateAdapter = redisAdapterOf(stateFake.module, { sslMode: 'disable' })
  assert.equal(
    (await stateAdapter.keyspace.command({ tokens: ['AUTH', 'p'], timeoutMs: 1000 })).reply,
    'OK',
  )
  assert.equal(stateFake.instances[0].disconnects >= 1, true)
  await stateAdapter.keyspace.command({ tokens: ['PING'], timeoutMs: 1000 })
  assert.equal(stateFake.instances.length, 2)
  await stateAdapter.close()
})

test('Redis（假驱动，未实测）：error 事件里的根因还原成具体错误码', async () => {
  const refusal = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' })
  const fake = fakeRedisFactory({
    // 连接成功后驱动 error 事件到达，随后命令以通用文案失败。
    emitOnConnect: { event: 'error', error: refusal },
    call: async () => {
      throw new Error('Connection is closed')
    },
  })
  const adapter = redisAdapterOf(fake.module, { sslMode: 'disable' })
  const failure = await rejectsAsync(() => adapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 }))
  assert.equal(failure.code, 'CONNECTION_FAILED')
  assert.match(failure.message, /没有服务在监听/)
  assert.match(String(failure.detail), /ECONNREFUSED/)
  await adapter.close()

  // 非通用文案不还原，直接按原错误映射。
  const plain = fakeRedisFactory({
    call: async () => {
      throw new Error('WRONGPASS invalid username-password pair')
    },
  })
  const plainAdapter = redisAdapterOf(plain.module, { sslMode: 'disable' })
  assert.equal(
    (await rejectsAsync(() => plainAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 }))).code,
    'AUTH_FAILED',
  )
  await plainAdapter.close()
})

test('Redis（假驱动，未实测）：库缓存 LRU 淘汰与并发创建去重', async () => {
  let release = () => {}
  const gate = new Promise(resolve => {
    release = resolve
  })
  let connects = 0
  const fake = fakeRedisFactory({
    connect: async () => {
      connects += 1
      if (connects === 1) await gate
    },
  })
  const adapter = redisAdapterOf(fake.module, { sslMode: 'disable', database: '0' })

  // 同一个库并发两次：只建一条连接。
  const first = adapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 })
  const second = adapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 })
  release()
  await Promise.all([first, second])
  assert.equal(fake.instances.length, 1)

  // 库 1..4：最多保留 4 条，最早的库 0 被淘汰并断开。
  for (const database of ['1', '2', '3', '4']) {
    await adapter.keyspace.scan({ database, pattern: '*', cursor: '0', count: 10 })
  }
  assert.equal(fake.instances.length, 5)
  const byDatabase = new Map(fake.instances.map(instance => [instance.options.db, instance]))
  assert.equal(byDatabase.get(0).disconnects, 1, '最早的库 0 被淘汰')
  assert.equal(byDatabase.get(4).disconnects, 0)

  // 再访问库 0 会新建一条，并把当前最旧的一条（库 1）淘汰。
  await adapter.keyspace.scan({ database: '0', pattern: '*', cursor: '0', count: 10 })
  assert.equal(fake.instances.length, 6)
  assert.equal(byDatabase.get(1).disconnects, 1)
  await adapter.close()
})

test('Redis（假驱动，未实测）：构造期间关闭、关闭后调用与连接失败清理', async () => {
  // 构造期间 close()：新建的客户端被断开并报连接已关闭。
  let release = () => {}
  const gate = new Promise(resolve => {
    release = resolve
  })
  const racing = fakeRedisFactory({ connect: async () => { await gate } })
  const racingAdapter = redisAdapterOf(racing.module, { sslMode: 'disable' })
  const pending = racingAdapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 })
  const closing = racingAdapter.close()
  release()
  await closing
  const failure = await rejectsAsync(() => pending)
  assert.equal(failure.code, 'CONNECTION_FAILED')
  assert.match(failure.message, /连接已关闭/)

  // 关闭幂等，关闭后任何请求直接失败。
  assert.equal(await racingAdapter.close(), undefined)
  await rejectsCode(() => racingAdapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 }), 'CONNECTION_FAILED')
  await rejectsCode(() => racingAdapter.keyspace.get({ key: 'k' }), 'CONNECTION_FAILED')
  await rejectsCode(() => racingAdapter.test(), 'CONNECTION_FAILED')

  // 关闭会断开所有缓存的客户端。
  const fake = fakeRedisFactory()
  const adapter = redisAdapterOf(fake.module, { sslMode: 'disable' })
  await adapter.keyspace.scan({ database: '1', pattern: '*', cursor: '0', count: 10 })
  await adapter.keyspace.scan({ database: '2', pattern: '*', cursor: '0', count: 10 })
  await adapter.close()
  assert.equal(fake.instances.every(instance => instance.disconnects === 1), true)
})

test('Redis（假驱动，未实测）：连接测试的版本解析、abort 与元数据方法', async () => {
  // INFO 里没有 redis_version：回落成 'Redis'。
  const noVersion = fakeRedisFactory({ methods: { async info() { return 'role:master\r\n' } } })
  const noVersionAdapter = redisAdapterOf(noVersion.module, { sslMode: 'disable' })
  const quiet = await noVersionAdapter.test()
  assert.equal(quiet.serverVersion, 'Redis')
  assert.equal(quiet.database, '0')
  await noVersionAdapter.close()

  // 预中止：CANCELLED，不建立连接。
  const preAborted = new AbortController()
  preAborted.abort()
  const idle = fakeRedisFactory()
  const idleAdapter = redisAdapterOf(idle.module, { sslMode: 'disable' })
  await rejectsCode(() => idleAdapter.test(preAborted.signal), 'CANCELLED')
  assert.equal(idle.instances.length, 0)
  await idleAdapter.close()

  // PING 之后中止：仍算取消。
  const controller = new AbortController()
  const abortFake = fakeRedisFactory({
    methods: {
      async ping() {
        controller.abort()
        return 'PONG'
      },
    },
  })
  const abortAdapter = redisAdapterOf(abortFake.module, { sslMode: 'disable' })
  await rejectsCode(() => abortAdapter.test(controller.signal), 'CANCELLED')
  await abortAdapter.close()

  // 库列表固定 0–15；不支持的 SQL 类操作统一报错。
  const metadata = fakeRedisFactory()
  const metadataAdapter = redisAdapterOf(metadata.module, { sslMode: 'disable' })
  const databases = await metadataAdapter.listDatabases()
  assert.equal(databases.length, 16)
  assert.deepEqual(databases[0], { name: '0' })
  assert.deepEqual(databases.at(-1), { name: '15' })
  for (const call of [
    () => metadataAdapter.listTables({ database: '0' }),
    () => metadataAdapter.describe({ database: '0', table: 'k' }),
    () => metadataAdapter.runStatements({
      statements: [{ sql: 'SELECT 1' }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 100,
    }),
  ]) {
    const failure = await rejectsCode(call, 'UNSUPPORTED_OPERATION')
    assert.match(failure.message, /不支持该操作/)
  }
  await metadataAdapter.close()
})

// ---------------------------------------------------------------------------
// Redis：结构化写（假驱动，未实测）——只补计数与库号校正分支
// ---------------------------------------------------------------------------

test('Redis（假驱动，未实测）：写操作的计数、SET 类型冲突与库号校正失败', async () => {
  const fake = fakeRedisFactory({
    call: async (client, tokens) => {
      if (tokens[0] === 'DEL') return 3
      if (tokens[0] === 'SET') return 'OK'
      return null
    },
    types: { 'hash:1': 'hash' },
  })
  const adapter = redisAdapterOf(fake.module, { sslMode: 'disable' })

  // 数值回复 → affected 就是回复值。
  assert.deepEqual(await adapter.keyspace.write({ op: 'del', key: 'k', timeoutMs: 1000 }), { affected: 3 })
  assert.deepEqual(fake.instances[0].calls.at(-1), ['DEL', 'k'])

  // 非数值回复（SET 的 OK）→ affected 0；不存在的键允许写入。
  assert.deepEqual(await adapter.keyspace.write({ op: 'set', key: 'new:1', value: 'v', timeoutMs: 1000 }), { affected: 0 })
  assert.deepEqual(fake.instances[0].calls.at(-1), ['SET', 'new:1', 'v'])

  // 已存在的非 string 键：SET 被拒绝且不下发。
  const conflict = await rejectsCode(
    () => adapter.keyspace.write({ op: 'set', key: 'hash:1', value: 'v', timeoutMs: 1000 }),
    'CONFLICT',
  )
  assert.match(conflict.message, /hash:1/)
  assert.equal(fake.instances[0].calls.some(tokens => tokens[0] === 'SET' && tokens[1] === 'hash:1'), false)

  // 已经中止：写路径直接 CANCELLED，不发命令。
  const preAborted = new AbortController()
  preAborted.abort()
  await rejectsCode(() => adapter.keyspace.write({
    op: 'del',
    key: 'k',
    timeoutMs: 1000,
    signal: preAborted.signal,
  }), 'CANCELLED')
  await adapter.close()

  // 缓存客户端停在别的库且没有 select()：拒绝继续执行，而不是打到错误的库。
  const stuck = fakeRedisFactory({ condition: { select: 3 }, without: ['select'] })
  const stuckAdapter = redisAdapterOf(stuck.module, { sslMode: 'disable', database: '0' })
  const stuckFailure = await rejectsCode(
    () => stuckAdapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 }),
    'CONNECTION_FAILED',
  )
  assert.match(stuckFailure.message, /停在别的库上/)
  assert.equal(stuckFailure.field, 'database')
  await stuckAdapter.close()
})

test('Redis（假驱动，未实测）：pipeline 的扁平回复与 ready 事件清理错误缓存', async () => {
  // pipeline.exec 返回扁平数组（不是 [error, value] 对）时按元素本身取值。
  const flatPipeline = fakeRedisFactory({
    methods: { async scan() { return ['0', ['a', 'b']] } },
    pipelineExec: async () => ['string', 250, 'list', -1],
  })
  const flatAdapter = redisAdapterOf(flatPipeline.module, { sslMode: 'disable' })
  assert.deepEqual(
    (await flatAdapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 })).keys,
    [
      { key: 'a', type: 'string', ttlMs: 250 },
      { key: 'b', type: 'list', ttlMs: -1 },
    ],
  )
  await flatAdapter.close()

  // error 事件写入根因后，ready 事件清掉它：后续通用文案不再还原成旧错误。
  const fake = fakeRedisFactory({
    emitOnConnect: {
      event: 'ready',
      error: undefined,
    },
    call: async () => {
      throw new Error('Connection is closed')
    },
  })
  const adapter = redisAdapterOf(fake.module, { sslMode: 'disable' })
  const failure = await rejectsAsync(() => adapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 }))
  assert.equal(failure.code, 'CONNECTION_FAILED')
  await adapter.close()
})

// ---------------------------------------------------------------------------
// SQLite：适配器（真实 node:sqlite / 假 worker 注入）
// ---------------------------------------------------------------------------

/** 假 SQLite worker：记录请求；terminate 时拒绝所有挂起请求，模拟真实线程终止。 */
function fakeSqliteWorker(handler) {
  const requests = []
  const pending = new Set()
  let terminated = 0
  let lostListener
  const worker = {
    request(message, timeoutMs) {
      requests.push({ ...message, timeoutMs })
      const result = handler(message, { requests, worker })
      if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
        return new Promise((resolve, reject) => {
          pending.add(reject)
          result.then(
            value => {
              pending.delete(reject)
              resolve(value)
            },
            error => {
              pending.delete(reject)
              reject(error)
            },
          )
        })
      }
      return Promise.resolve(result)
    },
    async terminate() {
      terminated += 1
      for (const reject of [...pending]) {
        pending.delete(reject)
        reject(new Error('SQLite worker 已终止'))
      }
    },
    onLost(listener) {
      lostListener = listener
    },
  }
  return {
    worker,
    requests,
    get terminated() {
      return terminated
    },
    lose() {
      lostListener?.(new Error('boom'))
    },
  }
}

/** 用假 worker 建一个 SQLite 适配器。 */
function sqliteAdapterWithWorker(fake, overrides = {}, deps = {}) {
  return createSqliteAdapter(
    record('s1', 'sqlite', { host: '/tmp/ignored.db', allowWrites: true, ...overrides }),
    { createSqliteWorker: () => fake.worker, ...deps },
  )
}

/** 语句执行选项。 */
function statementsOf(statements, extra = {}) {
  const list = Array.isArray(statements) ? statements : [{ sql: statements }]
  return {
    statements: list,
    useTransaction: false,
    stopOnError: true,
    maxRows: 10,
    timeoutMs: 5000,
    ...extra,
  }
}

test('SQLite（假 worker，未实测线程）：打开失败的映射、空路径、无法启动与关闭后调用', async () => {
  // 打开失败且错误表明「文件打不开」→ SQLITE_NOT_FOUND + 路径提示。
  const missing = fakeSqliteWorker(message => {
    if (message.op === 'open') {
      const error = new Error('unable to open database file')
      error.code = 'SQLITE_CANTOPEN'
      throw error
    }
    return {}
  })
  const missingAdapter = sqliteAdapterWithWorker(missing)
  const missingFailure = await rejectsAsync(() => missingAdapter.test())
  assert.equal(missingFailure.code, 'SQLITE_NOT_FOUND')
  assert.match(missingFailure.message, /SQLite 数据库文件不存在或无法打开/)
  assert.match(String(missingFailure.hint), /检查连接里填写的文件路径/)
  assert.equal(missing.terminated >= 1, true, '打开失败必须丢弃 worker')
  await missingAdapter.close()

  // 其它打开错误按驱动错误包装。
  const broken = fakeSqliteWorker(message => {
    if (message.op === 'open') throw new Error('disk I/O error')
    return {}
  })
  const brokenAdapter = sqliteAdapterWithWorker(broken)
  const brokenFailure = await rejectsAsync(() => brokenAdapter.test())
  assert.equal(brokenFailure.code, 'QUERY_FAILED')
  await brokenAdapter.close()

  // 无法启动 worker 线程 → DRIVER_UNAVAILABLE。
  const noThread = createSqliteAdapter(record('s2', 'sqlite', { host: '/tmp/x.db' }), {
    createSqliteWorker: () => {
      throw new Error('worker 不可用')
    },
  })
  const spawnFailure = await rejectsAsync(() => noThread.test())
  assert.equal(spawnFailure.code, 'DRIVER_UNAVAILABLE')
  assert.match(String(spawnFailure.detail), /worker 不可用/)
  await noThread.close()

  // host 只有空白：拒绝，且不启动 worker。
  let spawned = 0
  const emptyHost = createSqliteAdapter(record('s3', 'sqlite', { host: '   ' }), {
    createSqliteWorker: () => {
      spawned += 1
      return fakeSqliteWorker(() => ({})).worker
    },
  })
  const hostFailure = await rejectsAsync(() => emptyHost.test())
  assert.equal(hostFailure.code, 'INVALID_INPUT')
  assert.equal(hostFailure.field, 'host')
  assert.equal(spawned, 0)
  await emptyHost.close()

  // 关闭后调用：CONNECTION_FAILED；close 幂等。
  const closed = fakeSqliteWorker(() => ({}))
  const closedAdapter = sqliteAdapterWithWorker(closed)
  assert.equal((await closedAdapter.test()).database, 'main')
  await closedAdapter.close()
  await closedAdapter.close()
  await rejectsCode(() => closedAdapter.test(), 'CONNECTION_FAILED')
  await rejectsCode(() => closedAdapter.runStatements(statementsOf('SELECT 1')), 'CONNECTION_FAILED')
})

test('SQLite（假 worker，未实测线程）：worker 载荷归一化（列名 / 行形状 / 计数 / 未知载荷）', async () => {
  const fake = fakeSqliteWorker(message => {
    if (message.op === 'open') return {}
    if (message.op !== 'statement') return {}
    const sql = String(message.sql)
    if (sql === 'select odd') {
      return { kind: 'rows', columns: [{}, { name: 'b', dataType: 7 }, { name: '' }], rows: [[1], 2], truncated: 'yes' }
    }
    if (sql === 'select trunc') return { kind: 'rows', columns: [], rows: [[1], [2]], truncated: true }
    if (sql === 'select bare') return { kind: 'rows' }
    if (sql === 'select weird') return 'not-a-payload'
    if (sql === 'write string') return { kind: 'write', affectedRows: 'x' }
    if (sql === 'write number') return { kind: 'write', affectedRows: 3 }
    if (sql === 'write nan') return { kind: 'write', affectedRows: Number.NaN }
    if (sql === 'write bare') return { kind: 'write' }
    return { kind: 'rows', columns: [], rows: [], truncated: false }
  })
  const adapter = sqliteAdapterWithWorker(fake)

  const odd = await adapter.runStatements(statementsOf('select odd'))
  assert.equal(odd[0].ok, true)
  assert.deepEqual(odd[0].columns.map(column => column.name), ['column_1', 'b', 'column_3'])
  assert.deepEqual(odd[0].columns.map(column => column.dataType), ['', '', ''])
  assert.deepEqual(odd[0].rows, [[1], [2]])
  assert.equal('hasMore' in odd[0], false, "truncated 只认布尔 true")

  const trunc = await adapter.runStatements(statementsOf('select trunc', { maxRows: 2 }))
  assert.deepEqual(trunc[0].rows, [[1], [2]])
  assert.equal(trunc[0].hasMore, true)

  const bare = await adapter.runStatements(statementsOf('select bare'))
  assert.deepEqual(bare[0].columns, [])
  assert.deepEqual(bare[0].rows, [])
  assert.equal(bare[0].rowCount, 0)

  const weird = await adapter.runStatements(statementsOf('select weird'))
  assert.equal(weird[0].affectedRows, 0)

  const writeString = await adapter.runStatements(statementsOf('write string'))
  assert.equal(writeString[0].affectedRows, 0)
  const writeNumber = await adapter.runStatements(statementsOf('write number'))
  assert.equal(writeNumber[0].affectedRows, 3)
  const writeNan = await adapter.runStatements(statementsOf('write nan'))
  assert.equal(writeNan[0].affectedRows, 0)
  const writeBare = await adapter.runStatements(statementsOf('write bare'))
  assert.equal(writeBare[0].affectedRows, 0)

  // 每条请求都带超时毫秒；maxRows 为负时归零。
  assert.equal(fake.requests.every(request => typeof request.timeoutMs === 'number'), true)
  await adapter.runStatements(statementsOf('select odd', { maxRows: -5 }))
  assert.equal(fake.requests.at(-1).maxRows, 0)
  await adapter.close()
})

test('SQLite（假 worker，未实测线程）：describe 的 BigInt / 隐藏列 / 复合外键 / 索引与空列表回落', async () => {
  const fake = fakeSqliteWorker(message => {
    if (message.op !== 'statement') return {}
    const sql = String(message.sql)
    if (sql.startsWith('PRAGMA database_list')) {
      return {
        kind: 'rows',
        columns: [{ name: 'seq' }, { name: 'name' }, { name: 'file' }],
        rows: [[0n, 'main', ''], [1n, '', ''], [2n]],
        truncated: false,
      }
    }
    if (sql.startsWith('PRAGMA table_xinfo')) {
      return {
        kind: 'rows',
        columns: [
          { name: 'cid' }, { name: 'name' }, { name: 'type' }, { name: 'notnull' },
          { name: 'dflt_value' }, { name: 'pk' }, { name: 'hidden' },
        ],
        rows: [
          [10n, 'id', 'INTEGER', 0n, null, 1n, 0n],
          [11n, 'safe', 'INTEGER', 1n, 9007199254740991n, 0n, 0n],
          [12n, 'unsafe', 'INTEGER', 0n, 9007199254740993n, 0n, 0n],
          [13n, 'genv', 'TEXT', 0n, null, 0n, 2n],
          [14n, 'gens', 'TEXT', 0n, null, 0n, 3n],
          [15n, 'hidden1', 'TEXT', 0n, null, 0n, 1n],
          [16n, '', 'TEXT', 0n, null, 0n, 0n],
        ],
        truncated: false,
      }
    }
    if (sql.startsWith('PRAGMA index_list')) {
      return {
        kind: 'rows',
        columns: [{ name: 'seq' }, { name: 'name' }, { name: 'unique' }, { name: 'origin' }, { name: 'partial' }],
        rows: [
          [0n, 'idx_unique', 1n, 'c', 0n],
          [1n, 'idx_pk', 0n, 'pk', 0n],
          [2n, '', 0n, 'c', 0n],
        ],
        truncated: false,
      }
    }
    if (sql.startsWith('PRAGMA index_info')) {
      const isUnique = sql.includes('idx_unique')
      return {
        kind: 'rows',
        columns: [{ name: 'seqno' }, { name: 'cid' }, { name: 'name' }],
        rows: isUnique ? [[0n, 0n, 'a'], [1n, 1n, null]] : [],
        truncated: false,
      }
    }
    if (sql.startsWith('PRAGMA foreign_key_list')) {
      return {
        kind: 'rows',
        columns: [{ name: 'id' }, { name: 'seq' }, { name: 'table' }, { name: 'from' }, { name: 'to' }],
        rows: [
          [-1n, 0n, 'skipped', 'a', 'b'],
          [0n, 0n, 'parent', 'a', 'id'],
          [0n, 1n, 'parent', 'b', 'code'],
        ],
        truncated: false,
      }
    }
    if (sql.includes('sqlite_master')) {
      return {
        kind: 'rows',
        columns: [{ name: 'sql' }],
        rows: [['CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT)']],
        truncated: false,
      }
    }
    return { kind: 'rows', columns: [], rows: [], truncated: false }
  })
  const adapter = sqliteAdapterWithWorker(fake)

  const description = await adapter.describe({ table: 'child' })
  assert.deepEqual(description.columns.map(column => column.name), ['id', 'safe', 'unsafe', 'genv', 'gens'])
  assert.equal(description.columns[0].key, 'PK')
  assert.equal(description.columns[0].nullable, true)
  assert.equal(description.columns[1].nullable, false)
  // BigInt 默认值：安全范围转 number，超出范围保留字符串。
  assert.equal(description.columns[1].defaultValue, 9007199254740991)
  assert.equal(description.columns[2].defaultValue, '9007199254740993')
  assert.equal(description.columns[3].extra, 'generated virtual')
  assert.equal(description.columns[4].extra, 'generated stored')
  assert.deepEqual(description.columns.map(column => column.position), [10, 11, 12, 13, 14])

  // 索引：唯一 / 主键标记，表达式索引的列名跳过。
  assert.deepEqual(description.indexes, [
    { name: 'idx_unique', unique: true, primary: false, columns: ['a'] },
    { name: 'idx_pk', unique: false, primary: true, columns: [] },
  ])

  // 复合外键按 id 合成一条；id 为负的行跳过。
  assert.deepEqual(description.foreignKeys, [
    { name: 'fk_0', columns: ["a", 'b'], refTable: 'parent', refColumns: ['id', 'code'] },
  ])
  assert.deepEqual(description.options, { autoincrement: true })

  // database_list 里空名字被过滤。
  assert.deepEqual(await adapter.listDatabases(), [{ name: 'main' }])
  await adapter.close()

  // PRAGMA database_list 返回空行：回落成 main。
  const empty = fakeSqliteWorker(message => (message.op === 'open'
    ? {}
    : { kind: 'rows', columns: [{ name: 'seq' }, { name: 'name' }], rows: [], truncated: false }))
  const emptyAdapter = sqliteAdapterWithWorker(empty)
  assert.deepEqual(await emptyAdapter.listDatabases(), [{ name: 'main' }])
  await emptyAdapter.close()
})

test('SQLite（假 worker，未实测线程）：中止 / 取消在各阶段的语义', async () => {
  // 1) 预中止：直接 CANCELLED，不启动 worker。
  const preAborted = new AbortController()
  preAborted.abort()
  const untouched = fakeSqliteWorker(() => ({}))
  const untouchedAdapter = sqliteAdapterWithWorker(untouched)
  await rejectsCode(() => untouchedAdapter.test(preAborted.signal), 'CANCELLED')
  assert.equal(untouched.requests.length, 0)
  await untouchedAdapter.close()

  // 2) 打开过程中中止：丢弃刚建好的 worker 并报 CANCELLED。
  const controller = new AbortController()
  let releaseOpen = () => {}
  const openGate = new Promise(resolve => {
    releaseOpen = resolve
  })
  const opening = fakeSqliteWorker(message => {
    if (message.op === 'open') return openGate.then(() => ({}))
    return {}
  })
  const openingAdapter = sqliteAdapterWithWorker(opening)
  const pendingOpen = openingAdapter.test(controller.signal)
  while (opening.requests.length === 0) {
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  controller.abort()
  releaseOpen()
  await rejectsCode(() => pendingOpen, 'CANCELLED')
  assert.equal(opening.terminated >= 1, true, '中止后必须丢弃 worker')
  await openingAdapter.close()

  // 3) 语句执行中中止：terminate 拒绝挂起请求，最终映射成 CANCELLED。
  const abortController = new AbortController()
  const hanging = fakeSqliteWorker(message => {
    if (message.op === 'open') return {}
    return new Promise(() => {})
  })
  const hangingAdapter = sqliteAdapterWithWorker(hanging)
  const pendingStatement = hangingAdapter.runStatements(statementsOf('SELECT 1', {
    signal: abortController.signal,
  }))
  setTimeout(() => abortController.abort(), 5)
  await rejectsCode(() => pendingStatement, 'CANCELLED')
  assert.equal(hanging.terminated >= 1, true)
  await hangingAdapter.close()

  // 4) 语句循环中中止：不再继续执行后续语句，也不补发 rollback。
  const loopController = new AbortController()
  const loop = fakeSqliteWorker(message => {
    if (message.op === 'open') return {}
    if (message.op === 'begin') return {}
    if (message.op === 'statement' && String(message.sql).includes('second')) {
      loopController.abort()
    }
    return { kind: 'write', affectedRows: 1 }
  })
  const loopAdapter = sqliteAdapterWithWorker(loop)
  await rejectsCode(() => loopAdapter.runStatements(statementsOf(
    [{ sql: 'first' }, { sql: 'second' }, { sql: 'third' }],
    { useTransaction: true, signal: loopController.signal },
  )), 'CANCELLED')
  assert.equal(loop.requests.some(request => request.op === 'statement' && request.sql === 'third'), false)
  assert.equal(loop.requests.some(request => request.op === 'rollback'), false)
  await loopAdapter.close()
})

test('SQLite（假 worker，未实测线程）：等待锁时取消、超时视为断连、只读兜底复位失败', async () => {
  // 1) 锁被占用时等待者被取消：从队列摘除并报 CANCELLED。
  const lockController = new AbortController()
  let releaseFirst = () => {}
  const firstGate = new Promise(resolve => {
    releaseFirst = resolve
  })
  const lock = fakeSqliteWorker(message => {
    if (message.op === 'open') return {}
    if (message.op === 'begin') return {}
    if (message.op === 'statement' && String(message.sql) === 'slow') return firstGate.then(() => ({ kind: 'write', affectedRows: 1 }))
    return { kind: 'write', affectedRows: 1 }
  })
  const lockAdapter = sqliteAdapterWithWorker(lock)
  const first = lockAdapter.runStatements(statementsOf('slow', { useTransaction: true }))
  // 等第一条进入事务（begin 与 statement 已入队）。
  while (!lock.requests.some(request => request.sql === 'slow')) {
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  const second = lockAdapter.runStatements(statementsOf('other', {
    useTransaction: true,
    signal: lockController.signal,
  }))
  setTimeout(() => lockController.abort(), 5)
  await rejectsCode(() => second, 'CANCELLED')
  releaseFirst()
  assert.equal((await first)[0].ok, true)
  await lockAdapter.close()

  // 2) 语句超时（TIMEOUT）：事务随连接失效，不再补发 rollback。
  const timedOut = fakeSqliteWorker(message => {
    if (message.op === 'open') return {}
    if (message.op === 'begin') return {}
    if (message.op === 'statement') {
      const error = new DbError('TIMEOUT', '查询超时，已终止 SQLite worker')
      throw error
    }
    return {}
  })
  const timedOutAdapter = sqliteAdapterWithWorker(timedOut)
  const timeoutResults = await timedOutAdapter.runStatements(statementsOf('SELECT 1', { useTransaction: true }))
  assert.equal(timeoutResults.length, 1)
  assert.equal(timeoutResults[0].ok, false)
  assert.equal(timeoutResults[0].error.code, 'TIMEOUT')
  assert.equal(timedOut.requests.some(request => request.op === 'rollback'), false)
  await timedOutAdapter.close()

  // 3) 只读兜底复位失败：丢弃 worker，已拿到的结果仍然返回。
  let queryOnlyCalls = 0
  const resetFails = fakeSqliteWorker(message => {
    if (message.op === 'open') return {}
    if (message.op === 'queryOnly') {
      queryOnlyCalls += 1
      if (queryOnlyCalls === 2) throw new Error('reset boom')
      return {}
    }
    if (message.op === 'statement') return { kind: 'rows', columns: [{ name: 'n' }], rows: [[1]], truncated: false }
    return {}
  })
  const resetAdapter = sqliteAdapterWithWorker(resetFails)
  const results = await resetAdapter.runStatements(statementsOf('SELECT 1', { readOnly: true }))
  assert.equal(results[0].ok, true)
  assert.deepEqual(results[0].rows, [[1]])
  assert.equal(queryOnlyCalls, 2)
  assert.equal(resetFails.terminated >= 1, true, '复位失败必须丢弃 worker')
  await resetAdapter.close()
})

test('SQLite（假 worker，未实测线程）：关闭时等待挂起的打开动作', async () => {
  let releaseOpen = () => {}
  const openGate = new Promise(resolve => {
    releaseOpen = resolve
  })
  const fake = fakeSqliteWorker(message => (message.op === 'open' ? openGate.then(() => ({})) : {}))
  const adapter = sqliteAdapterWithWorker(fake)
  const starting = adapter.test()
  // 让 openWorker 先挂起，再关闭：close 必须等打开动作收尾。
  while (fake.requests.length === 0) {
    await new Promise(resolve => setTimeout(resolve, 1))
  }
  const closing = adapter.close()
  releaseOpen()
  const info = await starting
  assert.equal(typeof info.serverVersion, 'string')
  await closing
  assert.equal(fake.terminated, 1)
})

// ---------------------------------------------------------------------------
// SQLite：真实 node:sqlite（临时目录 + 结束清理）
// ---------------------------------------------------------------------------

/** 建一个真实 SQLite 临时库并返回适配器与清理函数。 */
async function realSqliteHarness(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cov-sqlite-'))
  const file = join(dir, options.fileName ?? 'test.db')
  const adapter = createSqliteAdapter(record('s1', 'sqlite', {
    host: file,
    allowWrites: options.allowWrites !== false,
  }))
  return {
    dir,
    file,
    adapter,
    async cleanup() {
      await adapter.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('SQLite（真实库）：describe 覆盖生成列 / 复合外键 / 表达式索引 / AUTOINCREMENT / FTS 隐藏列', async () => {
  const { adapter, cleanup } = await realSqliteHarness()
  try {
    const created = await adapter.runStatements(statementsOf([
      { sql: "CREATE TABLE parent (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL DEFAULT 'x')" },
      {
        sql: `CREATE TABLE child (
          id INTEGER PRIMARY KEY,
          a INTEGER,
          b INTEGER,
          note TEXT DEFAULT 1,
          gv INTEGER GENERATED ALWAYS AS (a + b) VIRTUAL,
          gs TEXT GENERATED ALWAYS AS (a || b) STORED,
          FOREIGN KEY (a, b) REFERENCES parent (id, code)
        )`,
      },
      { sql: 'CREATE UNIQUE INDEX idx_child_a ON child(a)' },
      { sql: 'CREATE INDEX idx_expr ON child(lower(note))' },
      { sql: 'CREATE VIEW v_child AS SELECT a FROM child' },
      { sql: 'CREATE VIRTUAL TABLE ft USING fts5(title, body)' },
    ], { useTransaction: true }))
    assert.deepEqual(created.map(item => item.ok), [true, true, true, true, true, true])

    const child = await adapter.describe({ table: 'child' })
    assert.deepEqual(child.columns.map(column => column.name), ['id', 'a', 'b', 'note', 'gv', 'gs'])
    assert.equal(child.columns[0].key, 'PK')
    assert.equal(child.columns[0].dataType, 'INTEGER')
    const byName = new Map(child.columns.map(column => [column.name, column]))
    assert.equal(byName.get('gv').extra, 'generated virtual')
    assert.equal(byName.get('gs').extra, 'generated stored')
    assert.equal(String(byName.get('note').defaultValue), '1')
    const uniqueIndex = child.indexes.find(index => index.name === 'idx_child_a')
    assert.deepEqual(uniqueIndex, { name: 'idx_child_a', unique: true, primary: false, columns: ['a'] })
    // 表达式索引没有列名：columns 为空。
    assert.deepEqual(child.indexes.find(index => index.name === 'idx_expr').columns, [])
    assert.equal(child.foreignKeys.length, 1)
    assert.deepEqual(child.foreignKeys[0].columns, ['a', 'b'])
    assert.deepEqual(child.foreignKeys[0].refColumns, ['id', 'code'])
    assert.equal(child.foreignKeys[0].refTable, 'parent')
    assert.equal(child.foreignKeys[0].name, 'fk_0')
    assert.deepEqual(child.options, {})

    // AUTOINCREMENT 从建表语句识别。
    assert.deepEqual((await adapter.describe({ table: 'parent' })).options, { autoincrement: true })

    // FTS5 的隐藏列（ft / rank）不对外展示。
    assert.deepEqual(
      (await adapter.describe({ table: 'ft' })).columns.map(column => column.name),
      ['title', 'body'],
    )

    // 表和视图都在 listTables 里出现，kind 可区分。
    const tables = await adapter.listTables({})
    const kinds = new Map(tables.map(table => [table.name, table.kind]))
    assert.equal(kinds.get('parent'), 'table')
    assert.equal(kinds.get('v_child'), 'view')
    assert.equal(kinds.has('sqlite_sequence'), false)
    assert.deepEqual(
      (await adapter.listTables({ like: 'v_%' })).map(table => table.name),
      ['v_child'],
    )
    // LIKE 过滤大小写不敏感，空 like 不过滤。
    assert.deepEqual(
      (await adapter.listTables({ like: '   ' })).map(table => table.name).includes('v_child'),
      true,
    )

    // 库、schema、版本。
    assert.deepEqual(await adapter.listDatabases(), [{ name: 'main' }])
    assert.deepEqual(await adapter.listSchemas(), [{ name: 'main' }])
    const info = await adapter.test()
    assert.equal(info.database, 'main')
    assert.equal(info.serverVersion.startsWith('3.'), true)
  } finally {
    await cleanup()
  }
})

test('SQLite（真实库）：文件缺失 / 目录路径 / 空文件与只读连接', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cov-sqlite-'))
  try {
    // 不存在的文件 + 只读连接：不自动创建，报 SQLITE_NOT_FOUND。
    // 注意 allowWrites 必须显式 false：默认 true 会创建新文件，测试就测不到只读打开失败。
    const missing = createSqliteAdapter(record('s1', 'sqlite', { host: join(dir, 'missing.db'), allowWrites: false }))
    const failure = await rejectsAsync(() => missing.test())
    assert.equal(failure.code, 'SQLITE_NOT_FOUND')
    assert.match(String(failure.hint), /只读连接不会自动创建新文件/)
    await missing.close()

    // 不是数据库的普通文件：打开能过，元数据查询失败并映射成 QUERY_FAILED。
    const corruptFile = join(dir, 'corrupt.db')
    writeFileSync(corruptFile, 'this is definitely not a sqlite database\n'.repeat(40))
    const corrupt = createSqliteAdapter(record('s2', 'sqlite', { host: corruptFile }))
    const corruptFailure = await rejectsAsync(() => corrupt.listTables({}))
    assert.equal(corruptFailure.code, 'QUERY_FAILED')
    await corrupt.close()

    // 空文件：SQLite 视为新库，可以正常打开。
    const emptyFile = join(dir, 'empty.db')
    writeFileSync(emptyFile, '')
    const empty = createSqliteAdapter(record('s3', 'sqlite', { host: emptyFile }))
    assert.equal((await empty.test()).serverVersion.startsWith('3.'), true)
    await empty.close()

    // 只读连接（allowWrites 不为 true）拒绝写入，读正常。
    const readOnlyFile = join(dir, 'readonly.db')
    const writer = createSqliteAdapter(record('s4', 'sqlite', { host: readOnlyFile, allowWrites: true }))
    await writer.runStatements(statementsOf('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)'))
    await writer.close()

    // 同样必须显式 allowWrites:false：工厂默认 true，否则打开的是可写连接，测不到只读拒绝。
    const reader = createSqliteAdapter(record('s5', 'sqlite', { host: readOnlyFile, allowWrites: false }))
    const denied = await reader.runStatements(statementsOf("INSERT INTO t (v) VALUES ('x')"))
    assert.equal(denied[0].ok, false)
    assert.match(denied[0].error.message, /readonly/i)
    const readable = await reader.runStatements(statementsOf('SELECT count(*) AS c FROM t'))
    assert.deepEqual(readable[0].rows, [[0]])
    await reader.close()

    // describe 的非法标识符（控制字符 / 空串）由标识符校验拦下。
    const invalidTable = createSqliteAdapter(record('s6', 'sqlite', { host: readOnlyFile, allowWrites: false }))
    try {
      for (const table of ['bad\u0000name', '   ']) {
        const failure = await rejectsAsync(() => invalidTable.describe({ table }))
        assert.equal(failure.code, 'INVALID_INPUT')
      }
    } finally {
      await invalidTable.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('SQLite（真实库）：大整数默认值与 TEXT / BLOB 读写，结束清理不留文件', async () => {
  const { dir, adapter, cleanup } = await realSqliteHarness()
  try {
    await adapter.runStatements(statementsOf([
      { sql: 'CREATE TABLE big (id INTEGER PRIMARY KEY, v INTEGER, t TEXT, b BLOB)' },
    ], { useTransaction: true }))
    const inserted = await adapter.runStatements(statementsOf(
      "INSERT INTO big (id, v, t, b) VALUES (1, '9007199254740993', '中文', x'00ff')",
    ))
    assert.equal(inserted[0].ok, true)
    assert.equal(inserted[0].affectedRows, 1)

    const rows = await adapter.runStatements(statementsOf('SELECT id, v, t, b FROM big'))
    assert.equal(rows[0].ok, true)
    // 超安全范围的整数按字符串无损返回。
    assert.equal(rows[0].rows[0][1], '9007199254740993')
    assert.equal(rows[0].rows[0][2], '中文')
    const blob = rows[0].rows[0][3]
    assert.equal(blob.type, 'binary')
    assert.equal(blob.bytes, 2)
    assert.equal(blob.base64, Buffer.from([0, 255]).toString('base64'))

    // 布尔 / undefined / 非法 Date 作为绑定参数时被归一。
    const bound = await adapter.runStatements({
      statements: [{ sql: 'SELECT ?, ?, ?', params: [true, undefined, new Date(Number.NaN)] }],
      useTransaction: false,
      stopOnError: true,
      maxRows: 10,
      timeoutMs: 5000,
    })
    assert.deepEqual(bound[0].rows, [[1, null, null]])
  } finally {
    await adapter.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// sqlite-worker：直接驱动真实 worker 协议
// ---------------------------------------------------------------------------

test('sqlite-worker：真实 worker 协议的 open / statement / exec / begin / commit / 错误载荷', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cov-worker-'))
  const file = join(dir, 'worker.db')
  const workerUrl = new URL('../src/host/drivers/sqlite-worker.mjs', import.meta.url)
  const worker = new Worker(workerUrl)
  const waiters = new Map()
  let seq = 0
  worker.on('message', message => {
    const waiter = waiters.get(message.id)
    if (waiter !== undefined) {
      waiters.delete(message.id)
      waiter(message)
    }
  })
  const request = message => {
    seq += 1
    const id = seq
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`worker 回复超时：${String(message.op)}`)), 5000)
      waiters.set(id, reply => {
        clearTimeout(timer)
        resolve(reply)
      })
      worker.postMessage({ ...message, id })
    })
  }
  try {
    // 未 open 就执行语句：SQLITE_CLOSED。
    const closed = await request({ op: 'statement', sql: 'SELECT 1' })
    assert.equal(closed.ok, false)
    assert.equal(closed.error.code, 'SQLITE_CLOSED')

    // 忽略非对象 / 缺 id 的消息：后续请求仍正常。
    worker.postMessage('not-a-record')
    worker.postMessage({ op: 'statement', sql: 'SELECT 1' })

    // 空文件路径：SQLITE_CANTOPEN。
    const noFile = await request({ op: 'open', file: '' })
    assert.equal(noFile.ok, false)
    assert.equal(noFile.error.code, 'SQLITE_CANTOPEN')
    assert.match(noFile.error.message, /缺少数据库文件路径/)

    assert.equal((await request({ op: 'open', file, readOnly: false })).ok, true)

    // 空 SQL：SQLITE_ERROR。
    const blank = await request({ op: 'statement', sql: '   ' })
    assert.equal(blank.ok, false)
    assert.equal(blank.error.code, 'SQLITE_ERROR')
    assert.match(blank.error.message, /不能为空/)

    // DDL / DML：无结果列时回 affectedRows。
    assert.deepEqual(
      (await request({ op: 'statement', sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER)' })).result,
      { kind: 'write', affectedRows: 0 },
    )
    const inserted = await request({ op: 'statement', sql: 'INSERT INTO t (id, v) VALUES (1, 5), (2, 9007199254740993)' })
    assert.deepEqual(inserted.result, { kind: 'write', affectedRows: 2 })

    // 有结果列：多读一行判断 truncated；超范围整数按字符串。
    const page = await request({ op: 'statement', sql: 'SELECT id, v FROM t ORDER BY id', maxRows: 1 })
    assert.equal(page.result.kind, 'rows')
    assert.equal(page.result.truncated, true)
    assert.deepEqual(page.result.rows, [[1, 5]])
    assert.deepEqual(page.result.columns.map(column => column.name), ['id', 'v'])
    assert.equal(page.result.columns[1].dataType, 'INTEGER')

    // maxRows 为 0 / 非数字：一行都不返回，直接 truncated。
    for (const maxRows of [0, 'x']) {
      const none = await request({ op: 'statement', sql: 'SELECT id FROM t', maxRows })
      assert.deepEqual(none.result.rows, [])
      assert.equal(none.result.truncated, true)
    }

    // 参数归一：布尔 / undefined / 合法与非法 Date。
    const params = await request({
      op: 'statement',
      sql: 'SELECT ? AS a, ? AS b, ? AS c, ? AS d',
      params: [true, undefined, new Date('2020-01-02T03:04:05.000Z'), new Date(Number.NaN)],
      maxRows: 5,
    })
    assert.deepEqual(params.result.rows, [[1, null, '2020-01-02T03:04:05.000Z', null]])

    // exec：多语句执行。
    assert.deepEqual((await request({ op: 'exec', sql: 'INSERT INTO t (id, v) VALUES (3, 7); INSERT INTO t (id, v) VALUES (4, 8)' })).result, {})

    // 事务：readOnly 的延迟 BEGIN + rollback 丢弃写入。
    assert.equal((await request({ op: 'begin', readOnly: true })).ok, true)
    await request({ op: 'statement', sql: 'INSERT INTO t (id, v) VALUES (5, 9)' })
    assert.equal((await request({ op: 'rollback' })).ok, true)
    const afterRollback = await request({ op: 'statement', sql: 'SELECT count(*) AS c FROM t', maxRows: 5 })
    // 建表后已插入 (1,5)、(2,…)，exec 又插入 (3,7)、(4,8) → 共 4 行；事务里的 (5,9) 被 rollback 丢弃。
    assert.deepEqual(afterRollback.result.rows, [[4]])

    // queryOnly：打开后连普通语句也被拒绝写入。
    assert.equal((await request({ op: 'queryOnly', value: true })).ok, true)
    const readonly = await request({ op: 'statement', sql: 'INSERT INTO t (id, v) VALUES (6, 1)' })
    assert.equal(readonly.ok, false)
    assert.equal(readonly.error.code, 'SQLITE_READONLY')
    assert.equal((await request({ op: 'queryOnly', value: false })).ok, true)

    // 没有事务时 commit：SQLITE_ERROR。
    const badCommit = await request({ op: 'commit' })
    assert.equal(badCommit.ok, false)
    assert.equal(badCommit.error.code, 'SQLITE_ERROR')

    // 未知 op：错误载荷带可读文案。
    const unknown = await request({ op: 'drop-everything' })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error.code, 'SQLITE_ERROR')
    assert.match(unknown.error.message, /未知的 SQLite worker 操作/)

    // 唯一的整数主键超出 2^53 时同样按字符串读出。
    await request({ op: 'statement', sql: 'INSERT INTO t (id, v) VALUES (9007199254740993, 1)' })
    const huge = await request({ op: 'statement', sql: 'SELECT id FROM t WHERE v = 1 ORDER BY id DESC', maxRows: 5 })
    assert.equal(huge.result.rows[0][0], '9007199254740993')

    // close：回结果后线程自行退出。
    const exited = new Promise(resolve => worker.once('exit', resolve))
    assert.deepEqual((await request({ op: 'close' })).result, {})
    assert.equal(await exited, 0)
  } finally {
    await worker.terminate().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite-worker：作为普通脚本运行时报错退出', async () => {
  const workerUrl = new URL('../src/host/drivers/sqlite-worker.mjs', import.meta.url)
  const result = spawnSync(process.execPath, [fileURLToPath(workerUrl)], { encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /必须作为 worker_threads 的 Worker 运行/)
})

// ---------------------------------------------------------------------------
// sqlite-create：路径 / 确认 / 敏感目录 / 覆盖与 IO 错误
// ---------------------------------------------------------------------------

test('sqlite-create：路径与确认校验、敏感目录与符号链接绕过、已存在不覆盖', async () => {
  for (const path of [undefined, null, 42, '', '   ']) {
    const result = await createSqliteFile(path, true)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'INVALID_INPUT')
    assert.equal(result.error.field, 'path')
  }

  const unconfirmed = await createSqliteFile('anything.db', undefined)
  assert.equal(unconfirmed.ok, false)
  assert.equal(unconfirmed.error.code, 'CONFIRM_MISMATCH')
  assert.equal(unconfirmed.error.field, 'confirm')

  // 敏感目录：直接命中与 `~` 展开后命中都拒绝。
  for (const path of [
    join(homedir(), '.ssh', 'evil.sqlite'),
    join(homedir(), '.aws', 'evil.sqlite'),
    join(homedir(), '.dsh', 'evil.sqlite'),
    '/etc/evil.sqlite',
    '/usr/local/evil.sqlite',
    '~/.ssh/evil.sqlite',
  ]) {
    const result = await createSqliteFile(path, true)
    assert.equal(result.ok, false, path)
    assert.equal(result.error.code, 'INVALID_INPUT', path)
    assert.match(result.error.message, /敏感目录/, path)
  }

  const dir = mkdtempSync(join(tmpdir(), 'dsh-cov-create-'))
  try {
    // 符号链接指向敏感目录：按真实路径判断，仍拒绝。
    const link = join(dir, 'link-to-etc')
    symlinkSync('/etc', link)
    const viaLink = await createSqliteFile(join(link, 'evil.sqlite'), true)
    assert.equal(viaLink.ok, false)
    assert.equal(viaLink.error.code, 'INVALID_INPUT')
    assert.match(viaLink.error.message, /敏感目录/)

    // 正常路径：自动建父目录，文件 0600 且是合法 SQLite 库。
    const target = join(dir, 'nested', 'deep', 'app.sqlite')
    const created = await createSqliteFile(target, true)
    assert.deepEqual(created, { ok: true, path: target })
    assert.equal(statSync(target).mode & 0o777, 0o600)
    const database = new DatabaseSync(target)
    database.close()

    // 已存在的文件：不覆盖、内容不变。
    writeFileSync(target, 'keep-me')
    const existing = await createSqliteFile(target, true)
    assert.equal(existing.ok, false)
    assert.equal(existing.error.code, 'INVALID_INPUT')
    assert.match(existing.error.message, /文件已存在/)
    const kept = new DatabaseSync(target, { readOnly: true })
    kept.close()
    assert.equal(statSync(target).size, 7, '已存在的文件内容不被覆盖')

    // 路径指向目录：`wx` 失败并归到「已存在」。
    const asDir = join(dir, 'a-directory')
    mkdirSync(asDir)
    const directoryResult = await createSqliteFile(asDir, true)
    assert.equal(directoryResult.ok, false)
    assert.equal(directoryResult.error.code, 'INVALID_INPUT')
    assert.match(directoryResult.error.message, /文件已存在/)

    // 父级是普通文件：mkdir 失败 → 通用 IO 错误。
    const blocker = join(dir, 'blocker')
    writeFileSync(blocker, 'x')
    const blocked = await createSqliteFile(join(blocker, 'db.sqlite'), true)
    assert.equal(blocked.ok, false)
    assert.equal(blocked.error.code, 'IO_ERROR')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sqlite-create：目录不可写时创建失败但不留半成品', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cov-create-'))
  const locked = join(dir, 'locked')
  mkdirSync(locked)
  try {
    chmodSync(locked, 0o500)
    const target = join(locked, 'db.sqlite')
    const result = await createSqliteFile(target, true)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'IO_ERROR')
    assert.equal(existsSync(target), false, '创建失败不应留下文件')
  } finally {
    chmodSync(locked, 0o700)
    rmSync(dir, { recursive: true, force: true })
  }
})
