import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildUpgradeRequest,
  isSameAuthority,
  requestHeaders,
  requestTarget,
  responseHeaders,
  rewriteFetchSite,
  rewriteLocation,
  rewriteOrigin,
} from '../src/headers.ts'

const context = {
  targetAuthority: '127.0.0.1:3080',
  targetOrigin: 'https://127.0.0.1:3080',
  targetProtocol: 'https',
  incomingHost: '192.168.1.20:8080',
  incomingProtocol: 'https',
  remoteAddress: '192.168.1.20',
}

/** 同一个请求经明文监听进来时的上下文。 */
const plainContext = {
  ...context,
  incomingProtocol: 'http',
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
  assert.equal(rewriteOrigin('https://192.168.1.20:8080', context.incomingHost, context.targetOrigin), context.targetOrigin)
  assert.equal(rewriteOrigin('https://evil.example', context.incomingHost, context.targetOrigin), 'https://evil.example')
  assert.equal(rewriteOrigin(undefined, context.incomingHost, context.targetOrigin), undefined)
})

test('请求头：Host / 同源 Origin / Forwarded 改写，逐跳头丢弃', () => {
  const outgoing = requestHeaders({
    host: '192.168.1.20:8080',
    connection: 'keep-alive, x-drop-me',
    'x-drop-me': 'secret',
    origin: 'https://192.168.1.20:8080',
    cookie: 'dsh-auth=a.b.c',
    'x-forwarded-for': '1.2.3.4',
    'x-forwarded-host': 'spoofed.example',
    'x-forwarded-proto': 'http',
    'content-length': '5',
    accept: 'text/html',
  }, context)

  assert.equal(outgoing.host, '127.0.0.1:3080')
  assert.equal(outgoing.origin, 'https://127.0.0.1:3080')
  assert.equal(outgoing.cookie, 'dsh-auth=a.b.c')
  assert.equal(outgoing['x-forwarded-for'], '192.168.1.20')
  assert.equal(outgoing['x-forwarded-host'], '192.168.1.20:8080')
  assert.equal(outgoing['x-forwarded-proto'], 'https')
  assert.equal(outgoing['x-drop-me'], undefined)
  assert.equal(outgoing.connection, undefined)
  assert.equal(outgoing['content-length'], '5')
})

test('X-Forwarded-Proto 说客户端真实协议，不复述上游协议', () => {
  const outgoing = requestHeaders({ host: '192.168.1.20:8080' }, plainContext)
  assert.equal(outgoing['x-forwarded-proto'], 'http')
  // 上游是 HTTPS 不影响这条：它描述的是浏览器到代理这一段。
  assert.equal(plainContext.targetProtocol, 'https')
})

test('跨源 Origin 不被洗白', () => {
  const outgoing = requestHeaders({
    host: '192.168.1.20:8080',
    origin: 'https://evil.example',
  }, context)
  assert.equal(outgoing.origin, 'https://evil.example')
})

test('Sec-Fetch-Site：无跨源 Origin 的跨站导航归一为同源，跨源 Origin 保留跨站', () => {
  assert.equal(rewriteFetchSite('cross-site', undefined, context.incomingHost), 'same-origin')
  assert.equal(rewriteFetchSite('cross-site', 'https://192.168.1.20:8080', context.incomingHost), 'same-origin')
  assert.equal(rewriteFetchSite('cross-site', 'https://evil.example', context.incomingHost), 'cross-site')
  assert.equal(rewriteFetchSite('same-origin', undefined, context.incomingHost), 'same-origin')
  assert.equal(rewriteFetchSite(undefined, undefined, context.incomingHost), undefined)

  const crossSiteNavigation = requestHeaders({
    host: '192.168.1.20:8080',
    'sec-fetch-site': 'cross-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
  }, context)
  assert.equal(crossSiteNavigation['sec-fetch-site'], 'same-origin')
  assert.equal(crossSiteNavigation['sec-fetch-mode'], 'navigate')

  const crossSiteFetch = requestHeaders({
    host: '192.168.1.20:8080',
    origin: 'https://evil.example',
    'sec-fetch-site': 'cross-site',
  }, context)
  assert.equal(crossSiteFetch.origin, 'https://evil.example')
  assert.equal(crossSiteFetch['sec-fetch-site'], 'cross-site')
})

