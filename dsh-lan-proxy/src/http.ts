/** `/reverse-proxy-api`：面板的状态、停止、启动 / 重启与设置（端口 + 两侧 TLS）。 */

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
 * 校验一个可选文件路径：空串表示清除该字段。
 * @param value - 请求体里的原样值。
 * @param field - 报错用的字段名。
 * @returns 去空白后的路径；空串为 `null`。
 */
function readFileField(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new BadRequest(`${field} 必须是字符串`)
  const text = value.trim()
  return text === '' ? null : text
}

/** 校验一个布尔开关。 */
function readBoolean(value: unknown, field: string): boolean | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'boolean') throw new BadRequest(`${field} 必须是布尔值`)
  return value
}

/** 面板提交的完整设置：端口 + 两侧 TLS。 */
export interface SettingsInput {
  listenPort: number
  targetPort: number
  /** 监听是否走 HTTPS；`null` 表示「跟随 DSH」。 */
  listenTls: boolean | null
  /** 监听证书与私钥；两者都为空表示跟随 DSH。 */
  listenCertFile: string | null
  listenKeyFile: string | null
  /** 上游证书校验方式；`null` 表示「跟随 DSH」。 */
  targetVerify: 'ca' | 'fingerprint' | 'insecure' | null
  /** `targetVerify: 'ca'` 的信任锚。 */
  caFile: string | null
  /** `targetVerify: 'fingerprint'` 的指纹。 */
  fingerprintSha256: string | null
}

/**
 * 读面板提交的设置。
 * @param body - 请求体。
 * @returns 已校验的字段；调用方按需合并进现有配置。
 */
function readSettings(body: unknown): SettingsInput {
  if (!isRecord(body)) throw new BadRequest('请求体必须是 JSON 对象')
  const listenTls = readBoolean(body['listenTls'], 'listenTls')
  const targetVerify = body['targetVerify']
  if (targetVerify !== undefined && targetVerify !== null
    && targetVerify !== 'ca' && targetVerify !== 'fingerprint' && targetVerify !== 'insecure') {
    throw new BadRequest('targetVerify 只能是 ca、fingerprint 或 insecure')
  }
  const listenCertFile = readFileField(body['listenCertFile'], 'listenCertFile')
  const listenKeyFile = readFileField(body['listenKeyFile'], 'listenKeyFile')
  if ((listenCertFile === null) !== (listenKeyFile === null)) {
    throw new BadRequest('监听证书与私钥必须同时给出或同时留空')
  }
  const verify = targetVerify === undefined || targetVerify === null ? null : targetVerify as SettingsInput['targetVerify']
  const caFile = readFileField(body['caFile'], 'caFile')
  const fingerprintSha256 = readFileField(body['fingerprintSha256'], 'fingerprintSha256')
  if (caFile !== null && fingerprintSha256 !== null) {
    throw new BadRequest('caFile 与 fingerprintSha256 只能给一个')
  }
  if (verify === 'ca' && caFile === null) throw new BadRequest('targetVerify 为 ca 时必须给出 caFile')
  if (verify === 'fingerprint' && fingerprintSha256 === null) {
    throw new BadRequest('targetVerify 为 fingerprint 时必须给出 fingerprintSha256')
  }
  return {
    listenPort: readPort(body['listenPort'], 'listenPort'),
    targetPort: readPort(body['targetPort'], 'targetPort'),
    listenTls,
    listenCertFile,
    listenKeyFile,
    targetVerify: verify,
    caFile,
    fingerprintSha256,
  }
}

/**
 * 计算写回 patch 的下一份配置。
 *
 * 只写用户明确给过的字段：`null` / 省略表示「跟随 DSH」，于是把该键从 patch 里删掉，
 * 让默认值（DSH 自己的监听与证书）重新生效，而不是把当前推断出来的值钉死在 patch 里。
 * @param current - 行现有的原始 config。
 * @param input - 面板提交的设置。
 * @returns 新的原始 config。
 */
function nextConfig(current: Record<string, unknown>, input: SettingsInput): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...current,
    listenPort: input.listenPort,
    targetPort: input.targetPort,
  }

  const assign = (key: string, value: unknown): void => {
    if (value === null) delete next[key]
    else next[key] = value
  }

  assign('listenTls', input.listenTls === null
    ? null
    : input.listenTls === false
      ? false
      : { certFile: input.listenCertFile, keyFile: input.listenKeyFile })
  assign('targetVerify', input.targetVerify)
  assign('caFile', input.caFile)
  assign('fingerprintSha256', input.fingerprintSha256)
  return next
}

/**
 * 把设置写回插件配置。走 config-editor，因此会改 profile patch、
 * 校验新配置，并按 Cordis 生命周期重启本插件。
 * @param ctx - 宿主 Context。
 * @param body - 请求体。
 * @returns 已保存的字段。
 */
async function saveSettings(ctx: Context, body: unknown): Promise<SettingsInput> {
  const input = readSettings(body)
  const entry = ctx.fiber.entry
  const editor = ctx.get('configEditor')
  if (entry === undefined || editor === undefined) {
    throw new Unavailable('当前 profile 不支持保存插件配置（缺少 configEditor）')
  }
  try {
    await editor.edit(entry, (current) => nextConfig(current, input))
  } catch (error) {
    throw new Error(`保存失败：${errorMessage(error)}`)
  }
  return input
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
    if (route === '/stop' && method === 'POST') {
      try {
        await proxy.stop()
      } catch {
        // stop() 不抛错；留一层兜底，保证面板仍能拿到最新状态。
      }
      sendJson(response, 200, proxy.status())
      return
    }
    if (route === '/config' && method === 'POST') {
      let result: SettingsInput
      try {
        result = await saveSettings(ctx, await readJsonBody(request))
      } catch (error) {
        const status = error instanceof BadRequest ? 400 : error instanceof Unavailable ? 409 : 500
        sendJson(response, status, { error: errorMessage(error) })
        return
      }
      sendJson(response, 200, { ok: true, ...result })
      return
    }
    if (route === '/state' || route === '/restart' || route === '/stop' || route === '/config') {
      sendJson(response, 405, { error: `不支持 ${method} ${route}` })
      return
    }
    sendJson(response, 404, { error: `没有这个端点：${route}` })
  }

  return ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler })
}
