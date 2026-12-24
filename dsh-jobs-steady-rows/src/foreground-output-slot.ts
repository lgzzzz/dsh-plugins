/**
 * 把前台输出面板挂到会话面板的活动内容槽上。
 *
 * 展开能力由两处配合给出：活动项声明 `action: { kind: 'expand' }`（见 `activity-items.ts`），
 * 面板才会把这一行画成可开合；展开后的内容来自本文件注册的那个 keyed 插槽——key 就是本插件的
 * 活动 id，与面板的取件口径一致。
 *
 * 面板要找的那条前台行 0.4 起不在 roster 里：attached 任务被 `job.list` 过滤，所以注入面给的是
 * 前台活动快照（keyed hook，按会话取；已含从会话事件合成的行），roster 只留着读 `observed`。
 *
 * 注册跟着 fiber 走：插件卸载时 `ctx.effect` 撤销注册，面板上不再有这一项。
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type {} from '@deepseek-ai/dsh-client-ui-slots/client'
// 仅类型：把 `ctx.slots` 的服务契约合并进 `Context`。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { ForegroundOutput } from './foreground-output.tsx'
import type { ForegroundOutputInjected } from './foreground-output.tsx'
import { NS } from './locales.ts'
import type { ForegroundSource } from './foreground-source.ts'
import type { JobsSourceFace, RosterSnapshot } from './types.ts'

/** 活动展开内容的槽位名（与上游 `dsh-client-ui-session-panel` 的声明一致）。 */
export const CONTENT_SLOT = 'conversation.session.panel.activity.item.content'

/** 注册前台输出面板需要的业务面。 */
export interface ForegroundOutputDeps {
  /** 本插件的活动 id：同时是这个 keyed 插槽的 key。 */
  readonly activityId: string
  /** 未过滤的 roster：读实时输出视图 `observed`。 */
  readonly state: JobsSourceFace<RosterSnapshot>
  /** 前台活动快照：按会话找 0.4 下 roster 里没有的 attached 前台行。 */
  readonly foreground: ForegroundSource
  /** 打开一条任务的输出观测流。 */
  readonly observe: (sessionId: SessionId | undefined, id: string) => () => void
}

/**
 * 注册前台输出面板。
 * @param ctx - 浏览器半部的 Client Context（`inject` 里已声明 `slots`）。
 * @param deps - 活动 id、roster 与观测流开关。
 * @returns 卸载函数：撤销注册。
 */
export function installForegroundOutput(ctx: ClientContext, deps: ForegroundOutputDeps): () => void {
  return ctx.effect(() => ctx.slots.inject(CONTENT_SLOT, () => ctx.slots.register({
    name: CONTENT_SLOT,
    key: deps.activityId,
    locale: NS,
    inject: (): ForegroundOutputInjected => ({
      hooks: { jobs: deps.state },
      keyedHooks: { foreground: key => deps.foreground.observe(key as SessionId) },
      observe: deps.observe,
    }),
  }, ForegroundOutput)), 'dsh-jobs-steady-rows: foreground output')
}
