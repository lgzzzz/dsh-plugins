/**
 * 轮次过程开合两包（`dsh-turn-process-pin` 锁定展开 / `dsh-turn-process-collapse` 的
 * `⌘⌥.` 折叠）共用的上游锚点与作用域解析。
 *
 * 锁定器写入的 `data-turn-process-locked` 是两包之间唯一的约定：折叠桥要跳过带锁的标题，
 * 两处各写一份字符串会在改名时静默错位，所以常量收在这里。本模块属于共享包
 * `dsh-turn-process-utils`，构建时内联进两包 bundle，没有独立运行时。
 */

/** 轮次过程标题按钮；`data-turn-process` 只出现在它的开合按钮上。 */
export const HEADER_SELECTOR = '[data-turn-process]'

/** 标题上的锁标记；由锁定包写入，折叠包与样式读取它。 */
export const PIN_ATTRIBUTE = 'data-turn-process-locked'

/** 已锁定标题的选择器（点击拦截用）。 */
export const PINNED_HEADER_SELECTOR = `${HEADER_SELECTOR}[${PIN_ATTRIBUTE}]`

/** 主会话槽位。 */
export const MAIN_SLOT_SELECTOR = '[data-slot="main.conversation"]'

/** 消息滚动口。 */
export const SCROLL_SELECTOR = '[data-conversation-scroll]'

/** 会话根；标题所属会话 id 从最近的这个祖先读取。 */
export const SESSION_SELECTOR = '[data-conversation-session]'

/**
 * 轮次过程所在的消息滚动口。
 *
 * 作用域是主会话：槽位标记内的滚动口；槽位标记缺席且全文档只有一个滚动口时才使用它，
 * 避免误锁右栏会话。
 * @param doc - 文档（测试可注入假 document）。
 * @returns 滚动口列表，可能为空。
 */
export function conversationRoots(
  doc: Document | undefined = globalThis.document as Document | undefined,
): Element[] {
  if (doc === undefined || typeof doc.querySelectorAll !== 'function') return []
  const scrolls = [...doc.querySelectorAll(SCROLL_SELECTOR)]
  const scoped = scrolls.filter(
    (element) => typeof element.closest === 'function' && element.closest(MAIN_SLOT_SELECTOR) !== null,
  )
  if (scoped.length > 0) return scoped
  return scrolls.length === 1 ? scrolls : []
}

/**
 * 标题所属会话的 id（没有会话根时为空串，仍可参与 key）。
 * @param header - 标题元素。
 * @returns 会话标记的值。
 */
export function sessionIdOf(header: Element): string {
  if (typeof header.closest !== 'function') return ''
  const session = header.closest(SESSION_SELECTOR)
  return session?.getAttribute('data-conversation-session') ?? ''
}
