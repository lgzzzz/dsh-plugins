/**
 * `/db-connections-api` 同源路由：Web 工作台的全部取数与动作。
 *
 * - 注册为 `prefix` 且不写 `auth`：默认 required，请求必须来自活着的 Peer（浏览器带会话 cookie）。
 * - 只接受 GET / POST；请求体上限普通接口 256 KiB、导入 / 脚本 / 签票 8 MiB，读取超过 10 秒按 408 处理。
 * - `Sec-Fetch-Site` 存在且不是 `same-origin` / `none` 时拒绝（纵深防御；异源 Origin 已由宿主拒绝）。
 * - 客户端在请求体未读完或响应未结束时断开，会让透传给数据层的 `AbortSignal` 中止。
 * - 业务错误用 `{ ok:false, error:{ code, message, field?, hint? } }`，HTTP 状态按错误码映射。
 * - 危险操作要求「服务端签发的一次性确认票据」（见 `./http-confirmation.ts`）：调用方先
 *   `POST /confirm/issue` 把将要执行的那份 body 原样交上来换票据，执行时带 `ticket`，
 *   服务端重新算摘要、核对用途并作废票据。请求体里的 `confirm: true` 只是兼容字段，
 *   **不再参与授权判定**；数据层看到的 `confirm` 只由本层在票据核验通过后注入。
 *   数据层仍保留自己的 `approved` / `confirm` 门槛：本层注入的是「HTTP 已核验票据」这一
 *   内部结论，两层语义一致但互不替代；不是把客户端的布尔再传一遍。
 *
 * 残余风险（README 的「限制」需要写同样的内容，README 不归本文件改）：
 * - 票据只解决「请求体自证确认 / 重放 / 批准 A 却执行 B」，**不证明人类在场**。本机同一
 *   OS 用户的任何进程（包括具备 bash 能力的模型）都可以先合法调 `/confirm/issue` 再执行。
 * - 认证边界仍是「本机会话 cookie」；`~/.dsh/.credentials.yaml` 的签名密钥同用户可读
 *   （审计 C-1），票据不提供 OS 级隔离。真正的「用户在场」只能走 Agent 工具的
 *   `tools/pre-execute` 审批通道。
 * - SQLite 的 `ATTACH` 采取严格口径：默认拒绝；只有「连接已开启写操作 + 本次票据有效」
 *   才放行，且票据本身仍是同用户可自行签发的（见上一条）。
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ConnectionRecord } from '../protocol.ts'
import { STATUS_OF_CODE, failureOf } from './errors.ts'
import type { ConnectionsService } from './connections.ts'
import type { DataService } from './data.ts'
import { dialectOf } from './data-shared.ts'
import type { HistoryStore } from './history.ts'
import {
  CONFIRMATION_KINDS,
  createConfirmationStore,
  payloadDigest,
  type ConfirmationFailCode,
  type ConfirmationKind,
  type ConfirmationStore,
} from './http-confirmation.ts'
import { MAX_BODY_BYTES, MAX_IMPORT_BODY_BYTES } from './limits.ts'
import { classifyRedisCommand, parseCommandLine } from './redis/commands.ts'
import { classifyScript, type ClassifiedStatement } from './sql/safety.ts'
import type { SqlDialect } from './sql/tokenize.ts'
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
  /**
   * 确认票据存储。生产由 `index.ts` 注入（随插件生命周期 `clear()`）；
   * 单测不传时自建一个，避免调用方为了测试再造一个依赖。
   */
  confirmations?: ConfirmationStore
  onError?: (message: string, error?: unknown) => void
}

/** 发送 JSON 响应。 */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.end(JSON.stringify(payload))
}

/** 发送失败信封。 */
interface FailureEnvelope {
  ok: false
  error: { code: string; message: string; field?: string; hint?: string; detail?: string }
}

function sendFailure(res: ServerResponse, failure: FailureEnvelope): void {
  const status = STATUS_OF_CODE[failure.error.code as keyof typeof STATUS_OF_CODE] ?? 500
  sendJson(res, status, failure)
}

/** 成功走 200，失败按错误码映射状态码（GET / POST 数据端点共用）。 */
function sendResult(res: ServerResponse, result: { ok: boolean }): void {
  if (result.ok !== true) {
    sendFailure(res, result as unknown as FailureEnvelope)
    return
  }
  sendJson(res, 200, result)
}

/** 请求体读取超时：10 秒没读完按 408 处理。 */
export const BODY_READ_TIMEOUT_MS = 10_000

