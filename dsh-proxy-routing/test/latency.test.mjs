/**
 * 延迟测试的工具与 HTTP 接入：经节点真实请求测试网址、返回 { results, message, url }、
 * HTTP 200 不透传失败、5 秒单节点超时、在途取消与空库存/未知节点提示。
 *
 * 不依赖外网：本地 HTTP 目标 + 假探测内核替身（fixtures/fake-probe-xray.mjs）。
 */

import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_PROBE_URL } from '../src/config.ts'
import { LATENCY_TIMEOUT_MS, PROBE_CONFIG_FILENAME } from '../src/probe.ts'
import { TOOL_TIMEOUT_MS } from '../src/tools.ts'
import { createFakeHost } from './fake-host.mjs'
import { check, checkEqual, finish } from './helpers.mjs'
import { localSubprocess } from './local-subprocess.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, timeoutMs = 2000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await sleep(25)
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

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server.address().port)
    })
  })
}

const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-latency-'))
process.env.DSH_HOME = home
const fakeBinary = join(home, 'fake-probe-xray')
copyFileSync(new URL('./fixtures/fake-probe-xray.mjs', import.meta.url), fakeBinary)
chmodSync(fakeBinary, 0o755)

const target = createServer((req, res) => {
  res.writeHead(204, { connection: 'close' })
  res.end()
})
const targetPort = await listen(target)
const probeUrl = `http://127.0.0.1:${targetPort}/generate_204`

const { apply } = await import('../index.ts')
const host = createFakeHost({ subprocess: localSubprocess() })
let missingHost

