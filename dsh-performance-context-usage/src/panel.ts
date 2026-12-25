/**
 * 点开的上下文明细面板：标题保留百分比，右侧是精确的 `~已用 / 总量`，
 * 下方是分段条与系统提示词 / 工具定义 / 对话消息三行。
 *
 * 用 `React.createElement` 写成纯函数组件（没有 JSX），便于测试直接 import 做服务端渲染；
 * 视觉与结构与上游 `ContextMeter` 的面板一致，类名全部带插件前缀。
 */
import * as React from 'react'
import { breakdownParts, formatTokens } from './logic.ts'
import type { ContextBreakdownProjection, Translate } from './logic.ts'
import { CLASS } from './styles.ts'

/** 明细三行：投影字段、字典键与色块类名。 */
const ROWS = [
  { key: 'system', field: 'systemTokens', label: 'context.system', color: CLASS.colorSystem },
  { key: 'tools', field: 'toolsTokens', label: 'context.tools', color: CLASS.colorTools },
  { key: 'messages', field: 'messageTokens', label: 'context.messages', color: CLASS.colorMessages },
] as const

/** 面板组件的 props。 */
export interface ContextMeterPanelProps {
  /** 已用百分比（0–100，已封顶）。 */
  readonly percent: number
  /** 已用 Token 的格式化文本。 */
  readonly usedText: string
  /** 窗口容量的格式化文本。 */
  readonly windowText: string
  /** 标题里百分比之前的本地化文字。 */
  readonly headBefore: string
  /** 标题里百分比之后的本地化文字。 */
  readonly headAfter: string
  /** 明细投影；缺席时只显示进度条与标题。 */
  readonly breakdown: ContextBreakdownProjection | undefined
  /** 会话命名空间翻译函数。 */
  readonly t: Translate
  /** 面板元素的 ref（供外部点击判定）。 */
  readonly panelRef: React.Ref<HTMLDivElement>
  /** 面板锚定的 CSS anchor-name。 */
  readonly anchorName: string
}

/**
 * 渲染明细面板。
 *
 * @param props - 面板数据与样式引用。
 * @returns 面板元素。
 */
export function ContextMeterPanel(props: ContextMeterPanelProps): React.ReactElement {
  const { percent, usedText, windowText, headBefore, headAfter, breakdown, t, panelRef, anchorName } = props
  const segments = breakdownParts(percent, breakdown).map((part) => ({
    key: part.key,
    width: part.width,
    color: part.key === 'total'
      ? undefined
      : part.key === 'system'
        ? CLASS.colorSystem
        : part.key === 'tools'
          ? CLASS.colorTools
          : CLASS.colorMessages,
  }))

  return React.createElement(
    'div',
    {
      ref: panelRef,
      className: CLASS.panel,
      style: { positionAnchor: anchorName },
      role: 'dialog',
      'aria-label': t('context.used'),
    },
    React.createElement(
      'div',
      { className: CLASS.header },
      React.createElement('span', { className: CLASS.headline }, headBefore),
      React.createElement('span', { className: CLASS.percent }, `${percent}%`),
      React.createElement('span', { className: CLASS.headline }, headAfter),
      React.createElement('span', { className: CLASS.figures }, `~${usedText} / ${windowText}`),
    ),
    React.createElement(
      'div',
      { className: CLASS.bar },
      segments.map(segment => React.createElement('div', {
        key: segment.key,
        className: segment.color === undefined ? CLASS.segment : `${CLASS.segment} ${segment.color}`,
        style: { width: `${segment.width}%` },
      })),
    ),
    breakdown === undefined
      ? null
      : React.createElement(
        'dl',
        { className: CLASS.rows },
        ROWS.map(row => React.createElement(
          'div',
          { key: row.key, className: CLASS.row },
          React.createElement(
            'dt',
            null,
            React.createElement('span', { className: `${CLASS.swatch} ${row.color}`, 'aria-hidden': true }),
            t(row.label),
          ),
          React.createElement('dd', null, `~${formatTokens(breakdown[row.field], t)}`),
        )),
      ),
  )
}
