/**
 * MongoDB 真实实例回归（2026-12-22 实测轮）：默认跳过，设置 `DSH_DB_MONGO_URL` 后运行。
 *
 * 例：
 *   DSH_DB_MONGO_URL='mongodb://127.0.0.1:27017/dsh_live' \
 *     node --test test/live/mongo.live.test.mjs
 *
 * 测试自己创建唯一库 `dsh_mongo_live_<pid>_<ts>`（集合：things / page / items / validated /
 * items_view），结束后 dropDatabase；不依赖固定 seed 数据。
 *
 * 可选环境变量（都用真实独立实例，主 URL 未配置时整文件 skip）：
 * - `DSH_DB_MONGO_AUTH_URL`              启用 --auth 的服务器，无凭据 URL（期望 test() → AUTH_FAILED）
 * - `DSH_DB_MONGO_AUTH_BAD_URL`          错误密码 URL（期望 AUTH_FAILED，且不会等满 10s TLS 握手超时）
 * - `DSH_DB_MONGO_AUTH_GOOD_URL`         正确凭据 URL（期望 test() 成功；另验证 host/端口/库字段形式）
 * - `DSH_DB_MONGO_AUTH_ADMIN_URL`        admin 库用户在别的库上 `?authSource=admin`（期望成功）
 * - `DSH_DB_MONGO_AUTH_WRONG_SOURCE_URL` admin 库用户不带 authSource（期望 AUTH_FAILED）
 * - `DSH_DB_MONGO_TLS_URL`               只开 TLS 的服务器 URL（默认 prefer 成功；require 成功；verify-full 视 CA）
 * - `DSH_DB_MONGO_TLS_VERIFY`            `pass` = 进程已信任 CA（NODE_EXTRA_CA_CERTS），verify-full 应成功；
 *                                         其他 / 未设置 = 未信任 CA，verify-full 应失败
 * - `DSH_DB_MONGO_TLS_MISMATCH_URL`      证书 SAN 不覆盖的主机名 / IP（verify-full 必失败，require 成功）
 * - `DSH_DB_MONGO_TLS_AUTH_URL`          TLS + 认证的正确凭据 URL（prefer / require 均成功）
 * - `DSH_DB_MONGO_TLS_AUTH_BAD_URL`      TLS + 认证的错误密码 URL（AUTH_FAILED，不回落明文）
 */

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createMongoAdapter } from '../../src/host/drivers/mongodb.ts'
import { createDataService } from '../../src/host/data.ts'
import { createPoolManager } from '../../src/host/pool.ts'
import { DbError } from '../../src/host/errors.ts'

const MAIN_URL = process.env.DSH_DB_MONGO_URL
const skipMain = MAIN_URL === undefined
const OID1 = '65a000000000000000000001'

/** 连接记录。 */
function makeRecord(extra = {}) {
  return {
    id: 'mongo-live',
    name: 'mongo-live',
    type: 'mongodb',
    url: MAIN_URL,
    allowWrites: true,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...extra,
  }
}

/** 把 URL 里宿主的 sslmode / schema 参数整理成 mongodb 驱动可接受的形式（仅给直连驱动做建库 / 清理）。 */
function directUrl(raw) {
  const parsed = new URL(raw)
  const params = parsed.searchParams
  let sslmode
  for (const key of [...params.keys()]) {
    if (/^ssl[-_]?mode$/i.test(key)) {
      sslmode = sslmode ?? params.get(key)
      params.delete(key)
    } else if (/^schema$/i.test(key)) {
      params.delete(key)
    }
  }
  if (sslmode !== undefined && !params.has('tls') && !params.has('ssl')) {
    const mode = String(sslmode).trim().toLowerCase().replace(/_/g, '-')
    if (mode === 'disable' || mode === 'disabled') params.set('tls', 'false')
    else if (mode === 'verify-ca' || mode === 'verify-full' || mode === 'verify-identity') params.set('tls', 'true')
    else if (mode === 'prefer' || mode === 'preferred' || mode === 'require' || mode === 'required' || mode === 'allow') {
      params.set('tls', 'true')
      params.set('tlsAllowInvalidCertificates', 'true')
    }
  }
  return parsed.toString()
}

/** 直连驱动（仅用于建集合 / 索引 / 视图与最终 dropDatabase；业务路径一律走插件）。 */
async function connectDirect(raw) {
  const mod = await import('mongodb')
  const MongoClient = mod.MongoClient ?? mod.default.MongoClient
  const client = new MongoClient(directUrl(raw), { serverSelectionTimeoutMS: 10000 })
  await client.connect()
  return client
}

function expectOk(result, label = '') {
  assert.equal(result.ok, true, `${label} 期望 ok:true，实际：${JSON.stringify(result)}`)
  return result
}

/** 数字型 EJSON 值（Int32 / Long / Double / 原生 number）转 Number，仅用于断言取值。 */
function numOf(value) {
  if (typeof value === 'number') return value
  if (value && typeof value === 'object') {
    if (value.$numberInt !== undefined) return Number(value.$numberInt)
    if (value.$numberLong !== undefined) return Number(value.$numberLong)
    if (value.$numberDouble !== undefined) return Number(value.$numberDouble)
  }
  return Number.NaN
}

let direct
let database
let dbName = ''
let pool
let data
let adapter
let sharedRecord
let history = []

