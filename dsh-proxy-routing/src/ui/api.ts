/**
 * `/proxy-api` 的浏览器侧客户端与线格式类型。
 *
 * 面板只走同源 cookie 取数；响应体一律当 JSON 文本读，错误信息从 `{ error }` 里取。
 */

/** 内核环形日志的一行。 */
export interface LogLine {
  time: number
  source: string
  text: string
}

/** 归一化后的出口分类：代理（proxy 或节点 tag）、直连、拦截。 */
export type TrafficVerdict = 'proxy' | 'direct' | 'block'

/** 一条连接记录（`/traffic` 的展示形状）。 */
export interface TrafficEntry {
  time: number
  source: string
  network: 'tcp' | 'udp'
  inbound: string
  /** 目的域名或 IP。 */
  host: string
  port: number | null
  /** 仅明文 HTTP 有：已脱敏的路径。 */
  path?: string
  /** 实际命中的出站 tag。 */
  out: string
  /** 出口展示名；节点出口是节点名字。 */
  outLabel: string
  verdict: TrafficVerdict
}

/** `/traffic` 的响应。 */
export interface TrafficView {
  /** 访问日志是否正在写。 */
  live: boolean
  /** `live: false` 的原因。 */
  reason?: string
  /** 访问日志文件路径。 */
  file: string
  /** 命中项，最新在前。 */
  entries: TrafficEntry[]
  summary: {
    matched: number
    proxied: number
    direct: number
    blocked: number
    byOut: Record<string, number>
    first: number | null
    last: number | null
  }
  window: { capacity: number; kept: number; dropped: number; parseErrors: number }
  warnings: string[]
  /** 固定的边界说明。 */
  note: string
}

/** 一份规则库校验诊断。 */
export interface Diagnostic {
  severity: 'error' | 'warning'
  code: string
  path: string
  message: string
  ruleId?: string
}

/** 一条路由规则：匹配条件 + 出口。 */
export interface Rule {
  id: string
  name?: string
  enabled?: boolean
  /** 引用旧节点的失效规则；仅失效时为 true，独立于 enabled，修复时需显式传 false。 */
  invalid?: boolean
  match: Record<string, string[] | undefined>
  out: string
}

/**
 * 当前生效的临时规则（`/state` 的 `routing.temporaryRule`）。
 *
 * 临时规则独立于永久规则：`routing.rules` 只有永久规则，它在生效期间排在永久规则之前，
 * 到期后从响应里消失。旧宿主不返回这个字段。
 */
export interface TemporaryRuleView {
  /** 规则 id。 */
  id: string
  /** 展示名；缺省时用 id。 */
  name?: string
  /** 匹配条件，口径与 {@link Rule.match} 一致。 */
  match: Rule['match']
  /** 出口名（稳定标识）。 */
  out: string
  /** 出口展示名：节点出口是节点名字；内置出口与出口名相同。 */
  outLabel: string
  /** 生效时间，毫秒时间戳。 */
  createdAt: number
  /** 绝对过期时间，毫秒时间戳。 */
  expiresAt: number
  /** 快照时刻剩余的秒数（非负）；每次 `/state` 轮询都会刷新。 */
  expiresInSeconds: number
}

/** 整份规则库：默认出口 + 有序规则。 */
export interface Routing {
  default: string
  rules: Rule[]
}

/** 一个节点的库存信息（不含凭据）。 */
export interface NodeSummary {
  id: string
  name: string
  tag: string
  /** 展示名（宿主半部按名字算好）；缺席时按 `name`、`tag` 依次退让。 */
  label?: string
  protocol: string
  server: string
  port: number
}

/** 一条订阅来源。 */
export interface SubscriptionSummary {
  id: string
  name: string
  source: string
  nodeCount: number
}

/** 内核吞吐快照：字节/秒；样本不足时为 null。 */
export interface TrafficRate {
  up: number | null
  down: number | null
  upTotal: number
  downTotal: number
  live: boolean
  reason?: string
  sampledAt: number | null
}

/** 一天的累计流量（字节）。 */
export interface UsageDay {
  /** 本机时区的自然日，`YYYY-MM-DD`。 */
  date: string
  up: number
  down: number
}

/** `/usage` 的响应。 */
export interface UsageView {
  /** 按日期升序；缺失的天补 0。 */
  days: UsageDay[]
  today: UsageDay
  windowDays: number
  /** 固定的统计边界说明。 */
  note: string
  /** 统计文件读写失败时的原因。 */
  error?: string
}

