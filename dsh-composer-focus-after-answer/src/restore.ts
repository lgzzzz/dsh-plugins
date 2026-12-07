/**
 * 「作答后把键盘还给输入框」的尝试节奏。
 *
 * 作答完成的订阅回调跑在**同一次 React 提交之前**：那一刻浮层还在，`conversation.composer`
 * 这条链槽把 fallback（真正的输入框）藏成 `display:none` 而不是卸载，所以 `focus()` 会静默
 * 失效。等提交把浮层摘掉、fallback 重新可见，焦点才落得进去。因此这里逐帧重试，并用
 * 「`document.activeElement` 是否离开原处」判断这一帧是否已经生效；没有 document 可读
 * （非浏览器环境）时只试一次。
 */

/** 最多尝试几次：首试 + 5 次重试，约 5 帧（≈80ms），覆盖 React 提交与慢设备。 */
export const FOCUS_ATTEMPT_LIMIT = 6

/** 一次聚焦尝试需要的宿主读数；浏览器里取 `document` / `window`，测试注入假宿主。 */
export interface FocusHost {
  /** 当前焦点元素；没有 document 可读时返回 undefined。 */
  activeElement(): Element | null | undefined
  /** 请求下一帧；宿主不支持 `requestAnimationFrame` 时什么都不做。 */
  requestFrame(step: () => void): void
}

/** 浏览器宿主：`document.activeElement` 与 `window.requestAnimationFrame`。 */
export function browserFocusHost(): FocusHost {
  const doc = typeof document === 'undefined' ? undefined : document
  const win = typeof window === 'undefined' ? undefined : window
  return {
    activeElement: () => doc?.activeElement,
    requestFrame: (step) => {
      if (typeof win?.requestAnimationFrame !== 'function') return
      win.requestAnimationFrame(() => {
        step()
      })
    },
  }
}

/**
 * 把键盘交给输入框，直到焦点真的离开原处（最多 {@link FOCUS_ATTEMPT_LIMIT} 次）。
 * @param focus - 输入面的 `focus()`。
 * @param host - 宿主读数；省略时取浏览器宿主。
 */
export function restoreComposerFocus(focus: () => void, host: FocusHost = browserFocusHost()): void {
  let attempts = 0
  const attempt = (): void => {
    const before = host.activeElement()
    focus()
    // 没有 document 可读：无从判断是否生效，试一次就算；否则焦点离开原处即视为落地。
    if (before === undefined || host.activeElement() !== before) return
    attempts += 1
    if (attempts >= FOCUS_ATTEMPT_LIMIT) return
    host.requestFrame(attempt)
  }
  attempt()
}
