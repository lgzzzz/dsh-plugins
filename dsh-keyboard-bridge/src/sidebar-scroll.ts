/**
 * 会话导航切换后的可视反馈：把左侧栏的「工作区 / 会话」区块送回侧栏顶部。
 *
 * 两条会话导航键（`primary+↑/↓` 与 `primary+alt+↑/↓`）只换主视图的会话，**不动工作区
 * 顺序**——排序仍归宿主与 `dsh-workspace-activity-sort` 的上浮口径。切换后把被导航压住、
 * 或滚到半路的列表送回顶部，眼睛才能落到刚切到的会话上。所以本文件只认「怎么滚」，不认
 * 「谁该上浮」。
 *
 * 展开态侧栏有**两级滚动容器**，滚动位置由它们分摊：外层 viewport（`[data-sidebar-scrollport]`）
 * 先把导航滚走，外层到底之后内层区块（`[data-sidebar-list-area]`）才滚自己的行；反向滚动时
 * 内层先回顶，外层再回来。所以「把工作区顶到侧栏顶部」要同时动两级：内层归零，外层滚到自己的
 * 尽头（导航被它带走，工作区区块占满整条视口）。只归零内层时外层还停在半路，区块并不在顶部。
 *
 * 这条规则**无条件**：哪怕侧栏原本停在最上面、导航还露着，也把它滚走——与
 * `dsh-workspace-activity-sort` 的上浮口径一致（那边三个锚点写进 `css-contract.json`）：
 * 目标位置始终是「工作区区块贴在侧栏顶部」。
 *
 * DOM 面只有两个上游锚点，都是 TSX 里的 `data-*`（不是 CSS Modules 生成的类名）：
 *
 *   - `[data-sidebar-scrollport]`：侧栏自己的 viewport（`SidebarRoot` 的 `scrollArea`）；
 *   - `[data-sidebar-list-area]`：`WorkspaceBrowser` 的 `listArea`，展开态唯一可见的滚动条。
 *
 * 单列表视图（`groupBy: 'flat'`）、搜索结果替换列表、侧栏收起成 rail 时区块里没有工作区分组行，
 * 工作区顺序本来就不可见，此时不动滚动位置。两个锚点都可能被上游改名，改名后本文件退化成
 * no-op（不报错、不误滚），`css-contract.json` 的 `sidebar-scrollport` / `sidebar-list-area`
 * 让退化提前变成一次显式失败。
 */

/** 侧栏区块自己的滚动容器（`listArea`）。 */
export const SECTION_SCROLLER_SELECTOR = '[data-sidebar-list-area]'

/** 侧栏外层滚动容器（`scrollArea`，展开态才有）。 */
export const SIDEBAR_SCROLLPORT_SELECTOR = '[data-sidebar-scrollport]'

/** 侧栏行的通用标记；只有工作区浏览器发布它（轨迹视图、会话流、搜索框都不带）。 */
const ROW_SELECTOR = '[data-row-key]'

/** 工作区分组行的 `data-row-key` 前缀。 */
const WORKSPACE_ROW_PREFIX = 'workspace:'

/**
 * 区块里是否画着工作区分组行，也就是「分组视图」此刻是否在显示。
 *
 * 按行的身份键前缀判断（与 `session-cycle.ts` 的候选口径同源）：单列表视图里只有会话行，
 * 搜索过滤时列表区换成搜索结果，收起成 rail 时整块不渲染 —— 三种情况都返回 false。
 * @param area - 侧栏区块的滚动容器。
 */
function showsWorkspaces(area: Element): boolean {
  for (const row of area.querySelectorAll(ROW_SELECTOR)) {
    const key = row.getAttribute('data-row-key')
    if (key !== null && key.startsWith(WORKSPACE_ROW_PREFIX)) return true
  }
  return false
}

/**
 * 把侧栏「工作区 / 会话」区块顶到侧栏顶部：内层归零，外层推到尽头。
 *
 * 侧栏没渲染、区块里没有工作区分组行、或两级都已在目标位置时什么都不做。
 * @param doc - 页面文档；非浏览器环境（含测试）里可以缺席。
 * @returns 是否真的写入了 `scrollTop`（任一级）。
 */
export function scrollWorkspaceSectionToTop(doc: Document | undefined): boolean {
  const area = doc?.querySelector<HTMLElement>(SECTION_SCROLLER_SELECTOR) ?? undefined
  if (area === undefined) return false
  if (!showsWorkspaces(area)) return false
  // 两级都要处理：`||` 短路会在内层写成功后跳过外层。
  const areaReset = resetScroll(area)
  const seated = seatSection(doc?.querySelector<HTMLElement>(SIDEBAR_SCROLLPORT_SELECTOR) ?? undefined)
  return areaReset || seated
}

/**
 * 把一个滚动容器归零；本来就在最上面时不写。
 * @param element - 滚动容器；侧栏没渲染时缺席。
 * @returns 是否真的写入了 `scrollTop`。
 */
function resetScroll(element: HTMLElement | undefined): boolean {
  if (element === undefined || element.scrollTop === 0) return false
  element.scrollTop = 0
  return true
}

/**
 * 把工作区区块顶到侧栏顶部：外层 viewport 滚到自己的尽头。
 *
 * 尽头即「导航已滚走」的终点；写它比写 0 更接近用户想要的画面——区块从侧栏第一行开始，
 * 而不是被导航压在下面。侧栏本来停在最上面时也照写（无条件顶到顶部）。
 * @param viewport - 侧栏外层滚动容器；收起成 rail 或尚未渲染时缺席。
 * @returns 是否真的写入了 `scrollTop`。
 */
function seatSection(viewport: HTMLElement | undefined): boolean {
  if (viewport === undefined) return false
  const end = viewport.scrollHeight - viewport.clientHeight
  if (end <= 0 || viewport.scrollTop >= end) return false
  viewport.scrollTop = end
  return true
}
