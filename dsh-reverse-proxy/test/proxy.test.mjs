import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect as tlsConnect } from 'node:tls'
import { resolveConfig } from '../src/config.ts'
import { ReverseProxy } from '../src/proxy.ts'
import { fingerprintOf } from '../src/upstream.ts'

/** 生成一对一次性自签证书；openssl 不可用时这些用例直接跳过。 */
function certificates(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-reverse-proxy-'))
  t.after(() => {
    rmSync(directory, { recursive: true, force: true })
  })
  const make = (name) => {
    const keyFile = join(directory, `${name}.key`)
    const certFile = join(directory, `${name}.pem`)
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyFile, '-out', certFile, '-days', '30',
      '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost',
    ], { stdio: 'ignore' })
    return { certFile, keyFile, cert: readFileSync(certFile) }
  }
  try {
    return { upstream: make('upstream'), listen: make('listen') }
  } catch {
    t.skip('openssl 不可用，跳过 TLS 用例')
    return null
  }
}

/** 启动一个监听随机端口的服务器。 */
async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return server.address().port
}

/** 关闭服务器并断开残留连接。 */
async function close(server) {
  if (server === null) return
  await new Promise((resolve) => {
    server.close(() => {
      resolve()
    })
    server.closeAllConnections?.()
  })
}

/** 上游是 HTTPS 时必须显式给校验方式，这里统一用指纹钉住给定的证书。 */
async function pinnedConfig(port, certFile, overrides = {}) {
  return resolveConfig({
    listenPort: 0,
    targetPort: port,
    targetProtocol: 'https',
    targetVerify: 'fingerprint',
    fingerprintSha256: await fingerprintOf(certFile),
    ...overrides,
  }, { host: '127.0.0.1', port, protocol: 'https' })
}

/** 发一个普通请求；协议由 `secure` 决定，可选信任一份 CA。 */
function request(port, path, { method = 'GET', headers = {}, body, secure = false, ca } = {}) {
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, path, method, headers }
    const req = secure
      ? httpsRequest({ ...options, rejectUnauthorized: ca !== undefined, ca }, (response) => {
        collect(response, resolve)
      })
      : httpRequest(options, (response) => {
        collect(response, resolve)
      })
    req.on('error', reject)
    req.end(body)
  })
}

/** 读完一个响应。 */
function collect(response, resolve) {
  const chunks = []
  response.on('data', (chunk) => {
    chunks.push(chunk)
  })
  response.on('end', () => {
    resolve({
      status: response.statusCode,
      headers: response.headers,
      body: Buffer.concat(chunks).toString('utf8'),
    })
  })
}

/** 取一个当前空闲的端口。 */
async function freePort() {
  const server = createHttpServer()
  const port = await listen(server)
  await close(server)
  return port
}

