/**
 * 「前台任务」分区：一个独立的会话面板分区，行组件**复用上游「后台任务」那一份**。
 *
 * 为什么复用而不是自己画一行：上游那份行已经带了状态点、悬停卡片、时长、停止按钮、展开命令输出
 * （终端卡片）、折叠与清空，自己重写会既费事又走样。它没有从包里导出，但 slots 账本把每个注册项的
 * `component` 原样存着（`entriesOfSlot`），本仓库 `dsh-stats-ttft` 已有同一手法的先例。
 *
 * 三条边界：
 * 1. **延后注册**：账本里出现上游那一项（说明槽已声明、组件与文案都在）才注册本分区；它消失就撤销，
 *    绝不让面板因为取不到组件而报错。
 * 2. **store 自备**：上游组件读 `cleared` / `settledOpen` / `unfolded` 三个键与三个 action，本分区
 *    声明自己的句柄（`store.ts`），两个分区的开合 / 清空互不牵连。
 * 3. **文案命名空间**：行上的字（状态、停止、折叠、终端）来自上游 `job` 字典，所以注册项声明
 *    `locale: 'job'`；分区标题用本插件自己的字典。
 */

import { createElement, useSyncExternalStore } from 'react'
import type { ComponentType, ReactNode } from 'react'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type { InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { NS } from './locales.ts'
import type { ForegroundJobKey } from './locales.ts'
import type { ForegroundStoreHandle } from './store.ts'
import { createForegroundStore } from './store.ts'
import type { JobsSourceFace, RosterSnapshot } from './types.ts'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /**
     * 上游后台任务分区那一份文案。本插件复用的行组件按它取 `t`（状态、停止、折叠、终端标签），
     * 所以注册本分区时也要声明这个命名空间。上游包的类型不在本程序里，这里按「任意键」声明。
     */
    'job': string
    /** 本插件自己的文案（分区标题等）。 */
    'foregroundJobs': ForegroundJobKey
  }
}

/** 会话面板的分区槽。 */
export const SECTION_SLOT = 'conversation.session.panel.section'

/** 上游「后台任务」分区的注册 id：本插件从账本里取它那一份行组件。 */
export const SOURCE_SECTION_ID = 'background-jobs'

/** 本插件分区的注册 id。 */
export const FOREGROUND_SECTION_ID = 'foreground-jobs'

/** 本插件分区的顺序：排在「后台任务」（300）之前。 */
export const FOREGROUND_SECTION_ORDER = 290

/** 交给我们复用的那份行组件的业务面（与上游 `JobsSection` 的注入面同形）。 */
export interface ForegroundSectionInjected {
  /** 本分区自己的 roster 源（只含前台任务）。 */
  readonly hooks: { readonly jobs: JobsSourceFace<RosterSnapshot> }
  /** 让一个会话的 roster 保持流动；返回停止函数。 */
  readonly watchRows: (sessionId: SessionId) => () => void
  /** 开始观察一条任务的实时输出；返回停止函数。 */
  readonly observe: (sessionId: SessionId | undefined, id: string) => () => void
  /** 替读者停掉一条任务。 */
  readonly killJob: (sessionId: SessionId, jobId: string) => Promise<boolean>
}

/** 本分区组件的完整 props（与框架合成的份额一致）。 */
export type ForegroundSectionProps =
  PropsRuntime<'conversation.session.panel.section'>
  & PropsRenderFactories
  & PropsLocale<'job'>
  & InjectFace<ForegroundSectionInjected>
  & PropsStore<ForegroundStoreHandle>

/** slots 服务里本插件用到的三项（最小结构面）。 */
interface SlotsFace {
  entriesOfSlot(key: string): readonly SlotEntry[]
  subscribe(key: string, listener: () => void): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

/** 账本上的一项。 */
interface SlotEntry {
  readonly options: { readonly id?: string }
  readonly component: unknown
}

/** 复用的行组件类型。 */
type SourceComponent = ComponentType<ForegroundSectionProps>

/**
 * 从账本里取上游「后台任务」那一项的行组件。
 * @param slots - slots 服务。
 * @returns 行组件；上游还没注册时为 undefined。
 */
function sourceComponentOf(slots: SlotsFace): SourceComponent | undefined {
  const entry = slots.entriesOfSlot(SECTION_SLOT).find(item => item.options.id === SOURCE_SECTION_ID)
  return entry?.component as SourceComponent | undefined
}

/**
 * 造本分区的组件：渲染时从账本解析上游行组件，解析不到就什么都不画（分区随之隐藏）。
 * @param ctx - 浏览器半部的 Client Context。
 * @returns 可以直接交给 `slots.register()` 的组件。
 */
export function createForegroundSection(ctx: ClientContext): SourceComponent {
  const slots = ctx.slots as unknown as SlotsFace
  const subscribe = (listener: () => void): (() => void) => slots.subscribe(SECTION_SLOT, listener)
  const getSnapshot = (): SourceComponent | undefined => sourceComponentOf(slots)
  return function ForegroundJobsSection(props: ForegroundSectionProps): ReactNode {
    const Source = useSyncExternalStore(subscribe, getSnapshot)
    if (Source === undefined) return null
    return createElement(Source, props)
  }
}

/** 注册本分区需要的业务面。 */
export interface ForegroundSectionDeps {
  /** 前台任务分区的快照源。 */
  readonly source: JobsSourceFace<RosterSnapshot>
  /** 保持会话 roster 流动。 */
  readonly watchRows: (sessionId: SessionId) => () => void
  /** 观察一条任务的输出。 */
  readonly observe: (sessionId: SessionId | undefined, id: string) => () => void
  /** 停掉一条任务。 */
  readonly killJob: (sessionId: SessionId, jobId: string) => Promise<boolean>
}

/**
 * 装上「前台任务」分区：账本里出现上游那一项时才注册，消失时撤销。
 * @param ctx - 浏览器半部的 Client Context。
 * @param deps - 本分区的业务面。
 * @returns 卸载函数：退订账本、撤销注册。
 */
export function installForegroundSection(ctx: ClientContext, deps: ForegroundSectionDeps): () => void {
  const slots = ctx.slots as unknown as SlotsFace
  const component = createForegroundSection(ctx)
  const t = ctx.locale.bind(NS)
  const set: ForegroundSectionInjected = {
    hooks: { jobs: deps.source },
    watchRows: sessionId => deps.watchRows(sessionId),
    observe: (sessionId, id) => deps.observe(sessionId, id),
    killJob: (sessionId, jobId) => deps.killJob(sessionId, jobId),
  }
  const options: Record<string, unknown> = {
    name: SECTION_SLOT,
    id: FOREGROUND_SECTION_ID,
    order: FOREGROUND_SECTION_ORDER,
    label: () => t('section.title'),
    locale: 'job',
    store: createForegroundStore(),
    inject: () => set,
  }
  let dispose: (() => void) | undefined
  let busy = false

  /** 对账：源项在就注册，不在就撤，已在就保持。 */
  const reconcile = (): void => {
    if (busy) return
    busy = true
    try {
      const sourcePresent = sourceComponentOf(slots) !== undefined
      if (!sourcePresent) {
        dispose?.()
        dispose = undefined
        return
      }
      if (dispose !== undefined) return
      dispose = slots.register(options, component)
    } finally {
      busy = false
    }
  }

  const stop = slots.subscribe(SECTION_SLOT, reconcile)
  reconcile()
  return () => {
    stop()
    dispose?.()
    dispose = undefined
  }
}
