#!/usr/bin/env node
/**
 * 测试用的假内核：只模拟插件依赖的 CLI 契约 —— `version`、`-test -config`、
 * 监听入站端口的常驻进程。配置里可用顶层 `__fake` 控制行为：
 *
 *   "__fake": { "failTest": true }   → -test 退出码 1
 *   "__fake": { "failStart": true }  → 启动时退出码 1（-test 仍通过）
 *   "__fake": { "accessLine": "…" }  → 写进 `log.access` 的访问日志行（默认一条直连）
 *   "__fake": { "crashAfterMs": 400 } → 起来 400ms 后自己退出（看门狗测试用）
 *
 * 常驻进程会把 pid 写进 `FAKE_XRAY_PID_FILE`：看门狗测试用它对内核发 SIGKILL，
 * 模拟一次真实的崩溃（SIGKILL 不被下面的 SIGTERM 处理器吞掉）。
 *
 * `FAKE_XRAY_START_DELAY_MS` 让监听端口前的启动阶段多等一会儿（只在真正启动时常驻，
 * `version` 与 `-test` 不受影响）：验证内核 `starting` 期间的临时规则变更不会丢。
 *
 * 配置了 `log.access` 时，正常启动会追加一行访问日志，用来验证插件的文件尾随；
 * 真实 xray 的访问日志格式见 src/access.ts 顶部注释。
 */

import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'

const argv = process.argv.slice(2)

if (argv.includes('version')) {
  console.log('Xray 0.0.0-fake (fake xray for dsh-proxy-routing tests)')
  process.exit(0)
}

const configIndex = argv.indexOf('-config')
if (configIndex === -1 || argv[configIndex + 1] === undefined) {
  console.error('fake xray: missing -config')
  process.exit(2)
}

const config = JSON.parse(readFileSync(argv[configIndex + 1], 'utf8'))
const fake = typeof config.__fake === 'object' && config.__fake !== null ? config.__fake : {}
const testing = argv.includes('-test')

if (testing) {
  if (fake.failTest === true) {
    console.error(`fake xray: configuration rejected (${fake.reason ?? 'synthetic test failure'})`)
    process.exit(1)
  }
  console.log('Configuration OK.')
  process.exit(0)
}

if (fake.failStart === true) {
  console.error(`fake xray: failed to start (${fake.reason ?? 'synthetic start failure'})`)
  process.exit(1)
}

// 访问日志：插件按 `log.access` 尾随这个文件。
if (typeof config.log === 'object' && config.log !== null && typeof config.log.access === 'string' && config.log.access !== '') {
  const rules = Array.isArray(config.routing?.rules) ? config.routing.rules : []
  const outboundTag = rules[rules.length - 1]?.outboundTag ?? 'direct'
  const line = typeof fake.accessLine === 'string'
    ? fake.accessLine
    : `2026/01/01 00:00:00.000000 from tcp:127.0.0.1:2 accepted tcp:example.com:443 [socks -> ${outboundTag}]`
  try {
    appendFileSync(config.log.access, `${line}\n`)
  } catch (error) {
    console.error(`fake xray: 写访问日志失败：${error.message}`)
  }
}

// starting 窗口：真正启动时先等一会儿再监听端口，给测试留出「内核正在启动」的时段。
const startDelay = Number(process.env.FAKE_XRAY_START_DELAY_MS ?? '')
if (Number.isFinite(startDelay) && startDelay > 0) {
  await new Promise((resolve) => setTimeout(resolve, startDelay))
}

const ports = Array.isArray(config.inbounds)
  ? config.inbounds.map((inbound) => inbound.port).filter((port) => Number.isInteger(port))
  : []
const servers = ports.map((port) => createServer((socket) => socket.destroy()).listen(port, '127.0.0.1'))
console.log(`fake xray: listening on ${ports.join(', ')}`)

// 让测试能定位到这一个进程并 SIGKILL 它（模拟崩溃，而不是有序停止）。
if (typeof process.env.FAKE_XRAY_PID_FILE === 'string' && process.env.FAKE_XRAY_PID_FILE !== '') {
  try {
    writeFileSync(process.env.FAKE_XRAY_PID_FILE, String(process.pid))
  } catch (error) {
    console.error(`fake xray: 写 pid 文件失败：${error.message}`)
  }
}

const stop = () => {
  for (const server of servers) server.close()
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)

// 崩溃模拟：看门狗测试要的是「进程自己没了」，所以走 exit 而不是 respond 失败。
if (Number.isInteger(fake.crashAfterMs) && fake.crashAfterMs >= 0) {
  setTimeout(() => {
    for (const server of servers) server.close()
    console.error('fake xray: simulated crash')
    process.exit(9)
  }, fake.crashAfterMs).unref()
}
