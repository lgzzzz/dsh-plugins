import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildUpgradeRequest,
  isSameAuthority,
  requestHeaders,
  requestTarget,
  responseHeaders,
  rewriteLocation,
  rewriteOrigin,
} from '../src/headers.ts'

const context = {
  targetAuthority: '127.0.0.1:3080',
  targetOrigin: 'http://127.0.0.1:3080',
  incomingHost: '192.168.1.20:8080',
  remoteAddress: '192.168.1.20',
}

test('requestTarget 归一化绝对 URL', () => {
  assert.equal(requestTarget('/a/b?x=1'), '/a/b?x=1')
  assert.equal(requestTarget('http://example.test/a/b?x=1'), '/a/b?x=1')
  assert.equal(requestTarget(undefined), '/')
})

test('同源判断按 Host 归一化', () => {
  assert.equal(isSameAuthority('http://192.168.1.20:8080', '192.168.1.20:8080'), true)
  assert.equal(isSameAuthority('https://192.168.1.20:8080', '192.168.1.20:8080'), true)
  assert.equal(isSameAuthority('http://192.168.1.20:8081', '192.168.1.20:8080'), false)
  assert.equal(isSameAuthority('not a url', '192.168.1.20:8080'), false)
})

test('只改写同源 Origin', () => {
  assert.equal(rewriteOrigin('http://192.168.1.20:8080', context.incomingHost, context.targetOrigin), context.targetOrigin)
  assert.equal(rewriteOrigin('https://evil.example', context.incomingHost, context.targetOrigin), 'https://evil.example')
  assert.equal(rewriteOrigin(undefined, context.incomingHost, context.targetOrigin), undefined)
})

test('请求头：Host / 同源 Origin / Forwarded 改写，逐跳头丢弃', () => {
  const outgoing = requestHeaders({
    host: '192.168.1.20:8080',
    connection: 'keep-alive, x-drop-me',
    'x-drop-me': 'secret',
    origin: 'http://192.168.1.20:8080',
    cookie: 'dsh-auth=a.b.c',
    'x-forwarded-for': '1.2.3.4',
    'x-forwarded-host': 'spoofed.example',
    'content-length': '5',
    accept: 'text/html',
  }, context)

  assert.equal(outgoing.host, '127.0.0.1:3080')
  assert.equal(outgoing.origin, 'http://127.0.0.1:3080')
  assert.equal(outgoing.cookie, 'dsh-auth=a.b.c')
  assert.equal(outgoing['x-forwarded-for'], '192.168.1.20')
  assert.equal(outgoing['x-forwarded-host'], '192.168.1.20:8080')
  assert.equal(outgoing['x-forwarded-proto'], 'http')
  assert.equal(outgoing['x-drop-me'], undefined)
  assert.equal(outgoing.connection, undefined)
  assert.equal(outgoing['content-length'], '5')
})

test('跨源 Origin 不被洗白', () => {
  const outgoing = requestHeaders({
    host: '192.168.1.20:8080',
    origin: 'https://evil.example',
  }, context)
  assert.equal(outgoing.origin, 'https://evil.example')
})

test('响应头：丢弃逐跳头、保留 Set-Cookie、改写 Location', () => {
  const outgoing = responseHeaders({
    connection: 'keep-alive, x-secret',
    'x-secret': 'drop',
    'transfer-encoding': 'chunked',
    'set-cookie': ['a=b; Path=/; HttpOnly', 'c=d; Path=/'],
    location: 'http://127.0.0.1:3080/next?x=1',
    'content-type': 'text/html',
  }, context)
  assert.equal(outgoing.connection, undefined)
  assert.equal(outgoing['x-secret'], undefined)
  assert.equal(outgoing['transfer-encoding'], undefined)
  assert.deepEqual(outgoing['set-cookie'], ['a=b; Path=/; HttpOnly', 'c=d; Path=/'])
  assert.equal(outgoing.location, 'http://192.168.1.20:8080/next?x=1')
  assert.equal(outgoing['content-type'], 'text/html')
})

test('外链 Location 不动，协议相对的上游地址改回代理', () => {
  assert.equal(rewriteLocation('https://example.com/x', context), 'https://example.com/x')
  assert.equal(rewriteLocation('//127.0.0.1:3080/x', context), 'http://192.168.1.20:8080/x')
  assert.equal(rewriteLocation('http://127.0.0.1:30801/x', context), 'http://127.0.0.1:30801/x')
})

test('Upgrade 握手：改写 Host / Origin，保留 Cookie 与 WebSocket 头', () => {
  const raw = buildUpgradeRequest({
    method: 'GET',
    url: '/api/remote.mux?x=1',
    rawHeaders: [
      'Host', '192.168.1.20:8080',
      'Upgrade', 'websocket',
      'Connection', 'Upgrade',
      'Sec-WebSocket-Key', 'abc',
      'Sec-WebSocket-Version', '13',
      'Origin', 'http://192.168.1.20:8080',
      'Cookie', 'dsh-auth=a.b.c',
      'Proxy-Connection', 'keep-alive',
    ],
  }, context).toString('latin1')

  assert.match(raw, /^GET \/api\/remote\.mux\?x=1 HTTP\/1\.1\r\n/)
  assert.match(raw, /\r\nHost: 127\.0\.0\.1:3080\r\n/)
  assert.match(raw, /\r\nOrigin: http:\/\/127\.0\.0\.1:3080\r\n/)
  assert.match(raw, /\r\nCookie: dsh-auth=a\.b\.c\r\n/)
  assert.match(raw, /\r\nSec-WebSocket-Key: abc\r\n/)
  assert.doesNotMatch(raw, /Proxy-Connection/i)
  assert.match(raw, /\r\nX-Forwarded-For: 192\.168\.1\.20\r\n/)
  assert.match(raw, /\r\nX-Forwarded-Host: 192\.168\.1\.20:8080\r\n/)
})
