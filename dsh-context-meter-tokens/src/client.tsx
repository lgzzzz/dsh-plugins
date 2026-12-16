/**
 * 浏览器半部：在输入框下方的 `conversation.composer.dock` 槽里渲染带 Token 读数的
 * 上下文占用控件，并用插件样式隐藏上游 `ContextMeter`。
 *
 * 不修改 DSH 安装产物、不写备份文件；槽撤下或插件卸载时同时撤销注册与样式，上游读数
 * 立即恢复。样式只在槽声明期间安装，且其隐藏规则要求本插件根节点已经出现在 dock 里。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { installStyleTag } from './style-tag.ts'
import type { StyleDocumentLike } from './style-tag.ts'
import { ContextMeter } from './context-meter.tsx'
import { DOCK_ID, DOCK_ORDER, DOCK_SLOT, LOCALE_NS } from './registration.ts'
import { CSS } from './styles.ts'

export const name = 'dsh-context-meter-tokens'

/** 需要的客户端服务：槽位注册表。 */
export const inject = ['slots']

/**
 * 注册 dock 条目与插件样式。
 *
 * @param ctx - 浏览器半部的 Client Context。
 */
export function apply(ctx: Context): void {
  const slots = ctx.get('slots')
  if (slots === undefined) return
  slots.inject(DOCK_SLOT, () => {
    const disposeStyle = typeof document === 'undefined'
      ? () => {}
      : installStyleTag(document as unknown as StyleDocumentLike, name, CSS)
    const disposeEntry = slots.register({
      name: DOCK_SLOT,
      id: DOCK_ID,
      order: DOCK_ORDER,
      locale: LOCALE_NS,
    }, ContextMeter)
    return () => {
      disposeEntry()
      disposeStyle()
    }
  })
}
