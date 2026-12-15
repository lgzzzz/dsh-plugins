/**
 * Redis 驱动 keyspace（scan / get / command / write）边界与畸形回复测试。
 *
 * 覆盖模块：`src/host/drivers/redis.ts` 的键空间四条通道，以及它们共用的
 * pipeline 元数据、超时 / 取消竞速、SET 前 TYPE 校验、连接态命令丢弃客户端。
 *
 * 与已有测试的分工：
 * - `test/coverage-drivers-nosql.test.mjs` 已覆盖基础 SCAN / 各类型读取、命令通道
 *   call / sendCommand、基础超时与取消、LRU 与关闭；本文件不重复这些正常路径，
 *   而是补齐「恰好等于 / 少 1 / 多 1」的阈值、空串 / null / 非字符串 / NaN / Infinity 等
 *   输入归一化、畸形回复（非数组、缺项、错位、非字符串值）、错误根因还原与清理路径。
 * - `test/nosql-fixes.test.mjs` 已覆盖 SELECT 污染、写超时 / 取消文案与 SET 冲突提示；
 *   本文件换维度验证全部写 op 的 token / affected、TYPE 校验挂起时的取消 / 超时、
 *   预中止顺序、响应后取消与连接态命令在成功 / 失败后的丢弃。
 * - 全部用假驱动注入，不连接真实 Redis、不访问网络；超时用毫秒级值或立即取消，
 *   超时归一化通过捕获 `setTimeout` 的延迟断言，保证单文件快速且确定性。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createRedisAdapter } from '../src/host/drivers/redis.ts'
import { DbError } from '../src/host/errors.ts'

// ---------------------------------------------------------------------------
// 辅助：连接记录、断言与假驱动
// ---------------------------------------------------------------------------

/** 连接记录工厂。 */
function record(extra = {}) {
  return {
    id: 'r1',
    name: 'r1',
    type: 'redis',
    allowWrites: true,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    host: '127.0.0.1',
    port: 6379,
    database: '0',
    ...extra,
  }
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

/** 用假驱动建一个 Redis 适配器。 */
function adapterOf(fake, extra = {}, deps = {}) {
  return createRedisAdapter(record(extra), {
    loadRedis: async () => fake.module,
    ...deps,
  })
}

/**
 * 造一个可按需改写的假 ioredis 模块。
 *
 * - `options.methods`：直接替换实例方法（绕过默认实现，用于断言原始调用参数）；
 * - `options.without`：删掉默认方法（模拟只实现 sendCommand 的替身）；
 * - `options.fail`：按方法名注入抛错（值可以是 Error 或非 Error），每次抛完可由测试删除；
 * - `options.<method>`：为默认方法提供返回值 / 行为，方法内部已记录参数到 `calls`；
 * - `options.pipelineExec`：替换 `pipeline.exec()` 的回复；
 * - `options.disconnectError`：`disconnect()` 抛错，用于验证清理逻辑。
 */
function fakeRedis(options = {}) {
  const instances = []
  const pipelineQueues = []
  let pipelines = 0
  const fail = (name) => {
    const error = options.fail?.[name]
    if (error !== undefined) throw error
  }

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
      for (const name of options.without ?? []) this[name] = undefined
      for (const [name, fn] of Object.entries(options.methods ?? {})) this[name] = fn.bind(this)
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
      if (options.emitOnConnect !== undefined) {
        this.emit(options.emitOnConnect.event, options.emitOnConnect.error)
      }
    }

    async select(index) {
      this.calls.push(['SELECT', String(index)])
      this.condition = { ...(this.condition ?? {}), select: Number(index) }
      return 'OK'
    }

    async call(...tokens) {
      this.calls.push(tokens)
      fail('call')
      if (options.call !== undefined) return await options.call(this, tokens)
      return null
    }

    async sendCommand(tokens) {
      this.calls.push(tokens)
      fail('sendCommand')
      if (options.sendCommand !== undefined) return await options.sendCommand(this, tokens)
      return null
    }

    async type(key) {
      this.calls.push(['TYPE', key])
      fail('type')
      if (options.type !== undefined) return await options.type(this, key)
      return this.types[key] ?? 'none'
    }

    async pttl(key) {
      this.calls.push(['PTTL', key])
      fail('pttl')
      if (options.pttl !== undefined) return await options.pttl(this, key)
      return -1
    }

    async strlen(key) {
      this.calls.push(['STRLEN', key])
      fail('strlen')
      if (options.strlen !== undefined) return await options.strlen(this, key)
      return 0
    }

    async get(key) {
      this.calls.push(['GET', key])
      fail('get')
      if (options.get !== undefined) return await options.get(this, key)
      return null
    }

    async getrange(key, start, end) {
      this.calls.push(['GETRANGE', key, start, end])
      fail('getrange')
      if (options.getrange !== undefined) return await options.getrange(this, key, start, end)
      return ''
    }

    async hlen(key) {
      this.calls.push(['HLEN', key])
      fail('hlen')
      if (options.hlen !== undefined) return await options.hlen(this, key)
      return 0
    }

    async hscan(key, cursor, ...rest) {
      this.calls.push(['HSCAN', key, cursor, ...rest])
      fail('hscan')
      if (options.hscan !== undefined) return await options.hscan(this, key, cursor, rest)
      return ['0', []]
    }

    async llen(key) {
      this.calls.push(['LLEN', key])
      fail('llen')
      if (options.llen !== undefined) return await options.llen(this, key)
      return 0
    }

    async lrange(key, start, end) {
      this.calls.push(['LRANGE', key, start, end])
      fail('lrange')
      if (options.lrange !== undefined) return await options.lrange(this, key, start, end)
      return []
    }

    async scard(key) {
      this.calls.push(['SCARD', key])
      fail('scard')
      if (options.scard !== undefined) return await options.scard(this, key)
      return 0
    }

    async sscan(key, cursor, ...rest) {
      this.calls.push(['SSCAN', key, cursor, ...rest])
      fail('sscan')
      if (options.sscan !== undefined) return await options.sscan(this, key, cursor, rest)
      return ['0', []]
    }

    async zcard(key) {
      this.calls.push(['ZCARD', key])
      fail('zcard')
      if (options.zcard !== undefined) return await options.zcard(this, key)
      return 0
    }

    async zrange(key, start, end, ...rest) {
      this.calls.push(['ZRANGE', key, start, end, ...rest])
      fail('zrange')
      if (options.zrange !== undefined) return await options.zrange(this, key, start, end, rest)
      return []
    }

    async xlen(key) {
      this.calls.push(['XLEN', key])
      fail('xlen')
      if (options.xlen !== undefined) return await options.xlen(this, key)
      return 0
    }

    async xrange(key, start, end, ...rest) {
      this.calls.push(['XRANGE', key, start, end, ...rest])
      fail('xrange')
      if (options.xrange !== undefined) return await options.xrange(this, key, start, end, rest)
      return []
    }

    async scan(cursor, ...rest) {
      this.calls.push(['SCAN', cursor, ...rest])
      fail('scan')
      if (options.scan !== undefined) return await options.scan(this, cursor, rest)
      return ['0', []]
    }

    pipeline() {
      pipelines += 1
      const instance = this
      const queue = []
      const pipeline = {
        type(key) {
          queue.push(['TYPE', key])
          return pipeline
        },
        pttl(key) {
          queue.push(['PTTL', key])
          return pipeline
        },
        async exec() {
          pipelineQueues.push(queue)
          if (options.pipelineExec !== undefined) return await options.pipelineExec(queue, instance)
          return queue.map(([name, key]) => [null, name === 'TYPE' ? (instance.types[key] ?? 'none') : -1])
        },
      }
      return pipeline
    }

    disconnect() {
      this.disconnects += 1
      this.status = 'end'
      if (options.disconnectError !== undefined) throw options.disconnectError
    }
  }

  return {
    module: { default: FakeRedis },
    instances,
    pipelineQueues,
    pipelineCount: () => pipelines,
  }
}

/** 临时记录 `setTimeout` 的延迟并放行真实定时器（调用方负责在回调前取消 / 结束）。 */
async function withRecordedSetTimeout(fn) {
  const original = globalThis.setTimeout
  const delays = []
  const recorded = function recordedSetTimeout(callback, delay, ...args) {
    delays.push(delay)
    return original.call(globalThis, callback, delay, ...args)
  }
  globalThis.setTimeout = recorded
  try {
    await fn()
  } finally {
    globalThis.setTimeout = original
  }
  return delays
}

/** 用 hangs 的 call 触发命令超时归一化；在命令把监听器挂好后立即取消，避免真实等待。 */
async function commandTimeoutDelays(timeoutMs) {
  const controller = new AbortController()
  const fake = fakeRedis({
    call: () => {
      queueMicrotask(() => controller.abort())
      return new Promise(() => {})
    },
  })
  const adapter = adapterOf(fake)
  try {
    const delays = await withRecordedSetTimeout(async () => {
      await rejectsCode(
        () => adapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs, signal: controller.signal }),
        'CANCELLED',
      )
    })
    return delays
  } finally {
    await adapter.close()
  }
}

/** 写路径超时归一化：同样在写入发出后立即取消，只观察定时器延迟。 */
async function writeTimeoutDelays(timeoutMs) {
  const controller = new AbortController()
  const fake = fakeRedis({
    call: () => {
      queueMicrotask(() => controller.abort())
      return new Promise(() => {})
    },
  })
  const adapter = adapterOf(fake)
  try {
    const delays = await withRecordedSetTimeout(async () => {
      await rejectsCode(
        () => adapter.keyspace.write({ op: 'del', key: 'k', timeoutMs, signal: controller.signal }),
        'CANCELLED',
      )
    })
    return delays
  } finally {
    await adapter.close()
  }
}

/**
 * 模拟「响应返回后才报告中止」的 signal：
 * 监听器被移除前 aborted 为 false，移除后变为 true（真实 AbortSignal 无法在监听器移除后改变状态，
 * 这里用于覆盖命令 / 写路径在响应后再次检查 aborted 的防御分支）。
 */
