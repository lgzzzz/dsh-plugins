/**
 * `/db-connections-api` 同源路由：Web 工作台的全部取数与动作。
 *
 * - 注册为 `prefix` 且不写 `auth`：默认 required，请求必须来自活着的 Peer（浏览器带会话 cookie）。
 * - 只接受 GET / POST；请求体上限普通接口 256 KiB、导入 / 脚本 8 MiB。
 * - 业务错误用 `{ ok:false, error:{ code, message, field?, hint? } }`，HTTP 状态按错误码映射。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { STATUS_OF_CODE, failureOf } from './errors.ts'
import type { ConnectionsService } from './connections.ts'
import type { DataService } from './data.ts'
import type { HistoryStore } from './history.ts'
import { MAX_BODY_BYTES, MAX_IMPORT_BODY_BYTES } from './limits.ts'
import { createSqliteFile } from './sqlite-create.ts'

/** 路由前缀。 */
export const API_PREFIX = '/db-connections-api'

/** 宿主 webServer 服务的最小契约。 */
export interface WebServerLike {
  register(route: {
    kind: 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void>
  }): () => void
}

/** 处理函数依赖。 */
export interface ApiDependencies {
  connections: ConnectionsService
  data: DataService
  history: HistoryStore
  onError?: (message: string, error?: unknown) => void
}

/** 发送 JSON 响应。 */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(payload))
}

/** 发送失败信封。 */
function sendFailure(res: ServerResponse, failure: { ok: false; error: { code: string; message: string; field?: string; hint?: string } }): void {
  const status = STATUS_OF_CODE[failure.error.code as keyof typeof STATUS_OF_CODE] ?? 500
  sendJson(res, status, failure)
}

/** 读 JSON 请求体；空体当 `{}`。 */
function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    req.on('data', (chunk: Buffer) => {
      if (failed) return
      size += chunk.length
      if (size > maxBytes) {
        failed = true
        chunks.length = 0
        req.resume()
        reject(Object.assign(new Error(`请求体超过 ${maxBytes} 字节`), {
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
        reject(Object.assign(new Error(`请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`), {
          status: 400,
          code: 'INVALID_INPUT',
        }))
      }
    })
    req.on('error', reject)
  })
}

/** 是否为普通对象。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 读取查询参数。 */
function readQuery(url: URL, key: string): string | undefined {
  const value = url.searchParams.get(key)
  return value === null || value === '' ? undefined : value
}

/** 只接受 POST 的路由；GET 访问时回 405 而不是 404。 */
const POST_ONLY_ROUTES = new Set([
  '/action',
  '/test',
  '/describe',
  '/query',
  '/rows',
  '/rows/insert',
  '/rows/update',
  '/rows/delete',
  '/import',
  '/script',
  '/mongo/query',
  '/mongo/write',
  '/redis/value',
  '/redis/command',
  '/redis/write',
  '/history/clear',
  '/sqlite/create',
])

