/**
 * 新邮件通知的纯逻辑：事件筛选、reducer 与文案填充（不依赖 React / DOM，便于测试）。
 *
 * 只有 `InboxEvent.reason === 'new'` 才显示通知；`snapshot`（首次连接/重连快照）、
 * 重连回调的 null 与旧宿主缺少 reason 的事件都忽略。
 */

import type { InboxEvent } from './mail-events.ts'
import { fill } from './locale.ts'
import type { Translate } from './locale.ts'

/** 通知自动消失时间（毫秒）。 */
export const NOTIFY_AUTO_DISMISS_MS = 8_000

/** 当前显示的通知内容；`serial` 在每次新邮件事件递增以重置自动消失计时器。 */
export interface MailNotice {
  /** 事件里的 INBOX 邮件总数。 */
  count: number
  serial: number
}

/** 通知器状态。 */
export interface NotifierState {
  notice: MailNotice | null
  /** 已接收到的 `reason:'new'` 事件累计序号。 */
  serial: number
}

/** 初始状态（无通知）。 */
export const INITIAL_NOTIFIER_STATE: NotifierState = { notice: null, serial: 0 }

/** 通知器动作：inbox 事件（可为 null 重连信号）、关闭或打开邮箱。 */
export type NotifierAction =
  | { type: 'inbox'; event: InboxEvent | null | undefined }
  | { type: 'dismiss' }
  | { type: 'open' }

/**
 * 事件是否应触发新邮件通知。
 * @param event - 收到的 inbox 事件或重连 null。
 * @returns 仅 `reason === 'new'` 时为 true。
 */
export function shouldNotify(event: InboxEvent | null | undefined): boolean {
  return event !== null && event !== undefined && event.reason === 'new'
}

/**
 * 新邮件通知 reducer。
 *
 * - `'inbox'`：只接受 `reason:'new'`；显示通知并更新数量与 serial（可刷新已显示的通知）。
 * - `'dismiss'` / `'open'`：清除当前通知，保留 serial，供下一条新邮件继续递增。
 * - 已清除后重复 dismiss/open 返回同一个 state 引用。
 * @param state - 当前状态。
 * @param action - 动作。
 * @returns 新状态。
 */
export function notifierReducer(state: NotifierState, action: NotifierAction): NotifierState {
  if (action.type === 'inbox') {
    if (!shouldNotify(action.event) || action.event === null || action.event === undefined) return state
    const serial = state.serial + 1
    return { serial, notice: { count: action.event.count, serial } }
  }
  if (action.type === 'dismiss' || action.type === 'open') {
    if (state.notice === null) return state
    return { ...state, notice: null }
  }
  return state
}

/**
 * 通知正文（包含 INBOX 当前数量），用于应用内卡片与系统通知。
 * @param count - 事件携带的收件箱总数。
 * @param t - 翻译函数。
 * @returns 例如「收件箱共 12 封邮件」。
 */
export function notificationBody(count: number, t: Translate): string {
  return fill(t('notify.body'), { count: String(count) })
}

/** 浏览器系统通知的最小构造器形状（可由测试注入）。 */
export interface SystemNotificationConstructor {
  permission?: string
  new (title: string, options?: { body?: string }): unknown
}

/** 取系统通知构造器的环境。 */
export interface SystemNotificationEnvironment {
  Notification?: SystemNotificationConstructor
}

/**
 * 可选增强：仅当浏览器已授权系统通知时发一条系统通知。
 *
 * 不请求权限；未授权、环境没有 Notification 或构造失败时静默降级。
 * @param title - 通知标题。
 * @param body - 通知正文（与应用内卡片相同）。
 * @param env - 运行环境（默认 globalThis，测试可注入）。
 * @returns 实际创建系统通知时为 true。
 */
export function deliverSystemNotification(
  title: string,
  body: string,
  env: SystemNotificationEnvironment = globalThis as unknown as SystemNotificationEnvironment,
): boolean {
  const NotificationCtor = env.Notification
  if (NotificationCtor === undefined) return false
  const granted = typeof NotificationCtor === 'function' && NotificationCtor.permission === 'granted'
  if (!granted) return false
  try {
    new NotificationCtor(title, { body })
    return true
  } catch {
    return false
  }
}
