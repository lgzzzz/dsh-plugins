/**
 * 浏览器半部：把「设置 → 模型」页里的 DeepSeek API 提供方卡片整行隐掉，DeepSeek 账号与
 * 其它提供方照常显示。
 *
 * 只用最弱的一层：在提供方卡片内部渲染一个不可见的标记元素（`src/guard.tsx`），再由一张
 * 自己挂的样式表（`src/styles.ts`）按标记隐藏整行。不碰上游数据、不删 React 管理的 DOM、
 * 不改 provider 路由：DeepSeek API 仍可用（已保存的模型选择、网页搜索的 API Key 计费都
 * 不受影响），只是这个页面不再给出它的卡片，因此也不能再从该卡片配置或清除它的 API Key。
 *
 * 注册键的含义见 `src/registration.ts`。
 */
import type { Context } from '@deepseek-ai/cordis'
// 空类型导入(不引入名字)：加载 cordis 对 `slots` 服务的声明。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { DeepSeekApiRowMarker } from './guard.tsx'
import { registrationOptions, SLOT } from './registration.ts'
import { ensureStyles } from './styles.ts'

export const name = 'dsh-models-page-hide-deepseek-api'

/** 需要的客户端服务：提供方卡片子槽。 */
export const inject = ['slots']

/**
 * 挂样式与标记组件。
 * @param ctx - 浏览器半部的 Client Context。
 */
export function apply(ctx: Context): void {
  if (typeof document !== 'undefined') ensureStyles(document)
  ctx.slots.inject(SLOT, () => ctx.slots.register(registrationOptions(), DeepSeekApiRowMarker))
}
