/**
 * HTTP 二次确认票据（契约 B）。
 *
 * 旧实现把请求体里的 `confirm: true` 当作用户授权，但请求体完全由调用方自填，
 * 服务端无法区分「用户在界面上点了确认」与「脚本里写死了一个 true」。票据协议把它换成：
 *
 * 1. 调用方把**将要执行的那份请求体**原样 POST 到 `/confirm/issue`（可额外带 `kind`）；
 * 2. 服务端对 body 算摘要，签发一张 90 秒有效、只能消费一次的随机票据；
 * 3. 执行时带上 `ticket`，服务端重新算摘要并用端点自己的 `kind` 核对，成功后立刻作废。
 *
 * 摘要对键序不敏感（递归排序），并忽略顶层的 `ticket` / `confirm` / `kind`：
 * - `ticket` 是执行时才加的，自然不能参与摘要；
 * - `confirm` 保留字段兼容，但**已不再参与授权判定**，也就不能影响摘要；
 * - `kind` 是票据端点与执行端点之间的元数据（执行端点自己知道 kind），放在摘要外，
 *   客户端才能用同一份 body 先 issue 再执行。
 *
 * 残余风险（README 的「限制」也要写，本文件不负责改写 README）：
 * - 票据只解决「请求体自证确认 / 重放 / 批准 A 却执行 B」，**不证明人类在场**。本机同一 OS
 *   用户的任何进程（包括具备 bash 能力的模型）都可以先合法调用 `/confirm/issue` 再执行，
 *   两步都是正常请求；更强的保证只能来自 Agent 工具的 `tools/pre-execute` 审批通道。
 * - 票据不改变认证边界：会话 cookie 的签名密钥仍在本机 `$DSH_HOME/.credentials.yaml`，
 *   同用户可读（审计 C-1），票据不能替代 OS 级隔离。
 * - 票据只在内存里；宿主重启、插件重载即失效（这是期望行为）。
 */

import { createHash, randomBytes } from 'node:crypto'
import type { ErrorCode } from './errors.ts'

/** 票据用途：与危险端点的类别绑定，防止拿 A 类票据去执行 B 类操作。 */
export type ConfirmationKind =
  | 'script'
  | 'rows-write'
  | 'mongo-write'
  | 'redis-command'
  | 'redis-write'
  | 'config'
  | 'history-clear'

/** 全部合法的票据用途，按固定顺序排列（也用于 `kind` 参数校验与文档）。 */
export const CONFIRMATION_KINDS: readonly ConfirmationKind[] = [
  'script',
  'rows-write',
  'mongo-write',
  'redis-command',
  'redis-write',
  'config',
  'history-clear',
]

/** 默认有效期：90 秒。 */
export const DEFAULT_TICKET_TTL_MS = 90_000

/** 同时待用的票据上限：防止调用方无限 issue 把内存撑大（超限淘汰最早的一张）。 */
export const MAX_PENDING_TICKETS = 256

/**
 * 摘要时忽略的顶层字段：
 * - `ticket`：执行时才加；
 * - `confirm`：兼容字段，已不参与授权，也不该影响摘要；
 * - `kind`：票据元数据，执行端点自带 kind。
 */
const IGNORED_TOP_LEVEL_FIELDS: ReadonlySet<string> = new Set(['ticket', 'confirm', 'kind'])

/** 是否为普通对象。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 规范化一个 JSON 值：对象键递归排序、丢弃值为 `undefined` 的键，数组保持顺序。
 * 只处理 JSON 能表达的值（请求体来自 JSON.parse），其他类型原样交给 JSON.stringify。
 */
function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => (item === undefined ? null : canonicalValue(item)))
  }
  if (isPlainObject(value)) {
    // 用 null 原型：JSON 可以携带自己的 `__proto__` 键（`JSON.parse('{"__proto__":…}')`）。
    // 若把它赋给普通对象，会改到原型而不是自己的属性，`JSON.stringify` 时该字段被整段丢掉，
    // 于是两个只差 `__proto__` 内容的请求体得到同一个摘要（票据可跨这两份 body 复用）。
    // 用 null 原型保留它，摘要才对完整请求体敏感。
    const result: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(value).sort()) {
      const item = value[key]
      if (item === undefined) continue
      result[key] = canonicalValue(item)
    }
    return result
  }
  return value
}

/**
 * 规范化 JSON 文本：键序无关、忽略 `undefined` 键，数组保序。
 * 同一份语义的请求体必须得到同一个字符串，摘要才稳定。
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value)) ?? 'null'
}

/**
 * 请求体摘要：`sha256(canonicalJson(去掉顶层 ticket / confirm / kind 的 body))`，十六进制小写。
 * 非对象 body 按空对象处理（HTTP 层已拒绝非对象，这里只是兜底）。
 */
