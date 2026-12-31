import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildShutdownArgs,
  buildSshArgs,
  createSshProber,
  describeShutdownFailure,
  describeSshFailure,
  SHUTDOWN_COMMAND_ARGS,
} from '../src/host/ssh-prober.js'
import { PROBE_SCRIPT } from '../src/host/probe-script.js'
import { buildProbeOutput, createFakeSpawn, delay } from './helpers.mjs'

const HOST = { id: 'node1', name: '乌班图一', host: 'ubuntu1', address: '192.168.2.101', user: 'lgzzz', port: 22 }

test('buildSshArgs：BatchMode / ConnectTimeout / accept-new / 参数数组', () => {
  const args = buildSshArgs(HOST, { timeoutMs: 6000 })
  assert.ok(Array.isArray(args))
  assert.equal(args[0], '-T')
  const pairs = []
  for (let index = 0; index < args.length - 1; index += 1) {
    if (args[index] === '-o') pairs.push(args[index + 1])
  }
  assert.ok(pairs.includes('BatchMode=yes'))
  assert.ok(pairs.includes('ConnectTimeout=6'))
  assert.ok(pairs.includes('StrictHostKeyChecking=accept-new'))
  assert.ok(pairs.includes('LogLevel=ERROR'))
  assert.equal(args[args.indexOf('-p') + 1], '22')
  assert.equal(args[args.indexOf('-l') + 1], 'lgzzz')
  const destination = args[args.indexOf('192.168.2.101')]
  assert.equal(destination, '192.168.2.101')
  assert.deepEqual(args.slice(-3), ['192.168.2.101', 'sh', '-s'])
  assert.ok(args.every(arg => typeof arg === 'string' && arg.includes(';') === false && !arg.includes('&&')))
})

test('buildSshArgs：ConnectTimeout 向上取整且不小于 1，支持自定义端口与用户', () => {
  const fast = buildSshArgs({ ...HOST, user: 'admin', port: 2222 }, { timeoutMs: 1 })
  assert.ok(fast.includes('ConnectTimeout=1'))
  assert.equal(fast[fast.indexOf('-p') + 1], '2222')
  assert.equal(fast[fast.indexOf('-l') + 1], 'admin')
  const high = buildSshArgs(HOST, { timeoutMs: 1500 })
  assert.ok(high.includes('ConnectTimeout=2'))
  const max = buildSshArgs(HOST, { timeoutMs: 30000 })
  assert.ok(max.includes('ConnectTimeout=30'))
})

test('describeSshFailure：各类 ssh 失败归类为简短可读原因', () => {
  assert.equal(describeSshFailure(255, null, 'ssh: connect to host 192.168.2.101 port 22: Connection timed out'), '连接超时')
  assert.equal(describeSshFailure(255, null, 'ssh: connect to host 192.168.2.101 port 22: Connection refused'), '连接被拒绝')
  assert.equal(describeSshFailure(255, null, 'ssh: connect to host x port 22: No route to host'), '网络不可达')
  assert.equal(describeSshFailure(255, null, 'ssh: Could not resolve hostname foo: Name or service not known'), '无法解析主机名')
  assert.equal(describeSshFailure(255, null, 'lgzzz@192.168.2.101: Permission denied (publickey,password).'), 'SSH 认证失败')
  assert.equal(describeSshFailure(255, null, 'Host key verification failed.'), '主机密钥校验失败')
  assert.equal(describeSshFailure(255, null, 'Connection closed by 192.168.2.101 port 22'), '连接中断')
  assert.equal(describeSshFailure(255, null, 'something unexpected'), 'SSH 连接失败（退出码 255）')
  assert.equal(describeSshFailure(127, null, ''), '远端采集命令不可用')
  assert.equal(describeSshFailure(null, 'SIGTERM', ''), '采集连接中断')
})

