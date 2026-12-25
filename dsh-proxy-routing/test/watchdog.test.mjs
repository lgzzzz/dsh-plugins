/**
 * 内核看门狗：每 `watchdogIntervalMs` 检测一次内核是否还在跑，停了就重启。
 *
 * 两段：
 *
 * 1. 纯逻辑（`CoreWatchdog` + 可控钩子）：确定没了当轮动手、疑似没了要两轮、
 *    用户主动停止后不动手（包括探测期间才按的停止）、重启失败按指数退避、停用后不再重启；
 * 2. 真进程（假内核自己崩）：验证「进程退出 → 被探测到 → 重新拉起」与
 *    「用户主动停止 / 插件卸载后不会被拉起」，以及停止与重启撞车时停止赢、且之后不再被拉起。
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { RingLog } from '../src/log.ts'
import { CoreWatchdog, MAX_BACKOFF_MS, MISSES_BEFORE_RESTART } from '../src/watchdog.ts'
import { createFakeHost, createFakeStorageDomain } from './fake-host.mjs'
import { check, checkEqual, finish } from './helpers.mjs'
import { localSubprocess } from './local-subprocess.mjs'
import { freePorts } from './net-utils.mjs'

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 轮询等待，超时返回 false。 */
async function waitFor(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(50)
  }
  return false
}

/* --------------------------------------------------------------- 纯逻辑 */

console.log('watchdog: 确定没了当轮就重启')

{
  const log = new RingLog()
  let probes = 0
  let restarts = 0
  const watchdog = new CoreWatchdog(log, 3000, {
    wanted: () => true,
    alive: async () => {
      probes += 1
      return { alive: false, definite: true, reason: '内核进程已不在' }
    },
    generation: () => 0,
    restart: async () => {
      restarts += 1
    },
  })
  const result = await watchdog.checkOnce()
  checkEqual(result.action, 'restarted', '进程确定没了：当轮重启')
  checkEqual(restarts, 1, '重启恰好一次')
  checkEqual(probes, 1, '只探测一次')
  checkEqual(watchdog.status().restarts, 1, '状态里记下重启次数')
  check(log.tail(50).some((line) => line.text.includes('正在重启内核')), '日志说明为什么要重启')
}

console.log('watchdog: 疑似没了要连续两轮')

{
  let restarts = 0
  const watchdog = new CoreWatchdog(new RingLog(), 3000, {
    wanted: () => true,
    alive: async () => ({ alive: false, definite: false, reason: '内核端口无响应：socks 10808' }),
    generation: () => 0,
    restart: async () => {
      restarts += 1
    },
  })
  checkEqual((await watchdog.checkOnce()).action, 'suspect', '第一轮只记一笔，不动手')
  checkEqual(restarts, 0, '第一轮不重启')
  checkEqual(watchdog.status().misses, 1, '记下一轮缺失')
  checkEqual((await watchdog.checkOnce()).action, 'restarted', '第二轮确认后才重启')
  checkEqual(restarts, 1, '只重启一次')
  checkEqual(watchdog.status().misses, 0, '重启后清零')
}

console.log('watchdog: 怀疑期间又看到内核在跑就清零')

{
  let restarts = 0
  let alive = false
  const watchdog = new CoreWatchdog(new RingLog(), 3000, {
    wanted: () => true,
    alive: async () => (alive
      ? { alive: true, definite: false, reason: '内核在运行' }
      : { alive: false, definite: false, reason: '内核端口无响应' }),
    generation: () => 0,
    restart: async () => {
      restarts += 1
    },
  })
  await watchdog.checkOnce()
  checkEqual(watchdog.status().misses, 1, '先记一笔疑似缺失')
  alive = true
  checkEqual((await watchdog.checkOnce()).action, 'alive', '第二轮看到在跑')
  checkEqual(watchdog.status().misses, 0, '缺失计数清零')
  checkEqual(restarts, 0, '一次都没重启')
}

console.log('watchdog: 用户主动停止后只检测不动手')

{
  let restarts = 0
  const wanted = { value: true }
  const watchdog = new CoreWatchdog(new RingLog(), 3000, {
    wanted: () => wanted.value,
    alive: async () => ({ alive: false, definite: true, reason: '内核未在运行' }),
    generation: () => 0,
    restart: async () => {
      restarts += 1
    },
  })
  wanted.value = false
  checkEqual((await watchdog.checkOnce()).action, 'idle', '不想要它跑就只看不动')
  checkEqual(restarts, 0, '主动停止后没有被重新拉起')
}