export function payloadDigest(body: unknown): string {
  const source = isPlainObject(body) ? body : {}
  // 同上：`__proto__` 也必须是自己的属性，不能因为赋值到原型而在摘要里消失。
  const stripped: Record<string, unknown> = Object.create(null)
  for (const [key, value] of Object.entries(source)) {
    if (IGNORED_TOP_LEVEL_FIELDS.has(key)) continue
    if (value === undefined) continue
    stripped[key] = value
  }
  return createHash('sha256').update(canonicalJson(stripped), 'utf8').digest('hex')
}

/** 消费失败码；`ok:true` 时没有码。取值来自 `errors.ts` 的稳定错误码，状态码也用它映射。 */
export type ConfirmationFailCode = Extract<ErrorCode, 'CONFIRM_REQUIRED' | 'CONFIRM_INVALID' | 'CONFIRM_EXPIRED'>

/** 一次消费的结果。 */
export type ConfirmationConsumeResult = { ok: true } | { ok: false; code: ConfirmationFailCode }

/** 票据存储（内存、一次性、短时效）。 */
export interface ConfirmationStore {
  /** 签发一张票据；同一 `kind` + `digest` 可重复签发（每次都是新票据）。 */
  issue(input: { kind: ConfirmationKind; digest: string }): { ticket: string; expiresAt: number }
  /** 消费票据：成功即作废；`ticket` 缺失返回 CONFIRM_REQUIRED。 */
  consume(input: { kind: ConfirmationKind; digest: string; ticket: unknown }): ConfirmationConsumeResult
  /** 清空全部票据（插件禁用 / 卸载时调用）。 */
  clear(): void
  /** 当前待用票据数（只给测试与诊断用）。 */
  pending(): number
}

/** 票据记录。 */
interface TicketEntry {
  kind: ConfirmationKind
  digest: string
  expiresAt: number
}

/**
 * 创建票据存储。
 * @param options.ttlMs 有效期，默认 {@link DEFAULT_TICKET_TTL_MS}。
 * @param options.now 时钟注入（测试过期用），默认 `Date.now`。
 */
export function createConfirmationStore(options: { ttlMs?: number; now?: () => number } = {}): ConfirmationStore {
  const ttlMs = typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
    ? options.ttlMs
    : DEFAULT_TICKET_TTL_MS
  const now = typeof options.now === 'function' ? options.now : Date.now
  const tickets = new Map<string, TicketEntry>()

  /** 删掉已过期的票据（消费与签发前都会调用，避免 Map 无限增长）。 */
  const pruneExpired = (nowMs: number): void => {
    for (const [ticket, entry] of tickets) {
      if (nowMs >= entry.expiresAt) tickets.delete(ticket)
    }
  }

  /** 生成不重复的票据串（192 位随机，base64url）。 */
  const createTicket = (): string => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const candidate = randomBytes(24).toString('base64url')
      if (!tickets.has(candidate)) return candidate
    }
    throw new Error('生成确认票据失败：随机串连续冲突')
  }

  return {
    issue(input) {
      const kind = input.kind
      if (!CONFIRMATION_KINDS.includes(kind)) {
        throw new TypeError(`票据用途不合法：${String(kind)}`)
      }
      if (typeof input.digest !== 'string' || input.digest === '') {
        throw new TypeError('票据摘要不能为空')
      }
      const nowMs = now()
      pruneExpired(nowMs)
      // 超出上限时淘汰最早过期的票据（Map 保持插入顺序）。
      while (tickets.size >= MAX_PENDING_TICKETS) {
        const oldest = tickets.keys().next()
        if (oldest.done === true) break
        tickets.delete(oldest.value)
      }
      const ticket = createTicket()
      const expiresAt = nowMs + ttlMs
      tickets.set(ticket, { kind, digest: input.digest, expiresAt })
      return { ticket, expiresAt }
    },

    consume(input) {
      const ticket = input.ticket
      if (typeof ticket !== 'string' || ticket.trim() === '') {
        return { ok: false, code: 'CONFIRM_REQUIRED' }
      }
      const nowMs = now()
      const entry = tickets.get(ticket)
      if (entry === undefined) {
        // 不存在：可能是伪造、已消费、已清理或插件刚重启。
        return { ok: false, code: 'CONFIRM_INVALID' }
      }
      if (nowMs >= entry.expiresAt) {
        tickets.delete(ticket)
        return { ok: false, code: 'CONFIRM_EXPIRED' }
      }
      if (entry.kind !== input.kind || entry.digest !== input.digest) {
        // 不删：票据仍可用于它原本绑定的那份请求体；但摘要不可猜测，重试没有放大风险。
        return { ok: false, code: 'CONFIRM_INVALID' }
      }
      // 一次性：成功即作废。
      tickets.delete(ticket)
      return { ok: true }
    },

    clear() {
      tickets.clear()
    },

    pending() {
      pruneExpired(now())
      return tickets.size
    },
  }
}
