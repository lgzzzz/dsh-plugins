/**
 * 面板自有的基础控件。
 *
 * 插件不 import 宿主的 UI primitives（它们随 DSH 版本变动，也不应通过模块表取值）；
 * 这里按宿主控件的样式自己实现一份，只消费 `--dsw-alias-*` 令牌，状态用 `data-*`
 * 与 `aria-*` 表达，类名走 CSS Modules 哈希。
 */

import { cloneElement, isValidElement, useEffect, useId, useRef } from 'react'
import type {
  ButtonHTMLAttributes,
  InputHTMLAttributes,
  Ref,
  ReactNode,
  TextareaHTMLAttributes,
} from 'react'
import css from './Common.module.css'
import { useTranslate } from './locale-context.tsx'

/** 图标名。 */
export type IconName =
  | 'mail'
  | 'contact'
  | 'refresh'
  | 'edit'
  | 'settings'
  | 'search'
  | 'close'
  | 'chevronLeft'
  | 'chevronRight'
  | 'chevronDown'
  | 'chevronUp'
  | 'star'
  | 'paperclip'
  | 'trash'
  | 'reply'
  | 'replyAll'
  | 'forward'
  | 'mailOpen'
  | 'mailClosed'
  | 'download'
  | 'check'
  | 'alert'
  | 'inbox'
  | 'drafts'
  | 'sent'
  | 'junk'
  | 'archive'
  | 'folder'
  | 'file'
  | 'image'

/** 各图标的路径内容（24×24 视图框，描边随 currentColor）。 */
const ICON_PATHS: Record<IconName, ReactNode> = {
  mail: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2.2" />
      <path d="M3.8 7.2L12 13l8.2-5.8" />
    </>
  ),
  contact: (
    <>
      <circle cx="12" cy="8" r="3.8" />
      <path d="M4.5 20c0-3.8 3.4-5.8 7.5-5.8s7.5 2 7.5 5.8" />
    </>
  ),
  refresh: <path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />,
  edit: (
    <>
      <path d="M4 20h4L20 8l-4-4L4 16v4z" />
      <path d="M13.5 6.5l4 4" />
    </>
  ),
  settings: (
    <>
      <path d="M4 7h8M17 7h3M4 17h3M11 17h9M4 12h2M11 12h9" />
      <circle cx="14.5" cy="7" r="2.2" />
      <circle cx="8.5" cy="17" r="2.2" />
      <circle cx="8" cy="12" r="2.2" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6.5" />
      <path d="M20 20l-4.2-4.2" />
    </>
  ),
  close: <path d="M6 6l12 12M18 6L6 18" />,
  chevronLeft: <path d="M15 6l-6 6 6 6" />,
  chevronRight: <path d="M9 6l6 6-6 6" />,
  chevronDown: <path d="M6 9l6 6 6-6" />,
  chevronUp: <path d="M6 15l6-6 6 6" />,
  star: <path d="M12 3.5l2.7 5.5 6 .9-4.3 4.2 1 6L12 17.3 6.6 20.1l1-6L3.3 9.9l6-.9z" />,
  paperclip: (
    <path d="M20 11.5l-8.2 8.2a5 5 0 0 1-7-7l8.5-8.5a3.4 3.4 0 0 1 4.8 4.8l-8.4 8.4a1.8 1.8 0 0 1-2.6-2.6l7.7-7.7" />
  ),
  trash: (
    <>
      <path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />
      <path d="M10 11v6M14 11v6" />
    </>
  ),
  reply: (
    <>
      <path d="M9 7l-5 5 5 5" />
      <path d="M4 12h9.5A6.5 6.5 0 0 1 20 18.5V19" />
    </>
  ),
  replyAll: (
    <>
      <path d="M8 7L3 12l5 5" />
      <path d="M13 7l-5 5 5 5" />
      <path d="M8 12h6.5a6.5 6.5 0 0 1 6.5 6.5V19" />
    </>
  ),
  forward: (
    <>
      <path d="M15 7l5 5-5 5" />
      <path d="M20 12h-8.5A6.5 6.5 0 0 0 5 18.5V19" />
    </>
  ),
  mailOpen: (
    <>
      <path d="M3 10l9-6 9 6v10H3z" />
      <path d="M3 10l9 6 9-6" />
    </>
  ),
  mailClosed: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2.2" />
      <path d="M3.8 7.2L12 13l8.2-5.8" />
    </>
  ),
  download: (
    <>
      <path d="M12 3v12M7 10l5 5 5-5" />
      <path d="M5 21h14" />
    </>
  ),
  check: <path d="M5 13l4 4L19 7" />,
  alert: (
    <>
      <path d="M12 3.5l9 16H3z" />
      <path d="M12 10v4M12 17h.01" />
    </>
  ),
  inbox: (
    <>
      <path d="M3 13l3-8h12l3 8v6H3z" />
      <path d="M3 13h5l1 3h6l1-3h5" />
    </>
  ),
  drafts: (
    <>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4M9 12h6M9 16h4" />
    </>
  ),
  sent: (
    <>
      <path d="M3.5 11.5L20.5 3.5 13 20.5l-2.8-6.4z" />
      <path d="M10.2 14.1L20.5 3.5" />
    </>
  ),
  junk: (
    <>
      <path d="M12 3.5l9 16H3z" />
      <path d="M12 10v4M12 17h.01" />
    </>
  ),
  archive: (
    <>
      <path d="M3 4h18v4H3zM5 8v12h14V8" />
      <path d="M9 12h6" />
    </>
  ),
  folder: <path d="M3 6a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" />,
  file: (
    <>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4" />
    </>
  ),
  image: (
    <>
      <rect x="4" y="5" width="16" height="14" rx="2" />
      <circle cx="9" cy="10" r="1.4" />
      <path d="M4 16l5-5 4 4 3-3 4 4" />
    </>
  ),
}