/** `/state` 的整份面板快照。 */
export interface PanelState {
  status: {
    core: {
      state: 'stopped' | 'starting' | 'running' | 'error'
      running: boolean
      binary: string | null
      version: string | null
      lastError: string | null
    }
    ruleCount: number
    enabledRuleCount: number
    /** 失效规则数；旧宿主不给这个字段时按没有失效规则显示。 */
    invalidRuleCount?: number
    nodeCount: number
    selectedNode: { id: string; tag: string; name: string; label?: string } | null
    exits: string[]
    /** 出口名 → 展示名；节点出口是节点名字。旧宿主不给这个字段时按出口名显示。 */
    exitLabels?: Record<string, string>
    geo: { dir: string; hasGeosite: boolean; hasGeoip: boolean }
    ports: { socks: number; http: number }
    /** 内核当前吞吐。旧宿主不给这个字段时按「没有速率」显示。 */
    traffic?: TrafficRate
    /** 今日累计流量。旧宿主不给这个字段时显示 `—`。 */
    usage?: { today: UsageDay; windowDays: number }
    /** 内核看门狗的检测节奏与重启计数。旧宿主不给这个字段时整块不显示。 */
    watchdog?: {
      enabled: boolean
      intervalMs: number
      restarts: number
      failures: number
      lastRestartAt: number | null
      lastError: string | null
    }
  }
  routing: {
    default: string
    rules: Rule[]
    exits: string[]
    /** 出口名 → 展示名；旧宿主不给这个字段时按出口名显示。 */
    exitLabels?: Record<string, string>
    diagnostics: Diagnostic[]
    /** 当前生效的临时规则；旧宿主不给这个字段，没有临时规则时为 null。 */
    temporaryRule?: TemporaryRuleView | null
  }
  nodes: {
    nodes: NodeSummary[]
    selectedNode: string | null
    subscriptions: SubscriptionSummary[]
  }
  /** 持久化的节点延迟缓存；旧宿主不给这个字段时按没有缓存处理。 */
  latency?: LatencyCache
  logs: LogLine[]
}

/** `/check` 的结果。 */
export interface CheckResult {
  valid: boolean
  diagnostics: Diagnostic[]
}

/** `/write` 的结果。 */
export interface WriteResult {
  saved: boolean
  applied: boolean
  diagnostics: Diagnostic[]
  message: string
}

/** 返回一句人话的动作结果（内核启停、订阅导入）。 */
export interface MessageResult {
  /** `/core` 会带成败标记；订阅导入只给 message。 */
  ok?: boolean
  message: string
}

/** 一条节点的可用性与延迟测试结果（`/latency` 的逐节点项）。 */
export interface LatencyResult {
  /** 节点 id，与库存里的 `NodeSummary.id` 对应。 */
  nodeId: string
  /** 出口名，也就是规则里 `out` 的取值。 */
  tag: string
  /** 展示用的名字；为空时退回 tag。 */
  name: string
  /** 是否可用（真实经该节点访问测试网址成功）。 */
  ok: boolean
  /** 可用时的耗时（毫秒）。 */
  ms?: number
  /** 不可用时的原因。 */
  error?: string
}

/**
 * `/latency` 的响应：测速期间后端会临时启动 xray，经每个节点访问 `url`。
 * 失败节点 `ok: false` 且带 `error`。
 */
export interface LatencyResponse {
  /** 逐节点结果，按节点库存顺序。 */
  results: LatencyResult[]
  /** 后端给本轮测速的一句话说明。 */
  message: string
  /** 本轮实际请求的测试网址。 */
  url: string
  /** 本轮测速完成时间（毫秒时间戳）；未产生有效结果时为 null。 */
  testedAt: number | null
}

/** 后端持久化的节点延迟缓存（`/state` 的 `latency` 字段）。 */
export interface LatencyCache {
  /** 产生这份缓存时使用的测试网址。 */
  url: string
  /** 测速完成时间（毫秒时间戳）；没有有效缓存时为 null。 */
  testedAt: number | null
  /** 逐节点结果，按当前库存顺序裁剪。 */
  results: LatencyResult[]
}

/**
 * 订阅导入的结果。只读取面板用到的字段；旧宿主也返回这些字段。
 * 失败（如下载或解析失败）时 `subscription` 为 `null`，不会改变旧订阅。
 */
export interface SubscriptionImportResult extends MessageResult {
  added?: number
  updated?: number
  subscription?: SubscriptionSummary | null
}

/**
 * 解析非 2xx 响应里的错误文本。
 * @param payload - 已解析的响应体。
 * @param status - HTTP 状态码。
 * @returns 服务端的 `error` 字段，缺失时退回状态码。
 */
function errorMessage(payload: unknown, status: number): string {
  return typeof payload === 'object' && payload !== null && 'error' in payload
    ? String((payload as { error: unknown }).error)
    : `HTTP ${status}`
}

/**
 * 把异常折成一句可显示的话。
 * @param caught - 捕获到的任意值。
 * @returns 错误消息。
 */
export function describeError(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught)
}

/**
 * 调一次 `/proxy-api`。
 * @param path - 以 `/` 开头的子路径。
 * @param body - 省略则发 GET，否则把这个值 JSON 序列化后 POST。
 * @returns 解析后的响应体。
 * @throws 网络失败、非 2xx 或响应不是 JSON。
 */
export async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`/proxy-api${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  })
  const text = await response.text()
  const payload: unknown = text === '' ? {} : JSON.parse(text)
  if (!response.ok) throw new Error(errorMessage(payload, response.status))
  return payload as T
}
