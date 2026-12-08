/**
 * 浏览器半部：给 DSH 的 unary RPC 加兜底超时与一次重发，并在睡醒时立刻放行在途请求。
 *
 * 为什么不改上游：`dsh-client-connection` 的 unary 调用是裸 `fetch`，全链路没有超时；
 * 而 `dsh-client-ui-workspace` 的 `connectBlank` 会把「进行中的创建」按工作区缓存起来
 * （只在 finally 里删）。一个永不 settle 的 fetch 因此会把该工作区的「新建会话」永久钉住，
 * 表现就是点了没有任何反应、不提示也不转圈，只有刷新页面才好。
 *
 * 本插件在页面这一层补两件事（见 `src/rules.ts` 的注释）：
 *
 *   1. **兜底超时**：`/api` 通道上的 unary POST 超过 {@link UNARY_TIMEOUT_MS} 就中止，
 *      让 promise 一定 settle——上游的 `finally` 随之清掉缓存，下一次点击就是新请求；
 *   2. **唤醒即重发**：用「墙钟 vs 单调钟」识别机器睡醒，立刻中止在途请求并自动重发一次。
 *      重发走的是新的 TCP 连接，因此睡醒后第一次点击也能直接成功，用户看不到失败提示。
 *
 * 只拦页面同源的 `POST` + 字符串正文（JSON 信封）。带来的唯一副作用是：万一某次创建其实
 * 已经在宿主侧成功、只是响应丢在死连接上，重发会多出一个空白会话；DSH 的「新建会话」本来
 * 就会复用空白会话，因此这个多余行会在下次使用时被回收。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  PROBE_INTERVAL_MS,
  UNARY_TIMEOUT_MS,
  WAKE_GAP_MS,
  isUnaryApiRequest,
  replayableBody,
  requestFact,
  shouldRetry,
  sleptBetween,
} from './rules.ts'

/** 插件标识（浏览器里的日志名，与包名一致）。 */
export const name = 'dsh-rpc-wake-recovery'

/** 不依赖任何客户端服务；挂载时机由 dsh.client.immediately 决定。 */
export const inject: string[] = []

/** 唤醒中止的标记，用来把「我们主动放行」与「调用方取消」区分开。 */
const WAKE_ABORT = 'dsh-rpc-wake-recovery: wake'

/** 一条在途请求，唤醒时可以立刻中止它。 */
interface Inflight {
  readonly controller: AbortController
}

/** 挂载：包住 `globalThis.fetch`，并起一个睡醒探测。 */
export function apply(ctx: Context): void {
  const global = globalThis as { fetch: typeof fetch; performance?: { now(): number } }
  const perf = global.performance ?? { now: () => Date.now() }
  const original = global.fetch
  if (typeof original !== 'function') return

  const inflight = new Set<Inflight>()
  let disposed = false

  /** 中止全部在途请求；它们会走重发分支，用新连接再来一次。 */
  const wake = (): void => {
    if (inflight.size === 0) return
    ctx.logger.debug(`dsh-rpc-wake-recovery: 唤醒后放行 ${String(inflight.size)} 条在途请求`)
    for (const record of [...inflight]) {
      record.controller.abort(new Error(WAKE_ABORT))
    }
  }

  /** 发一条请求（含超时），失败时按规则重发一次。 */
  const send = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawBody = init?.body
    const replayable = replayableBody(rawBody)
    for (let attempt = 0; ; attempt += 1) {
      const callerSignal = init?.signal ?? undefined
      if (callerSignal?.aborted === true || disposed) return original(input, init)
      const controller = new AbortController()
      const timer = setTimeout(() => {
        controller.abort(new Error('dsh-rpc-wake-recovery: unary timeout'))
      }, UNARY_TIMEOUT_MS)
      // 调用方的取消与我们的超时 / 唤醒取并集：任一触发都中止这条请求。
      const signal = callerSignal === undefined
        ? controller.signal
        : AbortSignal.any([callerSignal, controller.signal])
      const record: Inflight = { controller }
      inflight.add(record)
      try {
        return await original(input, { ...init, signal })
      } catch (error) {
        const aborted = callerSignal?.aborted === true
        if (!shouldRetry(attempt, aborted, replayable)) throw error
        ctx.logger.debug('dsh-rpc-wake-recovery: unary 请求失败，改用新连接重发一次', error)
      } finally {
        clearTimeout(timer)
        inflight.delete(record)
      }
    }
  }

  /** `fetch` 替身：只有命中 unary RPC 形态的请求才走 `send`，其余原样透传。 */
  const patched = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const fact = requestFact(input, init)
    if (fact === undefined) return original(input, init)
    const base = typeof document === 'undefined' ? undefined : document.baseURI
    const origin = typeof location === 'undefined' ? undefined : location.origin
    if (base === undefined || origin === undefined) return original(input, init)
    return isUnaryApiRequest(fact, base, origin) ? send(input, init) : original(input, init)
  }) as typeof fetch

  global.fetch = patched

  // 睡醒探测：墙钟比单调钟多走一大截，说明中间整机休眠过。
  let wall = Date.now()
  let monotonic = perf.now()
  const probe = setInterval(() => {
    const nextWall = Date.now()
    const nextMonotonic = perf.now()
    const slept = sleptBetween(nextWall - wall, nextMonotonic - monotonic, WAKE_GAP_MS)
    wall = nextWall
    monotonic = nextMonotonic
    if (slept) wake()
  }, PROBE_INTERVAL_MS)

  // 额外的唤醒信号：标签页重新可见 / 从往返缓存里恢复。
  const onVisible = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') wake()
  }
  const onShow = (): void => { wake() }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
  if (typeof window !== 'undefined') window.addEventListener('pageshow', onShow)

  ctx.effect(
    () => () => {
      disposed = true
      clearInterval(probe)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
      if (typeof window !== 'undefined') window.removeEventListener('pageshow', onShow)
      // 期间若被别的补丁又包了一层，保留外层，只撤自己这一层。
      if (global.fetch === patched) global.fetch = original
      for (const record of [...inflight]) record.controller.abort(new Error(WAKE_ABORT))
      inflight.clear()
    },
    'dsh-rpc-wake-recovery',
  )

  ctx.logger.debug('dsh-rpc-wake-recovery: 已接管 /api 的 unary 请求（超时 + 唤醒重发）')
}

export default { name, inject, apply }
