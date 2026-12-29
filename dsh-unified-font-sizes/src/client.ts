/**
 * 浏览器半部：字号统一的样式表，加上「本地变更 / 变更请求」两页的 14px 覆盖，
 * 以及把设置页「字号大小」行的箭头按钮禁用（宿主半部把字号固定回 14）。
 *
 * 两条样式来源：
 *   - `css-typography.ts`：右栏、对话流、侧栏与面板里的字号规则，覆盖范围见该文件头；
 *   - `font-14.ts`：forge 的「本地变更」「变更请求」根与整棵子树（`[data-forge-changes]` /
 *     `[data-forge-panel]`），带自己的生效标记。
 *
 * 只改字号；布局宽度、显示与否与动画分别属于 `dsh-lock-layout` / `dsh-conversation-reading-aids` /
 * `dsh-disable-ui-animations`。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installStyleTag } from 'dsh-dom-anchor-utils/style.ts'
import type { StyleDocumentLike } from 'dsh-dom-anchor-utils/style.ts'
import { CSS } from './css-typography.ts'
import { installFont14 } from './font-14.ts'
import { installSettingsLockUi } from './settings-lock-ui.ts'
import { name } from './runtime.ts'

export { name }

/** 客户端插件主体：两条样式表都挂上，卸载时各自移除。 */
export function apply(ctx?: Context): void {
  if (typeof document === 'undefined') return
  const doc = document as unknown as StyleDocumentLike
  effectOrRun(ctx, () => installStyleTag(doc, name, CSS))
  effectOrRun(ctx, () => installFont14(document as unknown as Parameters<typeof installFont14>[0]))
  effectOrRun(ctx, () => installSettingsLockUi())
}

/**
 * 有 `ctx.effect` 时交给它清理，否则直接执行（样式在页面存活期间一直有效）。
 * @param ctx - 可选的 cordis 上下文。
 * @param install - 安装函数，返回卸载函数。
 */
function effectOrRun(ctx: Context | undefined, install: () => () => void): void {
  if (typeof ctx?.effect === 'function') ctx.effect(install)
  else install()
}
