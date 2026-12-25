/**
 * 侧栏入口图标：右侧一条上游服务端竖条，左侧一进一出两个箭头，
 * 表示请求转发与响应回流。描边与填充都用 `currentColor`，随侧栏按钮的选中态变色。
 */

/** 槽位 `sidebar.panellist` 交给图标组件的属性。 */
export interface PanelIconProps {
  /** 槽位分配的方形边长（像素）。 */
  size: number
  /** 是否为主栏当前选中项；图标本身不区分。 */
  active: boolean
}

/**
 * 渲染侧栏图标。
 * @param props - 边长与选中态。
 * @returns 图标元素。
 */
export function PanelIcon({ size }: PanelIconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 36 36" aria-hidden="true">
      <rect x="26.5" y="6.5" width="5" height="23" rx="2.5" fill="currentColor" />
      <g fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 13.5h18.5" />
        <path d="M20.5 10.5l3 3-3 3" />
        <path d="M23.5 22.5H5" />
        <path d="M8 19.5l-3 3 3 3" />
      </g>
    </svg>
  )
}