console.log('watchdog: 排队期间别人重启过就不再动手')

{
  let restarts = 0
  const generation = { value: 1 }
  const watchdog = new CoreWatchdog(new RingLog(), 3000, {
    wanted: () => true,
    alive: async () => {
      // 探测期间另一条路径（规则写入）把内核重启了：这时不该再补一刀。
      generation.value = 2
      return { alive: false, definite: true, reason: '内核进程已不在' }
    },
    generation: () => generation.value,
    restart: async () => {
      restarts += 1
    },
  })
  checkEqual((await watchdog.checkOnce()).action, 'idle', '重启代数变了就放弃本次重启')
  checkEqual(restarts, 0, '没有重复重启')
}

console.log('watchdog: 探测期间用户点了停止就放弃本轮')

{
  // 探测是一个 await（两次 TCP 握手，最多几百毫秒）。用户在这段时间里按「停止」
  // 之后，看门狗不能按探测到的「内核没了」把它重新拉起来 —— 否则用户按了停止，
  // 界面上却看到内核又活了。
  const wanted = { value: true }
  let restarts = 0
  const watchdog = new CoreWatchdog(new RingLog(), 3000, {
    wanted: () => wanted.value,
    alive: async () => {
      wanted.value = false
      return { alive: false, definite: true, reason: '内核进程已不在' }
    },
    generation: () => 0,
    restart: async () => {
      restarts += 1
    },
  })
  checkEqual((await watchdog.checkOnce()).action, 'idle', '用户停止优先于「内核没了」')
  checkEqual(restarts, 0, '探测期间用户停止后没有重启')
  checkEqual(watchdog.status().misses, 0, '缺失计数清零')
}

console.log('watchdog: 重启失败按指数退避')

{
  const log = new RingLog()
  let restarts = 0
  const watchdog = new CoreWatchdog(log, 3000, {
    wanted: () => true,
    alive: async () => ({ alive: false, definite: true, reason: '内核进程已不在' }),
    generation: () => 0,
    restart: async () => {
      restarts += 1
      throw new Error('synthetic restart failure')
    },
  })
  checkEqual((await watchdog.checkOnce()).action, 'failed', '重启失败要报出来')
  checkEqual(restarts, 1, '试过一次')
  const afterFirst = watchdog.status()
  checkEqual(afterFirst.failures, 1, '记下失败次数')
  check(afterFirst.lastError !== null && afterFirst.lastError.includes('synthetic'), '记下失败原因')
  check(afterFirst.retryAt !== null && afterFirst.retryAt > Date.now(), '进入退避')
  checkEqual(afterFirst.retryAt - Date.now() <= 3000, true, '第一次退避不超过一个间隔')
  checkEqual((await watchdog.checkOnce()).action, 'backoff', '退避期间只检测不动手')
  checkEqual(restarts, 1, '退避期间没有再去碰内核')

  // 短间隔的看门狗：两轮失败之后的退避时间应当翻倍（50 → 100）。
  let attempts = 0
  const quick = new CoreWatchdog(new RingLog(), 50, {
    wanted: () => true,
    alive: async () => ({ alive: false, definite: true, reason: '内核进程已不在' }),
    generation: () => 0,
    restart: async () => {
      attempts += 1
      throw new Error('synthetic restart failure')
    },
  })
  await quick.checkOnce()
  checkEqual(quick.status().failures, 1, '第一次失败')
  const firstWait = (quick.status().retryAt ?? 0) - Date.now()
  check(firstWait > 0 && firstWait <= 50, '第一次只退避 50ms')
  await sleep(60)
  await quick.checkOnce()
  checkEqual(quick.status().failures, 2, '第二次失败')
  const secondWait = (quick.status().retryAt ?? 0) - Date.now()
  check(secondWait > 90, `退避时间随失败次数变长（实际 ${secondWait}ms）`)
  checkEqual(attempts, 2, '只试了两次')
  check(MAX_BACKOFF_MS >= 60_000, '退避上限一分钟')
}

console.log('watchdog: 退避后重试成功会清零')