/** 读 JSON 请求体；空体当 `{}`。超时 408、超限 413；`signal` 中止时也以 408 结束。 */
export function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number = BODY_READ_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const cleanup = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      req.removeListener('data', onData)
      req.removeListener('end', onEnd)
      req.removeListener('error', onError)
      req.removeListener('close', onClose)
      signal?.removeEventListener('abort', onAbort)
    }

    const fail = (status: number, code: string, message: string): void => {
      if (settled) return
      settled = true
      cleanup()
      chunks.length = 0
      req.resume()
      reject(Object.assign(new Error(message), { status, code }))
    }

    const succeed = (value: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }

    const onData = (chunk: Buffer): void => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        fail(413, 'PAYLOAD_TOO_LARGE', `请求体超过 ${maxBytes} 字节`)
        return
      }
      chunks.push(chunk)
    }

    const onEnd = (): void => {
      if (settled) return
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        succeed({})
        return
      }
      try {
        succeed(JSON.parse(text))
      } catch (error) {
        fail(400, 'INVALID_INPUT', `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const onError = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const onClose = (): void => {
      fail(408, 'REQUEST_TIMEOUT', '请求体还没读完，连接已关闭')
    }

    const onAbort = (): void => {
      fail(408, 'REQUEST_TIMEOUT', '请求已取消')
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('close', onClose)
    timer = setTimeout(
      () => fail(408, 'REQUEST_TIMEOUT', `读取请求体超时（${timeoutMs} 毫秒）`),
      timeoutMs,
    )
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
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

/** 把取消信号附加到数据层输入。 */
function withSignal<T extends object>(input: T, signal: AbortSignal): T & { signal: AbortSignal } {
  return { ...input, signal }
}

/** 票据失败时的统一提示。 */
const CONFIRM_HINT = '先 POST /confirm/issue：body 与本次执行完全相同（可另加 kind），拿到 ticket 后原样带上重试。票据 90 秒内有效且只能使用一次。'

/** 发送票据失败信封；状态码统一走 `errors.ts` 的 `STATUS_OF_CODE`（三个码都是 403）。 */
function sendConfirmationFailure(res: ServerResponse, code: ConfirmationFailCode, message: string): void {
  sendJson(res, STATUS_OF_CODE[code], { ok: false, error: { code, message, hint: CONFIRM_HINT } })
}

/** 取连接记录；不存在或参数不合法时返回 undefined（随后数据层会返回 NOT_FOUND / INVALID_INPUT）。 */
function recordOrUndefined(connections: ConnectionsService, id: unknown): ConnectionRecord | undefined {
  if (typeof id !== 'string' || id === '') return undefined
  if (typeof connections.requireRecord !== 'function') return undefined
  try {
    return connections.requireRecord(id)
  } catch {
    return undefined
  }
}

/** 连接对应的 SQL 方言；非 SQL 连接或连接不存在时返回 undefined。 */
function sqlDialectOf(connections: ConnectionsService, connectionId: unknown): SqlDialect | undefined {
  const record = recordOrUndefined(connections, connectionId)
  if (record === undefined) return undefined
  try {
    return dialectOf(record)
  } catch {
    return undefined
  }
}

/** 按连接方言分类脚本；方言未知（连接不存在 / 非 SQL）或 SQL 不是字符串时返回 undefined。 */
function classifyForConnection(
  connections: ConnectionsService,
  connectionId: unknown,
  sql: unknown,
): ClassifiedStatement[] | undefined {
  if (typeof sql !== 'string' || sql.trim() === '') return undefined
  const dialect = sqlDialectOf(connections, connectionId)
  if (dialect === undefined) return undefined
  return classifyScript(sql, dialect)
}

/**
 * SQLite 脚本是否 ATTACH 了连接之外的数据库文件（审计 C-4）。
 * 按「语句首关键字」判定：字符串字面量与注释里的 ATTACH 不算，避免误杀。
 */
function hasSqliteAttach(
  record: ConnectionRecord | undefined,
  classified: ClassifiedStatement[] | undefined,
): boolean {
  if (record === undefined || record.type !== 'sqlite' || classified === undefined) return false
  return classified.some(item => item.keyword === 'ATTACH')
}

/** Redis 命令是否高危；解析 / 分类失败交给数据层报同样的参数错误，这里不拦。 */
function isDangerousRedisCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false
  try {
    const tokens = parseCommandLine(command)
    if (tokens.length === 0) return false
    return classifyRedisCommand(tokens) === 'dangerous'
  } catch {
    return false
  }
}

/**
 * Mongo 写里数据层要求确认的操作：单文档写（deleteOne / updateOne / replaceOne）与批量写
 * 一样不可逆，数据层对它们统一 `requireDangerousApproval`（审计 D-4 / C-9）。
 * 这里必须与 `data-nosql.ts` 的 `MONGO_GUARDED_WRITE_OPS` 保持一致。
 */
const MONGO_CONFIRMED_WRITE_OPS: ReadonlySet<string> = new Set([
  'updateOne',
  'updateMany',
  'replaceOne',
  'deleteOne',
  'deleteMany',
])

/** Mongo 写操作是否需要票据（与数据层的确认名单一致）。 */
function isConfirmedMongoWrite(operation: unknown): boolean {
  if (!isPlainObject(operation)) return false
  return typeof operation.op === 'string' && MONGO_CONFIRMED_WRITE_OPS.has(operation.op)
}

/** 一次删除多个 key（批量删除）按危险操作处理。 */
function isBatchRowDelete(keys: unknown): boolean {
  return Array.isArray(keys) && keys.length > 1
}

/**
 * 核验并消费一张票据。
 * @returns 通过返回 true；失败时已写好 4xx 响应并返回 false。
 */
function consumeTicket(
  res: ServerResponse,
  confirmations: ConfirmationStore,
  kind: ConfirmationKind,
  body: Record<string, unknown>,
  what: string,
): boolean {
  const outcome = confirmations.consume({ kind, digest: payloadDigest(body), ticket: body.ticket })
  if (outcome.ok === true) return true
  const reason = outcome.code === 'CONFIRM_REQUIRED'
    ? '缺少确认票据（请求体里的 confirm:true 不再被当作授权）'
    : outcome.code === 'CONFIRM_EXPIRED'
      ? '确认票据已过期'
      : '确认票据无效：不存在、已被使用，或与本次请求体 / 操作类型不匹配'
  sendConfirmationFailure(res, outcome.code, `${what}需要二次确认：${reason}`)
  return false
}

/** 只接受 GET 的路由；POST 访问时回 405 + `Allow: GET`。 */
const GET_ONLY_ROUTES = new Set([
  '/state',
  '/databases',
  '/schemas',
  '/tables',
  '/history',
  '/redis/keys',
])

/** 只接受 POST 的路由；GET 访问时回 405 而不是 404。 */
const POST_ONLY_ROUTES = new Set([
  '/confirm/issue',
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
  // 票据存储：生产由 index.ts 注入并随插件生命周期清理；单测不传时自建。
  const confirmations = deps.confirmations ?? createConfirmationStore()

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

    // 纵深防御：浏览器会带 Sec-Fetch-Site；CLI / 测试不带，缺失不拒绝（认证仍是主控）。
    const fetchSiteHeader = req.headers['sec-fetch-site']
    const fetchSite = Array.isArray(fetchSiteHeader) ? fetchSiteHeader[0] : fetchSiteHeader
    if (typeof fetchSite === 'string' && fetchSite !== '') {
      const normalized = fetchSite.toLowerCase()
      if (normalized !== 'same-origin' && normalized !== 'none') {
        sendJson(res, 403, {
          ok: false,
          error: { code: 'FORBIDDEN', message: `拒绝非同一来源的请求（Sec-Fetch-Site: ${fetchSite}）` },
        })
        return
      }
    }

    // 请求体未读完、或响应未结束时客户端断开 → 取消信号传到数据层。
    const aborter = new AbortController()
    const abortOnce = (message: string): void => {
      if (!aborter.signal.aborted) aborter.abort(new Error(message))
    }
    req.on('close', () => {
      // Node 会在正常 POST 读完请求体后也触发 req.close（complete=true），不能误取消。
      if (req.complete !== true) abortOnce('客户端在请求体完成前断开')
    })
    res.on('close', () => {
      if (res.writableEnded !== true) abortOnce('客户端已断开连接')
    })
    const signal = aborter.signal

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
            // 存储健康度（E-4 / E-12）：让界面能告诉用户「配置曾被整份留档 / 有记录被跳过」。
            revision: view.revision,
            ...(view.lastBackup === undefined ? {} : { lastBackup: view.lastBackup }),
            ...(view.droppedRecords === undefined ? {} : { droppedRecords: view.droppedRecords }),
          })
          return
        }
        if (route === '/databases') {
          sendResult(res, await data.listDatabases(withSignal({ connectionId: readQuery(url, 'connectionId') }, signal)))
          return
        }
        if (route === '/schemas') {
          sendResult(res, await data.listSchemas(withSignal({
            connectionId: readQuery(url, 'connectionId'),
            database: readQuery(url, 'database'),
          }, signal)))
          return
        }
        if (route === '/tables') {
          sendResult(res, await data.listTables(withSignal({
            connectionId: readQuery(url, 'connectionId'),
            database: readQuery(url, 'database'),
            schema: readQuery(url, 'schema'),
            like: readQuery(url, 'like'),
          }, signal)))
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
          sendResult(res, await data.redisScan(withSignal({
            connectionId: readQuery(url, 'connectionId'),
            database: readQuery(url, 'database'),
            pattern: readQuery(url, 'pattern'),
            cursor: readQuery(url, 'cursor'),
            count: readQuery(url, 'count') === undefined ? undefined : Number(readQuery(url, 'count')),
          }, signal)))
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
        res.setHeader('allow', GET_ONLY_ROUTES.has(route) ? 'GET' : 'GET, POST')
        sendJson(res, 405, { ok: false, error: { code: 'INVALID_INPUT', message: `不支持 ${method} ${route}` } })
        return
      }

      if (GET_ONLY_ROUTES.has(route)) {
        req.resume()
        res.setHeader('allow', 'GET')
        sendJson(res, 405, { ok: false, error: { code: 'INVALID_INPUT', message: `不支持 POST ${route}；该端点只接受 GET` } })
        return
      }

      // `/confirm/issue` 交上来的就是 `/script` / `/import` 那份 body，按大上限读。
      const maxBytes = route === '/import' || route === '/script' || route === '/confirm/issue'
        ? MAX_IMPORT_BODY_BYTES
        : MAX_BODY_BYTES
      const body = await readJsonBody(req, maxBytes, BODY_READ_TIMEOUT_MS, signal)
      if (!isPlainObject(body)) {
        sendJson(res, 400, { ok: false, error: { code: 'INVALID_INPUT', message: '请求体必须是 JSON 对象' } })
        return
      }

      // 票据签发：对收到的那份 body 原样算摘要（客户端随后把同一份 body + ticket 发给执行端点）。
      // `kind` 是票据元数据，不参与摘要，因此 issue 时加上它不会改变执行端的 digest。
      if (route === '/confirm/issue') {
        const kind = body.kind
        if (typeof kind !== 'string' || !(CONFIRMATION_KINDS as readonly string[]).includes(kind)) {
          sendJson(res, 400, {
            ok: false,
            error: {
              code: 'INVALID_INPUT',
              message: `kind 必须是 ${CONFIRMATION_KINDS.join(' / ')} 之一`,
              field: 'kind',
              hint: CONFIRM_HINT,
            },
          })
          return
        }
        const issued = confirmations.issue({ kind: kind as ConfirmationKind, digest: payloadDigest(body) })
        sendJson(res, 200, { ok: true, ticket: issued.ticket, expiresAt: issued.expiresAt, kind })
        return
      }

      if (route === '/action') {
        const action = body.action
        if (action !== 'create' && action !== 'update' && action !== 'delete' && action !== 'duplicate') {
          sendJson(res, 400, { ok: false, error: { code: 'INVALID_INPUT', message: 'action 只能是 create / update / delete / duplicate', field: 'action' } })
          return
        }
        // 配置类提权点：自带写开关的 create、改 allowWrites、删除配置都要票据。
        if (action === 'create') {
          if (isPlainObject(body.profile) && body.profile.allowWrites === true
            && !consumeTicket(res, confirmations, 'config', body, '创建「允许写操作」的连接')) return
        } else if (action === 'update') {
          const patch = isPlainObject(body.patch) ? body.patch : undefined
          if (patch !== undefined && Object.hasOwn(patch, 'allowWrites')) {
            const record = recordOrUndefined(connections, body.id)
            const current = record?.allowWrites === true
            const next = patch.allowWrites === true
            if (next !== current) {
              // 关闭 → 打开是提权：还必须在 confirmName 里逐字写出连接名（不接受请求体布尔）。
              if (next && !current && record !== undefined
                && (typeof body.confirmName !== 'string' || body.confirmName !== record.name)) {
                sendJson(res, 400, {
                  ok: false,
                  error: {
                    code: 'CONFIRM_MISMATCH',
                    message: `把连接「${record.name}」的「允许写操作」从关闭改为开启，需要在 confirmName 里逐字填写连接名`,
                    field: 'confirmName',
                    hint: '提权操作不接受请求体里的 confirm 布尔；请先 POST /confirm/issue 拿票据。',
                  },
                })
                return
              }
              const what = next && !current ? '打开「允许写操作」（提权）' : '修改「允许写操作」'
              if (!consumeTicket(res, confirmations, 'config', body, what)) return
            }
          }
        } else if (action === 'delete') {
          // 删除配置仍由 connections.remove 校验 confirmName 逐字相等；这里再加一次性票据。
          if (!consumeTicket(res, confirmations, 'config', body, '删除连接配置')) return
        }
        let result
        if (action === 'create') {
          result = await connections.create(body.profile)
        } else if (action === 'update') {
          result = await connections.update(body.id, body.patch)
        } else if (action === 'delete') {
          result = await connections.remove(body.id, body.confirmName)
        } else {
          result = await connections.duplicate(body.id, body.newName)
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
        const result = await data.describe(withSignal({
          connectionId: body.connectionId,
          database: body.database,
          schema: body.schema,
          table: body.table,
        }, signal))
        sendResult(res, result)
        return
      }

      if (route === '/query') {
        const result = await data.query(withSignal({
          connectionId: body.connectionId,
          database: body.database,
          schema: body.schema,
          sql: body.sql,
          operation: body.operation,
          maxRows: body.maxRows,
          timeoutMs: body.timeoutMs,
        }, signal))
        sendResult(res, result)
        return
      }

      if (route === '/rows') {
        const result = await data.tablePage(withSignal({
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
        }, signal))
        sendResult(res, result)
        return
      }

      if (route === '/rows/insert' || route === '/rows/update' || route === '/rows/delete') {
        // 一次删除多个 key 属于批量删除：要求票据。单 key 删除仍只受 allowWrites 约束。
        // 票据通过后由本层向数据层传 confirm:true（服务端内部结论，不复信 body.confirm）。
        let batchConfirmed = false
        if (route === '/rows/delete' && isBatchRowDelete(body.keys)) {
          if (!consumeTicket(res, confirmations, 'rows-write', body, '批量删除多行')) return
          batchConfirmed = true
        }
        const input = withSignal({
          connectionId: body.connectionId,
          database: body.database,
          schema: body.schema,
          table: body.table,
          values: body.values,
          key: body.key,
          keys: body.keys,
          changes: body.changes,
          dryRun: body.dryRun,
          confirm: batchConfirmed,
          timeoutMs: body.timeoutMs,
        }, signal)
        const result = route === '/rows/insert'
          ? await data.insertRow(input)
          : route === '/rows/update'
            ? await data.updateRow(input)
            : await data.deleteRow(input)
        sendResult(res, result)
        return
      }

      if (route === '/import') {
        const result = await data.importRows(withSignal({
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
        }, signal))
        sendResult(res, result)
        return
      }

      if (route === '/script') {
        // dryRun 只做分类预览、不执行任何语句，因此不要求票据；为了让数据层把分类结果返回给
        // 确认框（数据层的“需要确认”检查在 dryRun 之前），dryRun 时向数据层传 confirm:true。
        // `confirmed` 只有票据核验通过（或 ATTACH 被放行）后才为 true，再作为 `confirm: true`
        // 传给数据层：这是 HTTP 层核验后的内部结论，**不是复信请求体里的 confirm**。
        // 数据层继续保留自己的 approved / confirm 门槛，两层语义一致但互不替代。
        let confirmed = body.dryRun === true
        if (body.dryRun !== true) {
          const record = recordOrUndefined(connections, body.connectionId)
          const classified = classifyForConnection(connections, body.connectionId, body.sql)
          if (hasSqliteAttach(record, classified)) {
            // C-4 严格口径：SQLite 的 ATTACH 会写「连接配置之外」的本机文件，默认拒绝；
            // 只有「连接已开启写操作 + 本次票据有效」才放行（两条都满足才算显式许可）。
            if (record === undefined || record.allowWrites !== true) {
              sendJson(res, 400, {
                ok: false,
                error: {
                  code: 'INVALID_INPUT',
                  message: 'SQLite 连接不允许通过脚本 ATTACH 其它数据库文件：它会写入连接配置之外的本机路径',
                  field: 'sql',
                  hint: '请把目标文件作为独立连接添加；确实需要 ATTACH 时，先打开该连接的「允许写操作」并携带确认票据。',
                },
              })
              return
            }
            if (!consumeTicket(res, confirmations, 'script', body, 'SQLite ATTACH 外部数据库文件')) return
            confirmed = true
          } else if (classified?.some(item => item.class === 'dangerous') === true) {
            if (!consumeTicket(res, confirmations, 'script', body, '包含危险语句（DDL / 权限 / 事务控制等）的脚本')) return
            confirmed = true
          }
        }
        const result = await data.script(withSignal({
          connectionId: body.connectionId,
          database: body.database,
          schema: body.schema,
          sql: body.sql,
          useTransaction: body.useTransaction,
          stopOnError: body.stopOnError,
          dryRun: body.dryRun,
          confirm: confirmed,
        }, signal))
        sendResult(res, result)
        return
      }

      if (route === '/mongo/query') {
        const result = await data.mongoQuery(withSignal({
          connectionId: body.connectionId,
          database: body.database,
          operation: body.operation,
          maxRows: body.maxRows,
          timeoutMs: body.timeoutMs,
        }, signal))
        sendResult(res, result)
        return
      }

      if (route === '/mongo/write') {
        // 数据层要求确认的 5 种写都要票据：批量写与单文档写一样不可逆。
        // 票据通过 → 向数据层传 confirm:true（HTTP 层的核验结论）。
        let confirmed = false
        if (isConfirmedMongoWrite(body.operation)) {
          if (!consumeTicket(res, confirmations, 'mongo-write', body, 'MongoDB 文档写（update / replace / delete）')) return
          confirmed = true
        }
        const result = await data.mongoWrite(withSignal({
          connectionId: body.connectionId,
          database: body.database,
          operation: body.operation,
          confirm: confirmed,
          timeoutMs: body.timeoutMs,
        }, signal))
        sendResult(res, result)
        return
      }

      if (route === '/redis/value') {
        const result = await data.redisGet(withSignal({
          connectionId: body.connectionId,
          database: body.database,
          key: body.key,
          cursor: body.cursor,
          count: body.count,
        }, signal))
        sendResult(res, result)
        return
      }

      if (route === '/redis/command') {
        // 高危 Redis 命令（FLUSHALL / CONFIG / EVAL 等）要求票据。
        // 票据通过 → 向数据层传 confirm:true（HTTP 层的核验结论）。
        let confirmed = false
        if (isDangerousRedisCommand(body.command)) {
          if (!consumeTicket(res, confirmations, 'redis-command', body, '高危 Redis 命令')) return
          confirmed = true
        }
        const result = await data.redisCommand(withSignal({
          connectionId: body.connectionId,
          database: body.database,
          command: body.command,
          confirm: confirmed,
          timeoutMs: body.timeoutMs,
        }, signal))
        sendResult(res, result)
        return
      }

      if (route === '/redis/write') {
        // 结构化删除 / 重命名键是不可逆的（rename 还会覆盖目标键）：与命令台的 DEL / RENAME 一致，
        // 要求一次性票据；通过后由本层向数据服务传 confirm:true（不是相信客户端布尔）。
        const redisWriteOp = body.op
        if (redisWriteOp === 'del' || redisWriteOp === 'rename') {
          if (!consumeTicket(res, confirmations, 'redis-write', body, '删除 / 重命名 Redis 键')) return
        }
        const result = await data.redisWrite(withSignal({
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
          ...(redisWriteOp === 'del' || redisWriteOp === 'rename' ? { confirm: true } : {}),
        }, signal))
        sendResult(res, result)
        return
      }

      if (route === '/history/clear') {
        // 清空审计历史本身不可追溯（C-7）：同样要求一次性票据。
        // 先校验参数再消费票据：把非字符串（或空字符串）的 connectionId 当成「未指定」
        // 会静默清空**全部**连接的历史 —— 畸形请求必须 400，不能 fail-open。
        const clearConnectionId = body.connectionId
        if (clearConnectionId !== undefined
          && (typeof clearConnectionId !== 'string' || clearConnectionId.trim() === '')) {
          sendJson(res, 400, {
            ok: false,
            error: { code: 'INVALID_INPUT', message: 'connectionId 必须是非空字符串；省略表示清空全部历史', field: 'connectionId' },
          })
          return
        }
        if (!consumeTicket(res, confirmations, 'history-clear', body, '清空查询历史')) return
        await history.clear(clearConnectionId)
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
