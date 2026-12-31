import test from 'node:test'
import assert from 'node:assert/strict'
import { HostMonitor } from '../src/host/monitor.js'
import { deferred, delay } from './helpers.mjs'

const HOSTS = [
  { id: 'node1', name: '乌班图一', host: 'ubuntu1', address: '192.168.2.101', user: 'lgzzz', port: 22 },
  { id: 'node2', name: '乌班图二', host: 'ubuntu2', address: '192.168.2.102', user: 'lgzzz', port: 22 },
]

function makeMetrics(hostname, overrides = {}) {
  return {
    hostname,
    os: 'Ubuntu 24.04.5 LTS',
    kernel: '6.8.0-139-generic',
    uptimeSec: 321,
    cpu: { usagePercent: 12.5, cores: 8, load1: 0.1, load5: 0.2, load15: 0.3, model: 'Test CPU' },
    memory: {
      totalBytes: 1000,
      usedBytes: 400,
      availableBytes: 600,
      usagePercent: 40,
      swapTotalBytes: 200,
      swapUsedBytes: 50,
      swapUsagePercent: 25,
    },
    disks: [{ mount: '/', device: '/dev/sda1', fsType: 'ext4', totalBytes: 100, usedBytes: 50, availableBytes: 50, usagePercent: 50 }],
    temperatures: [{ chip: 'k10temp', label: 'Tctl', kind: 'cpu', celsius: 40 }],
    ...overrides,
  }
}

function success(host, options = {}) {
  return {
    ok: true,
    latencyMs: options.latencyMs ?? 15,
    metrics: makeMetrics('host-' + host.id, options.metrics ?? {}),
  }
}

/** 按主机调用顺序执行回调的假探测器。 */
function scriptedProber(script) {
  let callCount = 0
  const signals = []
  const hostsSeen = []
  let abortAllCount = 0
  return {
    probe(host, options = {}) {
      signals.push(options.signal)
      hostsSeen.push(host.id)
      return Promise.resolve(script(callCount, host, options))
    },
    abortAll() {
      abortAllCount += 1
    },
    get calls() {
      return callCount
    },
    set calls(value) {
      callCount = value
    },
    signals,
    hostsSeen,
    get abortAllCount() {
      return abortAllCount
    },
  }
}

test('初始状态：online=null，指标为空，refreshedAt=null', () => {
  let calls = 0
  const prober = {
    probe() {
      calls += 1
      return Promise.resolve({ ok: false, error: '不应被调用' })
    },
  }
  const monitor = new HostMonitor({ hosts: HOSTS, intervalMs: 5000, timeoutMs: 6000, prober, now: () => 12345 })
  const snapshot = monitor.snapshot()
  assert.deepEqual(snapshot, {
    ok: true,
    generatedAt: 12345,
    refreshedAt: null,
    intervalMs: 5000,
    hosts: HOSTS.map(host => ({
      id: host.id,
      name: host.name,
      host: host.host,
      address: host.address,
      online: null,
      checkedAt: null,
      sampledAt: null,
      latencyMs: null,
      error: null,
      hostname: null,
      os: null,
      kernel: null,
      uptimeSec: null,
      cpu: null,
      memory: null,
      disks: [],
      temperatures: [],
    })),
  })
  assert.equal(calls, 0)
  assert.equal(monitor.timer, null)
  assert.equal(monitor.refreshedAt, null)
  monitor.dispose()
})

