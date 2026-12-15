/**
 * 多目标定义选择浮层：键盘 ↑↓/Enter/Esc、点击选择、点击外部关闭。
 * 通过 portal 挂到 body 并用 fixed 定位，避免被右栏面板的 overflow 裁剪。
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { CodeEditorLabels } from '../contracts.ts'
import type { LocationItem } from '../../shared/protocol.ts'
import { summarizeLocation } from './definition.ts'
import type { DefinitionPickerState } from './editor-core.ts'
import styles from './CodeViewer.module.css'

/** 浮层组件 props。 */
export interface DefinitionPickerProps {
  readonly state: DefinitionPickerState
  readonly labels: CodeEditorLabels
  readonly onSelect: (item: LocationItem) => void
  readonly onClose: (restoreFocus: boolean) => void
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value
}

/**
 * 定义选择浮层。
 * @param props - 浮层状态、词条与选择/关闭回调。
 * @returns portal 渲染的浮层。
 */
export function DefinitionPicker(props: DefinitionPickerProps): ReactNode {
  const { state, labels, onSelect, onClose } = props
  const [activeIndex, setActiveIndex] = useState(0)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const idPrefix = useId()
  const items = state.items

  const position = useMemo<CSSProperties>(() => {
    const anchor = state.anchor
    const viewportWidth = typeof window === 'undefined' ? 1024 : window.innerWidth
    const viewportHeight = typeof window === 'undefined' ? 768 : window.innerHeight
    const maxWidth = Math.min(420, Math.max(220, viewportWidth - 16))
    const maxHeight = Math.min(320, Math.max(140, viewportHeight - 16))
    if (anchor === null) {
      return {
        position: 'fixed',
        left: 8,
        top: 8,
        maxWidth,
        maxHeight,
      }
    }
    const left = clamp(anchor.left, 8, Math.max(8, viewportWidth - maxWidth - 8))
    const desiredTop = anchor.bottom + 6
    const estimatedHeight = Math.min(maxHeight, 260)
    const top = clamp(desiredTop, 8, Math.max(8, viewportHeight - estimatedHeight - 8))
    return {
      position: 'fixed',
      left,
      top,
      maxWidth,
      maxHeight,
    }
  }, [state.anchor])

  // 新结果到来时把活动项重置到第一项。
  useEffect(() => {
    setActiveIndex(0)
  }, [items])

  // 打开时把键盘焦点交给列表，键盘操作不依赖鼠标点击。
  useEffect(() => {
    listRef.current?.focus({ preventScroll: true })
  }, [])

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent): void => {
      const dialog = dialogRef.current
      if (dialog !== null && event.target instanceof Node && dialog.contains(event.target)) return
      onClose(false)
    }
    const handleResize = (): void => { onClose(false) }
    const handleScroll = (event: Event): void => {
      const dialog = dialogRef.current
      if (dialog !== null && event.target instanceof Node && dialog.contains(event.target)) return
      onClose(false)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('resize', handleResize)
    window.addEventListener('scroll', handleScroll, true)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('resize', handleResize)
      window.removeEventListener('scroll', handleScroll, true)
    }
  }, [onClose])

  const safeActiveIndex = items.length === 0 ? 0 : clamp(activeIndex, 0, items.length - 1)
  const optionId = (index: number): string => `${idPrefix}-option-${index}`
  const select = (item: LocationItem): void => { onSelect(item) }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (items.length === 0) {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose(true)
      }
      return
    }
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        setActiveIndex(current => (Math.min(Math.max(current, 0), items.length - 1) + 1) % items.length)
        break
      case 'ArrowUp':
        event.preventDefault()
        setActiveIndex(current => (Math.min(Math.max(current, 0), items.length - 1) + items.length - 1) % items.length)
        break
      case 'Home':
        event.preventDefault()
        setActiveIndex(0)
        break
      case 'End':
        event.preventDefault()
        setActiveIndex(items.length - 1)
        break
      case 'Enter': {
        const target = event.target
        if (target instanceof HTMLElement && target.closest('button[aria-label]') !== null) break
        event.preventDefault()
        const item = items[safeActiveIndex]
        if (item !== undefined) select(item)
        break
      }
      case 'Escape':
        event.preventDefault()
        event.stopPropagation()
        onClose(true)
        break
      default:
        break
    }
  }

  if (typeof document === 'undefined') return null

  return createPortal(
    <div
      ref={dialogRef}
      className={styles.picker}
      role="dialog"
      aria-label={labels.definitionsTitle}
      style={position}
      onKeyDown={handleKeyDown}
    >
      <div className={styles.pickerHeader}>
        <span className={styles.pickerTitle}>{labels.definitionsTitle}</span>
        <button
          type="button"
          className={styles.pickerClose}
          aria-label={labels.close}
          onClick={() => { onClose(true) }}
        >
          ×
        </button>
      </div>
      {state.truncated && (
        <div className={styles.pickerTruncated}>{labels.definitionsTruncated}</div>
      )}
      <div
        ref={listRef}
        className={styles.pickerList}
        role="listbox"
        aria-label={labels.definitionsTitle}
        aria-activedescendant={items.length === 0 ? undefined : optionId(safeActiveIndex)}
        tabIndex={-1}
      >
        {items.map((item, index) => {
          const summary = summarizeLocation(item)
          const active = index === safeActiveIndex
          return (
            <button
              key={`${item.address}-${index}`}
              id={optionId(index)}
              type="button"
              role="option"
              aria-selected={active}
              tabIndex={-1}
              className={active ? `${styles.pickerOption} ${styles.pickerOptionActive}` : styles.pickerOption}
              onMouseEnter={() => { setActiveIndex(index) }}
              onClick={() => { select(item) }}
            >
              <span className={styles.pickerPath}>{summary.path}</span>
              <span className={styles.pickerLocation}>{summary.line}:{summary.column}</span>
              {item.snippet !== undefined && item.snippet.length > 0 && (
                <span className={styles.pickerSnippet}>{item.snippet}</span>
              )}
            </button>
          )
        })}
      </div>
    </div>,
    document.body,
  )
}
