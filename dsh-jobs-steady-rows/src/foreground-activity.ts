/**
 * 「前台任务」活动：注册到会话面板的 `sessionPanelActivities`，和上游的「后台任务」「子智能体」一样
 * 由面板统一渲染成活动行。
 *
 * 为什么是活动而不是自建分区：0.3 起会话面板只把 `conversation.session.panel.section` 当作静态分区
 * （环境、改动请求这类），运行中的工作在 `sessionPanelActivities` 里报，面板统一负责排序、折叠、
 * 悬停卡片与展开。自建 section 拿不到这套渲染，上游也不再导出可复用的行组件。
 *
 * 两条边界：
 * 1. **自己不渲染行**：行上的字全部由活动项给（见 `activity-items.ts`），这里只交出活动本身。
 * 2. **不进口「会话岛」**：这一栏是阅读时的临时状态条，数进去会让标题栏随每条命令闪动；
 *    `showOnIsland: false` 保住上游原来的表现（自建 section 从来不参与岛上的计数）。
 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-session-panel/client'
import type { ForegroundSource } from './foreground-source.ts'

/** 本插件活动的 id：面板按它在分栏根上打 `data-session-panel-activities`，与上游的 `background-jobs` 并列。 */
export const FOREGROUND_ACTIVITY_ID = 'foreground-jobs'

/** 活动在面板里的顺序：排在「后台任务」（300）之前，读者先看到正在跑的。 */
export const FOREGROUND_ACTIVITY_ORDER = 290

/** 注册活动需要的业务面。 */
export interface ForegroundActivityDeps {
  /** 前台任务的快照源。 */
  readonly source: ForegroundSource
  /** 活动标题（本插件字典里的字）。 */
  readonly title: () => string
}

/**
 * 注册「前台任务」活动。
 * @param ctx - 浏览器半部的 Client Context（`inject` 里已声明 `sessionPanelActivities`）。
 * @param deps - 快照源与标题。
 * @returns 卸载函数：撤销注册。
 */
export function installForegroundActivity(ctx: ClientContext, deps: ForegroundActivityDeps): () => void {
  return ctx.effect(() => ctx.sessionPanelActivities.register({
    id: FOREGROUND_ACTIVITY_ID,
    order: FOREGROUND_ACTIVITY_ORDER,
    title: deps.title,
    showOnIsland: false,
    observe: sessionId => deps.source.observe(sessionId),
  }), 'dsh-jobs-steady-rows: foreground activity')
}
