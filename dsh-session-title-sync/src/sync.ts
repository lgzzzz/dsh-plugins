/**
 * 子智能体会话标题同步状态机。
 *
 * 触发（只对 header.origin === 'subagent' 的在线会话生效）：
 * 1. user/message 且 source.kind ∈ {user, agent-message} → pending=false，generation++，
 *    abort 在途请求；检查通过后直接短 debounce（75ms）排期，**不等 request/header**
 *    （DSH 不会为每条消息都写 header）。路由用 routeOf(session)；暂无 header 时
 *    request.route 省略，executeTitleLlm 的 slot.resolve(undefined) 仍合法。
 * 2. request/header 只是可选二次触发（直接排期后 pending 恒为 false，通常无操作）。
 * 3. session/title 的 source.kind === 'user' 且不是本插件写入（selfWriting=false）
 *    → 用户显式改名：pin 住这一条标题（写 pin marker）并中止在途生成。其它 source
 *    （provider / fallback）不 pin，回触发一次重生成；本插件写的自动标题不回触发自己。
 * 4. session/disposed：无在途请求 → 清 pending/timer/state；有在途 → 不 abort，
 *    标 disposed 让请求跑完并走 SessionPersistence 写回已关闭日志。
 *    插件卸载 → abort 全部在途 + 清定时器与状态（不持久化）。
 *
 * v4 校验下本插件写的 session/title 一律是 source.kind === 'user' + messageSeqs: []，
 * 所以 pin 不能再看 source；要用继承前缀（eventSeq < inheritedEventCount）或 pin marker。
 * 每次生成前 readEvents() 重新算 pin，生成返回后校验 generation / 在线身份；
 * 过期结果直接丢弃。失败（非 abort）只 warn，不向会话抛。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionSeq } from '@deepseek-ai/dsh-session'
import {
  fallbackSessionTitle,
  type SessionTitleModelIdentity,
  type SessionTitleProviderRequest,
  type SessionTitleSnapshot,
} from '@deepseek-ai/dsh-session-title'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type { ResolvedTitleSyncConfig } from './config.ts'
import { LEGACY_SYNC_PROVIDER_ID, PIN_RECORD, PROVIDER_ID } from './ids.ts'
import { collectTitleMessages, isSubagent, isTitleInputSource } from './input.ts'
import { createStoredTitleWriter, type StoredTitleWriter } from './persist.ts'
import { fitInput, parseTitle, systemPrompt } from './prompt.ts'
import type { TitleLlmPreparedInput, TitleLlmResponse } from './title-llm.ts'

export type { TitleLlmPreparedInput, TitleLlmResponse } from './title-llm.ts'
export type { StoredTitleWriter } from './persist.ts'

/** 本插件 provider id（主会话 provider 与直写控制器共享；直写控制器据此忽略自己 provider 的标题）。 */
export const OUR_PROVIDER_ID = PROVIDER_ID

export { PIN_RECORD } from './ids.ts'

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    /** 用户显式改名 pin 住的标题 seq；最新标题仍是该 seq 时自动生成不再覆盖。 */
    'plugin:dsh-subagent-title-sync/title-pin': { readonly titleSeq: number }
  }
}

/** 排期生成前的 debounce，合并同一批事件（要求 50–100ms）。 */
export const SCHEDULE_DELAY_MS = 75

/** 测试可注入的定时器句柄类型。 */
export type SetTitleSyncTimer = (callback: () => void, ms: number) => unknown

/** 测试可注入的取消定时器函数。 */
export type ClearTitleSyncTimer = (handle: unknown) => void

/**
 * 执行一次标题生成。request 的 session/route/currentTitle/signal 与 prepared 的
 * system/input/messageSeqs 都由状态机构造好；生产实现调 src/title-llm.ts 的
 * executeTitleLlm（直接走辅助模型，不写 session/title-llm-request）。
 */
export type TitleSyncExecute = (
  request: SessionTitleProviderRequest,
  prepared: TitleLlmPreparedInput,
) => Promise<TitleLlmResponse>