function lateAbortSignal() {
  let removed = false
  return {
    get aborted() {
      return removed
    },
    addEventListener() {},
    removeEventListener() {
      removed = true
    },
  }
}

// ---------------------------------------------------------------------------
// scan
// ---------------------------------------------------------------------------

test('scan：database / pattern / cursor / count 的缺省与夹取边界', async () => {
  const fake = fakeRedis({ scan: async () => ['0', []] })
  const adapter = adapterOf(fake, { database: '1' })
  const scan = options => adapter.keyspace.scan(options)
  const lastScan = () => fake.instances.at(-1).calls.at(-1)

  try {
    await scan({})
    assert.equal(fake.instances[0].options.db, 1, '缺省 database 使用连接记录的库号')
    assert.deepEqual(lastScan(), ['SCAN', '0', 'MATCH', '*', 'COUNT', 100])

    await scan({ database: null, pattern: null, cursor: null, count: null })
    assert.deepEqual(lastScan(), ['SCAN', '0', 'MATCH', '*', 'COUNT', 100], 'null 字段按缺省处理')

    const countCases = [
      [0, 1], [-8, 1], [0.9, 1], [-0.5, 1], [1, 1], [2.9, 2], [10.9, 10],
      [500, 500], [500.9, 500], [501, 500], [800, 500],
      [-Infinity, 100], [Infinity, 100], [Number.NaN, 100], ['20', 100], ['abc', 100],
      [true, 100], [undefined, 100], [null, 100],
    ]
    for (const [count, expected] of countCases) {
      await scan({ count })
      assert.deepEqual(lastScan(), ['SCAN', '0', 'MATCH', '*', 'COUNT', expected], `count=${String(count)}`)
    }

    const patternCases = [
      ['', '*'], [null, '*'], [undefined, '*'], [42, '*'], [['user:*'], '*'], ['user:*', 'user:*'], [' ', ' '],
    ]
    for (const [pattern, expected] of patternCases) {
      await scan({ pattern })
      assert.deepEqual(lastScan(), ['SCAN', '0', 'MATCH', expected, 'COUNT', 100], `pattern=${String(pattern)}`)
    }

    const cursorCases = [
      ['', '0'], [null, '0'], [undefined, '0'], [0, '0'], [42, '0'], [{}, '0'], ['7', '7'], ['abc', 'abc'],
    ]
    for (const [cursor, expected] of cursorCases) {
      await scan({ cursor })
      assert.deepEqual(lastScan(), ['SCAN', expected, 'MATCH', '*', 'COUNT', 100], `cursor=${String(cursor)}`)
    }

    // 请求的 database 优先于记录；空串按库 0 处理。
    await scan({ database: '1', count: 10 })
    assert.equal(fake.instances.at(-1).options.db, 1)
    await scan({ database: '', count: 10 })
    assert.equal(fake.instances.at(-1).options.db, 0, 'database 空串按库 0')
  } finally {
    await adapter.close()
  }

  // 记录里没有库号时回落到连接串里的库号。
  const urlFake = fakeRedis()
  const urlAdapter = adapterOf(urlFake, { database: undefined, url: 'redis://127.0.0.1:6379/2' })
  try {
    await urlAdapter.keyspace.scan({})
    assert.equal(urlFake.instances[0].options.db, 2)
  } finally {
    await urlAdapter.close()
  }
})

test('scan：畸形回复、空页、500 键截断、pipeline 元数据与错误还原', async () => {
  let scanReply = ['0', []]
  let pipelineResult = []
  let pipelineError
  const fake = fakeRedis({
    scan: async () => scanReply,
    pipelineExec: async () => {
      if (pipelineError !== undefined) throw pipelineError
      return pipelineResult
    },
  })
  const adapter = adapterOf(fake)
  const scan = () => adapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 })

  try {
    const pipelinesBefore = fake.pipelineCount()
    scanReply = [null, null]
    assert.deepEqual(await scan(), { keys: [], cursor: '0', scanned: 0, finished: true })
    assert.equal(fake.pipelineCount(), pipelinesBefore, '空 keys 不创建 pipeline')

    scanReply = ['5', 'not-an-array']
    assert.deepEqual(await scan(), { keys: [], cursor: '5', scanned: 0, finished: false })
    assert.equal(fake.pipelineCount(), pipelinesBefore)

    scanReply = [0, []]
    assert.deepEqual(await scan(), { keys: [], cursor: '0', scanned: 0, finished: true })

    // cursor 为 null 时回落 '0'；数字 cursor 转成字符串。
    scanReply = [null, ['a']]
    pipelineResult = [[null, 'string'], [null, '-2']]
    assert.deepEqual(await scan(), {
      keys: [{ key: 'a', type: 'string', ttlMs: -2 }],
      cursor: '0',
      scanned: 1,
      finished: true,
    })

    scanReply = [12, ['a']]
    assert.deepEqual(await scan(), {
      keys: [{ key: 'a', type: 'string', ttlMs: -2 }],
      cursor: '12',
      scanned: 1,
      finished: false,
    })

    // 超过 500 个键：只保留前 500 个，pipeline 只下发这 500 个键的 TYPE / PTTL。
    scanReply = ['7', Array.from({ length: 600 }, (_, index) => `k${index}`)]
    pipelineResult = Array.from({ length: 600 }, (_, index) => [
      [null, index % 2 === 0 ? 'string' : 'hash'],
      [null, index % 2 === 0 ? -1 : index],
    ]).flat()
    const bigPage = await scan()
    assert.equal(bigPage.keys.length, 500)
    assert.equal(bigPage.scanned, 500)
    assert.equal(bigPage.cursor, '7')
    assert.equal(bigPage.finished, false)
    assert.deepEqual(bigPage.keys[0], { key: 'k0', type: 'string', ttlMs: -1 })
    assert.deepEqual(bigPage.keys[499], { key: 'k499', type: 'hash', ttlMs: 499 })
    const bigQueue = fake.pipelineQueues.at(-1)
    assert.equal(bigQueue.length, 1000)
    assert.deepEqual(bigQueue[0], ['TYPE', 'k0'])
    assert.deepEqual(bigQueue[1], ['PTTL', 'k0'])
    assert.deepEqual(bigQueue[998], ['TYPE', 'k499'])
    assert.deepEqual(bigQueue[999], ['PTTL', 'k499'])
    assert.equal(bigQueue.some(([, key]) => key === 'k500'), false, '超过 500 的键不进入 pipeline')

    // pipeline 回复是成对的 [error, value]：取第二项，错误项不阻断取值的归一化。
    scanReply = ['3', ['t', 'u', 'v']]
    pipelineResult = [
      [new Error('WRONGTYPE'), 'string'],
      [new Error('ERR'), '2500'],
      [null, 42],
      [null, Number.NaN],
      [null, null],
    ]
    assert.deepEqual((await scan()).keys, [
      { key: 't', type: 'string', ttlMs: 2500 },
      { key: 'u', type: '42', ttlMs: -1 },
      { key: 'v', type: 'none', ttlMs: -1 },
    ])

    // 扁平数组、null、缺失项：逐项回落 none / -1。
    pipelineResult = ['string', -2, null, undefined, 7, '1500']
    assert.deepEqual((await scan()).keys, [
      { key: 't', type: 'string', ttlMs: -2 },
      { key: 'u', type: 'none', ttlMs: -1 },
      { key: 'v', type: '7', ttlMs: 1500 },
    ])

    pipelineResult = null
    assert.deepEqual((await scan()).keys, [
      { key: 't', type: 'none', ttlMs: -1 },
      { key: 'u', type: 'none', ttlMs: -1 },
      { key: 'v', type: 'none', ttlMs: -1 },
    ])

    pipelineResult = []
    assert.deepEqual((await scan()).keys, [
      { key: 't', type: 'none', ttlMs: -1 },
      { key: 'u', type: 'none', ttlMs: -1 },
      { key: 'v', type: 'none', ttlMs: -1 },
    ])

    // pipeline.exec 抛错：按驱动错误映射。
    pipelineError = new Error('LOADING Redis is loading the dataset in memory')
    const pipelineFailure = await rejectsCode(scan, 'BUSY')
    assert.match(pipelineFailure.message, /加载/)
  } finally {
    await adapter.close()
  }

  // SCAN 自身抛错：按文案分类。
  const loadingFake = fakeRedis({
    scan: async () => {
      throw new Error('LOADING Redis is loading the dataset in memory')
    },
  })
  const loadingAdapter = adapterOf(loadingFake)
  try {
    const loading = await rejectsCode(
      () => loadingAdapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 }),
      'BUSY',
    )
    assert.match(loading.message, /加载/)
  } finally {
    await loadingAdapter.close()
  }

  // 通用断连文案 + error 事件根因：还原成具体错误码与根因详情。
  const noauth = Object.assign(new Error('NOAUTH Authentication required'), { code: 'NOAUTH' })
  const rootFake = fakeRedis({
    emitOnConnect: { event: 'error', error: noauth },
    scan: async () => {
      throw new Error('Connection is closed')
    },
  })
  const rootAdapter = adapterOf(rootFake)
  try {
    const root = await rejectsCode(
      () => rootAdapter.keyspace.scan({ pattern: '*', cursor: '0', count: 10 }),
      'AUTH_FAILED',
    )
    assert.match(root.message, /认证失败/)
    assert.match(String(root.detail), /NOAUTH/)
  } finally {
    await rootAdapter.close()
  }
})

// ---------------------------------------------------------------------------
// get：输入归一化与各类型边界
// ---------------------------------------------------------------------------

