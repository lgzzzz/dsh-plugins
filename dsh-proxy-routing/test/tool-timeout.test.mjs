/**
 * 工具执行超时：工具声明的协作式超时真的能让在途操作尽快收尾。
 *
 * 用替身宿主 + 本地子进程跑插件真实装配；`-test` 子进程被换成长睡眠，
 * 验证取消时会被终止、规则写入回滚，而不是等它自然结束。
 */

import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LATENCY_TIMEOUT_MS } from '../src/probe.ts'
import { SUBSCRIPTION_FETCH_TIMEOUT_MS } from '../src/service.ts'
import { TOOL_TIMEOUT_MS } from '../src/tools.ts'
import { createFakeHost } from './fake-host.mjs'
import { check, checkEqual, finish } from './helpers.mjs'
import { localSubprocess } from './local-subprocess.mjs'
import { freePorts } from './net-utils.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const home = mkdtempSync(join(tmpdir(), 'dsh-proxy-tool-timeout-'))
process.env.DSH_HOME = home
const fakeBinary = join(home, 'fake-xray')
copyFileSync(new URL('./fixtures/fake-xray.mjs', import.meta.url), fakeBinary)
chmodSync(fakeBinary, 0o755)

const base = localSubprocess()
const runtime = {
  ...base,
  spawn(spec) {
    if (spec.argv.includes('-test')) {
      return base.spawn({
        ...spec,
        argv: [process.execPath, '-e', 'setTimeout(() => {}, 10_000)'],
      })
    }
    return base.spawn(spec)
  },
}

const { apply } = await import('../index.ts')
const host = createFakeHost({ subprocess: runtime })
const [socksPort, httpPort] = await freePorts(2)
await apply(host.ctx, { coreBinary: fakeBinary, socksPort, httpPort, autoStart: false })

let slowServer
let abortedFetch = false

try {
  console.log('tool-timeout: 声明')

  checkEqual(TOOL_TIMEOUT_MS, 30_000, '协作式超时预算为 30 秒')
  checkEqual(LATENCY_TIMEOUT_MS, 5_000, '单节点延迟测试时限为 5 秒')
  check(LATENCY_TIMEOUT_MS < TOOL_TIMEOUT_MS, '单节点时限小于工具级时限，逐节点结果能在外层超时前返回')
  check(SUBSCRIPTION_FETCH_TIMEOUT_MS < TOOL_TIMEOUT_MS, '订阅抓取时限小于工具级时限，慢抓取由插件自身超时收尾')
  checkEqual([...host.tools.values()].length, 11, '十一个工具全部注册')
  check([...host.tools.values()].every((tool) => tool.timeoutMs === TOOL_TIMEOUT_MS), '每个工具都带 timeoutMs')

  // 等启动流程把内核二进制解析完，避免测试期间并发 spawn `xray version`。
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const logs = await host.call('GET', '/logs?limit=100')
    if (logs.json.lines.some((line) => line.text.includes('内核：'))) break
    await sleep(50)
  }

  console.log('tool-timeout: 订阅下载可取消')

  slowServer = createServer(() => {})
  await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve))
  const slowPort = slowServer.address().port
  const fetchController = new AbortController()
  const fetchStarted = Date.now()
  const fetchPending = host.tools.get('proxy_subscription_add').execute(
    { url: `http://127.0.0.1:${slowPort}/sub`, name: 'slow' },
    { signal: fetchController.signal },
  )
  setTimeout(() => fetchController.abort(new Error('取订阅超时')), 50)
  try {
    await fetchPending
  } catch (error) {
    abortedFetch = error.message === '取订阅超时'
  }
  check(abortedFetch, '下载被取消时工具按取消原因拒绝')
  check(Date.now() - fetchStarted < 2000, '取订阅取消后很快返回')
  slowServer.closeAllConnections()
  await new Promise((resolve) => slowServer.close(resolve))
  slowServer = undefined

  console.log('tool-timeout: 延迟测试可取消')

  const latencyController = new AbortController()
  latencyController.abort(new Error('测延迟已取消'))
  let latencyError
  try {
    await host.tools.get('proxy_latency_test').execute({}, { signal: latencyController.signal })
  } catch (error) {
    latencyError = error
  }
  checkEqual(latencyError?.message, '测延迟已取消', '已取消的延迟测试立即拒绝')

  console.log('tool-timeout: 规则写入可取消并回滚')

  const imported = await host.call('POST', '/subscription', {
    text: 'vless://11111111-2222-3333-4444-555555555555@127.0.0.1:443?security=tls&sni=example.com#timeout-node',
    name: 'timeout',
  })
  checkEqual(imported.json.added, 1, '导入一个节点用于应用配置')

  const writeController = new AbortController()
  const writeStarted = Date.now()
  const writePending = host.tools.get('proxy_routing_write').execute(
    {
      mode: 'replace',
      routing: {
        default: 'direct',
        rules: [{ id: 'slow-test', match: { domain: ['domain:slow.example'] }, out: 'direct' }],
      },
    },
    { signal: writeController.signal },
  )
  setTimeout(() => writeController.abort(new Error('写入超时')), 100)
  let writeError
  try {
    await writePending
  } catch (error) {
    writeError = error
  }
  checkEqual(writeError?.message, '写入超时', '写入取消原因透传')
  check(Date.now() - writeStarted < 3000, '在途的内核校验被终止，不等它自然结束')
  const state = await host.call('GET', '/state')
  checkEqual(state.json.routing.rules.length, 0, '取消后规则回滚到写入前')
} finally {
  if (slowServer !== undefined) {
    slowServer.closeAllConnections()
    await new Promise((resolve) => slowServer.close(resolve))
  }
  for (const dispose of host.disposers.reverse()) {
    try {
      await dispose()
    } catch (error) {
      console.error(`  ✗ 清理时出错：${error.message}`)
    }
  }
  rmSync(home, { recursive: true, force: true })
}

finish('tool-timeout')
