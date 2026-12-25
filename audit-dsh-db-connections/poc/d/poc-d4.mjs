// PoC D-4: Mongo 写路径的库默认值覆盖 URL 里的库：省略 database 时落到 admin
import { createMongoAdapter } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/drivers/mongodb.ts'
import { createMongoDataService } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/data-nosql.ts'
import { resolveNetworkEndpoint } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/drivers/endpoint.ts'

const record = {
  id: 'c_mongo000001', name: 'prod-mongo', type: 'mongodb', allowWrites: true,
  url: 'mongodb://127.0.0.1:27017/app',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
}

const calls = []
class FakeCollection {
  constructor(name) { this.name = name }
  async deleteMany(filter, options) { calls.push([this.name, filter]); return { deletedCount: 0 } }
}
class FakeMongoClient {
  constructor(uri) { this.uri = uri }
  async connect() {}
  db(name) { return { collection: c => new FakeCollection(`${name}.${c}`) } }
  async close() {}
}

console.log('URL 解析出的默认库：', JSON.stringify(resolveNetworkEndpoint(record).database))
console.log('record.database：', JSON.stringify(record.database))

const adapter = createMongoAdapter(record, {
  loadMongo: async () => ({ MongoClient: FakeMongoClient, EJSON: { serialize: v => v, deserialize: v => v } }),
})
const data = createMongoDataService({
  connections: { requireRecord: () => record },
  pool: { run: async (_r, task) => await task(adapter) },
  history: { add: async () => {} },
  now: () => new Date(),
})

// 工具描述：database「省略用连接默认库」；模型按描述省略 database
const result = await data.write({
  connectionId: record.id,
  operation: { op: 'deleteMany', collection: 'users' },
  approved: true,
})
console.log('省略 database 的 deleteMany 结果：', JSON.stringify(result))
console.log('实际操作的 namespace：', calls.at(-1)[0])
