/**
 * 上游锚点：会话面板的滚动口，以及「展开的活动行 → 它的展开内容」这一层结构。
 *
 * 0.3 起会话面板把「后台任务」「子智能体」等都改成 `sessionPanelActivities` 活动，用同一套活动行
 * 渲染（`@deepseek-ai/dsh-client-ui-session-panel`）。本插件不再复用任何人家的行组件，只认这些
 * `data-*` 标记，不碰 CSS Module 的哈希类名：
 *
 * | 锚点 | 元素 | 用途 |
 * | --- | --- | --- |
 * | `[data-session-panel]` | `<aside>` 会话面板 | 整块面板唯一的滚动口（`overflow-y: auto`）；只改它的 `scrollTop` |
 * | `[data-session-panel-activities]` | 一项活动的分栏根（值是活动 id） | 只为读懂结构：本插件自己的活动与上游活动各有一份 |
 * | `[data-activity-row]` | 一行的行身（值是活动项 id） | `data-expanded="true"` 表示这一行展开着 |
 * | `li` | 行身与展开内容的外框 | 从行身走到展开内容要经过它 |
 * | `[data-activity-content]` | 展开的内容块（`li` 的直接子元素） | 命令输出就在里面：要钉住位置的就是它 |
 *
 * 两个容易踩空的结构事实：
 *
 * 1. `data-expanded` 只挂在可展开（`action.kind === 'expand'`）的行上，取不到就是「这一行不可展开」。
 *    所以判「哪一行展开着」看行身，不看按钮的 `aria-expanded`——分区折叠、分组折叠都带
 *    `aria-expanded`，只看它会撞车。
 * 2. 锚点不限定活动：哪个活动（后台任务、前台任务、上游的子智能体）的行展开着，这里就认哪一个，
 *    于是输出锚定对每个分栏都成立。
 */

/** 会话面板根（`data-session-panel` 的取值是 `docked` / `overlay`，选择器不带值）。 */
export const PANEL_SELECTOR = '[data-session-panel]'

/** 行身上携带活动项 id 的属性。 */
const ROW_ID_ATTRIBUTE = 'data-activity-row'

/** 一行活动项的行身。 */
export const ROW_LINE_SELECTOR = `[${ROW_ID_ATTRIBUTE}]`

/** 行身上标记「是否展开」的属性；可展开的行才有。 */
export const EXPANDED_ATTRIBUTE = 'data-expanded'

/** 行身与展开内容的外框。 */
export const ITEM_SELECTOR = 'li'

/** 展开的内容块：命令输出在这个块里面。 */
export const CONTENT_SELECTOR = '[data-activity-content]'

/**
 * 本插件读到的那部分元素。
 *
 * 写成最小接口而不是直接用 `Element`：测试替身只需实现这几项，也不必为了量一个坐标引入 DOM 实现。
 */
export interface AnchorElement {
  getAttribute(name: string): string | null
  closest?(selector: string): AnchorElement | null
  querySelector?(selector: string): AnchorElement | null
  querySelectorAll?(selector: string): ArrayLike<AnchorElement>
  getBoundingClientRect(): { readonly top: number; readonly bottom: number }
  /** 滚动口：可视高度。 */
  clientHeight?: number
  /** 滚动口：内容高度。 */
  scrollHeight?: number
  /** 滚动口：当前滚动位置（可写）。 */
  scrollTop?: number
}

/** 查询入口：生产环境是 `document`，测试里是替身。 */
export interface AnchorQuery {
  querySelector(selector: string): AnchorElement | null | undefined
}

/** 一次锚定的结果：滚动口、展开内容块，以及它属于哪一条展开的行。 */
export interface OutputAnchor {
  /** 会话面板：滚动口。 */
  readonly panel: AnchorElement
  /** 展开的内容块：要钉住位置的就是它。 */
  readonly content: AnchorElement
  /**
   * 这一行在它所属活动里的 id（`data-activity-row` 的值）。
   *
   * 行从「进行中」组搬到「已结束」组时，节点会整体重建，但这份 id 不变；换一条行展开时它会变。
   * 用它区分「同一行换了位置」（要补偿）与「换了一行」（重新取基线、不补偿）。
   */
  readonly identity: string
}

/**
 * 找当前展开的那条活动行的内容块。
 * @param query - 查询入口（`document` 或测试替身）。
 * @returns 面板、内容块与身份；没有展开的行、或面板不可见时为 `undefined`。
 */
export function expandedOutputOf(query: AnchorQuery): OutputAnchor | undefined {
  const panel = query.querySelector(PANEL_SELECTOR)
  if (panel === null || panel === undefined) return undefined
  if ((panel.clientHeight ?? 0) <= 0) return undefined
  // 所有活动的行身都在面板里：后台任务、前台任务各一份，别处展开的行同样被认出来。
  const rows = panel.querySelectorAll?.(ROW_LINE_SELECTOR)
  if (rows === undefined) return undefined
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (row.getAttribute(EXPANDED_ATTRIBUTE) !== 'true') continue
    const item = row.closest?.(ITEM_SELECTOR)
    // 展开的内容块与行身是兄弟：行身所在的 HoverCard 之外、同一个 li 之下。
    const content = item?.querySelector?.(CONTENT_SELECTOR)
    if (content === null || content === undefined) continue
    return { panel, content, identity: row.getAttribute(ROW_ID_ATTRIBUTE) ?? '' }
  }
  return undefined
}

/**
 * 一条 mutation 记录是否落在某条展开内容块内部。
 *
 * 运行中的任务在流式出输出时，内容块内部每帧都在追加文本；那些变化不改变内容块的位置，
 * 不必为它们量几何。
 * @param record - 一条 mutation 记录。
 * @returns 是否落在内容块内部（认不出目标时按「不在」处理，宁可多量一次）。
 */
export function insideContent(record: { readonly target: unknown }): boolean {
  const target = record.target as {
    closest?: (selector: string) => unknown
  } | null | undefined
  if (target === null || target === undefined || typeof target.closest !== 'function') return false
  return target.closest(CONTENT_SELECTOR) !== null
}
