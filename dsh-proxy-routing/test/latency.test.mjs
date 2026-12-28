/**
 * 延迟测试：单节点 3 秒超时、并发探测、在途取消，以及 30 秒工具超时前的完整返回。
 *
 * 用本机监听器覆盖成功与拒绝连接；用子进程冻结事件的极小 backlog 监听器构造
 * 可重复的握手阻塞，验证 3 秒超时与并发行为，不依赖外网。
 */

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LATENCY_TIMEOUT_MS, measureLatency } from '../src/nodes.ts'
import { TOOL_TIMEOUT_MS } from '../src/tools.ts'
import { createFakeHost } from './fake-host.mjs'
import { check, checkEqual, finish } from './helpers.mjs'
import { freePorts } from './net-utils.mjs'

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve(server.address().port)
    })
  })
}

function connectWithTimeout(port, timeoutMs) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(null)
    }, timeoutMs)
    socket.once('connect', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(socket)
    })
    socket.once('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(null)
    })
  })
}

/** 启动一个 backlog=1 的 TCP 监听器，就绪后阻塞其事件循环，让后续握手排不进去。 */
function startBlockedListener() {
  return new Promise((resolve, reject) => {
    const script = [
      "const net = require('node:net')",
      "const fs = require('node:fs')",
      'const server = net.createServer(() => {})',
      "server.listen({ host: '127.0.0.1', port: 0, backlog: 1 }, () => {",
      "  fs.writeSync(1, JSON.stringify({ port: server.address().port }) + '\\n')",
      '  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000)',
      '})',
    ].join('\n')
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill('SIGKILL')
      reject(error)
    }
    const timer = setTimeout(() => fail(new Error(`阻塞监听器没有就绪：${err || out}`)), 3000)
    child.stderr.on('data', (chunk) => { err += String(chunk) })
    child.stdout.on('data', (chunk) => {
      if (settled) return
      out += String(chunk)
      const newline = out.indexOf('\n')
      if (newline === -1) return
      settled = true
      clearTimeout(timer)
      let port
      try {
        port = JSON.parse(out.slice(0, newline)).port
      } catch (error) {
        child.kill('SIGKILL')
        reject(error)
        return
      }
      resolve({
        port,
        async close() {
          if (child.exitCode !== null || child.signalCode !== null) return
          const exited = once(child, 'exit')
          child.kill('SIGKILL')
          await exited
        },
      })
    })
    child.once('error', fail)
    child.once('exit', (code) => {
      if (!settled) fail(new Error(`阻塞监听器提前退出（code ${code}）：${err}`))
    })
  })
}

function nodeFor(port, name) {
  return {
    id: `local-${name}`,
    name,
    tag: `local-${name}`,
    protocol: 'vless',
    server: '127.0.0.1',
    port,
    addedAt: 0,
  }
}

console.log('latency: 单节点探测定时与取消')

checkEqual(LATENCY_TIMEOUT_MS, 3_000, '单节点延迟测试时限为 3 秒')
checkEqual(TOOL_TIMEOUT_MS, 30_000, '工具级超时为 30 秒')
check(LATENCY_TIMEOUT_MS < TOOL_TIMEOUT_MS, '单节点时限小于工具级时限')

const normalServer = createNetServer((socket) => { socket.end() })
const normalPort = await listen(normalServer)
const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-latency-'))
process.env.DSH_HOME = home
const blocked = await startBlockedListener()
const fillers = []
let host

