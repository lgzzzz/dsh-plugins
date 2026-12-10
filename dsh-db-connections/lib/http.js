/**
 * `/db-connections-api` 同源路由：Web UI 的取数与动作都走这里。
 *
 * - 注册为 `prefix` 且**不写 `auth`**：默认 `required`，请求必须来自活着的 Peer（浏览器带会话
 *   cookie 才过准入层）。
 * - 只接受 GET 与 POST；body 自己读，上限 {@link MAX_BODY_BYTES}；响应 `no-store` + JSON。
 * - 路由抛错会被宿主回 **400**（不是 500），所以这里必须自己 try/catch 并给出正确状态码。
 * - 业务错误用 `{ ok:false, error:{ code, message, field? } }`，HTTP 状态按契约映射：
 *   INVALID_INPUT / UNKNOWN_TYPE / NAME_TAKEN / CONFIRM_MISMATCH / LIMIT_REACHED → 400，
 *   NOT_FOUND → 404，IO_ERROR → 500。
 */

/** 路由前缀（与 ARCHITECTURE 一致）。 */
export const API_PREFIX = '/db-connections-api'

/** 请求体上限：256 KiB。 */
export const MAX_BODY_BYTES = 256 * 1024

/** 业务错误码 → HTTP 状态码。未列出的按 500 处理。 */
const STATUS_OF_CODE = Object.freeze({
  INVALID_INPUT: 400,
  UNKNOWN_TYPE: 400,
  NAME_TAKEN: 400,
  CONFIRM_MISMATCH: 400,
  LIMIT_REACHED: 400,
  NOT_FOUND: 404,
  IO_ERROR: 500,
})

/**
 * 发一份 JSON 响应。
 * @param {import('node:http').ServerResponse} res Node 响应对象。
 * @param {number} status HTTP 状态码。
 * @param {unknown} payload 可序列化的响应体。
 */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(payload))
}

/**
 * 失败响应；`field` 只在字段级错误时带。
 * @param {import('node:http').ServerResponse} res Node 响应对象。
 * @param {number} status HTTP 状态码。
 * @param {string} code 错误码。
 * @param {string} message 中文消息。
 * @param {string} [field] 字段名。
 */
function sendError(res, status, code, message, field) {
  sendJson(res, status, {
    ok: false,
    error: { code, message, ...(field === undefined ? {} : { field }) },
  })
}

/**
 * 把 service 返回的失败信封映射成 HTTP 响应。
 * @param {import('node:http').ServerResponse} res Node 响应对象。
 * @param {{ok?: boolean, error?: {code?: string, message?: string, field?: string}}} failure service 的失败返回。
 */
function sendServiceFailure(res, failure) {
  const error = failure?.error ?? { code: 'IO_ERROR', message: '未知错误' }
  const code = typeof error.code === 'string' ? error.code : 'IO_ERROR'
  const message = typeof error.message === 'string' ? error.message : '未知错误'
  sendError(res, STATUS_OF_CODE[code] ?? 500, code, message, error.field)
}

/**
 * 读一个 JSON 请求体；空体当 `{}`。
 * 超限时丢弃剩余数据并把 413 写回去（不是 destroy，否则客户端只会看到连接被重置）。
 * @param {import('node:http').IncomingMessage} req Node 请求对象。
 * @returns {Promise<unknown>} 解析后的值。
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let failed = false
    req.on('data', chunk => {
      if (failed) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        failed = true
        chunks.length = 0
        req.resume()
        reject(Object.assign(new Error(`请求体超过 ${MAX_BODY_BYTES} 字节`), {
          status: 413,
          code: 'INVALID_INPUT',
        }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (failed) return
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(Object.assign(new Error(`请求体不是合法 JSON：${error.message}`), {
          status: 400,
          code: 'INVALID_INPUT',
        }))
      }
    })
    req.on('error', reject)
  })
}

/**
 * 只接受字符串字段；非字符串当未提供。
 * @param {Record<string, unknown>} body 请求体。
 * @param {string} key 字段名。
 * @returns {string | undefined} 字符串值。
 */
function readString(body, key) {
  return typeof body[key] === 'string' ? body[key] : undefined
}