/** createTitleSync 的依赖；只有 config 与 execute 必填。 */
export interface CreateTitleSyncOptions {
  readonly config: ResolvedTitleSyncConfig
  readonly execute: TitleSyncExecute
  /** 当前最新标题快照（生产为 ctx.sessionTitle.get）；默认视为没有标题。 */
  readonly getTitle?: (session: Session) => SessionTitleSnapshot | undefined
  /** 会话是否仍是在线实例（生产为 ctx.sessions.get(session.id) === session）；默认 true。 */
  readonly isLive?: (session: Session) => boolean
  /** 读取会话日志；默认 session.readEvents()。 */
  readonly readEvents?: (session: Session) => Promise<readonly SessionEvent[]>
  /** 失败告警；默认静默。 */
  readonly warn?: (message: string) => void
  /** debounce 毫秒数；默认 SCHEDULE_DELAY_MS。 */
  readonly delayMs?: number
  readonly setTimeout?: SetTitleSyncTimer
  readonly clearTimeout?: ClearTitleSyncTimer
  /** 写 pin marker 的可注入入口；默认 appendPluginRecord(session, PIN_RECORD, { titleSeq })。 */
  readonly writePinRecord?: (session: Session, titleSeq: SessionSeq) => void
  /** 会话已 dispose 时写标题的持久化入口；installTitleSync 默认走 SessionPersistence。 */
  readonly writeStoredTitle?: StoredTitleWriter
}

/** installTitleSync 的依赖：除 execute 外都可由 Context 推导，测试可逐项覆盖。 */
export interface TitleSyncDeps {
  readonly execute: TitleSyncExecute
  readonly delayMs?: number
  readonly setTimeout?: SetTitleSyncTimer
  readonly clearTimeout?: ClearTitleSyncTimer
  readonly readEvents?: (session: Session) => Promise<readonly SessionEvent[]>
  readonly getTitle?: (session: Session) => SessionTitleSnapshot | undefined
  readonly isLive?: (session: Session) => boolean
  readonly listSessions?: () => readonly Session[]
  readonly warn?: (message: string) => void
  /** 是否做 apply 时对在线子会话的补查；默认 true。 */
  readonly startupScan?: boolean
  /** 写 pin marker 的可注入入口；默认 appendPluginRecord(session, PIN_RECORD, { titleSeq })。 */
  readonly writePinRecord?: (session: Session, titleSeq: SessionSeq) => void
  /** 会话已 dispose 时写标题的持久化入口；默认 createStoredTitleWriter(ctx)。 */
  readonly writeStoredTitle?: StoredTitleWriter
}

/** 测试/诊断用的单会话状态视图。 */
export interface TitleSyncStateView {
  readonly generation: number
  readonly pending: boolean
  readonly pinned: boolean
  readonly disposed: boolean
  readonly inFlight: boolean
  readonly scheduled: boolean
}

/** 一个同步控制器：事件入口、补查、卸载清理。 */
export interface TitleSyncController {
  /**
   * 喂一条 session/event（只处理 user/message、request/header、session/title）。
   * 非 subagent 会话直接忽略。
   */
  onSessionEvent(session: Session, event: SessionEvent): void
  /** 会话失活：无在途时清状态；有在途时让它跑完并持久化写入。 */
  onSessionDisposed(session: Session): void
  /** apply 时的在线子会话补查（只排期，不直接生成）。 */
  scanLiveSessions(sessions: readonly Session[]): Promise<void>
  /** 卸载：abort 全部在途请求、清全部定时器与状态。 */
  dispose(): void
  /** 某会话当前状态（测试/诊断）。 */
  stateOf(session: Session): TitleSyncStateView | undefined
}

interface SessionSyncState {
  generation: number
  pending: boolean
  /** 最新标题是否被 pin（继承的 user 标题，或带 pin marker 的 user 标题）。 */
  pinned: boolean
  /** 会话已 dispose，但已发出的标题请求还要跑完并走持久化写入。 */
  disposed: boolean
  controller: AbortController | undefined
  timer: unknown
  /** 本插件正在 append session/title 时为 true：不让自己的 fallback 标题回触发自己。 */
  selfWriting: boolean
}

