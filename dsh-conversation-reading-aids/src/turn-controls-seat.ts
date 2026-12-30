/**
 * 输入栏槽位宿主：注册进 InputBar 的 `conversation.input.left` 槽位（.tools 内、权限 / 计划之后
 * 与模型之前；order -10 在预设芯片之前）。
 *
 * 只渲染一个 `display: contents` 的稳定宿主 span；按钮本体仍归 `turn-controls.ts` 管。
 * 桌面与横屏 / 平板粗指针档不会往宿主里挂节点，宿主本身零布局，不改变上游工具行。
 */
import { createElement } from 'react'
import type { ReactElement } from 'react'
import { CONTROLS_SEAT_ATTRIBUTE } from './rail.ts'

const SEAT_STYLE = { display: 'contents' } as const

/** 宿主组件：不渲染按钮，只提供手机竖屏挂载点。 */
export function TurnControlsSeat(): ReactElement {
  return createElement('span', {
    [CONTROLS_SEAT_ATTRIBUTE]: '',
    style: SEAT_STYLE,
  })
}
