/**
 * 浏览器半部：两件事，都只为「阅读后台任务时别被打断」。
 *
 *   1. **3 秒门**（`roster.ts`）：跑不满 3 秒的行不进面板视野——前台命令会先登记成 job、完成
 *      后再删掉，于是会「闪一下就没」；门槛把这一闪挡在视野之外。
 *   2. **输出锚定**（`pin.ts`）：任务转入已结束后，行从运行中组搬到已结束组；如果读者正展开
 *      看着它的输出，就把面板 `scrollTop` 补回来，让输出块停在屏幕原处。
 *
 * 两处都只作用于浏览器里这一份视图：不碰上游产物、不改 profile、不碰模型的 job 语义。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { AnchorQuery } from './anchors.ts'
import { HOLD_MS } from './constants.ts'
import type { MutationObserverLike, MutationRecordLike, PinEnvironment } from './pin.ts'
import { installOutputPin } from './pin.ts'
import type { JobsStateFace } from './roster.ts'
import { installRosterGate } from './roster.ts'

export const name = 'dsh-jobs-steady-rows'

/** 需要客户端 jobs 服务：门控包装的就是它暴露给分区的那份快照源。 */
export const inject = ['jobs']

/**
 * 浏览器插件主体：装上 3 秒门与输出锚定，各自随插件卸载复原。
 * @param ctx - 浏览器半部的 Client Context。
 */
export function apply(ctx: Context): void {
  const jobs = ctx.get('jobs') as { readonly state?: JobsStateFace } | undefined
  const state = jobs?.state
  if (state !== undefined) {
    ctx.effect(() => installRosterGate(state, { holdMs: HOLD_MS }), `${name}: roster gate`)
  }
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
