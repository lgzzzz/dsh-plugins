/**
 * 浏览器半部：挂上「展开活动行就把底边对齐 3px 线并保护标题行」的行为。
 *
 * 不注册槽位、不注入服务：行为只依赖页面上游已经渲染出来的会话面板与活动行，所以
 * `dsh.client.immediately` 让它在页面装载时就挂上，早于任何会话面板挂载（面板随会话切换
 * 重挂也不会丢监听——监听挂在 window 上）。
 *
 * 调试日志：页面 `localStorage` 里 `dsh-activity-detail-reveal:debug` 的值为 `"1"` 时，
 * 把每帧几何、约束、底边余量与恢复事件打到 `console.debug`（前缀 `[dsh-activity-detail-reveal]`）；
 * 默认完全静默，写日志失败也不影响行为。读取本身包在 try 里，无痕模式或存储被禁用时按关闭处理。
 *
 * `ctx.effect` 负责卸载：插件被关掉或替换时撤监听、取消还在等的帧并恢复改过的内联样式。
 */

import type { Context } from '@deepseek-ai/cordis'
import { installJobDetailReveal } from './reveal.ts'
import type { RevealLogEvent, RevealLogger } from './reveal.ts'

export const name = 'dsh-activity-detail-reveal'

/** `localStorage` 里的调试开关键。 */
const DEBUG_KEY = `${name}:debug`

/**
 * 读调试开关；存储不可用、没设置或值不是 `"1"` 时一律按关闭处理。
 * @returns 是否启用调试日志。
 */
function debugEnabled(): boolean {
  try {
    if (typeof localStorage === 'undefined') return false
    return localStorage.getItem(DEBUG_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * 写一条调试日志。事件与字段只用于观察，不包含会话正文或凭据。
 * @param event - 结构化事件。
 */
function debugLog(event: RevealLogEvent): void {
  console.debug(`[${name}] ${JSON.stringify(event)}`)
}

/**
 * 挂行为。
 * @param ctx - 浏览器半部的 Client Context。
 */
export function apply(ctx: Context): void {
  ctx.effect(() => {
    // 只有浏览器页面有会话面板；测试 / SSR 里没有 window 时安静跳过。
    if (typeof window === 'undefined') return () => {}
    const log: RevealLogger | undefined = debugEnabled() ? debugLog : undefined
    return installJobDetailReveal(window, log === undefined ? {} : { log })
  }, `${name}: reveal activity details`)
}
