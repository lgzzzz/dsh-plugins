/**
 * 「休眠唤醒后卡住的 RPC」的判定与重发规则：全部是纯函数，不碰 DOM，便于单测。
 *
 * 背景：DSH 浏览器侧的 unary RPC 是 `globalThis.fetch` 上的普通 POST，没有任何超时
 * （`dsh-client-connection/src/client/rpc.ts`）。macOS 睡一觉之后，浏览器连接池里的
 * keep-alive 连接可能已经半死：POST 不像 GET 那样会被浏览器自动重发，于是这次 fetch
 * 既不 resolve 也不 reject。上游 `UiWorkspaceService.connectBlank` 会把「进行中的创建」
 * 按工作区缓存在 `connecting` 里（只在 finally 里清），一个永不 settle 的 promise 就被
 * 永久钉住——之后所有「新建会话」都搭在同一个死 promise 上，界面既不提示也不转圈，
 * 只有刷新页面（重建整个客户端运行时）才能解开。
 *
 * 所以修复的两件事：
 *   1. 给这类请求一个兜底超时，任何情况下都不会永久挂住；
 *   2. 一旦识别出「机器刚睡醒」，立刻中止在途请求并用新连接重发一次。
 */

/**
 * 单次 `/api` unary 请求的兜底超时。只是保险丝；正常唤醒靠 {@link WAKE_GAP_MS} 快速放行。
 * 取 3s：按用户要求尽量短。代价是慢一点的 unary 调用（大会话 fork、全库搜索）可能被误杀——
 * 它们会先被中止再重发一次，重发仍超时就报错；真遇到就把这个常量调大。
 * 必须大于 {@link WAKE_GAP_MS}，否则睡醒那条路还没轮到就先被超时截断了。
 */
export const UNARY_TIMEOUT_MS = 3_000

/** 墙钟走时比单调钟多出这么多，就认为中间机器睡过一觉。取 1s：睡醒后最多等这么久就放行在途请求。 */
export const WAKE_GAP_MS = 1_000

/**
 * 睡醒探测的采样周期。必须明显小于 {@link WAKE_GAP_MS}，否则「睡醒 → 放行」的实际延迟会接近
 * 两倍阈值。取 250ms：一次唤醒最多约 1.25s 内被发现，而每次采样只是两次取时钟、一次比较。
 * 标签页在后台时浏览器会节流这个定时器，但那种情况下用户并不在点击；回到前台由
 * `visibilitychange` 立即补一次放行。
 */
export const PROBE_INTERVAL_MS = 250

/** 一条被拦截的请求：`fetch` 的 URL 与已归一化的方法。 */
export interface UnaryRequestFact {
  /** 请求地址，可相对页面 base。 */
  readonly url: string
  /** HTTP 方法，大小写不敏感。 */
  readonly method: string
}

/**
 * 这条请求是不是 DSH 的 unary RPC：页面同源、方法 POST、路径落在 `/api` 通道下。
 * 只认这一种形态，附件上传的 `Request` 形态与流式 WebSocket 都不会命中。
 * @param fact - 请求地址与方法。
 * @param pageBase - 页面 base（`document.baseURI`），用于解析相对地址与安装路径。
 * @param pageOrigin - 页面 origin，用来排除跨源请求。
 * @returns 是否该给这条请求加超时与重发。
 */
export function isUnaryApiRequest(
  fact: UnaryRequestFact,
  pageBase: string,
  pageOrigin: string,
): boolean {
  if (fact.method.toUpperCase() !== 'POST') return false
  let url: URL
  let base: URL
  try {
    url = new URL(fact.url, pageBase)
    base = new URL(pageBase)
  } catch {
    return false
  }
  if (url.origin !== pageOrigin) return false
  if (!url.pathname.startsWith(base.pathname)) return false
  const rest = url.pathname.slice(base.pathname.length)
  return rest === 'api' || rest.startsWith('api/')
}

/** 正文只有是字符串（JSON 信封或已序列化的表单）时才能原样重发；`FormData` / `Request` 不能。 */
export function replayableBody(body: unknown): boolean {
  return typeof body === 'string'
}

/**
 * 墙钟与单调钟的走时差是否说明中间睡过一觉。
 * macOS 上 `performance.now()` 用的时钟不含休眠，`Date.now()` 含，因此睡醒后墙钟会明显多走。
 * 若某个浏览器两者都含或都不含休眠，这里恒为 false，退化到 {@link UNARY_TIMEOUT_MS} 兜底。
 * @param wallDelta - 两次采样间 `Date.now()` 的差（毫秒）。
 * @param monotonicDelta - 同一区间 `performance.now()` 的差（毫秒）。
 * @param gapMs - 判定阈值。
 * @returns 是否判定为一次唤醒。
 */
export function sleptBetween(
  wallDelta: number,
  monotonicDelta: number,
  gapMs: number = WAKE_GAP_MS,
): boolean {
  return wallDelta - monotonicDelta >= gapMs
}

/**
 * 一次失败之后是否该重发：只重发一次，调用方没主动取消，且正文可重放。
 * 传输层失败（连接断开、超时、唤醒中止）都以 reject 表现；HTTP 4xx/5xx 是 resolve，
 * 不会走到这里，因此不需要（也不该）按状态码判断。
 * @param attempt - 已经失败过的次数（首轮为 0）。
 * @param callerAborted - 调用方自己的 signal 是否已经取消。
 * @param replayable - 正文是否可原样重发。
 * @returns 是否重发。
 */
export function shouldRetry(attempt: number, callerAborted: boolean, replayable: boolean): boolean {
  return attempt === 0 && !callerAborted && replayable
}

/**
 * 从 `fetch` 的入参里取出 URL 与方法。
 * @param input - `fetch` 的第一个参数。
 * @param init - `fetch` 的第二个参数。
 * @returns 归一化后的请求事实；入参不成形时返回 undefined。
 */
export function requestFact(input: RequestInfo | URL, init?: RequestInit): UnaryRequestFact | undefined {
  const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET'))
  if (typeof input === 'string') return { url: input, method }
  if (input instanceof URL) return { url: input.href, method }
  if (typeof input === 'object' && input !== null && 'url' in input) {
    return { url: String(input.url), method }
  }
  return undefined
}