const ITEMS_SEED = [
  {
    _id: { $oid: OID1 },
    name: 'apple',
    price: { $numberDecimal: '1.50' },
    createdAt: { $date: { $numberLong: '1767323045000' } }, // 2026-01-02T03:04:05Z
    data: { $binary: { base64: '3q0=', subType: '00' } },
    big: { $numberLong: '9007199254740993' },
    tags: ['fruit'],
    meta: { a: { $numberInt: '1' } },
    ts: { $timestamp: { t: 100, i: 1 } },
    re: { $regularExpression: { pattern: '^a', options: 'i' } },
    uuid: { $binary: { base64: 'AAAAAAAAAAAAAAAAAAAAAA==', subType: '04' } },
    nullable: null,
  },
  {
    _id: { $numberInt: '2' },
    name: 'banana',
    price: { $numberDecimal: '0.75' },
    createdAt: { $date: { $numberLong: '1770076800000' } }, // 2026-02-03T00:00:00Z
    tags: ['fruit'],
  },
  {
    _id: { $numberInt: '3' },
    name: 'cherry',
    price: null,
    tags: [],
    meta: null,
  },
]

before(async () => {
  if (MAIN_URL === undefined) return
  dbName = `dsh_mongo_live_${process.pid}_${Date.now()}`
  direct = await connectDirect(MAIN_URL)
  database = direct.db(dbName)
  await database.collection('things').createIndex({ sku: 1 }, { unique: true, name: 'sku_unique' })
  await database.createCollection('validated', {
    validator: { $jsonSchema: { bsonType: 'object', required: ['x'], properties: { x: { bsonType: 'int' } } } },
  })
  sharedRecord = makeRecord({ id: 'rw', name: 'rw' })
  const roRecord = makeRecord({ id: 'ro', name: 'ro', allowWrites: false })
  const records = new Map([['rw', sharedRecord], ['ro', roRecord]])
  pool = createPoolManager({})
  history = []
  data = createDataService({
    connections: {
      requireRecord(id) {
        const found = records.get(id)
        if (found === undefined) throw new DbError('NOT_FOUND', `找不到连接 ${String(id)}`)
        return found
      },
    },
    pool,
    history: { add: async entry => { history.push(entry) } },
    now: () => new Date(),
  })
  adapter = createMongoAdapter(sharedRecord)
  // 用插件自己的写路径 seed（同时验证 EJSON 插入）。
  expectOk(await data.mongoWrite({ connectionId: 'rw', database: dbName, operation: { op: 'insertMany', collection: 'items', documents: ITEMS_SEED } }), 'seed items')
  expectOk(await data.mongoWrite({ connectionId: 'rw', database: dbName, operation: { op: 'insertMany', collection: 'page', documents: [1, 2, 3, 4, 5].map(i => ({ _id: { $numberInt: String(i) }, name: `n${i}`, group: i % 2 === 1 ? 'odd' : 'even', tags: ['t'] })) } }), 'seed page')
  expectOk(await data.mongoWrite({ connectionId: 'rw', database: dbName, operation: { op: 'insertMany', collection: 'things', documents: [{ sku: 'a', n: 1 }, { sku: 'b', n: 2 }, { sku: 'c', n: 3 }] } }), 'seed things')
  expectOk(await data.mongoWrite({ connectionId: 'rw', database: dbName, operation: { op: 'insertOne', collection: 'validated', document: { x: 1 } } }), 'seed validated')
  await database.createCollection('items_view', { viewOn: 'items', pipeline: [{ $match: { price: { $ne: null } } }] })
})

after(async () => {
  try { await pool?.dispose() } catch { /* 清理失败不影响测试结果 */ }
  try { await adapter?.close() } catch { /* 同上 */ }
  try { if (database !== undefined) await database.dropDatabase() } catch { /* 同上 */ }
  try { await direct?.close() } catch { /* 同上 */ }
})

const query = (operation, extra = {}) => data.query({ connectionId: 'rw', database: dbName, operation, ...extra })

// ---------------------------------------------------------------------------
// 连接 / test()
// ---------------------------------------------------------------------------

