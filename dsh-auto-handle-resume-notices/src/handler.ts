/**
 * 宿主半部：主动处理官方「会话续跑」的恢复通知，让官方卡片没有内容可渲染。
 *
 * 只调用官方 `sessionAutoResume` Host 服务（`@deepseek-ai/dsh-session-auto-resume` 0.4）
 * 的公开 `watch(AbortSignal)` 与 `decide(SessionAutoResumeDecision)`；类型直接取官方导出
 * （devDependency，仅 `import type`，运行时由 Host 的 Node Type Stripping 擦除），
 * 不读任何私有字段。
 *
 * 每帧整份 view 一次性决定：
 * - `awaiting-decision` → `resume`（进入官方续跑队列，延续自动续跑语义）；
 * - 当前 run 已落定的 `resumed` / `failed` → `dismiss`（移出本次 run 的报告）；
 * - `earlierRuns` → `acknowledge`（删除历史 run 的报告）；
 * - `queued` / `resuming` → 不动，等落定后的下一帧。
 *
 * 防重复 / 防循环：同一份决定成功后，下一帧若仍是同一组 id（官方忽略了这些 id，或别的监听者
 * 已经发过同样的决定）就跳过，等出现新的待处理内容再发。`decide` 抛错时按指数退避一直重试；
 * watch 流异常或结束时同样退避后重开。卸载后 `dispose()` 中止流、清掉定时器，不再 decide。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionAutoResumeDecision, SessionAutoResumeView } from '@deepseek-ai/dsh-session-auto-resume'

/** 官方 `sessionAutoResume` Host 服务里本插件会用到的公开方法（由官方服务类型派生）。 */
export type AutoResumeService = Pick<Context['sessionAutoResume'], 'watch' | 'decide'>

/** 只依赖用得到的日志级别；Cordis LoggerService 结构上满足它。 */
export interface AutoResumeLogger {
  info?(format: string, ...params: unknown[]): void
  warn?(format: string, ...params: unknown[]): void
  debug?(format: string, ...params: unknown[]): void
}

/** 定时器接缝：默认是全局 setTimeout/clearTimeout，测试可换成手动推进的实现。 */
export interface AutoResumeTimers {
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

/** watchAutoResume 的可选依赖；重试间隔默认以 1s 起、30s 封顶。 */
export interface AutoResumeWatchOptions {
  readonly logger?: AutoResumeLogger
  readonly timers?: AutoResumeTimers
  readonly retryBaseMs?: number
  readonly retryMaxMs?: number
}

/** 处理器的句柄：`done` 在 watch 循环（含重开等待）结束后 resolve，`dispose()` 幂等。 */
export interface AutoResumeHandle {
  readonly done: Promise<void>
  dispose(): void
}

/** 默认重试起点。 */
const DEFAULT_RETRY_BASE_MS = 1_000
/** 默认重试上限。 */
const DEFAULT_RETRY_MAX_MS = 30_000

const defaultTimers: AutoResumeTimers = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => { globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>) },
}

/**
 * 把一帧 view 映射成一次官方 decide 调用，只碰该动的状态。
 * @param view - 官方 watch 流的一帧。
 * @returns 三个列表合并后的决定；没有可处理内容时返回 undefined（不发空 decide）。
 */
export function planDecision(view: SessionAutoResumeView): SessionAutoResumeDecision | undefined {
  type ResumeSessionId = SessionAutoResumeView['items'][number]['sessionId']
  const resume: ResumeSessionId[] = []
  const dismiss: ResumeSessionId[] = []
  for (const item of view.items) {
    if (item.status === 'awaiting-decision') resume.push(item.sessionId)
    else if (item.status === 'resumed' || item.status === 'failed') dismiss.push(item.sessionId)
  }
  const acknowledge = view.earlierRuns.map(run => run.runId)
  if (resume.length === 0 && dismiss.length === 0 && acknowledge.length === 0) return undefined
  return { resume, dismiss, acknowledge }
}

/**
 * 决定内容的稳定签名，顺序无关：用于判断下一帧是否还要求同一份决定。
 * @param decision - 刚发出（或将要发出）的决定。
 * @returns 可比较的字符串。
 */
function decisionKey(decision: SessionAutoResumeDecision): string {
  return JSON.stringify([
    [...decision.resume].sort(),
    [...decision.dismiss].sort(),
    [...(decision.acknowledge ?? [])].sort(),
  ])
}