{
  let succeed = false
  const watchdog = new CoreWatchdog(new RingLog(), 50, {
    wanted: () => true,
    alive: async () => ({ alive: false, definite: true, reason: '内核进程已不在' }),
    generation: () => 0,
    restart: async () => {
      if (!succeed) throw new Error('synthetic restart failure')
    },
  })
  await watchdog.checkOnce()
  checkEqual(watchdog.status().failures, 1, '先失败一次')
  succeed = true
  await sleep(60)
  checkEqual((await watchdog.checkOnce()).action, 'restarted', '退避结束后重试成功')
  const status = watchdog.status()
  checkEqual(status.failures, 0, '失败计数清零')
  checkEqual(status.restarts, 1, '成功计数 +1')
  checkEqual(status.retryAt, null, '不再退避')
}

console.log('watchdog: 定时器每轮检测，停用后不再重启')

{
  let restarts = 0
  const watchdog = new CoreWatchdog(new RingLog(), 20, {
    wanted: () => true,
    alive: async () => ({ alive: false, definite: true, reason: '内核进程已不在' }),
    generation: () => 0,
    restart: async () => {
      restarts += 1
    },
  })
  watchdog.start()
  checkEqual(watchdog.status().enabled, true, 'start 之后在检测')
  check(await waitFor(() => restarts > 0, 2000), '定时器真的触发了检测')
  watchdog.stop()
  checkEqual(watchdog.status().enabled, false, 'stop 之后不再检测')
  const before = restarts
  await sleep(120)
  checkEqual(restarts, before, '停用后没有再拉起内核')
}

console.log('watchdog: 重复 start 不会多装定时器')

{
  const watchdog = new CoreWatchdog(new RingLog(), 500, {
    wanted: () => false,
    alive: async () => ({ alive: true, definite: false, reason: '内核在运行' }),
    generation: () => 0,
    restart: async () => {},
  })
  watchdog.start()
  watchdog.start()
  checkEqual(watchdog.status().intervalMs, 500, '间隔原样保留')
  checkEqual(watchdog.status().enabled, true, '重复 start 仍是开启状态')
  watchdog.stop()
}

console.log('watchdog: 探测抛错不炸定时器')

{
  const watchdog = new CoreWatchdog(new RingLog(), 3000, {
    wanted: () => true,
    alive: async () => {
      throw new Error('synthetic probe failure')
    },
    generation: () => 0,
    restart: async () => {},
  })
  const result = await watchdog.checkOnce()
  checkEqual(result.action, 'failed', '探测失败折成结论而不是抛出')
  check(watchdog.status().lastError !== null && watchdog.status().lastError.includes('synthetic'), '记下探测失败原因')
}

checkEqual(MISSES_BEFORE_RESTART, 2, '疑似没了要连续两轮确认')

console.log('watchdog: 重启途中用户叫停不算失败')

{
  // revive() 把「重启期间用户点了停止」抛回来。那不是故障，不能进退避、
  // 不能按 error 记一笔 —— 用户按停止，界面上却因为「重启失败」再报一次错。
  const log = new RingLog()
  const wanted = { value: true }
  const watchdog = new CoreWatchdog(log, 3000, {
    wanted: () => wanted.value,
    alive: async () => ({ alive: false, definite: true, reason: '内核进程已不在' }),
    generation: () => 0,
    restart: async () => {
      wanted.value = false
      throw new Error('重启期间用户已停止内核')
    },
  })
  const result = await watchdog.checkOnce()
  checkEqual(result.action, 'idle', '归入「不用动手」而不是失败')
  const status = watchdog.status()
  checkEqual(status.failures, 0, '不计入失败次数')
  checkEqual(status.retryAt, null, '不进入退避')
  checkEqual(status.lastError, null, '不留下错误')
  check(
    !log.tail(50).some((line) => line.source === 'error' && line.text.includes('重启失败')),
    '日志里没有「重启失败」的误报',
  )
}

/* --------------------------------------------------------------- 真进程 */

const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-watchdog-'))
process.env.DSH_HOME = home
const fakeBinary = join(home, 'fake-xray')
copyFileSync(new URL('./fixtures/fake-xray.mjs', import.meta.url), fakeBinary)
chmodSync(fakeBinary, 0o755)
// 假内核把 pid 写在这里；测试据此 SIGKILL 它 —— 那是「崩溃」，不是「主动停止」。
const pidFile = join(home, 'kernel.pid')
process.env.FAKE_XRAY_PID_FILE = pidFile

