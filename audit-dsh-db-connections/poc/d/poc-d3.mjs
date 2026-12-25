// PoC D-3: Mongo 写路径 — 缺省 filter 等价于 {}，审批文案不显示 filter，
//         replaceOne 覆盖整文档无需审批；insertMany 部分成功不回滚。
import { createMongoAdapter } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/drivers/mongodb.ts'
import { createMongoDataService, readMongoWriteOperation } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/data-nosql.ts'
import { decidePreExecute } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/approval.ts'

const record = {
  id: 'c_mongo000001', name: 'prod-mongo', type: 'mongodb', allowWrites: true,
  host: '127.0.0.1', port: 27017, database: 'app', color: 'default',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
}

const calls = []
class FakeCollection {
  constructor(name) { this.name = name }
  async deleteMany(filter, options) { calls.push(['deleteMany', this.name, filter, options]); return { deletedCount: 4207 } }
  async deleteOne(filter, options) { calls.push(['deleteOne', this.name, filter, options]); return { deletedCount: 1 } }
  async updateMany(filter, update, options) { calls.push(['updateMany', this.name, filter, update, options]); return { matchedCount: 4207, modifiedCount: 4207 } }
  async updateOne(filter, update, options) { calls.push(['updateOne', this.name, filter, update, options]); return { matchedCount: 1, modifiedCount: 1 } }
  async replaceOne(filter, replacement, options) { calls.push(['replaceOne', this.name, filter, replacement, options]); return { matchedCount: 1, modifiedCount: 1 } }
  async insertMany(documents, options) {
    calls.push(['insertMany', this.name, documents, options])
    const error = new Error('E11000 duplicate key error collection: app.users index: _id_')
    error.insertedCount = documents.length - 1
    error.writeErrors = [{ index: documents.length - 1 }]
    throw error
  }
}
class FakeMongoClient {
  constructor(uri, options) { this.uri = uri; this.options = options }
  async connect() {}
  db(name) { return { collection: collectionName => new FakeCollection(`${name}.${collectionName}`) } }
  async close() {}
}
const fakeModule = {
  MongoClient: FakeMongoClient,
  EJSON: { serialize: value => value, deserialize: value => value },
}

const adapter = createMongoAdapter(record, { loadMongo: async () => fakeModule })
const context = {
  connections: { requireRecord: id => { if (id !== record.id) throw new Error('not found'); return record } },
  pool: { run: async (_record, task) => await task(adapter) },
  history: { add: async () => {} },
  now: () => new Date('2026-01-01T00:00:00.000Z'),
}
const data = createMongoDataService(context)

console.log('--- 1) 缺省 filter 的 deleteMany ---')
console.log('readMongoWriteOperation 接受无 filter：',
  JSON.stringify(readMongoWriteOperation({ op: 'deleteMany', collection: 'users' })))
const wipe = await data.write({ connectionId: record.id, operation: { op: 'deleteMany', collection: 'users' }, approved: true })
console.log('服务层结果：', JSON.stringify(wipe))
console.log('驱动实际调用：', JSON.stringify(calls.at(-1)))

console.log('\n--- 2) 审批文案对比：空 filter vs 有 filter ---')
const fakeConnections = {
  requireRecord: () => record,
}
const emptyFilter = decidePreExecute({
  name: 'db_mongo_write',
  arguments: { id: record.id, operation: { op: 'deleteMany', collection: 'users' } },
}, fakeConnections)
const scopedFilter = decidePreExecute({
  name: 'db_mongo_write',
  arguments: { id: record.id, operation: { op: 'deleteMany', collection: 'users', filter: { status: 'inactive' } } },
}, fakeConnections)
console.log('空 filter 的审批 reason：', emptyFilter.reason)
console.log('有 filter 的审批 reason：', scopedFilter.reason)
console.log('两条审批文案完全相同：', emptyFilter.reason === scopedFilter.reason)

console.log('\n--- 3) replaceOne 覆盖整文档：不需要审批，document 为空对象时字段全丢 ---')
const op = readMongoWriteOperation({ op: 'replaceOne', collection: 'users', filter: { _id: 'u1' }, document: {} })
console.log('readMongoWriteOperation 接受空替换文档：', JSON.stringify(op))
const replaced = await data.write({ connectionId: record.id, operation: { op: 'replaceOne', collection: 'users', filter: { _id: 'u1' }, document: {} } })
console.log('服务层结果：', JSON.stringify(replaced), '（无 approved / confirm 也能执行）')
console.log('驱动实际调用：', JSON.stringify(calls.at(-1)))

console.log('\n--- 4) insertMany 部分成功后抛错：不回滚、错误里没有已插入计数 ---')
const failed = await data.write({
  connectionId: record.id,
  operation: { op: 'insertMany', collection: 'users', documents: [{ _id: 1 }, { _id: 1 }] },
})
console.log('服务层结果：', JSON.stringify(failed))

console.log('\n--- 5) 仅一个 flag 即可越过服务层确认（requireDangerousApproval 用 ||） ---')
const noFlag = await data.write({ connectionId: record.id, operation: { op: 'deleteMany', collection: 'users' } })
console.log('无 flag：', JSON.stringify(noFlag))
const onlyApproved = await data.write({ connectionId: record.id, operation: { op: 'deleteMany', collection: 'users' }, approved: true })
console.log('只有 approved：', JSON.stringify(onlyApproved))