test('start() 立即轮询：成功后写入指标、延迟与时间戳', async () => {
  let nowMs = 5000
  const prober = scriptedProber((index, host) => {
    prober.calls += 1
    return success(host, { latencyMs: 42 })
  })
  prober.calls = 0
  const monitor = new HostMonitor({ hosts: HOSTS, intervalMs: 5000, timeoutMs: 6000, prober, now: () => nowMs })
  const first = await monitor.start()
  assert.equal(prober.calls, 2)
  assert.equal(first.refreshedAt, 5000)
  assert.equal(first.generatedAt, 5000)
  assert.equal(first.hosts.length, 2)
  for (const host of first.hosts) {
    assert.equal(host.online, true)
    assert.equal(host.checkedAt, 5000)
    assert.equal(host.sampledAt, 5000)
    assert.equal(host.latencyMs, 42)
    assert.equal(host.error, null)
    assert.equal(host.hostname, 'host-' + host.id)
    assert.equal(host.os, 'Ubuntu 24.04.5 LTS')
    assert.equal(host.kernel, '6.8.0-139-generic')
    assert.equal(host.uptimeSec, 321)
    assert.deepEqual(host.cpu, { usagePercent: 12.5, cores: 8, load1: 0.1, load5: 0.2, load15: 0.3, model: 'Test CPU' })
    assert.equal(host.memory.usagePercent, 40)
    assert.equal(host.disks[0].mount, '/')
    assert.equal(host.temperatures[0].chip, 'k10temp')
  }
  nowMs = 6000
  const later = monitor.snapshot()
  assert.equal(later.generatedAt, 6000)
  assert.equal(later.refreshedAt, 5000)
  assert.equal(later.hosts[0].checkedAt, 5000)
  assert.notEqual(monitor.timer, null)
  monitor.dispose()
  assert.equal(monitor.timer, null)
})

test('失败只影响该台：保留 sampledAt，checkedAt 更新，指标置空；再次成功恢复', async () => {
  let nowMs = 1000
  const script = [
    () => success(HOSTS[0], { latencyMs: 11 }),
    () => success(HOSTS[1], { latencyMs: 22 }),
    () => ({ ok: false, error: '连接超时' }),
    () => success(HOSTS[1], { latencyMs: 33 }),
    () => success(HOSTS[0], { latencyMs: 44 }),
    () => ({ ok: false, error: 'SSH 认证失败' }),
  ]
  let index = 0
  const prober = {
    probe() {
      const step = script[index]
      index += 1
      return Promise.resolve(step())
    },
  }
  const monitor = new HostMonitor({ hosts: HOSTS, intervalMs: 5000, prober, now: () => nowMs })
  assert.equal(monitor.timer, null)

  const first = await monitor.refresh()
  assert.equal(monitor.timer, null, '未 start 时 refresh 不启动定时器')
  assert.equal(first.hosts[0].online, true)
  assert.equal(first.hosts[0].sampledAt, 1000)
  assert.equal(first.hosts[0].latencyMs, 11)
  assert.equal(first.hosts[1].online, true)
  assert.equal(first.hosts[1].sampledAt, 1000)
  assert.equal(first.refreshedAt, 1000)

  nowMs = 2000
  const second = await monitor.refresh()
  const failed = second.hosts[0]
  assert.equal(failed.online, false)
  assert.equal(failed.checkedAt, 2000)
  assert.equal(failed.sampledAt, 1000, '失败时保留最后一次成功时间')
  assert.equal(failed.latencyMs, null)
  assert.equal(failed.error, '连接超时')
  assert.equal(failed.hostname, null)
  assert.equal(failed.os, null)
  assert.equal(failed.kernel, null)
  assert.equal(failed.uptimeSec, null)
  assert.equal(failed.cpu, null)
  assert.equal(failed.memory, null)
  assert.deepEqual(failed.disks, [])
  assert.deepEqual(failed.temperatures, [])
  assert.equal(second.hosts[1].online, true)
  assert.equal(second.hosts[1].sampledAt, 2000)
  assert.equal(second.hosts[1].latencyMs, 33)
  assert.equal(second.refreshedAt, 2000)

  nowMs = 3000
  const third = await monitor.refresh()
  const recovered = third.hosts[0]
  assert.equal(recovered.online, true)
  assert.equal(recovered.checkedAt, 3000)
  assert.equal(recovered.sampledAt, 3000)
  assert.equal(recovered.latencyMs, 44)
  assert.equal(recovered.error, null)
  assert.equal(recovered.hostname, 'host-node1')
  const host2Failed = third.hosts[1]
  assert.equal(host2Failed.online, false)
  assert.equal(host2Failed.error, 'SSH 认证失败')
  assert.equal(host2Failed.sampledAt, 2000)
  assert.equal(host2Failed.checkedAt, 3000)
  assert.equal(host2Failed.latencyMs, null)
  monitor.dispose()
})