try {
  const reachable = await measureLatency(nodeFor(normalPort, '本地可达'))
  checkEqual(reachable.ok, true, '可达节点握手成功')
  checkEqual(reachable.name, '本地可达', '成功结果带节点名字')
  check(typeof reachable.ms === 'number' && reachable.ms >= 0, '成功结果带握手耗时')

  const closedPort = (await freePorts(1))[0]
  const refused = await measureLatency(nodeFor(closedPort, '拒绝连接'))
  checkEqual(refused.ok, false, '拒绝连接立即判失败')
  check(typeof refused.error === 'string' && refused.error.length > 0, '拒绝连接带错误原因')
  checkEqual(refused.name, '拒绝连接', '失败结果带节点名字')

  // 预占接受队列；一旦某次连接超时，队列已满，后续探测都会阻塞在握手上。
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const socket = await connectWithTimeout(blocked.port, 80)
    if (socket === null) break
    fillers.push(socket)
  }
  check(fillers.length >= 1, '阻塞监听器的接受队列已占满')

  const shortStarted = Date.now()
  const shortTimeout = await measureLatency(nodeFor(blocked.port, '短超时'), 150)
  const shortElapsed = Date.now() - shortStarted
  checkEqual(shortTimeout.ok, false, '阻塞握手在超时后判失败')
  checkEqual(shortTimeout.error, '连接超时（150ms）', '超时错误写明毫秒数')
  check(shortElapsed >= 120 && shortElapsed < 1200, '按配置的绝对时限结束探测')

  const abortController = new AbortController()
  const abortStarted = Date.now()
  const abortPending = measureLatency(nodeFor(blocked.port, '在途取消'), LATENCY_TIMEOUT_MS, abortController.signal)
  setTimeout(() => abortController.abort(new Error('单节点测延迟已取消')), 50)
  let abortError
  try {
    await abortPending
  } catch (error) {
    abortError = error
  }
  checkEqual(abortError?.message, '单节点测延迟已取消', '在途探测按取消原因拒绝')
  check(Date.now() - abortStarted < 800, '取消后立即结束，不等满 3 秒')

  console.log('latency: 工具并发与 30 秒外层余量')

  const { apply } = await import('../index.ts')
  host = createFakeHost()
  const [socksPort, httpPort] = await freePorts(2)
  await apply(host.ctx, { socksPort, httpPort, autoStart: false })
  const tool = host.tools.get('proxy_latency_test')

  const emptyTool = await tool.execute({})
  checkEqual(emptyTool.results, [], '没有节点时返回空结果')
  checkEqual(emptyTool.message, '还没有节点', '没有节点时说明原因')
  const emptyEndpoint = await host.call('POST', '/latency', {})
  checkEqual(emptyEndpoint.json.results, [], 'HTTP 测延迟同样返回空结果')
  checkEqual(emptyEndpoint.json.message, '还没有节点', 'HTTP 测延迟同样说明原因')

  const names = ['阻塞一', '本地可达', '阻塞二', '阻塞三']
  const lines = names.map((name, index) => {
    const uuid = `0000000${index + 1}-2222-3333-4444-555555555555`
    const port = index === 1 ? normalPort : blocked.port
    return `vless://${uuid}@127.0.0.1:${port}?security=tls&sni=example.com#${name}`
  })
  const imported = await host.call('POST', '/subscription', { text: lines.join('\n'), name: 'latency' })
  checkEqual(imported.json.added, 4, '导入三个阻塞节点和一个可达节点')

  const started = Date.now()
  const result = await tool.execute({})
  const elapsed = Date.now() - started
  checkEqual(result.results.map((entry) => entry.name), names, '并发结果保持节点顺序')
  checkEqual(result.results.length, 4, '返回全部节点的结果')
  checkEqual(result.message, '4 个节点：1 个 TCP 握手成功', '汇总成功数量')

  const [blockedFirst, reachableResult, blockedSecond, blockedThird] = result.results
  checkEqual(blockedFirst.ok, false, '第一个阻塞节点判失败')
  checkEqual(blockedFirst.error, '连接超时（3000ms）', '阻塞节点报告 3 秒超时')
  checkEqual(reachableResult.ok, true, '可达节点判成功')
  check(typeof reachableResult.ms === 'number' && reachableResult.ms >= 0, '可达节点带延迟数值')
  checkEqual(blockedSecond.ok, false, '第二个阻塞节点判失败')
  checkEqual(blockedSecond.error, '连接超时（3000ms）', '第二个阻塞节点报告 3 秒超时')
  checkEqual(blockedThird.ok, false, '第三个阻塞节点判失败')
  checkEqual(blockedThird.error, '连接超时（3000ms）', '第三个阻塞节点报告 3 秒超时')
  check(elapsed >= 2700, '等待到单节点 3 秒超时')
  check(elapsed < TOOL_TIMEOUT_MS, '全部逐节点结果在外层 30 秒工具超时前返回')

  const byName = await host.call('POST', '/latency', { nodes: ['本地可达'] })
  checkEqual(byName.json.results.length, 1, 'HTTP 接口按节点名字定位')
  checkEqual(byName.json.results[0].name, '本地可达', 'HTTP 测延迟返回节点名字')
  checkEqual(byName.json.results[0].ok, true, 'HTTP 测延迟能测到可达节点')

  const unknownTool = await tool.execute({ nodes: ['不存在的节点'] })
  checkEqual(unknownTool.results, [], '工具对未知节点返回空结果')
  checkEqual(unknownTool.message, '没有匹配的节点', '工具对未知节点说明原因')
  const unknownEndpoint = await host.call('POST', '/latency', { nodes: ['不存在的节点'] })
  checkEqual(unknownEndpoint.json.results, [], 'HTTP 接口对未知节点返回空结果')
  checkEqual(unknownEndpoint.json.message, '没有匹配的节点', 'HTTP 接口对未知节点说明原因')

  const batchAbort = new AbortController()
  const batchStarted = Date.now()
  const batchPending = tool.execute({ nodes: ['阻塞一', '阻塞二'] }, { signal: batchAbort.signal })
  setTimeout(() => batchAbort.abort(new Error('并发测延迟已取消')), 100)
  let batchError
  try {
    await batchPending
  } catch (error) {
    batchError = error
  }
  checkEqual(batchError?.message, '并发测延迟已取消', '并发批次在途取消按原因拒绝')
  check(Date.now() - batchStarted < 1000, '并发批次取消后立即结束')
} finally {
  for (const socket of fillers) socket.destroy()
  for (const dispose of host?.disposers.reverse() ?? []) {
    try {
      await dispose()
    } catch (error) {
      console.error(`  ✗ 清理时出错：${error.message}`)
    }
  }
  await blocked.close()
  await new Promise((resolve) => normalServer.close(resolve))
  rmSync(home, { recursive: true, force: true })
}

finish('latency')