test('SSH 探测成功：一次 spawn、参数数组、脚本走 stdin、解析指标与延迟', async () => {
  const spawn = createFakeSpawn((child) => {
    queueMicrotask(() => {
      child.sendStderr('Warning: something harmless')
      child.sendStdout(buildProbeOutput())
      child.close(0)
    })
  })
  let tick = 0
  const now = () => (tick++ === 0 ? 1000 : 1123)
  const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 6000, now })
  const result = await prober.probe(HOST)
  assert.equal(result.ok, true)
  assert.equal(result.latencyMs, 123)
  assert.equal(result.metrics.hostname, 'testhost')
  assert.equal(result.metrics.cpu.cores, 4)
  assert.equal(result.metrics.disks.length, 3)
  assert.equal(result.metrics.temperatures.length, 10)

  assert.equal(spawn.calls.length, 1)
  const call = spawn.calls[0]
  assert.equal(call.command, 'ssh')
  assert.ok(Array.isArray(call.args))
  assert.equal(call.args[call.args.length - 1], '-s')
  assert.equal(call.options.shell, undefined)
  assert.deepEqual(call.options.stdio, ['pipe', 'pipe', 'pipe'])
  assert.equal(call.child.stdin.ended, true)
  assert.equal(call.child.stdin.data, PROBE_SCRIPT)
  assert.equal(call.child.kills.length, 0)
  assert.equal(prober.activeCount, 0)
})

test('SSH 失败：非零退出码按 stderr 归类，不泄露 stderr 原文', async () => {
  for (const [stderr, expected] of [
    ['lgzzz@192.168.2.101: Permission denied (publickey).', 'SSH 认证失败'],
    ['ssh: connect to host 192.168.2.101 port 22: Connection refused', '连接被拒绝'],
    ['Host key verification failed.', '主机密钥校验失败'],
  ]) {
    const spawn = createFakeSpawn((child) => {
      queueMicrotask(() => {
        child.sendStderr(stderr)
        child.close(255)
      })
    })
    const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 1000 })
    const result = await prober.probe(HOST)
    assert.equal(result.ok, false)
    assert.equal(result.error, expected)
    assert.ok(!String(result.error).includes('192.168.2.101'))
  }
})

test('SSH 退出码 127 与命令失败', async () => {
  const spawn = createFakeSpawn((child) => {
    queueMicrotask(() => child.close(127))
  })
  const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 1000 })
  assert.deepEqual(await prober.probe(HOST), { ok: false, error: '远端采集命令不可用' })
})

test('SSH 退出码 0 但输出无法解析 → 采集输出解析失败', async () => {
  const spawn = createFakeSpawn((child) => {
    queueMicrotask(() => {
      child.sendStdout('totally not telemetry')
      child.close(0)
    })
  })
  const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 1000 })
  assert.deepEqual(await prober.probe(HOST), { ok: false, error: '采集输出解析失败' })
})

test('spawn 失败：ENOENT 与其它错误', async () => {
  const enoent = createFakeSpawn((child) => {
    queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' })))
  })
  const p1 = createSshProber({ spawnImpl: enoent.spawnImpl, timeoutMs: 1000 })
  assert.deepEqual(await p1.probe(HOST), { ok: false, error: '本机未找到 SSH 客户端' })

  const eacces = createFakeSpawn((child) => {
    queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ssh EACCES'), { code: 'EACCES' })))
  })
  const p2 = createSshProber({ spawnImpl: eacces.spawnImpl, timeoutMs: 1000 })
  assert.deepEqual(await p2.probe(HOST), { ok: false, error: '无法启动 SSH 客户端' })

  const throwing = () => {
    throw new Error('bad args')
  }
  const p3 = createSshProber({ spawnImpl: throwing, timeoutMs: 1000 })
  assert.deepEqual(await p3.probe(HOST), { ok: false, error: '无法启动 SSH 客户端' })
})

test('单台 SSH 超时：JS 定时器强制结束并报“连接超时”', async () => {
  const spawn = createFakeSpawn(() => {
    // 不关闭子进程，也不发送任何输出。
  })
  const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 25 })
  const started = Date.now()
  const result = await prober.probe(HOST)
  const elapsed = Date.now() - started
  assert.deepEqual(result, { ok: false, error: '连接超时' })
  assert.ok(elapsed >= 20 && elapsed < 1000, '超时等待应接近 25ms，实际 ' + elapsed)
  assert.deepEqual(spawn.children[0].kills, ['SIGKILL'])
  assert.equal(prober.activeCount, 0)
})