/**
 * 杀掉正在跑的内核。
 *
 * 必须用 SIGKILL：SIGTERM 会被假内核的停机处理器接住，那是有序退出，模拟不出崩溃。
 * @returns 是否确实杀掉了一个进程。
 */
function killFakeKernel() {
  if (!existsSync(pidFile)) return false
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 'SIGKILL')
    return true
  } catch {
    return false
  }
}

const { apply } = await import('../index.ts')
const storageDomain = createFakeStorageDomain()
const [socksPort, httpPort] = await freePorts(2)
const subscription = 'vless://11111111-2222-3333-4444-555555555555@127.0.0.1:443?security=tls&sni=example.com#watchdog-node'
const hosts = []

/** 建一套宿主并加载插件。 */
async function load(config) {
  const host = createFakeHost({ subprocess: localSubprocess(), storageDomain })
  hosts.push(host)
  await apply(host.ctx, config)
  return host
}

/** 卸载一套宿主：逆序执行 disposer。 */
async function unload(host) {
  if (host.unloaded === true) return
  host.unloaded = true
  for (const dispose of host.disposers.reverse()) {
    try {
      await dispose()
    } catch (error) {
      console.error(`  ✗ 清理时出错：${error.message}`)
    }
  }
}

/** 等到日志里出现某段文字。 */
async function waitForLog(host, needle, timeoutMs = 8000) {
  return await waitFor(async () => {
    const logs = await host.call('GET', '/logs?limit=500')
    return logs.json.lines.some((line) => line.text.includes(needle))
  }, timeoutMs)
}

