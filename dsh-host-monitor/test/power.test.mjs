import test from 'node:test'
import assert from 'node:assert/strict'
import { createPowerController, PowerError, POWER_ACTIONS } from '../src/host/power.js'
import { createSshProber } from '../src/host/ssh-prober.js'
import { createFakeSpawn, deferred, delay } from './helpers.mjs'

const HOSTS = [
  { id: 'node1', name: '乌班图一', mac: '0C:47:A9:61:03:04' },
  { id: 'custom', name: '自定义主机', mac: null },
]

function createHarness(overrides = {}) {
  const calls = { wake: [], shutdown: [] }
  const logs = []
  const wakeSender = {
    async wake(mac) {
      calls.wake.push(mac)
      if (overrides.wakeError) throw overrides.wakeError
      return { bytes: 102 }
    },
  }
  const shutdown = overrides.shutdown ?? (async (host, options) => {
    calls.shutdown.push({ hostId: host.id, signal: options.signal })
    return { ok: true, latencyMs: 12 }
  })
  const controller = createPowerController({
    hosts: HOSTS,
    wakeSender,
    shutdown,
    now: () => 123456,
    logger: { warn: message => logs.push(message) },
  })
  return { controller, calls, logs }
}

test('POWER_ACTIONS 只包含 wake 与 shutdown', () => {
  assert.deepEqual([...POWER_ACTIONS], ['wake', 'shutdown'])
})

test('wake 成功：调用 sender 发送目标 MAC 并返回响应形状', async () => {
  const { controller, calls } = createHarness()
  const result = await controller.power('node1', 'wake')
  assert.deepEqual(result, {
    ok: true,
    hostId: 'node1',
    action: 'wake',
    message: '已向 乌班图一 发送网络唤醒包',
    requestedAt: 123456,
  })
  assert.deepEqual(calls.wake, ['0C:47:A9:61:03:04'])
  assert.equal(calls.shutdown.length, 0)
  controller.dispose()
})

test('wake：hostId 去空白后匹配，响应返回配置里的规范 hostId', async () => {
  const { controller, calls } = createHarness()
  const result = await controller.power('  node1  ', 'wake')
  assert.equal(result.hostId, 'node1')
  assert.deepEqual(calls.wake, ['0C:47:A9:61:03:04'])
  controller.dispose()
})

test('wake：未知主机 404 HOST_NOT_FOUND；未配 MAC 400 WAKE_UNAVAILABLE', async () => {
  const { controller, calls } = createHarness()
  await assert.rejects(() => controller.power('nope', 'wake'), (error) => {
    assert.ok(error instanceof PowerError)
    assert.equal(error.status, 404)
    assert.equal(error.code, 'HOST_NOT_FOUND')
    return true
  })
  await assert.rejects(() => controller.power('custom', 'wake'), (error) => {
    assert.ok(error instanceof PowerError)
    assert.equal(error.status, 400)
    assert.equal(error.code, 'WAKE_UNAVAILABLE')
    assert.match(error.message, /MAC/)
    return true
  })
  assert.equal(calls.wake.length, 0)
  controller.dispose()
})

test('非法 hostId 与 action：400 INVALID_REQUEST（action 校验先于主机查找）', async () => {
  const { controller, calls } = createHarness()
  for (const [hostId, action] of [
    ['', 'wake'],
    ['   ', 'wake'],
    [null, 'wake'],
    [123, 'wake'],
    ['node1', 'reboot'],
    ['node1', 'WAKE'],
    ['node1', ''],
    ['node1', undefined],
    ['unknown-host', 'bogus'],
  ]) {
    await assert.rejects(() => controller.power(hostId, action), (error) => {
      assert.ok(error instanceof PowerError)
      assert.equal(error.status, 400)
      assert.equal(error.code, 'INVALID_REQUEST')
      return true
    })
  }
  assert.equal(calls.wake.length, 0)
  assert.equal(calls.shutdown.length, 0)
  controller.dispose()
})

test('wake 失败：502 WAKE_FAILED；超时给超时文案；记录日志', async () => {
  for (const [wakeError, expected] of [
    [new Error('WoL 发送失败'), '发送网络唤醒包失败'],
    [new Error('WoL 发送超时'), '发送网络唤醒包超时'],
    [new Error('internal detail'), '发送网络唤醒包失败'],
  ]) {
    const { controller, logs } = createHarness({ wakeError })
    await assert.rejects(() => controller.power('node1', 'wake'), (error) => {
      assert.ok(error instanceof PowerError)
      assert.equal(error.status, 502)
      assert.equal(error.code, 'WAKE_FAILED')
      assert.equal(error.message, expected)
      return true
    })
    assert.ok(logs.some(message => message.includes('node1')))
    controller.dispose()
  }
})

