// PoC D-2: db_redis_command 执行 SELECT 后共享客户端没有丢弃 → 连接被切库污染
//        后续数据库 0 的 scan/get/write 全部落到 SELECT 后的库上。
import { createRedisAdapter } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/drivers/redis.ts'

function record(overrides = {}) {
  return {
    id: 'c_redis000001', name: 'r', type: 'redis', allowWrites: true, database: '0',
    host: '127.0.0.1', port: 6379, color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides,
  }
}

const instances = []
class FakeRedis {
  constructor(...args) {
    this.args = args
    this.status = 'wait'
    this.currentDb = 0
    this.disconnected = false
    instances.push(this)
  }
  on() {}
  async connect() { this.status = 'ready' }
  disconnect() { this.disconnected = true; this.status = 'close' }
  async select(db) { this.currentDb = Number(db); return 'OK' }
  async call(...tokens) {
    const name = String(tokens[0]).toUpperCase()
    if (name === 'SELECT') { this.currentDb = Number(tokens[1]); return 'OK' }
    if (name === 'PING') return 'PONG'
    if (name === 'GET') return `value-from-db-${this.currentDb}`
    if (name === 'SCAN') return ['0', [`key-in-db-${this.currentDb}`]]
    if (name === 'TYPE') return 'string'
    if (name === 'PTTL') return -1
    return 'OK'
  }
  async scan() { return ['0', [`key-in-db-${this.currentDb}`]] }
  async type() { return 'string' }
  async pttl() { return -1 }
  async strlen() { return 5 }
  async get() { return `value-from-db-${this.currentDb}` }
  pipeline() { return { type: () => this, pttl: () => this, exec: async () => [] } }
}

const adapter = createRedisAdapter(record(), { loadRedis: async () => ({ default: FakeRedis }) })
try {
  // 1) 用户在命令台执行 SELECT 3（分类 dangerous，需允许写 + 确认；这里模拟已确认）
  const selected = await adapter.keyspace.command({ tokens: ['SELECT', '3'], timeoutMs: 1000 })
  console.log('command SELECT 3 =>', selected.reply, '| clients created:', instances.length)
  const client = instances[0]
  console.log('SELECT 之后同一个客户端是否被丢弃：', client.disconnected, '当前库：', client.currentDb)

  // 2) 随后界面在「库 0」上刷新键列表
  const scan = await adapter.keyspace.scan({ database: '0', pattern: '*', cursor: '0', count: 100 })
  console.log('在库 0 上 SCAN 实际拿到的键：', JSON.stringify(scan.keys))

  // 3) 随后「库 0」上读取某个键
  const got = await adapter.keyspace.get({ database: '0', key: 'session:42' })
  console.log('在库 0 上 GET 实际读到的值：', JSON.stringify(got.value))

  // 4) 随后「库 0」上的结构化删除
  await adapter.keyspace.write({ database: '0', op: 'del', key: 'session:42', timeoutMs: 1000 })
  console.log('在库 0 上 DEL 实际作用库号：', client.currentDb, '(客户端仍是第一个实例:', instances.length === 1, ')')
  console.log('SECOND SELECT 不在 isConnectionStateCommand 里 ⇒ 客户端不会被丢弃，污染持续存在')
} finally {
  await adapter.close()
}
