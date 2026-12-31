#!/usr/bin/env node
/**
 * 探测测试用的假内核：只实现 probe 需要的契约 —— `version`、`-test` 与
 * `-config <file>` 常驻代理。
 *
 * 每个入站按 routing.rules 的 inboundTag 找到对应 outbound，再按 outbound 节点地址
 * 前缀决定行为：
 *   close.*      立即断开连接（连接失败）
 *   hang.*       接受连接但不响应（超时 / 取消测试）
 *   http500.*    直接返回 HTTP 500
 *   connect502.* CONNECT 与普通请求都返回 HTTP 502
 *   其它         正常转发：CONNECT 打隧道到目标，GET 经 http.request 转发到绝对 URL
 *
 * `FAKE_PROBE_XRAY_START_DELAY_MS` 让监听前多等一会儿（并发测试制造重叠窗口）；
 * `FAKE_PROBE_XRAY_PID_FILE` 写进程 pid（取消测试确认临时内核被杀掉）。
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'

const argv = process.argv.slice(2)

if (argv.includes('version')) {
  console.log('Xray 0.0.0-fake-probe (fake probe xray for dsh-proxy-routing tests)')
  process.exit(0)
}
if (argv.includes('-test')) {
  console.log('Configuration OK.')
  process.exit(0)
}

const configIndex = argv.indexOf('-config')
if (configIndex === -1 || argv[configIndex + 1] === undefined) {
  console.error('fake probe xray: missing -config')
  process.exit(2)
}
const config = JSON.parse(readFileSync(argv[configIndex + 1], 'utf8'))
const inbounds = Array.isArray(config.inbounds) ? config.inbounds : []
const outbounds = new Map(
  (Array.isArray(config.outbounds) ? config.outbounds : []).map((outbound) => [outbound.tag, outbound]),
)
const outboundByInbound = new Map()
for (const rule of Array.isArray(config.routing?.rules) ? config.routing.rules : []) {
  for (const tag of Array.isArray(rule.inboundTag) ? rule.inboundTag : []) {
    outboundByInbound.set(tag, rule.outboundTag)
  }
}

function markerFor(inboundTag) {
  const outbound = outbounds.get(outboundByInbound.get(inboundTag))
  const settings = outbound?.settings ?? {}
  const entry = Array.isArray(settings.vnext) ? settings.vnext[0] : Array.isArray(settings.servers) ? settings.servers[0] : undefined
  return String(entry?.address ?? '')
}

const sockets = new Set()
const servers = []
const track = (socket) => {
  sockets.add(socket)
  socket.on('close', () => sockets.delete(socket))
  socket.on('error', () => {})
}

function attachProxy(server, marker) {
  server.on('request', (req, res) => {
    if (marker.startsWith('close.')) {
      req.socket.destroy()
      return
    }
    if (marker.startsWith('hang.')) return
    if (marker.startsWith('http500.') || marker.startsWith('connect502.')) {
      const status = marker.startsWith('http500.') ? 500 : 502
      res.writeHead(status, { connection: 'close', 'content-length': '0' })
      res.end()
      return
    }
    let target
    try {
      target = new URL(req.url)
    } catch {
      res.writeHead(400, { connection: 'close', 'content-length': '0' })
      res.end()
      return
    }
    const upstream = httpRequest(
      {
        hostname: target.hostname,
        port: target.port === '' ? 80 : Number(target.port),
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: { Host: target.host, Connection: 'close' },
        agent: false,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, { ...upstreamRes.headers, connection: 'close' })
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { connection: 'close', 'content-length': '0' })
      if (!res.writableEnded) res.end()
    })
    req.on('error', () => upstream.destroy())
    req.pipe(upstream)
  })

  server.on('connect', (req, clientSocket, head) => {
    track(clientSocket)
    if (marker.startsWith('close.')) {
      clientSocket.destroy()
      return
    }
    if (marker.startsWith('hang.')) return
    if (marker.startsWith('http500.') || marker.startsWith('connect502.')) {
      const status = marker.startsWith('http500.') ? '500 Internal Server Error' : '502 Bad Gateway'
      clientSocket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
      return
    }
    const colon = req.url.lastIndexOf(':')
    if (colon === -1) {
      clientSocket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
      return
    }
    let host = req.url.slice(0, colon)
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
    const port = Number(req.url.slice(colon + 1))
    const upstream = netConnect({ host, port }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length > 0) upstream.write(head)
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })
    track(upstream)
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
    clientSocket.on('close', () => upstream.destroy())
    upstream.on('close', () => clientSocket.destroy())
  })

  server.on('clientError', (_error, socket) => socket.destroy())
}

const startDelay = Number(process.env.FAKE_PROBE_XRAY_START_DELAY_MS ?? '')
if (Number.isFinite(startDelay) && startDelay > 0) {
  await new Promise((resolve) => setTimeout(resolve, startDelay))
}

try {
  for (const inbound of inbounds) {
    if (!inbound || !Number.isInteger(inbound.port)) continue
    const server = createHttpServer()
    server.headersTimeout = 0
    server.requestTimeout = 0
    server.keepAliveTimeout = 60_000
    server.on('connection', track)
    attachProxy(server, markerFor(inbound.tag))
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(inbound.port, inbound.listen ?? '127.0.0.1', resolve)
    })
    servers.push(server)
  }
} catch (error) {
  console.error(`fake probe xray: listen failed: ${error.message}`)
  process.exit(1)
}

console.log(`fake probe xray: listening on ${inbounds.map((inbound) => inbound.port).join(', ')}`)
if (typeof process.env.FAKE_PROBE_XRAY_PID_FILE === 'string' && process.env.FAKE_PROBE_XRAY_PID_FILE !== '') {
  try {
    writeFileSync(process.env.FAKE_PROBE_XRAY_PID_FILE, String(process.pid))
  } catch {
    // 忽略 pid 文件写入失败。
  }
}

const stop = () => {
  for (const socket of sockets) socket.destroy()
  for (const server of servers) server.close()
  process.exit(0)
}
process.on('SIGTERM', stop)
process.on('SIGINT', stop)
