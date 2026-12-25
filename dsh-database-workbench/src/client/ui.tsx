/** 面板共用的基础组件：按钮、输入框、对话框、提示条、图标。 */

import React from 'react'
import { ApiError } from './api.ts'

/** 图标名。 */
export type IconName =
  | 'chevron'
  | 'plus'
  | 'refresh'
  | 'close'
  | 'search'
  | 'play'
  | 'trash'
  | 'download'
  | 'upload'
  | 'copy'
  | 'database'
  | 'table'
  | 'key'
  | 'history'
  | 'check'
  | 'structure'

/** 图标路径。 */
const ICON_PATHS: Record<IconName, string> = {
  chevron: 'M9 6l6 6-6 6',
  plus: 'M12 5v14M5 12h14',
  refresh: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  close: 'M6 6l12 12M18 6L6 18',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  play: 'M7 5v14l12-7z',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
  download: 'M12 3v12M7 10l5 5 5-5M5 21h14',
  upload: 'M12 21V9M7 14l5-5 5 5M5 3h14',
  copy: 'M9 9h11v11H9zM4 15V4h11',
  database: 'M12 3c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6',
  table: 'M4 5h16v14H4zM4 10h16M10 5v14',
  key: 'M14 7a4 4 0 1 1-3.5 6L4 19.5V21H2v-3l7-7A4 4 0 0 1 14 7z',
  history: 'M3 12a9 9 0 1 0 3-6.7M3 4v5h5',
  check: 'M5 13l4 4L19 7',
  structure: 'M4 5h16M4 12h16M4 19h16M8 5v14M16 5v14',
}

/** 图标。 */
export function Icon(props: { name: IconName; size?: number; className?: string }): React.ReactElement {
  const size = props.size ?? 14
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={props.className}
    >
      <path d={ICON_PATHS[props.name]} />
    </svg>
  )
}

/** 按钮。 */
export function Button(props: {
  children?: React.ReactNode
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void
  variant?: 'default' | 'primary' | 'danger' | 'ghost'
  size?: 'default' | 'small'
  disabled?: boolean
  loading?: boolean
  title?: string
  type?: 'button' | 'submit'
  className?: string
  ariaLabel?: string
}): React.ReactElement {
  const classes = ['dbc-button']
  if (props.variant !== undefined && props.variant !== 'default') classes.push(`dbc-button--${props.variant}`)
  if (props.size === 'small') classes.push('dbc-button--small')
  if (props.className !== undefined) classes.push(props.className)
  return (
    <button
      type={props.type ?? 'button'}
      className={classes.join(' ')}
      onClick={props.onClick}
      disabled={props.disabled === true || props.loading === true}
      title={props.title}
      aria-label={props.ariaLabel ?? props.title}
    >
      {props.loading === true ? <span className="dbc-spinner" /> : null}
      {props.children}
    </button>
  )
}

/** 字段容器。 */
export function Field(props: {
  label: React.ReactNode
  /** 关联控件的 id；点击 label 时聚焦对应输入。 */
  htmlFor?: string
  hint?: React.ReactNode
  error?: string | null
  required?: boolean
  children: React.ReactNode
  span?: boolean
}): React.ReactElement {
  return (
    <div className={`dbc-field${props.span === true ? ' dbc-span-2' : ''}`}>
      <label className="dbc-field-label" htmlFor={props.htmlFor}>
        {props.label}
        {props.required === true ? <span className="dbc-badge dbc-badge--warn" style={{ marginLeft: 6 }}>*</span> : null}
      </label>
      {props.children}
      {props.hint === undefined ? null : <span className="dbc-field-hint">{props.hint}</span>}
      {props.error === undefined || props.error === null ? null : <span className="dbc-field-error">{props.error}</span>}
    </div>
  )
}

/** 文本输入。 */
export function Input(props: React.InputHTMLAttributes<HTMLInputElement>): React.ReactElement {
  return <input {...props} className={`dbc-input${props.className === undefined ? '' : ` ${props.className}`}`} />
}

/** 多行输入。 */
export function TextArea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement> & { mono?: boolean }): React.ReactElement {
  const { mono, ...rest } = props
  const classes = ['dbc-textarea']
  if (mono === true) classes.push('dbc-textarea--mono')
  if (rest.className !== undefined) classes.push(rest.className)
  return <textarea {...rest} className={classes.join(' ')} />
}

/** 下拉选择。 */
export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement> & {
  options: { value: string; label: string }[]
}): React.ReactElement {
  const { options, ...rest } = props
  return (
    <select {...rest} className={`dbc-select${rest.className === undefined ? '' : ` ${rest.className}`}`}>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  )
}

/** 状态点。 */
export function StatusDot(props: { state: 'idle' | 'connected' | 'failed' }): React.ReactElement {
  return <span className={`dbc-dot${props.state === 'connected' ? ' dbc-dot--connected' : props.state === 'failed' ? ' dbc-dot--failed' : ''}`} />
}

/** 徽标。 */
export function Badge(props: { children: React.ReactNode; tone?: 'default' | 'warn' | 'error' }): React.ReactElement {
  const classes = ['dbc-badge']
  if (props.tone === 'warn') classes.push('dbc-badge--warn')
  if (props.tone === 'error') classes.push('dbc-badge--error')
  return <span className={classes.join(' ')}>{props.children}</span>
}

/** 加载中。 */
export function Loading(props: { label: string }): React.ReactElement {
  return (
    <div className="dbc-loading" role="status">
      <span className="dbc-spinner" />
      <span>{props.label}</span>
    </div>
  )
}

