/**
 * 浏览器半部：注册词条、样式表与 `shell.overlay` 里的 root 权限卡片。
 *
 * 卡片组件自己轮询宿主 `/root-password-api/pending`；只有 owner 会话能看到提示，
 * 非 owner（例如 LiveShare 查看者）收到的 403 会让卡片保持空。
 */
import type { Context } from '@deepseek-ai/cordis'
// 仅类型：加载 `shell.overlay` 槽位、slots / locale 服务的模块声明，不产生运行时导入。
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { en, NS, zh } from './locale.ts'
import { PromptCard } from './PromptCard.tsx'
import { installStyleTag } from './style.ts'

/** 客户端插件 id（与客户端 bundle 名、locale 注册项一致）。 */
export const name = 'dsh-root-password'

/** 需要槽位与词条服务；任一缺席就不激活。 */
export const inject = ['slots', 'locale']

/**
 * 安装字典、样式与浮层卡片。
 * @param ctx - 浏览器 Context。
 */
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.locale.register(NS, 'zh', zh), `${name}: zh dictionary`)
  ctx.effect(() => ctx.locale.register(NS, 'en', en), `${name}: en dictionary`)
  ctx.effect(installStyleTag, `${name}: card styles`)
  ctx.effect(
    () => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'root-password.card',
      order: 80,
      locale: NS,
    }, PromptCard)),
    `${name}: prompt card`,
  )
}