test('get：key 原样、cursor 透传与 count 夹取边界', async () => {
  const fake = fakeRedis({
    type: async () => 'hash',
    hscan: async () => ['9', ['f', 'v']],
  })
  const adapter = adapterOf(fake, { database: '2' })
  const client = () => fake.instances.at(-1)

  try {
    // key 不做 trim；每个读取命令都收到原样的 key。
    const first = await adapter.keyspace.get({ key: '  spaced key  ', cursor: '7', count: 5 })
    assert.equal(first.key, '  spaced key  ')
    assert.equal(first.cursor, '9')
    assert.deepEqual(client().calls, [
      ['TYPE', '  spaced key  '],
      ['PTTL', '  spaced key  '],
      ['HLEN', '  spaced key  '],
      ['HSCAN', '  spaced key  ', '7', 'COUNT', 5],
    ])

    // cursor 空串 / 非字符串回落到 '0'，合法字符串原样透传。
    for (const [cursor, expected] of [['', '0'], [null, '0'], [undefined, '0'], [42, '0'], ['7', '7'], ['0', '0']]) {
      await adapter.keyspace.get({ key: 'h', cursor, count: 10 })
      assert.deepEqual(client().calls.at(-1), ['HSCAN', 'h', expected, 'COUNT', 10], `cursor=${String(cursor)}`)
    }

    // count 夹到 [1, 200]；非有限数 / 非数字回落 200；小数截断。
    const countCases = [
      [0, 1], [-5, 1], [0.9, 1], [1, 1], [2.9, 2], [199, 199], [200, 200],
      [201, 200], [500, 200], [Number.NaN, 200], [Infinity, 200], ['5', 200],
      [null, 200], [undefined, 200],
    ]
    for (const [count, expected] of countCases) {
      await adapter.keyspace.get({ key: 'h', count })
      assert.deepEqual(client().calls.at(-1), ['HSCAN', 'h', '0', 'COUNT', expected], `count=${String(count)}`)
    }

    // database 缺省 / null 回到连接记录的库号。
    await adapter.keyspace.get({ key: 'h' })
    assert.equal(client().options.db, 2, '缺省 database 使用连接记录的库号')
    await adapter.keyspace.get({ key: 'h', database: null })
    assert.equal(client().options.db, 2, 'database=null 回落到记录')
  } finally {
    await adapter.close()
  }
})

test('get：type 大小写 / 非字符串 / null 与未知模块类型只回元数据', async () => {
  let typeValue = 'json'
  let pttlValue = -1
  const fake = fakeRedis({
    type: async () => typeValue,
    pttl: async () => pttlValue,
    strlen: async () => 0,
    get: async () => 'v',
  })
  const adapter = adapterOf(fake)
  const client = () => fake.instances[0]

  try {
    const typeCases = [
      ['STRING', 'STRING'], ['Hash', 'Hash'], ['JSON', 'JSON'], ['ReJSON-RL', 'ReJSON-RL'],
      ['none', 'none'], [42, '42'], [null, 'null'], [undefined, 'undefined'], [false, 'false'],
    ]
    for (const [raw, expected] of typeCases) {
      typeValue = raw
      const before = fake.instances[0]?.calls.length ?? 0
      const value = await adapter.keyspace.get({ key: 'k' })
      assert.deepEqual(
        value,
        { key: 'k', type: expected, ttlMs: -1, length: 0, value: null, truncated: false },
        `type=${String(raw)}`,
      )
      assert.deepEqual(
        client().calls.slice(before),
        [['TYPE', 'k'], ['PTTL', 'k']],
        '未知 / 模块类型不调用取值命令',
      )
    }

    // pttl 取值归一化：有限数字与数字字符串保留，空值 / 非数字回落 -1。
    typeValue = 'json'
    const pttlCases = [
      [-1, -1], [-2, -2], [-5, -5], [0, 0], ['1500', 1500], ['-2', -2], ['', -1], ['abc', -1],
      [null, -1], [undefined, -1], [Number.NaN, -1], [Infinity, -1], [-Infinity, -1], [true, 1],
    ]
    for (const [raw, expected] of pttlCases) {
      pttlValue = raw
      const value = await adapter.keyspace.get({ key: 'k' })
      assert.equal(value.ttlMs, expected, `pttl=${String(raw)}`)
      assert.equal(value.type, 'json')
      assert.equal(value.value, null)
      assert.equal(value.truncated, false)
    }
  } finally {
    await adapter.close()
  }
})

test('get string：strlen 64 KiB 阈值与 GET / GETRANGE 归一化', async () => {
  let strlenValue = 0
  let getValue = 'v'
  let getrangeValue = ''
  const fake = fakeRedis({
    type: async () => 'string',
    pttl: async () => 1234,
    strlen: async () => strlenValue,
    get: async () => getValue,
    getrange: async () => getrangeValue,
  })
  const adapter = adapterOf(fake)
  const client = () => fake.instances[0]
  const get = () => adapter.keyspace.get({ key: 's', count: 5 })

  try {
    // strlen 0：走 GET。
    strlenValue = 0
    getValue = 'hello'
    let before = fake.instances[0]?.calls.length ?? 0
    let value = await get()
    assert.deepEqual(value, {
      key: 's', type: 'string', ttlMs: 1234, length: 0, value: 'hello', truncated: false,
    })
    assert.deepEqual(client().calls.slice(before), [
      ['TYPE', 's'], ['PTTL', 's'], ['STRLEN', 's'], ['GET', 's'],
    ])

    // 恰好 65536：仍走 GET，不截断。
    strlenValue = 65536
    getValue = 'x'
    before = fake.instances[0]?.calls.length ?? 0
    value = await get()
    assert.equal(value.length, 65536)
    assert.equal(value.truncated, false)
    assert.equal(value.value, 'x')
    assert.deepEqual(client().calls.slice(before), [
      ['TYPE', 's'], ['PTTL', 's'], ['STRLEN', 's'], ['GET', 's'],
    ])

    // 65537：走 GETRANGE 0..65535，标记截断。
    strlenValue = 65537
    getrangeValue = 'y'
    before = fake.instances[0]?.calls.length ?? 0
    value = await get()
    assert.equal(value.length, 65537)
    assert.equal(value.truncated, true)
    assert.equal(value.value, 'y')
    assert.deepEqual(client().calls.slice(before), [
      ['TYPE', 's'], ['PTTL', 's'], ['STRLEN', 's'], ['GETRANGE', 's', 0, 65535],
    ])

    // GETRANGE 返回 null / 数字。
    strlenValue = 70000
    getrangeValue = null
    value = await get()
    assert.equal(value.value, null)
    assert.equal(value.length, 70000)
    assert.equal(value.truncated, true)

    getrangeValue = 42
    value = await get()
    assert.equal(value.value, '42')
    assert.equal(value.truncated, true)

    // strlen 非数字 / NaN / Infinity 归结为 0。
    strlenValue = 'abc'
    getValue = 123
    before = fake.instances[0]?.calls.length ?? 0
    value = await get()
    assert.deepEqual(value, {
      key: 's', type: 'string', ttlMs: 1234, length: 0, value: '123', truncated: false,
    })
    assert.deepEqual(client().calls.slice(before), [
      ['TYPE', 's'], ['PTTL', 's'], ['STRLEN', 's'], ['GET', 's'],
    ])

    strlenValue = Number.NaN
    getValue = null
    value = await get()
    assert.equal(value.length, 0)
    assert.equal(value.value, null)
    assert.equal(value.truncated, false)

    strlenValue = 0
    getValue = undefined
    value = await get()
    assert.equal(value.value, null)

    getValue = 0
    value = await get()
    assert.equal(value.value, '0')

    getValue = ''
    value = await get()
    assert.equal(value.value, '')

    strlenValue = Infinity
    getValue = 'v'
    value = await get()
    assert.equal(value.length, 0)
    assert.equal(value.value, 'v')
  } finally {
    await adapter.close()
  }
})

test('get hash：HSCAN 分页、itemLimit 边界、hlen 与畸形回复', async () => {
  let hlenValue = 0
  let hscanValue = ['0', []]
  const fake = fakeRedis({
    type: async () => 'hash',
    pttl: async () => -1,
    hlen: async () => hlenValue,
    hscan: async () => hscanValue,
  })
  const adapter = adapterOf(fake)
  const client = () => fake.instances[0]
  const get = options => adapter.keyspace.get({ key: 'h', ...options })

  try {
    const cases = [
      { hlen: 0, hscan: 'oops', count: 5, fields: [], cursor: '0', truncated: false, length: 0 },
      { hlen: 1, hscan: null, count: 5, fields: [], cursor: '0', truncated: true, length: 1 },
      { hlen: 1, hscan: [null, ['f', 'v']], count: 5, fields: [['f', 'v']], cursor: '0', truncated: false, length: 1 },
      { hlen: 1, hscan: [7, ['f', 'v']], count: 5, fields: [['f', 'v']], cursor: '7', truncated: false, length: 1 },
      {
        hlen: 2, hscan: ['0', ['a', '1', 'b', '2']], count: 2,
        fields: [['a', '1'], ['b', '2']], cursor: '0', truncated: false, length: 2,
      },
      {
        hlen: 5, hscan: ['9', ['a', '1', 'b', '2', 'c', '3']], count: 2,
        fields: [['a', '1'], ['b', '2']], cursor: '9', truncated: true, length: 5,
      },
      {
        hlen: 1, hscan: ['0', ['a', '1', 'b', '2']], count: 5,
        fields: [['a', '1'], ['b', '2']], cursor: '0', truncated: false, length: 1,
      },
      {
        hlen: 10, hscan: ['0', ['a', '1']], count: 5,
        fields: [['a', '1']], cursor: '0', truncated: true, length: 10,
      },
      // 奇数项：落单的最后一项忽略。
      {
        hlen: 2, hscan: ['0', ['a', '1', 'b']], count: 5,
        fields: [['a', '1']], cursor: '0', truncated: true, length: 2,
      },
      // 字段 / 值统一转字符串。
      {
        hlen: 3, hscan: ['0', ['a', 2, 'b', null, 3, true]], count: 5,
        fields: [['a', '2'], ['b', 'null'], ['3', 'true']], cursor: '0', truncated: false, length: 3,
      },
    ]
    for (const item of cases) {
      hlenValue = item.hlen
      hscanValue = item.hscan
      const before = fake.instances[0]?.calls.length ?? 0
      const value = await get({ count: item.count })
      assert.equal(value.type, 'hash')
      assert.equal(value.length, item.length)
      assert.equal(value.truncated, item.truncated)
      assert.equal(value.cursor, item.cursor)
      assert.deepEqual(value.value, { fields: item.fields })
      assert.deepEqual(client().calls.slice(before), [
        ['TYPE', 'h'], ['PTTL', 'h'], ['HLEN', 'h'], ['HSCAN', 'h', '0', 'COUNT', item.count],
      ], `hscan=${JSON.stringify(item.hscan)}`)
    }
  } finally {
    await adapter.close()
  }
})