test('shutdown 成功：调用执行器并返回响应；不等待离线', async () => {
  const { controller, calls } = createHarness()
  const result = await controller.power('node1', 'shutdown')
  assert.deepEqual(result, {
    ok: true,
    hostId: 'node1',
    action: 'shutdown',
    message: '已向 乌班图一 发送关机指令',
    requestedAt: 123456,
  })
  assert.equal(calls.shutdown.length, 1)
  assert.equal(calls.shutdown[0].hostId, 'node1')
  assert.ok(calls.shutdown[0].signal instanceof AbortSignal)
  assert.equal(calls.shutdown[0].signal.aborted, false)
  controller.dispose()
})

test('shutdown 不要求主机曾在线/在线状态', async () => {
  const { controller, calls } = createHarness()
  // 自定义主机 mac=null 也能关机
  await controller.power('custom', 'shutdown')
  assert.equal(calls.shutdown[0].hostId, 'custom')
  controller.dispose()
})

test('shutdown 失败：502 SHUTDOWN_FAILED，映射后的可读原因透传，stderr 原文不外泄', async () => {
  const cases = [
    [async () => ({ ok: false, error: '免密 sudo 不可用' }), '免密 sudo 不可用'],
    [async () => ({ ok: false, error: 'SSH 认证失败' }), 'SSH 认证失败'],
    [async () => ({ ok: false, error: '连接超时' }), '连接超时'],
    [async () => ({ ok: false }), 'SSH 关机失败'],
    [async () => { throw new Error('stderr raw secret /etc/shadow') }, 'SSH 关机失败'],
  ]
  for (const [shutdown, expected] of cases) {
    const { controller, logs } = createHarness({ shutdown })
    await assert.rejects(() => controller.power('node1', 'shutdown'), (error) => {
      assert.ok(error instanceof PowerError)
      assert.equal(error.status, 502)
      assert.equal(error.code, 'SHUTDOWN_FAILED')
      assert.equal(error.message, expected)
      assert.ok(!error.message.includes('secret'))
      return true
    })
    assert.ok(logs.some(message => message.includes('node1')))
    controller.dispose()
  }
})

test('dispose：中止在途关机（AbortSignal），之后拒绝新操作；可重复调用', async () => {
  const gate = deferred()
  let capturedSignal = null
  let abortedAtAbort = null
  const shutdown = (host, options) => {
    capturedSignal = options.signal
    options.signal.addEventListener('abort', () => {
      abortedAtAbort = options.signal.aborted
    })
    return gate.promise
  }
  const { controller } = createHarness({ shutdown })
  const pending = controller.power('node1', 'shutdown')
  await delay(1)
  assert.equal(capturedSignal.aborted, false)
  controller.dispose()
  assert.equal(capturedSignal.aborted, true)
  assert.equal(abortedAtAbort, true)
  assert.equal(controller.disposed, true)
  controller.dispose()
  gate.resolve({ ok: false, error: '关机操作已取消' })
  await assert.rejects(() => pending, (error) => {
    assert.ok(error instanceof PowerError)
    assert.equal(error.code, 'SHUTDOWN_FAILED')
    assert.equal(error.message, '关机操作已取消')
    return true
  })
  await assert.rejects(() => controller.power('node1', 'wake'), /电源控制已停止/)
})

test('dispose 取消在途关机：真实 SSH prober 信号链路 kill 子进程并映射为 SHUTDOWN_FAILED', async () => {
  const spawn = createFakeSpawn(() => {})
  const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 1000 })
  const controller = createPowerController({
    hosts: [{ id: 'node1', name: '乌班图一', mac: '0C:47:A9:61:03:04', address: '192.168.2.101', user: 'lgzzz', port: 22 }],
    wakeSender: { wake: async () => ({ bytes: 102 }) },
    shutdown: (host, options) => prober.shutdown(host, options),
    now: () => 1,
  })
  const pending = controller.power('node1', 'shutdown')
  await delay(1)
  assert.equal(prober.activeCount, 1)
  const call = spawn.calls[0]
  assert.deepEqual(call.args.slice(-5), ['sudo', '-n', 'shutdown', '-h', 'now'])
  controller.dispose()
  await assert.rejects(() => pending, (error) => {
    assert.ok(error instanceof PowerError)
    assert.equal(error.status, 502)
    assert.equal(error.code, 'SHUTDOWN_FAILED')
    assert.equal(error.message, '关机操作已取消')
    return true
  })
  assert.deepEqual(call.child.kills, ['SIGKILL'])
  assert.equal(prober.activeCount, 0)
})