test('首次失败：sampledAt 仍为 null，online=false，error 为原因', async () => {
  const monitor = new HostMonitor({
    hosts: [HOSTS[0]],
    intervalMs: 5000,
    prober: { probe: () => Promise.resolve({ ok: false, error: '连接被拒绝' }) },
    now: () => 777,
  })
  const snap = await monitor.refresh()
  const host = snap.hosts[0]
  assert.equal(host.online, false)
  assert.equal(host.checkedAt, 777)
  assert.equal(host.sampledAt, null)
  assert.equal(host.latencyMs, null)
  assert.equal(host.error, '连接被拒绝')
  assert.deepEqual(host.disks, [])
  assert.deepEqual(host.temperatures, [])
  assert.equal(snap.refreshedAt, 777)
  monitor.dispose()
})

test('探测抛异常或结果缺字段：归为采集失败并记录日志，不拖累其他主机', async () => {
  const logs = []
  let index = 0
  const prober = {
    probe(host) {
      index += 1
      if (index === 1) return Promise.reject(new Error('boom secret'))
      if (index === 2) return Promise.resolve({ ok: true })
      return Promise.resolve({ ok: true, latencyMs: 9, metrics: makeMetrics('ok-host') })
    },
  }
  const monitor = new HostMonitor({
    hosts: HOSTS,
    intervalMs: 5000,
    prober,
    now: () => 100,
    logger: { warn: message => logs.push(message) },
  })
  const snap = await monitor.refresh()
  assert.equal(snap.hosts[0].online, false)
  assert.equal(snap.hosts[0].error, '采集失败')
  assert.equal(snap.hosts[1].online, false)
  assert.equal(snap.hosts[1].error, '采集失败')
  assert.ok(logs.length >= 1)
  assert.ok(logs.some(message => message.includes('node1')))
  monitor.dispose()
})

test('refresh 幂等复用：在跑轮询时多次 refresh/start 复用同一个 Promise，不重复探测', async () => {
  const gate = deferred()
  let probes = 0
  const prober = {
    probe(host) {
      probes += 1
      return gate.promise.then(() => success(host, { latencyMs: 7 }))
    },
  }
  const monitor = new HostMonitor({ hosts: HOSTS, intervalMs: 5000, prober, now: () => 999 })
  const first = monitor.start()
  const second = monitor.refresh()
  const third = monitor.refresh()
  assert.equal(first, second)
  assert.equal(second, third)
  assert.equal(probes, 2, '两台主机各只探测一次')
  // 首次轮询尚未完成：状态仍为 online=null
  assert.equal(monitor.snapshot().hosts[0].online, null)
  assert.equal(monitor.snapshot().refreshedAt, null)
  gate.resolve()
  const [a, b, c] = await Promise.all([first, second, third])
  assert.deepEqual(a, b)
  assert.deepEqual(b, c)
  assert.equal(a.hosts[0].online, true)
  assert.equal(a.hosts[0].latencyMs, 7)
  assert.equal(probes, 2)
  monitor.dispose()
})

test('轮询不重叠且按 intervalMs 调度；dispose 后不再探测', async () => {
  const intervalMs = 15
  let active = 0
  let maxConcurrent = 0
  let rounds = 0
  let probes = 0
  const prober = {
    probe(host) {
      probes += 1
      active += 1
      maxConcurrent = Math.max(maxConcurrent, active)
      return delay(4).then(() => {
        active -= 1
        return success(host)
      })
    },
  }
  const monitor = new HostMonitor({ hosts: [HOSTS[0]], intervalMs, prober, now: () => 1 })
  const firstRound = monitor.start()
  await firstRound
  rounds += 1
  assert.notEqual(monitor.timer, null)
  await delay(65)
  const probesBeforeDispose = probes
  assert.ok(probesBeforeDispose >= 3, '应至少完成 3 轮，实际探测 ' + probesBeforeDispose + ' 次')
  assert.equal(maxConcurrent, 1, '同一时刻不得重叠轮询')
  assert.equal(active, 0)
  monitor.dispose()
  assert.equal(monitor.timer, null)
  await delay(50)
  assert.equal(probes, probesBeforeDispose, 'dispose 后不应再触发探测')
})

