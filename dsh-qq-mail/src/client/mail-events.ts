/**
 * 新邮件事件订阅（浏览器半部）。
 *
 * 对接宿主 `GET ${API_PREFIX}/events` 的 SSE 端点：建立连接时宿主补发一次当前计数快照，
 * 新邮件到达时再推一条 `{"type":"inbox","folder":"INBOX","count":…,"at":…,"reason":…}`；本模块只监听
 * 默认 message 帧，坏 JSON / 坏形状静默忽略。`reason` 区分 `snapshot`（首次/重连快照）与
 * `new`（运行期间计数增加）；旧宿主缺少 `reason` 时保留为 undefined，调用方不得当作新邮件。
 * 断线交给浏览器 EventSource 自动重连；
 * 首个 open 不刷新，之后每次重连成功的 open 触发刷新，弥补断线期间可能丢失的事件。
 * 没有 EventSource 的环境安静降级为不订阅。
 *
 * 本模块不访问 DOM、不依赖 React，可在 Node 测试里注入假 EventSource。
 */

import { API_PREFIX, API_ROUTES } from '../protocol.ts'

/** 订阅回调收到的合法 inbox 事件。 */
export interface InboxEvent {
  type: 'inbox'
  folder: string
  count: number
  at: string
  /** 事件含义；旧宿主可能省略。只有 `'new'` 代表运行期间的新邮件到达。 */
  reason?: 'snapshot' | 'new'
}

/**
 * 刷新回调：收到合法 inbox 事件时传入事件；断线重连成功时传入 null（没有具体 folder，
 * 由调用方按 INBOX 处理）。首次建立连接不调用。
 */
export type InboxRefreshHandler = (event: InboxEvent | null) => void

/** 本模块用到的最小 EventSource 接口，便于测试注入假实现。 */
export interface MailEventSource {
  addEventListener(type: string, listener: EventListener): void
  removeEventListener?(type: string, listener: EventListener): void
  close(): void
}

/** 创建 EventSource 的工厂；返回 null 表示当前环境不可用。 */
export type MailEventSourceFactory = (url: string) => MailEventSource | null

/** 订阅选项。 */
export interface SubscribeMailEventsOptions {
  /**
   * 注入 EventSource 工厂（测试用）。省略时取当前环境的原生 EventSource；
   * 显式传 null 或环境无原生 EventSource 时安静降级。
   */
  createEventSource?: MailEventSourceFactory | null
}

/**
 * 拼出同源 SSE 端点地址。
 * @returns `${API_PREFIX}/events`。
 */
export function mailEventsUrl(): string {
  return `${API_PREFIX}${API_ROUTES.events}`
}

/**
 * 解析并校验一个 inbox 事件帧。
 * @param data - SSE message 帧的原始 data 文本。
 * @returns 合法事件；坏 JSON 或形状不符返回 null。
 */
export function parseInboxEvent(data: unknown): InboxEvent | null {
  if (typeof data !== 'string') return null
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const record = parsed as Record<string, unknown>
  if (record['type'] !== 'inbox') return null
  if (typeof record['folder'] !== 'string') return null
  if (typeof record['count'] !== 'number' || !Number.isFinite(record['count'])) return null
  if (typeof record['at'] !== 'string') return null
  const reason = record['reason']
  if (reason !== undefined && reason !== 'snapshot' && reason !== 'new') return null
  const event: InboxEvent = {
    type: 'inbox',
    folder: record['folder'],
    count: record['count'],
    at: record['at'],
  }
  if (reason !== undefined) event.reason = reason
  return event
}

/**
 * 取当前环境的原生 EventSource 工厂；环境没有 EventSource 时返回 null。
 * @returns 工厂或 null。
 */
function nativeEventSourceFactory(): MailEventSourceFactory | null {
  if (typeof EventSource === 'undefined') return null
  return url => new EventSource(url)
}

/**
 * 订阅邮箱事件。
 * @param onRefresh - 合法 inbox 事件或重连成功时调用。
 * @param options - 可注入假 EventSource。
 * @returns close 函数；重复调用安全，调用后不再触发任何回调。
 */
export function subscribeMailEvents(
  onRefresh: InboxRefreshHandler,
  options: SubscribeMailEventsOptions = {},
): () => void {
  const factory = options.createEventSource !== undefined
    ? options.createEventSource
    : nativeEventSourceFactory()
  if (factory === null) return () => {}

  let source: MailEventSource | null = null
  try {
    source = factory(mailEventsUrl())
  } catch {
    return () => {}
  }
  if (source === null) return () => {}
  const connection = source

  let connected = false
  let closed = false

  const handleOpen: EventListener = () => {
    if (closed) return
    if (connected) {
      onRefresh(null)
      return
    }
    connected = true
  }
  const handleMessage: EventListener = (event) => {
    if (closed) return
    const inbox = parseInboxEvent((event as MessageEvent).data)
    if (inbox !== null) onRefresh(inbox)
  }
  // 断线由浏览器自动重连，这里保持安静，不做额外请求或提示。
  const handleError: EventListener = () => {}

  connection.addEventListener('open', handleOpen)
  connection.addEventListener('message', handleMessage)
  connection.addEventListener('error', handleError)

  return () => {
    if (closed) return
    closed = true
    connection.removeEventListener?.('open', handleOpen)
    connection.removeEventListener?.('message', handleMessage)
    connection.removeEventListener?.('error', handleError)
    try {
      connection.close()
    } catch {
      // 关闭失败不影响卸载流程。
    }
  }
}
