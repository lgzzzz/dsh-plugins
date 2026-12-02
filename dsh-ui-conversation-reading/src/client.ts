/**
 * 浏览器半部：只挂一条样式表（`css-reading.ts`）。
 *
 * 四条规则都是纯呈现调整：轮次导航轨道常显、过程组展开体平铺、提问卡片整条标题栏可点、
 * 编辑 / 写入 / apply_patch 工具行的体量后缀隐藏。没有服务依赖与运行时状态。
 */
import type { Context } from '@deepseek-ai/cordis'
import { installStyleTag } from 'dsh-dom-anchor-utils/style.ts'
import type { StyleDocumentLike } from 'dsh-dom-anchor-utils/style.ts'
import { CSS } from './css-reading.ts'
import { name } from './runtime.ts'

export { name }

/** 客户端插件主体：装上样式表，卸载时移除。 */
export function apply(ctx?: Context): void {
  if (typeof document === 'undefined') return
  const doc = document as unknown as StyleDocumentLike
  if (typeof ctx?.effect === 'function') ctx.effect(() => installStyleTag(doc, name, CSS))
  else installStyleTag(doc, name, CSS)
}