test('get list：LRANGE 截断与畸形 / 非字符串项', async () => {
  let llenValue = 0
  let lrangeValue = []
  const fake = fakeRedis({
    type: async () => 'list',
    pttl: async () => -1,
    llen: async () => llenValue,
    lrange: async () => lrangeValue,
  })
  const adapter = adapterOf(fake)
  const client = () => fake.instances[0]
  const get = options => adapter.keyspace.get({ key: 'l', ...options })

  try {
    const cases = [
      { llen: 3, lrange: 'oops', count: 5, items: [], truncated: true, length: 3 },
      { llen: 0, lrange: null, count: 5, items: [], truncated: false, length: 0 },
      { llen: 10, lrange: [1, 2, 3, 4, 5], count: 2, items: ['1', '2'], truncated: true, length: 10 },
      { llen: 2, lrange: ['a', 'b'], count: 5, items: ['a', 'b'], truncated: false, length: 2 },
      { llen: 3, lrange: ['a', 'b', 'c'], count: 2, items: ['a', 'b'], truncated: true, length: 3 },
      {
        llen: 4, lrange: [1, null, false, { x: 1 }], count: 10,
        items: ['1', 'null', 'false', '[object Object]'], truncated: false, length: 4,
      },
      // llen > 0 但 LRANGE 为空：仍按截断处理。
      { llen: 5, lrange: [], count: 10, items: [], truncated: true, length: 5 },
      { llen: 'x', lrange: [], count: 10, items: [], truncated: false, length: 0 },
    ]
    for (const item of cases) {
      llenValue = item.llen
      lrangeValue = item.lrange
      const before = fake.instances[0]?.calls.length ?? 0
      const value = await get({ count: item.count })
      assert.equal(value.type, 'list')
      assert.equal(value.length, item.length)
      assert.equal(value.truncated, item.truncated)
      assert.deepEqual(value.value, { items: item.items })
      assert.deepEqual(client().calls.slice(before), [
        ['TYPE', 'l'], ['PTTL', 'l'], ['LLEN', 'l'], ['LRANGE', 'l', 0, item.count - 1],
      ], `lrange=${String(item.lrange)}`)
    }

    // count 缺省时 itemLimit 为 200。
    llenValue = 0
    lrangeValue = []
    const before = fake.instances[0]?.calls.length ?? 0
    await get({})
    assert.deepEqual(client().calls.slice(before), [
      ['TYPE', 'l'], ['PTTL', 'l'], ['LLEN', 'l'], ['LRANGE', 'l', 0, 199],
    ])
  } finally {
    await adapter.close()
  }
})

test('get set：SSCAN 分页、重复成员与畸形回复', async () => {
  let scardValue = 0
  let sscanValue = ['0', []]
  const fake = fakeRedis({
    type: async () => 'set',
    pttl: async () => -1,
    scard: async () => scardValue,
    sscan: async () => sscanValue,
  })
  const adapter = adapterOf(fake)
  const client = () => fake.instances[0]
  const get = options => adapter.keyspace.get({ key: 's', ...options })

  try {
    const cases = [
      { scard: 0, sscan: 'oops', count: 5, members: [], cursor: '0', truncated: false, length: 0 },
      { scard: 2, sscan: null, count: 5, members: [], cursor: '0', truncated: true, length: 2 },
      { scard: 1, sscan: [null, ['m']], count: 5, members: ['m'], cursor: '0', truncated: false, length: 1 },
      { scard: 3, sscan: ['5', ['a', 'b', 'c']], count: 2, members: ['a', 'b'], cursor: '5', truncated: true, length: 3 },
      { scard: 2, sscan: ['5', ['a', 'b']], count: 5, members: ['a', 'b'], cursor: '5', truncated: false, length: 2 },
      // 重复成员按原样保留，不做去重。
      { scard: 3, sscan: ['0', ['m', 'm', 'm']], count: 5, members: ['m', 'm', 'm'], cursor: '0', truncated: false, length: 3 },
      { scard: 2, sscan: ['0', [1, null]], count: 5, members: ['1', 'null'], cursor: '0', truncated: false, length: 2 },
      { scard: 3, sscan: ['0', []], count: 5, members: [], cursor: '0', truncated: true, length: 3 },
      { scard: 'x', sscan: ['0', []], count: 5, members: [], cursor: '0', truncated: false, length: 0 },
    ]
    for (const item of cases) {
      scardValue = item.scard
      sscanValue = item.sscan
      const before = fake.instances[0]?.calls.length ?? 0
      const value = await get({ count: item.count })
      assert.equal(value.type, 'set')
      assert.equal(value.length, item.length)
      assert.equal(value.truncated, item.truncated)
      assert.equal(value.cursor, item.cursor)
      assert.deepEqual(value.value, { members: item.members })
      assert.deepEqual(client().calls.slice(before), [
        ['TYPE', 's'], ['PTTL', 's'], ['SCARD', 's'], ['SSCAN', 's', '0', 'COUNT', item.count],
      ], `sscan=${JSON.stringify(item.sscan)}`)
    }

    // count 缺省时 itemLimit 为 200。
    scardValue = 0
    sscanValue = ['0', []]
    const before = fake.instances[0]?.calls.length ?? 0
    await get({})
    assert.deepEqual(client().calls.slice(before), [
      ['TYPE', 's'], ['PTTL', 's'], ['SCARD', 's'], ['SSCAN', 's', '0', 'COUNT', 200],
    ])
  } finally {
    await adapter.close()
  }
})

test('get zset：WITHSCORES 奇数项、分数归一化与截断', async () => {
  let zcardValue = 0
  let zrangeValue = []
  const fake = fakeRedis({
    type: async () => 'zset',
    pttl: async () => -1,
    zcard: async () => zcardValue,
    zrange: async () => zrangeValue,
  })
  const adapter = adapterOf(fake)
  const client = () => fake.instances[0]
  const get = options => adapter.keyspace.get({ key: 'z', ...options })

  try {
    const cases = [
      { zcard: 3, zrange: 'oops', count: 5, members: [], truncated: true, length: 3 },
      { zcard: 0, zrange: null, count: 5, members: [], truncated: false, length: 0 },
      {
        zcard: 1, zrange: ['a', '1.5', 'b'], count: 5,
        members: [{ member: 'a', score: 1.5 }], truncated: false, length: 1,
      },
      {
        zcard: 5, zrange: ['a', '1', 'b', '2', 'c', '3'], count: 2,
        members: [{ member: 'a', score: 1 }, { member: 'b', score: 2 }], truncated: true, length: 5,
      },
      { zcard: 'x', zrange: [], count: 5, members: [], truncated: false, length: 0 },
    ]
    for (const item of cases) {
      zcardValue = item.zcard
      zrangeValue = item.zrange
      const before = fake.instances[0]?.calls.length ?? 0
      const value = await get({ count: item.count })
      assert.equal(value.type, 'zset')
      assert.equal(value.length, item.length)
      assert.equal(value.truncated, item.truncated)
      assert.deepEqual(value.value, { members: item.members })
      assert.deepEqual(client().calls.slice(before), [
        ['TYPE', 'z'], ['PTTL', 'z'], ['ZCARD', 'z'], ['ZRANGE', 'z', 0, item.count - 1, 'WITHSCORES'],
      ], `zrange=${String(item.zrange)}`)
    }

    // 分数归一化：数字字符串解析为数字；非数字 / NaN / Infinity / 空串 / null / undefined / 对象 → 0。
    zcardValue = 11
    zrangeValue = [
      'a', '2', 'b', 'abc', 'c', Number.NaN, 'd', Infinity,
      'e', '', 'f', null, 'g', '  ', 'h', '1e3', 'i', -1.5, 'j', undefined, 'k', {},
    ]
    const normalized = await get({ count: 20 })
    assert.deepEqual(normalized.value, {
      members: [
        { member: 'a', score: 2 },
        { member: 'b', score: 0 },
        { member: 'c', score: 0 },
        { member: 'd', score: 0 },
        { member: 'e', score: 0 },
        { member: 'f', score: 0 },
        { member: 'g', score: 0 },
        { member: 'h', score: 1000 },
        { member: 'i', score: -1.5 },
        { member: 'j', score: 0 },
        { member: 'k', score: 0 },
      ],
    })
    assert.equal(normalized.length, 11)
    assert.equal(normalized.truncated, false)

    // count 缺省时 itemLimit 为 200。
    zcardValue = 0
    zrangeValue = []
    const before = fake.instances[0]?.calls.length ?? 0
    await get({})
    assert.deepEqual(client().calls.slice(before), [
      ['TYPE', 'z'], ['PTTL', 'z'], ['ZCARD', 'z'], ['ZRANGE', 'z', 0, 199, 'WITHSCORES'],
    ])
  } finally {
    await adapter.close()
  }
})

