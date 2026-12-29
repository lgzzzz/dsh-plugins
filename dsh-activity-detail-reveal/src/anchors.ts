/**
 * 上游锚点：会话面板的滚动口，以及「活动行 → 展开按钮 → 输出详情」这层结构。
 *
 * 全部取自上游构建产物里的稳定 `data-*` 标记，不碰 CSS Module 的哈希类名（类名每次构建都变，
 * 而 `data-*` 是上游自己写死、插件也照用的契约，见 docs/dsh-css-architecture/01-mechanisms-and-
 * registration.md）。各选择器对应哪个元素、用途是什么，见下方常量。
 *
 * 几个容易踩空的结构事实：
 *
 * 1. 活动行外面还套着 HoverCard 的 `<span>`（悬停卡片的锚点容器），所以详情**不是**活动行的
 *    `nextElementSibling`；详情是 `<li>` 的一个直接子元素，旁边那个 `<span>` 才是行。
 * 2. 详情在展开后才渲染（上游 `isExpand && expanded`），点开之后要等它挂载，见 `reveal.ts`
 *    的等待循环。
 * 3. 展开项的下一条任务行是 `li` 的下一个兄弟元素；它必须自己含有一行活动（`data-activity-row`）。
 *    找不到这样的兄弟时就**没有目标块**，不能拿别的块或空白来充当。
 *
 * 另外：仅运行中的任务行才有停止按钮，它的 `aria-label` 也随状态变化；这里一律用
 * `aria-expanded` 认展开状态，不读文案、不读类名。
 */

/**
 * 会话面板根（`data-session-panel` 的取值是 `docked` / `overlay`，选择器不带值）：整块面板唯一的
 * 滚动口（`overflow-y: auto`），只改它的 `scrollTop`。
 */
export const PANEL_SELECTOR = '[data-session-panel]'

/** 一行活动（含开合按钮的那个 `div`）。 */
export const JOB_ROW_SELECTOR = '[data-activity-row]'

/** 行里的开合按钮：只有它带 `aria-expanded`。 */
export const ROW_TOGGLE_SELECTOR = 'button[aria-expanded]'

/** 展开后的内容容器：`<li>` 的直接子元素，只在展开时挂载。 */
export const DETAIL_SELECTOR = '[data-activity-content]'

/** 任务行的 `<li>`：行与详情的外框，用来确认详情挂在行所在的那一条下面。 */
export const JOB_ITEM_SELECTOR = 'li'

/** 一次展开的定位结果：滚动口、被点的那条任务行、详情，以及紧邻的下一条任务行（如有）。 */
export interface JobTargets {
  /** 会话面板：滚动口。 */
  readonly panel: HTMLElement
  /** 任务行：被点的那条行（详情就在它所在的 `<li>` 里）。 */
  readonly row: HTMLElement
  /** 命令输出详情：要整块滚进可视区的目标。 */
  readonly detail: HTMLElement
  /** 展开项的外框 `<li>`：相邻任务行按它的兄弟关系找。 */
  readonly item: HTMLElement
  /** 下一条任务行所在的块；没有下一条任务行时为 `null`，此时不设目标块。 */
  readonly nextRow: HTMLElement | null
}

/**
 * 从点击目标往上找会话面板。
 * @param target - 点击目标（或任意后代元素）。
 * @returns 面板根元素；不在会话面板里时 `null`。
 */
export function sessionPanelOf(target: Element): HTMLElement | null {
  return target.closest(PANEL_SELECTOR) as HTMLElement | null
}

/**
 * 从点击目标往上找任务行。
 * @param target - 点击目标（或任意后代元素）。
 * @returns 任务行元素；不在任务行里时 `null`。
 */
export function jobRowOf(target: Element): Element | null {
  return target.closest(JOB_ROW_SELECTOR)
}

/**
 * 从点击目标往上找**这一行的**展开按钮。
 *
 * 行里还有停止按钮（运行中才有）与右侧的箭头；只有展开按钮本身（或它的图标）算命中，点停止
 * 不触发滚动，也不改变展开状态。
 * @param target - 点击目标（或任意后代元素）。
 * @returns 展开按钮；点击的不是这一行的展开按钮时 `null`。
 */
export function rowToggleOf(target: Element): Element | null {
  const row = jobRowOf(target)
  if (row === null) return null
  const toggle = target.closest(ROW_TOGGLE_SELECTOR)
  return toggle !== null && toggle.parentElement === row ? toggle : null
}

/**
 * 读一行的展开状态。
 * @param row - 活动行元素。
 * @returns 行里的开合按钮标着 `aria-expanded="true"` 时为 `true`。
 */
export function isRowExpanded(row: Element): boolean {
  return row.querySelector(ROW_TOGGLE_SELECTOR)?.getAttribute('aria-expanded') === 'true'
}

/**
 * 找展开项下面紧接着的那一条任务行块。
 *
 * 只看 `li` 的相邻兄弟，并确认兄弟里确实有一行活动（`[data-activity-row]`）；相邻的是别的东西
 * （或者根本没有兄弟）就返回 `null`，不拿空白或别的块充当目标。
 * @param item - 展开项的 `<li>`。
 * @returns 下一条任务行块；没有时 `null`。
 */
export function nextActivityRowOf(item: Element): HTMLElement | null {
  const next = item.nextElementSibling
  if (next === null) return null
  if (next.matches(JOB_ROW_SELECTOR)) return next as HTMLElement
  return next.querySelector(JOB_ROW_SELECTOR) === null ? null : next as HTMLElement
}

/**
 * 定位一次展开：认出详情是否已经挂载，并带出滚动口、活动行与详情容器。
 *
 * 详情容器按结构判定：`[data-activity-content]` 必须是这一行所在 `<li>` 的直接子元素。行外那层
 * HoverCard 的 `<span>`、详情内部的包裹都不影响定位，别的 `<li>` 里的详情也不会被误认。
 * @param row - 活动行元素。
 * @param panel - 会话面板根元素。
 * @returns 面板、行、详情与相邻任务行；详情还没挂载、或结构对不上时 `null`。
 */
export function jobTargetsOf(row: Element, panel: Element): JobTargets | null {
  if (panel.contains(row) !== true) return null
  const item = row.closest(JOB_ITEM_SELECTOR)
  if (item === null || item.parentElement === null) return null
  const detail = item.querySelector(DETAIL_SELECTOR)
  // 详情不是这个 <li> 的直接子元素时（例如别处的同名容器），不认。
  if (detail === null || detail.parentElement !== item) return null
  return {
    panel: panel as HTMLElement,
    row: row as HTMLElement,
    detail: detail as HTMLElement,
    item: item as HTMLElement,
    nextRow: nextActivityRowOf(item),
  }
}
