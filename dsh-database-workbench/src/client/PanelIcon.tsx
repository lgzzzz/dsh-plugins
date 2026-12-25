/** 侧栏入口图标：数据库圆柱 + 连接线。 */

import React from 'react'

/** 侧栏图标组件（插槽 props：size / active）。 */
export function PanelIcon(props: { size?: number; active?: boolean }): React.ReactElement {
  const size = typeof props.size === 'number' && props.size > 0 ? props.size : 20
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ opacity: props.active === true ? 1 : 0.72 }}
    >
      <ellipse cx="10" cy="6" rx="6" ry="2.6" />
      <path d="M4 6v10c0 1.4 2.7 2.6 6 2.6s6-1.2 6-2.6V6" />
      <path d="M4 11c0 1.4 2.7 2.6 6 2.6s6-1.2 6-2.6" />
      <path d="M16 8.5h3.5M17.5 8.5v3" />
      <circle cx="20" cy="14" r="1.6" />
      <path d="M18.4 14h-1.9" />
    </svg>
  )
}