test('get stream：XRANGE COUNT 上限、条目畸形、跳过与截断', async () => {
  let xlenValue = 0
  let xrangeValue = []
  const fake = fakeRedis({
    type: async () => 'stream',
    pttl: async () => -1,
    xlen: async () => xlenValue,
    xrange: async () => xrangeValue,
  })
  const adapter = adapterOf(fake)
  const client = () => fake.instances[0]
  const get = options => adapter.keyspace.get({ key: 's', ...options })

  try {
    // COUNT 取 min(itemLimit, 100)；count 先按 [1, 200] 夹取。
    const countCases = [
      [500, 100], [200, 100], [101, 100], [100, 100], [50, 50], [1, 1],
      [0, 1], [-5, 1], [Number.NaN, 100], [Infinity, 100], ['3', 100],
      [undefined, 100], [null, 100],
    ]
    for (const [count, expected] of countCases) {
      xrangeValue = []
      await get({ count })
      assert.deepEqual(
        client().calls.at(-1),
        ['XRANGE', 's', '-', '+', 'COUNT', expected],
        `count=${String(count)}`,
      )
    }

    // 条目非数组跳过、fields 非数组按空、id 缺失 / null / 数字按字符串归一化。
    xlenValue = 10
    xrangeValue = [
      'bad-entry',
      [null, ['f', 'v']],
      [],
      ['1-1'],
      [5, ['a', 2, null]],
      ['2-2', 'not-fields'],
      [undefined, ['x']],
    ]
    let value = await get({ count: 10 })
    assert.equal(value.length, 10)
    assert.equal(value.truncated, true)
    assert.deepEqual(value.value, {
      entries: [
        { id: '', fields: ['f', 'v'] },
        { id: '', fields: [] },
        { id: '1-1', fields: [] },
        { id: '5', fields: ['a', '2', 'null'] },
        { id: '2-2', fields: [] },
        { id: '', fields: ['x'] },
      ],
    })

    // 达到 streamLimit 时 break：即使还有更多条目也不继续收集。
    xlenValue = 5
    xrangeValue = ['bad', ['1-1', []], ['2-2', []], ['3-3', []]]
    value = await get({ count: 2 })
    assert.deepEqual(value.value, {
      entries: [{ id: '1-1', fields: [] }, { id: '2-2', fields: [] }],
    })
    assert.equal(value.length, 5)
    assert.equal(value.truncated, true)

    // 恰好等于 streamLimit：不截断。
    xlenValue = 2
    value = await get({ count: 2 })
    assert.equal(value.value.entries.length, 2)
    assert.equal(value.truncated, false)

    // 回复非数组 / xlen 非数字。
    xlenValue = 2
    xrangeValue = 'oops'
    value = await get({ count: 5 })
    assert.deepEqual(value.value, { entries: [] })
    assert.equal(value.length, 2)
    assert.equal(value.truncated, true)

    xlenValue = 'x'
    value = await get({ count: 5 })
    assert.equal(value.length, 0)
    assert.equal(value.truncated, false)
  } finally {
    await adapter.close()
  }
})

test('get：各类型 / 公共读取命令抛错的错误映射', async () => {
  let typeValue = 'hash'
  let strlenValue = 0
  const failures = {}
  const fake = fakeRedis({
    type: async () => typeValue,
    strlen: async () => strlenValue,
    fail: failures,
  })
  const adapter = adapterOf(fake)

  try {
    const queryError = new Error('ERR unknown command')
    const loadingError = new Error('LOADING Redis is loading the dataset in memory')
    const closedError = new Error('Connection is closed')
    const readonlyError = new Error("READONLY You can't write against a read only replica.")
    const cases = [
      { type: 'hash', method: 'type', error: queryError, code: 'QUERY_FAILED' },
      { type: 'hash', method: 'pttl', error: loadingError, code: 'BUSY' },
      { type: 'string', method: 'strlen', error: queryError, code: 'QUERY_FAILED' },
      { type: 'string', method: 'get', error: closedError, code: 'CONNECTION_FAILED' },
      { type: 'string', strlen: 70000, method: 'getrange', error: closedError, code: 'CONNECTION_FAILED' },
      { type: 'hash', method: 'hlen', error: queryError, code: 'QUERY_FAILED' },
      { type: 'hash', method: 'hscan', error: closedError, code: 'CONNECTION_FAILED' },
      { type: 'list', method: 'llen', error: queryError, code: 'QUERY_FAILED' },
      { type: 'list', method: 'lrange', error: closedError, code: 'CONNECTION_FAILED' },
      { type: 'set', method: 'scard', error: queryError, code: 'QUERY_FAILED' },
      { type: 'set', method: 'sscan', error: closedError, code: 'CONNECTION_FAILED' },
      { type: 'zset', method: 'zcard', error: queryError, code: 'QUERY_FAILED' },
      { type: 'zset', method: 'zrange', error: closedError, code: 'CONNECTION_FAILED' },
      { type: 'stream', method: 'xlen', error: queryError, code: 'QUERY_FAILED' },
      { type: 'stream', method: 'xrange', error: closedError, code: 'CONNECTION_FAILED' },
      // 非 Error 抛出值同样按文案前缀分类。
      { type: 'string', method: 'type', error: "READONLY You can't write against a read only replica.", code: 'WRITES_DISABLED' },
    ]
    for (const item of cases) {
      typeValue = item.type
      strlenValue = item.strlen ?? 0
      failures[item.method] = item.error
      try {
        const error = await rejectsCode(() => adapter.keyspace.get({ key: 'k' }), item.code)
        assert.ok(error instanceof DbError)
        assert.equal(error.code, item.code, item.method)
      } finally {
        delete failures[item.method]
      }
    }
  } finally {
    await adapter.close()
  }

  // 通用断连文案 + error 事件里的具体根因：还原成根因对应的错误码。
  const wrongpass = Object.assign(new Error('WRONGPASS invalid username-password pair'), { code: 'WRONGPASS' })
  const rootFake = fakeRedis({
    type: async () => 'string',
    pttl: async () => -1,
    strlen: async () => 0,
    get: async () => {
      throw new Error('Connection is closed')
    },
    emitOnConnect: { event: 'error', error: wrongpass },
  })
  const rootAdapter = adapterOf(rootFake)
  try {
    const error = await rejectsCode(() => rootAdapter.keyspace.get({ key: 'k' }), 'AUTH_FAILED')
    assert.match(error.message, /认证失败/)
    assert.match(String(error.detail), /WRONGPASS/)
  } finally {
    await rootAdapter.close()
  }
})

// ---------------------------------------------------------------------------
// command
// ---------------------------------------------------------------------------

test('command：空 / 非法 token 在连接前报 INVALID_INPUT', async () => {
  const fake = fakeRedis()
  const adapter = adapterOf(fake)
  try {
    for (const tokens of [[], [''], ['bad command'], ['1ABC'], [123], [{}]]) {
      const error = await rejectsCode(
        () => adapter.keyspace.command({ tokens, timeoutMs: 100 }),
        'INVALID_INPUT',
      )
      assert.equal(error.field, 'command')
      assert.match(error.message, /命令/)
    }
    assert.equal(fake.instances.length, 0, '分类失败不建立连接')
  } finally {
    await adapter.close()
  }
})

test('command：call(...tokens) 优先、sendCommand(tokens) 兼容与回复归一化', async () => {
  // 同时有 call 与 sendCommand：call 优先，且 token 展开传入。
  const callArgs = []
  const bothFake = fakeRedis({
    methods: {
      async call(...args) {
        callArgs.push(args)
        return 'via-call'
      },
      async sendCommand() {
        throw new Error('有 call 时不应调用 sendCommand')
      },
    },
  })
  const bothAdapter = adapterOf(bothFake)
  try {
    const result = await bothAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 })
    assert.equal(result.reply, 'via-call')
    assert.deepEqual(callArgs, [['GET', 'k']], 'call 以展开的 token 调用')
  } finally {
    await bothAdapter.close()
  }

  // 只有 sendCommand：收到单个 token 数组。
  const sendArgs = []
  const sendFake = fakeRedis({
    without: ['call'],
    methods: {
      async sendCommand(...args) {
        sendArgs.push(args)
        return 'via-send'
      },
    },
  })
  const sendAdapter = adapterOf(sendFake)
  try {
    const sent = await sendAdapter.keyspace.command({ tokens: ['SET', 'k', 'v'], timeoutMs: 1000 })
    assert.equal(sent.reply, 'via-send')
    assert.equal(sent.class, 'write')
    assert.deepEqual(sendArgs, [[['SET', 'k', 'v']]], 'sendCommand 收到单个 token 数组')
  } finally {
    await sendAdapter.close()
  }

  // 两者都没有：QUERY_FAILED。
  const noneFake = fakeRedis({ without: ['call', 'sendCommand'] })
  const noneAdapter = adapterOf(noneFake)
  try {
    const noneError = await rejectsCode(
      () => noneAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 }),
      'QUERY_FAILED',
    )
    assert.match(noneError.message, /不支持发送命令/)
  } finally {
    await noneAdapter.close()
  }

  // 回复归一化：顶层 bigint / Uint8Array、嵌套结构、null / undefined / boolean。
  const replies = [
    [42n, '42'],
    [new Uint8Array([0, 255, 16]), {
      type: 'binary', bytes: 3, base64: Buffer.from([0, 255, 16]).toString('base64'),
    }],
    [
      [1n, new Uint8Array([1, 2]), { nested: [2n, null] }],
      [
        '1',
        { type: 'binary', bytes: 2, base64: Buffer.from([1, 2]).toString('base64') },
        { nested: ['2', null] },
      ],
    ],
    [null, null],
    [undefined, null],
    [true, true],
    [false, false],
  ]
  let replyValue
  const normFake = fakeRedis({ call: async () => replyValue })
  const normAdapter = adapterOf(normFake)
  try {
    for (const [input, expected] of replies) {
      replyValue = input
      const result = await normAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 })
      assert.deepEqual(result.reply, expected)
    }

    // 数组回复最多保留 1000 项。
    replyValue = Array.from({ length: 1001 }, (_, index) => index)
    const truncated = await normAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 })
    assert.equal(truncated.reply.length, 1000)
    assert.equal(truncated.reply[0], 0)
    assert.equal(truncated.reply[999], 999)
  } finally {
    await normAdapter.close()
  }

  // class 字段与 token 分类保持一致（大小写不敏感）。
  let classReply = null
  const classFake = fakeRedis({ call: async () => classReply })
  const classAdapter = adapterOf(classFake)
  try {
    for (const [tokens, expected] of [
      [['GET', 'k'], 'read'],
      [['get', 'k'], 'read'],
      [['SET', 'k', 'v'], 'write'],
      [['DEL', 'k'], 'write'],
      [['DEL', 'k1', 'k2'], 'dangerous'],
      [['FLUSHALL'], 'dangerous'],
      [['EVAL', 'return 1', '0'], 'dangerous'],
    ]) {
      const result = await classAdapter.keyspace.command({ tokens, timeoutMs: 1000 })
      assert.equal(result.class, expected, tokens.join(' '))
      assert.equal(result.reply, null)
    }
  } finally {
    await classAdapter.close()
  }
})

