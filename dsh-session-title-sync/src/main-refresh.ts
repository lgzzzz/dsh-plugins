/**
 * 主会话 agent-message 刷新桥。
 *
 * 官方 SessionTitleService 只在 `user/message`（`source.kind === 'user'`）时排期，
 * 主会话里的 `agent-message`（团队成员/其他 agent 发来的消息）不会触发标题更新。
 * 本控制器监听非 subagent 会话，并做去重与串行化：
 *
 * 1. `user/message` 的 `source.kind === 'agent-message'` → 记录 `lastAgentSeq`、
 *    pending=false，清旧 timer 并直接 75ms schedule（不等 `request/header`：DSH
 *    不会为每条消息都写 header）；`source.kind === 'user'` 仅当该消息经共享清洗 +
 *    normalizeSessionTitle 仍是非空合格输入时，才清 pending/timer 与 rerun
 *    （空/纯图片/不可见 human 不清，避免丢失 pending 的 agent-message）。
 * 2. `request/header` 只是可选二次触发：直接 schedule 后 pending 恒为 false，通常
 *    无操作，不会重复或延后已有 timer。
 * 3. `session/title` 的 `user` 来源（用户显式改名 pin）清 pending/timer/rerun；其它
 *    来源不特殊处理。不用标题 event.seq 判断某条 agent-message 是否被标题覆盖：
 *    标题可能在读取日志快照后、该消息提交前生成，eventSeq 更大不代表标题包含了它。
 * 4. timer 到点：已卸载、非 live、subagent、当前标题 source.kind === 'user'（pin）
 *    → 跳过；若已有 refresh 在途 → 只置 rerun=true；否则启动该会话唯一的 refresh。
 * 5. refresh settle（成功或失败）后：仅当 rerun 为真、lastAgentSeq 相比本次
 *    refresh 启动时增长、会话仍 live 且未 pin，才再次 refresh；否则停止。可能偶尔
 *    多一次 refresh（宁可多算也不丢更新），但没有新 agent-message 时不会无限重跑。
 *    每会话至多一个 refresh 在途。
 * 6. refresh rejection：AbortError 或明确的正常取消消息（superseded / disposed /
 *    state changed）不 warn；非预期错误（含普通 provider aborted）warn。控制器
 *    dispose 后一律静默。`session/disposed` 与卸载清状态/timer。
 *
 * 已知限制：完全没有 human user/message 的非 subagent 会话，官方 refresh 的
 * titleInput.lastSeq 为 null，不会调用 provider，因此不会生成标题。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import { normalizeSessionTitle, type SessionTitleSnapshot } from '@deepseek-ai/dsh-session-title'
import { cleanMessageContent, isSubagent, titleInputSourceKind } from './input.ts'

/** agent-message 之后的 debounce（与子会话直写一致；不等 request/header）。 */
export const MAIN_REFRESH_DELAY_MS = 75

/** 测试可注入的定时器句柄类型。 */
export type SetMainRefreshTimer = (callback: () => void, ms: number) => unknown

/** 测试可注入的取消定时器函数。 */
export type ClearMainRefreshTimer = (handle: unknown) => void

/** createMainTitleRefresh 的依赖。 */
export interface CreateMainTitleRefreshOptions {
  /** 公开的 SessionTitleService.refresh（或测试替身）。 */
  readonly refresh: (session: Session) => Promise<unknown> | unknown
  /** 当前最新标题快照（生产为 ctx.sessionTitle.get）；默认视为无标题。 */
  readonly getTitle?: (session: Session) => SessionTitleSnapshot | undefined
  /** 会话是否仍在线（生产为 ctx.sessions.get(session.id) === session）；默认 true。 */
  readonly isLive?: (session: Session) => boolean
  /** 失败告警；默认静默。 */
  readonly warn?: (message: string) => void
  /** debounce 毫秒数；默认 MAIN_REFRESH_DELAY_MS。 */
  readonly delayMs?: number
  readonly setTimeout?: SetMainRefreshTimer
  readonly clearTimeout?: ClearMainRefreshTimer
}

/** installMainTitleRefresh 的可注入依赖；refresh 默认走 ctx.sessionTitle.refresh。 */
export interface MainTitleRefreshDeps {
  readonly refresh?: (session: Session) => Promise<unknown> | unknown
  readonly getTitle?: (session: Session) => SessionTitleSnapshot | undefined
  readonly isLive?: (session: Session) => boolean
  readonly warn?: (message: string) => void
  readonly delayMs?: number
  readonly setTimeout?: SetMainRefreshTimer
  readonly clearTimeout?: ClearMainRefreshTimer
}

/** 测试/诊断用的单会话状态视图。 */
export interface MainTitleRefreshStateView {
  readonly pending: boolean
  readonly scheduled: boolean
  /** 该会话是否有一个 refresh 正在进行（含 settle 后的 rerun 循环）。 */
  readonly inFlight: boolean
  /** refresh 在途时是否又收到了需要跟进的新 agent-message。 */
  readonly rerun: boolean
  /** 最近一条 agent-message 的 event.seq；没有时为 undefined。 */
  readonly lastAgentSeq: SessionSeq | undefined
}

