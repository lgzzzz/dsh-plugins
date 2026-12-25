import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { resolveConfig } from '../src/config.ts'
import { registerApi } from '../src/http.ts'
import { ReverseProxy } from '../src/proxy.ts'

/** 发一个请求并读完响应。 */
function request(port, path, method) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method }, (response) => {
      const chunks = []
      response.on('data', (chunk) => {
        chunks.push(chunk)
      })
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({
          status: response.statusCode,
          json: text === '' ? null : JSON.parse(text),
        })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

test('面板 API：状态、停止与启动 / 重启', { timeout: 10_000 }, async (t) => {
  const proxy = new ReverseProxy(resolveConfig({ listenPort: 0, targetPort: 1 }))
  await proxy.start()

  let handler = null
  const ctx = {
    webServer: {
      register(route) {
        handler = route.handler
        return () => {
          handler = null
        }
      },
    },
  }

  const dispose = registerApi(ctx, proxy)
  const api = createServer((incoming, outgoing) => {
    void handler(incoming, outgoing)
  })
  await new Promise((resolve, reject) => {
    api.once('error', reject)
    api.listen(0, '127.0.0.1', () => {
      api.off('error', reject)
      resolve()
    })
  })
  const apiPort = api.address().port

  t.after(async () => {
    dispose()
    await new Promise((resolve) => {
      api.close(() => {
        resolve()
      })
      api.closeAllConnections()
    })
    await proxy.stop()
  })

  const state = await request(apiPort, '/reverse-proxy-api/state', 'GET')
  assert.equal(state.status, 200)
  assert.equal(state.json.phase, 'running')

  const stopped = await request(apiPort, '/reverse-proxy-api/stop', 'POST')
  assert.equal(stopped.status, 200)
  assert.equal(stopped.json.phase, 'stopped')
  assert.deepEqual(stopped.json.addresses, [])
  assert.equal(proxy.status().phase, 'stopped')

  // 停止后再停一次仍然成功，便于面板重复点击。
  const stoppedAgain = await request(apiPort, '/reverse-proxy-api/stop', 'POST')
  assert.equal(stoppedAgain.status, 200)
  assert.equal(stoppedAgain.json.phase, 'stopped')

  const restarted = await request(apiPort, '/reverse-proxy-api/restart', 'POST')
  assert.equal(restarted.status, 200)
  assert.equal(restarted.json.phase, 'running')

  const wrongMethod = await request(apiPort, '/reverse-proxy-api/stop', 'GET')
  assert.equal(wrongMethod.status, 405)

  const unknown = await request(apiPort, '/reverse-proxy-api/nope', 'POST')
  assert.equal(unknown.status, 404)
})