/** {@link Icon} 的入参。 */
export interface IconProps {
  name: IconName
  size?: number
  className?: string
  /** 实心填充（用于星标已点亮）。 */
  filled?: boolean
  /** 提供时图标带无障碍名称；否则视为装饰性图标。 */
  title?: string
}

/**
 * 内联 SVG 图标。
 * @param props - 图标名、尺寸与无障碍标题。
 * @returns 图标元素。
 */
export function Icon({ name, size = 14, className, filled = false, title }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden={title === undefined ? true : undefined}
      aria-label={title}
      role={title === undefined ? undefined : 'img'}
    >
      {ICON_PATHS[name]}
    </svg>
  )
}

/** 按钮形态。 */
export type ButtonVariant = 'default' | 'primary' | 'danger' | 'ghost' | 'icon'

/** {@link Button} 的入参：原生按钮属性加上形态、尺寸与加载态。 */
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: 'default' | 'small'
  loading?: boolean
  icon?: ReactNode
  /** 需要从外部移动焦点时传给内部按钮的 ref。 */
  buttonRef?: Ref<HTMLButtonElement>
}

/**
 * 面板按钮（始终 `type="button"`，除非调用方显式覆盖）。
 * @param props - 原生按钮属性 + 形态、尺寸、图标与加载态。
 * @returns 按钮元素。
 */
export function Button({
  variant = 'default',
  size = 'default',
  loading = false,
  icon,
  buttonRef,
  className,
  children,
  disabled,
  type,
  ...rest
}: ButtonProps) {
  const classes = className === undefined ? css['button'] : `${css['button'] ?? ''} ${className}`
  return (
    <button
      ref={buttonRef}
      type={type ?? 'button'}
      className={classes}
      data-variant={variant}
      data-size={size}
      disabled={disabled === true || loading}
      aria-busy={loading ? true : undefined}
      {...rest}
    >
      {loading ? <Spinner /> : icon}
      {children === undefined || (variant === 'icon' && loading) ? null : <span>{children}</span>}
    </button>
  )
}

/**
 * 加载中的小圆圈。
 * @returns 旋转指示元素。
 */
export function Spinner() {
  return <span className={css.spinner} aria-hidden="true" />
}

/**
 * 单行文本输入。
 * @param props - 原生输入框属性。
 * @returns 输入框元素。
 */
export function TextInput(
  { className, inputRef, ...rest }: InputHTMLAttributes<HTMLInputElement> & { inputRef?: Ref<HTMLInputElement> },
) {
  return (
    <input
      ref={inputRef}
      className={className === undefined ? css.input : `${css.input} ${className}`}
      {...rest}
    />
  )
}

/**
 * 多行文本输入。
 * @param props - 原生 textarea 属性。
 * @returns 文本域元素。
 */