test('AbortSignal：中止在跑探测并结束子进程；已中止信号不再 spawn', async () => {
  const spawn = createFakeSpawn(() => {})
  const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 1000 })
  const controller = new AbortController()
  const pending = prober.probe(HOST, { signal: controller.signal })
  assert.equal(prober.activeCount, 1)
  controller.abort()
  assert.deepEqual(await pending, { ok: false, error: '采集已取消' })
  assert.deepEqual(spawn.children[0].kills, ['SIGKILL'])
  assert.equal(prober.activeCount, 0)

  const preAborted = new AbortController()
  preAborted.abort()
  const skipped = await prober.probe(HOST, { signal: preAborted.signal })
  assert.deepEqual(skipped, { ok: false, error: '采集已取消' })
  assert.equal(spawn.calls.length, 1)
})

test('abortAll：终止全部在跑的 ssh 子进程', async () => {
  const spawn = createFakeSpawn(() => {})
  const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 1000 })
  const first = prober.probe(HOST)
  const second = prober.probe({ ...HOST, id: 'node2', address: '192.168.2.102' })
  assert.equal(prober.activeCount, 2)
  prober.abortAll()
  assert.deepEqual(await first, { ok: false, error: '采集已取消' })
  assert.deepEqual(await second, { ok: false, error: '采集已取消' })
  assert.equal(prober.activeCount, 0)
  assert.deepEqual(spawn.children.map(child => child.kills), [['SIGKILL'], ['SIGKILL']])
  await delay(5)
})

test('输出超过上限：结束子进程并返回采集输出过大', async () => {
  const spawn = createFakeSpawn((child) => {
    queueMicrotask(() => {
      child.sendStdout('x'.repeat(200))
    })
  })
  const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 1000, maxOutputBytes: 50 })
  const result = await prober.probe(HOST)
  assert.deepEqual(result, { ok: false, error: '采集输出过大' })
  assert.deepEqual(spawn.children[0].kills, ['SIGKILL'])
})

test('buildShutdownArgs：复用 ssh 安全参数，远端命令为 sudo -n shutdown -h now', () => {
  const args = buildShutdownArgs(HOST, { timeoutMs: 6000 })
  assert.deepEqual(args.slice(-5), ['sudo', '-n', 'shutdown', '-h', 'now'])
  assert.deepEqual(args.slice(-5), [...SHUTDOWN_COMMAND_ARGS])
  for (const flag of ['BatchMode=yes', 'ConnectTimeout=6', 'StrictHostKeyChecking=accept-new', 'LogLevel=ERROR']) {
    assert.ok(args.includes(flag), '缺少 ssh 选项 ' + flag)
  }
  assert.equal(args[args.indexOf('-p') + 1], '22')
  assert.equal(args[args.indexOf('-l') + 1], 'lgzzz')
  const probeArgs = buildSshArgs(HOST, { timeoutMs: 6000 })
  assert.deepEqual(args.slice(0, -5), probeArgs.slice(0, -2))
  assert.equal(args.includes('sh'), false)
  assert.equal(args.includes('--'), false)
})

test('describeShutdownFailure：免密 sudo / sudoers 权限 / 连接失败 / 通用退出码', () => {
  assert.equal(describeShutdownFailure(1, null, 'sudo: a password is required'), '免密 sudo 不可用')
  assert.equal(describeShutdownFailure(1, null, 'sudo: a terminal is required to read the password; either use the -S option'), '免密 sudo 不可用')
  assert.equal(describeShutdownFailure(1, null, 'sudo: no tty present and no askpass program specified'), '免密 sudo 不可用')
  assert.equal(describeShutdownFailure(1, null, "Sorry, user lgzzz is not allowed to execute '/usr/sbin/shutdown -h now' as root on ubuntu1."), '没有 sudo 权限')
  assert.equal(describeShutdownFailure(1, null, 'lgzzz is not in the sudoers file. This incident will be reported.'), '没有 sudo 权限')
  assert.equal(describeShutdownFailure(127, null, 'sh: 1: shutdown: not found'), '远端关机命令不可用')
  assert.equal(describeShutdownFailure(255, null, 'lgzzz@192.168.2.101: Permission denied (publickey).'), 'SSH 认证失败')
  assert.equal(describeShutdownFailure(255, null, 'ssh: connect to host 192.168.2.101 port 22: Connection timed out'), '连接超时')
  assert.equal(describeShutdownFailure(255, null, 'ssh: connect to host 192.168.2.101 port 22: Connection refused'), '连接被拒绝')
  assert.equal(describeShutdownFailure(null, 'SIGTERM', ''), '关机连接中断')
  assert.equal(describeShutdownFailure(1, null, 'some unexpected failure'), '关机命令失败（退出码 1）')
  assert.equal(describeShutdownFailure(255, null, ''), 'SSH 连接失败（退出码 255）')
})

