/**
 * 同源前缀 /host-monitor-api 的 HTTP 路由。
 *
 * - 路由以 kind:'prefix'、auth:'required' 注册；
 * - handler 内再校验 peer.principal.kind === 'owner'，非 owner 或缺 peer 一律 403；
 * - 额外拒绝跨站浏览器请求（Sec-Fetch-Site / Origin / Referer），非浏览器客户端（curl）不受影响；
 * - 路由：
 *   GET  /state    当前快照
 *   POST /refresh  立即轮询一轮并等待完成
 *   POST /power    { hostId, action: 'wake' | 'shutdown' } 电源控制
 * - 其余端点 404、方法不符 405（带 Allow），都是 JSON；
 * - /power 请求体上限 16 KiB、读取超时 10 秒；坏 JSON / 非法字段返回 400 INVALID_REQUEST；
 * - 所有响应带 cache-control: no-store 与 x-content-type-options: nosniff；
 * - 错误信封 { ok:false, error:{ code, message } }，未知错误只记录日志、响应不泄露内部细节。
 */

import { API_PREFIX } from './constants.js'
import { PowerError } from './power.js'

export { API_PREFIX } from './constants.js'

/** /power 请求体上限（字节）。 */
export const MAX_POWER_BODY_BYTES = 16 * 1024
/** /power 请求体读取超时（毫秒）。 */
export const POWER_BODY_READ_TIMEOUT_MS = 10_000

class RequestBodyError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'RequestBodyError'
    this.status = status
    this.code = code
  }
}

function sendJson(response, status, payload, extraHeaders = {}) {
  if (response.writableEnded === true || response.destroyed === true) return
  const text = JSON.stringify(payload)
  response.statusCode = status
  for (const [name, value] of Object.entries(extraHeaders)) response.setHeader(name, value)
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  response.setHeader('x-content-type-options', 'nosniff')
  response.setHeader('content-length', String(Buffer.byteLength(text)))
  response.end(text)
}

function sendFailure(response, status, code, message, extraHeaders = {}) {
  sendJson(response, status, { ok: false, error: { code, message } }, extraHeaders)
}

function singleHeaderValue(raw) {
  if (raw === undefined) return undefined
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) {
    if (raw.length === 0) return undefined
    return raw.length === 1 ? raw[0] : null
  }
  return null
}

function requestOrigin(req) {
  const headers = req.headers ?? {}
  const rawHost = singleHeaderValue(headers.host)
  if (typeof rawHost !== 'string') return null
  const host = rawHost.trim()
  if (host === '' || /[\s,/\\?#@]/.test(host)) return null
  const encrypted = req.socket?.encrypted === true
  try {
    const url = new URL((encrypted ? 'https' : 'http') + '://' + host)
    if (url.host === '' || url.username !== '' || url.password !== ''
      || url.pathname !== '/' || url.search !== '' || url.hash !== '') return null
    return url.origin
  } catch {
    return null
  }
}

function headerOrigin(value) {
  const trimmed = String(value ?? '').trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'null') return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username !== '' || url.password !== '') return null
    return url.origin
  } catch {
    return null
  }
}

function matchesRequestOrigin(req, rawValue) {
  if (rawValue === null || rawValue === undefined) return false
  const actual = headerOrigin(rawValue)
  if (actual === null) return false
  const expected = requestOrigin(req)
  return expected !== null && actual === expected
}

/** 跨站请求判断：与 dsh-qq-mail 相同的语义（缺失头时保持非浏览器客户端兼容）。 */
export function isCrossSiteRequest(req) {
  const headers = req.headers ?? {}
  const site = singleHeaderValue(headers['sec-fetch-site'])
  if (site !== undefined) {
    if (site === null) return true
    return site !== 'same-origin' && site !== 'none'
  }
  const origin = singleHeaderValue(headers.origin)
  const referer = singleHeaderValue(headers.referer)
  if (origin === undefined && referer === undefined) return false
  if (origin !== undefined && !matchesRequestOrigin(req, origin)) return true
  if (referer !== undefined && !matchesRequestOrigin(req, referer)) return true
  return false
}

function isOwner(peer) {
  return peer?.principal?.kind === 'owner'
}

/** 读取并解析 JSON 请求体：超限 413、超时 408、空/坏 JSON/流错误 400。 */
function readJsonBody(req, { maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    if (typeof req.on !== 'function') {
      reject(new RequestBodyError(400, 'INVALID_REQUEST', '无法读取请求体'))
      return
    }
    const headers = req.headers ?? {}
    const rawLength = singleHeaderValue(headers['content-length'])
    if (typeof rawLength === 'string' && rawLength.trim() !== '') {
      const declared = Number(rawLength.trim())
      if (Number.isFinite(declared) && declared > maxBytes) {
        if (typeof req.resume === 'function') req.resume()
        reject(new RequestBodyError(413, 'PAYLOAD_TOO_LARGE', '请求体过大'))
        return
      }
    }

    const chunks = []
    let size = 0
    let settled = false
    let timer = null

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (typeof req.removeListener === 'function') {
        req.removeListener('data', onData)
        req.removeListener('end', onEnd)
        req.removeListener('error', onError)
        req.removeListener('aborted', onAborted)
        req.removeListener('close', onClose)
      }
    }
    const fail = (status, code, message) => {
      if (settled) return
      settled = true
      cleanup()
      chunks.length = 0
      if (typeof req.resume === 'function') req.resume()
      reject(new RequestBodyError(status, code, message))
    }
    const succeed = (value) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const onData = (chunk) => {
      if (settled) return
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      size += buffer.length
      if (size > maxBytes) {
        fail(413, 'PAYLOAD_TOO_LARGE', '请求体过大')
        return
      }
      chunks.push(buffer)
    }
    const onEnd = () => {
      if (settled) return
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        fail(400, 'INVALID_REQUEST', '请求体不能为空')
        return
      }
      try {
        succeed(JSON.parse(text))
      } catch {
        fail(400, 'INVALID_REQUEST', '请求体不是合法 JSON')
      }
    }
    const onError = () => fail(400, 'INVALID_REQUEST', '读取请求体失败')
    const onAborted = () => fail(400, 'INVALID_REQUEST', '请求已中止')
    const onClose = () => {
      if (!settled) fail(400, 'INVALID_REQUEST', '请求体未完整读取')
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
    timer = setTimeout(() => fail(408, 'REQUEST_TIMEOUT', '读取请求体超时'), timeoutMs)
    if (req.readableEnded === true) onEnd()
  })
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 构造 API handler（便于单测直接调用）。
 * @param {{ snapshot: Function, refresh: Function }} monitor
 * @param {{ power?: { power: Function }, onError?: (message: string, error?: unknown) => void, maxPowerBodyBytes?: number, bodyReadTimeoutMs?: number }} [options]
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, peer?: { principal?: { kind?: string } }) => Promise<void>}
 */