test('HTTP 转发：路径、查询、请求体、Host / Origin / Forwarded', { timeout: 10_000 }, async (t) => {
  const upstream = createHttpServer((req, response) => {
    const chunks = []
    req.on('data', (chunk) => {
      chunks.push(chunk)
    })
    req.on('end', () => {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
  })
  const targetPort = await listen(upstream)
  const proxy = new ReverseProxy(resolveConfig({ listenPort: 0, targetPort }))
  await proxy.start()
  t.after(async () => {
    await proxy.stop()
    await close(upstream)
  })

  const proxyPort = proxy.status().listen.port
  const incomingHost = `192.168.1.20:${proxyPort}`
  const response = await request(proxyPort, '/echo?x=1', {
    method: 'POST',
    headers: {
      host: incomingHost,
      origin: `http://192.168.1.20:${proxyPort}`,
      cookie: 'dsh-auth=a.b.c',
      'x-forwarded-for': '1.2.3.4',
      'content-type': 'text/plain',
    },
    body: 'hello upstream',
  })

  assert.equal(response.status, 200)
  const seen = JSON.parse(response.body)
  assert.equal(seen.method, 'POST')
  assert.equal(seen.url, '/echo?x=1')
  assert.equal(seen.body, 'hello upstream')
  assert.equal(seen.headers.host, `127.0.0.1:${targetPort}`)
  assert.equal(seen.headers.origin, `http://127.0.0.1:${targetPort}`)
  assert.equal(seen.headers['x-forwarded-host'], incomingHost)
  assert.equal(seen.headers['x-forwarded-for'], '127.0.0.1')
  assert.equal(seen.headers['x-forwarded-proto'], 'http')
  assert.equal(seen.headers.cookie, 'dsh-auth=a.b.c')
  assert.equal(proxy.status().counters.requests, 1)
})

test('绝对 Location 改写回代理地址', { timeout: 10_000 }, async (t) => {
  const upstream = createHttpServer((req, response) => {
    response.writeHead(302, { location: `http://127.0.0.1:${req.socket.localPort}/next` })
    response.end()
  })
  const targetPort = await listen(upstream)
  const proxy = new ReverseProxy(resolveConfig({ listenPort: 0, targetPort }))
  await proxy.start()
  t.after(async () => {
    await proxy.stop()
    await close(upstream)
  })

  const proxyPort = proxy.status().listen.port
  const response = await request(proxyPort, '/', {
    headers: { host: `192.168.1.20:${proxyPort}` },
  })
  assert.equal(response.status, 302)
  assert.equal(response.headers.location, `http://192.168.1.20:${proxyPort}/next`)
})

test('SSE / 长响应边到边转发，不等待结束', { timeout: 10_000 }, async (t) => {
  let release
  const released = new Promise((resolve) => {
    release = resolve
  })
  let sseResponse = null

  const upstream = createHttpServer((req, response) => {
    if (req.url === '/release') {
      response.end('ok')
      release()
      return
    }
    if (req.url === '/sse') {
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
      })
      response.write('data: one\n\n')
      sseResponse = response
      released.then(() => {
        response.end('data: two\n\n')
      })
      return
    }
    response.statusCode = 404
    response.end()
  })
  const targetPort = await listen(upstream)
  const proxy = new ReverseProxy(resolveConfig({ listenPort: 0, targetPort }))
  await proxy.start()
  t.after(async () => {
    sseResponse?.destroy()
    await proxy.stop()
    await close(upstream)
  })

  const proxyPort = proxy.status().listen.port
  let firstChunk = ''
  let finished = ''
  const firstChunkPromise = new Promise((resolve) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path: '/sse',
      headers: { host: `192.168.1.20:${proxyPort}` },
    }, (response) => {
      response.setEncoding('utf8')
      response.on('data', (chunk) => {
        if (firstChunk === '') {
          firstChunk = chunk
          resolve(chunk)
        }
        finished += chunk
      })
      response.on('end', () => {
        // 全部结束；firstChunkPromise 应该早已 resolve。
        if (firstChunk !== '') resolve(firstChunk)
      })
    })
    req.on('error', (error) => {
      resolve(`error: ${error.message}`)
    })
    req.end()
  })

  const early = await Promise.race([
    firstChunkPromise,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 1500)),
  ])
  assert.equal(early, 'data: one\n\n')

  await request(targetPort, '/release')
  for (let attempt = 0; attempt < 50 && !finished.includes('two'); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  assert.match(finished, /data: two/)
})

test('WebSocket Upgrade 握手与双向字节转发（含 head）', { timeout: 10_000 }, async (t) => {
  let upgradeHeaders = null
  let upstreamSocket = null
  const upstream = createHttpServer()
  upstream.on('upgrade', (req, socket, head) => {
    upgradeHeaders = req.headers
    upstreamSocket = socket
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: test\r\n\r\n',
    )
    if (head.length > 0) socket.write(head)
    socket.on('data', (chunk) => {
      socket.write(chunk)
    })
  })
  const targetPort = await listen(upstream)
  const proxy = new ReverseProxy(resolveConfig({ listenPort: 0, targetPort }))
  await proxy.start()
  t.after(async () => {
    upstreamSocket?.destroy()
    await proxy.stop()
    await close(upstream)
  })

  const proxyPort = proxy.status().listen.port
  const socket = netConnect({ host: '127.0.0.1', port: proxyPort })
  t.after(() => {
    socket.destroy()
  })
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })

  socket.write(
    'GET /api/remote.mux HTTP/1.1\r\n'
    + `Host: 192.168.1.20:${proxyPort}\r\n`
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + 'Sec-WebSocket-Key: abc\r\n'
    + 'Sec-WebSocket-Version: 13\r\n'
    + `Origin: http://192.168.1.20:${proxyPort}\r\n`
    + 'Cookie: dsh-auth=a.b.c\r\n\r\n'
    + 'early',
  )

  let received = ''
  const done = new Promise((resolve, reject) => {
    socket.setEncoding('latin1')
    socket.on('data', (chunk) => {
      received += chunk
      if (received.includes('\r\n\r\n') && received.includes('early')) resolve()
    })
    socket.once('error', reject)
  })
  await Promise.race([
    done,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error(`upgrade timed out: ${received}`)), 2000)),
  ])

  assert.match(received, /^HTTP\/1\.1 101/)
  assert.ok(received.includes('early'))
  assert.equal(upgradeHeaders.host, `127.0.0.1:${targetPort}`)
  assert.equal(upgradeHeaders.origin, `http://127.0.0.1:${targetPort}`)
  assert.equal(upgradeHeaders.cookie, 'dsh-auth=a.b.c')
  assert.equal(upgradeHeaders['x-forwarded-proto'], 'http')
  assert.equal(proxy.status().counters.upgrades, 1)
  assert.equal(proxy.status().counters.activeUpgrades, 1)

  socket.destroy()
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(proxy.status().lastError, null)
})

