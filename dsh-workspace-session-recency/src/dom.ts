/**
 * 页面上挡住两条「进入手动排序」的入口，并把「手动」选项从视图选项菜单里拿掉。
 *
 * 工作区浏览器是一个整体组件，没有可供插件插入的排序入口子槽，因此这里只能碰它渲染出来的
 * 两处 DOM：
 *
 *   - 会话行（`[data-row-key^="session:"]`）原生 `draggable`，拖动落点会写手动顺序；
 *     在 document 捕获阶段取消 `dragstart`，拖动不会开始，落点也不会出现。代价是会话行原本
 *     「拖到别处即复制会话 ID」的拖动也一并失效。
 *   - 视图选项菜单里的「手动」是硬编码的菜单项，没有 id 可锚定；按当前语言的
 *     `orderBy.manual` 文案在 `[role="menu"]` 里认出它，隐藏并吞掉点击。同一张菜单里必须
 *     同时出现 `orderBy.updated` 文案，避免误伤其它菜单里同名的项。隐藏时一并置
 *     `disabled`：上游菜单的方向键遍历只看 `button:not(:disabled)`，只设 `display: none`
 *     会让焦点停在看不见的那一项上。
 *
 * 文案在每次扫描/点击时按当前语言解析；语言切换、字典注册或重新打开菜单都会重新判定。
 * 上游改了 `orderBy.manual` 的翻译值不影响识别；只有 locale 键或命名空间改名、或菜单项文案
 * 不再等于 `t()` 的结果时才退化为「能看见手动项」，此时 `enforce.ts` 的 store 兜底仍会把
 * 排序拉回最近更新。
 */

/** 被隐藏的「手动」菜单项上留下的标记属性。 */
export const MANUAL_HIDDEN_ATTRIBUTE = 'data-dsh-workspace-recency-manual'

/** 会话行的 data 锚点。 */
export const SESSION_ROW_SELECTOR = '[data-row-key^="session:"]'

const MENU_SELECTOR = '[role="menu"]'
const MENU_ITEM_SELECTOR = 'button[role="menuitem"]'

/** 「手动」「最近更新」两种排序项的当前语言文案。 */
export interface OrderLabels {
  manual: string
  updated: string
}

/** 一段可翻译文案的读取函数。 */
export type Translate = (key: 'orderBy.manual' | 'orderBy.updated') => string

/**
 * 读取两种排序项在当前语言下的文案。
 * @param t - 工作区 locale 命名空间的翻译函数。
 * @returns 菜单项的文案对。
 */
export function readOrderLabels(t: Translate): OrderLabels {
  return { manual: t('orderBy.manual'), updated: t('orderBy.updated') }
}

/** 去掉图标等元素后剩下的可见文本。 */
function itemText(element: Element): string {
  return (element.textContent ?? '').trim()
}

/** 文案是否可以安全用于匹配（空文案与两项同名都会误伤）。 */
export function labelsUsable(labels: OrderLabels): boolean {
  return labels.manual !== '' && labels.manual !== labels.updated
}

/**
 * 隐藏一张视图选项菜单里的「手动」项，并恢复已经不再匹配的旧隐藏项。
 * @param menu - `role="menu"` 的菜单根。
 * @param labels - 当前语言下两项的文案。
 */
export function syncManualOption(menu: Element, labels: OrderLabels): void {
  if (!labelsUsable(labels)) return
  const items = [...menu.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR)]
  if (!items.some(item => itemText(item) === labels.updated)) return
  for (const item of items) {
    const manual = itemText(item) === labels.manual
    if (manual) {
      item.style.display = 'none'
      item.setAttribute('disabled', '')
      item.setAttribute(MANUAL_HIDDEN_ATTRIBUTE, '')
      item.setAttribute('aria-hidden', 'true')
    } else if (item.hasAttribute(MANUAL_HIDDEN_ATTRIBUTE)) {
      item.style.removeProperty('display')
      item.removeAttribute('disabled')
      item.removeAttribute(MANUAL_HIDDEN_ATTRIBUTE)
      item.removeAttribute('aria-hidden')
    }
  }
}

/**
 * 对文档里所有打开的菜单执行一次同步。
 * @param doc - 页面文档。
 * @param labels - 当前语言下两项的文案。
 */
export function syncMenus(doc: Document, labels: OrderLabels): void {
  if (!labelsUsable(labels)) return
  for (const menu of doc.querySelectorAll<HTMLElement>(MENU_SELECTOR)) syncManualOption(menu, labels)
}

/** 插件卸载时把隐藏项还原，避免菜单少一项。 */
export function releaseMenus(doc: Document): void {
  for (const item of doc.querySelectorAll<HTMLElement>(`[${MANUAL_HIDDEN_ATTRIBUTE}]`)) {
    item.style.removeProperty('display')
    item.removeAttribute('disabled')
    item.removeAttribute(MANUAL_HIDDEN_ATTRIBUTE)
    item.removeAttribute('aria-hidden')
  }
}

/** 事件目标是不是会话行（含行内子元素）。 */
export function isSessionRowTarget(target: Element | null): boolean {
  return target !== null && target.closest(SESSION_ROW_SELECTOR) !== null
}

/**
 * 点击目标是不是视图选项菜单里的「手动」项。
 * @param target - 事件目标。
 * @param labels - 当前语言下两项的文案。
 * @returns 是否为需要吞掉的「手动」点击。
 */
export function isManualOptionClick(target: Element | null, labels: OrderLabels): boolean {
  if (!labelsUsable(labels) || target === null) return false
  const item = target.closest(MENU_ITEM_SELECTOR)
  if (item === null || itemText(item) !== labels.manual) return false
  const menu = item.closest(MENU_SELECTOR)
  if (menu === null) return false
  return [...menu.querySelectorAll(MENU_ITEM_SELECTOR)].some(button => itemText(button) === labels.updated)
}

/**
 * 装上拖动/菜单两道页面守卫，并跟随 DOM 与语言变化重新扫描。
 * @param doc - 页面文档。
 * @param readLabels - 按当前语言解析两项文案的读取函数。
 * @returns `dispose` 卸载守卫并还原菜单，`rescan` 立即按当前文案重扫（语言切换时用）。
 */
export function installDomGuards(
  doc: Document,
  readLabels: () => OrderLabels,
): { dispose: () => void; rescan: () => void } {
  let scheduled = false
  let disposed = false

  const scan = (): void => {
    scheduled = false
    if (disposed) return
    syncMenus(doc, readLabels())
  }

  const schedule = (): void => {
    if (scheduled || disposed) return
    scheduled = true
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(scan)
    else queueMicrotask(scan)
  }

  const onDragStart = (event: DragEvent): void => {
    const target = event.target
    if (!(target instanceof Element) || !isSessionRowTarget(target)) return
    // 取消原生拖动：行内之外的落点不会出现，浏览器也不会走拖拽排序的收尾写入。
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  const onClick = (event: MouseEvent): void => {
    const target = event.target
    if (!(target instanceof Element)) return
    if (!isManualOptionClick(target, readLabels())) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  scan()
  const observer = new MutationObserver(schedule)
  observer.observe(doc.body, { childList: true, subtree: true, characterData: true })
  doc.addEventListener('dragstart', onDragStart, true)
  doc.addEventListener('click', onClick, true)

  return {
    rescan: scan,
    dispose: () => {
      disposed = true
      observer.disconnect()
      doc.removeEventListener('dragstart', onDragStart, true)
      doc.removeEventListener('click', onClick, true)
      releaseMenus(doc)
    },
  }
}