/** 空态。 */
export function EmptyState(props: {
  title: string
  hint?: string
  action?: React.ReactNode
}): React.ReactElement {
  return (
    <div className="dbc-empty">
      <p className="dbc-empty-title">{props.title}</p>
      {props.hint === undefined ? null : <p className="dbc-hint">{props.hint}</p>}
      {props.action}
    </div>
  )
}

/** 错误文案：ApiError 带 hint 时拼在消息后面。 */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    return error.hint === undefined ? error.message : `${error.message} · ${error.hint}`
  }
  if (error instanceof Error) return error.message
  return String(error)
}

/** 错误横幅。 */
export function ErrorBanner(props: {
  error: unknown
  onRetry?: () => void
  retryLabel?: string
  tone?: 'error' | 'warn'
  children?: React.ReactNode
}): React.ReactElement {
  return (
    <div className={`dbc-banner${props.tone === 'warn' ? ' dbc-banner--warn' : ''}`} role="alert">
      <div className="dbc-banner-body">{props.children ?? errorText(props.error)}</div>
      {props.onRetry === undefined ? null : (
        <Button size="small" onClick={props.onRetry}>{props.retryLabel ?? 'Retry'}</Button>
      )}
    </div>
  )
}

/** 对话框 Portal 类型。 */
export type PortalComponent = React.ComponentType<{ children?: React.ReactNode }>

/** 对话框内可聚焦的元素（去掉禁用与不可见的）。 */
function focusableElements(root: HTMLElement): HTMLElement[] {
  const nodes = root.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )
  return [...nodes].filter(node => node.getClientRects().length > 0)
}

/** 对话框。 */
export function Modal(props: {
  title: React.ReactNode
  onClose: () => void
  children: React.ReactNode
  footer?: React.ReactNode
  wide?: boolean
  Portal?: PortalComponent | null
  closeLabel?: string
}): React.ReactElement {
  const ref = React.useRef<HTMLDivElement>(null)
  const titleId = React.useId()
  React.useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const root = ref.current
    const first = root === null ? undefined : focusableElements(root)[0]
    ;(first ?? root)?.focus()
    return () => {
      document.body.style.overflow = previousOverflow
      previous?.focus?.()
    }
  }, [])
  const content = (
    <div
      className="dbc-modal-mask"
      onMouseDown={event => {
        if (event.target === event.currentTarget) props.onClose()
      }}
    >
      <div
        ref={ref}
        className={`dbc-modal${props.wide === true ? ' dbc-modal--wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            props.onClose()
            return
          }
          if (event.key !== 'Tab') return
          const root = ref.current
          if (root === null) return
          const items = focusableElements(root)
          if (items.length === 0) {
            event.preventDefault()
            root.focus()
            return
          }
          const first = items[0]
          const last = items[items.length - 1]
          const active = document.activeElement
          if (event.shiftKey) {
            if (active === first || active === root || active === null || !root.contains(active)) {
              event.preventDefault()
              last.focus()
            }
          } else if (active === last) {
            event.preventDefault()
            first.focus()
          }
        }}
      >
        <div className="dbc-modal-head">
          <h2 className="dbc-modal-title" id={titleId}>{props.title}</h2>
          <span className="dbc-grow" />
          <Button variant="ghost" size="small" ariaLabel={props.closeLabel ?? 'Close'} onClick={props.onClose}>
            <Icon name="close" />
          </Button>
        </div>
        <div className="dbc-modal-body">{props.children}</div>
        {props.footer === undefined ? null : <div className="dbc-modal-foot">{props.footer}</div>}
      </div>
    </div>
  )
  const Portal = props.Portal
  return Portal === undefined || Portal === null ? content : <Portal>{content}</Portal>
}

/** 确认对话框。 */
export function ConfirmDialog(props: {
  title: string
  message: React.ReactNode
  confirmLabel: string
  cancelLabel: string
  /** 右上角关闭按钮的无障碍文案；缺省回落到 Close。 */
  closeLabel?: string
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
  Portal?: PortalComponent | null
}): React.ReactElement {
  return (
    <Modal
      title={props.title}
      onClose={props.onCancel}
      {...(props.closeLabel === undefined ? {} : { closeLabel: props.closeLabel })}
      Portal={props.Portal}
      footer={(
        <>
          <Button onClick={props.onCancel}>{props.cancelLabel}</Button>
          <Button variant={props.danger === true ? 'danger' : 'primary'} onClick={props.onConfirm}>{props.confirmLabel}</Button>
        </>
      )}
    >
      <div style={{ whiteSpace: 'pre-wrap', fontSize: 13 }}>{props.message}</div>
    </Modal>
  )
}

/** 轻提示。 */
export function Toast(props: {
  toast: { kind: 'ok' | 'error' | 'info'; text: string } | null
  onDismiss: () => void
  closeLabel?: string
}): React.ReactElement | null {
  if (props.toast === null) return null
  return (
    <div
      className={`dbc-toast${props.toast.kind === 'error' ? ' dbc-toast--error' : props.toast.kind === 'ok' ? ' dbc-toast--ok' : ''}`}
      role="status"
      onClick={props.onDismiss}
    >
      <span className="dbc-toast-text">{props.toast.text}</span>
      <button
        type="button"
        className="dbc-toast-close"
        aria-label={props.closeLabel ?? 'Close'}
        onClick={event => {
          event.stopPropagation()
          props.onDismiss()
        }}
      >×</button>
    </div>
  )
}