/** 创建路由处理函数（与注册分开，便于单测）。 */
export function createApiHandler(deps: ApiDependencies): (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> {
  const report = typeof deps.onError === 'function' ? deps.onError : () => {}
  const { connections, data, history } = deps

  return async (req, res) => {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { ok: false, error: { code: 'INVALID_INPUT', message: '请求地址不合法' } })
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    const route = url.pathname.startsWith(API_PREFIX)
      ? (url.pathname.slice(API_PREFIX.length) || '/')
      : url.pathname

    try {
      if (method === 'GET') {
        if (route === '/state') {
          const view = connections.stateView()
          sendJson(res, 200, {
            ok: true,
            connections: view.connections,
            types: view.types,
            stats: view.stats,
            history: history.list({ limit: 50 }),
          })
          return
        }
        if (route === '/databases') {
          sendJson(res, 200, await data.listDatabases({ connectionId: readQuery(url, 'connectionId') }))
          return
        }
        if (route === '/schemas') {
          sendJson(res, 200, await data.listSchemas({
            connectionId: readQuery(url, 'connectionId'),
            database: readQuery(url, 'database'),
          }))
          return
        }
        if (route === '/tables') {
          sendJson(res, 200, await data.listTables({
            connectionId: readQuery(url, 'connectionId'),
            database: readQuery(url, 'database'),
            schema: readQuery(url, 'schema'),
            like: readQuery(url, 'like'),
          }))
          return
        }
        if (route === '/history') {
          const limit = Number(readQuery(url, 'limit') ?? '50')
          sendJson(res, 200, {
            ok: true,
            entries: history.list({
              ...(readQuery(url, 'connectionId') === undefined ? {} : { connectionId: readQuery(url, 'connectionId') }),
              limit: Number.isFinite(limit) ? limit : 50,
            }),
          })
          return
        }
        if (route === '/redis/keys') {
          sendJson(res, 200, await data.redisScan({
            connectionId: readQuery(url, 'connectionId'),
            database: readQuery(url, 'database'),
            pattern: readQuery(url, 'pattern'),
            cursor: readQuery(url, 'cursor'),
            count: readQuery(url, 'count') === undefined ? undefined : Number(readQuery(url, 'count')),
          }))
          return
        }
        if (POST_ONLY_ROUTES.has(route)) {
          res.setHeader('allow', 'POST')
          sendJson(res, 405, { ok: false, error: { code: 'INVALID_INPUT', message: `不支持 GET ${route}` } })
          return
        }
        sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `没有这个端点：${route}` } })
        return
      }

      if (method !== 'POST') {
        req.resume()
        res.setHeader('allow', 'GET, POST')
        sendJson(res, 405, { ok: false, error: { code: 'INVALID_INPUT', message: `不支持 ${method} ${route}` } })
        return
      }

      const maxBytes = route === '/import' || route === '/script' ? MAX_IMPORT_BODY_BYTES : MAX_BODY_BYTES
      const body = await readJsonBody(req, maxBytes)
      if (!isPlainObject(body)) {
        sendJson(res, 400, { ok: false, error: { code: 'INVALID_INPUT', message: '请求体必须是 JSON 对象' } })
        return
      }

      if (route === '/action') {
        const action = body.action
        let result
        if (action === 'create') {
          result = await connections.create(body.profile)
        } else if (action === 'update') {
          result = await connections.update(body.id, body.patch)
        } else if (action === 'delete') {
          result = await connections.remove(body.id, body.confirmName)
        } else if (action === 'duplicate') {
          result = await connections.duplicate(body.id, body.newName)
        } else {
          sendJson(res, 400, { ok: false, error: { code: 'INVALID_INPUT', message: 'action 只能是 create / update / delete / duplicate', field: 'action' } })
          return
        }
        if (result.ok !== true) {
          sendFailure(res, result)
          return
        }
        sendJson(res, 200, { ...result, connections: connections.stateView().connections })
        return
      }

      if (route === '/test') {
        const result = await connections.test({ id: body.id, profile: body.profile })
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/describe') {
        const result = await data.describe({
          connectionId: body.connectionId,
          database: body.database,
          schema: body.schema,
          table: body.table,
        })
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/query') {
        const result = await data.query({
          connectionId: body.connectionId,
          database: body.database,
          schema: body.schema,
          sql: body.sql,
          operation: body.operation,
          maxRows: body.maxRows,
          timeoutMs: body.timeoutMs,
        })
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/rows') {
        const result = await data.tablePage({
          connectionId: body.connectionId,
          database: body.database,
          schema: body.schema,
          table: body.table,
          page: body.page,
          pageSize: body.pageSize,
          sort: body.sort,
          filters: body.filters,
          count: body.count,
          timeoutMs: body.timeoutMs,
        })
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/rows/insert' || route === '/rows/update' || route === '/rows/delete') {
        const input = {
          connectionId: body.connectionId,
          database: body.database,
          schema: body.schema,
          table: body.table,
          values: body.values,
          key: body.key,
          keys: body.keys,
          changes: body.changes,
          dryRun: body.dryRun,
          confirm: body.confirm,
          timeoutMs: body.timeoutMs,
        }
        const result = route === '/rows/insert'
          ? await data.insertRow(input)
          : route === '/rows/update'
            ? await data.updateRow(input)
            : await data.deleteRow(input)
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/import') {
        const result = await data.importRows({
          connectionId: body.connectionId,
          database: body.database,
          schema: body.schema,
          table: body.table,
          format: body.format,
          text: body.text,
          header: body.header,
          mapping: body.mapping,
          dryRun: body.dryRun,
          stopOnError: body.stopOnError,
        })
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/script') {
        const result = await data.script({
          connectionId: body.connectionId,
          database: body.database,
          schema: body.schema,
          sql: body.sql,
          useTransaction: body.useTransaction,
          stopOnError: body.stopOnError,
          dryRun: body.dryRun,
          confirm: body.confirm,
        })
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/mongo/query') {
        const result = await data.mongoQuery({
          connectionId: body.connectionId,
          database: body.database,
          operation: body.operation,
          maxRows: body.maxRows,
          timeoutMs: body.timeoutMs,
        })
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/mongo/write') {
        const result = await data.mongoWrite({
          connectionId: body.connectionId,
          database: body.database,
          operation: body.operation,
          confirm: body.confirm,
          timeoutMs: body.timeoutMs,
        })
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/redis/value') {
        const result = await data.redisGet({
          connectionId: body.connectionId,
          database: body.database,
          key: body.key,
          cursor: body.cursor,
          count: body.count,
        })
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/redis/command') {
        const result = await data.redisCommand({
          connectionId: body.connectionId,
          database: body.database,
          command: body.command,
          confirm: body.confirm,
          timeoutMs: body.timeoutMs,
        })
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/redis/write') {
        const result = await data.redisWrite({
          connectionId: body.connectionId,
          database: body.database,
          op: body.op,
          key: body.key,
          field: body.field,
          value: body.value,
          score: body.score,
          index: body.index,
          count: body.count,
          side: body.side,
          ttlMs: body.ttlMs,
          newKey: body.newKey,
          dryRun: body.dryRun,
          timeoutMs: body.timeoutMs,
        })
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      if (route === '/history/clear') {
        await history.clear(typeof body.connectionId === 'string' ? body.connectionId : undefined)
        sendJson(res, 200, { ok: true, entries: history.list({ limit: 50 }) })
        return
      }

      if (route === '/sqlite/create') {
        const result = await createSqliteFile(body.path, body.confirm === true)
        if (result.ok !== true) sendFailure(res, result)
        else sendJson(res, 200, result)
        return
      }

      sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `没有这个端点：${route}` } })
    } catch (error) {
      if (typeof (error as { status?: unknown }).status === 'number') {
        const shaped = error as { status: number; code?: string; message?: string }
        sendJson(res, shaped.status, {
          ok: false,
          error: { code: shaped.code ?? 'INVALID_INPUT', message: shaped.message ?? '请求不合法' },
        })
        return
      }
      report('处理 /db-connections-api 请求失败', error)
      const failure = failureOf(error)
      sendFailure(res, failure)
    }
  }
}

/** 注册 `/db-connections-api` 的全部端点。 */
export function registerApi(webServer: WebServerLike, deps: ApiDependencies): () => void {
  if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
    throw new TypeError('registerApi 需要 webServer 服务')
  }
  return webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: createApiHandler(deps),
  })
}
