/**
 * 输入框下方的上下文占用控件：圆环 + `已用/总量` Token 读数，点开是原有的明细面板。
 *
 * 作为 `conversation.composer.dock` 槽条目渲染；上游 `ContextMeter` 由插件样式隐藏。
 * 数据来自标准 props 的 `useProjection('contextPressure')` / `useProjection('contextBreakdown')`，
 * 文案复用 `conversation` 字典（`context.*` 与共享 `number.*`）；面板与提示通过
 * `useDocumentPortal()` 挂到文档，定位沿用上游的 CSS anchor 方式。
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type * as React from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
// 空类型导入：加载会话、渲染器与 token-meter 投影键的声明，全部是类型层。
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { contextOccupancy, formatTokens, headlineParts, readingOf } from './logic.ts'
import type { ContextBreakdownProjection, ContextPressureProjection, Translate } from './logic.ts'
import { ContextMeterPanel } from './panel.ts'
import { CLASS } from './styles.ts'

/** 圆环几何：14px viewBox、2px 描边。 */
const RADIUS = 5.5
const CIRCUMFERENCE = 2 * Math.PI * RADIUS

/** 悬停提示的延迟（毫秒），与上游 Tooltip 的 `delayMs: 200` 对齐。 */
const TOOLTIP_DELAY_MS = 200

/** 本组件的 props：dock 槽标准 props + `conversation` 字典的 `t`。 */
export type ContextMeterProps = PropsRuntime<'conversation.composer.dock'> & PropsLocale<'conversation'>

/** 外部指针点击时关闭面板。 */
function useOutsideDismiss(
  rootRef: React.RefObject<HTMLElement | null>,
  panelRef: React.RefObject<HTMLElement | null>,
  active: boolean,
  close: () => void,
): void {
  useEffect(() => {
    if (!active) return
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Node
        && (rootRef.current?.contains(target) === true || panelRef.current?.contains(target) === true)) {
        return
      }
      close()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => { document.removeEventListener('pointerdown', onPointerDown, true) }
  }, [active, close, panelRef, rootRef])
}

/**
 * 渲染上下文占用控件。
 *
 * @param props - 槽标准 props（投影读取、文档 Portal）与字典。
 * @returns 控件；投影尚未给出分子或容量时返回 null。
 */
export function ContextMeter(props: ContextMeterProps): React.ReactElement | null {
  const { useProjection, useDocumentPortal } = props
  const translate = props.t as unknown as Translate
  // 投影键由 token-meter 在会话投影表里合并声明；这里按本地投影形状读取，避免绑定该包的安装。
  const readProjection = useProjection as unknown as (key: string) => unknown
  const pressure = readProjection('contextPressure') as ContextPressureProjection | undefined
  const breakdown = readProjection('contextBreakdown') as ContextBreakdownProjection | undefined
  const context = contextOccupancy(pressure)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLSpanElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const anchorName = `--dsh-context-meter-tokens-${useId().replace(/[^\w-]/g, '')}`
  const available = context !== null
  const close = useCallback(() => { setOpen(false) }, [])
  useOutsideDismiss(rootRef, panelRef, open && available, close)
  useEffect(() => {
    if (!available && open) setOpen(false)
  }, [available, open])

  const [tipOpen, setTipOpen] = useState(false)
  const tipTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearTip = useCallback(() => {
    if (tipTimer.current !== null) {
      clearTimeout(tipTimer.current)
      tipTimer.current = null
    }
    setTipOpen(false)
  }, [])
  const scheduleTip = useCallback(() => {
    if (open) return
    if (tipTimer.current !== null) clearTimeout(tipTimer.current)
    tipTimer.current = setTimeout(() => {
      tipTimer.current = null
      setTipOpen(true)
    }, TOOLTIP_DELAY_MS)
  }, [open])
  useEffect(() => () => {
    if (tipTimer.current !== null) clearTimeout(tipTimer.current)
  }, [])
  useEffect(() => {
    if (open || !available) clearTip()
  }, [available, clearTip, open])

  const Portal = useDocumentPortal()
  const closeOnEscape = useCallback((event: KeyboardEvent): void => {
    if (event.key === 'Escape') setOpen(false)
  }, [])

  if (context === null) return null
  const reading = readingOf(context, translate)
  const usedText = formatTokens(context.usedTokens, translate)
  const windowText = formatTokens(context.contextWindow, translate)
  const tooltipLabel = translate('context.aria', { percent: reading })
  const { headBefore, headAfter } = headlineParts(translate)

  return (
    <span
      ref={rootRef}
      style={{ anchorName }}
      className={CLASS.root}
      data-dsh-context-meter-tokens=""
    >
      <button
        type="button"
        className={CLASS.trigger}
        aria-label={tooltipLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => { setOpen(!open) }}
        onPointerEnter={scheduleTip}
        onPointerLeave={clearTip}
        onFocus={scheduleTip}
        onBlur={clearTip}
      >
        <svg viewBox="0 0 14 14" width="14" height="14" aria-hidden>
          <circle className={CLASS.track} cx="7" cy="7" r={RADIUS} />
          <circle
            className={CLASS.fill}
            cx="7"
            cy="7"
            r={RADIUS}
            strokeDasharray={`${CIRCUMFERENCE * context.percent / 100} ${CIRCUMFERENCE}`}
            transform="rotate(-90 7 7)"
          />
        </svg>
        <span>{reading}</span>
      </button>
      {open && (
        <Portal onKeyDown={closeOnEscape}>
          <ContextMeterPanel
            percent={context.percent}
            usedText={usedText}
            windowText={windowText}
            headBefore={headBefore}
            headAfter={headAfter}
            breakdown={breakdown}
            t={translate}
            panelRef={panelRef}
            anchorName={anchorName}
          />
        </Portal>
      )}
      {tipOpen && !open && available && (
        <Portal>
          <span className={CLASS.tip} style={{ positionAnchor: anchorName }} role="tooltip">
            {tooltipLabel}
          </span>
        </Portal>
      )}
    </span>
  )
}