test('连接：test() 返回版本与延迟；默认 sslMode(prefer) 不写 TLS 参数也能连通明文/ TLS', { skip: skipMain }, async t => {
  const info = await adapter.test()
  assert.match(info.serverVersion, /^\d+\.\d+/)
  assert.equal(typeof info.latencyMs, 'number')
  assert.equal(info.latencyMs >= 0, true)

  const parsed = new URL(MAIN_URL)
  if ([...parsed.searchParams.keys()].some(key => /^(tls|ssl|ssl[-_]?mode)$/i.test(key))) {
    t.skip('URL 明确带 TLS 参数，无法用 host/port 字段表达默认 prefer 场景')
    return
  }
  if (parsed.protocol !== 'mongodb:') {
    t.skip('mongodb+srv 无法拆成 host/port 字段')
    return
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  const port = parsed.port === '' ? 27017 : Number(parsed.port)
  const rawRecord = {
    id: 'raw',
    name: 'raw',
    type: 'mongodb',
    host,
    port,
    allowWrites: false,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...(parsed.username === '' ? {} : { username: decodeURIComponent(parsed.username) }),
    ...(parsed.password === '' ? {} : { password: decodeURIComponent(parsed.password) }),
    ...(parsed.pathname.length > 1 ? { database: decodeURIComponent(parsed.pathname.slice(1)) } : {}),
  }
  const plainPrefer = createMongoAdapter(rawRecord)
  try {
    const started = Date.now()
    const rawInfo = await plainPrefer.test()
    const elapsed = Date.now() - started
    assert.match(rawInfo.serverVersion, /^\d+\.\d+/)
    // 默认 prefer 连明文服务器以前要等满 10s 后失败；现在应快速回落并通过。
    assert.equal(rawInfo.latencyMs < 5000, true, `默认 prefer 连接耗时 ${rawInfo.latencyMs}ms（elapsed ${elapsed}ms）`)
  } finally {
    await plainPrefer.close()
  }
})

test('浏览：listDatabases / listTables（视图 kind）/ describe（唯一索引、视图、validator）', { skip: skipMain }, async () => {
  const listed = expectOk(await data.listDatabases({ connectionId: 'rw' }), 'listDatabases')
  assert.equal(listed.databases.some(item => item.name === dbName), true)

  const tables = await adapter.listTables({ database: dbName })
  const byName = new Map(tables.map(item => [item.name, item]))
  assert.equal(byName.get('things')?.kind, 'collection')
  assert.equal(byName.get('validated')?.kind, 'collection')
  assert.equal(byName.get('items_view')?.kind, 'view')

  const things = await adapter.describe({ database: dbName, table: 'things' })
  assert.deepEqual(things.columns.map(column => [column.name, column.key]), [['_id', 'PK']])
  const primary = things.indexes.find(index => index.name === '_id_')
  assert.equal(primary?.primary, true)
  assert.equal(primary?.unique, true, '_id 索引天然唯一')
  const unique = things.indexes.find(index => index.name === 'sku_unique')
  assert.equal(unique?.unique, true)
  assert.deepEqual(unique?.columns, ['sku'])
  assert.equal(things.options?.readOnly, false)
  assert.equal(things.collection?.count, 3)

  const view = await adapter.describe({ database: dbName, table: 'items_view' })
  assert.deepEqual(view.indexes, [])
  assert.equal(view.options?.viewOn, 'items')
  assert.equal(Array.isArray(view.options?.pipeline), true)
  assert.equal(view.options?.readOnly, true)
  assert.equal('collection' in view, false)

  const validated = await adapter.describe({ database: dbName, table: 'validated' })
  assert.ok(validated.options?.validator !== undefined)

  await assert.rejects(
    () => adapter.describe({ database: dbName, table: 'missing_collection_xyz' }),
    error => error instanceof DbError && error.code === 'QUERY_FAILED',
  )
})

// ---------------------------------------------------------------------------
// 查询
// ---------------------------------------------------------------------------

test('查询 find / aggregate / count / distinct：limit、maxRows、skip、sort、projection、hasMore、空结果', { skip: skipMain }, async () => {
  const idsOf = result => result.rows.map(row => numOf(row[0]))

  const one = expectOk(await query({ op: 'find', collection: 'page', sort: { _id: 1 }, limit: 1 }), 'find limit 1').result
  assert.deepEqual(idsOf(one), [1])
  assert.equal(one.rowCount, 1)
  assert.equal(one.hasMore, true)

  const limited = expectOk(await query({ op: 'find', collection: 'page', sort: { _id: 1 }, limit: 2 }, { maxRows: 10 }), 'find limit 2').result
  assert.deepEqual(idsOf(limited), [1, 2])
  assert.equal(limited.rowCount, 2)
  assert.equal(limited.hasMore, true)

  const capped = expectOk(await query({ op: 'find', collection: 'page', sort: { _id: 1 }, limit: 10 }, { maxRows: 2 }), 'find maxRows 2').result
  assert.deepEqual(idsOf(capped), [1, 2])
  assert.equal(capped.hasMore, true)

  const exact = expectOk(await query({ op: 'find', collection: 'page', sort: { _id: 1 }, limit: 5 }, { maxRows: 10 }), 'find limit 5').result
  assert.deepEqual(idsOf(exact), [1, 2, 3, 4, 5])
  assert.equal(exact.hasMore, undefined, '恰好取满 limit 不应报 hasMore')

  const zero = expectOk(await query({ op: 'find', collection: 'page', sort: { _id: 1 }, limit: 0 }, { maxRows: 10 }), 'find limit 0').result
  assert.equal(zero.rowCount, 0)
  assert.deepEqual(zero.columns, [])
  assert.equal(zero.hasMore, true)

  const skipped = expectOk(await query({ op: 'find', collection: 'page', sort: { _id: 1 }, skip: 1, limit: 2 }), 'find skip').result
  assert.deepEqual(idsOf(skipped), [2, 3])

  const projected = expectOk(await query({ op: 'find', collection: 'page', sort: { _id: 1 }, projection: { _id: 0, name: 1 }, limit: 2 }), 'find projection').result
  assert.deepEqual(projected.columns.map(column => column.name), ['name'])
  assert.deepEqual(projected.rows, [['n1'], ['n2']])

  const empty = expectOk(await query({ op: 'find', collection: 'page', filter: { name: 'missing' } }), 'find empty').result
  assert.equal(empty.rowCount, 0)
  assert.deepEqual(empty.columns, [])
  assert.deepEqual(empty.rows, [])

  const aggLimited = expectOk(await query({ op: 'aggregate', collection: 'page', pipeline: [{ $sort: { _id: 1 } }], limit: 2 }), 'aggregate limit').result
  assert.deepEqual(idsOf(aggLimited), [1, 2])
  assert.equal(aggLimited.hasMore, true)

  const grouped = expectOk(await query({ op: 'aggregate', collection: 'page', pipeline: [{ $group: { _id: '$group', n: { $sum: 1 } } }, { $sort: { _id: 1 } }] }), 'aggregate group').result
  assert.deepEqual(grouped.rows.map(row => [row[0], numOf(row[1])]), [['even', 2], ['odd', 3]])

  const counted = expectOk(await query({ op: 'count', collection: 'page', filter: { group: 'odd' } }), 'count').result
  assert.equal(counted.rowCount, 1)
  assert.equal(numOf(counted.rows[0][0]), 3)

  const distinct = expectOk(await query({ op: 'distinct', collection: 'page', field: 'group' }), 'distinct').result
  assert.deepEqual([...distinct.rows.map(row => row[0])].sort(), ['even', 'odd'])

  // 列并集：_id 固定第一列，其余字段按首次出现顺序；缺失字段为 null。
  const items = expectOk(await query({ op: 'find', collection: 'items', sort: { name: 1 } }), 'items find').result
  assert.equal(items.rowCount, 3)
  assert.deepEqual(items.columns.map(column => column.name), [
    '_id', 'name', 'price', 'createdAt', 'data', 'big', 'tags', 'meta', 'ts', 're', 'uuid', 'nullable',
  ])
  assert.deepEqual(items.rows.map(row => row[1]), ['apple', 'banana', 'cherry'])
  assert.equal(items.rows[1][4], null) // banana 没有 data
  assert.equal(items.rows[2][2], null) // cherry 的 price 为 null

  const viewRows = expectOk(await query({ op: 'find', collection: 'items_view', sort: { name: 1 } }), 'view find').result
  assert.deepEqual(viewRows.rows.map(row => row[1]), ['apple', 'banana'])
})

test('EJSON：DOC 输出类型正确、读过滤（$oid / $date / $numberDecimal / $numberLong）与写精度', { skip: skipMain }, async () => {
  const items = expectOk(await query({ op: 'find', collection: 'items', sort: { name: 1 } }), 'items find').result
  const fields = items.columns.map(column => column.name)
  const apple = Object.fromEntries(fields.map((field, index) => [field, items.rows[0][index]]))
  assert.deepEqual(apple._id, { $oid: OID1 })
  assert.deepEqual(apple.price, { $numberDecimal: '1.50' })
  assert.deepEqual(apple.createdAt, { $date: { $numberLong: '1767323045000' } })
  assert.deepEqual(apple.data, { $binary: { base64: '3q0=', subType: '00' } })
  assert.deepEqual(apple.big, { $numberLong: '9007199254740993' })
  assert.deepEqual(apple.tags, ['fruit'])
  assert.deepEqual(apple.meta, { a: { $numberInt: '1' } })
  assert.deepEqual(apple.ts, { $timestamp: { t: 100, i: 1 } })
  assert.deepEqual(apple.re, { $regularExpression: { pattern: '^a', options: 'i' } })
  assert.deepEqual(apple.uuid, { $binary: { base64: 'AAAAAAAAAAAAAAAAAAAAAA==', subType: '04' } })
  assert.equal(apple.nullable, null)

  const byOid = expectOk(await query({ op: 'find', collection: 'items', filter: { _id: { $oid: OID1 } } }), 'filter $oid').result
  assert.equal(byOid.rowCount, 1)
  assert.equal(byOid.rows[0][fields.indexOf('name')], 'apple')

  const byDecimal = expectOk(await query({ op: 'find', collection: 'items', filter: { price: { $numberDecimal: '1.50' } } }), 'filter $numberDecimal').result
  assert.equal(byDecimal.rowCount, 1)

  const byDate = expectOk(await query({ op: 'find', collection: 'items', filter: { createdAt: { $gte: { $date: '2026-01-15T00:00:00Z' } } } }), 'filter $date').result
  assert.equal(byDate.rowCount, 1)
  assert.equal(byDate.rows[0][fields.indexOf('name')], 'banana')

  const byLong = expectOk(await query({ op: 'find', collection: 'items', filter: { big: { $numberLong: '9007199254740993' } } }), 'filter $numberLong').result
  assert.equal(byLong.rowCount, 1)
  assert.equal(byLong.rows[0][fields.indexOf('name')], 'apple')

  const aggDate = expectOk(await query({
    op: 'aggregate', collection: 'items',
    pipeline: [{ $match: { createdAt: { $gte: { $date: '2026-01-15T00:00:00Z' } } } }, { $project: { name: 1 } }],
  }), 'aggregate EJSON $match').result
  assert.deepEqual(aggDate.rows.map(row => row[1]), ['banana'])

  const counted = expectOk(await query({ op: 'count', collection: 'items', filter: { price: { $numberDecimal: '1.50' } } }), 'count EJSON').result
  assert.equal(numOf(counted.rows[0][0]), 1)

  const distinct = expectOk(await query({ op: 'distinct', collection: 'items', field: 'price', filter: { createdAt: { $gte: { $date: '2026-01-15T00:00:00Z' } } } }), 'distinct EJSON').result
  assert.deepEqual(distinct.rows.map(row => row[0]), [{ $numberDecimal: '0.75' }])

  // 写路径严格 EJSON：$numberLong 超出 2^53-1 不得丢精度（修复前存成 9007199254740992）。
  expectOk(await data.mongoWrite({
    connectionId: 'rw', database: dbName,
    operation: { op: 'insertOne', collection: 'precision', document: { _id: { $numberInt: '1' }, long: { $numberLong: '9007199254740993' } } },
  }), 'insert long')
  const inserted = expectOk(await query({ op: 'find', collection: 'precision', filter: { _id: { $numberInt: '1' } } }), 'find precision').result
  assert.deepEqual(inserted.rows[0][1], { $numberLong: '9007199254740993' })

  expectOk(await data.mongoWrite({
    connectionId: 'rw', database: dbName, confirm: true,
    operation: { op: 'updateOne', collection: 'precision', filter: { _id: { $numberInt: '1' } }, update: { $set: { long2: { $numberLong: '9007199254740995' } } } },
  }), 'update long')
  const updated = expectOk(await query({ op: 'find', collection: 'precision', filter: { _id: { $numberInt: '1' } } }), 'find precision after update').result
  assert.deepEqual(updated.rows[0][1], { $numberLong: '9007199254740993' })
  assert.deepEqual(updated.rows[0][2], { $numberLong: '9007199254740995' })

  // 超大文档：单格 64 KiB 上限由 buildResult 截断并置 truncated（不是 hasMore）。
  expectOk(await data.mongoWrite({
    connectionId: 'rw', database: dbName,
    operation: { op: 'insertOne', collection: 'huge', document: { _id: { $numberInt: '1' }, blob: 'x'.repeat(70000) } },
  }), 'insert huge')
  const huge = expectOk(await query({ op: 'find', collection: 'huge' }), 'find huge').result
  const cell = huge.rows[0][1]
  assert.equal(typeof cell, 'string')
  assert.equal(cell.endsWith('…[truncated]'), true)
  assert.equal(cell.length, 65536 + '…[truncated]'.length)
  assert.equal(huge.truncated, true)
  assert.equal(huge.hasMore, undefined)
})

// ---------------------------------------------------------------------------
// 写入与错误映射
// ---------------------------------------------------------------------------

test('写入：insert/update/replace/delete 计数、upsert、审批与空 filter、错误映射', { skip: skipMain }, async () => {
  const write = (operation, extra = {}) => data.mongoWrite({ connectionId: 'rw', database: dbName, operation, ...extra })

  const inserted = expectOk(await write({ op: 'insertOne', collection: 'things', document: { sku: 'd', n: 4 } }), 'insertOne')
  assert.deepEqual([inserted.matched, inserted.modified, inserted.inserted, inserted.deleted], [0, 0, 1, 0])

  const insertedMany = expectOk(await write({ op: 'insertMany', collection: 'things', documents: [{ sku: 'e', n: 5 }, { sku: 'f', n: 6 }] }), 'insertMany')
  assert.equal(insertedMany.inserted, 2)

  const duplicate = await write({ op: 'insertOne', collection: 'things', document: { sku: 'a' } })
  assert.equal(duplicate.ok, false)
  assert.equal(duplicate.error.code, 'CONFLICT')
  assert.match(duplicate.error.message, /唯一约束（重复键）/)
  assert.match(String(duplicate.error.detail), /E11000/)

  const invalidMissing = await write({ op: 'insertOne', collection: 'validated', document: { y: 1 } })
  assert.equal(invalidMissing.ok, false)
  assert.equal(invalidMissing.error.code, 'CONFLICT')
  assert.match(invalidMissing.error.message, /validator/)
  assert.match(String(invalidMissing.error.detail), /Document failed validation/)

  const invalidType = await write({ op: 'insertOne', collection: 'validated', document: { x: 'string' } })
  assert.equal(invalidType.ok, false)
  assert.equal(invalidType.error.code, 'CONFLICT')

  expectOk(await write({ op: 'insertOne', collection: 'validated', document: { x: { $numberInt: '2' } } }), 'validated int')

  const needsApproval = await write({ op: 'updateOne', collection: 'things', filter: { sku: 'd' }, update: { $set: { n: 40 } } })
  assert.equal(needsApproval.ok, false)
  assert.equal(needsApproval.error.code, 'APPROVAL_REQUIRED')
  assert.match(needsApproval.error.message, /updateOne/)

  const updated = expectOk(await write({ op: 'updateOne', collection: 'things', filter: { sku: 'd' }, update: { $set: { n: 40 } } }, { confirm: true }), 'updateOne')
  assert.deepEqual([updated.matched, updated.modified, updated.inserted, updated.deleted], [1, 1, 0, 0])

  const unchanged = expectOk(await write({ op: 'updateOne', collection: 'things', filter: { sku: 'd' }, update: { $set: { n: 40 } } }, { confirm: true }), 'updateOne no-op')
  assert.deepEqual([unchanged.matched, unchanged.modified], [1, 0])

  const upserted = expectOk(await write({ op: 'updateOne', collection: 'things', filter: { sku: 'nope' }, update: { $set: { n: 1 } }, upsert: true }, { confirm: true }), 'upsert')
  assert.deepEqual([upserted.matched, upserted.modified, upserted.inserted], [0, 0, 1])

  const immutable = await write({ op: 'updateOne', collection: 'things', filter: { sku: 'd' }, update: { $set: { _id: 'other' } } }, { confirm: true })
  assert.equal(immutable.ok, false)
  assert.equal(immutable.error.code, 'QUERY_FAILED')
  assert.match(String(immutable.error.detail), /immutable field '_id'/)

  const groupInsert = expectOk(await write({ op: 'insertMany', collection: 'things', documents: [{ sku: 'm1', group: 'g', n: 1 }, { sku: 'm2', group: 'g', n: 2 }] }), 'insert group')
  assert.equal(groupInsert.inserted, 2)

  const many = expectOk(await write({ op: 'updateMany', collection: 'things', filter: { group: 'g' }, update: { $inc: { n: 1 } } }, { confirm: true }), 'updateMany')
  assert.deepEqual([many.matched, many.modified, many.inserted], [2, 2, 0])

  const replaced = expectOk(await write({ op: 'replaceOne', collection: 'things', filter: { sku: 'm1' }, document: { sku: 'm1', replaced: true } }, { confirm: true }), 'replaceOne')
  assert.deepEqual([replaced.matched, replaced.modified, replaced.inserted], [1, 1, 0])

  const emptyFilter = await write({ op: 'updateOne', collection: 'things', filter: {}, update: { $set: { n: 1 } } }, { confirm: true })
  assert.equal(emptyFilter.ok, false)
  assert.equal(emptyFilter.error.code, 'INVALID_INPUT')
  const missingFilter = await write({ op: 'deleteOne', collection: 'things' }, { confirm: true })
  assert.equal(missingFilter.ok, false)
  assert.equal(missingFilter.error.code, 'INVALID_INPUT')

  const pipelineUpdate = await write({ op: 'updateOne', collection: 'things', filter: { sku: 'd' }, update: [{ $set: { n: 9 } }] }, { confirm: true })
  assert.equal(pipelineUpdate.ok, false)
  assert.equal(pipelineUpdate.error.code, 'INVALID_INPUT')

  const whereUpdate = await write({ op: 'updateOne', collection: 'things', filter: { sku: 'd' }, update: { $set: { x: { $where: '1' } } } }, { confirm: true })
  assert.equal(whereUpdate.ok, false)
  assert.equal(whereUpdate.error.code, 'INVALID_INPUT')

  const whereFilter = await write({ op: 'deleteOne', collection: 'things', filter: { $where: 'true' } }, { confirm: true })
  assert.equal(whereFilter.ok, false)
  assert.equal(whereFilter.error.code, 'INVALID_INPUT')

  const deletedOne = expectOk(await write({ op: 'deleteOne', collection: 'things', filter: { sku: 'd' } }, { confirm: true }), 'deleteOne')
  assert.equal(deletedOne.deleted, 1)
  const deletedAgain = expectOk(await write({ op: 'deleteOne', collection: 'things', filter: { sku: 'd' } }, { confirm: true }), 'deleteOne no match')
  assert.equal(deletedAgain.deleted, 0)

  const deletedMany = expectOk(await write({ op: 'deleteMany', collection: 'things', filter: { sku: { $in: ['m1', 'm2'] } } }, { confirm: true }), 'deleteMany')
  assert.equal(deletedMany.deleted, 2)

  const readOnly = await data.mongoWrite({ connectionId: 'ro', database: dbName, operation: { op: 'insertOne', collection: 'things', document: { sku: 'ro' } } })
  assert.equal(readOnly.ok, false)
  assert.equal(readOnly.error.code, 'WRITES_DISABLED')

  // MongoDB 批量写非事务（README 已知限制）：insertMany 中途重复键失败时，前面的文档已写入、后面的不写。
  const partial = await write({ op: 'insertMany', collection: 'things', documents: [{ sku: 'part1' }, { sku: 'a' }, { sku: 'part2' }] })
  assert.equal(partial.ok, false)
  assert.equal(partial.error.code, 'CONFLICT')
  assert.equal(await database.collection('things').countDocuments({ sku: 'part1' }), 1)
  assert.equal(await database.collection('things').countDocuments({ sku: 'part2' }), 0)
})

// ---------------------------------------------------------------------------
// 只读边界
// ---------------------------------------------------------------------------

test('只读边界：$where / $function / $accumulator / $out / $merge / $documents 与嵌套 pipeline 被拒，合法阶段可执行', { skip: skipMain }, async () => {
  const rejected = async (operation, label) => {
    const result = await query(operation)
    assert.equal(result.ok, false, `${label} 应被拒绝：${JSON.stringify(result)}`)
    assert.equal(result.error.code, 'UNSUPPORTED_OPERATION', label)
  }
  await rejected({ op: 'find', collection: 'page', filter: { $where: 'true' } }, 'find $where')
  await rejected({ op: 'find', collection: 'page', filter: { $expr: { $function: { body: 'function(){return true}', args: [], lang: 'js' } } } }, 'find $expr $function')
  await rejected({ op: 'count', collection: 'page', filter: { $where: 'true' } }, 'count $where')
  await rejected({ op: 'distinct', collection: 'page', field: 'group', filter: { $where: 'true' } }, 'distinct $where')
  await rejected({ op: 'aggregate', collection: 'page', pipeline: [{ $out: 'stolen' }] }, 'aggregate $out')
  await rejected({ op: 'aggregate', collection: 'page', pipeline: [{ $merge: { into: 'stolen' } }] }, 'aggregate $merge')
  await rejected({ op: 'aggregate', collection: 'page', pipeline: [{ $match: { $expr: { $function: { body: 'function(){return true}', args: [], lang: 'js' } } } }] }, 'aggregate $function')
  await rejected({ op: 'aggregate', collection: 'page', pipeline: [{ $group: { _id: null, x: { $accumulator: { init: 'function(){return 0}', accumulate: 'function(s){return s}', accumulateArgs: [], merge: 'function(a){return a}', lang: 'js' } } } }] }, 'aggregate $accumulator')
  await rejected({ op: 'aggregate', collection: 'page', pipeline: [{ $documents: [{ a: 1 }] }] }, 'aggregate $documents')
  await rejected({ op: 'aggregate', collection: 'page', pipeline: [{ $facet: { x: [{ $out: 'stolen' }] } }] }, '$facet 内 $out')
  await rejected({ op: 'aggregate', collection: 'page', pipeline: [{ $lookup: { from: 'things', pipeline: [{ $out: 'stolen' }], as: 'x' } }] }, '$lookup 内 $out')
  await rejected({ op: 'aggregate', collection: 'page', pipeline: [{ $unionWith: { coll: 'things', pipeline: [{ $merge: 'stolen' }] } }] }, '$unionWith 内 $merge')

  const stolen = await database.listCollections({ name: 'stolen' }, { nameOnly: true }).toArray()
  assert.deepEqual(stolen, [], '被拒的管道不得创建目标集合')

  const allowed = [
    [{ $match: { _id: { $gte: { $numberInt: '2' } } } }, { $sort: { _id: 1 } }, { $project: { name: 1 } }, { $limit: 2 }],
    [{ $group: { _id: '$group', n: { $sum: 1 } } }, { $sort: { _id: 1 } }],
    [{ $unwind: '$tags' }, { $project: { name: 1 } }],
    [{ $lookup: { from: 'things', localField: 'name', foreignField: 'sku', as: 'j' } }, { $project: { name: 1, jCount: { $size: '$j' } } }],
    [{ $graphLookup: { from: 'page', startWith: '$_id', connectFromField: '_id', connectToField: '_id', as: 'g', maxDepth: 0 } }, { $project: { name: 1, g: { $size: '$g' } } }],
    [{ $facet: { total: [{ $count: 'n' }], first: [{ $limit: 1 }, { $project: { name: 1 } }] } }],
    [{ $limit: 1 }, { $project: { name: 1 } }, { $unionWith: { coll: 'things', pipeline: [{ $match: { sku: 'a' } }, { $project: { name: '$sku' } }] } }],
  ]
  for (const pipeline of allowed) {
    const result = expectOk(await query({ op: 'aggregate', collection: 'page', pipeline }), JSON.stringify(pipeline))
    assert.equal(result.result.rowCount > 0, true, JSON.stringify(pipeline))
  }
})

// ---------------------------------------------------------------------------
// 超时 / 其它错误
// ---------------------------------------------------------------------------

test('错误：服务端 maxTimeMS 超时 → TIMEOUT；非法操作符 / 不存在的集合行为', { skip: skipMain }, async () => {
  const started = Date.now()
  await assert.rejects(
    () => adapter.mongo.find({
      op: 'find', database: dbName, collection: 'page',
      filter: { $where: 'sleep(600) || true' }, maxRows: 1, timeoutMs: 150,
    }),
    error => error instanceof DbError && error.code === 'TIMEOUT' && /maxTimeMS/.test(error.message),
  )
  assert.equal(Date.now() - started < 5000, true, '超时应由 maxTimeMS 触发而不是网络超时')

  // 超时后连接仍可用。
  const afterTimeout = expectOk(await query({ op: 'find', collection: 'page', sort: { _id: 1 }, limit: 1 }), 'after timeout').result
  assert.equal(afterTimeout.rowCount, 1)

  const badOperator = await query({ op: 'find', collection: 'page', filter: { n: { $bogus: 1 } } })
  assert.equal(badOperator.ok, false)
  assert.equal(badOperator.error.code, 'QUERY_FAILED')

  const missing = expectOk(await query({ op: 'find', collection: 'missing_collection_xyz' }), 'find missing collection').result
  assert.equal(missing.rowCount, 0)
  assert.deepEqual(missing.columns, [])
  const missingCount = expectOk(await query({ op: 'count', collection: 'missing_collection_xyz' }), 'count missing collection').result
  assert.equal(numOf(missingCount.rows[0][0]), 0)
})

// ---------------------------------------------------------------------------
// 可选：认证实例
// ---------------------------------------------------------------------------

test('认证（可选）：无凭据 / 错误密码 → AUTH_FAILED（不回落、不等满 10s）；正确凭据与 host/port 形式成功', { skip: skipMain || (process.env.DSH_DB_MONGO_AUTH_URL === undefined && process.env.DSH_DB_MONGO_AUTH_BAD_URL === undefined && process.env.DSH_DB_MONGO_AUTH_GOOD_URL === undefined) }, async () => {
  if (process.env.DSH_DB_MONGO_AUTH_URL !== undefined) {
    const anonymous = createMongoAdapter(makeRecord({ url: process.env.DSH_DB_MONGO_AUTH_URL }))
    try {
      await assert.rejects(
        () => anonymous.test(),
        error => error instanceof DbError && error.code === 'AUTH_FAILED' && /要求认证/.test(error.message),
      )
    } finally {
      await anonymous.close()
    }
  }
  if (process.env.DSH_DB_MONGO_AUTH_BAD_URL !== undefined) {
    const wrong = createMongoAdapter(makeRecord({ url: process.env.DSH_DB_MONGO_AUTH_BAD_URL }))
    try {
      const started = Date.now()
      await assert.rejects(
        () => wrong.test(),
        error => error instanceof DbError && error.code === 'AUTH_FAILED' && /Authentication failed/i.test(String(error.detail)),
      )
      assert.equal(Date.now() - started < 5000, true, '错误密码不应等满 10s TLS 握手超时')
    } finally {
      await wrong.close()
    }
  }
  if (process.env.DSH_DB_MONGO_AUTH_GOOD_URL !== undefined) {
    const goodUrl = process.env.DSH_DB_MONGO_AUTH_GOOD_URL
    const good = createMongoAdapter(makeRecord({ url: goodUrl }))
    try {
      const info = await good.test()
      assert.match(info.serverVersion, /^\d+\.\d+/)
    } finally {
      await good.close()
    }
    // host / port / username / password / database 字段形式（无 URL）：默认 prefer 回落 + 认证库=库名。
    const parsed = new URL(goodUrl)
    const rawRecord = {
      id: 'auth-fields', name: 'auth-fields', type: 'mongodb', host: parsed.hostname.replace(/^\[|\]$/g, ''),
      port: parsed.port === '' ? 27017 : Number(parsed.port),
      username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password),
      database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
      allowWrites: false, color: 'default', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    }
    const byFields = createMongoAdapter(rawRecord)
    try {
      const started = Date.now()
      const info = await byFields.test()
      assert.match(info.serverVersion, /^\d+\.\d+/)
      assert.equal(Date.now() - started < 5000, true)
    } finally {
      await byFields.close()
    }
  }
  for (const [envName, shouldPass] of [['DSH_DB_MONGO_AUTH_ADMIN_URL', true], ['DSH_DB_MONGO_AUTH_WRONG_SOURCE_URL', false]]) {
    const url = process.env[envName]
    if (url === undefined) continue
    const candidate = createMongoAdapter(makeRecord({ url }))
    try {
      if (shouldPass) {
        const info = await candidate.test()
        assert.match(info.serverVersion, /^\d+\.\d+/)
      } else {
        await assert.rejects(() => candidate.test(), error => error instanceof DbError && error.code === 'AUTH_FAILED')
      }
    } finally {
      await candidate.close()
    }
  }
})

