/**
 * 把工作区浏览器的视图状态钉在「最近更新」这一种排序上。
 *
 * 工作区浏览器把「分组 / 排序 / 归档筛选」放在一个 root 级视图 store 里，组件只读它的
 * `orderBy`。这个 store 的写集里只有 `setOrderBy`，而「手动」是通过 `setOrderBy('manual')`
 * 或任一次拖动写序进入的。因此订阅这个实例并在发现 `orderBy !== 'updated'` 时写回
 * `'updated'`，就能覆盖三条入口（菜单选择、拖动落点、从别处写入的持久化状态）。
 *
 * 写回 `'updated'` 会同时清空 `sessionOrderByAccount`（store 自己的语义），被拖动出来的
 * 手动顺序因此不会残留。
 */

/** 本插件关心的工作区视图状态字段。 */
export interface WorkspaceViewSnapshot {
  /** 当前排序方式；工作区浏览器初始化为 `'updated'`。 */
  orderBy?: 'manual' | 'updated'
}

/**
 * 工作区视图 store 实例的最小面。
 *
 * 实例由 `@deepseek-ai/dsh-client-store` 的 `defineStore` 产出：`getSnapshot` / `subscribe`
 * 是快照面，`actions` 是已经绑定好 draft 的写集。
 */
export interface WorkspaceViewInstance {
  getSnapshot(): WorkspaceViewSnapshot | undefined
  subscribe(listener: () => void): () => void
  actions: {
    setOrderBy(mode: 'updated', initialOrders: Record<string, readonly string[]>): void
  }
}

/**
 * 强制实例保持在「最近更新」排序，并跟随之后的变化。
 * @param instance - 工作区浏览器的视图 store 实例。
 * @returns 取消订阅的清理函数。
 */
export function enforceRecency(instance: WorkspaceViewInstance): () => void {
  const enforce = (): void => {
    const state = instance.getSnapshot()
    if (state?.orderBy === 'updated') return
    instance.actions.setOrderBy('updated', {})
  }
  enforce()
  return instance.subscribe(enforce)
}
