/**
 * 浏览器半部：把四个目录流位置钉到应用内浏览对话框。
 *
 * 上游 `directory-picker` 行在 0.2.3-alpha.4 起只做自适应：它按宿主事实（loopback、SSH、
 * 显示会话、chooser 二进制）选后端，没有配置项；浏览 surface 已被它占用，所以换后端只能
 * 停掉整行。本包因此自己占用 ui-workspace 声明的四个目录流位置（hero 空白页面板、左栏浏览
 * 区、每个 `workspace.picker` 实例，以及 Edit workspace 对话框的 **Add folder**），把 owner
 * 会话直接交给常驻的 `directory.browser.web` 工厂 —— 该工厂由 web-app 的
 * `ui-directory-picker-browse` 行无条件注册，与自适应行无关。
 *
 * 空位置是入口的开关：四处都有人时，三处「添加工作区…」与 Edit workspace 对话框的
 * **Add folder** 都会打开应用内对话框；工厂缺席（上游改了工厂名）时渲染 null，入口按未占用
 * 处理而隐藏，不会留下死按钮。
 * @module dsh-directory-picker-browse/client
 */

import type { ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
// 类型导入：既加载上游包的模块增强 —— `ctx.slots`、目录流位置的声明与
// `directory.browser.web` 工厂的输入契约，也取四个目录流位置的联合类型。
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { DirectoryFlowSlotName } from '@deepseek-ai/dsh-client-ui-workspace/client'
import type {} from '@deepseek-ai/dsh-client-ui-directory-picker-browse/client'
import type { PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'

/** Cordis 插件名；与包名、patch id / name 一致。 */
export const name = 'dsh-directory-picker-browse'

/** 只依赖槽位注册表：四个位置与工厂都由上游声明，晚到由 `slots.inject` 等。 */
export const inject = ['slots']

/**
 * 上游 ui-workspace 的四个目录流位置：hero 空白页面板、左栏浏览区、每个 `workspace.picker`
 * 实例，以及 Edit workspace 对话框（**Add folder**）打开的目录流。四者的 owner 契约相同
 * （都是 `DirectoryFlowOwnerProps`），所以同一个占位组件注册进四处；顺序与上游声明无关。
 */
export const DIRECTORY_FLOW_HOLES = [
  'conversation.hero.workspace.directoryFlow',
  'sidebar.workspaces.directoryFlow',
  'workspace.picker.directoryFlow',
  'workspace.dialogs.directoryFlow',
] as const satisfies readonly DirectoryFlowSlotName[]

/** 占位组件接受的 owner 会话与框架渲染座位。 */
type DirectoryFlowProps = PropsRuntime<DirectoryFlowSlotName> & PropsRenderFactories

/**
 * 占位组件：把 owner 会话原样交给浏览工厂。
 * @param props - owner 的 open / busy / 结果回调与 `renderFactorySlot`。
 * @returns 应用内浏览对话框的一次实例；工厂缺席时为 null。
 */
function BrowseFlow({
  open,
  busy,
  onPicked,
  onCancel,
  onError,
  renderFactorySlot,
}: DirectoryFlowProps): ReactNode {
  return renderFactorySlot(
    'directory.browser.web',
    { open, busy, onPicked, onCancel, onError },
    { fallback: null },
  )
}

/**
 * 在每个位置声明出现时把浏览占位注册进去；位置撤回或本插件卸载时注册随之撤销。
 * @param ctx - 浏览器半部的 Client Context（`slots` 已在 inject 里声明）。
 */
export function apply(ctx: Context): void {
  const slots = ctx.slots
  if (slots === undefined) return
  for (const hole of DIRECTORY_FLOW_HOLES) {
    slots.inject(hole, () => slots.register({ name: hole }, BrowseFlow))
  }
}
