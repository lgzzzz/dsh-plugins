/**
 * DeepSeek API 卡片的隐藏标记。
 *
 * 上游在每张提供方卡片里渲染 `settings.models.provider-card` 子槽；本组件只在卡片确实是
 * DeepSeek API（owner props 的 `provider.provider` 为 `deepseek-official`）时渲染一个
 * `hidden` 的零尺寸标记元素，不渲染任何可见内容。`src/styles.ts` 的唯一一条规则用
 * `li:has(> [data-slot=…][data-plugin=本插件] > [标记])` 把整行隐掉：
 *
 *   - 不删 React 管理的 DOM，上游之后怎么重渲染都不必管；
 *   - 标记没有落上时（注册键对不上、provider 改名），页面与没有本插件时完全一致。
 */
import type { ReactNode } from 'react'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// 空类型导入(不引入名字)：加载 settings-models 对子槽的 SlotMap 声明（kind / scope / owner props）。
import type {} from '@deepseek-ai/dsh-client-ui-settings-models/client'
import { DEEPSEEK_API_PROVIDER, MARKER_ATTRIBUTE } from './registration.ts'

/** 子槽递进来的 owner props：`provider` 是这一张卡片对应的目录行。 */
export type DeepSeekApiRowMarkerProps = PropsRuntime<'settings.models.provider-card'>

/**
 * 给 DeepSeek API 的那张卡片打标记。
 * @param props - 子槽 owner props；只读 `provider.provider`。
 * @returns DeepSeek API 卡片里一个不可见的标记元素；其它提供方渲染为空。
 */
export function DeepSeekApiRowMarker({ provider }: DeepSeekApiRowMarkerProps): ReactNode {
  if (provider.provider !== DEEPSEEK_API_PROVIDER) return null
  return <span hidden aria-hidden="true" {...{ [MARKER_ATTRIBUTE]: '' }} />
}