export function createHostMonitorApiHandler(monitor, options = {}) {
  const onError = typeof options.onError === 'function' ? options.onError : () => {}
  const power = options.power
  const maxPowerBodyBytes = Number.isFinite(options.maxPowerBodyBytes) && options.maxPowerBodyBytes > 0
    ? options.maxPowerBodyBytes
    : MAX_POWER_BODY_BYTES
  const bodyReadTimeoutMs = Number.isFinite(options.bodyReadTimeoutMs) && options.bodyReadTimeoutMs > 0
    ? options.bodyReadTimeoutMs
    : POWER_BODY_READ_TIMEOUT_MS

  return async function handler(req, res, peer) {
    let method = String(req.method ?? 'GET').toUpperCase()
    let route = ''
    try {
      if (!isOwner(peer)) {
        sendFailure(res, 403, 'FORBIDDEN', '需要主机所有者权限')
        return
      }
      if (isCrossSiteRequest(req)) {
        sendFailure(res, 403, 'FORBIDDEN', '拒绝跨站请求')
        return
      }
      let pathname = '/'
      try {
        pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      } catch {
        pathname = '/'
      }
      if (pathname === API_PREFIX) route = ''
      else if (pathname.startsWith(API_PREFIX + '/')) route = pathname.slice(API_PREFIX.length)
      else route = pathname

      if (route === '/state') {
        if (method !== 'GET') {
          sendFailure(res, 405, 'METHOD_NOT_ALLOWED', '仅支持 GET /state', { allow: 'GET' })
          return
        }
        sendJson(res, 200, monitor.snapshot())
        return
      }
      if (route === '/refresh') {
        if (method !== 'POST') {
          sendFailure(res, 405, 'METHOD_NOT_ALLOWED', '仅支持 POST /refresh', { allow: 'POST' })
          return
        }
        const snapshot = await monitor.refresh()
        sendJson(res, 200, snapshot)
        return
      }
      if (route === '/power') {
        if (method !== 'POST') {
          sendFailure(res, 405, 'METHOD_NOT_ALLOWED', '仅支持 POST /power', { allow: 'POST' })
          return
        }
        if (power === undefined || power === null || typeof power.power !== 'function') {
          throw new Error('power controller unavailable')
        }
        let body
        try {
          body = await readJsonBody(req, { maxBytes: maxPowerBodyBytes, timeoutMs: bodyReadTimeoutMs })
        } catch (error) {
          if (error instanceof RequestBodyError) {
            sendFailure(res, error.status, error.code, error.message)
            return
          }
          throw error
        }
        if (!isPlainObject(body)) {
          sendFailure(res, 400, 'INVALID_REQUEST', '请求体必须是 JSON 对象')
          return
        }
        const hostId = body.hostId
        const action = body.action
        if (typeof hostId !== 'string' || hostId.trim() === '') {
          sendFailure(res, 400, 'INVALID_REQUEST', 'hostId 必须是非空字符串')
          return
        }
        if (action !== 'wake' && action !== 'shutdown') {
          sendFailure(res, 400, 'INVALID_REQUEST', 'action 只能是 wake 或 shutdown')
          return
        }
        try {
          const result = await power.power(hostId.trim(), action)
          sendJson(res, 200, result)
        } catch (error) {
          if (error instanceof PowerError) {
            sendFailure(res, error.status, error.code, error.message)
            return
          }
          throw error
        }
        return
      }
      sendFailure(res, 404, 'NOT_FOUND', '没有这个端点')
    } catch (error) {
      if (res.headersSent === true || res.writableEnded === true) {
        if (res.writableEnded !== true) res.end()
        return
      }
      onError('处理 ' + method + ' ' + (route || '/') + ' 失败', error)
      sendFailure(res, 500, 'INTERNAL', '主机监控内部错误')
    }
  }
}

/**
 * 向 WebServer 注册 /host-monitor-api 前缀路由。
 * @param {{ register: (route: object) => () => void }} webServer - 宿主 Web 服务（或测试替身）。
 * @param {{ snapshot: Function, refresh: Function }} monitor - 监控状态来源。
 * @param {{ power?: { power: Function }, onError?: (message: string, error?: unknown) => void }} [options]
 * @returns {() => void} 注销路由的 disposer。
 */
export function registerHostMonitorApi(webServer, monitor, options = {}) {
  const route = {
    kind: 'prefix',
    path: API_PREFIX,
    auth: 'required',
    handler: createHostMonitorApiHandler(monitor, options),
  }
  return webServer.register(route)
}
