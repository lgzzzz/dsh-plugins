/** `/reverse-proxy-api`：面板的状态、重试与端口配置。 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
// 仅类型：`ctx.fiber.entry` 与 `configEditor` 的服务契约。
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-config-editor'
// 仅类型：把 ctx.webServer 的服务契约合并进 Context。
import type {} from '@deepseek-ai/dsh-host-webserver'
import { errorMessage } from './net.ts'
import type { ReverseProxy } from './proxy.ts'

/** 路由前缀；面板按同源 cookie 请求它。 */
const PREFIX = '/reverse-proxy-api'

/** 配置请求体上限。 */
const MAX_BODY_BYTES = 16 * 1024

/** 请求内容不合法（400）。 */
class BadRequest extends Error {}

/** 当前 profile 缺少配置编辑器（409）。 */
class Unavailable extends Error {}

/** 写一份 JSON 响应。 */
function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  response.statusCode = status
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('content-length', String(Buffer.byteLength(text)))
  response.setHeader('cache-control', 'no-store')
  response.end(text)
}

/** 是否为普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 读一个 JSON 请求体；空体当 `{}`。 */
async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  return await new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new BadRequest(`请求体超过 ${MAX_BODY_BYTES} 字节`))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(new BadRequest(`请求体不是合法 JSON：${errorMessage(error)}`))
      }
    })
    request.on('error', reject)
  })
}

/** 校验一个端口字段。 */
function readPort(value: unknown, field: string): number {
  const port = typeof value === 'number' ? value : Number.NaN
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new BadRequest(`${field} 必须是 1–65535 的整数`)
  }
  return port
}

/**
 * 把两个端口写回插件配置。走 config-editor，因此会改 profile patch、
 * 校验新配置，并按 Cordis 生命周期重启本插件。
 */
async function savePorts(
  ctx: Context,
  body: unknown,
): Promise<{ listenPort: number; targetPort: number }> {
  if (!isRecord(body)) throw new BadRequest('请求体必须是 JSON 对象')
  const listenPort = readPort(body['listenPort'], 'listenPort')
  const targetPort = readPort(body['targetPort'], 'targetPort')
  const entry = ctx.fiber.entry
  const editor = ctx.get('configEditor')
  if (entry === undefined || editor === undefined) {
    throw new Unavailable('当前 profile 不支持保存插件配置（缺少 configEditor）')
  }
  try {
    await editor.edit(entry, (current) => ({ ...current, listenPort, targetPort }))
  } catch (error) {
    throw new Error(`保存失败：${errorMessage(error)}`)
  }
  return { listenPort, targetPort }
}

/**
 * 注册面板 API。
 * @param ctx - 宿主 Context。
 * @param proxy - 反向代理实例。
 * @returns 注销路由的 disposer。
 */
export function registerApi(ctx: Context, proxy: ReverseProxy): () => void {
  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const route = url.pathname.startsWith(PREFIX) ? url.pathname.slice(PREFIX.length) : url.pathname
    const method = (request.method ?? 'GET').toUpperCase()

    if (route === '/state' && method === 'GET') {
      sendJson(response, 200, proxy.status())
      return
    }
    if (route === '/restart' && method === 'POST') {
      try {
        await proxy.restart()
      } catch {
        // 失败原因已经写进 lastError，状态里一并返回。
      }
      sendJson(response, 200, proxy.status())
      return
    }
    if (route === '/config' && method === 'POST') {
      let result: { listenPort: number; targetPort: number }
      try {
        result = await savePorts(ctx, await readJsonBody(request))
      } catch (error) {
        const status = error instanceof BadRequest ? 400 : error instanceof Unavailable ? 409 : 500
        sendJson(response, status, { error: errorMessage(error) })
        return
      }
      sendJson(response, 200, { ok: true, ...result })
      return
    }
    if (route === '/state' || route === '/restart' || route === '/config') {
      sendJson(response, 405, { error: `不支持 ${method} ${route}` })
      return
    }
    sendJson(response, 404, { error: `没有这个端点：${route}` })
  }

  return ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler })
}