test('command：durationMs 取注入时钟，时钟回退时归零', async () => {
  let times = []
  let index = 0
  const fake = fakeRedis()
  const adapter = adapterOf(fake, {}, { now: () => times[index++] })
  try {
    for (const [start, end, expected] of [[1000, 1250, 250], [1000, 1000, 0], [1000, 999, 0], [0, 5, 5]]) {
      times = [start, end]
      index = 0
      const result = await adapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 })
      assert.equal(result.durationMs, expected, `${start} → ${end}`)
      assert.equal(index, 2, '一次命令只读取起止两次时钟')
    }
  } finally {
    await adapter.close()
  }
})

test('command：超时文案区分读写 / 高危，且超时后断开连接', async () => {
  const readFake = fakeRedis({ call: () => new Promise(() => {}) })
  const readAdapter = adapterOf(readFake)
  try {
    const error = await rejectsCode(
      () => readAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 7 }),
      'TIMEOUT',
    )
    assert.equal(error.message, 'Redis 命令执行超时（7 毫秒）')
    assert.equal(error.hint, undefined, '读命令超时没有「可能已执行」提示')
    assert.equal(readFake.instances[0].disconnects, 1)
  } finally {
    await readAdapter.close()
  }

  const writeFake = fakeRedis({ call: () => new Promise(() => {}) })
  const writeAdapter = adapterOf(writeFake)
  try {
    const error = await rejectsCode(
      () => writeAdapter.keyspace.command({ tokens: ['SET', 'k', 'v'], timeoutMs: 7 }),
      'TIMEOUT',
    )
    assert.equal(error.message, 'Redis 命令执行超时（7 毫秒）：结果未知，命令可能已在服务端执行')
    assert.match(String(error.hint), /EXISTS/)
    assert.match(String(error.hint), /核对/)
    assert.equal(writeFake.instances[0].disconnects, 1)
  } finally {
    await writeAdapter.close()
  }

  const dangerousFake = fakeRedis({ call: () => new Promise(() => {}) })
  const dangerousAdapter = adapterOf(dangerousFake)
  try {
    const error = await rejectsCode(
      () => dangerousAdapter.keyspace.command({ tokens: ['DEL', 'k1', 'k2'], timeoutMs: 7 }),
      'TIMEOUT',
    )
    assert.equal(error.message, 'Redis 命令执行超时（7 毫秒）：结果未知，命令可能已在服务端执行')
    assert.match(String(error.hint), /EXISTS/)
    assert.equal(dangerousFake.instances[0].disconnects, 1)
  } finally {
    await dangerousAdapter.close()
  }
})

test('command：timeoutMs 归一化（0 / 负 / NaN / Infinity / 小数 / 超上限）', async () => {
  const cases = [
    [0, 30000], [-5, 30000], [Number.NaN, 30000], [Infinity, 30000],
    [10.9, 10], [1, 1], [300000, 300000], [999999, 300000],
  ]
  for (const [input, expected] of cases) {
    const delays = await commandTimeoutDelays(input)
    assert.equal(
      delays.includes(expected),
      true,
      `timeoutMs=${String(input)} 应使用 ${expected}ms，实际记录 ${JSON.stringify(delays)}`,
    )
  }
})

test('command：预先中止不发送、执行中取消与响应后取消（读写文案区分）', async () => {
  // 预先中止：仍会先建立客户端（当前顺序），但不发送命令。
  const pre = new AbortController()
  pre.abort()
  const idle = fakeRedis()
  const idleAdapter = adapterOf(idle)
  try {
    const error = await rejectsCode(
      () => idleAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000, signal: pre.signal }),
      'CANCELLED',
    )
    assert.equal(error.message, '操作已取消')
    assert.equal(idle.instances.length, 1, '命令路径先取客户端再检查中止')
    assert.equal(idle.instances[0].calls.some(tokens => tokens[0] === 'GET'), false)
    assert.equal(idle.instances[0].disconnects, 0)
  } finally {
    await idleAdapter.close()
  }

  // 连接态命令预中止：finally 中照样丢弃客户端。
  const state = fakeRedis()
  const stateAdapter = adapterOf(state)
  try {
    await rejectsCode(
      () => stateAdapter.keyspace.command({ tokens: ['AUTH', 'p'], timeoutMs: 1000, signal: pre.signal }),
      'CANCELLED',
    )
    assert.equal(state.instances[0].disconnects, 1)
  } finally {
    await stateAdapter.close()
  }

  // 执行中取消：读命令只有通用文案；写 / 高危命令提示可能已在服务端执行，且都断开连接。
  for (const tokens of [['GET', 'k'], ['SET', 'k', 'v'], ['FLUSHALL']]) {
    const controller = new AbortController()
    const fake = fakeRedis({
      call: () => {
        queueMicrotask(() => controller.abort())
        return new Promise(() => {})
      },
    })
    const adapter = adapterOf(fake)
    try {
      const error = await rejectsCode(
        () => adapter.keyspace.command({ tokens, timeoutMs: 5000, signal: controller.signal }),
        'CANCELLED',
      )
      if (tokens[0] === 'GET') {
        assert.equal(error.message, '操作已取消')
        assert.equal(error.hint, undefined)
      } else {
        assert.equal(error.message, '操作已取消：写命令可能已在服务端执行')
        assert.equal(error.hint, '取消时命令已经发出：先用只读命令核对结果，再决定是否重试。')
      }
      assert.equal(fake.instances[0].disconnects, 1)
    } finally {
      await adapter.close()
    }
  }

  // 响应返回后信号中止：即使命令已有回复也按取消返回；读写文案区分，且不经过竞速断开。
  for (const [tokens, message, hint] of [
    [['GET', 'k'], '操作已取消', undefined],
    [
      ['SET', 'k', 'v'],
      '操作已取消：写命令可能已在服务端执行',
      '取消时命令已经发出：先用只读命令核对结果，再决定是否重试。',
    ],
    [
      ['FLUSHALL'],
      '操作已取消：写命令可能已在服务端执行',
      '取消时命令已经发出：先用只读命令核对结果，再决定是否重试。',
    ],
  ]) {
    const lateFake = fakeRedis({ call: async () => 'PONG' })
    const lateAdapter = adapterOf(lateFake)
    try {
      const signal = lateAbortSignal()
      const error = await rejectsCode(
        () => lateAdapter.keyspace.command({ tokens, timeoutMs: 5000, signal }),
        'CANCELLED',
      )
      assert.equal(error.message, message, tokens.join(' '))
      assert.equal(error.hint, hint, tokens.join(' '))
      assert.equal(lateFake.instances[0].disconnects, 0, '响应后取消不经过竞速断开路径')
    } finally {
      await lateAdapter.close()
    }
  }
})

test('command：服务端先报错、随后 signal 中止时保留原错误映射，不覆盖成 CANCELLED', async () => {
  // 服务端错误先返回；raceCommand 清理监听器时 signal 才中止（lateAbortSignal 模拟），
  // 旧实现会在 catch 里按 isAborted 覆盖成 CANCELLED，这里锁定修复后的契约。
  for (const [tokens, thrown, code, messagePattern] of [
    [
      ['GET', 'k'],
      new Error("READONLY You can't write against a read only replica."),
      'WRITES_DISABLED',
      /只读副本/,
    ],
    [['SET', 'k', 'v'], new Error('ERR unknown command'), 'QUERY_FAILED', /数据库操作失败/],
    [['FLUSHALL'], new Error('ERR unknown command'), 'QUERY_FAILED', /数据库操作失败/],
  ]) {
    const signal = lateAbortSignal()
    const fake = fakeRedis({
      call: async () => {
        throw thrown
      },
    })
    const adapter = adapterOf(fake)
    try {
      const error = await rejectsCode(
        () => adapter.keyspace.command({ tokens, timeoutMs: 5000, signal }),
        code,
      )
      assert.match(error.message, messagePattern, tokens.join(' '))
      // 探针：catch 执行时 signal 确实已经中止，说明原错误没有被取消分支改写。
      assert.equal(signal.aborted, true, '错误映射执行时 signal 已处于中止状态')
      const callsBeforeProbe = fake.instances[0].calls.length
      const probe = await rejectsCode(
        () => adapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 5000, signal }),
        'CANCELLED',
      )
      assert.equal(probe.message, '操作已取消')
      assert.equal(fake.instances[0].calls.length, callsBeforeProbe, '中止后的探针命令不应发送')
    } finally {
      await adapter.close()
    }
  }
})

test('command：连接态命令成功 / 失败都丢弃客户端；call 拒绝的错误映射', async () => {
  let response = () => 'OK'
  const fake = fakeRedis({ call: async () => response() })
  const adapter = adapterOf(fake)
  try {
    // 成功：丢弃客户端，下一条命令新建连接。
    assert.equal(
      (await adapter.keyspace.command({ tokens: ['AUTH', 'p'], timeoutMs: 1000 })).reply,
      'OK',
    )
    assert.equal(fake.instances[0].disconnects, 1)
    await adapter.keyspace.command({ tokens: ['PING'], timeoutMs: 1000 })
    assert.equal(fake.instances.length, 2)
    assert.equal(fake.instances[0].disconnects, 1)
    assert.equal(fake.instances[1].disconnects, 0)

    // 失败：仍在 finally 中丢弃客户端。
    response = () => {
      throw new Error('ERR MULTI calls can not be nested')
    }
    const error = await rejectsCode(
      () => adapter.keyspace.command({ tokens: ['MULTI'], timeoutMs: 1000 }),
      'QUERY_FAILED',
    )
    assert.match(error.message, /数据库操作失败/)
    assert.equal(fake.instances[1].disconnects, 1)
    assert.equal(fake.instances.length, 2)

    response = () => 'PONG'
    await adapter.keyspace.command({ tokens: ['PING'], timeoutMs: 1000 })
    assert.equal(fake.instances.length, 3, '失败丢弃后下一条命令新建连接')
  } finally {
    await adapter.close()
  }

  // 通用断连文案 + error 事件根因。
  const noauth = Object.assign(new Error('NOAUTH Authentication required'), { code: 'NOAUTH' })
  const rootFake = fakeRedis({
    emitOnConnect: { event: 'error', error: noauth },
    call: async () => {
      throw new Error('Connection is closed')
    },
  })
  const rootAdapter = adapterOf(rootFake)
  try {
    const error = await rejectsCode(
      () => rootAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 }),
      'AUTH_FAILED',
    )
    assert.match(error.message, /认证失败/)
    assert.match(String(error.detail), /NOAUTH/)
  } finally {
    await rootAdapter.close()
  }

  // 非 Error 的拒绝值：按文案前缀分类。
  const stringFake = fakeRedis({
    call: async () => {
      throw "READONLY You can't write against a read only replica."
    },
  })
  const stringAdapter = adapterOf(stringFake)
  try {
    const error = await rejectsCode(
      () => stringAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 }),
      'WRITES_DISABLED',
    )
    assert.match(error.message, /只读副本/)
  } finally {
    await stringAdapter.close()
  }

  // 无根因的通用断连文案。
  const closedFake = fakeRedis({
    call: async () => {
      throw new Error('Connection is closed')
    },
  })
  const closedAdapter = adapterOf(closedFake)
  try {
    const error = await rejectsCode(
      () => closedAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 1000 }),
      'CONNECTION_FAILED',
    )
    assert.match(error.message, /连接已断开/)
  } finally {
    await closedAdapter.close()
  }
})

