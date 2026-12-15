/**
 * Redis 驱动生命周期 / TLS / 库号 / 缓存 / 元数据边界，以及 endpoint / ssl / drivers/errors
 * 中与 Redis 相关的纯函数边界。
 *
 * 与已有测试的分工：
 * - test/coverage-drivers-nosql.test.mjs（1415 行起）：SCAN / 取值 / 命令通道 / 超时 / 基本 LRU；
 * - test/drivers-fixes.test.mjs（948 行起）：库号越界、sslMode 基本覆盖、prefer+redis 认证错误；
 * - test/redis-driver-keyspace-boundary.test.mjs：键空间与 write 通道细节（含命令/写取消、超时）；
 * - 本文件新增的边界维度：库号逐级来源与 URL 路径 / query 的 0–15 解析、sslMode × scheme 全矩阵、
 *   prefer+rediss 回落各失败分支、驱动导出形状与失败重试、already connecting / connected 的非 Error
 *   值与大小写、alignDatabase 的 condition 形状、LRU 触及重排与创建失败的淘汰副作用、关闭幂等与
 *   disconnect 抛错、error 事件根因还原（三种通用文案 / 非 Error 值 / ready 清理 / 无 on 客户端）、
 *   test() 版本解析与注入时钟、元数据固定返回值，以及 endpoint / ssl / errors 的纯函数边界。
 *
 * 全部通过 deps.loadRedis 注入假 ioredis 模块，不连接任何真实 Redis，不访问网络。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createRedisAdapter } from '../src/host/drivers/redis.ts'
import {
  addIpv6Brackets,
  resolveNetworkEndpoint,
  stripIpv6Brackets,
} from '../src/host/drivers/endpoint.ts'
import {
  isTlsUnsupportedError,
  resolveSslModeQuery,
  sslModeFromQuery,
} from '../src/host/drivers/ssl.ts'
import { wrapDriverError } from '../src/host/drivers/errors.ts'
import { DbError } from '../src/host/errors.ts'

/** 连接记录工厂（只填 Redis 需要的字段）。 */
function record(id, extra = {}) {
  return {
    id,
    name: id,
    type: 'redis',
    allowWrites: true,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

/** 等待调用失败并返回抛出的错误对象。 */
async function rejectsAsync(fn) {
  try {
    await fn()
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error
    return error
  }
  assert.fail('预期操作失败，但成功了')
}

/** 等待调用以指定错误码失败。 */
async function rejectsCode(fn, code) {
  const error = await rejectsAsync(fn)
  assert.equal(error.code, code)
  return error
}

/** 可手动释放的 promise。 */
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/**
 * 假 ioredis 工厂。
 *
 * - `options.methods`：覆盖实例方法；
 * - `options.without`：置为 undefined 的方法名（模拟「没有这个方法」）；
 * - `options.connectError`：connect() 抛出的值（Error / 字符串 / 对象均可）；
 * - `options.connect`：connect() 里的回调（可抛错、可等待）；
 * - `options.onConnected`：connect 成功后回调（用来 emit error / ready 事件）；
 * - `options.onConstruct`：构造末尾回调（抛错模拟构造失败；此时实例已记录）；
 * - `options.disconnectError`：disconnect() 抛出的错误；
 * - `options.condition` / `options.types`：初始 condition 与 TYPE 结果。
 */
function fakeRedisFactory(options = {}) {
  const instances = []
  class FakeRedis {
    constructor(...args) {
      this.constructorArgs = args
      this.arg = args[0]
      this.options = typeof args[0] === 'object' && args[0] !== null ? args[0] : args[1]
      this.url = typeof args[0] === 'string' ? args[0] : undefined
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
      for (const name of options.without ?? []) this[name] = undefined
      if (typeof options.onConstruct === 'function') options.onConstruct(this, instances.length)
    }

    on(event, handler) {
      const list = this.listeners.get(event) ?? []
      list.push(handler)
      this.listeners.set(event, list)
      return this
    }

    emit(event, payload) {
      for (const handler of [...(this.listeners.get(event) ?? [])]) handler(payload)
      return this
    }

    async connect() {
      if (options.connectError !== undefined) {
        const error = typeof options.connectError === 'function'
          ? options.connectError(this)
          : options.connectError
        throw error
      }
      if (options.connect !== undefined) await options.connect(this)
      this.status = 'ready'
      if (options.onConnected !== undefined) options.onConnected(this)
    }

    async select(index) {
      this.calls.push(['SELECT', String(index)])
      this.condition = { ...(this.condition ?? {}), select: Number(index) }
    }

    async call(...tokens) {
      this.calls.push(tokens)
      if (options.call !== undefined) return await options.call(this, tokens)
      return 'OK'
    }

    async sendCommand(tokens) {
      this.calls.push(tokens)
      if (options.sendCommand !== undefined) return await options.sendCommand(this, tokens)
      return 'OK'
    }

    async scan(cursor, ...rest) {
      this.calls.push(['SCAN', cursor, ...rest])
      return ['0', []]
    }

    async ping() {
      this.calls.push(['PING'])
      return 'PONG'
    }

    async info() {
      this.calls.push(['INFO'])
      return 'redis_version:7.2.0\r\n'
    }

    async type(key) {
      return this.types[key] ?? 'none'
    }

    disconnect() {
      this.disconnects += 1
      if (options.disconnectError !== undefined) throw options.disconnectError
      this.status = 'end'
    }
  }
  return { module: options.module ?? { default: FakeRedis }, instances }
}

/** 用指定模块形状建一个 Redis 适配器。 */
function adapterWithModule(module, extra = {}, deps = {}) {
  return createRedisAdapter(
    record('r1', { host: '127.0.0.1', port: 6379, database: '0', ...extra }),
    { loadRedis: async () => module, ...deps },
  )
}

/** 用假驱动工厂建一个 Redis 适配器。 */
function redisAdapter(fake, extra = {}, deps = {}) {
  return adapterWithModule(fake.module, extra, deps)
}

/** 一次默认 SCAN（keyspace.scan 的空页路径，足够触发连接生命周期）。 */
function scan(adapter, database) {
  return adapter.keyspace.scan({
    ...(database === undefined ? {} : { database }),
    pattern: '*',
    cursor: '0',
    count: 10,
  })
}

/** 实例上收到的 SELECT 调用。 */
function selectsOf(instance) {
  return instance.calls.filter(tokens => tokens[0] === 'SELECT')
}

/** URL query 解析辅助。 */
function params(text) {
  return new URLSearchParams(text)
}

/**
 * 一个 AbortSignal 代理：在 removeEventListener 被调用时**先**中止底层 controller，再移除监听器。
 *
 * 用来确定性地触发「命令 / INFO 已返回、raceCommand 清理监听器时观察到中止」的窗口：
 * 中止发生时监听器还在，onAbort 会同步断开客户端；结果已算出，不应被追溯成取消。
 */
function signalAbortingOnCleanup() {
  const controller = new AbortController()
  const target = controller.signal
  return {
    signal: {
      get aborted() {
        return target.aborted
      },
      addEventListener(type, handler, listenerOptions) {
        target.addEventListener(type, handler, listenerOptions)
      },
      removeEventListener(type, handler) {
        controller.abort()
        target.removeEventListener(type, handler)
      },
    },
  }
}

/**
 * 模拟「raceCommand 清理监听器后才观察到中止」的 signal：
 * `aborted` 由 removeEventListener 是否被调用决定（真实 AbortSignal 无法在监听器移除后改变状态），
 * 用于覆盖 test() catch 在 signal 已中止时仍保留服务端错误的防御分支。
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

// ===========================================================================
// 库号来源与解析
// ===========================================================================

test('Redis 库号来源：请求值 > record > URL 路径，query db 不参与目标库选择', async () => {
  const fake = fakeRedisFactory()
  const adapter = redisAdapter(fake, {
    database: '5',
    url: 'redis://127.0.0.1:6379/2',
  })
  try {
    // record 的库号优先于 URL 路径（listSchemas 与 test() 同口径）。
    assert.deepEqual(await adapter.listSchemas(), [{ name: '5' }])
    const info = await adapter.test()
    assert.equal(info.database, '5')
    assert.deepEqual(selectsOf(fake.instances[0]), [['SELECT', '5']])

    // 请求值优先于 record：scan 指定库 3 时连接后切到 3。
    assert.deepEqual(await adapter.listSchemas('3'), [{ name: '3' }])
    await scan(adapter, '3')
    assert.equal(fake.instances.length, 2)
    assert.equal(fake.instances[1].options.db, 3)
    assert.deepEqual(selectsOf(fake.instances[1]), [['SELECT', '3']])
  } finally {
    await adapter.close()
  }

  // record 未填时用 URL 路径；URL 的 ?db= 不参与目标库选择，只在连接后影响切库。
  const pathFake = fakeRedisFactory()
  const pathAdapter = redisAdapter(pathFake, {
    database: undefined,
    url: 'redis://127.0.0.1:6379/2',
  })
  try {
    assert.deepEqual(await pathAdapter.listSchemas(), [{ name: '2' }])
    assert.equal((await pathAdapter.test()).database, '2')
    assert.deepEqual(selectsOf(pathFake.instances[0]), [])
  } finally {
    await pathAdapter.close()
  }

  const queryFake = fakeRedisFactory()
  const queryAdapter = redisAdapter(queryFake, {
    database: undefined,
    url: 'redis://127.0.0.1:6379?db=4',
  })
  try {
    assert.deepEqual(await queryAdapter.listSchemas(), [{ name: '0' }])
    assert.equal((await queryAdapter.test()).database, '0')
    assert.deepEqual(selectsOf(queryFake.instances[0]), [['SELECT', '0']])
  } finally {
    await queryAdapter.close()
  }
})

test('Redis 库号：URL 路径只接受 0–15 的 ASCII 整数串', async () => {
  // 合法：0 / 15 / 前导 0；路径库号与请求库一致时不再 SELECT。
  for (const [url, expected] of [
    ['redis://h/0', '0'],
    ['redis://h/01', '1'],
    ['redis://h/15', '15'],
    ['redis://h/2?db=abc', '2'],
    ['redis://h/2?db=3', '2'],
    ['redis://h/2#frag', '2'],
  ]) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapter(fake, { database: undefined, url, sslMode: 'disable' })
    try {
      assert.equal((await adapter.test()).database, expected, url)
      assert.equal(fake.instances.length, 1, url)
      assert.deepEqual(selectsOf(fake.instances[0]), [], url)
    } finally {
      await adapter.close()
    }
  }

  // 非法：在入口即拒绝，不建立连接。
  for (const [url, messagePattern] of [
    ['redis://h/16', /超出范围/],
    ['redis://h/+1', /0–15 的整数/],
    ['redis://h/1.0', /0–15 的整数/],
    ['redis://h/1e1', /0–15 的整数/],
    ['redis://h/-1', /0–15 的整数/],
    ['redis://h/１２', /0–15 的整数/],
  ]) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapter(fake, { database: undefined, url, sslMode: 'disable' })
    try {
      const failure = await rejectsCode(() => adapter.test(), 'INVALID_INPUT')
      assert.equal(failure.field, 'database', url)
      assert.match(failure.message, messagePattern, url)
    } finally {
      await adapter.close()
    }
    assert.equal(fake.instances.length, 0, url)
  }
})

test('Redis 库号：URL 路径库号安全解码（/%32、/%202），非法编码仍拒绝且不留缓存客户端', async () => {
  // 合法编码：解码后按库 2 连接；test() 与 scan() 两条连接路径都成功，options.db === 2。
  for (const [url, mode] of [
    ['redis://h/%32', 'test'],
    ['redis://h/%32', 'scan'],
    ['redis://h/%202', 'test'],
    ['redis://h/%202', 'scan'],
  ]) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapter(fake, { database: undefined, url, sslMode: 'disable' })
    try {
      assert.deepEqual(await adapter.listSchemas(), [{ name: '2' }], url)
      if (mode === 'test') {
        assert.equal((await adapter.test()).database, '2', url)
      } else {
        await scan(adapter)
      }
      assert.equal(fake.instances.length, 1, url)
      assert.equal(fake.instances[0].options.db, 2, url)
      assert.deepEqual(selectsOf(fake.instances[0]), [], url)
    } finally {
      await adapter.close()
    }
  }

  // 非法路径编码 / 越界：record 未填库号时在入口即拒绝，不建立连接。
  for (const url of ['redis://h/%E0%A4%A', 'redis://h/16', 'redis://h/%31%36']) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapter(fake, { database: undefined, url, sslMode: 'disable' })
    try {
      for (const invoke of [
        () => adapter.test(),
        () => scan(adapter),
      ]) {
        const failure = await rejectsCode(invoke, 'INVALID_INPUT')
        assert.equal(failure.field, 'database', url)
      }
    } finally {
      await adapter.close()
    }
    assert.equal(fake.instances.length, 0, url)
  }

  // record 有合法库号时，非法 URL 路径在连接后解析失败：报 INVALID_INPUT、断开且不缓存客户端。
  for (const url of ['redis://h/%E0%A4%A', 'redis://h/16', 'redis://h/%31%36']) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapter(fake, { database: '0', url, sslMode: 'disable' })
    try {
      const first = await rejectsCode(() => adapter.test(), 'INVALID_INPUT')
      assert.equal(first.field, 'database', url)
      assert.equal(fake.instances.length, 1, url)
      assert.equal(fake.instances[0].disconnects, 1, url)
      assert.deepEqual(selectsOf(fake.instances[0]), [], url)

      const second = await rejectsCode(() => adapter.test(), 'INVALID_INPUT')
      assert.equal(second.field, 'database', url)
      assert.equal(fake.instances.length, 2, '失败客户端不留在缓存中，下次重新建连')
      assert.equal(fake.instances[1].disconnects, 1, url)
    } finally {
      await adapter.close()
    }
  }
})

test('Redis 库号：URL query db 的边界写法，非法值建连后报 INVALID_INPUT 并断开', async () => {
  // 请求库固定为 record 的 0；URL query 有合法库号且不等于 0 时连接后 SELECT 0。
  for (const [url, shouldSelect] of [
    ['redis://h?db=', false],
    ['redis://h?db=0', false],
    ['redis://h?db=2', true],
    ['redis://h?db=+1', true],
    ['redis://h?db=%32', true],
    ['redis://h?db=%202%20', true],
    ['redis://h?db=01', true],
    ['redis://h?db=15', true],
    // 多个 db 参数取第一个；第一个合法、第二个非法仍按第一个处理。
    ['redis://h?db=2&db=abc', true],
    ['redis://h?DB=2', false],
    // 片段里的 ?db 不是 query。
    ['redis://h#?db=abc', false],
  ]) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapter(fake, { database: '0', url, sslMode: 'disable' })
    try {
      assert.equal((await adapter.test()).database, '0', url)
      assert.equal(fake.instances.length, 1, url)
      assert.deepEqual(selectsOf(fake.instances[0]), shouldSelect ? [['SELECT', '0']] : [], url)
    } finally {
      await adapter.close()
    }
  }

  // 非法 query 库号：连接已建立，切库前解析失败 → 报错并断开该客户端。
  for (const [url, messagePattern] of [
    ['redis://h?db=abc', /0–15 的整数/],
    ['redis://h?db=16', /超出范围/],
    ['redis://h?db=-1', /0–15 的整数/],
    ['redis://h?db=1.0', /0–15 的整数/],
    ['redis://h?db=abc&db=2', /0–15 的整数/],
  ]) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapter(fake, { database: '0', url, sslMode: 'disable' })
    try {
      const failure = await rejectsCode(() => adapter.test(), 'INVALID_INPUT')
      assert.equal(failure.field, 'database', url)
      assert.match(failure.message, messagePattern, url)
      assert.equal(fake.instances.length, 1, url)
      assert.equal(fake.instances[0].disconnects, 1, url)
      assert.deepEqual(selectsOf(fake.instances[0]), [], url)
    } finally {
      await adapter.close()
    }
  }
})

test('Redis listSchemas：显式 / 隐式库号、去空白与前导 0，非法值报 INVALID_INPUT', async () => {
  const fake = fakeRedisFactory()
  const adapter = redisAdapter(fake, {
    database: '5',
    url: 'redis://127.0.0.1:6379/4',
  })
  try {
    // 隐式取 record；显式请求覆盖 record。
    assert.deepEqual(await adapter.listSchemas(), [{ name: '5' }])
    assert.deepEqual(await adapter.listSchemas('3'), [{ name: '3' }])
    assert.deepEqual(await adapter.listSchemas(' 2 '), [{ name: '2' }])
    assert.deepEqual(await adapter.listSchemas('01'), [{ name: '1' }])
    assert.deepEqual(await adapter.listSchemas('0'), [{ name: '0' }])
    assert.deepEqual(await adapter.listSchemas('15'), [{ name: '15' }])
    for (const value of ['16', '-1', '1.0', '1e1', '+1', '１２', '0x1', ' 2 3 ']) {
      const failure = await rejectsCode(() => adapter.listSchemas(value), 'INVALID_INPUT')
      assert.equal(failure.field, 'database', value)
    }
    assert.equal(fake.instances.length, 0, 'listSchemas 校验库号不应建立连接')
  } finally {
    await adapter.close()
  }

  // 隐式来源回落到 URL 路径（未填 record）。
  const urlFake = fakeRedisFactory()
  const urlAdapter = redisAdapter(urlFake, {
    database: undefined,
    url: 'redis://127.0.0.1:6379/2',
  })
  try {
    assert.deepEqual(await urlAdapter.listSchemas(), [{ name: '2' }])
  } finally {
    await urlAdapter.close()
  }

  // URL 路径里的百分号编码由 endpoint 与 redis.ts 的 databaseFromUrl 一致解码：/%32 → '2'。
  // 这里锁 listSchemas 的 endpoint 视角；test() / scan() 连接路径见上方安全解码用例。
  const encodedFake = fakeRedisFactory()
  const encodedAdapter = redisAdapter(encodedFake, {
    database: undefined,
    url: 'redis://127.0.0.1:6379/%32',
  })
  try {
    assert.deepEqual(await encodedAdapter.listSchemas(), [{ name: '2' }])
  } finally {
    await encodedAdapter.close()
  }
})

// ===========================================================================
// 驱动加载
// ===========================================================================

test('Redis 驱动加载：缓存构造函数、导出形状优先级、失败文案与构造抛错', async () => {
  // 成功后缓存构造函数：不同库也只加载一次。
  const cachedFake = fakeRedisFactory()
  let loads = 0
  const cachedAdapter = adapterWithModule(cachedFake.module, { sslMode: 'disable' }, {
    loadRedis: async () => {
      loads += 1
      return cachedFake.module
    },
  })
  try {
    await scan(cachedAdapter, '1')
    await scan(cachedAdapter, '2')
    assert.equal(loads, 1)
    assert.equal(cachedFake.instances.length, 2)
  } finally {
    await cachedAdapter.close()
  }

  // default 优先于 Redis 属性。
  const defaultFake = fakeRedisFactory()
  const redisFake = fakeRedisFactory()
  const preferDefault = adapterWithModule({
    default: defaultFake.module.default,
    Redis: redisFake.module.default,
  }, { sslMode: 'disable' })
  try {
    assert.equal((await preferDefault.test()).serverVersion, 'Redis 7.2.0')
    assert.equal(defaultFake.instances.length, 1)
    assert.equal(redisFake.instances.length, 0)
  } finally {
    await preferDefault.close()
  }

  // default 为 undefined / null 时回落 Redis 属性；{ Redis } 与直接返回构造函数也都能用。
  for (const [label, makeModule] of [
    ['default 为 undefined 回落 Redis', fake => ({ default: undefined, Redis: fake.module.default })],
    ['default 为 null 回落 Redis', fake => ({ default: null, Redis: fake.module.default })],
    ['只有 Redis 属性', fake => ({ Redis: fake.module.default })],
    ['直接返回构造函数', fake => fake.module.default],
  ]) {
    const fake = fakeRedisFactory()
    const adapter = adapterWithModule(makeModule(fake), { sslMode: 'disable' })
    try {
      assert.equal((await adapter.test()).serverVersion, 'Redis 7.2.0', label)
      assert.equal(fake.instances.length, 1, label)
    } finally {
      await adapter.close()
    }
  }

  // 非函数：detail 说明没有 Redis 构造函数。
  for (const module of [{ default: 'not-a-constructor' }, null, 42, {}]) {
    const adapter = adapterWithModule(module, { sslMode: 'disable' })
    try {
      const failure = await rejectsCode(() => adapter.test(), 'DRIVER_UNAVAILABLE')
      assert.match(String(failure.detail), /没有 Redis 构造函数/)
    } finally {
      await adapter.close()
    }
  }

  // 加载抛字符串：detail 为原字符串；失败后允许重试成功。
  const retryFake = fakeRedisFactory()
  let attempts = 0
  const retryAdapter = adapterWithModule(retryFake.module, { sslMode: 'disable' }, {
    loadRedis: async () => {
      attempts += 1
      if (attempts === 1) throw 'offline module'
      return retryFake.module
    },
  })
  try {
    const failure = await rejectsCode(() => retryAdapter.test(), 'DRIVER_UNAVAILABLE')
    assert.equal(failure.detail, 'offline module')
    assert.equal((await retryAdapter.test()).serverVersion, 'Redis 7.2.0')
    assert.equal(attempts, 2)
  } finally {
    await retryAdapter.close()
  }

  // 构造函数抛非 Error 值：包装成 DbError 并保留原文；下次构造可重试。
  const ctorFake = fakeRedisFactory({
    onConstruct: (instance, count) => {
      if (count === 1) throw 'ctor boom'
    },
  })
  const ctorAdapter = redisAdapter(ctorFake, { sslMode: 'disable' })
  try {
    const failure = await rejectsCode(() => ctorAdapter.test(), 'QUERY_FAILED')
    assert.equal(failure.message, '数据库操作失败：ctor boom')
    assert.equal(failure.detail, 'ctor boom')
    assert.equal((await ctorAdapter.test()).serverVersion, 'Redis 7.2.0')
    assert.equal(ctorFake.instances.length, 2)
  } finally {
    await ctorAdapter.close()
  }
})

test('Redis 驱动加载：并发失败共享一次加载，同库并发构造失败后可以重试', async () => {
  // 两个库并发触发加载：只调用一次 loadRedis，双方都得到 DRIVER_UNAVAILABLE；之后重试成功。
  const fake = fakeRedisFactory()
  let loads = 0
  const adapter = adapterWithModule(fake.module, { sslMode: 'disable' }, {
    loadRedis: async () => {
      loads += 1
      if (loads === 1) throw new Error('cannot load ioredis')
      return fake.module
    },
  })
  try {
    const results = await Promise.allSettled([scan(adapter, '1'), scan(adapter, '2')])
    for (const result of results) {
      assert.equal(result.status, 'rejected')
      assert.equal(result.reason.code, 'DRIVER_UNAVAILABLE')
      assert.match(String(result.reason.detail), /cannot load ioredis/)
    }
    assert.equal(loads, 1)
    assert.equal(fake.instances.length, 0)
    await scan(adapter, '1')
    assert.equal(loads, 2)
    assert.equal(fake.instances.length, 1)
  } finally {
    await adapter.close()
  }

  // 同一个库并发创建：共享同一次构造；构造失败两边都失败；creating 占位被清掉后可重试。
  const ctorFake = fakeRedisFactory({
    onConstruct: (instance, count) => {
      if (count === 1) throw new Error('ctor boom')
    },
  })
  const ctorAdapter = redisAdapter(ctorFake, { sslMode: 'disable' })
  try {
    const results = await Promise.allSettled([scan(ctorAdapter, '1'), scan(ctorAdapter, '1')])
    for (const result of results) {
      assert.equal(result.status, 'rejected')
      assert.equal(result.reason.code, 'QUERY_FAILED')
      assert.equal(result.reason.detail, 'ctor boom')
    }
    assert.equal(ctorFake.instances.length, 1)
    await scan(ctorAdapter, '1')
    assert.equal(ctorFake.instances.length, 2)
  } finally {
    await ctorAdapter.close()
  }
})

// ===========================================================================
// 连接参数 / TLS
// ===========================================================================

test('Redis 连接参数：host/port 与 URL 两个分支、默认端口、IPv6 去括号与字段透传', async () => {
  // host/port 分支：new Redis(options) 单参数。
  const hostFake = fakeRedisFactory()
  const hostAdapter = redisAdapter(hostFake, {
    host: '[2001:db8::1]',
    port: 7000,
    database: '2',
    sslMode: 'disable',
    username: 'u',
    password: 'p',
  })
  try {
    assert.equal((await hostAdapter.test()).database, '2')
    const instance = hostFake.instances[0]
    assert.equal(instance.constructorArgs.length, 1)
    assert.equal(instance.url, undefined)
    assert.equal(instance.options.host, '2001:db8::1')
    assert.equal(instance.options.port, 7000)
    assert.equal(instance.options.db, 2)
    assert.equal(instance.options.username, 'u')
    assert.equal(instance.options.password, 'p')
    assert.equal(instance.options.tls, false)
    // retryStrategy 的 0 次边界。
    assert.equal(instance.options.retryStrategy(0), 0)
  } finally {
    await hostAdapter.close()
  }

  // URL 分支：new Redis(url, options)，URL 的 host/port/userinfo 进选项，但仍按记录库号切库。
  const urlFake = fakeRedisFactory()
  const urlAdapter = redisAdapter(urlFake, {
    database: '0',
    sslMode: 'disable',
    url: 'redis://user:pass@h:6380/3',
  })
  try {
    assert.equal((await urlAdapter.test()).database, '0')
    const instance = urlFake.instances[0]
    assert.equal(instance.constructorArgs.length, 2)
    assert.equal(instance.url, 'redis://user:pass@h:6380/3')
    assert.equal(instance.options.host, 'h')
    assert.equal(instance.options.port, 6380)
    assert.equal(instance.options.username, 'user')
    assert.equal(instance.options.password, 'pass')
    assert.equal(instance.options.db, 0)
    assert.equal(instance.options.tls, false)
    assert.deepEqual(selectsOf(instance), [['SELECT', '0']])
  } finally {
    await urlAdapter.close()
  }

  // 未给端口、也无 URL 时用 Redis 默认端口 6379。
  const defaultFake = fakeRedisFactory()
  const defaultAdapter = redisAdapter(defaultFake, {
    host: 'h',
    port: undefined,
    sslMode: 'disable',
  })
  try {
    await defaultAdapter.test()
    assert.equal(defaultFake.instances[0].options.port, 6379)
  } finally {
    await defaultAdapter.close()
  }
})

test('Redis 连接参数：URL 空 userinfo 回落 record，缺省凭证不写入选项，userinfo 百分号解码', async () => {
  // URL 空 userinfo → 回落到 record 的凭证。
  for (const url of ['redis://@h', 'redis://:@h']) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapter(fake, {
      database: '0',
      sslMode: 'disable',
      url,
      username: 'ru',
      password: 'rp',
    })
    try {
      await adapter.test()
      assert.equal(fake.instances[0].options.username, 'ru', url)
      assert.equal(fake.instances[0].options.password, 'rp', url)
    } finally {
      await adapter.close()
    }
  }

  // 只写了用户名 / 只写了密码时，空的一侧回落 record。
  const userOnlyFake = fakeRedisFactory()
  const userOnly = redisAdapter(userOnlyFake, {
    database: '0',
    sslMode: 'disable',
    url: 'redis://u:@h',
    password: 'rp',
  })
  try {
    await userOnly.test()
    assert.equal(userOnlyFake.instances[0].options.username, 'u')
    assert.equal(userOnlyFake.instances[0].options.password, 'rp')
  } finally {
    await userOnly.close()
  }

  const passOnlyFake = fakeRedisFactory()
  const passOnly = redisAdapter(passOnlyFake, {
    database: '0',
    sslMode: 'disable',
    url: 'redis://:p@h',
    username: 'ru',
  })
  try {
    await passOnly.test()
    assert.equal(passOnlyFake.instances[0].options.username, 'ru')
    assert.equal(passOnlyFake.instances[0].options.password, 'p')
  } finally {
    await passOnly.close()
  }

  // 空 userinfo 且 record 也没有凭证：选项里不出现 username / password。
  const anonymousFake = fakeRedisFactory()
  const anonymous = redisAdapter(anonymousFake, {
    database: '0',
    sslMode: 'disable',
    url: 'redis://@h',
  })
  try {
    await anonymous.test()
    assert.equal('username' in anonymousFake.instances[0].options, false)
    assert.equal('password' in anonymousFake.instances[0].options, false)
  } finally {
    await anonymous.close()
  }

  // userinfo 百分号解码后再进选项。
  const encodedFake = fakeRedisFactory()
  const encoded = redisAdapter(encodedFake, {
    database: '0',
    sslMode: 'disable',
    url: 'redis://us%40er:p%3Ass@h',
  })
  try {
    await encoded.test()
    assert.equal(encodedFake.instances[0].options.username, 'us@er')
    assert.equal(encodedFake.instances[0].options.password, 'p:ss')
  } finally {
    await encoded.close()
  }
})

test('Redis 连接参数：去掉 URL 里的 ssl 相关 query，其它 query 保持顺序与语义，不需要时不改写', async () => {
  // 需要改写：ssl 相关键（大小写 / - / _ 变体）全部去掉，其它键顺序不变。
  // 含 ssl 键时 URLSearchParams 会把其它 query 的 %20 规范化为 +：只锁解码后的值与键顺序，不锁原始编码写法。
  for (const [url, remainingKeys] of [
    ['redis://h:6379/0?a=1&tls=false&b=2', ['a', 'b']],
    ['rediss://h:6379/0?TLS=FALSE&x=y', ['x']],
    ['redis://h:6379/0?a=%20b&ssl-mode=disable&c=%2F', ['a', 'c']],
    ['redis://h:6379/0?ssl_mode=require&SSL=0&tls=true&sslmode=disable', []],
    ['redis://h:6379/0?sslMode=require', []],
    ['redis://h:6379/0?tls=', []],
    ['redis://h:6379/0?sslmode=disable#frag', []],
  ]) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapter(fake, { database: '0', sslMode: 'disable', url })
    try {
      await adapter.test()
      const arg = fake.instances[0].url
      assert.deepEqual([...new URL(arg).searchParams.keys()], remainingKeys, url)
      assert.equal(/[?&](?:ssl[-_]?mode|tls|ssl)=/i.test(arg), false, url)
      if (url.includes('a=%20b')) {
        assert.equal(new URL(arg).searchParams.get('a'), ' b', '其它 query 的值语义保持')
        assert.equal(new URL(arg).searchParams.get('c'), '/', url)
      }
    } finally {
      await adapter.close()
    }
  }

  // 不需要改写：没有 ssl 相关键时原样传入（保留大小写 / 编码 / 非法 URL 原文）。
  for (const url of [
    'redis://h:6379/0?foo=ssl',
    'redis://h:6379/0?a=1',
    'redis://h:6379/0#tls=true',
    'REDIS://H:6379/0?A=%20',
    'not a url?tls=true',
  ]) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapter(fake, { database: '0', sslMode: 'disable', url })
    try {
      await adapter.test()
      assert.equal(fake.instances[0].url, url, url)
    } finally {
      await adapter.close()
    }
  }
})

test('Redis TLS：sslMode（含缺省）× redis / rediss / 无 URL 全矩阵的 tls 值', async () => {
  // 显式矩阵：disable → false；require → { rejectUnauthorized: false }；
  // verify-full → { rejectUnauthorized: true }；prefer / 缺省 → 仅 rediss:// 为 { rejectUnauthorized: false }，其余 false。
  const expectedTls = (sslMode, url) => {
    const effective = sslMode ?? 'prefer'
    if (effective === 'disable') return false
    if (effective === 'require') return { rejectUnauthorized: false }
    if (effective === 'verify-full') return { rejectUnauthorized: true }
    // 缺省 / prefer：跟随 scheme，rediss 才开启 TLS。
    return url !== undefined && url.startsWith('rediss://') ? { rejectUnauthorized: false } : false
  }
  for (const sslMode of ['disable', 'prefer', 'require', 'verify-full', undefined]) {
    for (const url of [undefined, 'redis://127.0.0.1:6379/0', 'rediss://127.0.0.1:6379/0']) {
      const fake = fakeRedisFactory()
      const adapter = redisAdapter(fake, {
        sslMode,
        ...(url === undefined ? { database: '0' } : { database: undefined, url }),
      })
      try {
        assert.equal((await adapter.test()).serverVersion, 'Redis 7.2.0', `${sslMode} ${url ?? '无 URL'}`)
        assert.equal(fake.instances.length, 1, `${sslMode} ${url ?? '无 URL'}`)
        assert.deepEqual(
          fake.instances[0].options.tls,
          expectedTls(sslMode, url),
          `sslMode=${sslMode ?? '缺省'} url=${url ?? '无 URL'}`,
        )
      } finally {
        await adapter.close()
      }
    }
  }
})

test('Redis prefer+rediss：认证 / 证书错误与 require、verify-full 都不回落明文', async () => {
  // 认证错误：即使 prefer + rediss 也不回落，保持 AUTH_FAILED。
  const authError = Object.assign(new Error('WRONGPASS invalid username-password pair'), {
    name: 'ReplyError',
  })
  const authFake = fakeRedisFactory({ connect: () => { throw authError } })
  const authAdapter = redisAdapter(authFake, {
    database: '0',
    sslMode: 'prefer',
    url: 'rediss://h:6379/0',
  })
  try {
    const failure = await rejectsCode(() => authAdapter.test(), 'AUTH_FAILED')
    assert.match(failure.message, /认证失败/)
    assert.equal(authFake.instances.length, 1)
    assert.deepEqual(authFake.instances[0].options.tls, { rejectUnauthorized: false })
    assert.equal(authFake.instances[0].disconnects, 1)
  } finally {
    await authAdapter.close()
  }

  // 证书错误：不回落，给证书校验提示。
  const certError = Object.assign(new Error('self-signed certificate'), {
    code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
  })
  const certFake = fakeRedisFactory({ connect: () => { throw certError } })
  const certAdapter = redisAdapter(certFake, {
    database: '0',
    sslMode: 'prefer',
    url: 'rediss://h:6379/0',
  })
  try {
    const failure = await rejectsCode(() => certAdapter.test(), 'CONNECTION_FAILED')
    assert.match(failure.message, /证书/)
    assert.equal(certFake.instances.length, 1)
    assert.equal(certFake.instances[0].disconnects, 1)
  } finally {
    await certAdapter.close()
  }

  // require / verify-full 强制 TLS：服务器不支持 TLS 也不回落。
  for (const sslMode of ['require', 'verify-full']) {
    const fake = fakeRedisFactory({
      connect: () => { throw new Error('The server does not support secure connection') },
    })
    const adapter = redisAdapter(fake, {
      database: '0',
      sslMode,
      url: 'rediss://h:6379/0',
    })
    try {
      const failure = await rejectsCode(() => adapter.test(), 'CONNECTION_FAILED')
      assert.match(failure.message, /不支持 TLS/, sslMode)
      assert.equal(fake.instances.length, 1, sslMode)
      assert.equal(fake.instances[0].disconnects, 1, sslMode)
    } finally {
      await adapter.close()
    }
  }
})

test('Redis prefer+rediss：服务器不支持 TLS 才回落一次明文，回落各失败分支与切库', async () => {
  // 成功回落：第二次明文连接建立，并补做 URL 库号 → 请求库号的 SELECT。
  const okFake = fakeRedisFactory({
    connect: client => {
      if (client.options.tls !== false) {
        const error = new Error('ERR_SSL_WRONG_VERSION_NUMBER wrong version number')
        error.code = 'ERR_SSL_WRONG_VERSION_NUMBER'
        throw error
      }
    },
  })
  const okAdapter = redisAdapter(okFake, {
    database: '0',
    sslMode: 'prefer',
    url: 'rediss://h:6379/3',
  })
  try {
    assert.equal((await okAdapter.test()).database, '0')
    assert.equal(okFake.instances.length, 2)
    assert.deepEqual(okFake.instances[0].options.tls, { rejectUnauthorized: false })
    assert.equal(okFake.instances[1].options.tls, false)
    assert.equal(okFake.instances[0].disconnects, 1)
    assert.deepEqual(selectsOf(okFake.instances[0]), [])
    assert.deepEqual(selectsOf(okFake.instances[1]), [['SELECT', '0']])
    assert.equal(okFake.instances[1].condition.select, 0)
  } finally {
    await okAdapter.close()
  }

  // 回落后的明文连接仍报「不支持 TLS」：只回落一次，不创建第三个客户端。
  const twiceFake = fakeRedisFactory({
    connect: () => { throw new Error('The server does not support secure connection') },
  })
  const twiceAdapter = redisAdapter(twiceFake, {
    database: '0',
    sslMode: 'prefer',
    url: 'rediss://h:6379/0',
  })
  try {
    const failure = await rejectsCode(() => twiceAdapter.test(), 'CONNECTION_FAILED')
    assert.match(failure.message, /不支持 TLS/)
    assert.equal(twiceFake.instances.length, 2)
    assert.equal(twiceFake.instances[0].disconnects, 1)
    assert.equal(twiceFake.instances[1].disconnects, 1)
  } finally {
    await twiceAdapter.close()
  }

  // 回落时创建明文客户端失败：保留回落错误的 detail，并断开原 TLS 客户端。
  const ctorFailFake = fakeRedisFactory({
    connect: client => {
      if (client.options.tls !== false) throw new Error('does not support SSL')
    },
    onConstruct: (instance, count) => {
      if (count === 2) throw new Error('fallback ctor failed')
    },
  })
  const ctorFailAdapter = redisAdapter(ctorFailFake, {
    database: '0',
    sslMode: 'prefer',
    url: 'rediss://h:6379/0',
  })
  try {
    const failure = await rejectsCode(() => ctorFailAdapter.test(), 'QUERY_FAILED')
    assert.equal(failure.detail, 'fallback ctor failed')
    assert.equal(ctorFailFake.instances.length, 2)
    // 回落创建失败时原 TLS 客户端会被 disconnect 两次（构建回落与清理路径各一次），这里只要求至少一次。
    assert.ok(ctorFailFake.instances[0].disconnects >= 1)
    assert.equal(ctorFailFake.instances[1].disconnects, 0)
  } finally {
    await ctorFailAdapter.close()
  }

  // 回落后的明文连接失败：保留明文连接的真实错误（ECONNREFUSED），两边都断开。
  const connectFailFake = fakeRedisFactory({
    connect: client => {
      if (client.options.tls !== false) throw new Error('The server does not support secure connection')
      throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), { code: 'ECONNREFUSED' })
    },
  })
  const connectFailAdapter = redisAdapter(connectFailFake, {
    database: '0',
    sslMode: 'prefer',
    url: 'rediss://h:6379/0',
  })
  try {
    const failure = await rejectsCode(() => connectFailAdapter.test(), 'CONNECTION_FAILED')
    assert.match(failure.message, /没有服务在监听/)
    assert.match(String(failure.detail), /ECONNREFUSED/)
    assert.equal(connectFailFake.instances.length, 2)
    assert.equal(connectFailFake.instances[0].disconnects, 1)
    assert.equal(connectFailFake.instances[1].disconnects, 1)
  } finally {
    await connectFailAdapter.close()
  }

  // 原 TLS 客户端 disconnect() 抛错：不影响回落明文成功。
  const disconnectThrowFake = fakeRedisFactory({
    disconnectError: new Error('disconnect boom'),
    connect: client => {
      if (client.options.tls !== false) throw new Error('does not support SSL')
    },
  })
  const disconnectThrowAdapter = redisAdapter(disconnectThrowFake, {
    database: '0',
    sslMode: 'prefer',
    url: 'rediss://h:6379/0',
  })
  try {
    assert.equal((await disconnectThrowAdapter.test()).serverVersion, 'Redis 7.2.0')
    assert.equal(disconnectThrowFake.instances.length, 2)
    assert.equal(disconnectThrowFake.instances[0].disconnects, 1)
  } finally {
    await disconnectThrowAdapter.close()
  }
})

// ===========================================================================
// 连接生命周期
// ===========================================================================

test('Redis 连接生命周期：ready 跳过 connect；URL 库号相同 / 不同 / 无 select 时的切库', async () => {
  // status === 'ready'：即使 connect 会抛错也不调用（只做 URL 库号切库）。
  const readyFake = fakeRedisFactory({
    status: 'ready',
    connectError: new Error('connect should not be called'),
  })
  const readyAdapter = redisAdapter(readyFake, {
    database: '0',
    sslMode: 'disable',
    url: 'redis://h:6379/3',
  })
  try {
    assert.equal((await readyAdapter.test()).database, '0')
    assert.deepEqual(selectsOf(readyFake.instances[0]), [['SELECT', '0']])
  } finally {
    await readyAdapter.close()
  }

  // URL 路径库号与请求库一致：不 SELECT。
  const sameFake = fakeRedisFactory()
  const sameAdapter = redisAdapter(sameFake, {
    database: '2',
    sslMode: 'disable',
    url: 'redis://h:6379/2',
  })
  try {
    assert.equal((await sameAdapter.test()).database, '2')
    assert.deepEqual(selectsOf(sameFake.instances[0]), [])
  } finally {
    await sameAdapter.close()
  }

  // URL 没写库号、record 也没填：取 URL 路径 3，不必再切库。
  const onlyUrlFake = fakeRedisFactory()
  const onlyUrlAdapter = redisAdapter(onlyUrlFake, {
    database: undefined,
    sslMode: 'disable',
    url: 'redis://h:6379/3',
  })
  try {
    assert.equal((await onlyUrlAdapter.test()).database, '3')
    assert.deepEqual(selectsOf(onlyUrlFake.instances[0]), [])
  } finally {
    await onlyUrlAdapter.close()
  }

  // 客户端没有 select 方法：URL 库号与请求库不同也不报错、不切库。
  const noSelectFake = fakeRedisFactory({ without: ['select'] })
  const noSelectAdapter = redisAdapter(noSelectFake, {
    database: '0',
    sslMode: 'disable',
    url: 'redis://h:6379/3',
  })
  try {
    assert.equal((await noSelectAdapter.test()).serverVersion, 'Redis 7.2.0')
    assert.deepEqual(selectsOf(noSelectFake.instances[0]), [])
  } finally {
    await noSelectAdapter.close()
  }
})

test('Redis 连接生命周期：already connecting / connected 容错不区分大小写，也接受非 Error 值', async () => {
  for (const error of [
    new Error('ALREADY CONNECTED to server'),
    new Error('Redis is Already Connecting'),
    'already connected',
    'ALREADY CONNECTING',
    { toString: () => 'already connected to server' },
  ]) {
    const fake = fakeRedisFactory({ connectError: error })
    const adapter = redisAdapter(fake, { sslMode: 'disable' })
    try {
      assert.equal((await adapter.test()).serverVersion, 'Redis 7.2.0')
    } finally {
      await adapter.close()
    }
  }

  // 不是「已连接」类错误：照常包装并断开。
  const refusal = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
    code: 'ECONNREFUSED',
  })
  const failingFake = fakeRedisFactory({ connectError: refusal })
  const failingAdapter = redisAdapter(failingFake, { sslMode: 'disable' })
  try {
    const failure = await rejectsCode(() => failingAdapter.test(), 'CONNECTION_FAILED')
    assert.match(failure.message, /没有服务在监听/)
    assert.match(String(failure.detail), /ECONNREFUSED/)
    assert.equal(failingFake.instances.length, 1)
    assert.equal(failingFake.instances[0].disconnects, 1)
  } finally {
    await failingAdapter.close()
  }
})

test('Redis 连接生命周期：URL query 库号非法在连接阶段报错，prefer+rediss 也不回落', async () => {
  const fake = fakeRedisFactory()
  const adapter = redisAdapter(fake, {
    database: '0',
    sslMode: 'prefer',
    url: 'rediss://h:6379?db=abc',
  })
  try {
    const failure = await rejectsCode(() => adapter.test(), 'INVALID_INPUT')
    assert.equal(failure.field, 'database')
    assert.match(failure.message, /0–15 的整数/)
    assert.equal(fake.instances.length, 1, '库号错误不是「不支持 TLS」，不回落明文')
    assert.deepEqual(fake.instances[0].options.tls, { rejectUnauthorized: false })
    assert.equal(fake.instances[0].disconnects, 1)
    assert.deepEqual(selectsOf(fake.instances[0]), [])
  } finally {
    await adapter.close()
  }
})

test('Redis 连接生命周期：alignDatabase 只在 condition.select 是数字且不等于请求库时切库', async () => {
  // 数字且不同：切回请求库并更新 condition；之后同库不再重复 SELECT。
  const fake = fakeRedisFactory({ condition: { select: 3 } })
  const adapter = redisAdapter(fake, { database: '0', sslMode: 'disable' })
  try {
    await scan(adapter, '0')
    assert.deepEqual(selectsOf(fake.instances[0]), [['SELECT', '0']])
    assert.equal(fake.instances[0].condition.select, 0)
    await scan(adapter, '0')
    assert.equal(selectsOf(fake.instances[0]).length, 1)
  } finally {
    await adapter.close()
  }

  // condition 缺失 / 非数字：不切库（也不误报）。
  for (const condition of [undefined, {}, { select: '3' }, { select: null }]) {
    const itemFake = fakeRedisFactory({ condition })
    const itemAdapter = redisAdapter(itemFake, { database: '0', sslMode: 'disable' })
    try {
      await scan(itemAdapter, '0')
      assert.deepEqual(selectsOf(itemFake.instances[0]), [], JSON.stringify(condition))
    } finally {
      await itemAdapter.close()
    }
  }

  // 数字且相等：不切库。
  const equalFake = fakeRedisFactory({ condition: { select: 0 } })
  const equalAdapter = redisAdapter(equalFake, { database: '0', sslMode: 'disable' })
  try {
    await scan(equalAdapter, '0')
    assert.deepEqual(selectsOf(equalFake.instances[0]), [])
  } finally {
    await equalAdapter.close()
  }

  // 切库抛错：包装为驱动错误。
  const throwFake = fakeRedisFactory({
    condition: { select: 3 },
    methods: {
      async select() {
        throw new Error('READONLY replica')
      },
    },
  })
  const throwAdapter = redisAdapter(throwFake, { database: '0', sslMode: 'disable' })
  try {
    const failure = await rejectsCode(() => scan(throwAdapter, '0'), 'WRITES_DISABLED')
    assert.match(failure.message, /只读副本/)
    assert.equal(throwFake.instances.length, 1)
  } finally {
    await throwAdapter.close()
  }
})

test('Redis 连接生命周期：LRU 上限 4，触及重排后淘汰最久未用而不是刚用过的', async () => {
  const fake = fakeRedisFactory()
  const adapter = redisAdapter(fake, { database: '0', sslMode: 'disable' })
  try {
    for (const database of ['0', '1', '2', '3']) await scan(adapter, database)
    assert.equal(fake.instances.length, 4)

    // 触及库 0：命中缓存不新建，且 0 成为最近使用。
    await scan(adapter, '0')
    assert.equal(fake.instances.length, 4)

    // 新建库 4：应淘汰最旧的库 1，而不是刚触及的库 0。
    await scan(adapter, '4')
    assert.equal(fake.instances.length, 5)
    const byDatabase = new Map(fake.instances.map(instance => [instance.options.db, instance]))
    assert.equal(byDatabase.get(1).disconnects, 1)
    assert.equal(byDatabase.get(0).disconnects, 0)
    assert.equal(byDatabase.get(4).disconnects, 0)

    // 触及库 2 后新建库 5：淘汰当前最旧的库 3。
    await scan(adapter, '2')
    await scan(adapter, '5')
    assert.equal(fake.instances.length, 6)
    assert.equal(byDatabase.get(3).disconnects, 1)
    assert.equal(byDatabase.get(2).disconnects, 0)
    assert.equal(byDatabase.get(0).disconnects, 0)
  } finally {
    await adapter.close()
  }
})

test('Redis 连接生命周期：创建失败也会先腾出 LRU 位置（淘汰副作用），之后重试成功', async () => {
  const fake = fakeRedisFactory({
    onConstruct: (instance, count) => {
      if (count === 5) throw new Error('construct boom')
    },
  })
  const adapter = redisAdapter(fake, { database: '0', sslMode: 'disable' })
  try {
    for (const database of ['0', '1', '2', '3']) await scan(adapter, database)
    const failure = await rejectsCode(() => scan(adapter, '4'), 'QUERY_FAILED')
    assert.equal(failure.detail, 'construct boom')
    assert.equal(fake.instances.length, 5)
    const evicted = fake.instances.find(instance => instance.options.db === 0)
    assert.equal(evicted.disconnects, 1, '第 5 条连接创建前就腾位，失败时淘汰已发生')

    // 重试：新构造成功，最旧位置已被腾出，不会再多淘汰。
    await scan(adapter, '4')
    assert.equal(fake.instances.length, 6)
    assert.equal(fake.instances.at(-1).options.db, 4)
    assert.equal(evicted.disconnects, 1)
  } finally {
    await adapter.close()
  }
})

test('Redis 连接生命周期：close 幂等并断开全部缓存（断连抛错不阻断），关闭后 command / write 也拒绝', async () => {
  const fake = fakeRedisFactory({ disconnectError: new Error('disconnect boom') })
  const adapter = redisAdapter(fake, { database: '0', sslMode: 'disable' })
  try {
    await scan(adapter, '1')
    await scan(adapter, '2')
    assert.equal(fake.instances.length, 2)
    await adapter.close()
    assert.equal(fake.instances.every(instance => instance.disconnects === 1), true)
    await adapter.close()
    assert.equal(fake.instances.every(instance => instance.disconnects === 1), true, '再次 close 不重复断开')
    for (const call of [
      () => adapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 100 }),
      () => adapter.keyspace.write({ op: 'del', key: 'k', timeoutMs: 100 }),
    ]) {
      const failure = await rejectsCode(call, 'CONNECTION_FAILED')
      assert.match(failure.message, /连接已关闭/)
    }
    assert.equal(fake.instances.length, 2, '关闭后不再新建客户端')
  } finally {
    await adapter.close()
  }

  // 没有任何缓存客户端时 close 也幂等。
  const emptyFake = fakeRedisFactory()
  const emptyAdapter = redisAdapter(emptyFake, { sslMode: 'disable' })
  await emptyAdapter.close()
  await emptyAdapter.close()
  assert.equal(emptyFake.instances.length, 0)

  // 加载驱动 / 创建连接期间 close：随后新建的客户端立即被断开并报「连接已关闭」。
  const loadStarted = deferred()
  const loadGate = deferred()
  const creationFake = fakeRedisFactory()
  const creationAdapter = adapterWithModule(creationFake.module, { sslMode: 'disable' }, {
    loadRedis: async () => {
      loadStarted.resolve()
      await loadGate.promise
      return creationFake.module
    },
  })
  try {
    const pending = scan(creationAdapter, '1')
    await loadStarted.promise
    await creationAdapter.close()
    loadGate.resolve()
    const failure = await rejectsCode(() => pending, 'CONNECTION_FAILED')
    assert.match(failure.message, /连接已关闭/)
    assert.equal(creationFake.instances.length, 1)
    assert.equal(creationFake.instances[0].disconnects, 1)
    await rejectsCode(() => scan(creationAdapter, '1'), 'CONNECTION_FAILED')
    assert.equal(creationFake.instances.length, 1)
  } finally {
    await creationAdapter.close()
  }
})

test('Redis 连接生命周期：disconnect 抛错不影响超时 / 取消 / LRU 淘汰的对外结果', async () => {
  // 超时：断开时抛错仍返回 TIMEOUT。
  const timeoutFake = fakeRedisFactory({
    disconnectError: new Error('disconnect boom'),
    call: () => new Promise(() => {}),
  })
  const timeoutAdapter = redisAdapter(timeoutFake, { sslMode: 'disable' })
  try {
    const failure = await rejectsCode(
      () => timeoutAdapter.keyspace.command({ tokens: ['GET', 'k'], timeoutMs: 10 }),
      'TIMEOUT',
    )
    assert.doesNotMatch(failure.message, /可能已在服务端执行/)
  } finally {
    await timeoutAdapter.close()
  }

  // 取消：断开时抛错仍返回 CANCELLED。
  const abortFake = fakeRedisFactory({
    disconnectError: new Error('disconnect boom'),
    call: () => new Promise(() => {}),
  })
  const abortAdapter = redisAdapter(abortFake, { sslMode: 'disable' })
  const controller = new AbortController()
  try {
    const pending = abortAdapter.keyspace.command({
      tokens: ['GET', 'k'],
      timeoutMs: 5000,
      signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 5)
    await rejectsCode(() => pending, 'CANCELLED')
  } finally {
    await abortAdapter.close()
  }

  // LRU 淘汰：最旧客户端断开时抛错，新连接仍然建立并返回结果。
  const evictFake = fakeRedisFactory({ disconnectError: new Error('disconnect boom') })
  const evictAdapter = redisAdapter(evictFake, { sslMode: 'disable' })
  try {
    for (const database of ['0', '1', '2', '3']) await scan(evictAdapter, database)
    const page = await scan(evictAdapter, '4')
    assert.deepEqual(page, { keys: [], cursor: '0', scanned: 0, finished: true })
    assert.equal(evictFake.instances.length, 5)
    assert.equal(evictFake.instances.find(instance => instance.options.db === 0).disconnects, 1)
  } finally {
    await evictAdapter.close()
  }
})

test('Redis error 事件：三种通用文案还原根因；非 Error 值、ready 清理与无 on 客户端', async () => {
  const refusal = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
    code: 'ECONNREFUSED',
  })

  // 三种 ioredis 通用断连文案都还原为 error 事件里的 ECONNREFUSED 根因。
  for (const message of [
    'Connection is closed',
    'Reached the max retries per request limit',
    "Stream isn't writeable and enableOfflineQueue options is false",
  ]) {
    const fake = fakeRedisFactory({
      methods: {
        async scan() {
          this.calls.push(['SCAN'])
          throw new Error(message)
        },
      },
      onConnected: client => client.emit('error', refusal),
    })
    const adapter = redisAdapter(fake, { sslMode: 'disable' })
    try {
      const failure = await rejectsAsync(() => scan(adapter))
      assert.equal(failure.code, 'CONNECTION_FAILED', message)
      assert.match(failure.message, /没有服务在监听/, message)
      assert.match(String(failure.detail), /ECONNREFUSED/, message)
    } finally {
      await adapter.close()
    }
  }

  // error 事件是非 Error 字符串：原样作为根因，包装为兜底错误。
  const stringFake = fakeRedisFactory({
    methods: {
      async scan() {
        throw new Error('Connection is closed')
      },
    },
    onConnected: client => client.emit('error', 'socket exploded'),
  })
  const stringAdapter = redisAdapter(stringFake, { sslMode: 'disable' })
  try {
    const failure = await rejectsAsync(() => scan(stringAdapter))
    assert.equal(failure.code, 'QUERY_FAILED')
    assert.equal(failure.message, '数据库操作失败：socket exploded')
    assert.equal(failure.detail, 'socket exploded')
  } finally {
    await stringAdapter.close()
  }

  // error 事件是非 Error 对象：按对象上的 code / message 分类。
  const objectFake = fakeRedisFactory({
    methods: {
      async scan() {
        throw new Error('Connection is closed')
      },
    },
    onConnected: client => client.emit('error', {
      name: 'ReplyError',
      message: 'LOADING Redis is loading the dataset in memory',
    }),
  })
  const objectAdapter = redisAdapter(objectFake, { sslMode: 'disable' })
  try {
    const failure = await rejectsAsync(() => scan(objectAdapter))
    assert.equal(failure.code, 'BUSY')
    assert.match(failure.message, /加载数据/)
    assert.equal(failure.detail, 'LOADING Redis is loading the dataset in memory')
  } finally {
    await objectAdapter.close()
  }

  // ready 事件清掉旧根因：之后的通用文案不再还原成旧错误。
  const readyFake = fakeRedisFactory({
    methods: {
      async scan() {
        throw new Error('Connection is closed')
      },
    },
    onConnected: client => {
      client.emit('error', refusal)
      client.emit('ready')
    },
  })
  const readyAdapter = redisAdapter(readyFake, { sslMode: 'disable' })
  try {
    const failure = await rejectsAsync(() => scan(readyAdapter))
    assert.equal(failure.code, 'CONNECTION_FAILED')
    assert.match(failure.message, /数据库连接已断开/)
    assert.equal(failure.detail, 'Connection is closed')
    assert.doesNotMatch(failure.message, /没有服务在监听/)
  } finally {
    await readyAdapter.close()
  }

  // 客户端没有 on 方法：不挂监听，test() 正常；通用文案不再还原根因。
  const noOnFake = fakeRedisFactory({
    without: ['on'],
    methods: {
      async scan() {
        throw new Error('Connection is closed')
      },
    },
  })
  const noOnAdapter = redisAdapter(noOnFake, { sslMode: 'disable' })
  try {
    assert.equal((await noOnAdapter.test()).serverVersion, 'Redis 7.2.0')
    const failure = await rejectsAsync(() => scan(noOnAdapter))
    assert.equal(failure.code, 'CONNECTION_FAILED')
    assert.match(failure.message, /数据库连接已断开/)
    assert.equal(failure.detail, 'Connection is closed')
  } finally {
    await noOnAdapter.close()
  }
})

// ===========================================================================
// test()
// ===========================================================================

test('Redis test()：INFO 版本解析覆盖 CRLF / LF / 空白 / 空值 / 非字符串', async () => {
  const cases = [
    ['redis_version:7.2.0\r\n', 'Redis 7.2.0'],
    ['redis_version:7.2.0\n', 'Redis 7.2.0'],
    ['role:master\r\nredis_version:6.2.14\r\n', 'Redis 6.2.14'],
    ['redis_version: 7.2.0 \r\n', 'Redis 7.2.0'],
    ['redis_version:\t7.2.0\t\r\n', 'Redis 7.2.0'],
    ['redis_version:\r\n', 'Redis'],
    ['redis_version:   \r\n', 'Redis'],
    ['redis_version:7.2.0-rc1\r\n', 'Redis 7.2.0-rc1'],
    ['role:master\r\n', 'Redis'],
    ['notredis_version:9.9.9\r\n', 'Redis'],
    ['redis_version:7.2.0', 'Redis 7.2.0'],
    [Buffer.from('redis_version:5.0.0\r\n'), 'Redis 5.0.0'],
    [42, 'Redis'],
    [null, 'Redis'],
  ]
  for (const [infoValue, expected] of cases) {
    const fake = fakeRedisFactory({
      methods: {
        async info() {
          return infoValue
        },
      },
    })
    const adapter = redisAdapter(fake, { sslMode: 'disable' })
    try {
      const info = await adapter.test()
      assert.equal(info.serverVersion, expected, JSON.stringify(String(infoValue)))
      assert.equal(info.database, '0')
    } finally {
      await adapter.close()
    }
  }
})

test('Redis test()：用注入时钟计算 PING 延迟，时钟回退时归零', async () => {
  let firstCalls = 0
  const firstFake = fakeRedisFactory()
  const firstAdapter = redisAdapter(firstFake, { sslMode: 'disable' }, {
    now: () => {
      firstCalls += 1
      return firstCalls === 1 ? 100 : 140
    },
  })
  try {
    assert.equal((await firstAdapter.test()).latencyMs, 40)
    assert.equal(firstCalls, 2, 'PING 前后各取一次时钟')
  } finally {
    await firstAdapter.close()
  }

  let secondCalls = 0
  const secondFake = fakeRedisFactory()
  const secondAdapter = redisAdapter(secondFake, { sslMode: 'disable' }, {
    now: () => {
      secondCalls += 1
      return secondCalls === 1 ? 500 : 400
    },
  })
  try {
    assert.equal((await secondAdapter.test()).latencyMs, 0)
  } finally {
    await secondAdapter.close()
  }
})

test('Redis test()：库号取 record / URL 路径，优先 record；非法库号不建连', async () => {
  const recordFake = fakeRedisFactory()
  const recordAdapter = redisAdapter(recordFake, { database: '3', sslMode: 'disable' })
  try {
    assert.equal((await recordAdapter.test()).database, '3')
  } finally {
    await recordAdapter.close()
  }

  const urlFake = fakeRedisFactory()
  const urlAdapter = redisAdapter(urlFake, {
    database: undefined,
    sslMode: 'disable',
    url: 'redis://h:6379/2',
  })
  try {
    assert.equal((await urlAdapter.test()).database, '2')
  } finally {
    await urlAdapter.close()
  }

  const mixedFake = fakeRedisFactory()
  const mixedAdapter = redisAdapter(mixedFake, {
    database: '5',
    sslMode: 'disable',
    url: 'redis://h:6379/2',
  })
  try {
    assert.equal((await mixedAdapter.test()).database, '5')
    assert.deepEqual(selectsOf(mixedFake.instances[0]), [['SELECT', '5']])
  } finally {
    await mixedAdapter.close()
  }

  for (const extra of [
    { database: '16' },
    { database: undefined, url: 'redis://h:6379/16' },
    { database: undefined, url: 'redis://h:6379/-1' },
    { database: undefined, url: 'redis://h:6379/abc' },
  ]) {
    const fake = fakeRedisFactory()
    const adapter = redisAdapter(fake, { sslMode: 'disable', ...extra })
    try {
      const failure = await rejectsCode(() => adapter.test(), 'INVALID_INPUT')
      assert.equal(failure.field, 'database')
      assert.equal(fake.instances.length, 0)
    } finally {
      await adapter.close()
    }
  }
})

test('Redis test()：PING / INFO 抛错的包装（含字符串与非 Error 事件根因）', async () => {
  // PING 抛 ReplyError：不调用 INFO，按前缀映射。
  let infoCalls = 0
  const readonlyFake = fakeRedisFactory({
    methods: {
      async ping() {
        const error = new Error('READONLY You can not write against a read only replica.')
        error.name = 'ReplyError'
        throw error
      },
      async info() {
        infoCalls += 1
        return 'redis_version:7.2.0\r\n'
      },
    },
  })
  const readonlyAdapter = redisAdapter(readonlyFake, { sslMode: 'disable' })
  try {
    const failure = await rejectsCode(() => readonlyAdapter.test(), 'WRITES_DISABLED')
    assert.match(failure.message, /只读副本/)
    assert.equal(infoCalls, 0)
  } finally {
    await readonlyAdapter.close()
  }

  // PING 抛字符串：兜底包装保留原文。
  const stringFake = fakeRedisFactory({
    methods: {
      async ping() {
        throw 'ping exploded'
      },
    },
  })
  const stringAdapter = redisAdapter(stringFake, { sslMode: 'disable' })
  try {
    const failure = await rejectsCode(() => stringAdapter.test(), 'QUERY_FAILED')
    assert.equal(failure.detail, 'ping exploded')
    assert.equal(failure.message, '数据库操作失败：ping exploded')
  } finally {
    await stringAdapter.close()
  }

  // INFO 抛错：按消息映射。
  const loadingFake = fakeRedisFactory({
    methods: {
      async info() {
        throw new Error('LOADING Redis is loading the dataset in memory')
      },
    },
  })
  const loadingAdapter = redisAdapter(loadingFake, { sslMode: 'disable' })
  try {
    const failure = await rejectsCode(() => loadingAdapter.test(), 'BUSY')
    assert.match(failure.message, /加载数据/)
  } finally {
    await loadingAdapter.close()
  }

  // error 事件根因：test() 的 catch 同样走 rootError。
  const rootFake = fakeRedisFactory({
    methods: {
      async ping() {
        throw new Error('Connection is closed')
      },
    },
    onConnected: client => client.emit('error', Object.assign(
      new Error('connect ECONNREFUSED 127.0.0.1:6379'),
      { code: 'ECONNREFUSED' },
    )),
  })
  const rootAdapter = redisAdapter(rootFake, { sslMode: 'disable' })
  try {
    const failure = await rejectsCode(() => rootAdapter.test(), 'CONNECTION_FAILED')
    assert.match(failure.message, /没有服务在监听/)
    assert.match(String(failure.detail), /ECONNREFUSED/)
  } finally {
    await rootAdapter.close()
  }
})

test('Redis test()：服务端先报错、随后 signal 迟到中止时保留原错误映射，不覆盖成 CANCELLED', async () => {
  // PING 抛 READONLY / INFO 抛 LOADING：raceCommand 清理监听器时 lateAbortSignal 才变为中止，
  // 旧实现会在 test() 的 catch 里按 isAborted 覆盖成 CANCELLED，这里锁定修复后的契约。
  for (const [method, thrown, code, messagePattern] of [
    [
      'ping',
      Object.assign(new Error('READONLY You can not write against a read only replica.'), {
        name: 'ReplyError',
      }),
      'WRITES_DISABLED',
      /只读副本/,
    ],
    [
      'info',
      new Error('LOADING Redis is loading the dataset in memory'),
      'BUSY',
      /加载数据/,
    ],
  ]) {
    const signal = lateAbortSignal()
    const fake = fakeRedisFactory({
      methods: {
        async [method]() {
          throw thrown
        },
      },
    })
    const adapter = redisAdapter(fake, { sslMode: 'disable' })
    try {
      const failure = await rejectsCode(() => adapter.test(signal), code)
      assert.notEqual(failure.code, 'CANCELLED')
      assert.match(failure.message, messagePattern, method)
      // 探针：catch 执行时 signal 确实已经中止，说明原错误没有被取消分支改写。
      assert.equal(signal.aborted, true, '错误映射执行时 signal 已处于中止状态')
    } finally {
      await adapter.close()
    }
  }
})

test('Redis test()：连接中 / PING 中 / INFO 中中止不再发后续命令，结果已算完再中止不追溯', async () => {
  // 连接中中止：连接建立后不再发 PING / INFO，直接取消并断开。
  const gate = deferred()
  const started = deferred()
  const connectFake = fakeRedisFactory({
    connect: async () => {
      started.resolve()
      await gate.promise
    },
  })
  const connectAdapter = redisAdapter(connectFake, { sslMode: 'disable' })
  const connectController = new AbortController()
  try {
    const pending = connectAdapter.test(connectController.signal)
    await started.promise
    assert.equal(connectFake.instances.length, 1)
    connectController.abort()
    gate.resolve()
    const failure = await rejectsCode(() => pending, 'CANCELLED')
    assert.equal(failure.message, '操作已取消')
    assert.deepEqual(
      connectFake.instances[0].calls.filter(tokens => tokens[0] === 'PING' || tokens[0] === 'INFO'),
      [],
      '连接中中止后不发送 PING / INFO',
    )
    assert.equal(connectFake.instances[0].disconnects, 1)
  } finally {
    await connectAdapter.close()
  }

  // PING 执行中中止：PING 返回后不再发 INFO，结果按取消并断开。
  const pingGate = deferred()
  const pingStarted = deferred()
  const pingCalls = []
  const pingController = new AbortController()
  const pingFake = fakeRedisFactory({
    methods: {
      async ping() {
        pingCalls.push(['PING'])
        pingStarted.resolve()
        return await pingGate.promise
      },
      async info() {
        pingCalls.push(['INFO'])
        return 'redis_version:7.2.0\r\n'
      },
    },
  })
  const pingAdapter = redisAdapter(pingFake, { sslMode: 'disable' })
  try {
    const pending = pingAdapter.test(pingController.signal)
    await pingStarted.promise
    pingController.abort()
    pingGate.resolve('PONG')
    const failure = await rejectsCode(() => pending, 'CANCELLED')
    assert.equal(failure.message, '操作已取消')
    assert.deepEqual(pingCalls, [['PING']], 'PING 中中止后不再发送 INFO')
    assert.equal(pingFake.instances[0].disconnects, 1)
  } finally {
    await pingAdapter.close()
  }

  // INFO 执行中中止。
  const infoController = new AbortController()
  const infoFake = fakeRedisFactory({
    methods: {
      async info() {
        infoController.abort()
        return 'redis_version:7.2.0\r\n'
      },
    },
  })
  const infoAdapter = redisAdapter(infoFake, { sslMode: 'disable' })
  try {
    await rejectsCode(() => infoAdapter.test(infoController.signal), 'CANCELLED')
    assert.equal(infoFake.instances[0].disconnects, 1)
  } finally {
    await infoAdapter.close()
  }

  // PING + INFO 已返回、raceCommand 清理监听器时底层 signal 才中止：结果不被追溯成取消，且监听器断开客户端。
  const { signal } = signalAbortingOnCleanup()
  const cleanupFake = fakeRedisFactory()
  const cleanupAdapter = redisAdapter(cleanupFake, { sslMode: 'disable' })
  try {
    const result = await cleanupAdapter.test(signal)
    assert.equal(result.serverVersion, 'Redis 7.2.0')
    assert.equal(cleanupFake.instances[0].disconnects, 1)
  } finally {
    await cleanupAdapter.close()
  }
})

// ===========================================================================
// 元数据
// ===========================================================================

test('Redis 元数据：listDatabases 固定 16 项 0–15；SQL 类操作统一 UNSUPPORTED_OPERATION', async () => {
  const fake = fakeRedisFactory()
  const adapter = redisAdapter(fake, { sslMode: 'disable' })
  try {
    assert.equal(adapter.type, 'redis')
    assert.deepEqual(
      await adapter.listDatabases(),
      Array.from({ length: 16 }, (_, index) => ({ name: String(index) })),
    )
    assert.equal(fake.instances.length, 0, '元数据方法不建立连接')
    for (const call of [
      () => adapter.listTables({ database: '0' }),
      () => adapter.describe({ database: '0', table: 'k' }),
      () => adapter.runStatements({
        statements: [{ sql: 'SELECT 1' }],
        useTransaction: false,
        stopOnError: true,
        maxRows: 10,
        timeoutMs: 100,
      }),
    ]) {
      const failure = await rejectsCode(call, 'UNSUPPORTED_OPERATION')
      assert.equal(failure.message, 'Redis 连接不支持该操作，请使用键空间浏览或命令台')
      assert.equal(failure.field, undefined)
      assert.equal(failure.hint, undefined)
    }
  } finally {
    await adapter.close()
  }
})

// ===========================================================================
// endpoint.ts
// ===========================================================================

test('endpoint：userinfo / 库名解码边界、空 userinfo 回落、重复参数首个生效与 fragment', () => {
  // 非法百分号编码保留原文（不抛错、不丢字段）。
  const malformed = resolveNetworkEndpoint(record('r', {
    url: 'redis://%E0%A4%A:p%E0%A4%A@h/%E0%A4%A',
  }))
  assert.equal(malformed.username, '%E0%A4%A')
  assert.equal(malformed.password, 'p%E0%A4%A')
  assert.equal(malformed.database, '%E0%A4%A')
  assert.equal(malformed.host, 'h')

  const decoded = resolveNetworkEndpoint(record('r', {
    url: 'redis://us%40er:p%3Ass@h/my%20db',
  }))
  assert.equal(decoded.username, 'us@er')
  assert.equal(decoded.password, 'p:ss')
  assert.equal(decoded.database, 'my db')

  // 空 userinfo 视为未填，回落到 record 字段。
  for (const url of ['redis://@h', 'redis://:@h']) {
    const endpoint = resolveNetworkEndpoint(record('r', {
      url,
      username: 'ru',
      password: 'rp',
    }))
    assert.equal(endpoint.username, 'ru', url)
    assert.equal(endpoint.password, 'rp', url)
  }

  // 只写了用户名 / 只写了密码，空的一侧回落 record。
  const userOnly = resolveNetworkEndpoint(record('r', { url: 'redis://u:@h', password: 'rp' }))
  assert.equal(userOnly.username, 'u')
  assert.equal(userOnly.password, 'rp')
  const passOnly = resolveNetworkEndpoint(record('r', { url: 'redis://:p@h', username: 'ru' }))
  assert.equal(passOnly.username, 'ru')
  assert.equal(passOnly.password, 'p')

  // 重复参数：取第一个（query 按出现顺序）。
  const duplicates = resolveNetworkEndpoint(record('r', {
    url: 'redis://h:6379?tls=false&tls=true&schema=one&schema=two&sslmode=disable&sslmode=require&authSource=admin&authsource=other',
  }))
  assert.equal(duplicates.sslMode, 'disable')
  assert.equal(duplicates.schema, 'one')
  assert.equal(duplicates.authSource, 'admin')

  // authsource 小写别名；scheme 为 redis；fragment 里的参数不是 query。
  const lowerAuth = resolveNetworkEndpoint(record('r', { url: 'redis://h?authsource=x' }))
  assert.equal(lowerAuth.authSource, 'x')
  const rediss = resolveNetworkEndpoint(record('r', {
    url: 'redis://h/2?sslmode=disable#frag?tls=true',
  }))
  assert.equal(rediss.database, '2')
  assert.equal(rediss.sslMode, 'disable')
  assert.equal(rediss.scheme, 'redis')
  const fragmentOnly = resolveNetworkEndpoint(record('r', { url: 'redis://h/2#schema=x' }))
  assert.equal(fragmentOnly.schema, undefined)
})

test('endpoint：端口边界、IPv6 去括号、空 host、畸形 URL 回落与字段优先级', () => {
  // 端口边界。
  for (const [url, expectedPort] of [
    ['redis://h:0/2', 0],
    ['redis://h:00080/2', 80],
    ['redis://h:65535/2', 65535],
  ]) {
    const endpoint = resolveNetworkEndpoint(record('r', { url }))
    assert.equal(endpoint.port, expectedPort, url)
    assert.equal(endpoint.database, '2', url)
  }
  // 非法端口让 URL 解析整体失败：回落到 record 字段。
  const badPort = resolveNetworkEndpoint(record('r', {
    url: 'redis://h:65536/2',
    host: 'fallback',
    port: 6380,
  }))
  assert.equal(badPort.host, 'fallback')
  assert.equal(badPort.port, 6380)
  assert.equal(badPort.database, undefined)
  assert.equal(badPort.scheme, undefined)
  assert.equal(badPort.url, 'redis://h:65536/2')
  assert.equal(badPort.sslMode, 'prefer')

  // IPv6：URL 的方括号去掉；host 字段带方括号也去掉。
  const ipv6Url = resolveNetworkEndpoint(record('r', { url: 'redis://[::1]:6379/0' }))
  assert.equal(ipv6Url.host, '::1')
  assert.equal(ipv6Url.port, 6379)
  assert.equal(ipv6Url.scheme, 'redis')
  const ipv6Field = resolveNetworkEndpoint(record('r', { host: '[2001:db8::1]', port: 6379 }))
  assert.equal(ipv6Field.host, '2001:db8::1')
  assert.equal(ipv6Field.scheme, undefined)

  // URL 没有 host 时回落 record 的 host；默认端口 6379，URL 无端口时记录端口优先。
  const emptyHost = resolveNetworkEndpoint(record('r', {
    url: 'redis:///2',
    host: 'fallback',
    port: 6380,
  }))
  assert.equal(emptyHost.host, 'fallback')
  assert.equal(emptyHost.port, 6380)
  assert.equal(emptyHost.database, '2')
  assert.equal(emptyHost.scheme, 'redis')
  assert.equal(resolveNetworkEndpoint(record('r', { url: 'redis://h', port: 7000 })).port, 7000)
  assert.equal(resolveNetworkEndpoint(record('r', { url: 'redis://h' })).port, 6379)

  // 优先级：host/port/userinfo/database 的 URL 优先于 record；schema 与 sslMode 的 record 优先。
  const overrides = resolveNetworkEndpoint(record('r', {
    url: 'redis://u:p@db:6380/app',
    host: 'ignored',
    port: 7000,
    username: 'ru',
    password: 'rp',
    database: 'rec',
    schema: 'rec-schema',
    sslMode: 'disable',
  }))
  assert.equal(overrides.host, 'db')
  assert.equal(overrides.port, 6380)
  assert.equal(overrides.username, 'u')
  assert.equal(overrides.password, 'p')
  assert.equal(overrides.database, 'app')
  assert.equal(overrides.schema, 'rec-schema')
  assert.equal(overrides.sslMode, 'disable')

  // URL query 的 sslMode 在 record 未填时生效；不可识别时宽松回落默认 prefer。
  assert.equal(resolveNetworkEndpoint(record('r', { url: 'redis://h?tls=true' })).sslMode, 'require')
  assert.equal(resolveNetworkEndpoint(record('r', { url: 'redis://h?tls=maybe' })).sslMode, 'prefer')
  assert.equal(
    resolveNetworkEndpoint(record('r', { url: 'redis://h?tls=true', sslMode: 'prefer' })).sslMode,
    'prefer',
  )

  // 空字符串 URL 等同未填 URL（但保留 url 字段）。
  const emptyUrl = resolveNetworkEndpoint(record('r', { url: '', host: 'fallback', port: 6380 }))
  assert.equal(emptyUrl.url, '')
  assert.equal(emptyUrl.host, 'fallback')
  assert.equal(emptyUrl.port, 6380)
  assert.equal(emptyUrl.scheme, undefined)
})

test('endpoint 辅助：stripIpv6Brackets / addIpv6Brackets 的边界输入', () => {
  assert.equal(stripIpv6Brackets('[::1]'), '::1')
  assert.equal(stripIpv6Brackets('::1'), '::1')
  assert.equal(stripIpv6Brackets('[]'), '[]')
  assert.equal(stripIpv6Brackets('[a]'), 'a')
  assert.equal(stripIpv6Brackets(''), '')
  assert.equal(stripIpv6Brackets('[::1'), '[::1')
  assert.equal(stripIpv6Brackets('::1]'), '::1]')

  assert.equal(addIpv6Brackets('::1'), '[::1]')
  assert.equal(addIpv6Brackets('[::1]'), '[::1]')
  assert.equal(addIpv6Brackets('host'), 'host')
  assert.equal(addIpv6Brackets(''), '')
  assert.equal(addIpv6Brackets('a:b:c'), '[a:b:c]')
})

// ===========================================================================
// ssl.ts
// ===========================================================================

test('ssl：resolveSslModeQuery 的别名顺序、大小写 / 下划线与布尔取值表', () => {
  const cases = [
    ['SSLMODE=DISABLED', { mode: 'disable', key: 'SSLMODE' }],
    ['ssl-mode=DISABLED', { mode: 'disable', key: 'ssl-mode' }],
    ['ssl_mode=VERIFY_IDENTITY', { mode: 'verify-full', key: 'ssl_mode' }],
    ['sslMode=PREFERRED', { mode: 'prefer', key: 'sslMode' }],
    ['ssl-mode=ALLOW', { mode: 'prefer', key: 'ssl-mode' }],
    ['ssl_mode=REQUIRED ', { mode: 'require', key: 'ssl_mode' }],
    ['sslmode=verify-ca', { mode: 'verify-full', key: 'sslmode' }],
    ['sslmode=verify_identity', { mode: 'verify-full', key: 'sslmode' }],
    ['sslmode=verify-full', { mode: 'verify-full', key: 'sslmode' }],
    ['sslmode=  REQUIRE  ', { mode: 'require', key: 'sslmode' }],
    ['SSLMODE=bogus', {}],
    // 固定别名顺序：sslmode 先于 ssl-mode，即使后者出现更早。
    ['ssl-mode=require&sslmode=disable', { mode: 'disable', key: 'sslmode' }],
    ['sslmode=&ssl-mode=require', { mode: 'require', key: 'ssl-mode' }],
    // 同一别名重复：取第一个。
    ['sslmode=verify-ca&sslmode=disable', { mode: 'verify-full', key: 'sslmode' }],
    // sslmode 为空 / 不可识别时（宽松）再回落到 tls / ssl。
    ['sslmode=&tls=true', { mode: 'require', key: 'tls' }],
    ['sslmode=bogus&tls=true', { mode: 'require', key: 'tls' }],
    // 布尔取值集合。
    ['tls=TRUE', { mode: 'require', key: 'tls' }],
    ['tls= 1 ', { mode: 'require', key: 'tls' }],
    ['tls=yes', { mode: 'require', key: 'tls' }],
    ['tls=on', { mode: 'require', key: 'tls' }],
    ['tls=required', { mode: 'require', key: 'tls' }],
    ['tls=0', { mode: 'disable', key: 'tls' }],
    ['tls=false', { mode: 'disable', key: 'tls' }],
    ['tls=no', { mode: 'disable', key: 'tls' }],
    ['tls=off', { mode: 'disable', key: 'tls' }],
    ['tls=disabled', { mode: 'disable', key: 'tls' }],
    ['tls=maybe', {}],
    ['ssl=false', { mode: 'disable', key: 'ssl' }],
    ['ssl=maybe', {}],
    ['tls=&ssl=true', { mode: 'require', key: 'ssl' }],
    ['tls=maybe&ssl=yes', { mode: 'require', key: 'ssl' }],
    ['ssl=maybe&sslmode=disable', { mode: 'disable', key: 'sslmode' }],
    ['sslmode=disable&ssl=maybe', { mode: 'disable', key: 'sslmode' }],
    ['tls=true&sslmode=bogus', { mode: 'require', key: 'tls' }],
    ['ssl-mode-x=require', {}],
  ]
  for (const [text, expected] of cases) {
    assert.deepEqual(resolveSslModeQuery(params(text)), expected, text)
  }
  assert.equal(sslModeFromQuery(params('ssl-mode=DISABLED')), 'disable')
  assert.equal(sslModeFromQuery(params('ssl_mode=VERIFY_IDENTITY')), 'verify-full')
  assert.equal(sslModeFromQuery(params('ssl-mode=bogus')), undefined)
  assert.equal(sslModeFromQuery(params('')), undefined)
})

test('ssl：strict 模式对非法取值返回 error，不静默回落；空值仍继续看下一个参数', () => {
  const unsupportedError = key => `URL 的 ${key} 无法识别；支持 disable / preferred / required / verify-ca / verify-identity`
  const booleanError = (key, value) => `URL 的 ${key}=${value} 无法识别；请写成 true / false，或改用 ssl-mode`
  const cases = [
    ['sslmode=bogus', { key: 'sslmode', error: unsupportedError('sslmode=bogus') }],
    ['tls=maybe', { key: 'tls', error: booleanError('tls', 'maybe') }],
    ['ssl=maybe', { key: 'ssl', error: booleanError('ssl', 'maybe') }],
    ['ssl-mode=bogus&ssl_mode=require', { key: 'ssl-mode', error: unsupportedError('ssl-mode=bogus') }],
    // strict 下第一个不可识别取值直接报错，不回落到 tls。
    ['sslmode=bogus&tls=true', { key: 'sslmode', error: unsupportedError('sslmode=bogus') }],
    ['tls=maybe&ssl=true', { key: 'tls', error: booleanError('tls', 'maybe') }],
    // 合法与空值照常解析。
    ['sslmode=verify-ca', { mode: 'verify-full', key: 'sslmode' }],
    ['sslmode=&tls=true', { mode: 'require', key: 'tls' }],
    ['tls=&ssl=false', { mode: 'disable', key: 'ssl' }],
    ['tls=&ssl=', {}],
  ]
  for (const [text, expected] of cases) {
    assert.deepEqual(resolveSslModeQuery(params(text), { strict: true }), expected, text)
  }
  // 宽松模式：不可识别的 sslmode 与 tls 都忽略。
  assert.deepEqual(resolveSslModeQuery(params('sslmode=bogus&tls=true')), { mode: 'require', key: 'tls' })
  assert.deepEqual(resolveSslModeQuery(params('ssl=maybe')), {})
})

test('ssl：isTlsUnsupportedError 识别各类「不支持 TLS」文案，认证错误优先', () => {
  for (const message of [
    'The server does not support secure connection',
    'Server does not support SSL',
    'Server does not support TLS',
    'SSL is not enabled on the server',
    'server not configured for SSL',
    'server not configured for TLS',
    'No SSL support in this server',
    'SSL routines:ssl3_get_record:wrong version number',
    'unsupported protocol',
    'unknown protocol',
    'packet length too large',
  ]) {
    assert.equal(isTlsUnsupportedError(new Error(message)), true, message)
  }
  assert.equal(
    isTlsUnsupportedError(Object.assign(new Error('handshake failed'), {
      code: 'handshake_no_ssl_support',
    })),
    true,
    'HANDSHAKE_NO_SSL_SUPPORT 不区分大小写',
  )
  assert.equal(
    isTlsUnsupportedError(new Error('outer', {
      cause: { code: 'HANDSHAKE_NO_SSL_SUPPORT' },
    })),
    true,
    'cause 链上的 code 也算',
  )

  // 认证 / 授权类 code：即使文案里带「不支持 TLS」也不得回落。
  for (const code of [
    'NOAUTH',
    'WRONGPASS',
    'NOPERM',
    'ER_ACCESS_DENIED_ERROR',
    'ER_NOT_SUPPORTED_AUTH_MODE',
    '28P01',
    '28000',
    '1045',
    '13',
    '18',
  ]) {
    const error = new Error('The server does not support secure connection')
    error.code = code
    assert.equal(isTlsUnsupportedError(error), false, code)
  }
  for (const code of [13, 18]) {
    const error = new Error('does not support ssl')
    error.code = code
    assert.equal(isTlsUnsupportedError(error), false, `数字 code ${code}`)
  }
  for (const name of ['MongoAuthenticationError', 'MongoMissingCredentialsError', 'mongoauthenticationerror']) {
    const error = new Error('does not support ssl')
    error.name = name
    assert.equal(isTlsUnsupportedError(error), false, name)
  }
  for (const message of [
    'WRONGPASS invalid username-password pair but does not support ssl',
    'authentication failed: does not support ssl',
    'not authorized: does not support ssl',
    'access denied: does not support ssl',
    'invalid username-password: does not support ssl',
    'NOAUTH: does not support ssl',
  ]) {
    assert.equal(isTlsUnsupportedError(new Error(message)), false, message)
  }

  // 证书错误不能回落。
  for (const [message, code] of [
    ['self-signed certificate', 'DEPTH_ZERO_SELF_SIGNED_CERT'],
    ['certificate has expired', 'CERT_HAS_EXPIRED'],
    ['unable to verify the first certificate', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'],
  ]) {
    const error = Object.assign(new Error(message), { code })
    assert.equal(isTlsUnsupportedError(error), false, message)
  }
})

test('ssl：isTlsUnsupportedError 的 cause 链深度上限、errors 只取前 3 项与非对象输入', () => {
  const chain = messages => messages.reduceRight((next, message) => {
    const error = new Error(message)
    if (next !== undefined) error.cause = next
    return error
  }, undefined)

  // depth：根 0，cause 依次 1..；深度 3 仍检查，深度 4 不再进入。
  assert.equal(isTlsUnsupportedError(chain(['root', 'd1', 'd2', 'does not support ssl'])), true)
  assert.equal(isTlsUnsupportedError(chain(['root', 'd1', 'd2', 'd3', 'does not support ssl'])), false)

  // errors 数组只检查前 3 项。
  const fourth = new Error('outer')
  fourth.errors = [
    new Error('a'),
    new Error('b'),
    new Error('c'),
    new Error('does not support ssl'),
  ]
  assert.equal(isTlsUnsupportedError(fourth), false)
  const third = new Error('outer')
  third.errors = [
    new Error('a'),
    new Error('b'),
    new Error('does not support ssl'),
    new Error('d'),
  ]
  assert.equal(isTlsUnsupportedError(third), true)

  // 非数组 / 空数组 / 非对象输入不误判。
  const notArray = new Error('outer')
  notArray.errors = 'does not support ssl'
  assert.equal(isTlsUnsupportedError(notArray), false)
  const empty = new Error('outer')
  empty.errors = []
  assert.equal(isTlsUnsupportedError(empty), false)
  for (const value of [null, undefined, 'does not support ssl', 42, true]) {
    assert.equal(isTlsUnsupportedError(value), false, String(value))
  }
  assert.equal(isTlsUnsupportedError({ message: 123 }), false)
  assert.equal(isTlsUnsupportedError({ message: 'does not support ssl' }), true)
  assert.equal(isTlsUnsupportedError({ cause: null, message: 'boom' }), false)
})

// ===========================================================================
// drivers/errors.ts
// ===========================================================================

test('errors：wrapDriverError 的 Redis ReplyError 前缀、前导空白与非匹配前缀', () => {
  const cases = [
    ['READONLY You can not write against a read only replica.', 'WRITES_DISABLED', 'Redis 当前是只读副本，不能写入。'],
    ['  readonly you can not write', 'WRITES_DISABLED', 'Redis 当前是只读副本，不能写入。'],
    ['LOADING Redis is loading the dataset in memory', 'BUSY', 'Redis 正在加载数据，稍后重试。'],
    ['  Loading Redis is loading the dataset in memory', 'BUSY', 'Redis 正在加载数据，稍后重试。'],
    ['NOAUTH Authentication required.', 'AUTH_FAILED', 'Redis 认证失败：检查用户名与密码。'],
    ['NOPERM this user has no permissions to run the command', 'AUTH_FAILED', 'Redis 认证失败：检查用户名与密码。'],
    ['WRONGPASS invalid username-password pair or user is disabled.', 'AUTH_FAILED', 'Redis 认证失败：检查用户名与密码。'],
    ['MISCONF Errors writing to the AOF file: No space left on device', 'WRITES_DISABLED', 'Redis 写入被服务端配置禁止：检查持久化 / 主从配置。'],
  ]
  for (const [message, code, hint] of cases) {
    // 不设 name='ReplyError'，仅靠消息前缀也要命中。
    const wrapped = wrapDriverError(new Error(message))
    assert.equal(wrapped.code, code, message)
    assert.equal(wrapped.message, hint, message)
    assert.equal(wrapped.detail, message, message)
  }

  // name=ReplyError 但前缀不命中：走通用兜底。
  const named = wrapDriverError(Object.assign(new Error('ERR unknown command'), { name: 'ReplyError' }))
  assert.equal(named.code, 'QUERY_FAILED')
  assert.equal(named.message, '数据库操作失败：ERR unknown command')
  assert.equal(named.detail, 'ERR unknown command')

  // 非 Error 但形状像 ReplyError 的对象也能按前缀分类。
  const shape = wrapDriverError({ name: 'ReplyError', message: 'LOADING Redis is loading' })
  assert.equal(shape.code, 'BUSY')
  assert.equal(shape.detail, 'LOADING Redis is loading')

  // 前缀只是形似（READONLYX / MISCONFX / 空前缀）：不命中，走兜底。
  for (const message of ['READONLYX nope', 'MISCONFX nope', '--- bad', 'ERR bad']) {
    const wrapped = wrapDriverError(new Error(message))
    assert.equal(wrapped.code, 'QUERY_FAILED', message)
    assert.equal(wrapped.message, `数据库操作失败：${message}`, message)
    assert.equal(wrapped.detail, message, message)
  }
  // NOAUTHX 不是 NOAUTH 前缀，但消息里的 noauth 关键词仍由通用映射识别为认证失败。
  const noauthx = wrapDriverError(new Error('NOAUTHX nope'))
  assert.equal(noauthx.code, 'AUTH_FAILED')
  assert.equal(noauthx.message, 'Redis 需要认证：填写密码或 ACL 用户名。')
})

test('errors：MaxRetriesPerRequestError、断连文案、TimeoutError 与 ABORT_ERR 的映射', () => {
  const retries = wrapDriverError(Object.assign(new Error(''), { name: 'MaxRetriesPerRequestError' }))
  assert.equal(retries.code, 'CONNECTION_FAILED')
  assert.equal(retries.message, 'Redis 连接已断开且重试耗尽：检查网络与服务状态。')
  assert.equal(retries.detail, '')

  for (const message of [
    'Connection is closed',
    'CONNECTION IS CLOSED',
    "Stream isn't writeable and enableOfflineQueue options is false",
    'Connection terminated',
    'Connection terminated unexpectedly',
  ]) {
    const wrapped = wrapDriverError(new Error(message))
    assert.equal(wrapped.code, 'CONNECTION_FAILED', message)
    assert.equal(wrapped.message, '数据库连接已断开：请重试；持续出现时检查网络与服务器。', message)
    assert.equal(wrapped.detail, message, message)
  }

  const timeoutError = Object.assign(new Error('socket timeout'), { name: 'TimeoutError' })
  const wrappedTimeout = wrapDriverError(timeoutError)
  assert.equal(wrappedTimeout.code, 'TIMEOUT')
  assert.equal(wrappedTimeout.message, '操作超时：检查网络与服务器负载。')
  assert.equal(wrappedTimeout.detail, 'socket timeout')

  // ABORT_ERR + timeout 才是超时；不带 timeout 的 ABORT_ERR 走兜底。
  const abortedTimeout = Object.assign(new Error('Operation TIMEOUT'), { code: 'ABORT_ERR' })
  const wrappedAbort = wrapDriverError(abortedTimeout)
  assert.equal(wrappedAbort.code, 'TIMEOUT')
  assert.equal(wrappedAbort.message, '操作超时：检查网络与服务器负载。')
  const abortedOnly = Object.assign(new Error('operation aborted'), { code: 'ABORT_ERR' })
  assert.equal(wrapDriverError(abortedOnly).code, 'QUERY_FAILED')
  assert.equal(wrapDriverError(abortedOnly).message, '数据库操作失败：operation aborted')

  // 协议序列超时 / 查询不活动超时。
  const sequence = wrapDriverError(Object.assign(new Error('sequence'), { code: 'PROTOCOL_SEQUENCE_TIMEOUT' }))
  assert.equal(sequence.code, 'TIMEOUT')
  assert.equal(sequence.message, '查询超时：检查慢查询、锁等待与网络。')
  const inactivity = wrapDriverError(new Error('query inactivity timeout'))
  assert.equal(inactivity.code, 'TIMEOUT')
  assert.equal(inactivity.message, '查询超时：检查慢查询、锁等待与网络。')

  // 通用网络错误。
  const refused = wrapDriverError(Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6379'), {
    code: 'ECONNREFUSED',
  }))
  assert.equal(refused.code, 'CONNECTION_FAILED')
  assert.equal(refused.message, '目标端口没有服务在监听：确认数据库已启动、主机与端口填写正确。')
  const dns = wrapDriverError(Object.assign(new Error('getaddrinfo ENOTFOUND db'), { code: 'ENOTFOUND' }))
  assert.equal(dns.code, 'CONNECTION_FAILED')
  assert.match(dns.message, /主机名解析失败/)

  const unknown = wrapDriverError(new Error('something odd'))
  assert.equal(unknown.code, 'QUERY_FAILED')
  assert.equal(unknown.message, '数据库操作失败：something odd')
  assert.equal(unknown.detail, 'something odd')
})

test('errors：不支持 TLS 文案、证书错误、非 Error 值与已是 DbError 的处理', () => {
  for (const message of [
    'Server does not support SSL connections',
    'The server does not support secure connection',
  ]) {
    const wrapped = wrapDriverError(new Error(message))
    assert.equal(wrapped.code, 'CONNECTION_FAILED', message)
    assert.equal(wrapped.message, '服务器不支持 TLS：把 SSL 模式改为 prefer 或 disable。', message)
    assert.equal(wrapped.detail, message, message)
  }

  for (const error of [
    Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
    Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' }),
  ]) {
    const wrapped = wrapDriverError(error)
    assert.equal(wrapped.code, 'CONNECTION_FAILED', error.message)
    assert.equal(wrapped.message, 'TLS 证书校验失败：调整 SSL 模式，或使用可信任的证书。', error.message)
    assert.equal(wrapped.detail, error.message, error.message)
  }

  // 非 Error 值统一兜底，detail 为字符串化后的原文。
  for (const [value, text] of [
    [null, 'null'],
    [undefined, 'undefined'],
    [42, '42'],
    ['plain text failure', 'plain text failure'],
  ]) {
    const wrapped = wrapDriverError(value)
    assert.equal(wrapped instanceof DbError, true)
    assert.equal(wrapped.code, 'QUERY_FAILED', text)
    assert.equal(wrapped.message, `数据库操作失败：${text}`, text)
    assert.equal(wrapped.detail, text, text)
  }

  // 非 Error 对象带 message / code 时仍能分类（detail 来自对象上的 message）。
  const readonlyShape = wrapDriverError({ message: 'READONLY You can not write' })
  assert.equal(readonlyShape.code, 'WRITES_DISABLED')
  assert.equal(readonlyShape.message, 'Redis 当前是只读副本，不能写入。')
  assert.equal(readonlyShape.detail, 'READONLY You can not write')
  const noauthShape = wrapDriverError({ code: 'NOAUTH', message: 'whatever' })
  assert.equal(noauthShape.code, 'AUTH_FAILED')
  assert.equal(noauthShape.message, 'Redis 需要认证：填写密码或 ACL 用户名。')

  // 已经是 DbError：原样返回（同一个对象）。
  const original = new DbError('CANCELLED', '操作已取消')
  assert.equal(wrapDriverError(original), original)
})
