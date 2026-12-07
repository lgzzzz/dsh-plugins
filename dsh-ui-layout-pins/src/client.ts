/**
 * 浏览器半部：布局固定的样式表与四条运行时行为。
 *
 *   - **样式**（`css-layout.ts`）：左右栏 / 正文 / 文件列表宽度不可拖，会话面板常开、固定宽高、
 *     停靠探针与层级，宽窗口下左栏收起按钮隐藏（窄窗口保留，用于收起展开的左栏）；
 *   - **面板常开**（`pin.ts`）：启动期补写 pinned 偏好，主对话达到最大宽度时对历史上关掉的面板
 *     补点一次开关；
 *   - **左栏宽窗口常开、窄窗口可开关**（`sidebar.ts`）：包住布局的 `toggleSidebar`，
 *     宽窗口展开态的手动收起一律不生效，窄窗口（<1024）两个方向都放行；
 *   - **左栏快捷键解绑**（`remove-sidebar-toggle.ts`）：把上游 `sidebar.left.toggle` 的官方绑定清空；
 *   - **文件列表宽度固定**（`tree-fixed.ts`）：「本地变更」「变更请求」左侧文件列表 280px、隐藏分隔条。
 *
 * 样式先挂：探针被样式固定为 1px 之后，`pin.ts` 里的一次点击才会按停靠处理。没有 `ctx` 时样式
 * 仍然挂载；`ctx.effect` 缺席时监听与守卫不随卸载移除（与拆分前一致）。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installStyleTag } from 'dsh-dom-anchor-utils/style.ts'
import type { StyleDocumentLike } from 'dsh-dom-anchor-utils/style.ts'
import { CSS } from './css-layout.ts'
import { keepSessionPanelOpen } from './pin.ts'
import { installLeftSidebarPin } from './sidebar.ts'
import { removeLeftSidebarShortcut } from './remove-sidebar-toggle.ts'
import { installFixedTreeWidth } from './tree-fixed.ts'
import { name } from './runtime.ts'

export { name }

/** 客户端插件主体：样式先装，随后依次挂上四条运行时行为。 */
export function apply(ctx?: Context): void {
  installStyles(ctx)
  installPanelPin(ctx)
  installLeftSidebarGuard(ctx)
  installSidebarShortcutRemoval(ctx)
  installTreeWidth(ctx)
}

/** 装样式表；带 `ctx.effect` 时随卸载移除。 */
function installStyles(ctx?: Context): void {
  if (typeof document === 'undefined') return
  const doc = document as unknown as StyleDocumentLike
  if (typeof ctx?.effect === 'function') ctx.effect(() => installStyleTag(doc, name, CSS))
  else installStyleTag(doc, name, CSS)
}

/** 会话面板常开的启动期兜底。 */
function installPanelPin(ctx?: Context): void {
  if (typeof window === 'undefined') return
  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => keepSessionPanelOpen(window))
    return
  }
  keepSessionPanelOpen(window)
}

/** 左栏手动收起守卫；没有可用上下文时跳过（样式里的按钮隐藏仍然生效）。 */
function installLeftSidebarGuard(ctx?: Context): void {
  if (typeof window === 'undefined' || ctx === undefined) return
  installLeftSidebarPin(ctx, window.document)
}

/** 清掉上游左栏开关的官方绑定。 */
function installSidebarShortcutRemoval(ctx?: Context): void {
  if (ctx === undefined) return
  ctx.inject(['shortcuts'], (scope) => {
    scope.effect(
      () => removeLeftSidebarShortcut(scope.shortcuts),
      `${name}: left sidebar shortcut removed`,
    )
  })
}

/** 固定「本地变更」「变更请求」文件列表宽度。 */
function installTreeWidth(ctx?: Context): void {
  if (typeof document === 'undefined') return
  const doc = document as unknown as Parameters<typeof installFixedTreeWidth>[0]
  if (typeof ctx?.effect === 'function') ctx.effect(() => installFixedTreeWidth(doc))
  else installFixedTreeWidth(doc)
}