test('上游不可达返回 502；恢复后成功请求清空最近错误', { timeout: 10_000 }, async (t) => {
  const targetPort = await freePort()
  const proxy = new ReverseProxy(resolveConfig({ listenPort: 0, targetPort }))
  await proxy.start()
  let upstream = null
  t.after(async () => {
    await proxy.stop()
    await close(upstream)
  })

  const response = await request(proxy.status().listen.port, '/')
  assert.equal(response.status, 502)
  assert.match(response.body, /upstream/)
  assert.ok(proxy.status().lastError !== null)

  upstream = createHttpServer((req, res) => {
    res.end('back online')
  })
  await new Promise((resolve, reject) => {
    upstream.once('error', reject)
    upstream.listen(targetPort, '127.0.0.1', () => {
      upstream.off('error', reject)
      resolve()
    })
  })

  const recovered = await request(proxy.status().listen.port, '/')
  assert.equal(recovered.status, 200)
  assert.equal(recovered.body, 'back online')
  assert.equal(proxy.status().lastError, null)
})

test('端口占用进入 error 状态，stop 后可以重新启动', { timeout: 10_000 }, async (t) => {
  const blocker = createHttpServer()
  const port = await listen(blocker)
  const proxy = new ReverseProxy(resolveConfig({ listenHost: '127.0.0.1', listenPort: port, targetPort: 3080 }))
  t.after(async () => {
    await proxy.stop()
    await close(blocker)
  })

  await assert.rejects(() => proxy.start(), /EADDRINUSE|address already in use/i)
  assert.equal(proxy.status().phase, 'error')
  assert.ok(proxy.status().lastError !== null)

  await close(blocker)
  await proxy.restart()
  assert.equal(proxy.status().phase, 'running')
  assert.equal(proxy.status().listen.port, port)
  await proxy.stop()
  assert.equal(proxy.status().phase, 'stopped')
})

