/**
 * 浏览器半部：让左侧栏的工作区行拖不动。
 *
 * 只有页面层一件事：在 document 捕获阶段取消工作区行的 `dragstart`。工作区浏览器没有
 * 可插入的排序入口子槽，也没有「工作区排序」的公开开关，因此这里只碰它渲染出来的分组行
 * （`data-row-key` 以 `workspace:` 开头）。拖动被整体取消，原本的拖动改序手势因此不存在；
 * 点击展开、行内按钮、右键菜单、悬停卡片都不受影响。
 *
 * 守卫跟随插件生命周期：`ctx.effect` 在插件卸载时移除监听，重新加载时重新安装。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installWorkspaceDragGuard } from './dom.ts'

/** 插件标识（与包名一致）。 */
export const name = 'dsh-disable-workspace-drag'

/**
 * 安装工作区行拖动守卫。
 * @param ctx - 浏览器半部的 Client Context。
 */
export function apply(ctx: Context): void {
  if (typeof document === 'undefined') return
  ctx.effect(() => {
    const guard = installWorkspaceDragGuard(document)
    return () => {
      guard.dispose()
    }
  }, 'workspace-drag-off')
}
