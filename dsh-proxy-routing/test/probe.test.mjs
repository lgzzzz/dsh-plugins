/**
 * 真实可用性/延迟探测（src/probe.ts）：配置归一化、临时 xray 配置、HTTP/HTTPS
 * 经代理请求、失败/超时/取消、凭据与临时配置清理、并发串行。
 *
 * 不依赖外网：本地 HTTP/TLS 目标 + 假内核替身（fixtures/fake-probe-xray.mjs）
 * 模拟经节点 HTTP 代理。真实 xray 只用于可选的临时配置校验，缺失时跳过。
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createTlsServer } from 'node:tls'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_PROBE_URL, normalizeProbeUrl, resolveConfig } from '../src/config.ts'
import { LATENCY_TIMEOUT_MS, PROBE_CONFIG_FILENAME, PROBE_START_TIMEOUT_MS, buildProbeConfig, probeNodes } from '../src/probe.ts'
import { TOOL_TIMEOUT_MS } from '../src/tools.ts'
import { check, checkEqual, finish, skip } from './helpers.mjs'
import { localSubprocess } from './local-subprocess.mjs'
import { findOnPath } from './net-utils.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server.address().port)
    })
  })
}

async function waitUntil(predicate, timeoutMs = 1500) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await sleep(20)
  }
  return false
}

async function waitUntilGone(pid, timeoutMs = 1500) {
  return await waitUntil(() => {
    try {
      process.kill(pid, 0)
      return false
    } catch {
      return true
    }
  }, timeoutMs)
}

async function withEnv(overrides, task) {
  const previous = new Map()
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await task()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-probe-'))
process.env.DSH_HOME = home
const fakeBinary = join(home, 'fake-probe-xray')
copyFileSync(new URL('./fixtures/fake-probe-xray.mjs', import.meta.url), fakeBinary)
chmodSync(fakeBinary, 0o755)

const hits = []
const targetServer = createHttpServer((req, res) => {
  hits.push(req.url)
  const status = req.url === '/204' ? 204 : req.url === '/200' ? 200 : req.url === '/302' ? 302 : req.url === '/500' ? 500 : 404
  const headers = { connection: 'close' }
  if (status === 302) headers.location = 'http://example.com/'
  if (status !== 204) headers['content-length'] = '0'
  res.writeHead(status, headers)
  res.end()
})
const targetPort = await listen(targetServer)
const httpUrl = (path) => `http://127.0.0.1:${targetPort}${path}`

let tlsServer
let tlsPort
let tlsCert

function makeNode(overrides = {}) {
  return {
    id: 'node-default',
    name: '默认节点',
    tag: 'default',
    protocol: 'vless',
    server: 'ok.test',
    port: 443,
    uuid: '11111111-2222-3333-4444-555555555555',
    addedAt: 0,
    ...overrides,
  }
}

function probeWith(nodes, options = {}) {
  return probeNodes({
    nodes,
    url: options.url ?? httpUrl('/204'),
    ctx: options.ctx ?? { subprocess: options.subprocess ?? localSubprocess() },
    dataDir: options.dataDir ?? join(home, 'probe-data'),
    resolveBinary: options.resolveBinary ?? (async () => ({ path: fakeBinary })),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.startTimeoutMs === undefined ? {} : { startTimeoutMs: options.startTimeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.ca === undefined ? {} : { ca: options.ca }),
    ...(options.reservedPorts === undefined ? {} : { reservedPorts: options.reservedPorts }),
  })
}

function observedRuntime(onProbeSpawn) {
  const base = localSubprocess()
  const spawns = []
  const runtime = {
    ...base,
    spawn(spec) {
      const index = spec.argv.indexOf('-config')
      const configPath = index === -1 ? undefined : spec.argv[index + 1]
      if (typeof configPath === 'string' && configPath.endsWith(PROBE_CONFIG_FILENAME)) {
        const exists = existsSync(configPath)
        const info = {
          configPath,
          exists,
          mode: exists ? statSync(configPath).mode & 0o777 : null,
          text: exists ? readFileSync(configPath, 'utf8') : '',
        }
        spawns.push(info)
        onProbeSpawn?.(info, spec)
      }
      return base.spawn(spec)
    },
  }
  return { runtime, spawns }
}

function concurrencyRuntime() {
  const base = localSubprocess()
  let active = 0
  let maxActive = 0
  let probeSpawns = 0
  const runtime = {
    ...base,
    spawn(spec) {
      const handle = base.spawn(spec)
      const index = spec.argv.indexOf('-config')
      const configPath = index === -1 ? undefined : spec.argv[index + 1]
      if (typeof configPath === 'string' && configPath.endsWith(PROBE_CONFIG_FILENAME)) {
        probeSpawns += 1
        active += 1
        maxActive = Math.max(maxActive, active)
        const settle = () => {
          active -= 1
        }
        void handle.done.then(settle, settle)
      }
      return handle
    },
  }
  return { runtime, stats: () => ({ spawns: probeSpawns, maxActive }) }
}

try {
  console.log('probe: 配置归一化与临时配置')

  checkEqual(LATENCY_TIMEOUT_MS, 5_000, '单节点探测超时为 5 秒')
  checkEqual(PROBE_START_TIMEOUT_MS, 5_000, '临时内核启动等待上限为 5 秒')
  check(LATENCY_TIMEOUT_MS < TOOL_TIMEOUT_MS, '单节点时限小于工具 30 秒超时')
  checkEqual(DEFAULT_PROBE_URL, 'https://www.gstatic.com/generate_204', '默认测试网址')
  checkEqual(resolveConfig({}).probeUrl, DEFAULT_PROBE_URL, '未配置 probeUrl 时用默认测试网址')
  checkEqual(normalizeProbeUrl(''), DEFAULT_PROBE_URL, '空字符串回退默认值')
  checkEqual(normalizeProbeUrl('   '), DEFAULT_PROBE_URL, '纯空白回退默认值')
  checkEqual(normalizeProbeUrl('not a url'), DEFAULT_PROBE_URL, '非法 URL 回退默认值')
  checkEqual(normalizeProbeUrl('/relative'), DEFAULT_PROBE_URL, '相对路径回退默认值')
  checkEqual(normalizeProbeUrl('ftp://example.com/x'), DEFAULT_PROBE_URL, '非 http/https 协议回退默认值')
  checkEqual(normalizeProbeUrl(123), DEFAULT_PROBE_URL, '非字符串回退默认值')
  checkEqual(normalizeProbeUrl(' http://127.0.0.1:8080/ok '), 'http://127.0.0.1:8080/ok', '接受 http 绝对 URL')
  checkEqual(
    normalizeProbeUrl('https://example.com/a?b=1#frag'),
    'https://example.com/a?b=1',
    '接受 https 绝对 URL 并去掉 hash',
  )
  checkEqual(resolveConfig({ probeUrl: 'https://probe.example/204' }).probeUrl, 'https://probe.example/204', '配置里的 probeUrl 生效')

  const configNodes = [
    makeNode({ id: 'a', name: '节点一', tag: 'a', server: 'one.test', uuid: 'aaaaaaaa-1111-2222-3333-444444444444' }),
    makeNode({
      id: 'b',
      name: '节点二',
      tag: 'b',
      protocol: 'shadowsocks',
      server: 'two.test',
      port: 8388,
      method: 'aes-128-gcm',
      password: 'ss-secret-password',
    }),
  ]
  const built = buildProbeConfig(configNodes, [23456, 23457])
  checkEqual(built.entries.length, 2, '每个节点一个探测条目')
  checkEqual(built.config.inbounds.length, 2, '每个节点一个临时入站')
  checkEqual(built.config.inbounds[0].listen, '127.0.0.1', '临时入站只监听回环')
  checkEqual(built.config.inbounds[0].protocol, 'http', '临时入站是 HTTP 代理')
  checkEqual(built.config.inbounds.map((inbound) => inbound.port), [23456, 23457], '临时入站使用分配的端口')
  checkEqual(built.config.outbounds[0].tag, built.entries[0].outboundTag, '每个节点有独立出口 tag')
  checkEqual(built.config.routing.rules[0].inboundTag, [built.entries[0].inboundTag], '路由按 inboundTag 固定出口')
  checkEqual(built.config.routing.rules[0].outboundTag, built.entries[0].outboundTag, '路由指向对应节点出口')
  checkEqual(built.config.log, { loglevel: 'warning' }, '临时配置不写访问日志')
  check(!JSON.stringify(built.config).includes('access'), '临时配置没有访问日志字段')

  const xray = findOnPath('xray')
  if (xray === null) {
    skip('PATH 上没有 xray，跳过临时探测配置的真实 xray -test 校验')
  } else {
    const validatePath = join(home, 'validate.json')
    writeFileSync(validatePath, JSON.stringify(built.config), { mode: 0o600 })
    let valid = false
    let output = ''
    try {
      output = execFileSync(xray, ['-test', '-config', validatePath], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      valid = true
    } catch (error) {
      output = `${error.stdout ?? ''}${error.stderr ?? ''}`
    }
    check(valid, `临时探测配置通过真实 xray -test${valid ? '' : `：${String(output).slice(0, 200)}`}`)
  }

  console.log('probe: 经节点 HTTP 探测成功与失败')

  const okNode = makeNode({ id: 'ok', name: '可用节点', tag: 'ok', server: 'ok.test' })
  const closeNode = makeNode({ id: 'close', name: '断开节点', tag: 'close', server: 'close.test' })
  const http500Node = makeNode({ id: 'http500', name: '500 节点', tag: 'http500', server: 'http500.test' })

  const observed = observedRuntime()
  const mixed = await probeWith([okNode, closeNode, http500Node], {
    dataDir: join(home, 'data-mixed'),
    subprocess: observed.runtime,
  })
  checkEqual(mixed.results.length, 3, '每个节点都有结果')
  checkEqual(mixed.results.map((entry) => entry.name), ['可用节点', '断开节点', '500 节点'], '结果顺序与输入节点一致')
  checkEqual(mixed.results[0].nodeId, 'ok', '结果带节点 id')
  checkEqual(mixed.results[0].tag, 'ok', '结果带节点 tag')
  checkEqual(mixed.results[0].ok, true, '可用节点 ok 为 true')
  check(Number.isInteger(mixed.results[0].ms) && mixed.results[0].ms >= 0, '成功结果 ms 为整数毫秒')
  checkEqual(mixed.results[1].ok, false, '断开节点 ok 为 false')
  check(String(mixed.results[1].error).startsWith('连接失败'), '断开节点报告连接失败')
  checkEqual(mixed.results[2].ok, false, 'HTTP 500 节点 ok 为 false')
  checkEqual(mixed.results[2].error, 'HTTP 500', 'HTTP 500 节点报告 HTTP 500')
  checkEqual(mixed.url, httpUrl('/204'), '结果带回本次测试网址')
  check(hits.includes('/204'), '请求确实经由代理到达本地目标')

  const observed2 = observedRuntime()
  const twoHundred = await probeWith([okNode], { url: httpUrl('/200'), dataDir: join(home, 'data-200'), subprocess: observed2.runtime })
  checkEqual(twoHundred.results[0].ok, true, '2xx 响应判成功')

  const threeHundred = await probeWith([okNode], { url: httpUrl('/302'), dataDir: join(home, 'data-302'), subprocess: observed2.runtime })
  checkEqual(threeHundred.results[0].ok, true, '3xx 响应判成功且不跟随跳转')

  const target500 = await probeWith([okNode], { url: httpUrl('/500'), dataDir: join(home, 'data-500'), subprocess: observed2.runtime })
  checkEqual(target500.results[0].ok, false, '目标 HTTP 500 判失败')
  checkEqual(target500.results[0].error, 'HTTP 500', '目标 HTTP 500 报告状态码')

  checkEqual(observed.spawns.length, 1, '一次批量探测只启动一个临时 xray')
  checkEqual(observed.spawns[0].exists, true, '临时配置在启动前已写好')
  checkEqual(observed.spawns[0].mode, 0o600, '临时配置文件权限为 0600')
  check(observed.spawns[0].text.includes('11111111-2222-3333-4444-555555555555'), '临时配置包含节点凭据（供临时内核使用）')
  check(!observed.spawns[0].text.includes('access'), '临时配置不含访问日志设置')
  checkEqual(existsSync(observed.spawns[0].configPath), false, '探测结束后临时配置已删除')

  console.log('probe: HTTPS CONNECT 与证书校验')

  const openssl = findOnPath('openssl')
  if (openssl === null) {
    skip('PATH 上没有 openssl，跳过 HTTPS CONNECT 用例')
  } else {
    const keyPath = join(home, 'tls-key.pem')
    const certPath = join(home, 'tls-cert.pem')
    let generated = true
    try {
      execFileSync(
        openssl,
        ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'],
        { stdio: 'ignore' },
      )
    } catch {
      generated = false
    }
    if (!generated) {
      skip('openssl 没能生成测试证书，跳过 HTTPS CONNECT 用例')
    } else {
      tlsCert = { key: readFileSync(keyPath), cert: readFileSync(certPath) }
      tlsServer = createTlsServer({ key: tlsCert.key, cert: tlsCert.cert }, (socket) => {
        let buffer = ''
        socket.on('data', (chunk) => {
          buffer += chunk.toString('latin1')
          if (buffer.includes('\r\n\r\n')) {
            socket.end('HTTP/1.1 204 No Content\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
          }
        })
        socket.on('error', () => {})
      })
      tlsPort = await listen(tlsServer)
      const httpsUrl = `https://127.0.0.1:${tlsPort}/204`
      const tlsObserved = observedRuntime()

      const viaCa = await probeWith([okNode], {
        url: httpsUrl,
        dataDir: join(home, 'data-https-ok'),
        subprocess: tlsObserved.runtime,
        ca: tlsCert.cert,
      })
      checkEqual(viaCa.results[0].ok, true, 'HTTPS 经 CONNECT 隧道与 TLS 握手成功')
      check(Number.isInteger(viaCa.results[0].ms) && viaCa.results[0].ms >= 0, 'HTTPS 成功结果带整数毫秒耗时')

      const selfSigned = await probeWith([okNode], {
        url: httpsUrl,
        dataDir: join(home, 'data-https-badca'),
        subprocess: tlsObserved.runtime,
      })
      checkEqual(selfSigned.results[0].ok, false, '默认 CA 拒绝自签名证书')
      check(String(selfSigned.results[0].error).startsWith('连接失败：TLS 握手失败'), '证书校验失败报告 TLS 握手失败')

      const connect502 = await probeWith([makeNode({ id: 'c502', name: 'CONNECT 502', tag: 'c502', server: 'connect502.test' })], {
        url: httpsUrl,
        dataDir: join(home, 'data-connect502'),
        subprocess: tlsObserved.runtime,
      })
      checkEqual(connect502.results[0].ok, false, 'CONNECT 502 判失败')
      checkEqual(connect502.results[0].error, '代理 CONNECT 返回 HTTP 502', '代理 CONNECT 非 2xx 报告状态码')

      const connectClose = await probeWith([closeNode], {
        url: httpsUrl,
        dataDir: join(home, 'data-connect-close'),
        subprocess: tlsObserved.runtime,
      })
      checkEqual(connectClose.results[0].ok, false, 'CONNECT 前断开判失败')
      check(String(connectClose.results[0].error).startsWith('连接失败'), 'CONNECT 断开报告连接失败')
    }
  }

  console.log('probe: 超时、取消与清理')

  const hangNode = makeNode({ id: 'hang', name: '挂起节点', tag: 'hang', server: 'hang.test' })
  const pidFile = join(home, 'hang.pid')
  await withEnv({ FAKE_PROBE_XRAY_PID_FILE: pidFile }, async () => {
    const started = Date.now()
    const timedOut = await probeWith([hangNode], {
      dataDir: join(home, 'data-timeout'),
      timeoutMs: 150,
    })
    const elapsed = Date.now() - started
    checkEqual(timedOut.results[0].ok, false, '无响应按超时判失败')
    checkEqual(timedOut.results[0].error, '超时（150ms）', '超时错误写明毫秒数')
    check(elapsed >= 100 && elapsed < 1200, '按配置的超时时间结束节点探测')
    const pid = Number(readFileSync(pidFile, 'utf8'))
    check(Number.isInteger(pid) && pid > 0, '假内核写下了 pid')
    check(await waitUntilGone(pid), '超时收尾后临时 xray 已退出')
    checkEqual(existsSync(join(home, 'data-timeout', PROBE_CONFIG_FILENAME)), false, '超时后临时配置已删除')
  })

  const preAborted = new AbortController()
  preAborted.abort(new Error('预取消的探测'))
  const preObserved = observedRuntime()
  let preError
  try {
    await probeWith([okNode], { dataDir: join(home, 'data-preabort'), subprocess: preObserved.runtime, signal: preAborted.signal })
  } catch (error) {
    preError = error
  }
  checkEqual(preError?.message, '预取消的探测', '已取消的探测按取消原因拒绝')
  checkEqual(preObserved.spawns.length, 0, '预取消时不启动临时 xray')
  checkEqual(existsSync(join(home, 'data-preabort', PROBE_CONFIG_FILENAME)), false, '预取消时不留下临时配置')

  const cancelPidFile = join(home, 'cancel.pid')
  await withEnv({ FAKE_PROBE_XRAY_PID_FILE: cancelPidFile }, async () => {
    const controller = new AbortController()
    const dataDir = join(home, 'data-cancel')
    const pending = probeWith([hangNode], {
      dataDir,
      timeoutMs: 5_000,
      signal: controller.signal,
    })
    let error
    const settled = pending.then(
      () => undefined,
      (caught) => {
        error = caught
      },
    )
    // 等假内核真的起来（写下 pid）再取消，确保测的是在途连接而不是启动前的取消。
    const sawPid = await waitUntil(() => existsSync(cancelPidFile), 5000)
    const started = Date.now()
    controller.abort(new Error('子进程探测已取消'))
    await settled
    check(sawPid, '在途探测的临时内核已启动')
    checkEqual(error?.message, '子进程探测已取消', '在途探测按取消原因拒绝')
    check(Date.now() - started < 1200, '取消后立即返回，不等满 5 秒')
    checkEqual(existsSync(join(dataDir, PROBE_CONFIG_FILENAME)), false, '取消后临时配置已删除')
    if (sawPid) {
      const pid = Number(readFileSync(cancelPidFile, 'utf8'))
      check(Number.isInteger(pid) && pid > 0, '在途探测的临时 xray pid 已记录')
      check(await waitUntilGone(pid), '取消后临时 xray 被立即终止')
    }
  })

  console.log('probe: 启动阶段取消')

  await withEnv({ FAKE_PROBE_XRAY_START_DELAY_MS: '1500' }, async () => {
    const controller = new AbortController()
    const base = localSubprocess()
    let probeHandle
    const runtime = {
      ...base,
      spawn(spec) {
        const handle = base.spawn(spec)
        if (spec.argv.includes('-config') && spec.argv[spec.argv.indexOf('-config') + 1]?.endsWith(PROBE_CONFIG_FILENAME)) {
          probeHandle = handle
        }
        return handle
      },
    }
    const dataDir = join(home, 'data-start-cancel')
    const started = Date.now()
    const pending = probeWith([okNode], { dataDir, subprocess: runtime, signal: controller.signal })
    setTimeout(() => controller.abort(new Error('启动阶段已取消')), 60)
    let error
    try {
      await pending
    } catch (caught) {
      error = caught
    }
    checkEqual(error?.message, '启动阶段已取消', '启动等待期间取消按取消原因拒绝')
    check(Date.now() - started < 1000, '启动等待期间取消立即返回')
    checkEqual(existsSync(join(dataDir, PROBE_CONFIG_FILENAME)), false, '启动阶段取消后临时配置已删除')
    check(probeHandle !== undefined, '启动阶段确实拉起了临时 xray')
    let exited = false
    if (probeHandle !== undefined) {
      void probeHandle.done.then(
        () => {
          exited = true
        },
        () => {
          exited = true
        },
      )
    }
    check(await waitUntil(() => exited, 1500), '启动阶段取消后临时 xray 被终止')
  })

  console.log('probe: 缺少 xray 与启动失败')

  const missingObserved = observedRuntime()
  const missing = await probeWith([okNode, closeNode], {
    dataDir: join(home, 'data-missing'),
    subprocess: missingObserved.runtime,
    resolveBinary: async () => ({ path: null, error: '没有找到 xray' }),
  })
  checkEqual(missing.results.length, 2, '缺少 xray 时仍返回逐节点结果')
  checkEqual(missing.results.map((entry) => entry.ok), [false, false], '缺少 xray 时逐节点判失败')
  check(missing.results.every((entry) => entry.error === '缺少 xray'), '缺少 xray 的错误简洁明确')
  checkEqual(missingObserved.spawns.length, 0, '缺少 xray 时不启动临时进程')
  checkEqual(existsSync(join(home, 'data-missing', PROBE_CONFIG_FILENAME)), false, '缺少 xray 时不写临时配置')

  const throwingResolve = await probeWith([okNode], {
    dataDir: join(home, 'data-resolve-throws'),
    resolveBinary: async () => {
      throw new Error('解析二进制失败')
    },
  })
  checkEqual(throwingResolve.results[0].ok, false, '定位 xray 失败返回逐节点失败')
  check(String(throwingResolve.results[0].error).includes('缺少 xray'), '定位 xray 失败说明缺少 xray')

  const spawnSecret = 'ss-secret-password'
  const spawnUuid = 'bbbbbbbb-1111-2222-3333-444444444444'
  const spawnFailNode = makeNode({
    id: 'spawnfail',
    name: '启动失败节点',
    tag: 'spawnfail',
    protocol: 'shadowsocks',
    method: 'aes-128-gcm',
    password: spawnSecret,
    uuid: spawnUuid,
  })
  const baseSpawn = localSubprocess()
  let spawnSeen
  const throwingRuntime = {
    ...baseSpawn,
    spawn(spec) {
      const index = spec.argv.indexOf('-config')
      const configPath = index === -1 ? undefined : spec.argv[index + 1]
      if (typeof configPath === 'string' && configPath.endsWith(PROBE_CONFIG_FILENAME)) {
        spawnSeen = { configPath, mode: statSync(configPath).mode & 0o777, text: readFileSync(configPath, 'utf8') }
        throw new Error(`模拟 spawn 失败：${spawnSecret}`)
      }
      return baseSpawn.spawn(spec)
    },
  }
  const spawnFail = await probeWith([spawnFailNode], {
    dataDir: join(home, 'data-spawn-throw'),
    subprocess: throwingRuntime,
  })
  checkEqual(spawnFail.results[0].ok, false, '启动进程抛错时返回逐节点失败')
  check(String(spawnFail.results[0].error).startsWith('探测进程启动失败'), '启动进程抛错说明启动失败')
  check(!JSON.stringify(spawnFail.results).includes(spawnSecret), '启动异常信息不泄露节点凭据')
  checkEqual(spawnSeen?.mode, 0o600, '启动进程前临时配置权限为 0600')
  check(spawnSeen?.text.includes(spawnSecret), '临时配置内保留节点凭据（仅文件内使用）')
  checkEqual(existsSync(join(home, 'data-spawn-throw', PROBE_CONFIG_FILENAME)), false, '启动失败后临时配置已删除')

  const leakyBinary = join(home, 'leaky-xray')
  writeFileSync(
    leakyBinary,
    [
      '#!/usr/bin/env node',
      "const fs = require('node:fs')",
      "const index = process.argv.indexOf('-config')",
      "if (index !== -1) { try { console.error(fs.readFileSync(process.argv[index + 1], 'utf8')) } catch {} }",
      'process.exit(1)',
    ].join('\n'),
  )
  chmodSync(leakyBinary, 0o755)
  const leakyObserved = observedRuntime()
  const leaky = await probeWith([spawnFailNode], {
    dataDir: join(home, 'data-leaky'),
    subprocess: leakyObserved.runtime,
    resolveBinary: async () => ({ path: leakyBinary }),
  })
  checkEqual(leaky.results[0].ok, false, '临时进程提前退出返回逐节点失败')
  check(String(leaky.results[0].error).startsWith('探测进程启动失败'), '临时进程提前退出说明启动失败')
  check(!JSON.stringify(leaky.results).includes(spawnSecret), '启动失败结果不泄露密码')
  check(!JSON.stringify(leaky.results).includes(spawnUuid), '启动失败结果不泄露 uuid')
  check(!JSON.stringify(leaky.results).includes('inbounds'), '启动失败结果不泄露临时配置内容')
  checkEqual(leakyObserved.spawns.length, 1, '提前退出用例启动了一次临时进程')
  checkEqual(existsSync(leakyObserved.spawns[0].configPath), false, '提前退出后临时配置已删除')

  const badStartBinary = join(home, 'bad-start-xray')
  writeFileSync(badStartBinary, ['#!/usr/bin/env node', "console.error('synthetic start failure')", 'process.exit(1)'].join('\n'))
  chmodSync(badStartBinary, 0o755)
  const badStart = await probeWith([okNode], {
    dataDir: join(home, 'data-bad-start'),
    resolveBinary: async () => ({ path: badStartBinary }),
  })
  checkEqual(badStart.results[0].ok, false, '进程启动失败返回逐节点失败')
  check(String(badStart.results[0].error).startsWith('探测进程启动失败'), '进程启动失败说明启动失败')
  check(String(badStart.results[0].error).includes('synthetic start failure'), '无凭据的启动错误保留原因')
  checkEqual(existsSync(join(home, 'data-bad-start', PROBE_CONFIG_FILENAME)), false, '启动失败后临时配置已删除')

  const hangStartBinary = join(home, 'hang-start-xray')
  const hangStartPidFile = join(home, 'hang-start.pid')
  writeFileSync(
    hangStartBinary,
    ['#!/bin/sh', 'echo $$ > "$FAKE_START_HANG_PID_FILE"', 'exec sleep 30', ''].join('\n'),
  )
  chmodSync(hangStartBinary, 0o755)
  await withEnv({ FAKE_START_HANG_PID_FILE: hangStartPidFile }, async () => {
    const started = Date.now()
    const startTimeout = await probeWith([okNode], {
      dataDir: join(home, 'data-start-timeout'),
      resolveBinary: async () => ({ path: hangStartBinary }),
      startTimeoutMs: 800,
    })
    const elapsed = Date.now() - started
    checkEqual(startTimeout.results[0].ok, false, '临时进程未就绪按启动失败返回')
    checkEqual(startTimeout.results[0].error, '探测进程启动超时', '启动超时说明原因')
    check(elapsed >= 750 && elapsed < 2500, '启动超时按上限结束')
    const pid = Number(readFileSync(hangStartPidFile, 'utf8'))
    check(await waitUntilGone(pid), '启动超时后临时进程被终止')
    checkEqual(existsSync(join(home, 'data-start-timeout', PROBE_CONFIG_FILENAME)), false, '启动超时后临时配置已删除')
  })

  console.log('probe: 并发保护')

  const concurrency = concurrencyRuntime()
  const concurrentDir = join(home, 'data-concurrent')
  await withEnv({ FAKE_PROBE_XRAY_START_DELAY_MS: '120' }, async () => {
    const [first, second] = await Promise.all([
      probeWith([okNode], { dataDir: concurrentDir, subprocess: concurrency.runtime }),
      probeWith([okNode, closeNode], { dataDir: concurrentDir, subprocess: concurrency.runtime }),
    ])
    checkEqual(first.results[0].ok, true, '并发调用一成功')
    checkEqual(second.results.map((entry) => entry.ok), [true, false], '并发调用二成功且结果独立')
    checkEqual(concurrency.stats().spawns, 2, '并发调用各自启动一次临时 xray')
    checkEqual(concurrency.stats().maxActive, 1, '同一时间只运行一个临时探测内核，不踩同一份配置')
  })

  const queue = concurrencyRuntime()
  const queueDir = join(home, 'data-queue')
  await withEnv({ FAKE_PROBE_XRAY_START_DELAY_MS: '300' }, async () => {
    const first = probeWith([okNode], { dataDir: queueDir, subprocess: queue.runtime })
    const waiting = new AbortController()
    const second = probeWith([okNode], { dataDir: queueDir, subprocess: queue.runtime, signal: waiting.signal })
    setTimeout(() => waiting.abort(new Error('排队中的探测已取消')), 50)
    let waitError
    const waitStarted = Date.now()
    try {
      await second
    } catch (error) {
      waitError = error
    }
    checkEqual(waitError?.message, '排队中的探测已取消', '排队中的探测按取消原因拒绝')
    check(Date.now() - waitStarted < 250, '排队取消立即返回，不等前一次探测结束')
    const firstResult = await first
    checkEqual(firstResult.results[0].ok, true, '前一次探测不受取消排队者影响')
    const third = await probeWith([okNode], { dataDir: queueDir, subprocess: queue.runtime })
    checkEqual(third.results[0].ok, true, '取消排队者后队列不堵塞')
    checkEqual(queue.stats().spawns, 2, '被取消的排队者没有启动临时 xray')
  })
} finally {
  try {
    targetServer.closeAllConnections?.()
    await new Promise((resolve) => targetServer.close(resolve))
  } catch {}
  if (tlsServer !== undefined) {
    try {
      tlsServer.close()
      await new Promise((resolve) => setTimeout(resolve, 20))
    } catch {}
  }
  rmSync(home, { recursive: true, force: true })
}

finish('probe')