// ---------------------------------------------------------------------------
// write
// ---------------------------------------------------------------------------

test('write：全部 op 的 token 生成与 affected 计数归一化', async () => {
  let replyValue = 'OK'
  const fake = fakeRedis({ call: async () => replyValue })
  const adapter = adapterOf(fake)
  const write = (options, value) => {
    replyValue = value
    return adapter.keyspace.write({ timeoutMs: 1000, ...options })
  }

  try {
    const cases = [
      [{ op: 'set', key: 'k', value: 'v' }, ['SET', 'k', 'v'], 'OK', 0],
      [{ op: 'set', key: 'k', value: 'v', ttlMs: 1500 }, ['SET', 'k', 'v', 'PX', '1500'], 1, 1],
      [{ op: 'set', key: 'k', value: 'v', ttlMs: 0 }, ['SET', 'k', 'v'], 0, 0],
      [{ op: 'set', key: 'k', value: 'v', ttlMs: -100 }, ['SET', 'k', 'v'], 'OK', 0],
      [{ op: 'set', key: 'k', value: 'v', ttlMs: 1.5 }, ['SET', 'k', 'v'], 'OK', 0],
      [{ op: 'hashSet', key: 'k', field: 'f', value: 'v' }, ['HSET', 'k', 'f', 'v'], 1, 1],
      [{ op: 'hashDel', key: 'k', field: 'f' }, ['HDEL', 'k', 'f'], 0, 0],
      [{ op: 'listPush', key: 'k', value: 'v' }, ['RPUSH', 'k', 'v'], 2, 2],
      [{ op: 'listPush', key: 'k', value: 'v', side: 'left' }, ['LPUSH', 'k', 'v'], 1, 1],
      [{ op: 'listSet', key: 'k', index: 2, value: 'v' }, ['LSET', 'k', '2', 'v'], 'OK', 0],
      [{ op: 'listRemove', key: 'k', value: 'v' }, ['LREM', 'k', '0', 'v'], 1, 1],
      [{ op: 'listRemove', key: 'k', value: 'v', count: -2 }, ['LREM', 'k', '-2', 'v'], 0, 0],
      [{ op: 'setAdd', key: 'k', value: 'v' }, ['SADD', 'k', 'v'], 1, 1],
      [{ op: 'setRemove', key: 'k', value: 'v' }, ['SREM', 'k', 'v'], 1, 1],
      [{ op: 'zsetAdd', key: 'k', value: 'v', score: 1.5 }, ['ZADD', 'k', '1.5', 'v'], 1, 1],
      [{ op: 'zsetRemove', key: 'k', value: 'v' }, ['ZREM', 'k', 'v'], 1, 1],
      [{ op: 'expire', key: 'k', ttlMs: 1000 }, ['PEXPIRE', 'k', '1000'], 1, 1],
      [{ op: 'persist', key: 'k' }, ['PERSIST', 'k'], 1, 1],
      [{ op: 'del', key: 'k' }, ['DEL', 'k'], 3, 3],
      [{ op: 'rename', key: 'a', newKey: 'b' }, ['RENAME', 'a', 'b'], 'OK', 0],
      [{ op: 'copy', key: 'a', newKey: 'b' }, ['COPY', 'a', 'b'], 1, 1],
    ]
    for (const [options, tokens, reply, affected] of cases) {
      const result = await write(options, reply)
      assert.deepEqual(result, { affected }, options.op)
      assert.deepEqual(fake.instances.at(-1).calls.at(-1), tokens, options.op)
    }

    // 写操作不走连接态命令的丢弃逻辑：全部复用同一条客户端且不断开。
    assert.equal(fake.instances.length, 1)
    assert.equal(fake.instances[0].disconnects, 0)

    // affected 只接受 number 回复；字符串 / null / undefined / boolean / bigint 一律 0，
    // 负数与特殊数字按回复原样保留。
    const replyCases = [
      [5, 5], [0, 0], [-3, -3], [1.9, 1.9], [Number.NaN, Number.NaN], [Infinity, Infinity],
      ['3', 0], ['OK', 0], [null, 0], [undefined, 0], [true, 0], [2n, 0],
    ]
    for (const [reply, affected] of replyCases) {
      const result = await write({ op: 'del', key: 'k' }, reply)
      assert.equal(result.affected, affected, `reply=${String(reply)}`)
    }
  } finally {
    await adapter.close()
  }
})

test('write set：TYPE 校验放行 none / string，冲突类型返回 CONFLICT 且不下发 SET', async () => {
  let typeValue = 'none'
  let typeError
  const fake = fakeRedis({
    type: async () => {
      if (typeError !== undefined) throw typeError
      return typeValue
    },
    call: async () => 'OK',
  })
  const adapter = adapterOf(fake)
  const client = () => fake.instances[0]

  try {
    // none / string 放行：先 TYPE 再 SET。
    for (const type of ['none', 'string']) {
      typeValue = type
      const before = fake.instances[0]?.calls.length ?? 0
      const result = await adapter.keyspace.write({ op: 'set', key: 'k', value: 'v', timeoutMs: 1000 })
      assert.deepEqual(result, { affected: 0 })
      assert.deepEqual(client().calls.slice(before), [['TYPE', 'k'], ['SET', 'k', 'v']], `type=${type}`)
    }

    // 非 set 的写操作不做 TYPE 校验。
    const beforeDel = fake.instances[0]?.calls.length ?? 0
    await adapter.keyspace.write({ op: 'del', key: 'k', timeoutMs: 1000 })
    assert.deepEqual(client().calls.slice(beforeDel), [['DEL', 'k']])

    // hash / list / set / zset / stream 以及大小写不同的已知类型都拒绝覆盖。
    for (const type of ['hash', 'list', 'set', 'zset', 'stream', 'STRING', 'None']) {
      typeValue = type
      const before = fake.instances[0]?.calls.length ?? 0
      const error = await rejectsCode(
        () => adapter.keyspace.write({ op: 'set', key: 'h', value: 'v', timeoutMs: 1000 }),
        'CONFLICT',
      )
      assert.equal(error.message, `键「h」当前类型是 ${type}，SET 会整体覆盖它`)
      assert.equal(error.field, 'key')
      assert.match(String(error.hint), /删除/)
      assert.deepEqual(client().calls.slice(before), [['TYPE', 'h']], `type=${type} 不应下发 SET`)
    }

    // TYPE 读取本身抛错：不继续下发 SET，按驱动错误映射。
    typeError = new Error("READONLY You can't write against a read only replica.")
    const before = fake.instances[0]?.calls.length ?? 0
    const failure = await rejectsCode(
      () => adapter.keyspace.write({ op: 'set', key: 'k', value: 'v', timeoutMs: 1000 }),
      'WRITES_DISABLED',
    )
    assert.match(failure.message, /只读副本/)
    assert.deepEqual(client().calls.slice(before), [['TYPE', 'k']])
  } finally {
    await adapter.close()
  }
})

test('write：SET 的 TYPE 校验挂起时取消与超时', async () => {
  // 校验挂起时取消。
  const controller = new AbortController()
  const cancelFake = fakeRedis({
    type: async () => {
      queueMicrotask(() => controller.abort())
      return new Promise(() => {})
    },
  })
  const cancelAdapter = adapterOf(cancelFake)
  try {
    const error = await rejectsCode(
      () => cancelAdapter.keyspace.write({
        op: 'set',
        key: 'k',
        value: 'v',
        timeoutMs: 5000,
        signal: controller.signal,
      }),
      'CANCELLED',
    )
    assert.equal(error.message, '操作已取消：写命令可能已在服务端执行')
    assert.match(String(error.hint), /核对/)
    assert.equal(cancelFake.instances[0].calls.some(tokens => tokens[0] === 'TYPE'), true)
    assert.equal(cancelFake.instances[0].calls.some(tokens => tokens[0] === 'SET'), false)
    assert.equal(cancelFake.instances[0].disconnects, 1)
  } finally {
    await cancelAdapter.close()
  }

  // 校验挂起时超时。
  const timeoutFake = fakeRedis({ type: async () => new Promise(() => {}) })
  const timeoutAdapter = adapterOf(timeoutFake)
  try {
    const error = await rejectsCode(
      () => timeoutAdapter.keyspace.write({ op: 'set', key: 'k', value: 'v', timeoutMs: 5 }),
      'TIMEOUT',
    )
    assert.equal(error.message, 'Redis 命令执行超时（5 毫秒）：结果未知，命令可能已在服务端执行')
    assert.match(String(error.hint), /EXISTS/)
    assert.equal(timeoutFake.instances[0].calls.some(tokens => tokens[0] === 'SET'), false)
    assert.equal(timeoutFake.instances[0].disconnects, 1)
  } finally {
    await timeoutAdapter.close()
  }
})