/**
 * 从事件日志收集 pin marker 引用的标题 seq。只接受 data 为对象且 titleSeq 为
 * 安全整数的记录；其它（旧版本/损坏）记录忽略。
 */
export function collectPinnedTitleSeqs(events: readonly SessionEvent[]): Set<number> {
  const pinned = new Set<number>()
  for (const event of events) {
    const record = pluginRecordOf(event)
    if (record === undefined || record.type !== PIN_RECORD) continue
    const data: unknown = record.data
    if (data === null || typeof data !== 'object' || Array.isArray(data)) continue
    const titleSeq = (data as { readonly titleSeq?: unknown }).titleSeq
    if (typeof titleSeq === 'number' && Number.isSafeInteger(titleSeq)) pinned.add(titleSeq)
  }
  return pinned
}

/**
 * 最新标题是否被 pin：source.kind 为 user 且（eventSeq 在 fork 继承前缀里，或
 * 存在引用该 title seq 的 pin marker）。user 来源的自动标题（非 pinned）不算。
 */
export function isPinnedTitle(
  session: Pick<Session, 'inheritedEventCount'>,
  title: SessionTitleSnapshot | undefined,
  pinSeqs: ReadonlySet<number>,
): boolean {
  if (title === undefined || title.source.kind !== 'user') return false
  const inheritedEventCount = typeof session.inheritedEventCount === 'number'
    ? session.inheritedEventCount
    : 0
  return title.eventSeq < inheritedEventCount || pinSeqs.has(title.eventSeq)
}

/**
 * 从事件日志折叠最新 session/title 快照（ctx.sessionTitle.get 缺席时的兜底）。
 * @param events - 会话日志。
 */
export function latestTitleSnapshot(events: readonly SessionEvent[]): SessionTitleSnapshot | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined || event.type !== 'session/title') continue
    return {
      title: event.data.title,
      messageSeqs: [...event.data.messageSeqs],
      source: event.data.source,
      eventSeq: event.seq,
      updatedAt: event.time,
    }
  }
  return undefined
}

/**
 * 创建标题同步状态机（不绑定 Cordis 事件，测试可直接喂事件）。
 * @param options - 校验后的配置与运行依赖。
 */
