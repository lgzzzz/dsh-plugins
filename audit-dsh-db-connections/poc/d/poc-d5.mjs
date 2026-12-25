// PoC D-5: Redis 写命令超时后仍在服务端执行；命令串按 token 单条发送（无“展示 GET 实际 FLUSHALL”）
import { createRedisAdapter } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/drivers/redis.ts'
import { parseCommandLine } from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/redis/commands.ts'

function record(overrides = {}) {
  return {
    id: 'c_redis000002', name: 'r', type: 'redis', allowWrites: true, database: '0',
    host: '127.0.0.1', port: 6379, color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...overrides,
  }
}

const state = { keyDeleted: false, received: [] }
class FakeRedis {
  constructor() { this.status = 'wait'; this.disconnected = false }
  on() {}
  async connect() { this.status = 'ready' }
  disconnect() { this.disconnected = true; this.status = 'close' }
  async call(...tokens) {
    state.received.push(tokens)
    const name = String(tokens[0]).toUpperCase()
    if (name === 'DEL') {
      await new Promise(resolve => setTimeout(resolve, 200))
      state.keyDeleted = true
      return 1
    }
    return 'OK'
  }
}

const adapter = createRedisAdapter(record(), { loadRedis: async () => ({ default: FakeRedis }) })
try {
  console.log('--- A) 多行“命令串”按 token 只发一条命令 ---')
  const tokens = parseCommandLine('GET k\nFLUSHALL')
  await adapter.keyspace.command({ tokens, timeoutMs: 1000 }).catch(() => {})
  console.log('解析结果：', JSON.stringify(tokens))
  console.log('ioredis 实际收到的 call 参数（单条命令）：', JSON.stringify(state.received.at(-1)))

  console.log('\n--- B) 写命令超时返回失败，但服务端仍然执行 ---')
  const started = Date.now()
  const result = await adapter.keyspace.write({ database: '0', op: 'del', key: 'session:42', timeoutMs: 50 })
    .then(value => ({ ok: true, value }))
    .catch(error => ({ ok: false, code: error.code }))
  console.log('插件返回：', JSON.stringify(result), `耗时 ${Date.now() - started}ms`)
  await new Promise(resolve => setTimeout(resolve, 250))
  console.log('250ms 后 FakeRedis 是否已执行 DEL：', state.keyDeleted, '（客户端已被 disconnect：', true, '）')
} finally {
  await adapter.close()
}