/** 一个主会话刷新桥控制器。 */
export interface MainTitleRefreshController {
  /** 喂一条 session/event（user/message、request/header、session/title）。 */
  onSessionEvent(session: Session, event: SessionEvent): void
  /** 会话失活：清 pending 与 timer。 */
  onSessionDisposed(session: Session): void
  /** 卸载：清所有 timer 与状态。 */
  dispose(): void
  /** 某会话当前状态（测试/诊断）。 */
  stateOf(session: Session): MainTitleRefreshStateView | undefined
}

interface SessionRefreshState {
  pending: boolean
  timer: unknown
  lastAgentSeq: SessionSeq | undefined
  inFlight: boolean
  rerun: boolean
}

/**
 * 判断 refresh rejection 是否只是正常取消/取代（不告警）。用简单的 name/message
 * 规则覆盖官方 SessionTitleService 与常见 AbortError 形态。
 * @param error - refresh 抛出的错误。
 */
export function isNormalRefreshCancellation(error: unknown): boolean {
  const record = error !== null && typeof error === 'object'
    ? error as { readonly name?: unknown; readonly message?: unknown }
    : undefined
  if (record?.name === 'AbortError') return true
  const message = typeof record?.message === 'string'
    ? record.message
    : typeof error === 'string'
      ? error
      : ''
  return /superseded|disposed|state changed/i.test(message)
}

/**
 * 创建主会话刷新桥（不绑定 Cordis 事件，测试可直接喂事件）。
 * @param options - 注入依赖。
 */
export function createMainTitleRefresh(
  options: CreateMainTitleRefreshOptions,
): MainTitleRefreshController {
  const getTitle = options.getTitle ?? (() => undefined)
  const isLive = options.isLive ?? (() => true)
  const warn = (message: string): void => {
    try {
      options.warn?.(message)
    } catch {
      // 记日志失败也不能让会话写路径失败。
    }
  }
  const delayMs = options.delayMs ?? MAIN_REFRESH_DELAY_MS
  const setTimer: SetMainRefreshTimer = options.setTimeout
    ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimerFn: ClearMainRefreshTimer = options.clearTimeout
    ?? ((handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>) })

  const states = new Map<Session, SessionRefreshState>()
  let disposed = false

  function stateFor(session: Session): SessionRefreshState {
    let state = states.get(session)
    if (state === undefined) {
      state = {
        pending: false,
        timer: undefined,
        lastAgentSeq: undefined,
        inFlight: false,
        rerun: false,
      }
      states.set(session, state)
    }
    return state
  }

  function clearScheduled(state: SessionRefreshState): void {
    if (state.timer === undefined) return
    const timer = state.timer
    state.timer = undefined
    try {
      clearTimerFn(timer)
    } catch {
      // 取消失败无碍；到点后仍会检查 disposed/状态。
    }
  }

  function schedule(session: Session, state: SessionRefreshState): void {
    clearScheduled(state)
    let fired = false
    const handle = setTimer(() => {
      fired = true
      if (states.get(session) !== state) return
      state.timer = undefined
      void fire(session, state)
    }, delayMs)
    // 测试注入的定时器可能同步回调；此时不要再把“已经触发过”的句柄挂回去。
    if (!fired && states.get(session) === state) state.timer = handle
  }

  async function fire(session: Session, state: SessionRefreshState): Promise<void> {
    if (disposed || states.get(session) !== state) return
    if (!isLive(session) || isSubagent(session)) return
    const before = getTitle(session)
    if (before?.source.kind === 'user') return
    if (state.inFlight) {
      state.rerun = true
      return
    }

    state.inFlight = true
    try {
      while (true) {
        if (disposed || states.get(session) !== state) return
        state.rerun = false
        // 已经串行开始的这一轮会覆盖当前 lastAgentSeq；清掉此前为同一批输入
        // 留下的 debounce timer，避免 settle 后再做一次无意义的 refresh。
        clearScheduled(state)
        const startSeq = state.lastAgentSeq
        try {
          await options.refresh(session)
        } catch (error) {
          if (disposed || states.get(session) !== state) return
          if (!isNormalRefreshCancellation(error)) {
            warn(`session "${String(session.id)}": main title refresh failed: ${describeError(error)}`)
          }
        }
        if (disposed || states.get(session) !== state) return
        if (!state.rerun) return
        if (!isLive(session) || isSubagent(session)) {
          state.rerun = false
          return
        }
        const current = getTitle(session)
        if (current?.source.kind === 'user') {
          state.rerun = false
          return
        }
        const grew = state.lastAgentSeq !== undefined
          && (startSeq === undefined || state.lastAgentSeq > startSeq)
        if (!grew) {
          state.rerun = false
          return
        }
        // rerun 且确实有新的 agent-message：继续下一次 refresh（串行，不重叠）。
      }
    } finally {
      state.inFlight = false
    }
  }

  /** human `user/message` 是否确实是合格标题输入（共享清洗 + normalize 后非空）。 */
  function isEligibleHumanMessage(event: Extract<SessionEvent, { type: 'user/message' }>): boolean {
    const text = cleanMessageContent(event.data.content, event.data.source)
    return normalizeSessionTitle(text, Number.MAX_SAFE_INTEGER).length > 0
  }

  function onSessionEvent(session: Session, event: SessionEvent): void {
    if (disposed) return
    try {
      if (isSubagent(session)) return
      switch (event.type) {
        case 'user/message': {
          // SessionEvent 的静态 source 联合不一定列出 agent-message（运行时可以出现），
          // 用共享 collector 的宽松判定读 kind。
          const kind = titleInputSourceKind(event.data.source)
          if (kind === 'agent-message') {
            const state = stateFor(session)
            state.lastAgentSeq = event.seq
            state.pending = false
            // 正在 inFlight 时保留 rerun 意图；不要用标题 event.seq 猜内容覆盖。
            state.rerun = state.rerun || state.inFlight
            // DSH 不会为每条消息写 request/header；直接 75ms debounce，不能等它。
            schedule(session, state)
            return
          }
          if (kind === 'user') {
            const state = states.get(session)
            if (state === undefined) return
            if (!isEligibleHumanMessage(event)) return
            state.pending = false
            state.rerun = false
            clearScheduled(state)
          }
          return
        }
        case 'request/header': {
          // 兼容保留的可选二次触发：直接排期后 pending 恒为 false，因此通常无操作，
          // 不会重复/延后已有 timer。
          const state = states.get(session)
          if (state === undefined || !state.pending) return
          state.pending = false
          schedule(session, state)
          return
        }
        case 'session/title': {
          const state = states.get(session)
          if (state === undefined) return
          // 只有 user 来源（用户显式改名 pin）清 pending/timer/rerun；其它来源
          // 不能用 event.seq 推断标题是否包含某条 agent-message，交给 refresh 重算。
          if (event.data.source.kind === 'user') {
            state.pending = false
            state.rerun = false
            clearScheduled(state)
          }
          return
        }
        default:
          return
      }
    } catch (error) {
      warn(`session "${String(session.id)}": main title refresh event handling failed: ${describeError(error)}`)
    }
  }

  function onSessionDisposed(session: Session): void {
    const state = states.get(session)
    if (state === undefined) return
    state.pending = false
    state.rerun = false
    clearScheduled(state)
    states.delete(session)
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    for (const state of states.values()) {
      state.pending = false
      state.rerun = false
      clearScheduled(state)
    }
    states.clear()
  }

  return {
    onSessionEvent,
    onSessionDisposed,
    dispose,
    stateOf(session: Session): MainTitleRefreshStateView | undefined {
      const state = states.get(session)
      if (state === undefined) return undefined
      return {
        pending: state.pending,
        scheduled: state.timer !== undefined,
        inFlight: state.inFlight,
        rerun: state.rerun,
        lastAgentSeq: state.lastAgentSeq,
      }
    },
  }
}