try {
  console.log('latency: 声明')

  checkEqual(LATENCY_TIMEOUT_MS, 5_000, '单节点延迟测试时限为 5 秒')
  checkEqual(TOOL_TIMEOUT_MS, 30_000, '工具级超时为 30 秒')
  check(LATENCY_TIMEOUT_MS < TOOL_TIMEOUT_MS, '单节点时限小于工具级时限，逐节点结果能在外层超时前返回')

  await apply(host.ctx, {
    coreBinary: fakeBinary,
    socksPort: 18080,
    httpPort: 18081,
    autoStart: false,
    watchdogIntervalMs: 0,
    probeUrl,
  })
  // 等启动流程把内核版本信息解析完，避免和测延迟并发做无谓的重复解析。
  await waitUntil(async () => {
    const logs = await host.call('GET', '/logs?limit=100')
    return logs.json.lines.some((line) => line.text.includes('内核：'))
  })
  const tool = host.tools.get('proxy_latency_test')

  console.log('latency: 空库存与未知节点')

  const emptyTool = await tool.execute({})
  checkEqual(emptyTool.results, [], '没有节点时返回空结果')
  checkEqual(emptyTool.message, '还没有节点', '没有节点时说明原因')
  checkEqual(emptyTool.url, probeUrl, '空库存也返回所用测试网址')
  checkEqual(emptyTool.testedAt, null, '空库存 testedAt 为 null')
  const emptyEndpoint = await host.call('POST', '/latency', {})
  checkEqual(emptyEndpoint.status, 200, '空库存 HTTP 状态 200')
  checkEqual(emptyEndpoint.json.results, [], 'HTTP 测延迟同样返回空结果')
  checkEqual(emptyEndpoint.json.message, '还没有节点', 'HTTP 测延迟同样说明原因')
  checkEqual(emptyEndpoint.json.url, probeUrl, 'HTTP 空库存也返回测试网址')
  checkEqual(emptyEndpoint.json.testedAt, null, 'HTTP 空库存 testedAt 为 null')

  const names = ['node-ok', 'node-close', 'node-http500', 'node-hang']
  const lines = names.map((name, index) => {
    const uuid = `0000000${index + 1}-2222-3333-4444-555555555555`
    const server = name === 'node-ok' ? 'ok.test' : name === 'node-close' ? 'close.test' : name === 'node-http500' ? 'http500.test' : 'hang.test'
    return `vless://${uuid}@${server}:443?security=tls&sni=example.com#${name}`
  })
  const imported = await host.call('POST', '/subscription', { text: lines.join('\n'), name: 'latency' })
  checkEqual(imported.json.added, 4, '导入四个节点')

  const state = await host.call('GET', '/state')
  const stateNodes = state.json.nodes.nodes
  checkEqual(stateNodes.map((node) => node.name), names, '节点库存顺序与导入顺序一致')
  const okNodeState = stateNodes[0]

  console.log('latency: 经节点探测结果与顺序')

  const subset = await host.call('POST', '/latency', { nodes: ['node-http500', 'node-ok'] })
  checkEqual(subset.status, 200, 'HTTP 返回 200')
  checkEqual(subset.json.results.map((entry) => entry.name), ['node-ok', 'node-http500'], '结果顺序与库存一致')
  checkEqual(subset.json.results[0].ok, true, '可用节点判成功')
  checkEqual(subset.json.results[0].nodeId, okNodeState.id, '结果带节点 id')
  checkEqual(subset.json.results[0].tag, okNodeState.tag, '结果带节点出口名')
  check(Number.isInteger(subset.json.results[0].ms) && subset.json.results[0].ms >= 0, '成功结果 ms 为整数毫秒')
  checkEqual(subset.json.results[1].ok, false, 'HTTP 500 节点判失败')
  checkEqual(subset.json.results[1].error, 'HTTP 500', '失败错误写明 HTTP 状态码')
  checkEqual(subset.json.url, probeUrl, 'HTTP 响应返回测试网址')
  check(typeof subset.json.testedAt === 'number' && subset.json.testedAt > 0, '真实探测返回数字 testedAt')

  const byName = await tool.execute({ nodes: ['node-close'] })
  checkEqual(byName.results.length, 1, '工具按节点名字定位')
  checkEqual(byName.results[0].name, 'node-close', '工具结果带节点名字')
  checkEqual(byName.results[0].ok, false, '断开节点判失败')
  check(String(byName.results[0].error).startsWith('连接失败'), '断开节点说明连接失败')
  checkEqual(byName.url, probeUrl, '工具结果返回测试网址')

  const byTag = await host.call('POST', '/latency', { nodes: [okNodeState.tag] })
  checkEqual(byTag.json.results.length, 1, 'HTTP 按出口名定位节点')
  checkEqual(byTag.json.results[0].nodeId, okNodeState.id, '按出口名命中同一节点')
  checkEqual(byTag.json.results[0].ok, true, '按出口名测到可用节点')

  const unknownTool = await tool.execute({ nodes: ['不存在的节点'] })
  checkEqual(unknownTool.results, [], '工具对未知节点返回空结果')
  checkEqual(unknownTool.message, '没有匹配的节点', '工具对未知节点说明原因')
  checkEqual(unknownTool.url, probeUrl, '工具未知节点也返回测试网址')
  checkEqual(unknownTool.testedAt, null, '工具未知节点 testedAt 为 null')
  const unknownEndpoint = await host.call('POST', '/latency', { nodes: ['不存在的节点'] })
  checkEqual(unknownEndpoint.status, 200, '未知节点 HTTP 状态 200')
  checkEqual(unknownEndpoint.json.results, [], 'HTTP 接口对未知节点返回空结果')
  checkEqual(unknownEndpoint.json.message, '没有匹配的节点', 'HTTP 接口对未知节点说明原因')
  checkEqual(unknownEndpoint.json.url, probeUrl, 'HTTP 未知节点也返回测试网址')
  checkEqual(unknownEndpoint.json.testedAt, null, 'HTTP 未知节点 testedAt 为 null')

  console.log('latency: 5 秒超时与在途取消')

  const started = Date.now()
  const all = await tool.execute({})
  const elapsed = Date.now() - started
  checkEqual(all.results.map((entry) => entry.name), names, '全部结果保持库存顺序')
  checkEqual(all.results.length, 4, '返回全部节点的结果')
  checkEqual(all.message, '4 个节点：1 个可用', '汇总可用数量')
  checkEqual(all.url, probeUrl, '工具返回配置的测试网址')
  check(typeof all.testedAt === 'number' && all.testedAt > 0, '全部节点测速返回数字 testedAt')
  const [okResult, closeResult, http500Result, hangResult] = all.results
  checkEqual(okResult.ok, true, '可用节点判成功')
  check(Number.isInteger(okResult.ms) && okResult.ms >= 0, '可用节点带整数延迟')
  checkEqual(closeResult.ok, false, '断开节点判失败')
  check(String(closeResult.error).startsWith('连接失败'), '断开节点说明连接失败')
  checkEqual(http500Result.ok, false, 'HTTP 500 节点判失败')
  checkEqual(http500Result.error, 'HTTP 500', 'HTTP 500 节点说明状态码')
  checkEqual(hangResult.ok, false, '挂起节点判失败')
  checkEqual(hangResult.error, '超时（5000ms）', '挂起节点报告 5 秒超时')
  check(elapsed >= 4800, '等待到单节点 5 秒超时')
  check(elapsed < TOOL_TIMEOUT_MS, '全部逐节点结果在外层 30 秒工具超时前返回')

  const pidFile = join(home, 'latency-cancel.pid')
  process.env.FAKE_PROBE_XRAY_PID_FILE = pidFile
  const cancelController = new AbortController()
  const pending = tool.execute({ nodes: ['node-hang'] }, { signal: cancelController.signal })
  let cancelError
  const settled = pending.then(
    () => undefined,
    (error) => {
      cancelError = error
    },
  )
  check(await waitUntil(() => existsSync(pidFile), 4000), '临时探测内核已启动')
  const cancelStarted = Date.now()
  cancelController.abort(new Error('并发测延迟已取消'))
  await settled
  delete process.env.FAKE_PROBE_XRAY_PID_FILE
  checkEqual(cancelError?.message, '并发测延迟已取消', '并发批次在途取消按原因拒绝')
  check(Date.now() - cancelStarted < 1500, '取消后立即结束，不等满 5 秒')
  checkEqual(existsSync(join(home, 'proxy', PROBE_CONFIG_FILENAME)), false, '取消后临时配置已删除')
  const cancelPid = Number(readFileSync(pidFile, 'utf8'))
  check(Number.isInteger(cancelPid) && cancelPid > 0, '取消用例记录了临时内核 pid')
  check(await waitUntilGone(cancelPid), '取消后临时探测内核被终止')

  console.log('latency: 超过 50 个节点也全部探测')

  const manyCount = 56
  const manyLines = Array.from({ length: manyCount }, (_, index) => {
    const uuid = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    return `vless://${uuid}@ok.test:443?security=tls&sni=example.com#bulk-${index + 1}`
  })
  const manyImported = await host.call('POST', '/subscription', { text: manyLines.join('\n'), name: 'bulk' })
  checkEqual(manyImported.json.added, manyCount, `导入 ${manyCount} 个节点`)
  const many = await tool.execute({})
  checkEqual(many.results.length, manyCount, '测延迟覆盖全部节点，不再截断到 50 个')
  checkEqual(many.results.filter((entry) => entry.ok).length, manyCount, '全部节点都实际经临时内核探测成功')
  checkEqual(many.results[0].name, 'bulk-1', '批量结果保持库存顺序（首）')
  checkEqual(many.results[manyCount - 1].name, `bulk-${manyCount}`, '批量结果保持库存顺序（尾）')
  checkEqual(many.message, `${manyCount} 个节点：${manyCount} 个可用`, '批量汇总覆盖全部节点')
  checkEqual(many.url, probeUrl, '批量探测返回测试网址')
} finally {
  for (const dispose of host.disposers.reverse()) {
    try {
      await dispose()
    } catch (error) {
      console.error(`  ✗ 清理时出错：${error.message}`)
    }
  }
}

