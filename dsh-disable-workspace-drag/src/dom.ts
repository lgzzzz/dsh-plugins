/**
 * 页面层：取消工作区行的原生拖动，左侧栏的工作区列表因此不能被拖动改序。
 *
 * 工作区浏览器把每个工作区的分组行渲染成原生 `draggable`。拖动开始时行组件把源工作区
 * 记进组件状态，落点再调用 `workspaces.insertBefore(源, 锚点)` 写进宿主持久化顺序。
 * 这里在 document 捕获阶段取消 `[data-row-key^="workspace:"]` 的 `dragstart`：拖动根本
 * 不会开始，插入线、落点与最终写入都不会发生。
 *
 * 只认分组行：会话行与空白「新会话」占位行的拖动各有用途（复制 / 打开），与工作区顺序
 * 无关，一律不碰。工作区行本身没有别的拖动手势，取消拖动不会关掉点击、展开或行内菜单。
 */

/** 工作区分组行的 data 锚点。 */
export const WORKSPACE_ROW_SELECTOR = '[data-row-key^="workspace:"]'

/**
 * 事件目标是不是工作区分组行（含行内子元素）。
 * @param target - 事件目标。
 * @returns 目标是否落在工作区行内。
 */
export function isWorkspaceRowTarget(target: Element | null): boolean {
  return target !== null && target.closest(WORKSPACE_ROW_SELECTOR) !== null
}

/**
 * 装上拖动取消守卫。
 * @param doc - 页面文档。
 * @returns `dispose` 卸载守卫并移除监听。
 */
export function installWorkspaceDragGuard(doc: Document): { dispose: () => void } {
  const onDragStart = (event: DragEvent): void => {
    const target = event.target
    if (!(target instanceof Element) || !isWorkspaceRowTarget(target)) return
    // 取消原生拖动：行组件不会进入拖动状态，落点排序与 insertBefore 写入都不会发生。
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  doc.addEventListener('dragstart', onDragStart, true)

  return {
    dispose: () => {
      doc.removeEventListener('dragstart', onDragStart, true)
    },
  }
}