test('shutdown 成功：仅确认远端命令被接受（ssh 退出 0），不等待主机离线', async () => {
  const spawn = createFakeSpawn((child) => {
    queueMicrotask(() => {
      child.sendStderr('')
      child.close(0)
    })
  })
  let tick = 0
  const now = () => (tick++ === 0 ? 2000 : 2055)
  const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 6000, now })
  const result = await prober.shutdown(HOST)
  assert.deepEqual(result, { ok: true, latencyMs: 55 })
  assert.equal(spawn.calls.length, 1)
  const call = spawn.calls[0]
  assert.equal(call.command, 'ssh')
  assert.deepEqual(call.args.slice(-5), ['sudo', '-n', 'shutdown', '-h', 'now'])
  assert.equal(call.options.shell, undefined)
  assert.deepEqual(call.child.kills, [])
  assert.equal(call.child.stdin.ended, true)
  assert.equal(call.child.stdin.data, undefined)
  assert.equal(prober.activeCount, 0)
})

test('shutdown 失败：免密 sudo 不可用与 SSH 认证失败映射，不泄露 stderr 原文', async () => {
  for (const [code, stderr, expected] of [
    [1, 'sudo: a password is required\n', '免密 sudo 不可用'],
    [255, 'lgzzz@192.168.2.101: Permission denied (publickey).\n', 'SSH 认证失败'],
    [1, "Sorry, user lgzzz is not allowed to execute '/usr/sbin/shutdown -h now' as root on ubuntu1.\n", '没有 sudo 权限'],
  ]) {
    const spawn = createFakeSpawn((child) => {
      queueMicrotask(() => {
        child.sendStderr(stderr)
        child.close(code)
      })
    })
    const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 1000 })
    const result = await prober.shutdown(HOST)
    assert.deepEqual(result, { ok: false, error: expected })
    assert.ok(!result.error.includes('192.168.2.101'))
    assert.ok(!result.error.includes('password'))
  }
})

test('shutdown 超时：JS 定时器强制结束子进程并报连接超时', async () => {
  const spawn = createFakeSpawn(() => {})
  const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 25 })
  const started = Date.now()
  const result = await prober.shutdown(HOST)
  const elapsed = Date.now() - started
  assert.deepEqual(result, { ok: false, error: '连接超时' })
  assert.ok(elapsed >= 20 && elapsed < 1000)
  assert.deepEqual(spawn.children[0].kills, ['SIGKILL'])
  assert.equal(prober.activeCount, 0)
})

test('shutdown abort 与 abortAll：结束在途 ssh 子进程并返回取消原因', async () => {
  const spawn = createFakeSpawn(() => {})
  const prober = createSshProber({ spawnImpl: spawn.spawnImpl, timeoutMs: 1000 })
  const controller = new AbortController()
  const pending = prober.shutdown(HOST, { signal: controller.signal })
  assert.equal(prober.activeCount, 1)
  controller.abort()
  assert.deepEqual(await pending, { ok: false, error: '关机操作已取消' })
  assert.deepEqual(spawn.children[0].kills, ['SIGKILL'])
  assert.equal(prober.activeCount, 0)

  const probePending = prober.probe(HOST)
  const shutdownPending = prober.shutdown({ ...HOST, id: 'node2', address: '192.168.2.102' })
  assert.equal(prober.activeCount, 2)
  prober.abortAll()
  assert.deepEqual(await probePending, { ok: false, error: '采集已取消' })
  assert.deepEqual(await shutdownPending, { ok: false, error: '关机操作已取消' })
  assert.deepEqual(spawn.children[1].kills, ['SIGKILL'])
  assert.deepEqual(spawn.children[2].kills, ['SIGKILL'])
  assert.equal(prober.activeCount, 0)
})