// ---------------------------------------------------------------------------
// 可选：TLS 实例
// ---------------------------------------------------------------------------

test('TLS（可选）：默认 prefer / require / verify-full 对 TLS 服务；URL 的 tlsAllowInvalidHostnames 不能绕过 verify-full', { skip: skipMain || process.env.DSH_DB_MONGO_TLS_URL === undefined }, async (t) => {
  const tlsUrl = process.env.DSH_DB_MONGO_TLS_URL
  const verifyTrusted = process.env.DSH_DB_MONGO_TLS_VERIFY === 'pass'

  const prefer = createMongoAdapter(makeRecord({ url: tlsUrl }))
  try {
    const info = await prefer.test()
    assert.match(info.serverVersion, /^\d+\.\d+/)
  } finally { await prefer.close() }

  const requireAdapter = createMongoAdapter(makeRecord({ url: tlsUrl, sslMode: 'require' }))
  try {
    const info = await requireAdapter.test()
    assert.match(info.serverVersion, /^\d+\.\d+/)
  } finally { await requireAdapter.close() }

  const verifyAdapter = createMongoAdapter(makeRecord({ url: tlsUrl, sslMode: 'verify-full' }))
  try {
    if (verifyTrusted) {
      const info = await verifyAdapter.test()
      assert.match(info.serverVersion, /^\d+\.\d+/)
    } else {
      await assert.rejects(() => verifyAdapter.test(), error => error instanceof DbError && error.code === 'CONNECTION_FAILED')
    }
  } finally { await verifyAdapter.close() }

  const mismatchUrl = process.env.DSH_DB_MONGO_TLS_MISMATCH_URL
  if (mismatchUrl !== undefined) {
    if (!verifyTrusted) {
      t.diagnostic('未设置 DSH_DB_MONGO_TLS_VERIFY=pass（进程未信任 CA），跳过主机名不匹配 / tlsAllowInvalidHostnames 绕过检查')
      return
    }
    const mismatchVerify = createMongoAdapter(makeRecord({ url: mismatchUrl, sslMode: 'verify-full' }))
    try {
      await assert.rejects(() => mismatchVerify.test(), error => error instanceof DbError && error.code === 'CONNECTION_FAILED')
    } finally { await mismatchVerify.close() }

    const bypassAttempt = createMongoAdapter(makeRecord({ url: `${mismatchUrl}${mismatchUrl.includes('?') ? '&' : '?'}tlsAllowInvalidHostnames=true`, sslMode: 'verify-full' }))
    try {
      await assert.rejects(() => bypassAttempt.test(), error => error instanceof DbError && error.code === 'CONNECTION_FAILED')
    } finally { await bypassAttempt.close() }

    const mismatchRequire = createMongoAdapter(makeRecord({ url: mismatchUrl, sslMode: 'require' }))
    try {
      const info = await mismatchRequire.test()
      assert.match(info.serverVersion, /^\d+\.\d+/)
    } finally { await mismatchRequire.close() }
  }
})

test('TLS+认证（可选）：prefer / require 正确凭据成功；错误密码 AUTH_FAILED 且不回落', { skip: skipMain || (process.env.DSH_DB_MONGO_TLS_AUTH_URL === undefined && process.env.DSH_DB_MONGO_TLS_AUTH_BAD_URL === undefined) }, async () => {
  for (const [envName, shouldPass] of [['DSH_DB_MONGO_TLS_AUTH_URL', true], ['DSH_DB_MONGO_TLS_AUTH_BAD_URL', false]]) {
    const url = process.env[envName]
    if (url === undefined) continue
    for (const sslMode of [undefined, 'require']) {
      const candidate = createMongoAdapter(makeRecord({ url, ...(sslMode === undefined ? {} : { sslMode }) }))
      try {
        const started = Date.now()
        if (shouldPass) {
          const info = await candidate.test()
          assert.match(info.serverVersion, /^\d+\.\d+/)
        } else {
          await assert.rejects(
            () => candidate.test(),
            error => error instanceof DbError && error.code === 'AUTH_FAILED',
          )
          assert.equal(Date.now() - started < 5000, true, `${envName} ${sslMode ?? 'prefer'} 不应回落导致 10s 超时`)
        }
      } finally { await candidate.close() }
    }
  }
})
