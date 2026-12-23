/**
 * 浏览器入口：固定键组 + 免聚焦桥接组。
 *
 * 两组必须同时安装：桥接用自己的 fixed-input 观察者消费按键，再用已注册的固定目录行判断
 * 「这一按归谁」；固定行负责把这些行注册进官方快捷键服务。
 *
 *   - **固定键组**(`fixed-keys.ts` / `shortcuts.ts`)：七条快捷键注册成官方快捷键服务的只读
 *     固定行，命中后调用官方命令注册表；面板全屏与关闭当前页面在 Web 上另走一层免聚焦回退。
 *   - **免聚焦桥接组**：连按两下 `Esc` 停止、审批面板 `Enter` / `Esc`、提问卡片 `Esc`、
 *     计划评审卡片 `Enter` 同意执行、全屏右栏 `Esc` 关栏、`⌘⌥J` 聚焦输入框、`⌘⌥K` 聚焦右边栏、
 *     `⌘⌥/` 聚焦输入框并切换语音输入、`⌘⌥←/→` 切换右栏页面、`⌘↑/↓` 与 `⌘⌥↑/↓` 导航会话、
 *     `⌘\` 分屏。全屏关栏桥最先安装：它用 `stopImmediatePropagation()` 收口这一按，必须排在
 *     本包其他 window 捕获钩子之前。
 *
 * 消息滚动口的 PageUp/PageDown 翻页补偿在 `dsh-keyboard-scroll-paging`；左栏开关的官方绑定清空
 * 在 `dsh-ui-layout-pins`。机制与边界见 docs/dsh-keyboard-bridge.md 下的分册。
 */
import { installApprovalBridge } from './approval-keys.ts'
import { installFixedKeyBridge } from './fixed-keys.ts'
import { installFocusComposerBridge } from './focus-composer.ts'
import { installFocusPageBridge } from './focus-page.ts'
import { installFullscreenDismissBridge } from './fullscreen-dismiss.ts'
import { installPageCycleBridge } from './page-cycle.ts'
import { installPaneSplitBridge } from './pane-split.ts'
import { installPlanReviewBridge } from './plan-review-keys.ts'
import { installQuestionBridge } from './question-keys.ts'
import { installSessionCycleBridge } from './session-cycle.ts'
import { installStopBridge } from './stop-sequence.ts'
import { installVoiceInputBridge } from './voice-input.ts'
import { name } from './runtime.ts'
import type { Context } from '@deepseek-ai/cordis'

export { name }

/** 固定输入由键盘服务提供；没有该服务就没有可桥接的内容。 */
export const inject = ['shortcuts']

/** 客户端插件主体：全屏关栏桥最先装，其余按固定行 → 桥接的顺序。 */
export function apply(ctx: Context): void {
  // 全屏关栏桥最先装：它在 window 捕获阶段用 stopImmediatePropagation() 收口这一按，必须排在
  // 本包其他捕获钩子之前；关栏后的宽限期也由它记时（见 fullscreen-dismiss.ts）。
  installFullscreenDismissBridge(ctx)
  // 免聚焦桥：它们各自消费自己的按键，固定键组只处理另外七条组合。
  installStopBridge(ctx)
  installApprovalBridge(ctx)
  installQuestionBridge(ctx)
  installPlanReviewBridge(ctx)
  installFocusComposerBridge(ctx)
  installVoiceInputBridge(ctx)
  installFocusPageBridge(ctx)
  installPageCycleBridge(ctx)
  installSessionCycleBridge(ctx)
  installPaneSplitBridge(ctx)
  installFixedKeyBridge(ctx)
}
