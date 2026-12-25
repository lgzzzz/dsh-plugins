/**
 * 浏览器半部：装上「泳道标签居中」这一条样式。
 *
 * 只装样式，不注册槽位、不订阅状态、不碰 DOM：插件卸载时随 `ctx.effect` 一起摘掉，
 * 标签立刻回到上游的右对齐。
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