test('HTTPS 上游：证书由指纹钉住，转发与 WebSocket 都走 TLS', { timeout: 15_000 }, async (t) => {
  const files = certificates(t)
  if (files === null) return

  const upstream = createHttpsServer({
    cert: files.upstream.cert,
    key: readFileSync(files.upstream.keyFile),
  }, (req, response) => {
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ url: req.url, headers: req.headers }))
  })
  upstream.on('upgrade', (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    socket.on('data', (chunk) => {
      socket.write(chunk)
    })
  })
  const targetPort = await listen(upstream)

  const config = await pinnedConfig(targetPort, files.upstream.certFile)
  const proxy = new ReverseProxy(config, { logger: undefined })
  await proxy.start()
  t.after(async () => {
    await proxy.stop()
    await close(upstream)
  })

  assert.equal(proxy.status().transport.target, 'https')
  assert.equal(proxy.status().transport.verify, 'fingerprint')
  assert.equal(proxy.status().target.origin, `https://127.0.0.1:${targetPort}`)

  const proxyPort = proxy.status().listen.port
  const incomingHost = `192.168.1.20:${proxyPort}`
  const response = await request(proxyPort, '/secure', {
    headers: { host: incomingHost, origin: `http://${incomingHost}` },
  })
  assert.equal(response.status, 200)
  const seen = JSON.parse(response.body)
  assert.equal(seen.url, '/secure')
  assert.equal(seen.headers.host, `127.0.0.1:${targetPort}`)
  // 上游是 TLS，但浏览器到代理这一段是明文：Forwarded 如实说 http。
  assert.equal(seen.headers['x-forwarded-proto'], 'http')
  assert.equal(seen.headers.origin, `https://127.0.0.1:${targetPort}`)

  // WebSocket 也必须完成同一套证书校验后才转发 Upgrade。
  const socket = netConnect({ host: '127.0.0.1', port: proxyPort })
  t.after(() => {
    socket.destroy()
  })
  await new Promise((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  socket.write(
    'GET /api/remote.mux HTTP/1.1\r\n'
    + `Host: ${incomingHost}\r\n`
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n\r\n',
  )
  const first = await new Promise((resolve, reject) => {
    let received = ''
    socket.setEncoding('latin1')
    socket.on('data', (chunk) => {
      received += chunk
      if (received.includes('\r\n\r\n')) resolve(received)
    })
    socket.once('error', reject)
    setTimeout(() => reject(new Error('upgrade timed out')), 4000)
  })
  assert.match(first, /^HTTP\/1\.1 101/)
  assert.equal(proxy.status().counters.upgrades, 1)
})

test('HTTPS 上游证书变化后握手失败，请求返回 502', { timeout: 15_000 }, async (t) => {
  const files = certificates(t)
  if (files === null) return

  // 用上游证书的指纹配置，却连到另一张证书：必须拒绝，不能降级成不校验。
  const upstream = createHttpsServer({
    cert: files.listen.cert,
    key: readFileSync(files.listen.keyFile),
  }, (req, response) => {
    response.end('should not be reached')
  })
  const targetPort = await listen(upstream)
  const config = await resolveConfig({
    listenPort: 0,
    targetPort,
    targetProtocol: 'https',
    targetVerify: 'fingerprint',
    fingerprintSha256: await fingerprintOf(files.upstream.certFile),
  }, { host: '127.0.0.1', port: targetPort, protocol: 'https' })

  const proxy = new ReverseProxy(config)
  await proxy.start()
  t.after(async () => {
    await proxy.stop()
    await close(upstream)
  })

  const response = await request(proxy.status().listen.port, '/')
  assert.equal(response.status, 502)
  assert.match(proxy.status().lastError ?? '', /指纹不匹配/)
})

test('HTTPS 监听：本地 CA 可验证，浏览器拿到 https 访问地址', { timeout: 15_000 }, async (t) => {
  const files = certificates(t)
  if (files === null) return

  const upstream = createHttpServer((req, response) => {
    response.end(`plain upstream ${req.url}`)
  })
  const targetPort = await listen(upstream)
  const config = resolveConfig({
    listenHost: '127.0.0.1',
    listenPort: 0,
    targetPort,
    listenTls: { certFile: files.listen.certFile, keyFile: files.listen.keyFile },
  })
  const proxy = new ReverseProxy(config)
  await proxy.start()
  t.after(async () => {
    await proxy.stop()
    await close(upstream)
  })

  const status = proxy.status()
  assert.equal(status.transport.listen, 'https')
  assert.equal(status.transport.target, 'http')
  assert.equal(status.listen.certFile, files.listen.certFile)
  assert.deepEqual(status.addresses, [`https://127.0.0.1:${status.listen.port}`])

  const response = await request(status.listen.port, '/tls', {
    secure: true,
    ca: files.listen.cert,
    headers: { host: `127.0.0.1:${status.listen.port}` },
  })
  assert.equal(response.status, 200)
  assert.equal(response.body, 'plain upstream /tls')
})

test('上游 TLS 材料读不到时启动失败并给出原因', { timeout: 10_000 }, async () => {
  const config = resolveConfig({
    targetProtocol: 'https',
    targetVerify: 'ca',
    caFile: '/nonexistent/dsh-reverse-proxy-ca.pem',
  })
  const proxy = new ReverseProxy(config)
  await assert.rejects(() => proxy.start(), /读不到 caFile/)
  assert.equal(proxy.status().phase, 'error')
  assert.match(proxy.status().lastError ?? '', /读不到 caFile/)
})