export function createTitleSync(options: CreateTitleSyncOptions): TitleSyncController {
  const { config } = options
  const getTitle = options.getTitle ?? (() => undefined)
  const isLive = options.isLive ?? (() => true)
  const readEvents = options.readEvents ?? ((session: Session) => session.readEvents())
  const warn = (message: string): void => {
    try {
      options.warn?.(message)
    } catch {
      // 记日志失败也不能让会话写路径失败。
    }
  }
  const delayMs = options.delayMs ?? SCHEDULE_DELAY_MS
  const setTimer: SetTitleSyncTimer = options.setTimeout
    ?? ((callback, ms) => setTimeout(callback, ms))
  const clearTimerFn: ClearTitleSyncTimer = options.clearTimeout
    ?? ((handle) => { clearTimeout(handle as ReturnType<typeof setTimeout>) })
  const writePinRecord = options.writePinRecord
    ?? ((session: Session, titleSeq: SessionSeq): void => {
      appendPluginRecord(session, PIN_RECORD, { titleSeq })
    })
  const writeStoredTitle = options.writeStoredTitle

  const states = new Map<Session, SessionSyncState>()
  let disposed = false

  function stateFor(session: Session): SessionSyncState {
    let state = states.get(session)
    if (state === undefined) {
      state = {
        generation: 0,
        pending: false,
        pinned: false,
        disposed: false,
        controller: undefined,
        timer: undefined,
        selfWriting: false,
      }
      states.set(session, state)
    }
    return state
  }

  function clearScheduled(state: SessionSyncState): void {
    if (state.timer === undefined) return
    const timer = state.timer
    state.timer = undefined
    try {
      clearTimerFn(timer)
    } catch {
      // 取消失败无碍：generation 校验仍会让旧回合作废。
    }
  }

  /** 新触发：generation++、abort 在途请求、清掉旧定时器。 */
  function supersede(state: SessionSyncState): number {
    state.generation += 1
    const controller = state.controller
    state.controller = undefined
    controller?.abort(new Error('dsh-session-title-sync: superseded by newer title input'))
    clearScheduled(state)
    return state.generation
  }

  function schedule(session: Session, state: SessionSyncState, generation: number): void {
    clearScheduled(state)
    let fired = false
    const handle = setTimer(() => {
      fired = true
      state.timer = undefined
      if (disposed) return
      if (states.get(session) !== state || state.generation !== generation) return
      void run(session, state, generation)
    }, delayMs)
    // 测试注入的定时器可能同步回调；此时不要再把“已经触发过”的句柄挂回去。
    if (!fired) state.timer = handle
  }

  /**
   * 写 pin marker。必须在 microtask 里调用 appendPluginRecord：session/event
   * 的派发发生在 append 的发布窗口内，窗口内不能再次 append（会抛重入错误）。
   */
  function queuePinRecord(session: Session, titleSeq: SessionSeq): void {
    queueMicrotask(() => {
      if (disposed || !isLive(session)) return
      try {
        writePinRecord(session, titleSeq)
      } catch (error) {
        warn(`session "${String(session.id)}": title pin record write failed: ${describeError(error)}`)
      }
    })
  }

  function onSessionEvent(session: Session, event: SessionEvent): void {
    if (disposed) return
    try {
      if (!isSubagent(session)) return
      switch (event.type) {
        case 'user/message': {
          if (!isTitleInputSource(event.data.source)) return
          // 只有 state.pinned（继承标题 / pin marker）才早退；auto 标题也是 user 来源，不能据此判断。
          const existing = states.get(session)
          if (existing?.pinned === true) return
          const state = existing ?? stateFor(session)
          state.pending = false
          supersede(state)
          // DSH 不会为每条消息写 request/header；检查通过后直接 75ms debounce。
          // 路由继续用 routeOf(session)，没有 header 时 request.route 省略，由辅助槽兜底。
          schedule(session, state, state.generation)
          return
        }
        case 'request/header': {
          // 可选二次触发：直接排期后 pending 恒为 false，通常无操作。
          const state = states.get(session)
          if (state === undefined || !state.pending) return
          state.pending = false
          if (state.pinned) return
          schedule(session, state, state.generation)
          return
        }
        case 'session/title': {
          const state = states.get(session)
          if (state?.selfWriting === true) return
          const source = event.data.source
          // 主会话 provider（即本插件）或旧 sync 包写出的 provider 标题与子会话
          // 直写无关，必须完全忽略：不排期、不改 pending/timer/pinned。
          if (source.kind === 'provider'
            && (source.provider === PROVIDER_ID || source.provider === LEGACY_SYNC_PROVIDER_ID)) return
          if (source.kind === 'user') {
            // 本插件自己的自动标题写入时 selfWriting=true，已被跳过；走到这里的
            // user title 是外部显式改名（rename）：pin 住它并终止旧生成。
            const target = state ?? stateFor(session)
            target.pinned = true
            target.pending = false
            supersede(target)
            queuePinRecord(session, event.seq)
            return
          }
          // provider / fallback（官方写的合法标题）不是 pin：回触发一次重生成。
          if (state !== undefined) state.pinned = false
          const target = state ?? stateFor(session)
          supersede(target)
          schedule(session, target, target.generation)
          return
        }
        default:
          return
      }
    } catch (error) {
      warn(`session "${String(session.id)}": title sync event handling failed: ${describeError(error)}`)
    }
  }

  function onSessionDisposed(session: Session): void {
    const state = states.get(session)
    if (state === undefined) return
    state.pending = false
    clearScheduled(state)
    if (state.controller !== undefined) {
      // 已发出的标题请求不 abort：让它跑完，再经 SessionPersistence 写回已关闭日志。
      state.disposed = true
      return
    }
    state.generation += 1
    states.delete(session)
  }

  async function scanLiveSessions(sessions: readonly Session[]): Promise<void> {
    for (const session of sessions) {
      if (disposed) return
      try {
        if (!isSubagent(session) || !isLive(session)) continue
        const events = await readEvents(session)
        if (disposed || !isLive(session)) continue
        const title = getTitle(session) ?? latestTitleSnapshot(events)
        const pinSeqs = collectPinnedTitleSeqs(events)
        const pinned = isPinnedTitle(session, title, pinSeqs)
        const existing = states.get(session)
        if (existing !== undefined) existing.pinned = pinned
        if (pinned) {
          stateFor(session).pinned = true
          continue
        }
        // 最新 title 是 user 来源且非 pinned：这是本插件此前写的自动标题（或
        // 修复后的旧标题）。重载/apply 时不整批重生成；等下一条 user/message 再更新。
        if (title?.source.kind === 'user') continue
        if (collectTitleMessages(events).length === 0) continue
        const state = stateFor(session)
        if (state.timer !== undefined) continue
        state.pinned = false
        supersede(state)
        schedule(session, state, state.generation)
      } catch (error) {
        warn(`session "${String(session.id)}": title sync startup rescan failed: ${describeError(error)}`)
      }
    }
  }

  function routeOf(session: Session): SessionTitleModelIdentity | undefined {
    const headerConfig = session.requestHeader()?.config
    if (headerConfig === undefined) return undefined
    return { provider: headerConfig.provider, model: headerConfig.model }
  }

  async function run(session: Session, state: SessionSyncState, generation: number): Promise<void> {
    let controller: AbortController | undefined
    try {
      if (disposed) return
      if (states.get(session) !== state || state.generation !== generation) return
      if (!isLive(session) || !isSubagent(session)) return
      if (state.pinned) return

      const events = await readEvents(session)
      if (disposed) return
      if (states.get(session) !== state || state.generation !== generation) return
      if (!isLive(session)) return

      // 最新标题与 pin marker：user 来源 + 继承前缀 / 有 marker 才算 pin。
      const afterRead = getTitle(session) ?? latestTitleSnapshot(events)
      const pinned = isPinnedTitle(session, afterRead, collectPinnedTitleSeqs(events))
      state.pinned = pinned
      if (pinned) return

      const messages = collectTitleMessages(events)
      if (messages.length === 0) return

      // 锚点只用本轮写 fallback 之前的 snapshot；fallback 本身不当锚。
      // user 来源的自动标题（非 pin）也算锚点（不再要求 provider）。
      const anchor = afterRead !== undefined && afterRead.source.kind !== 'fallback'
        ? afterRead.title
        : undefined

      if (afterRead === undefined) {
        // 首标题 fallback：v4 校验下只能用 user 来源 + 空 messageSeqs 的标题。
        const first = messages[0]!
        const fallback = fallbackSessionTitle(first.text, config.fallbackMaxWords, config.fallbackMaxBytes)
        if (fallback.length > 0) {
          state.selfWriting = true
          try {
            session.append('session/title', {
              title: fallback,
              messageSeqs: [],
              source: { kind: 'user' },
            })
          } finally {
            state.selfWriting = false
          }
        }
      }

      const fitted = fitInput(messages, { currentTitle: anchor, maxInputBytes: config.maxInputBytes })
      if (fitted.messageSeqs.length === 0) return

      // readEvents 之后可能又来了新输入（generation 变）或会话已失活。
      if (disposed) return
      if (states.get(session) !== state || state.generation !== generation) return
      if (!isLive(session)) return
      if (state.pinned) return

      controller = new AbortController()
      if (state.controller !== undefined) state.controller.abort(new Error('dsh-session-title-sync: replaced in-flight title request'))
      state.controller = controller

      const route = routeOf(session)
      const request: SessionTitleProviderRequest = {
        session,
        messages: fitted.messages,
        ...(route === undefined ? {} : { route }),
        ...(afterRead === undefined ? {} : { currentTitle: afterRead }),
        signal: controller.signal,
      }
      const prepared: TitleLlmPreparedInput = {
        system: systemPrompt(
          config,
          anchor !== undefined,
          fitted.messages.length < messages.length || fitted.truncated,
        ),
        input: fitted.input,
        messageSeqs: fitted.messageSeqs,
      }

      const response = await options.execute(request, prepared)

      if (controller.signal.aborted) return
      if (disposed) return
      if (states.get(session) !== state || state.generation !== generation) return
      if (state.controller !== controller) return
      if (state.pinned) return

      if (!isLive(session)) {
        // 会话在生成途中被 session/disposed 了：原 Session 不能再 append，
        // 但已发出的请求应跑完，结果经 SessionPersistence 写回已关闭的日志。
        if (!state.disposed) return
        const storedTitle = parseTitle(response, config.maxTitleBytes)
        if (writeStoredTitle === undefined) {
          throw new Error('dsh-session-title-sync: no persisted title writer is configured')
        }
        await writeStoredTitle(session, storedTitle)
        return
      }

      const title = parseTitle(response, config.maxTitleBytes)
      state.selfWriting = true
      try {
        session.append('session/title', {
          title,
          messageSeqs: [],
          source: { kind: 'user' },
        })
      } finally {
        state.selfWriting = false
      }
    } catch (error) {
      // abort（被新输入、用户 pin、dispose 取代）静默；其余只 warn，不抛给会话。
      if (controller?.signal.aborted === true) return
      warn(`session "${String(session.id)}": title sync generation failed: ${describeError(error)}`)
    } finally {
      if (controller !== undefined && state.controller === controller) state.controller = undefined
      if (state.disposed) states.delete(session)
    }
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    for (const state of states.values()) {
      state.generation += 1
      state.pending = false
      const controller = state.controller
      state.controller = undefined
      controller?.abort(new Error('dsh-session-title-sync: plugin disposed'))
      clearScheduled(state)
    }
    states.clear()
  }

  return {
    onSessionEvent,
    onSessionDisposed,
    scanLiveSessions,
    dispose,
    stateOf(session: Session): TitleSyncStateView | undefined {
      const state = states.get(session)
      if (state === undefined) return undefined
      return {
        generation: state.generation,
        pending: state.pending,
        pinned: state.pinned,
        disposed: state.disposed,
        inFlight: state.controller !== undefined,
        scheduled: state.timer !== undefined,
      }
    },
  }
}