/**
 * 是否为普通对象（排除数组、null）。
 * @param {unknown} value 待判断值。
 * @returns {boolean} 是否普通对象。
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 创建路由处理函数（与注册分开，便于单测）。
 * @param {ReturnType<import('./service.js').createService>} service 业务对象。
 * @param {{onError?: (message: string, error?: unknown) => void}} [options] 内部错误告警出口。
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, peer?: unknown) => Promise<void>} 处理函数。
 */
export function createApiHandler(service, options = {}) {
  const report = typeof options.onError === 'function' ? options.onError : () => {}

  return async (req, res) => {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      sendError(res, 400, 'INVALID_INPUT', '请求地址不合法')
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    const route = url.pathname.startsWith(API_PREFIX)
      ? (url.pathname.slice(API_PREFIX.length) || '/')
      : url.pathname
    try {
      if (route !== '/state' && route !== '/action') {
        sendError(res, 404, 'NOT_FOUND', `没有这个端点：${route}`)
        return
      }

      if (route === '/state') {
        if (method !== 'GET') {
          req.resume()
          res.setHeader('allow', 'GET')
          sendError(res, 405, 'METHOD_NOT_ALLOWED', `不支持 ${method} ${route}`)
          return
        }
        const view = service.stateView()
        if (view?.ok !== true) {
          sendServiceFailure(res, view)
          return
        }
        sendJson(res, 200, {
          ok: true,
          connections: view.connections,
          types: view.types,
          stats: view.stats,
        })
        return
      }

      if (method !== 'POST') {
        req.resume()
        res.setHeader('allow', 'POST')
        sendError(res, 405, 'METHOD_NOT_ALLOWED', `不支持 ${method} ${route}`)
        return
      }

      const body = await readJsonBody(req)
      if (!isPlainObject(body)) {
        sendError(res, 400, 'INVALID_INPUT', '请求体必须是 JSON 对象')
        return
      }
      const action = readString(body, 'action')
      let result
      if (action === 'create') {
        if (!isPlainObject(body.profile)) {
          sendError(res, 400, 'INVALID_INPUT', 'create 需要 profile 对象', 'profile')
          return
        }
        result = await service.create(body.profile)
      } else if (action === 'update') {
        if (!isPlainObject(body.patch)) {
          sendError(res, 400, 'INVALID_INPUT', 'update 需要 patch 对象', 'patch')
          return
        }
        result = await service.update(readString(body, 'id'), body.patch)
      } else if (action === 'delete') {
        result = await service.remove(readString(body, 'id'), readString(body, 'confirmName'))
      } else if (action === 'duplicate') {
        result = await service.duplicate(readString(body, 'id'), readString(body, 'newName'))
      } else {
        sendError(res, 400, 'INVALID_INPUT', 'action 只能是 create / update / delete / duplicate', 'action')
        return
      }

      if (result?.ok !== true) {
        sendServiceFailure(res, result)
        return
      }
      const view = service.stateView()
      const { ok: _ok, ...rest } = result
      // 所有成功都附最新 connections，UI 直接替换列表。
      sendJson(res, 200, {
        ok: true,
        ...rest,
        connections: view?.ok === true ? view.connections : [],
      })
    } catch (error) {
      if (typeof error?.status === 'number') {
        sendError(res, error.status, error.code ?? 'INVALID_INPUT', error.message ?? '请求不合法')
        return
      }
      report('处理 /db-connections-api 请求失败', error)
      sendError(res, 500, 'IO_ERROR', '服务器内部错误，请稍后重试')
    }
  }
}

/**
 * 注册 `/db-connections-api` 的全部端点。
 * @param {{register: (route: {kind: 'prefix', path: string, handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, peer?: unknown) => Promise<void>}) => () => void}} webServer 宿主的 webServer 服务。
 * @param {ReturnType<import('./service.js').createService>} service 业务对象（工具与 HTTP 共用同一个实例）。
 * @param {{onError?: (message: string, error?: unknown) => void}} [options] 内部错误告警出口。
 * @returns {() => void} 注销路由的 disposer。
 */
export function registerApi(webServer, service, options = {}) {
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    throw new TypeError('registerApi 需要 webServer 服务')
  }
  return webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: createApiHandler(service, options),
  })
}
