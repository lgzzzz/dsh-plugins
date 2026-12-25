/**
 * 「新建会话」的创建超时：把一次 `sessions.create()` 的等待包成有截止时间的 Promise。
 *
 * 为什么需要：上游 `ui-workspace` 把每个工作区「正在连接」的那次尝试缓存在自己的 map 里，
 * 只在它 settle 的 `finally` 里删除；而 `connectBlank` 调的 `sessions.create` 走的是一次
 * 没有超时的 fetch。Host 一旦不回包（创建卡在发布 / 挂载中间，或响应丢失），这个 Promise
 * 永远 pending：之后每次点「新建会话」都只是 join 同一个 Promise——不发新请求、不报错、
 * 不导航、没有 toast，直到刷新页面。缓存的是 Promise 本身，从外面无法作废，唯一能让它
 * 结束的办法就是让这次 create 以失败 settle。
 *
 * 本文件不碰上游的任何内部状态：超时后自己 reject，上游的 `finally` 就会清掉缓存，
 * `openWorkspaceSession` 的 catch 把它显示成「创建失败」提示，下一次点击重新发请求。
 * 超时之后 Host 才回包的话，只记一条告警（那次会话可能已经建好，下一次点击会复用它）。
 */

/**
 * 一次 create 从发出到判定失联的等待上限（1 秒）。
 *
 * 正常创建通常只需几十毫秒；上限压到 1 秒意味着「Host 明显没在答」就立刻放弃，代价是冷启动、
 * 慢盘或 Host 正忙时可能误判：那次创建往往随后仍会成功，本插件只记一条告警，下一次点击会
 * 复用那个会话，不会重复建。要放宽就改这一个常量。
 */
export const CREATE_TIMEOUT_MS = 1_000

/** 超时判定：让上游把这次创建当失败处理，从而清掉它按工作区缓存的卡死尝试。 */
export class SessionCreateTimeoutError extends Error {
  override readonly name = 'SessionCreateTimeoutError'
  /** 判定时使用的等待上限（毫秒）。 */
  readonly timeoutMs: number

  /**
   * @param timeoutMs - 判定时使用的等待上限。
   * @param message - 交给上游 `createFailed` 通道显示的文案。
   */
  constructor(timeoutMs: number, message: string) {
    super(message)
    this.timeoutMs = timeoutMs
  }
}

/** 超时之后原调用才 settle 的形态。 */
export type LateOutcome<Value> =
  | { readonly ok: true; readonly value: Value }
  | { readonly ok: false; readonly error: unknown }

/**
 * 给一次异步创建调用套截止时间。
 * @param run - 原调用；收到什么参数就原样传下去。
 * @param timeoutMs - 等待上限，超过即以 `makeError()` 的结果 reject。
 * @param makeError - 超时错误工厂（文案按 locale 现取）。
 * @param onLate - 超时之后原 Promise 才 settle 时的回调；已 settle 的情况不会二次结算。
 * @returns 与 `run` 同形、但最多等 `timeoutMs` 的调用。
 */
export function boundCreate<Args extends readonly unknown[], Value>(
  run: (...args: Args) => Promise<Value>,
  timeoutMs: number,
  makeError: () => Error,
  onLate?: (outcome: LateOutcome<Value>) => void,
): (...args: Args) => Promise<Value> {
  return (...args: Args): Promise<Value> => new Promise<Value>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(makeError())
    }, timeoutMs)

    let started: Promise<Value>
    try {
      started = Promise.resolve(run(...args))
    } catch (error: unknown) {
      // 上游 create 是 async 函数，正常不会同步抛出；真抛了就按普通失败处理。
      settled = true
      clearTimeout(timer)
      reject(error)
      return
    }

    started.then(
      (value) => {
        if (settled) {
          onLate?.({ ok: true, value })
          return
        }
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) {
          onLate?.({ ok: false, error })
          return
        }
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** 客户端会话控制器里本插件包住的那一个入口：参数与返回值原样透传。 */
export interface CreateSurface {
  create: (...args: never[]) => unknown
}

/** 安装选项。 */
export interface InstallOptions {
  /** 等待上限（毫秒）。 */
  readonly timeoutMs: number
  /** 超时错误工厂；文案由调用方按当前 locale 现取。 */
  readonly makeError: () => Error
  /** 超时之后原调用才 settle 时的回调。 */
  readonly onLate?: (outcome: LateOutcome<unknown>) => void
}

/**
 * 把 `surface.create` 换成有超时的那一层。
 *
 * 只包自己这一层：卸载时若入口已经被别的补丁又包了一层，就保留外层，不把别人的补丁一起撤掉。
 * @param surface - 会话控制器（或测试替身）。
 * @param options - 超时上限、错误工厂与迟到的回调。
 * @returns 幂等的还原函数；入口不成形时返回空操作。
 */
export function installCreateTimeout(surface: CreateSurface, options: InstallOptions): () => void {
  const original = surface.create
  if (typeof original !== 'function') return () => {}
  const own = Object.prototype.hasOwnProperty.call(surface, 'create')
  const patched = boundCreate(
    (...args: never[]): Promise<unknown> => Promise.resolve(original.apply(surface, args)),
    options.timeoutMs,
    options.makeError,
    options.onLate,
  )
  surface.create = patched
  return () => {
    if (surface.create !== patched) return
    if (own) surface.create = original
    else delete (surface as Partial<CreateSurface>).create
  }
}