test('write：预中止先建连、执行中取消 / 超时、失败映射与响应后取消', async () => {
  // 预先中止：按当前实现先建连再检查中止，因此会留下一条空闲连接，但不下发任何命令。
  const pre = new AbortController()
  pre.abort()
  const idle = fakeRedis()
  const idleAdapter = adapterOf(idle)
  try {
    const error = await rejectsCode(
      () => idleAdapter.keyspace.write({
        op: 'set',
        key: 'k',
        value: 'v',
        timeoutMs: 1000,
        signal: pre.signal,
      }),
      'CANCELLED',
    )
    assert.equal(error.message, '操作已取消')
    assert.equal(idle.instances.length, 1, '写路径先建连、后检查中止（按当前实现）')
    assert.equal(
      idle.instances[0].calls.some(tokens => tokens[0] === 'TYPE' || tokens[0] === 'SET'),
      false,
    )
    assert.equal(idle.instances[0].disconnects, 0)
  } finally {
    await idleAdapter.close()
  }

  // 执行中取消。
  const controller = new AbortController()
  const cancelFake = fakeRedis({
    call: () => {
      queueMicrotask(() => controller.abort())
      return new Promise(() => {})
    },
  })
  const cancelAdapter = adapterOf(cancelFake)
  try {
    const error = await rejectsCode(
      () => cancelAdapter.keyspace.write({
        op: 'del',
        key: 'k',
        timeoutMs: 5000,
        signal: controller.signal,
      }),
      'CANCELLED',
    )
    assert.equal(error.message, '操作已取消：写命令可能已在服务端执行')
    assert.match(String(error.hint), /核对/)
    assert.equal(cancelFake.instances[0].disconnects, 1)
  } finally {
    await cancelAdapter.close()
  }

  // 执行超时。
  const timeoutFake = fakeRedis({ call: () => new Promise(() => {}) })
  const timeoutAdapter = adapterOf(timeoutFake)
  try {
    const error = await rejectsCode(
      () => timeoutAdapter.keyspace.write({ op: 'del', key: 'k', timeoutMs: 5 }),
      'TIMEOUT',
    )
    assert.equal(error.message, 'Redis 命令执行超时（5 毫秒）：结果未知，命令可能已在服务端执行')
    assert.match(String(error.hint), /EXISTS/)
    assert.equal(timeoutFake.instances[0].disconnects, 1)
  } finally {
    await timeoutAdapter.close()
  }

  // 执行失败的错误映射。
  let thrown = null
  const failFake = fakeRedis({
    call: async () => {
      throw thrown
    },
  })
  const failAdapter = adapterOf(failFake)
  try {
    for (const [error, code, pattern] of [
      [new Error("READONLY You can't write against a read only replica."), 'WRITES_DISABLED', /只读副本/],
      [new Error('ERR unknown command'), 'QUERY_FAILED', /数据库操作失败/],
      [new Error('Connection is closed'), 'CONNECTION_FAILED', /连接已断开/],
    ]) {
      thrown = error
      const failure = await rejectsCode(
        () => failAdapter.keyspace.write({ op: 'del', key: 'k', timeoutMs: 1000 }),
        code,
      )
      assert.match(failure.message, pattern)
    }
  } finally {
    await failAdapter.close()
  }

  // 通用断连文案 + error 事件根因。
  const readonly = Object.assign(
    new Error("READONLY You can't write against a read only replica."),
    { code: 'READONLY' },
  )
  const rootFake = fakeRedis({
    emitOnConnect: { event: 'error', error: readonly },
    call: async () => {
      throw new Error('Connection is closed')
    },
  })
  const rootAdapter = adapterOf(rootFake)
  try {
    const error = await rejectsCode(
      () => rootAdapter.keyspace.write({ op: 'del', key: 'k', timeoutMs: 1000 }),
      'WRITES_DISABLED',
    )
    assert.match(error.message, /只读副本/)
  } finally {
    await rootAdapter.close()
  }

  // 响应后取消：写命令已拿到数字回复，仍按取消返回并提示结果未知。
  const lateFake = fakeRedis({ call: async () => 4 })
  const lateAdapter = adapterOf(lateFake)
  try {
    const signal = lateAbortSignal()
    const error = await rejectsCode(
      () => lateAdapter.keyspace.write({ op: 'del', key: 'k', timeoutMs: 1000, signal }),
      'CANCELLED',
    )
    assert.equal(error.message, '操作已取消：写命令可能已在服务端执行')
    assert.match(String(error.hint), /核对/)
    assert.equal(lateFake.instances[0].calls.at(-1)[0], 'DEL')
  } finally {
    await lateAdapter.close()
  }
})

test('write：服务端先报错、随后 signal 中止时保留原错误映射，不覆盖成 CANCELLED', async () => {
  // 写命令执行中服务端先返回错误；raceCommand 清理监听器时 signal 才中止（lateAbortSignal 模拟），
  // 旧实现会在 catch 里按 isAborted 覆盖成 CANCELLED，这里锁定修复后的契约。
  for (const [thrown, code, messagePattern] of [
    [
      new Error("READONLY You can't write against a read only replica."),
      'WRITES_DISABLED',
      /只读副本/,
    ],
    [
      new Error('WRONGTYPE Operation against a key holding the wrong kind of value'),
      'QUERY_FAILED',
      /数据库操作失败/,
    ],
    [new Error('Connection is closed'), 'CONNECTION_FAILED', /连接已断开/],
  ]) {
    const signal = lateAbortSignal()
    const fake = fakeRedis({
      call: async () => {
        throw thrown
      },
    })
    const adapter = adapterOf(fake)
    try {
      const error = await rejectsCode(
        () => adapter.keyspace.write({ op: 'del', key: 'k', timeoutMs: 1000, signal }),
        code,
      )
      assert.match(error.message, messagePattern)
      // 探针：catch 执行时 signal 确实已经中止，说明原错误没有被取消分支改写。
      assert.equal(signal.aborted, true, '错误映射执行时 signal 已处于中止状态')
      const callsBeforeProbe = fake.instances[0].calls.length
      const probe = await rejectsCode(
        () => adapter.keyspace.write({ op: 'del', key: 'k', timeoutMs: 1000, signal }),
        'CANCELLED',
      )
      assert.equal(probe.message, '操作已取消')
      assert.equal(fake.instances[0].calls.length, callsBeforeProbe, '中止后的探针写操作不应发送')
    } finally {
      await adapter.close()
    }
  }
})

test('write：未知 op 与缺参在建连前报 INVALID_INPUT', async () => {
  const fake = fakeRedis()
  const adapter = adapterOf(fake)
  try {
    const unknown = await rejectsCode(
      () => adapter.keyspace.write({ op: 'append', key: 'k', value: 'v', timeoutMs: 1000 }),
      'INVALID_INPUT',
    )
    assert.equal(unknown.field, 'op')
    assert.match(unknown.message, /不支持的 Redis 写操作/)

    const missingValue = await rejectsCode(
      () => adapter.keyspace.write({ op: 'set', key: 'k', timeoutMs: 1000 }),
      'INVALID_INPUT',
    )
    assert.equal(missingValue.field, 'value')

    const missingKey = await rejectsCode(
      () => adapter.keyspace.write({ op: 'del', timeoutMs: 1000 }),
      'INVALID_INPUT',
    )
    assert.equal(missingKey.field, 'key')

    const badScore = await rejectsCode(
      () => adapter.keyspace.write({
        op: 'zsetAdd',
        key: 'k',
        value: 'v',
        score: Number.NaN,
        timeoutMs: 1000,
      }),
      'INVALID_INPUT',
    )
    assert.equal(badScore.field, 'score')

    assert.equal(fake.instances.length, 0, '写命令构造失败不建立连接')
  } finally {
    await adapter.close()
  }
})

test('write：timeoutMs 归一化', async () => {
  const cases = [
    [0, 30000], [-5, 30000], [Number.NaN, 30000], [Infinity, 30000],
    [10.9, 10], [300000, 300000], [999999, 300000],
  ]
  for (const [input, expected] of cases) {
    const delays = await writeTimeoutDelays(input)
    assert.equal(
      delays.includes(expected),
      true,
      `timeoutMs=${String(input)} 应使用 ${expected}ms，实际记录 ${JSON.stringify(delays)}`,
    )
  }
})

// ---------------------------------------------------------------------------
// dropClient 清理路径
// ---------------------------------------------------------------------------

test('dropClient：disconnect 抛错时仍传播原始错误并继续清理', async () => {
  const disconnectError = new Error('disconnect failed')

  // 超时断开时 disconnect 抛错：调用方仍看到 TIMEOUT 而不是 disconnect 的错误。
  const timeoutFake = fakeRedis({
    call: () => new Promise(() => {}),
    disconnectError,
  })
  const timeoutAdapter = adapterOf(timeoutFake)
  try {
    const error = await rejectsCode(
      () => timeoutAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 5 }),
      'TIMEOUT',
    )
    assert.equal(error.message, 'Redis 命令执行超时（5 毫秒）')
    assert.equal(timeoutFake.instances[0].disconnects, 1)
  } finally {
    await timeoutAdapter.close()
  }

  // 连接态命令成功但在 finally 丢弃时 disconnect 抛错：回复照常返回，客户端仍被移除。
  const stateFake = fakeRedis({
    call: async () => 'OK',
    disconnectError,
  })
  const stateAdapter = adapterOf(stateFake)
  try {
    const result = await stateAdapter.keyspace.command({ tokens: ['AUTH', 'p'], timeoutMs: 1000 })
    assert.equal(result.reply, 'OK')
    assert.equal(stateFake.instances.length, 1)
    assert.equal(stateFake.instances[0].disconnects, 1)

    const next = await stateAdapter.keyspace.command({ tokens: ['PING'], timeoutMs: 1000 })
    assert.equal(next.reply, 'OK')
    assert.equal(stateFake.instances.length, 2, '丢弃后下一条命令新建连接')
  } finally {
    await stateAdapter.close()
  }
})
