/**
 * 浏览器半部：关掉改动卡片的 500ms 悬停浮层。
 *
 * 单文件卡片的汇总形制由宿主半部（`index.ts`）在启动期给上游产物打补丁，不经过这里。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installHoverGate } from './hover-gate.ts'
import { name } from './runtime.ts'

export { name }

export function apply(ctx?: Context): void {
  if (typeof document === 'undefined') return
  const doc = document as unknown as Parameters<typeof installHoverGate>[0]
  if (typeof ctx?.effect === 'function') ctx.effect(() => installHoverGate(doc))
  else installHoverGate(doc)
}
