#!/usr/bin/env node
/**
 * 真实 5 主机采集脚本（不在 node --test 自动发现范围内，手动运行：npm run test:real）。
 *
 * 走插件实际运行路径：默认配置 + 本机 ssh（BatchMode=yes）子进程 + HostMonitor，
 * 采集 node1–node5 的在线状态、CPU、内存、磁盘与温度。离线主机不终止脚本，
 * 如实记录到结果文件并打印；至少一台在线时退出码为 0，全部离线时为 1。
 * 结果保存到 test/real-hosts-result.json。
 */

import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveConfig } from '../src/host/config.js'
import { createSshProber } from '../src/host/ssh-prober.js'
import { HostMonitor } from '../src/host/monitor.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const RESULT_FILE = path.join(HERE, 'real-hosts-result.json')

async function main() {
  const config = resolveConfig({})
  const prober = createSshProber({ timeoutMs: config.timeoutMs })
  const monitor = new HostMonitor({
    hosts: config.hosts,
    intervalMs: config.intervalMs,
    timeoutMs: config.timeoutMs,
    prober,
  })
  let snapshot
  try {
    snapshot = await monitor.refresh()
  } finally {
    monitor.dispose()
  }

  const capturedAt = new Date().toISOString()
  const summary = snapshot.hosts.map(host => ({
    id: host.id,
    name: host.name,
    host: host.host,
    address: host.address,
    online: host.online,
    checkedAt: host.checkedAt,
    sampledAt: host.sampledAt,
    latencyMs: host.latencyMs,
    error: host.error,
    hostname: host.hostname,
    os: host.os,
    kernel: host.kernel,
    cpuUsagePercent: host.cpu?.usagePercent ?? null,
    cpuCores: host.cpu?.cores ?? null,
    memoryUsagePercent: host.memory?.usagePercent ?? null,
    diskCount: host.disks.length,
    temperatureCount: host.temperatures.length,
  }))
  const online = summary.filter(item => item.online === true)
  const offline = summary.filter(item => item.online !== true)

  console.log('真实主机采集（' + capturedAt + '）')
  console.log('在线 ' + online.length + ' / ' + summary.length + (offline.length > 0 ? '，离线/失败：' + offline.map(item => item.id).join(', ') : ''))
  for (const item of summary) {
    if (item.online === true) {
      console.log('- ' + item.id + ' (' + item.name + ' / ' + item.address + '): online=true latency=' + item.latencyMs + 'ms hostname=' + item.hostname + ' os=' + JSON.stringify(item.os) + ' cpu=' + item.cpuUsagePercent + '% cores=' + item.cpuCores + ' mem=' + item.memoryUsagePercent + '% disks=' + item.diskCount + ' temps=' + item.temperatureCount)
    } else {
      console.log('- ' + item.id + ' (' + item.name + ' / ' + item.address + '): online=' + item.online + ' error=' + JSON.stringify(item.error))
    }
  }
  const full = {
    capturedAt,
    intervalMs: config.intervalMs,
    timeoutMs: config.timeoutMs,
    refreshedAt: snapshot.refreshedAt,
    onlineCount: online.length,
    offlineCount: offline.length,
    summary,
    hosts: snapshot.hosts,
  }
  await writeFile(RESULT_FILE, JSON.stringify(full, null, 2) + '\n', 'utf8')
  console.log('结果已保存：' + RESULT_FILE)
  if (online.length === 0) process.exitCode = 1
}

main().catch((error) => {
  console.error('真实主机采集失败：' + (error instanceof Error ? error.stack ?? error.message : String(error)))
  process.exitCode = 1
})
