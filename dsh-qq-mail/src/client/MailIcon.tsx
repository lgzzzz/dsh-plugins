/**
 * 侧栏入口图标：一个信封，描边用 `currentColor`，随侧栏按钮的选中态变色。
 */

/** 槽位 `sidebar.panellist` 交给图标组件的属性。 */
export interface MailIconProps {
  /** 槽位分配的方形边长（像素）。 */
  size?: number
  /** 该面板是否为主栏当前选中项。 */
  active?: boolean
}

/**
 * 渲染侧栏信封图标。
 * @param props - 边长与选中态。
 * @returns 图标元素。
 */
export function MailIcon({ size = 20, active = false }: MailIconProps) {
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
      style={{ opacity: active ? 1 : 0.72 }}
    >
      <rect x="3" y="5" width="18" height="14" rx="2.2" />
      <path d="M3.8 7.2L12 13l8.2-5.8" />
    </svg>
  )
}
