import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { resolveConfig } from '../src/config.ts'
import { ReverseProxy } from '../src/proxy.ts'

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

/** 发一个普通 HTTP 请求。 */
function request(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path,
      method,
      headers,
    }, (response) => {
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
    })
    req.on('error', reject)
    req.end(body)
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
