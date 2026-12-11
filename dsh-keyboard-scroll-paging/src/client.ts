/**
 * 浏览器入口：消息滚动口的 PageUp/PageDown 翻页补偿。
 *
 * 只接管裸 PageUp / PageDown / Space：按可见消息带翻页，真焦点落在左栏或右栏自己的滚动口里时
 * 整次让位给原生；焦点在右栏页面自身（pane 容器 / 页签 / 页面空白）时翻该页的内容。
 * 不注册固定行、不读快捷键目录，也不消费任何组合键。
 *
 * 机制与边界见 docs/dsh-keyboard-scroll-paging.md。
 */
import { installChatPaging } from './chat-paging.ts'
import { name } from './runtime.ts'
import type { Context } from '@deepseek-ai/cordis'

export { name }

/** 客户端插件主体：装翻页补偿。 */
export function apply(ctx: Context): void {
  installChatPaging(ctx)
}
