/**
 * 浏览器半部：在轨迹视图下隐藏底部输入框。
 *
 * 只装一条样式，不注册槽位、不订阅状态、不碰 DOM：
 *
 *   - 选择器只认 `conversation.view` 槽里轨迹视图的 list 行根锚点（`data-slot-item` +
 *     `data-plugin="@deepseek-ai/dsh-client-ui-trajectory"`）——轨迹页活跃时它才存在，切回
 *     对话或别的视图时整条规则不命中，输入框与间距跟装前一样；
 *   - 隐藏的只是座位（`display: none`，不卸载），草稿、附件、队列状态都留在会话输入状态里，
 *     切回对话时原文照旧；
 *   - 归零 `--dsh-composer-height`，让轨迹视图按该变量让出的下沿空白一起收回。
 *
 * 机制、边界与上游契约见 docs/dsh-hide-trajectory-composer.md。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installStyleTag } from 'dsh-dom-anchor-utils/style.ts'
import type { StyleDocumentLike } from 'dsh-dom-anchor-utils/style.ts'
import { CSS } from './css.ts'
import { name } from './runtime.ts'

export { name }

/**
 * 客户端插件主体：装样式；插件卸载时随 `ctx.effect` 一起摘掉。
 * @param ctx - 浏览器半部的根上下文（测试替身可省略）。
 */
export function apply(ctx?: Context): void {
  if (typeof document === 'undefined') return
  const doc = document as unknown as StyleDocumentLike
  if (typeof ctx?.effect === 'function') ctx.effect(() => installStyleTag(doc, name, CSS))
  else installStyleTag(doc, name, CSS)
}