test('定时器触发的轮询进行中时，refresh 复用该轮', async () => {
  const gates = []
  let probes = 0
  const prober = {
    probe(host) {
      probes += 1
      const gate = deferred()
      gates.push(gate)
      return gate.promise.then(() => success(host, { latencyMs: 5 }))
    },
  }
  const monitor = new HostMonitor({ hosts: [HOSTS[0]], intervalMs: 20, prober, now: () => 50 })
  const firstRound = monitor.start()
  gates[0].resolve()
  await firstRound
  assert.equal(probes, 1)
  // 等待定时器启动第二轮。
  for (let attempt = 0; attempt < 50 && probes < 2; attempt += 1) await delay(2)
  assert.equal(probes, 2, '定时器应启动第二轮')
  assert.equal(monitor.roundPromise !== null, true)
  const refreshPromise = monitor.refresh()
  assert.equal(refreshPromise, monitor.roundPromise)
  assert.equal(probes, 2, 'refresh 复用进行中的轮询，不应新增探测')
  gates[1].resolve()
  const snap = await refreshPromise
  assert.equal(snap.hosts[0].online, true)
  assert.equal(probes, 2)
  monitor.dispose()
})

test('dispose：清理定时器、中止在跑探测并调用 abortAll；refresh/start 拒绝', async () => {
  const gate = deferred()
  const signals = []
  let abortAllCount = 0
  let probes = 0
  const prober = {
    probe(host, { signal } = {}) {
      probes += 1
      signals.push(signal)
      return gate.promise.then(() => ({ ok: false, error: '采集已取消' }))
    },
    abortAll() {
      abortAllCount += 1
    },
  }
  const monitor = new HostMonitor({ hosts: [HOSTS[0]], intervalMs: 10, prober, now: () => 1 })
  const round = monitor.start()
  assert.equal(probes, 1)
  assert.equal(signals[0].aborted, false)
  monitor.dispose()
  assert.equal(signals[0].aborted, true)
  assert.equal(monitor.timer, null)
  assert.equal(abortAllCount, 1)
  monitor.dispose()
  assert.equal(abortAllCount, 1, 'dispose 可重复调用且只清理一次')
  gate.resolve()
  const snap = await round
  // 已被销毁的探测结果不再写入状态。
  assert.equal(snap.hosts[0].online, null)
  assert.equal(snap.hosts[0].checkedAt, null)
  assert.equal(monitor.snapshot().hosts[0].online, null)
  await assert.rejects(() => monitor.refresh(), /主机监控已停止/)
  assert.throws(() => monitor.start(), /主机监控已停止/)
  await delay(20)
  assert.equal(probes, 1)
})

test('snapshot 返回深拷贝：外部修改不影响内部状态', async () => {
  const prober = { probe: host => Promise.resolve(success(host)) }
  const monitor = new HostMonitor({ hosts: [HOSTS[0]], intervalMs: 5000, prober, now: () => 1 })
  await monitor.refresh()
  const snap = monitor.snapshot()
  snap.hosts[0].online = false
  snap.hosts[0].cpu.cores = 999
  snap.hosts[0].disks[0].mount = '/hacked'
  snap.hosts[0].temperatures.push({ chip: 'x', label: 'y', kind: 'other', celsius: 1 })
  snap.hosts.push({ id: 'fake' })
  const fresh = monitor.snapshot()
  assert.equal(fresh.hosts.length, 1)
  assert.equal(fresh.hosts[0].online, true)
  assert.equal(fresh.hosts[0].cpu.cores, 8)
  assert.equal(fresh.hosts[0].disks[0].mount, '/')
  assert.equal(fresh.hosts[0].temperatures.length, 1)
  monitor.dispose()
})
