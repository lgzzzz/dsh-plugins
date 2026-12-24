/**
 * 浏览器半部：把「后台任务」拆成两栏，并保证阅读不被打断。
 *
 * 事实（`facts-index.ts`）从每个会话的事件窗口得出每条任务是前台还是后台、真实终态如何；后台
 * 过滤（`roster.ts`）让共享 roster 只放行后台行，前台任务因此不混进上游「后台任务」一栏；
 * 前台任务活动（`foreground-source.ts` / `foreground-activity.ts`）自己注册一个
 * `sessionPanelActivities` 活动，跑满 1 秒才出现、任务一结束就消失；点开它的一行时，内容槽
 * （`foreground-output-slot.ts` / `foreground-output.tsx`）挂载输出面板并开观测流；输出锚定
 * （`pin.ts`）让展开着的输出在行搬家 / 上方行增减时停在屏幕原处，对面板里任何一个活动的展开行都成立。
 *
 * 全部只作用于浏览器里这一份视图：不改上游产物、不改 profile、不碰模型的 job 语义。
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AnchorQuery } from './anchors.ts'
import { CLASSIFY_GIVE_UP_MS } from './constants.ts'
import type { SessionBindingFace } from './facts-index.ts'
import { createFactsHub } from './facts-index.ts'
import { FOREGROUND_ACTIVITY_ID, installForegroundActivity } from './foreground-activity.ts'
import { installForegroundOutput } from './foreground-output-slot.ts'
import { createForegroundSource } from './foreground-source.ts'
import { NS, en, zh } from './locales.ts'
import type { MutationObserverLike, MutationRecordLike, PinEnvironment } from './pin.ts'
import { installOutputPin } from './pin.ts'
import { installBackgroundRoster } from './roster.ts'
import type { JobsSourceFace, RosterSnapshot } from './types.ts'

export const name = 'dsh-jobs-steady-rows'

/** 需要的客户端服务：job roster、会话（事件窗口）、活动登记处、槽位、字典。 */
export const inject = ['jobs', 'sessions', 'sessionPanelActivities', 'slots', 'locale']

/** 上游 client jobs 服务里本插件用到的几项。 */
interface JobsServiceFace {
  readonly state: JobsSourceFace<RosterSnapshot>
  watchRows(sessionId: SessionId): () => void
  observe(sessionId: SessionId | undefined, id: string): () => void
  kill(sessionId: SessionId, id: string): Promise<{ readonly ok: boolean }>
}

/** 上游客户端会话服务里本插件用到的一项。 */
interface SessionsServiceFace {
  binding(id: string): unknown
}

/**
 * 浏览器插件主体：抓原方法、建事实中心、装后台过滤 / 前台活动 / 输出锚定。
 * @param ctx - 浏览器半部的 Client Context。
 */
export function apply(ctx: Context): void {
  const jobs = ctx.get('jobs') as JobsServiceFace | undefined
  const sessions = ctx.get('sessions') as SessionsServiceFace | undefined
  if (jobs === undefined || sessions === undefined) return

  ctx.effect(() => ctx.locale.register(NS, { zh, en }), `${name}: dictionaries`)

  // 原方法先**绑定**抓下来：共享源马上会被包成「只放行后台」，前台源里凡是用 roster 的地方都得读
  // 包装之前的这份；0.4 起 attached 前台行不在 roster 里，由会话事件事实合成（foreground-source.ts）。
  const raw: JobsSourceFace<RosterSnapshot> = {
    getSnapshot: jobs.state.getSnapshot.bind(jobs.state),
    subscribe: jobs.state.subscribe.bind(jobs.state),
  }

  const facts = createFactsHub({
    binding: id => sessions.binding(id) as SessionBindingFace | undefined,
  })
  ctx.effect(() => () => { facts.dispose() }, `${name}: facts`)

  const foreground = createForegroundSource({
    raw,
    facts,
    // roster 的键就是会话 id，只是类型上被擦成了 string；停止入口要的是带品牌的 id。
    killJob: async (sessionId, jobId) => (await jobs.kill(sessionId as SessionId, jobId)).ok,
  })
  ctx.effect(() => () => { foreground.dispose() }, `${name}: foreground source`)

  ctx.effect(() => installBackgroundRoster(jobs.state, {
    raw,
    facts,
    giveUpMs: CLASSIFY_GIVE_UP_MS,
  }), `${name}: background roster`)

  const t = ctx.locale.bind(NS)
  installForegroundActivity(ctx, {
    source: foreground,
    title: () => t('activity.title'),
  })
  installForegroundOutput(ctx, {
    activityId: FOREGROUND_ACTIVITY_ID,
    // 输出视图读未过滤 roster 的 `observed`；attached 前台行由前台活动快照补上。
    state: raw,
    foreground,
    observe: (sessionId, id) => jobs.observe(sessionId, id),
  })

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    ctx.effect(() => installOutputPin(browserEnvironment()), `${name}: output pin`)
  }
}

/**
 * 把浏览器能力收成 {@link PinEnvironment}。
 * @returns 注入给 `installOutputPin` 的页面能力。
 */
function browserEnvironment(): PinEnvironment {
  const doc = document
  const win = window
  return {
    query: doc as unknown as AnchorQuery,
    root: (doc.body ?? doc.documentElement) as unknown,
    requestFrame: callback => win.requestAnimationFrame(() => { callback() }),
    cancelFrame: (handle) => { win.cancelAnimationFrame(handle) },
    createObserver: (callback) => {
      const Observer = win.MutationObserver
      if (typeof Observer !== 'function') return undefined
      return new Observer((records) => {
        callback(records as readonly MutationRecordLike[])
      }) as unknown as MutationObserverLike
    },
    addScrollListener: (listener) => {
      const handler = (event: Event): void => { listener(event.target as unknown) }
      doc.addEventListener('scroll', handler, { capture: true, passive: true })
      return () => { doc.removeEventListener('scroll', handler, { capture: true } as EventListenerOptions) }
    },
  }
}
