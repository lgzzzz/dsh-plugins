/**
 * 浏览器半部：把「当前会话高亮」的样式表装进页面。
 *
 * 全部行为都在 `css-highlight.ts` 的样式里：左栏会话行（分组视图 / 单列表视图）与搜索视图
 * 的结果行，命中当前会话时只把底色换成品牌色与左栏底色的实色混合——不画左缘色条、不改字重。
 * 没有 DOM 观察、没有定时器，也没有对上游组件的改写——选中态本来就由上游输出在行元素上，
 * 样式随选中态自动跟随。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installStyleTag } from 'dsh-dom-anchor-utils/style.ts'
import type { StyleDocumentLike } from 'dsh-dom-anchor-utils/style.ts'
import { CSS } from './css-highlight.ts'
import { name } from './runtime.ts'

export { name }

/** 客户端插件主体：装上样式表，卸载时交给 `ctx.effect` 移除。 */
export function apply(ctx?: Context): void {
  if (typeof document === 'undefined') return
  const doc = document as unknown as StyleDocumentLike
  if (typeof ctx?.effect === 'function') ctx.effect(() => installStyleTag(doc, name, CSS))
  else installStyleTag(doc, name, CSS)
}
