/**
 * MongoDB 真实实例验证轮（2026-12-22）的离线回归（假驱动，不需要真实 MongoDB）。
 *
 * 覆盖在真实 MongoDB 8.0.14 上复现、并在 mongodb.ts 内修复的缺陷：
 * - 默认 sslMode=prefer 连明文服务器：真实错误链（MongoServerSelectionError.reason →
 *   ServerDescription.error → MongoNetworkError beforeHandshake → ECONNRESET + TLS 断开文案）
 *   必须触发一次明文回落；serverHeartbeatFailed 事件可提前结束 TLS 尝试（不等满 10s）；
 *   认证 / 证书 / 超时 / 拒绝连接不回落；require / verify-full 不回落；
 * - URL 里宿主参数 sslmode / ssl-mode / ssl_mode / sslMode / schema 必须剥离（真实驱动会报
 *   "connection string contains unsupported options"）；tlsAllowInvalidHostnames / tlsInsecure
 *   不能绕过 verify-full；
 * - 读写两条路径都用严格 EJSON（relaxed:false）：修 $numberLong 精度丢失与读过滤不识别
 *   $oid / $date / $numberDecimal 的缺陷；非法 EJSON 报 INVALID_INPUT；
 * - operation.limit 生效（find 与 aggregate，与 maxRows 取较小值，多取一行判 hasMore）；
 * - 视图：listTables kind='view'，describe 不调用 indexes()/estimatedDocumentCount；
 * - _id_ 主键索引 unique 报 true；
 * - test() 对 --auth 服务器的未认证连接报 AUTH_FAILED（ping / buildInfo 匿名可执行）；
 * - MongoServerError 数字 code：11000 / 121 → CONFLICT，50 → TIMEOUT（共享错误映射）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createMongoAdapter } from '../src/host/drivers/mongodb.ts'
import { wrapDriverError } from '../src/host/drivers/errors.ts'
import { DbError, hintForDriverError } from '../src/host/errors.ts'

/** 连接记录。 */
function record(typeOrExtra = {}, maybeExtra = {}) {
  const extra = typeof typeOrExtra === 'string' ? maybeExtra : typeOrExtra
  return {
    id: 'm1',
    name: 'm1',
    type: 'mongodb',
    host: '127.0.0.1',
    port: 27017,
    allowWrites: true,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

/** 断言抛出的 DbError 错误码。 */
async function rejectsCode(fn, code) {
  let caught
  await assert.rejects(fn, error => {
    caught = error
    return error instanceof DbError && error.code === code
  })
  return caught
}

/** 假 EJSON：记录调用参数；可按需让某个输入抛错。 */
function fakeEjson(behaviour = {}) {
  const log = { serialize: [], deserialize: [] }
  const ejson = {
    serialize(value, options) {
      log.serialize.push({ value, options })
      return value
    },
    deserialize(value, options) {
      log.deserialize.push({ value, options })
      if (behaviour.failOn !== undefined && JSON.stringify(value).includes(behaviour.failOn)) {
        throw new Error('EJSON 解析失败：坏输入')
      }
      if (behaviour.transform !== undefined) return behaviour.transform(value)
      return value
    },
  }
  return { ejson, log }
}

/**
 * 假 mongodb 模块。`handler.connect(client)` / `handler.db(client, name)` /
 * `handler.close(client)` 可覆盖；FakeClient 继承 EventEmitter，支持 on/off。
 */
function fakeMongo(handler = {}) {
  const instances = []
  const ejsonParts = handler.ejson === undefined ? fakeEjson() : { ejson: handler.ejson, log: handler.ejsonLog ?? { serialize: [], deserialize: [] } }
  class FakeClient extends EventEmitter {
    constructor(uri, options) {
      super()
      this.uri = uri
      this.options = options
      this.closedCount = 0
      this.dbCalls = []
      instances.push(this)
    }

    async connect() {
      if (handler.connect !== undefined) return await handler.connect(this)
    }

    async close() {
      this.closedCount += 1
      if (handler.close !== undefined) await handler.close(this)
      this.emit('close')
    }

    db(name) {
      this.dbCalls.push(name)
      if (handler.db !== undefined) return handler.db(this, name)
      return {
        admin: () => ({ listDatabases: async () => ({ databases: [{ name: 'admin' }] }) }),
        command: async () => ({}),
      }
    }
  }
  return { module: { MongoClient: FakeClient, BSON: { EJSON: ejsonParts.ejson } }, instances, ejsonLog: ejsonParts.log }
}

/** 与真实驱动 7.10.0 同形状的「明文服务器收到 TLS ClientHello」错误链。 */
function tlsUnsupportedChain(message = 'Client network socket disconnected before secure TLS connection was established') {
  const cause = Object.assign(new Error(message), { code: 'ECONNRESET' })
  const network = Object.assign(new Error(message), {
    name: 'MongoNetworkError',
    beforeHandshake: true,
    cause,
  })
  const server = { address: '127.0.0.1:27017', type: 'Unknown', error: network }
  const topology = { type: 'Unknown', servers: new Map([['127.0.0.1:27017', server]]), error: network }
  return Object.assign(new Error(message), {
    name: 'MongoServerSelectionError',
    reason: topology,
    cause: network,
  })
}

/** 一个会记录 find/aggregate 等调用的假 collection。 */
function fakeCollection(recorder = {}, allDocs = []) {
  return {
    find(filter, options) {
      recorder.find?.push({ filter, options })
      const docs = options?.limit === undefined ? allDocs : allDocs.slice(0, options.limit)
      return { async toArray() { return docs }, async close() {} }
    },
    aggregate(pipeline, options) {
      recorder.aggregate?.push({ pipeline, options })
      const limitStage = pipeline.find(stage => stage && typeof stage === 'object' && '$limit' in stage)
      const docs = limitStage === undefined ? allDocs : allDocs.slice(0, limitStage.$limit)
      return {
        async *[Symbol.asyncIterator]() {
          for (const doc of docs) yield doc
        },
        async close() {},
      }
    },
    async countDocuments(filter, options) {
      recorder.count?.push({ filter, options })
      return allDocs.length
    },
    async distinct(field, filter, options) {
      recorder.distinct?.push({ field, filter, options })
      return allDocs.map(doc => doc[field])
    },
    async insertOne(document, options) {
      recorder.insertOne?.push({ document, options })
      return { insertedCount: 1 }
    },
    async insertMany(documents, options) {
      recorder.insertMany?.push({ documents, options })
      return { insertedCount: documents.length }
    },
    async updateOne(filter, update, options) {
      recorder.updateOne?.push({ filter, update, options })
      return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 }
    },
    async updateMany(filter, update, options) {
      recorder.updateMany?.push({ filter, update, options })
      return { matchedCount: 2, modifiedCount: 2, upsertedCount: 0 }
    },
    async replaceOne(filter, replacement, options) {
      recorder.replaceOne?.push({ filter, replacement, options })
      return { matchedCount: 1, modifiedCount: 1, upsertedCount: 0 }
    },
    async deleteOne(filter, options) {
      recorder.deleteOne?.push({ filter, options })
      return { deletedCount: 1 }
    },
    async deleteMany(filter, options) {
      recorder.deleteMany?.push({ filter, options })
      return { deletedCount: 2 }
    },
  }
}

// ---------------------------------------------------------------------------
// TLS：prefer 回落
// ---------------------------------------------------------------------------

test('MongoDB 修复：prefer 对真实形状的 TLS 握手失败错误回落一次明文', async () => {
  const fake = fakeMongo({
    connect: async client => {
      if (/[?&]tls=true/.test(client.uri)) throw tlsUnsupportedChain()
    },
    db: () => ({ admin: () => ({ listDatabases: async () => ({ databases: [{ name: 'app' }] }) }) }),
  })
  const adapter = createMongoAdapter(record(), { loadMongo: async () => fake.module })
  try {
    const databases = await adapter.listDatabases()
    assert.deepEqual(databases, [{ name: 'app' }])
    assert.equal(fake.instances.length, 2)
    assert.equal(/[?&]tls=true/.test(fake.instances[0].uri), true)
    assert.equal(/[?&]tls=false/.test(fake.instances[1].uri), true)
    assert.equal(fake.instances[0].closedCount >= 1, true, '失败的 TLS 客户端必须关闭')
  } finally {
    await adapter.close()
  }
})

test('MongoDB 修复：serverHeartbeatFailed 提前结束 prefer 的 TLS 尝试并回落', async () => {
  const progress = []
  const fake = fakeMongo({
    connect: client => new Promise((resolve, reject) => {
      client.on('close', () => reject(Object.assign(new Error('Topology is closed'), { name: 'MongoTopologyClosedError' })))
      setTimeout(() => {
        progress.push('heartbeat')
        client.emit('serverHeartbeatFailed', { failure: tlsUnsupportedChain().cause })
      }, 2)
      if (/[?&]tls=false/.test(client.uri)) resolve(undefined)
    }),
    db: () => ({ admin: () => ({ listDatabases: async () => ({ databases: [{ name: 'app' }] }) }) }),
  })
  const adapter = createMongoAdapter(record(), { loadMongo: async () => fake.module })
  try {
    const databases = await adapter.listDatabases()
    assert.deepEqual(databases, [{ name: 'app' }])
    assert.equal(fake.instances.length, 2)
    assert.equal(progress.length, 1, 'TLS 尝试在首个握手失败心跳时就应结束')
    assert.equal(fake.instances[0].listenerCount('serverHeartbeatFailed'), 0, '回落/结束后应注销心跳监听')
    assert.equal(fake.instances[0].closedCount >= 1, true)
  } finally {
    await adapter.close()
  }
})

test('MongoDB 修复：prefer 不因认证 / 证书 / 超时 / 拒绝连接 / 其他网络错误回落', async () => {
  const cases = [
    ['认证失败', Object.assign(new Error('Authentication failed.'), { name: 'MongoServerError', code: 18 }), 'AUTH_FAILED'],
    ['缺少凭据', Object.assign(new Error('Authentication failed.'), { name: 'MongoMissingCredentialsError' }), 'AUTH_FAILED'],
    ['证书校验失败', Object.assign(new Error("unable to verify the first certificate"), { name: 'MongoServerSelectionError', cause: Object.assign(new Error('unable to verify the first certificate'), { name: 'MongoNetworkError', beforeHandshake: true, cause: Object.assign(new Error('unable to verify the first certificate'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }) }) }), 'CONNECTION_FAILED'],
    ['主机名不匹配', Object.assign(new Error("Hostname/IP does not match certificate's altnames: Host: x"), { name: 'MongoServerSelectionError', cause: Object.assign(new Error("Hostname/IP does not match certificate's altnames: Host: x"), { name: 'MongoNetworkError', beforeHandshake: true, cause: Object.assign(new Error("Hostname/IP does not match certificate's altnames: Host: x"), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }) }) }), 'CONNECTION_FAILED'],
    ['连接拒绝', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:27017'), { name: 'MongoServerSelectionError', cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:27017'), { name: 'MongoNetworkError', beforeHandshake: true, cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:27017'), { code: 'ECONNREFUSED' }) }) }), 'CONNECTION_FAILED'],
    ['服务器选择超时', Object.assign(new Error('Server selection timed out after 10000 ms'), { name: 'MongoServerSelectionError', reason: { type: 'Unknown', servers: new Map() } }), 'CONNECTION_FAILED'],
    ['TLS alert（TLS 服务存在但拒绝握手）', Object.assign(new Error('sslv3 alert handshake failure'), { name: 'MongoServerSelectionError', cause: Object.assign(new Error('sslv3 alert handshake failure'), { name: 'MongoNetworkError', beforeHandshake: true, cause: Object.assign(new Error('sslv3 alert handshake failure'), { code: 'ERR_SSL_TLSV1_ALERT_HANDSHAKE_FAILURE' }) }) }), 'CONNECTION_FAILED'],
  ]
  for (const [label, error, expectedCode] of cases) {
    const fake = fakeMongo({ connect: async () => { throw error } })
    const adapter = createMongoAdapter(record(), { loadMongo: async () => fake.module })
    try {
      const failure = await rejectsCode(() => adapter.listDatabases(), expectedCode)
      assert.equal(fake.instances.length, 1, `${label} 不得回落明文`)
      assert.ok(failure instanceof DbError, label)
    } finally {
      await adapter.close()
    }
  }
})

test('MongoDB 修复：require / verify-full 遇到 TLS 握手失败只试一次，不回落', async () => {
  for (const sslMode of ['require', 'verify-full']) {
    const fake = fakeMongo({ connect: async () => { throw tlsUnsupportedChain() } })
    const adapter = createMongoAdapter(record({ sslMode }), { loadMongo: async () => fake.module })
    try {
      await rejectsCode(() => adapter.listDatabases(), 'CONNECTION_FAILED')
      assert.equal(fake.instances.length, 1, `${sslMode} 不得回落`)
      assert.equal(/[?&]tls=true/.test(fake.instances[0].uri), true)
    } finally {
      await adapter.close()
    }
  }
})

// ---------------------------------------------------------------------------
// URL query 清洗 / TLS 选项归属
// ---------------------------------------------------------------------------

test('MongoDB 修复：宿主 sslmode 家族与 schema 从驱动 URI 剥离，URL 的放宽 TLS 选项不能绕过 verify-full', async () => {
  const url = 'mongodb://127.0.0.1:27017/app'
    + '?sslmode=require&SSL-MODE=require&ssl_mode=require&sslMode=require&schema=analytics'
    + '&tlsAllowInvalidHostnames=true&tlsInsecure=true&tlsAllowInvalidCertificates=true'
    + '&tls=true&ssl=true&retryWrites=true&authSource=admin#frag'
  const fake = fakeMongo({ db: () => ({ admin: () => ({ listDatabases: async () => ({ databases: [] }) }) }) })
  const adapter = createMongoAdapter(record({ url, sslMode: 'verify-full' }), { loadMongo: async () => fake.module })
  try {
    await adapter.listDatabases()
    const uri = fake.instances[0].uri
    assert.equal(uri, 'mongodb://127.0.0.1:27017/app?retryWrites=true&authSource=admin&tls=true&tlsAllowInvalidCertificates=false#frag')
    assert.equal(/sslmode|ssl-mode|ssl_mode|sslMode|schema|tlsInsecure|tlsAllowInvalidHostnames/i.test(uri), false)
  } finally {
    await adapter.close()
  }

  // disable 与 prefer 的两种尝试同样剥离宿主参数。
  for (const [sslMode, expected] of [
    ['disable', ['mongodb://127.0.0.1:27017/app?retryWrites=true&tls=false']],
    ['prefer', [
      'mongodb://127.0.0.1:27017/app?retryWrites=true&tls=true&tlsAllowInvalidCertificates=true',
      'mongodb://127.0.0.1:27017/app?retryWrites=true&tls=false',
    ]],
  ]) {
    const built = fakeMongo({
      connect: async client => {
        if (sslMode === 'prefer' && /tls=true/.test(client.uri)) throw Object.assign(new Error('wrong version number'), { name: 'MongoNetworkError' })
      },
      db: () => ({ admin: () => ({ listDatabases: async () => ({ databases: [] }) }) }),
    })
    const adapter = createMongoAdapter(
      record({ url: 'mongodb://127.0.0.1:27017/app?sslmode=require&schema=x&retryWrites=true', sslMode }),
      { loadMongo: async () => built.module },
    )
    try {
      await adapter.listDatabases()
      assert.deepEqual(built.instances.map(item => item.uri), expected, sslMode)
    } finally {
      await adapter.close()
    }
  }
})

// ---------------------------------------------------------------------------
// EJSON：读 / 写路径严格解析
// ---------------------------------------------------------------------------

test('MongoDB 修复：读写两条路径的 EJSON 都用 relaxed:false，读过滤 / 聚合管道也被解析', async () => {
  const ejson = fakeEjson()
  const calls = { find: [], aggregate: [], count: [], distinct: [], insertOne: [], insertMany: [], updateOne: [], updateMany: [], replaceOne: [], deleteOne: [], deleteMany: [] }
  const fake = fakeMongo({
    ejson: ejson.ejson,
    ejsonLog: ejson.log,
    db: () => ({ collection: () => fakeCollection(calls, [{ _id: 1, name: 'a' }]) }),
  })
  const adapter = createMongoAdapter(record(), { loadMongo: async () => fake.module })
  try {
    await adapter.mongo.find({
      database: 'app', collection: 'c', maxRows: 5, timeoutMs: 100,
      filter: { _id: { $oid: '65a000000000000000000001' } },
      projection: { name: 1 }, sort: { name: 1 },
    })
    await adapter.mongo.aggregate({
      database: 'app', collection: 'c', maxRows: 5, timeoutMs: 100,
      pipeline: [{ $match: { at: { $gte: { $date: '2026-01-15T00:00:00Z' } } } }],
    })
    await adapter.mongo.count({ database: 'app', collection: 'c', maxRows: 5, timeoutMs: 100, filter: { price: { $numberDecimal: '1.50' } } })
    await adapter.mongo.distinct({ database: 'app', collection: 'c', maxRows: 5, timeoutMs: 100, field: 'name', filter: { long: { $numberLong: '9007199254740993' } } })
    await adapter.mongo.write({ database: 'app', collection: 'c', op: 'insertOne', document: { _id: { $oid: '65a000000000000000000001' }, long: { $numberLong: '9007199254740993' } }, timeoutMs: 100 })
    await adapter.mongo.write({ database: 'app', collection: 'c', op: 'insertMany', documents: [{ a: { $numberInt: '1' } }, { b: { $date: '2026-01-02T00:00:00Z' } }], timeoutMs: 100 })
    await adapter.mongo.write({ database: 'app', collection: 'c', op: 'updateOne', filter: { _id: 1 }, update: { $set: { price: { $numberDecimal: '2.50' } } }, timeoutMs: 100 })
    await adapter.mongo.write({ database: 'app', collection: 'c', op: 'updateMany', filter: { _id: 1 }, update: { $inc: { n: 1 } }, timeoutMs: 100 })
    await adapter.mongo.write({ database: 'app', collection: 'c', op: 'replaceOne', filter: { _id: 1 }, document: { _id: 1, at: { $date: '2026-01-02T00:00:00Z' } }, timeoutMs: 100 })
    await adapter.mongo.write({ database: 'app', collection: 'c', op: 'deleteOne', filter: { _id: { $oid: '65a000000000000000000001' } }, timeoutMs: 100 })
    await adapter.mongo.write({ database: 'app', collection: 'c', op: 'deleteMany', filter: { _id: 1 }, timeoutMs: 100 })

    assert.equal(ejson.log.deserialize.length > 0, true)
    assert.equal(ejson.log.deserialize.every(entry => entry.options?.relaxed === false), true, '每次 deserialize 必须是 relaxed:false')
    // 读路径：filter / projection / sort / pipeline 全部进入 deserialize；例如 $oid 与 $date 字面量被解析。
    const serializedInputs = ejson.log.deserialize.map(entry => JSON.stringify(entry.value)).join('\n')
    for (const marker of ['$oid', '$numberDecimal', '$numberLong', '$date', '$match', '2026-01-15T00:00:00Z']) {
      assert.equal(serializedInputs.includes(marker), true, `deserialize 应覆盖 ${marker}`)
    }
    // 写路径：filter / document / documents / update / replacement 都进过 deserialize（不含未解析的原文）。
    assert.equal(calls.updateOne.length, 1)
    assert.equal(calls.replaceOne.length, 1)
    assert.equal(calls.deleteMany.length, 1)
  } finally {
    await adapter.close()
  }
})

test('MongoDB 修复：非法 EJSON 报 INVALID_INPUT（读写路径都是）', async () => {
  const ejson = fakeEjson({ failOn: '$date' })
  const fake = fakeMongo({
    ejson: ejson.ejson,
    ejsonLog: ejson.log,
    db: () => ({ collection: () => fakeCollection({}, []) }),
  })
  const adapter = createMongoAdapter(record(), { loadMongo: async () => fake.module })
  try {
    const readFailure = await rejectsCode(() => adapter.mongo.find({
      database: 'app', collection: 'c', filter: { at: { $gte: { $date: 'bad' } } }, maxRows: 5, timeoutMs: 100,
    }), 'INVALID_INPUT')
    assert.equal(readFailure.field, 'operation.filter')

    const aggregateFailure = await rejectsCode(() => adapter.mongo.aggregate({
      database: 'app', collection: 'c', pipeline: [{ $match: { at: { $date: 'bad' } } }], maxRows: 5, timeoutMs: 100,
    }), 'INVALID_INPUT')
    assert.equal(aggregateFailure.field, 'operation.pipeline')

    const writeFailure = await rejectsCode(() => adapter.mongo.write({
      database: 'app', collection: 'c', op: 'insertOne', document: { at: { $date: 'bad' } }, timeoutMs: 100,
    }), 'INVALID_INPUT')
    assert.equal(writeFailure.field, 'operation.document')

    const countFailure = await rejectsCode(() => adapter.mongo.count({
      database: 'app', collection: 'c', filter: { at: { $date: 'bad' } }, maxRows: 5, timeoutMs: 100,
    }), 'INVALID_INPUT')
    assert.equal(countFailure.field, 'operation.filter')

    const distinctFailure = await rejectsCode(() => adapter.mongo.distinct({
      database: 'app', collection: 'c', field: 'name', filter: { at: { $date: 'bad' } }, maxRows: 5, timeoutMs: 100,
    }), 'INVALID_INPUT')
    assert.equal(distinctFailure.field, 'operation.filter')
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// operation.limit
// ---------------------------------------------------------------------------

test('MongoDB 修复：find 的 operation.limit 生效（与 maxRows 取较小值、多取一行判 hasMore）', async () => {
  const docs = [{ _id: 1 }, { _id: 2 }, { _id: 3 }]
  const recorder = { find: [] }
  const fake = fakeMongo({ db: () => ({ collection: () => fakeCollection(recorder, docs) }) })
  const adapter = createMongoAdapter(record(), { loadMongo: async () => fake.module })
  try {
    const findWith = opts => adapter.mongo.find({ database: 'app', collection: 'c', timeoutMs: 100, ...opts })

    const one = await findWith({ limit: 1, maxRows: 10 })
    assert.equal(recorder.find.at(-1).options.limit, 2, 'limit=1 时向驱动要多一行判 hasMore')
    assert.equal(one.rowCount, 1)
    assert.equal(one.hasMore, true)

    const capped = await findWith({ limit: 5, maxRows: 2 })
    assert.equal(recorder.find.at(-1).options.limit, 3, 'maxRows 更小：仍取 maxRows+1')
    assert.equal(capped.rowCount, 2)
    assert.equal(capped.hasMore, true)

    const exact = await findWith({ limit: 10, maxRows: 10 })
    assert.equal(recorder.find.at(-1).options.limit, 11)
    assert.equal(exact.rowCount, 3)
    assert.equal(exact.hasMore, undefined)

    const zero = await findWith({ limit: 0, maxRows: 10 })
    assert.equal(recorder.find.at(-1).options.limit, 1)
    assert.equal(zero.rowCount, 0)
    assert.deepEqual(zero.columns, [])
    assert.equal(zero.hasMore, true)
  } finally {
    await adapter.close()
  }

  // 非法 limit：在加载驱动之前就报 INVALID_INPUT，且不再被静默忽略。
  for (const limit of [-1, 1.5, Number.NaN, '2']) {
    let loads = 0
    const adapter = createMongoAdapter(record(), {
      loadMongo: async () => { loads += 1; return fakeMongo().module },
    })
    const failure = await rejectsCode(() => adapter.mongo.find({
      database: 'app', collection: 'c', limit, maxRows: 10, timeoutMs: 100,
    }), 'INVALID_INPUT')
    assert.equal(failure.field, 'operation.limit', String(limit))
    assert.equal(loads, 0, String(limit))
    await adapter.close()
  }
})

test('MongoDB 修复：aggregate 的 operation.limit 通过追加 $limit 生效，且不修改调用方 pipeline', async () => {
  const docs = [{ _id: 1 }, { _id: 2 }, { _id: 3 }, { _id: 4 }]
  const recorder = { aggregate: [] }
  const fake = fakeMongo({ db: () => ({ collection: () => fakeCollection(recorder, docs) }) })
  const adapter = createMongoAdapter(record(), { loadMongo: async () => fake.module })
  const basePipeline = [{ $sort: { _id: 1 } }]
  try {
    const aggregateWith = opts => adapter.mongo.aggregate({ database: 'app', collection: 'c', timeoutMs: 100, ...opts })

    const limited = await aggregateWith({ pipeline: basePipeline, limit: 2, maxRows: 10 })
    assert.deepEqual(recorder.aggregate.at(-1).pipeline, [{ $sort: { _id: 1 } }, { $limit: 3 }])
    assert.deepEqual(basePipeline, [{ $sort: { _id: 1 } }], '不得原地修改调用方 pipeline')
    assert.equal(limited.rowCount, 2)
    assert.equal(limited.hasMore, true)

    // maxRows 比 limit 更严：$limit 只取 maxRows+1，返回 maxRows 行。
    const capped = await aggregateWith({ pipeline: basePipeline, limit: 10, maxRows: 2 })
    assert.deepEqual(recorder.aggregate.at(-1).pipeline, [{ $sort: { _id: 1 } }, { $limit: 3 }])
    assert.equal(capped.rowCount, 2)
    assert.equal(capped.hasMore, true)

    // 没有 limit：pipeline 原样透传，行为与以前一致（读满 maxRows+1 即停）。
    const plain = await aggregateWith({ pipeline: basePipeline, maxRows: 2 })
    assert.deepEqual(recorder.aggregate.at(-1).pipeline, [{ $sort: { _id: 1 } }])
    assert.equal(plain.rowCount, 2)
    assert.equal(plain.hasMore, true)

    // 空 pipeline（未传）：仍为空数组。
    await aggregateWith({ maxRows: 2 })
    assert.deepEqual(recorder.aggregate.at(-1).pipeline, [])

    const zero = await aggregateWith({ pipeline: basePipeline, limit: 0 })
    assert.deepEqual(recorder.aggregate.at(-1).pipeline, [{ $sort: { _id: 1 } }, { $limit: 1 }])
    assert.equal(zero.rowCount, 0)
    assert.equal(zero.hasMore, true)
  } finally {
    await adapter.close()
  }

  for (const limit of [-2, 0.5, Number.NaN]) {
    let loads = 0
    const adapter = createMongoAdapter(record(), {
      loadMongo: async () => { loads += 1; return fakeMongo().module },
    })
    const failure = await rejectsCode(() => adapter.mongo.aggregate({
      database: 'app', collection: 'c', pipeline: [], limit, maxRows: 10, timeoutMs: 100,
    }), 'INVALID_INPUT')
    assert.equal(failure.field, 'operation.limit')
    assert.equal(loads, 0)
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// 视图 / 索引元数据
// ---------------------------------------------------------------------------

test('MongoDB 修复：listTables 区分 view / collection，describe 视图不查索引与文档数', async () => {
  let indexesCalls = 0
  let countCalls = 0
  const fake = fakeMongo({
    db: () => ({
      listCollections: filter => ({
        toArray: async () => {
          if (filter?.name === 'v') {
            return [{ name: 'v', type: 'view', options: { viewOn: 't', pipeline: [{ $match: { a: 1 } }] }, info: { readOnly: true } }]
          }
          if (filter?.name === 't') {
            return [{ name: 't', type: 'collection', options: { capped: true, size: 4096 }, info: { readOnly: false } }]
          }
          return [{ name: 't', type: 'collection' }, { name: 'v', type: 'view' }, { name: 'u' }]
        },
      }),
      collection: () => ({
        indexes() {
          indexesCalls += 1
          return [{ name: '_id_', key: { _id: 1 } }, { name: 'sku_1', key: { sku: 1 } }, { name: 'uniq', key: { sku: 1, n: 1 }, unique: true }]
        },
        async estimatedDocumentCount() {
          countCalls += 1
          return 7
        },
      }),
    }),
  })
  const adapter = createMongoAdapter(record({ database: 'app' }), { loadMongo: async () => fake.module })
  try {
    const tables = await adapter.listTables({ database: 'app' })
    assert.deepEqual(tables.map(table => [table.name, table.kind]), [['t', 'collection'], ['v', 'view'], ['u', 'collection']])

    const view = await adapter.describe({ database: 'app', table: 'v' })
    assert.deepEqual(view.indexes, [])
    assert.deepEqual(view.options, { viewOn: 't', pipeline: [{ $match: { a: 1 } }], readOnly: true })
    assert.equal('collection' in view, false)
    assert.equal(indexesCalls, 0, '视图不应调用 collection.indexes()（真实驱动会抛 is a view, not a collection）')
    assert.equal(countCalls, 0, '视图不应调用 estimatedDocumentCount()')

    const collection = await adapter.describe({ database: 'app', table: 't' })
    assert.deepEqual(collection.indexes, [
      { name: '_id_', unique: true, primary: true, columns: ['_id'] },
      { name: 'sku_1', unique: false, primary: false, columns: ['sku'] },
      { name: 'uniq', unique: true, primary: false, columns: ['sku', 'n'] },
    ])
    assert.deepEqual(collection.options, { capped: true, size: 4096, readOnly: false })
    assert.deepEqual(collection.collection, { count: 7 })
    assert.equal(indexesCalls, 1)
    assert.equal(countCalls, 1)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// test() 的认证探测
// ---------------------------------------------------------------------------

test('MongoDB 修复：test() 对启用认证的服务器无凭据连接报 AUTH_FAILED', async () => {
  const state = { users: [], listError: null, listCalls: 0, status: true }
  const fake = fakeMongo({
    db: () => ({
      command: async command => {
        if (command.ping === 1) return { ok: 1 }
        if (command.buildInfo === 1) return { version: '8.0.14' }
        if (command.connectionStatus === 1) {
          return state.status ? { authInfo: { authenticatedUsers: state.users } } : { ok: 1 }
        }
        if (command.listDatabases === 1) {
          state.listCalls += 1
          if (state.listError !== null) throw state.listError
          return { databases: [{ name: 'admin' }] }
        }
        return { ok: 1 }
      },
    }),
  })
  const adapter = createMongoAdapter(record({ database: 'app' }), { loadMongo: async () => fake.module })
  try {
    // 启用 --auth、无凭据：connectionStatus 无已认证用户，listDatabases 返回 code 13 → AUTH_FAILED。
    state.listError = Object.assign(new Error('Command listDatabases requires authentication'), { name: 'MongoServerError', code: 13 })
    const denied = await rejectsCode(() => adapter.test(), 'AUTH_FAILED')
    assert.match(denied.message, /要求认证/)
    assert.match(String(denied.detail), /listDatabases requires authentication/)
    assert.equal(state.listCalls, 1)

    // 未启用认证的服务器：匿名 listDatabases 成功 → 测试通过。
    state.listError = null
    assert.equal((await adapter.test()).serverVersion, '8.0.14')
    assert.equal(state.listCalls, 2)

    // 已认证但无 listDatabases 权限（低权限用户）：不应误报认证失败。
    state.users = [{ user: 'reader', db: 'app' }]
    state.listError = Object.assign(new Error('not authorized on admin to execute command'), { name: 'MongoServerError', code: 13 })
    assert.equal((await adapter.test()).serverVersion, '8.0.14')
    assert.equal(state.listCalls, 2, '已认证用户不触发匿名探测')

    // connectionStatus 没带 authInfo（旧驱动 / 假驱动）：保持原行为，不阻塞测试。
    state.users = []
    state.status = false
    state.listError = Object.assign(new Error('should not be called'), { name: 'MongoServerError', code: 13 })
    assert.equal((await adapter.test()).serverVersion, '8.0.14')
    assert.equal(state.listCalls, 2)
  } finally {
    await adapter.close()
  }
})

// ---------------------------------------------------------------------------
// 共享错误映射：MongoServerError 数字 code
// ---------------------------------------------------------------------------

test('MongoDB 修复：MongoServerError 数字 code 映射（11000 / 121 → CONFLICT，50 → TIMEOUT）', () => {
  const dup = Object.assign(new Error('E11000 duplicate key error collection: app.users index: sku_1 dup key: { sku: "a" }'), { name: 'MongoServerError', code: 11000 })
  const dupWrapped = wrapDriverError(dup)
  assert.equal(dupWrapped.code, 'CONFLICT')
  assert.match(dupWrapped.message, /唯一约束（重复键）/)
  assert.match(String(dupWrapped.detail), /E11000/)

  const bulkDup = Object.assign(new Error('E11000 duplicate key error'), { name: 'MongoBulkWriteError', code: 11000 })
  assert.equal(wrapDriverError(bulkDup).code, 'CONFLICT')

  const validation = Object.assign(new Error('Document failed validation'), { name: 'MongoServerError', code: 121 })
  const validationWrapped = wrapDriverError(validation)
  assert.equal(validationWrapped.code, 'CONFLICT')
  assert.match(validationWrapped.message, /集合校验（validator）/)
  assert.match(String(validationWrapped.detail), /Document failed validation/)

  const timeout = Object.assign(new Error('Executor error during find command: app.items :: caused by :: operation exceeded time limit'), { name: 'MongoServerError', code: 50, codeName: 'MaxTimeMSExpired' })
  const timeoutWrapped = wrapDriverError(timeout)
  assert.equal(timeoutWrapped.code, 'TIMEOUT')
  assert.match(timeoutWrapped.message, /maxTimeMS/)
  assert.match(String(timeoutWrapped.detail), /operation exceeded time limit/)

  // 认证码保持 AUTH_FAILED；未知数字码仍是 QUERY_FAILED，不会误判成 CONFLICT / TIMEOUT。
  const auth = Object.assign(new Error('Authentication failed.'), { name: 'MongoServerError', code: 18 })
  assert.equal(wrapDriverError(auth).code, 'AUTH_FAILED')
  const unknown = Object.assign(new Error('unknown operator: $bogus'), { name: 'MongoServerError', code: 2 })
  assert.equal(wrapDriverError(unknown).code, 'QUERY_FAILED')

  // 非 Mongo 名字的数字 code / errno 不得套用 Mongo 的映射（MySQL errno 121 不应变成 CONFLICT）。
  const mysqlLike = Object.assign(new Error('some mysql error'), { name: 'Error', errno: 121 })
  assert.notEqual(wrapDriverError(mysqlLike).code, 'CONFLICT')
  const mysqlDup = Object.assign(new Error("Duplicate entry 'x' for key 'PRIMARY'"), { name: 'Error', code: 'ER_DUP_ENTRY', errno: 1062 })
  assert.equal(wrapDriverError(mysqlDup).code, 'CONFLICT')
})

test('MongoDB 修复：hintForDriverError 同样读取 Mongo 数字 code（含 name）', () => {
  assert.equal(hintForDriverError('dup', { name: 'MongoServerError', code: 11000 }).code, 'CONFLICT')
  assert.equal(hintForDriverError('bad doc', { name: 'MongoServerError', code: 121 }).code, 'CONFLICT')
  assert.equal(hintForDriverError('time limit', { name: 'MongoServerError', code: 50 }).code, 'TIMEOUT')
  assert.equal(hintForDriverError('Authentication failed.', { name: 'MongoServerError', code: 18 }).code, 'AUTH_FAILED')
  assert.equal(hintForDriverError('x', { name: 'Error', code: 11000 }).code, 'QUERY_FAILED')
  // 旧形态：code 是字符串 'MongoServerError'（不再是真实驱动形状，但旧单测覆盖）保持兼容。
  assert.equal(hintForDriverError('Authentication failed', { code: 'MongoServerError' }).code, 'AUTH_FAILED')
})