export function TextArea(
  { className, inputRef, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { inputRef?: Ref<HTMLTextAreaElement> },
) {
  return (
    <textarea
      ref={inputRef}
      className={className === undefined ? css.textarea : `${css.textarea} ${className}`}
      {...rest}
    />
  )
}

/** {@link Field} 的入参。 */
export interface FieldProps {
  /** 标签文案。 */
  label: string
  /** 关联控件的 id。 */
  htmlFor?: string
  /** 是否必填（显示红色星号）。 */
  required?: boolean
  /** 标签行右侧的附加控件（例如展开抄送）。 */
  trailing?: ReactNode
  /** 字段下方的说明。 */
  hint?: string
  /** 字段下方的错误文案。 */
  error?: string | null
  /** 输入控件。 */
  children: ReactNode
}

/**
 * 带标签、说明与错误文案的表单字段。
 * @param props - 标签、提示与控件。
 * @returns 字段容器。
 */
export function Field({ label, htmlFor, required = false, trailing, hint, error, children }: FieldProps) {
  const generatedId = useId()
  const hintId = `${generatedId}-hint`
  const errorId = `${generatedId}-error`
  const describedBy = [
    hint !== undefined ? hintId : null,
    error !== undefined && error !== null ? errorId : null,
  ].filter((value): value is string => value !== null).join(' ')
  let control: ReactNode = children
  if (isValidElement<Record<string, unknown>>(children)) {
    const childProps = children.props
    const existingDescribedBy = typeof childProps['aria-describedby'] === 'string' ? childProps['aria-describedby'] : ''
    const mergedDescribedBy = [existingDescribedBy, describedBy].filter(value => value !== '').join(' ')
    const injected: Record<string, unknown> = {}
    if (mergedDescribedBy !== '') injected['aria-describedby'] = mergedDescribedBy
    if (error !== undefined && error !== null) {
      const existingErrorMessage = typeof childProps['aria-errormessage'] === 'string'
        ? childProps['aria-errormessage']
        : ''
      injected['aria-errormessage'] = existingErrorMessage !== '' ? existingErrorMessage : errorId
      if (childProps['aria-invalid'] === undefined) injected['aria-invalid'] = true
    }
    if (Object.keys(injected).length > 0) {
      control = cloneElement(children, injected)
    }
  }
  return (
    <div className={css.field}>
      <div className={css.fieldLabelRow}>
        <label className={css.label} htmlFor={htmlFor}>
          {label}
          {required ? <span className={css.required}>*</span> : null}
        </label>
        {trailing}
      </div>
      {control}
      {hint === undefined ? null : <p id={hintId} className={css.hint}>{hint}</p>}
      {error === undefined || error === null ? null : <p id={errorId} className={css.fieldError} role="alert">{error}</p>}
    </div>
  )
}

/** {@link Banner} 的严重度。 */
export type BannerSeverity = 'info' | 'success' | 'warn' | 'error'

/** {@link Banner} 的入参。 */
export interface BannerProps {
  severity?: BannerSeverity
  /** 可选的关闭回调；提供时右侧显示关闭按钮。 */
  onDismiss?: () => void
  children: ReactNode
}

/**
 * 内联提示横幅（错误 / 警告 / 成功 / 信息）。
 * @param props - 严重度、内容与可选关闭回调。
 * @returns 横幅元素。
 */
export function Banner({ severity = 'info', onDismiss, children }: BannerProps) {
  const t = useTranslate()
  return (
    <div className={css.banner} data-severity={severity} role={severity === 'error' ? 'alert' : 'status'}>
      <span className={css.bannerText}>{children}</span>
      {onDismiss === undefined ? null : (
        <button type="button" className={css.bannerDismiss} onClick={onDismiss} aria-label={t('common.dismiss')}>
          <Icon name="close" size={13} />
        </button>
      )}
    </div>
  )
}

/**
 * 居中的加载指示。
 * @param props.label - 加载文案。
 * @returns 加载块。
 */
export function Loading({ label }: { label: string }) {
  return (
    <div className={css.loading} role="status">
      <Spinner />
      <span>{label}</span>
    </div>
  )
}

/** 空态组件的入参。 */
export interface EmptyStateProps {
  /** 顶部图标，省略时不显示。 */
  icon?: IconName
  title: string
  hint?: string
  /** 空态里的动作按钮。 */
  action?: ReactNode
}

/**
 * 居中的空态。
 * @param props - 图标、标题、说明与动作。
 * @returns 空态块。
 */
export function EmptyState({ icon, title, hint, action }: EmptyStateProps) {
  return (
    <div className={css.empty}>
      {icon === undefined ? null : (
        <span className={css.emptyIcon}>
          <Icon name={icon} size={18} />
        </span>
      )}
      <p className={css.emptyTitle}>{title}</p>
      {hint === undefined ? null : <p className={css.emptyHint}>{hint}</p>}
      {action === undefined ? null : <div className={css.emptyAction}>{action}</div>}
    </div>
  )
}

/** 错误态的入参。 */
export interface ErrorStateProps {
  title: string
  message: string
  onRetry?: () => void
}

/**
 * 居中的错误态，带可选重试。
 * @param props - 标题、消息与重试回调。
 * @returns 错误态块。
 */
export function ErrorState({ title, message, onRetry }: ErrorStateProps) {
  const t = useTranslate()
  const ref = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    ref.current?.focus()
  }, [])
  return (
    <div className={css['errorState']} role="alert" tabIndex={-1} ref={ref}>
      <EmptyState
        icon="alert"
        title={title}
        hint={message}
        action={onRetry === undefined ? undefined : (
          <Button size="small" icon={<Icon name="refresh" size={12} />} onClick={onRetry}>
            {t('common.retry')}
          </Button>
        )}
      />
    </div>
  )
}
