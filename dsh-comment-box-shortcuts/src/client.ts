/**
 * 浏览器入口：行内评论框键盘约定。
 *
 * Enter 与「添加到输入框」等价、Shift+Enter 换行、Esc 取消；输入法组合中与空文本放行。
 * 机制与边界见 docs/dsh-comment-box-shortcuts.md。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installCommentKeys } from './comment-keys.ts'
import { name } from './runtime.ts'

export { name }

/** 默认告警：统一加插件前缀。 */
function warn(message: string): void {
  console.warn(`[${name}] ${message}`)
}

export function apply(ctx?: Context): void {
  if (typeof document === 'undefined') return
  const doc = document as unknown as Parameters<typeof installCommentKeys>[0]
  if (typeof ctx?.effect === 'function') ctx.effect(() => installCommentKeys(doc, { warn }))
  else installCommentKeys(doc, { warn })
}
