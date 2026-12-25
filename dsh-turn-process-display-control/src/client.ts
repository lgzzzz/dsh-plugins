/**
 * 浏览器入口：轮次过程控制（锁定 + 折叠 + 平铺）。
 *
 * - 锁定器（`pin.ts`）：把已结束轮次的中间过程锁定为展开，新消息到达或回答结束后不再自动
 *   折叠该轮；卸载后上游自动折叠立即恢复。
 * - `⌘⌥.` / `Ctrl+Alt+.` 折叠桥（`collapse-steps.ts`）：收当前会话已展开的工作步骤，把仍在
 *   平铺的过程组封口成历史轮次的组头形态，并按阅读线补偿滚动。同一份实现另以客户端服务
 *   `turnProcessDisplayControl` 暴露给其它插件。
 * - 平铺样式（`flatten.ts`）：取消过程组展开体的内层限高滚动口。
 * - 流式组头静态标题（`group-title.ts` + `collapse-seal.ts`）：组仍流式封口时用已结束步骤的
 *   静态摘要替代动态标题；等 locale 与 uiConversation 就绪后注入 provider，卸载时清空。
 *
 * 所有副作用（服务、样式、观察器、固定行与按键监听）都挂在插件 fiber 上，随卸载一并清理。
 */
import { installCollapseSeal, setGroupTitleProvider } from './collapse-seal.ts'
import { installCollapseStepsBridge } from './collapse-steps.ts'
import { installFlattenStyle } from './flatten.ts'
import { installPin } from './pin.ts'
import { name } from './runtime.ts'
import { installSettingsLockUi } from './settings-lock-ui.ts'
import { TurnProcessCollapseService } from './service.ts'
import { createGroupTitleProvider } from './group-title.ts'
import type { ChatTranslate, UiConversationLike } from './group-title.ts'
import type { StyleDocumentLike } from 'dsh-dom-anchor-utils/style.ts'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'

export { name }

export function apply(ctx: Context): void {
  // 服务先挂出来：其它插件（手机端轮次按钮）按名字取用，行为与固定键共用同一份实现。
  new TurnProcessCollapseService(ctx)
  installCollapseSeal(ctx)
  installCollapseStepsBridge(ctx)
  ctx.effect(() => {
    const controller = installPin()
    return () => controller.dispose()
  }, `${name}: turn process lock`)
  ctx.effect(
    () => installFlattenStyle(typeof document === 'undefined' ? undefined : document as unknown as StyleDocumentLike),
    `${name}: flatten style`,
  )
  ctx.effect(() => installSettingsLockUi(), `${name}: settings lock ui`)
  ctx.inject(['locale', 'uiConversation'], (scope) => {
    scope.effect(() => {
      const locale = scope.get('locale') as { bind(ns: string): ChatTranslate }
      const uiConversation = scope.get('uiConversation') as unknown as UiConversationLike
      const provider = createGroupTitleProvider(uiConversation, locale.bind('chat'))
      setGroupTitleProvider(provider)
      return () => setGroupTitleProvider(null)
    }, `${name}: group static titles`)
  })
}
