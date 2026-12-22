/**
 * 整分钟定时器与页面恢复监听：会话面板的峰谷徽章在挂载期间按分钟自动刷新，页面重新可见或
 * 窗口重新聚焦时立即校准一次（浏览器会节流后台标签页的定时器）。
 *
 * 三家提供商的峰谷规则都在整分钟边界切换（窗口起止都是整点），所以把定时器对齐到下一分钟
 * 即可，不必为每家提供商单独算边界。`src/component.tsx` 在 `useEffect` 中启动两者、卸载时
 * 清理。
 */
import { msUntilNextMinute } from './peak.ts'

/** `visibilitychange` 所需的 document 最小面（测试可传假对象）。 */
export type VisibilityDocument = Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'>

/** `focus` 所需的 window 最小面（测试可传假对象）。 */
export type FocusWindow = Pick<Window, 'addEventListener' | 'removeEventListener'>

/**
 * 启动整分钟定时器：每到边界调用一次 `onTick`，并重新对齐下一分钟。
 *
 * 回调里可能同步调用返回的停止函数；所以 `onTick` 返回后要再检查一次 `stopped`，已停止就
 * 不再排下一个定时器。
 * @param onTick - 整分钟边界后的回调，参数是刷新后的毫秒时间戳。
 * @param readNow - 取当前时间；测试可注入假时钟。
 * @returns 停止定时器并阻止后续调度的清理函数。
 */
export function startMinuteTicker(
  onTick: (now: number) => void,
  readNow: () => number = Date.now,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  const schedule = () => {
    timer = setTimeout(() => {
      if (stopped) return
      onTick(readNow())
      // 回调内同步 stop() 时不再重排。
      if (stopped) return
      schedule()
    }, msUntilNextMinute(readNow()))
  }
  schedule()
  return () => {
    stopped = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }
}

/**
 * 页面恢复时立即校准：document 的 `visibilitychange` 只在 `visibilityState === 'visible'`
 * 时触发 `onResume`，window 的 `focus` 每次都会触发。
 *
 * 默认取全局 `document` / `window`；SSR 或其它没有它们的环境里安全跳过（不抛错）。调用方
 * 负责在卸载时调用返回的清理函数。
 * @param onResume - 页面重新可见 / 窗口重新聚焦时的回调。
 * @param doc - document 事件源；缺省用全局 `document`。
 * @param win - window 事件源；缺省用全局 `window`。
 * @returns 移除两个监听的清理函数。
 */
export function subscribeResumeRefresh(
  onResume: () => void,
  doc: VisibilityDocument | null | undefined = typeof document === 'undefined' ? undefined : document,
  win: FocusWindow | null | undefined = typeof window === 'undefined' ? undefined : window,
): () => void {
  const onVisibilityChange = () => {
    if (doc?.visibilityState === 'visible') onResume()
  }
  const onFocus = () => {
    onResume()
  }
  doc?.addEventListener('visibilitychange', onVisibilityChange)
  win?.addEventListener('focus', onFocus)
  return () => {
    doc?.removeEventListener('visibilitychange', onVisibilityChange)
    win?.removeEventListener('focus', onFocus)
  }
}