try {
  console.log('latency: 缺少 xray 时不报 500')

  missingHost = createFakeHost()
  await apply(missingHost.ctx, { socksPort: 18082, httpPort: 18083, autoStart: false, watchdogIntervalMs: 0 })
  await missingHost.call('POST', '/subscription', {
    text: 'vless://11111111-2222-3333-4444-555555555555@example.com:443?security=tls&sni=example.com#missing-node',
    name: 'missing',
  })
  const missingEndpoint = await missingHost.call('POST', '/latency', {})
  checkEqual(missingEndpoint.status, 200, '缺少 xray 时 HTTP 仍返回 200')
  checkEqual(missingEndpoint.json.results.length, 1, '缺少 xray 仍返回逐节点结果')
  checkEqual(missingEndpoint.json.results[0].ok, false, '缺少 xray 时节点判失败')
  checkEqual(missingEndpoint.json.results[0].error, '缺少 xray', '缺少 xray 的错误明确')
  checkEqual(missingEndpoint.json.message, '1 个节点：0 个可用', '缺少 xray 的汇总')
  checkEqual(missingEndpoint.json.url, DEFAULT_PROBE_URL, '未配置 probeUrl 时返回默认测试网址')
  const missingTool = await missingHost.tools.get('proxy_latency_test').execute({})
  checkEqual(missingTool.results[0].error, '缺少 xray', '工具同样返回逐节点失败结果')
  checkEqual(missingTool.url, DEFAULT_PROBE_URL, '工具同样返回默认测试网址')
} finally {
  for (const dispose of missingHost?.disposers.reverse() ?? []) {
    try {
      await dispose()
    } catch (error) {
      console.error(`  ✗ 清理时出错：${error.message}`)
    }
  }
  target.close()
  await new Promise((resolve) => target.close(resolve))
  rmSync(home, { recursive: true, force: true })
}

finish('latency')