/** Error → 一行可读说明（告警用）。 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 在 Cordis 上下文里安装标题同步：注册 session/event 与 session/disposed 监听，
 * 用 ctx.effect 做卸载清理，并在 apply 时对在线子会话做一次补查。
 *
 * @param ctx - 宿主 Context（需 sessions、sessionTitle）。
 * @param config - 校验后的配置。
 * @param deps - 注入项；execute 必须由调用方用 bindSessionTitleModel + executeTitleLlm 装配。
 * @returns 安装后的控制器（同时等待补查完成）。
 */
export async function installTitleSync(
  ctx: Context,
  config: ResolvedTitleSyncConfig,
  deps: TitleSyncDeps,
): Promise<TitleSyncController> {
  const warn = deps.warn ?? ((message: string): void => {
    try {
      ctx.logger?.warn?.(`[dsh-session-title-sync] ${message}`)
    } catch {
      // 日志服务本身的异常不能让标题同步失败。
    }
  })
  const writeStoredTitle = deps.writeStoredTitle ?? createStoredTitleWriter(ctx)

  const controller = createTitleSync({
    config,
    execute: deps.execute,
    getTitle: deps.getTitle ?? ((session) => ctx.sessionTitle.get(session)),
    isLive: deps.isLive ?? ((session) => ctx.sessions.get(session.id) === session),
    readEvents: deps.readEvents ?? ((session) => session.readEvents()),
    warn,
    writeStoredTitle,
    ...(deps.delayMs === undefined ? {} : { delayMs: deps.delayMs }),
    ...(deps.setTimeout === undefined ? {} : { setTimeout: deps.setTimeout }),
    ...(deps.clearTimeout === undefined ? {} : { clearTimeout: deps.clearTimeout }),
    ...(deps.writePinRecord === undefined ? {} : { writePinRecord: deps.writePinRecord }),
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
    }, 'dsh-session-title-sync lifecycle')
  }

  if (deps.startupScan !== false) {
    const listSessions = deps.listSessions ?? (() => ctx.sessions.list())
    await controller.scanLiveSessions(listSessions())
  }
  return controller
}