test('伪造的 X-Forwarded-* 不转发', () => {
  const outgoing = requestHeaders({
    host: '192.168.1.20:8080',
    'x-forwarded-server': 'spoofed.example',
    'x-forwarded-ssl': 'on',
  }, context)
  assert.equal(outgoing['x-forwarded-server'], undefined)
  assert.equal(outgoing['x-forwarded-ssl'], undefined)
})

test('响应头：丢弃逐跳头、保留 Set-Cookie、改写 Location', () => {
  const outgoing = responseHeaders({
    connection: 'keep-alive, x-secret',
    'x-secret': 'drop',
    'transfer-encoding': 'chunked',
    'set-cookie': ['a=b; Path=/; HttpOnly', 'c=d; Path=/'],
    location: 'https://127.0.0.1:3080/next?x=1',
    'content-type': 'text/html',
  }, context)
  assert.equal(outgoing.connection, undefined)
  assert.equal(outgoing['x-secret'], undefined)
  assert.equal(outgoing['transfer-encoding'], undefined)
  assert.deepEqual(outgoing['set-cookie'], ['a=b; Path=/; HttpOnly', 'c=d; Path=/'])
  assert.equal(outgoing.location, 'https://192.168.1.20:8080/next?x=1')
  assert.equal(outgoing['content-type'], 'text/html')
})

test('明文监听时丢弃上游的 HSTS', () => {
  const stripped = responseHeaders({ 'strict-transport-security': 'max-age=63072000' }, plainContext)
  assert.equal(stripped['strict-transport-security'], undefined)
  const kept = responseHeaders({ 'strict-transport-security': 'max-age=63072000' }, context)
  assert.equal(kept['strict-transport-security'], 'max-age=63072000')
})

test('外链 Location 不动，协议相对的上游地址改回代理', () => {
  assert.equal(rewriteLocation('https://example.com/x', context), 'https://example.com/x')
  assert.equal(rewriteLocation('//127.0.0.1:3080/x', context), 'https://192.168.1.20:8080/x')
  assert.equal(rewriteLocation('//127.0.0.1:3080/x', plainContext), 'http://192.168.1.20:8080/x')
  assert.equal(rewriteLocation('https://127.0.0.1:30801/x', context), 'https://127.0.0.1:30801/x')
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
      'Origin', 'https://192.168.1.20:8080',
      'Sec-Fetch-Site', 'cross-site',
      'Cookie', 'dsh-auth=a.b.c',
      'Proxy-Connection', 'keep-alive',
    ],
  }, context).toString('latin1')

  assert.match(raw, /^GET \/api\/remote\.mux\?x=1 HTTP\/1\.1\r\n/)
  assert.match(raw, /\r\nHost: 127\.0\.0\.1:3080\r\n/)
  assert.match(raw, /\r\nOrigin: https:\/\/127\.0\.0\.1:3080\r\n/)
  assert.match(raw, /\r\nSec-Fetch-Site: same-origin\r\n/)
  assert.match(raw, /\r\nCookie: dsh-auth=a\.b\.c\r\n/)
  assert.match(raw, /\r\nSec-WebSocket-Key: abc\r\n/)
  assert.doesNotMatch(raw, /Proxy-Connection/i)
  assert.match(raw, /\r\nX-Forwarded-For: 192\.168\.1\.20\r\n/)
  assert.match(raw, /\r\nX-Forwarded-Host: 192\.168\.1\.20:8080\r\n/)
  assert.match(raw, /\r\nX-Forwarded-Proto: https\r\n/)
})
