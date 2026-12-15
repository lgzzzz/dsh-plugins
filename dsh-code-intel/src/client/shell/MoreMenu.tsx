/**
 * 页头“更多”菜单：role=menu、上下键/Home/End、Esc 关闭并还焦点、外部点击关闭。
 * 菜单经 portal 挂到 body 并相对触发按钮 fixed 定位，窄/矮的浮动栏不会被裁剪。
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react'
import { nextRovingIndex } from './logic.ts'
import css from './CodeIntel.module.css'

/** 一条菜单项。 */
export interface MoreMenuItem {
  readonly id: string
  readonly label: string
  readonly disabled: boolean
  /** 禁用原因（本地化），禁用时显示在项下。 */
  readonly reason?: string
  readonly onSelect: () => void
}

/** 更多菜单的 props。 */
export interface MoreMenuProps {
  readonly label: string
  readonly menuAriaLabel: string
  readonly items: readonly MoreMenuItem[]
  readonly icon: ReactNode
}

function menuButtons(menu: HTMLElement | null): HTMLElement[] {
  return [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])') ?? [])]
}

/** 锚定的下拉菜单按钮。 */
export function MoreMenu({ label, menuAriaLabel, items, icon }: MoreMenuProps): ReactNode {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<{ readonly top: number; readonly right: number; readonly maxHeight: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const menuId = useId()

  const close = useCallback((refocus: boolean): void => {
    setOpen(false)
    if (refocus) triggerRef.current?.focus()
  }, [])

  const place = useCallback((): void => {
    const trigger = triggerRef.current
    if (trigger === null) return
    const rect = trigger.getBoundingClientRect()
    setPosition({
      top: rect.bottom + 4,
      right: Math.max(8, window.innerWidth - rect.right),
      maxHeight: Math.max(120, window.innerHeight - rect.bottom - 12),
    })
  }, [])

  const openMenu = useCallback((): void => {
    place()
    setOpen(true)
  }, [place])

  useEffect(() => {
    if (!open) return
    const first = menuButtons(menuRef.current)[0]
    first?.focus()
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target === null) return
      if (triggerRef.current?.contains(target) === true || menuRef.current?.contains(target) === true) return
      setOpen(false)
    }
    const reposition = (): void => { place() }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('resize', reposition)
    window.addEventListener('scroll', reposition, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('resize', reposition)
      window.removeEventListener('scroll', reposition, true)
    }
  }, [open, place])

  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close(true)
      return
    }
    if (event.key === 'Tab') {
      // 先还焦点到触发按钮，浏览器默认的 Tab 再从触发按钮继续到下一个控件。
      close(true)
      return
    }
    const buttons = menuButtons(menuRef.current)
    if (buttons.length === 0) return
    const current = buttons.indexOf(document.activeElement as HTMLElement)
    const next = nextRovingIndex(event.key, current, buttons.length, 'vertical')
    if (next === null) return
    event.preventDefault()
    event.stopPropagation()
    buttons[next]?.focus()
  }

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      openMenu()
    } else if (event.key === 'Escape' && open) {
      event.preventDefault()
      close(true)
    }
  }

  const menu = open && position !== null
    ? createPortal(
      <div
        ref={menuRef}
        id={menuId}
        role="menu"
        aria-label={menuAriaLabel}
        className={css.menu}
        data-code-intel-menu
        style={{ top: position.top, right: position.right, maxHeight: position.maxHeight } as CSSProperties}
        onKeyDown={onMenuKeyDown}
      >
        {items.map(item => item.disabled
          ? (
            <div
              key={item.id}
              role="menuitem"
              aria-disabled="true"
              className={css.menuItemDisabled}
              title={item.reason}
              data-code-intel-menu-item={item.id}
            >
              <span className={css.menuItemLabel}>{item.label}</span>
              {item.reason !== undefined && <span className={css.menuItemReason}>{item.reason}</span>}
            </div>
          )
          : (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              className={css.menuItem}
              data-code-intel-menu-item={item.id}
              onClick={() => {
                close(true)
                item.onSelect()
              }}
            >
              <span className={css.menuItemLabel}>{item.label}</span>
            </button>
          ))}
      </div>,
      document.body,
    )
    : null

  return (
    <div className={css.menuWrap}>
      <button
        ref={triggerRef}
        type="button"
        className={css.tool}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-code-intel-action="more"
        onClick={() => { if (open) close(false); else openMenu() }}
        onKeyDown={onTriggerKeyDown}
      >
        {icon}
      </button>
      {menu}
    </div>
  )
}