/**
 * 在 Cordis 上下文里安装主会话 agent-message 刷新桥：监听 session/event 与
 * session/disposed，用 ctx.effect 做卸载清理。
 *
 * @param ctx - 宿主 Context（需 sessions、sessionTitle）。
 * @param deps - 可注入依赖（测试覆盖 refresh 等）。
 * @returns 安装后的控制器。
 */
export function installMainTitleRefresh(
  ctx: Context,
  deps: MainTitleRefreshDeps = {},
): MainTitleRefreshController {
  const warn = deps.warn ?? ((message: string): void => {
    try {
      ctx.logger?.warn?.(`[dsh-session-title-sync] ${message}`)
    } catch {
      // 日志服务本身的异常不能让刷新桥失败。
    }
  })
  const controller = createMainTitleRefresh({
    refresh: deps.refresh ?? (session => ctx.sessionTitle.refresh(session)),
    getTitle: deps.getTitle ?? (session => ctx.sessionTitle.get(session)),
    isLive: deps.isLive ?? (session => ctx.sessions.get(session.id) === session),
    warn,
    ...(deps.delayMs === undefined ? {} : { delayMs: deps.delayMs }),
    ...(deps.setTimeout === undefined ? {} : { setTimeout: deps.setTimeout }),
    ...(deps.clearTimeout === undefined ? {} : { clearTimeout: deps.clearTimeout }),
  })

  ctx.on('session/event', (session, event) => {
    controller.onSessionEvent(session, event)
  })
  ctx.on('session/disposed', (session) => {
    controller.onSessionDisposed(session)
  })
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      controller.dispose()
    }, 'dsh-session-title-sync main refresh lifecycle')
  }
  return controller
}

/** Error → 一行可读说明（告警用）。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
