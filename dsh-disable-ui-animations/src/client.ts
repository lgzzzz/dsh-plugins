/**
 * 浏览器半部：关掉能用 CSS 关的过渡，再包一层 `Element.prototype.animate` 压掉左栏行排序动画。
 *
 *   - `css-motion.ts`：开关左右栏不做轨道动画，右栏打开 / 关闭不做滑入滑出；
 *   - `motion.ts`：左栏 `AnimatedRows` 的行位移 / 退场动画立即结束，`onfinish` 清理照常执行。
 *
 * 只改动画，不改最终布局与位置。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installStyleTag } from 'dsh-dom-anchor-utils/style.ts'
import type { StyleDocumentLike } from 'dsh-dom-anchor-utils/style.ts'
import { CSS } from './css-motion.ts'
import { installSidebarReorderMotionOff } from './motion.ts'
import type { AnimatePrototype } from './motion.ts'
import { name } from './runtime.ts'

export { name }

/** 客户端插件主体：先装样式，再包原型方法。 */
export function apply(ctx?: Context): void {
  if (typeof document !== 'undefined') {
    const doc = document as unknown as StyleDocumentLike
    if (typeof ctx?.effect === 'function') ctx.effect(() => installStyleTag(doc, name, CSS))
    else installStyleTag(doc, name, CSS)
  }
  installRowMotionOff(ctx)
}

/** 包装 `Element.prototype.animate`；没有 `window` 或原型上没有 `animate` 时跳过。 */
function installRowMotionOff(ctx?: Context): void {
  if (typeof window === 'undefined') return
  const prototype = window.Element?.prototype as unknown as AnimatePrototype | undefined
  if (prototype === undefined || typeof prototype.animate !== 'function') return
  if (typeof ctx?.effect === 'function') ctx.effect(() => installSidebarReorderMotionOff(prototype))
  else installSidebarReorderMotionOff(prototype)
}