try {
  console.log('watchdog: 默认每 3 秒')

  const host = await load({ coreBinary: fakeBinary, socksPort, httpPort, accessLog: false })
  check(await waitForLog(host, '每 3 秒检测一次'), '不配置时默认每 3 秒检测一次')
  checkEqual((await host.call('GET', '/state')).json.status.watchdog.intervalMs, 3000, '状态里的间隔是 3000ms')
  checkEqual((await host.call('GET', '/state')).json.status.watchdog.enabled, true, '看门狗在跑')
  await unload(host)

  console.log('watchdog: 崩溃留下的孤儿 stats socket 不挡重启')

  // 内核被 SIGKILL 时不会删 stats.sock，而 xray 绑一个已存在的 socket 路径会直接
  // 失败退出。不先清掉，看门狗每次重启都会撞上同一个文件、永远起不来。
  const orphanSock = join(home, 'proxy', 'stats.sock')
  const socketHost = await load({ coreBinary: fakeBinary, socksPort, httpPort, accessLog: false, watchdogIntervalMs: 200 })
  await socketHost.call('POST', '/subscription', { text: subscription, name: 'watchdog' })
  await socketHost.call('POST', '/core', { action: 'start' })
  checkEqual((await socketHost.call('GET', '/state')).json.status.core.state, 'running', '先在正常状态下起来')
  mkdirSync(dirname(orphanSock), { recursive: true })
  writeFileSync(orphanSock, '')
  killFakeKernel()
  check(await waitForLog(socketHost, '清理上一轮残留的统计 socket', 8000), '重启前清掉了孤儿 socket')
  check(
    await waitFor(async () => (await socketHost.call('GET', '/state')).json.status.core.state === 'running', 8000),
    '孤儿 socket 没挡住重启',
  )
  checkEqual(existsSync(orphanSock), false, '孤儿 socket 已被删除')
  await unload(socketHost)
  rmSync(orphanSock, { force: true })

  console.log('watchdog: 用户主动停止后不会被拉起')

  // 间隔取 300ms（配置下限 250ms）：让「停止之后」真的跨过好几轮检测，
  // 而不是只等在第一个周期之前 —— 只看一轮的话，「过一会儿又被拉起来」这种 bug 会漏掉。
  const manual = await load({ coreBinary: fakeBinary, socksPort, httpPort, accessLog: false, watchdogIntervalMs: 300 })
  const imported = await manual.call('POST', '/subscription', { text: subscription, name: 'watchdog' })
  // 共享存储里节点可能已在（前几轮 load/dispose 复用同一份），此时是更新而不是新增。
  checkEqual(imported.json.added + imported.json.updated, 1, '导入订阅并获得节点')
  const started = await manual.call('POST', '/core', { action: 'start' })
  checkEqual(started.json.ok, true, '手动启动内核')
  checkEqual(started.json.status.state, 'running', '启动后状态为 running')
  await manual.call('POST', '/core', { action: 'stop' })
  await sleep(1200)
  const stopped = (await manual.call('GET', '/state')).json
  checkEqual(stopped.status.core.state, 'stopped', '主动停止的内核在随后的几轮检测里都不会被拉起')
  checkEqual(stopped.status.watchdog.restarts, 0, '主动停止不算一次重启')
  checkEqual(stopped.status.watchdog.failures, 0, '也没有把「不重启」记成失败')
  await unload(manual)

  console.log('watchdog: 看门狗重启期间用户点了停止')

  // 重启要 `-test` + spawn + 等端口，好几秒。期间用户按「停止」必须赢：
  // 否则按了停止却看到内核又活了。这里用「重启进行中直接调 stop」复现竞态。
  const race = await load({ coreBinary: fakeBinary, socksPort, httpPort, accessLog: false, watchdogIntervalMs: 300 })
  await race.call('POST', '/subscription', { text: subscription, name: 'watchdog' })
  await race.call('POST', '/core', { action: 'start' })
  killFakeKernel()
  check(await waitForLog(race, '正在重启内核', 8000), '看门狗开始重启')
  // 重启还在排队时按下停止：stopEpoch 变了，revive 起来之后必须自己停回去。
  await race.call('POST', '/core', { action: 'stop' })
  check(await waitForLog(race, '重启期间用户已停止内核', 8000), '看门狗发现用户已停止，按用户意愿收手')
  // 停回之后必须真的「停住」：再等两轮以上，看门狗不能以「内核没了」为由重新拉起。
  // 停回如果走 internal 而把 desired 留成 true，下一轮看门狗又会把它拉起来：
  // 下面几条断言钉住这个分支。
  await sleep(1500)
  const afterRace = (await race.call('GET', '/state')).json
  checkEqual(afterRace.status.core.state, 'stopped', '竞态结束后内核保持停止，没有被重新拉起')
  checkEqual(afterRace.status.watchdog.restarts, 0, '这次竞态不算一次成功的重启')
  checkEqual(afterRace.status.watchdog.failures, 0, '也不按失败记一笔、不进退避')
  check(
    !(await race.call('GET', '/logs?limit=500')).json.lines.some(
      (line) => line.source === 'error' && line.text.includes('重启失败'),
    ),
    '日志里没有「重启失败」的误报',
  )
  await unload(race)

  console.log('watchdog: 内核自己退出后被重新拉起（真进程）')

  const crashed = await load({ coreBinary: fakeBinary, socksPort, httpPort, accessLog: false, watchdogIntervalMs: 200 })
  await crashed.call('POST', '/subscription', { text: subscription, name: 'watchdog' })
  await crashed.call('POST', '/core', { action: 'start' })
  checkEqual((await crashed.call('GET', '/state')).json.status.core.state, 'running', '先正常启动')

  // 让内核自己退出：SIGKILL 绕过停机处理器，等价于真实内核崩溃（desired 保持 true）。
  check(killFakeKernel(), '杀掉正在跑的内核进程')
  check(await waitForLog(crashed, '内核退出', 4000), '日志记下内核自己退出了')
  check(await waitForLog(crashed, '正在重启内核', 8000), '看门狗决定重启')

  const revived = await waitFor(
    async () => (await crashed.call('GET', '/state')).json.status.core.state === 'running',
    8000,
  )
  check(revived, '崩溃后内核被重新拉起')
  const after = (await crashed.call('GET', '/state')).json
  check(after.status.watchdog.restarts >= 1, '状态里记下重启次数')
  checkEqual(after.status.watchdog.failures, 0, '没有失败')
  await unload(crashed)

  console.log('watchdog: 卸载后不再拉起')

  const finalHost = await load({ coreBinary: fakeBinary, socksPort, httpPort, accessLog: false, watchdogIntervalMs: 200 })
  await finalHost.call('POST', '/subscription', { text: subscription, name: 'watchdog' })
  await finalHost.call('POST', '/core', { action: 'start' })
  checkEqual((await finalHost.call('GET', '/state')).json.status.core.state, 'running', '卸载前在跑')
  await unload(finalHost)
  await sleep(800)
  checkEqual((await finalHost.call('GET', '/state')).json.status.core.state, 'stopped', '卸载后保持停止')
} finally {
  for (const host of hosts.reverse()) await unload(host)
  rmSync(home, { recursive: true, force: true })
}

finish('watchdog')