/**
 * 跟随官方 view 流并自动处理通知，直到 `dispose()` 或服务结束。
 * @param service - 官方 `sessionAutoResume` 服务。
 * @param options - 日志、定时器接缝与重试间隔。
 * @returns 处理器句柄；`done` 在循环结束后 resolve。
 */
export function watchAutoResume(service: AutoResumeService, options: AutoResumeWatchOptions = {}): AutoResumeHandle {
  const logger = options.logger
  const timers = options.timers ?? defaultTimers
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS
  const retryMaxMs = options.retryMaxMs ?? DEFAULT_RETRY_MAX_MS
  const abort = new AbortController()
  let stopped = false
  /** 最新一帧；失败重试时用它重新算决定。 */
  let lastView: SessionAutoResumeView | undefined
  /** 上一次已成功的决定签名；相同则跳过，避免 decide→publish→同一帧 的死循环。 */
  let lastDecisionKey: string | undefined
  let decideFailures = 0
  let watchFailures = 0
  let decideTimer: unknown
  /** 唤醒正在等待下次重开 watch 的 run()。 */
  let wakeSleep: (() => void) | undefined

  /** 第 n 次失败后的等待：base、2·base、4·base…封顶。 */
  function delayFor(failures: number): number {
    return Math.min(retryMaxMs, retryBaseMs * 2 ** Math.max(0, failures - 1))
  }

  function warn(format: string, ...params: unknown[]): void {
    logger?.warn?.(format, ...params)
  }

  function info(format: string, ...params: unknown[]): void {
    logger?.info?.(format, ...params)
  }

  /** 安排下一次 decide 重试；已有等待中的定时器时不重复安排。 */
  function scheduleDecideRetry(): void {
    if (stopped || decideTimer !== undefined) return
    decideTimer = timers.setTimeout(() => {
      decideTimer = undefined
      attemptDecision()
    }, delayFor(decideFailures))
  }

  /** 按最新一帧发一次决定；没有可处理内容就不发。 */
  function attemptDecision(): void {
    if (stopped || lastView === undefined) return
    const decision = planDecision(lastView)
    if (decision === undefined) {
      lastDecisionKey = undefined
      decideFailures = 0
      return
    }
    const key = decisionKey(decision)
    if (key === lastDecisionKey) return
    try {
      service.decide(decision)
      lastDecisionKey = key
      decideFailures = 0
      info(
        'dsh-auto-handle-resume-notices: handled recovery notifications (resume %d, dismiss %d, acknowledge %d)',
        decision.resume.length, decision.dismiss.length, decision.acknowledge?.length ?? 0,
      )
    } catch (error: unknown) {
      decideFailures += 1
      warn(
        `dsh-auto-handle-resume-notices: decide failed (attempt ${decideFailures}); retrying in ${delayFor(decideFailures)}ms`,
        error,
      )
      scheduleDecideRetry()
    }
  }

  /** 收下一帧：取消待执行的旧重试，立刻按这一帧处理。 */
  function handleView(view: SessionAutoResumeView): void {
    lastView = view
    if (decideTimer !== undefined) {
      timers.clearTimeout(decideTimer)
      decideTimer = undefined
    }
    attemptDecision()
  }

  /** 等 ms 毫秒；dispose() 能立刻唤醒并清掉定时器。 */
  function sleep(ms: number): Promise<void> {
    if (stopped) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const handle = timers.setTimeout(() => {
        wakeSleep = undefined
        resolve()
      }, ms)
      wakeSleep = () => {
        timers.clearTimeout(handle)
        wakeSleep = undefined
        resolve()
      }
    })
  }

  async function run(): Promise<void> {
    while (!stopped) {
      let ended: unknown
      try {
        for await (const view of service.watch(abort.signal)) {
          if (stopped) break
          watchFailures = 0
          try {
            handleView(view)
          } catch (error: unknown) {
            warn('dsh-auto-handle-resume-notices: processing a recovery-notification frame failed', error)
          }
        }
        if (stopped) break
        ended = new Error('the sessionAutoResume view stream ended')
      } catch (error: unknown) {
        if (stopped) break
        ended = error
      }
      watchFailures += 1
      const delay = delayFor(watchFailures)
      warn(`dsh-auto-handle-resume-notices: the view stream stopped; reopening in ${delay}ms`, ended)
      await sleep(delay)
    }
  }

  function dispose(): void {
    if (stopped) return
    stopped = true
    abort.abort()
    if (decideTimer !== undefined) {
      timers.clearTimeout(decideTimer)
      decideTimer = undefined
    }
    wakeSleep?.()
  }

  const done = run()
  return { done, dispose }
}
