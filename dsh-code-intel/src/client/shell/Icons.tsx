/** 页头、菜单与面板使用的轻量内联图标（不依赖 DSH 内部组件）。 */
import type { ReactNode } from 'react'

function Icon({ children }: { readonly children: ReactNode }): ReactNode {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

/** 文件/代码图标。 */
export function FileCodeIcon(): ReactNode {
  return (
    <Icon>
      <path d="M3.5 1.75h5.25l3 3v9.5h-8.25z" />
      <path d="M8.75 1.75v3h3" />
      <path d="M6.2 8 5 9.25 6.2 10.5M9.8 8 11 9.25 9.8 10.5" />
    </Icon>
  )
}

/** 转到定义图标。 */
export function DefinitionIcon(): ReactNode {
  return (
    <Icon>
      <path d="M2.5 4.25h5.5M6 2l2.5 2.25L6 6.5" />
      <path d="M9.25 2.25v11.5h3.75" />
    </Icon>
  )
}

/** 查找引用图标。 */
export function ReferencesIcon(): ReactNode {
  return (
    <Icon>
      <path d="M5.5 3.5h8M5.5 8h8M5.5 12.5h8" />
      <circle cx="2.5" cy="3.5" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="2.5" cy="8" r="0.9" fill="currentColor" stroke="none" />
      <circle cx="2.5" cy="12.5" r="0.9" fill="currentColor" stroke="none" />
    </Icon>
  )
}

/** 更多操作图标。 */
export function MoreIcon(): ReactNode {
  return (
    <Icon>
      <circle cx="3.25" cy="8" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="12.75" cy="8" r="1.15" fill="currentColor" stroke="none" />
    </Icon>
  )
}

/** 重新加载 / 重试图标。 */
export function RefreshIcon(): ReactNode {
  return (
    <Icon>
      <path d="M13 8a5 5 0 1 1-1.65-3.72" />
      <path d="M13 2.5V5h-2.5" />
    </Icon>
  )
}

/** 关闭图标。 */
export function CloseIcon(): ReactNode {
  return (
    <Icon>
      <path d="M4 4l8 8M12 4l-8 8" />
    </Icon>
  )
}
