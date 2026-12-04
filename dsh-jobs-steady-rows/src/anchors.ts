/**
 * 上游锚点：会话面板的滚动口、「后台任务」分区里那条「展开的行 → 命令输出块」结构。
 *
 * 全部取自上游构建产物里的稳定 `data-*` 标记与 `aria-expanded`，不碰 CSS Module 的哈希类名。
 *
 * | 锚点 | 元素 | 用途 |
 * | --- | --- | --- |
 * | `[data-session-panel]` | `<aside>` 会话面板 | 整块面板唯一的滚动口（`overflow-y: auto`）；只改它的 `scrollTop` |
 * | `[data-jobs-section]` | 任务列表的 `<ul>`（后台任务、前台任务各一个） | 只在任务列表里找展开行，别的分区的 `aria-expanded` 不算；**两个列表都要扫** |
 * | `[data-job-row]` | 一行的行身 | 展开按钮的行内锚点：只有行里的按钮才是任务行的开关 |
 * | `button[aria-expanded]` | 行里的展开按钮 | 它带 `aria-expanded="true"` 时这一行是展开的 |
 * | `[data-terminal]` | 详情里的终端卡片 | 命令输出块：要钉住位置的就是它 |
 *
 * 一个容易踩空的结构事实：分区里还有别的 `aria-expanded`——「已结束 N」分组开关、两个折叠
 * 控件都带。所以认展开行不能只看 `aria-expanded`，必须同时落在 `[data-job-row]` 里。
 */

/** 会话面板根（`data-session-panel` 的取值是 `docked` / `overlay`，选择器不带值）。 */
export const PANEL_SELECTOR = '[data-session-panel]'

/** 「后台任务」分区的列表根。 */
export const SECTION_SELECTOR = '[data-jobs-section]'

/** 一行任务的行身。 */
export const ROW_LINE_SELECTOR = '[data-job-row]'

/** 行里的展开按钮。 */
export const TOGGLE_SELECTOR = 'button[aria-expanded]'

/** 行与详情的外框。 */
export const ITEM_SELECTOR = 'li'

/** 命令输出的终端卡片。 */
export const TERMINAL_SELECTOR = '[data-terminal]'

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

/** 一次锚定的结果：滚动口、输出块，以及它属于哪一条展开的行。 */
export interface OutputAnchor {
  /** 会话面板：滚动口。 */
  readonly panel: AnchorElement
  /** 命令输出块：要钉住位置的就是它。 */
  readonly terminal: AnchorElement
  /**
   * 展开按钮的 `aria-label`（含命令文本）。
   *
   * 行从运行中组搬到已结束组时，节点会整体重建，但这份文案不变；换成另一条行展开时它会变。
   * 用它区分「同一行换了位置」（要补偿）与「换了一行」（重新取基线、不补偿）。
   */
  readonly identity: string
}

/**
 * 找当前展开的那条任务行的输出块。
 * @param query - 查询入口（`document` 或测试替身）。
 * @returns 面板、输出块与身份文案；没有展开的输出、或面板不可见时为 `undefined`。
 */
export function expandedOutputOf(query: AnchorQuery): OutputAnchor | undefined {
  const panel = query.querySelector(PANEL_SELECTOR)
  if (panel === null || panel === undefined) return undefined
  if ((panel.clientHeight ?? 0) <= 0) return undefined
  // 「后台任务」与「前台任务」各有一个列表，两边都可能有展开着的输出。
  const lists = panel.querySelectorAll?.(SECTION_SELECTOR)
  if (lists === undefined) return undefined
  for (let listIndex = 0; listIndex < lists.length; listIndex += 1) {
    const toggles = lists[listIndex].querySelectorAll?.(TOGGLE_SELECTOR)
    if (toggles === undefined) continue
    for (let index = 0; index < toggles.length; index += 1) {
      const toggle = toggles[index]
      if (toggle.getAttribute('aria-expanded') !== 'true') continue
      if (toggle.closest?.(ROW_LINE_SELECTOR) == null) continue
      const item = toggle.closest?.(ITEM_SELECTOR)
      const terminal = item?.querySelector?.(TERMINAL_SELECTOR)
      if (terminal === null || terminal === undefined) continue
      return { panel, terminal, identity: toggle.getAttribute('aria-label') ?? '' }
    }
  }
  return undefined
}

/**
 * 一条 mutation 记录是否落在某条输出块内部。
 *
 * 运行中的任务在流式出输出时，终端卡片内部每帧都在追加文本；那些变化不改变输出块的位置，
 * 不必为它们量几何。
 * @param record - 一条 mutation 记录。
 * @returns 是否落在输出块内部（认不出目标时按「不在」处理，宁可多量一次）。
 */
export function insideTerminal(record: { readonly target: unknown }): boolean {
  const target = record.target as {
    closest?: (selector: string) => unknown
  } | null | undefined
  if (target === null || target === undefined || typeof target.closest !== 'function') return false
  return target.closest(TERMINAL_SELECTOR) !== null
}
