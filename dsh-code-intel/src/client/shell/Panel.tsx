/** 底部面板：引用（按文件分组）、大纲（嵌套）与问题（当前文件诊断）。 */
import { useId, type KeyboardEvent, type ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  DiagnosticItem,
  DiagnosticSeverity,
  ErrorInfo,
  LocationItem,
  OutlineResult,
  Position,
  ReferencesResult,
} from '../../shared/protocol.ts'
import type { CodeIntelKey } from '../locale.ts'
import type { CommandAvailability } from './commands.ts'
import {
  errorMessageKey,
  formatCursorPosition,
  groupReferencesByFile,
  jumpLabelParams,
  nextRovingIndex,
} from './logic.ts'
import { CloseIcon, RefreshIcon } from './Icons.tsx'
import css from './CodeIntel.module.css'

/** 面板标签。 */
export type PanelTab = 'references' | 'outline' | 'problems'

/** 一次面板请求的状态。 */
export interface RequestView<T> {
  readonly status: 'idle' | 'loading' | 'ready' | 'error'
  readonly data?: T
  readonly error?: ErrorInfo
}

/** 面板 props。 */
export interface PanelProps {
  readonly tab: PanelTab
  readonly onSelectTab: (tab: PanelTab) => void
  readonly onClose: () => void
  readonly onRefresh: () => void
  readonly references: RequestView<ReferencesResult>
  readonly outline: RequestView<OutlineResult>
  readonly problems: readonly DiagnosticItem[]
  readonly currentAddress: string
  readonly currentPath: string
  readonly availability: CommandAvailability
  readonly onJump: (address: string, position: Position) => void
  readonly t: TranslateNS<'codeIntel'>
}

const SEVERITY_KEYS: Readonly<Record<DiagnosticSeverity, CodeIntelKey>> = {
  error: 'severity.error',
  warning: 'severity.warning',
  info: 'severity.info',
  hint: 'severity.hint',
}

function errorLabel(error: ErrorInfo | undefined, t: TranslateNS<'codeIntel'>): string {
  return error === undefined ? t('error.request-failed') : t(errorMessageKey(error.code))
}

function LoadingRow({ t }: { readonly t: TranslateNS<'codeIntel'> }): ReactNode {
  return (
    <p className={css.panelNotice}>
      <span className={css.spinner} aria-hidden="true" />
      {t('panel.loading')}
    </p>
  )
}

function OutlineList({
  symbols, address, path, depth, onJump, t,
}: {
  readonly symbols: OutlineResult['symbols']
  readonly address: string
  readonly path: string
  readonly depth: number
  readonly onJump: (address: string, position: Position) => void
  readonly t: TranslateNS<'codeIntel'>
}): ReactNode {
  return (
    <ul className={depth === 0 ? css.itemList : css.outlineChildren}>
      {symbols.map((symbol, index) => {
        const start = symbol.selectionRange.start
        const position = formatCursorPosition(start)
        const key = `${symbol.name}:${start.line}:${start.character}:${index}`
        return (
          <li key={key}>
            <button
              type="button"
              className={css.jumpItem}
              aria-label={t('nav.jumpTo', jumpLabelParams(path, start))}
              data-code-intel-outline-item
              onClick={() => { onJump(address, start) }}
            >
              <span className={css.itemLocation}>
                {position === null ? '' : `${position.line}:${position.column}`}
              </span>
              <span className={css.outlineName}>{symbol.name}</span>
              {symbol.detail !== undefined && symbol.detail !== '' && (
                <span className={css.outlineDetail}>{symbol.detail}</span>
              )}
            </button>
            {symbol.children.length > 0 && (
              <OutlineList
                symbols={symbol.children}
                address={address}
                path={path}
                depth={depth + 1}
                onJump={onJump}
                t={t}
              />
            )}
          </li>
        )
      })}
    </ul>
  )
}

function ReferenceRow({
  item, onJump, t,
}: {
  readonly item: LocationItem
  readonly onJump: (address: string, position: Position) => void
  readonly t: TranslateNS<'codeIntel'>
}): ReactNode {
  const start = item.selectionRange.start
  const position = formatCursorPosition(start)
  return (
    <button
      type="button"
      className={css.jumpItem}
      aria-label={t('nav.jumpTo', jumpLabelParams(item.path, start))}
      data-code-intel-reference
      onClick={() => { onJump(item.address, start) }}
    >
      <span className={css.itemLocation}>
        {position === null ? '' : `${position.line}:${position.column}`}
      </span>
      {item.snippet !== undefined && item.snippet !== '' && (
        <span className={css.itemSnippet}>{item.snippet}</span>
      )}
    </button>
  )
}

/** 底部面板。 */
export function Panel({
  tab, onSelectTab, onClose, onRefresh, references, outline, problems,
  currentAddress, currentPath, availability, onJump, t,
}: PanelProps): ReactNode {
  const baseId = useId()
  const panelId = `${baseId}-panel`
  const tabs: readonly { readonly id: PanelTab; readonly label: string }[] = [
    { id: 'references', label: t('panel.references') },
    { id: 'outline', label: t('panel.outline') },
    { id: 'problems', label: t('panel.problems') },
  ]
  const onTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')]
    if (buttons.length === 0) return
    const current = buttons.findIndex(button => button === document.activeElement)
    const next = nextRovingIndex(event.key, current, buttons.length, 'horizontal')
    if (next === null) return
    const target = buttons[next]
    if (target === undefined) return
    event.preventDefault()
    event.stopPropagation()
    const nextTab = target.dataset.panelTab as PanelTab
    onSelectTab(nextTab)
    target.focus()
  }

  let content: ReactNode
  if (tab === 'references') {
    if (references.status === 'idle') {
      content = (
        <p className={css.panelNotice}>
          {availability.references.reason === undefined
            ? t('panel.loading')
            : t(availability.references.reason)}
        </p>
      )
    } else if (references.status === 'loading') {
      content = <LoadingRow t={t} />
    } else if (references.status === 'error' || references.data === undefined) {
      content = (
        <p className={css.panelError} role="alert">
          {t('panel.error', { message: errorLabel(references.error, t) })}
        </p>
      )
    } else if (references.data.items.length === 0) {
      content = <p className={css.panelNotice} data-code-intel-empty="references">{t('panel.empty.references')}</p>
    } else {
      const groups = groupReferencesByFile(references.data.items)
      content = (
        <>
          <p className={css.panelSummary}>
            {t('panel.references.total', { count: String(references.data.total) })}
          </p>
          {references.data.truncated && (
            <p className={css.panelNotice} data-code-intel-truncated>{t('panel.references.truncated')}</p>
          )}
          {groups.map(group => (
            <section key={group.address} className={css.referenceGroup} aria-label={group.path}>
              <h3 className={css.groupTitle} title={group.path}>{group.path}</h3>
              <ul className={css.itemList}>
                {group.items.map((item, index) => (
                  <li key={`${item.address}:${item.selectionRange.start.line}:${item.selectionRange.start.character}:${index}`}>
                    <ReferenceRow item={item} onJump={onJump} t={t} />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </>
      )
    }
  } else if (tab === 'outline') {
    if (outline.status === 'idle') {
      content = (
        <p className={css.panelNotice}>
          {availability.outline.reason === undefined
            ? t('panel.loading')
            : t(availability.outline.reason)}
        </p>
      )
    } else if (outline.status === 'loading') {
      content = <LoadingRow t={t} />
    } else if (outline.status === 'error' || outline.data === undefined) {
      content = (
        <p className={css.panelError} role="alert">
          {t('panel.error', { message: errorLabel(outline.error, t) })}
        </p>
      )
    } else if (outline.data.symbols.length === 0) {
      content = <p className={css.panelNotice} data-code-intel-empty="outline">{t('panel.empty.outline')}</p>
    } else {
      content = (
        <OutlineList
          symbols={outline.data.symbols}
          address={currentAddress}
          path={currentPath}
          depth={0}
          onJump={onJump}
          t={t}
        />
      )
    }
  } else if (problems.length === 0) {
    content = <p className={css.panelNotice} data-code-intel-empty="problems">{t('panel.empty.problems')}</p>
  } else {
    content = (
      <ul className={css.itemList}>
        {problems.map((diagnostic, index) => {
          const start = diagnostic.range.start
          const position = formatCursorPosition(start)
          const severity = t(SEVERITY_KEYS[diagnostic.severity])
          const jump = t('nav.jumpTo', jumpLabelParams(currentPath, start))
          const source = diagnostic.source !== undefined && diagnostic.source !== ''
            ? `[${diagnostic.source}${diagnostic.code !== undefined ? ` ${diagnostic.code}` : ''}] `
            : ''
          return (
            <li key={`${start.line}:${start.character}:${index}`}>
              <button
                type="button"
                className={css.jumpItem}
                aria-label={`${severity}: ${diagnostic.message} — ${jump}`}
                data-code-intel-problem={diagnostic.severity}
                onClick={() => { onJump(currentAddress, start) }}
              >
                <span className={css.severityDot} data-severity={diagnostic.severity} aria-hidden="true" />
                <span className={css.itemLocation}>
                  {position === null ? '' : `${position.line}:${position.column}`}
                </span>
                <span className={css.itemText}>{source}{diagnostic.message}</span>
              </button>
            </li>
          )
        })}
      </ul>
    )
  }

  const activeState = tab === 'references' ? availability.references
    : tab === 'outline' ? availability.outline : undefined
  const refreshReason = activeState?.reason === undefined ? undefined : t(activeState.reason)
  return (
    <section className={css.panel} aria-label={t('aria.panel')} data-code-intel-panel={tab}>
      <div className={css.panelHeader}>
        <div
          className={css.panelTabs}
          role="tablist"
          aria-label={t('aria.panel')}
          onKeyDown={onTabListKeyDown}
        >
          {tabs.map(item => {
            const selected = item.id === tab
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`${baseId}-tab-${item.id}`}
                className={css.panelTab}
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={selected ? 0 : -1}
                data-panel-tab={item.id}
                data-code-intel-panel-tab={item.id}
                onClick={() => { onSelectTab(item.id) }}
              >
                {item.label}
              </button>
            )
          })}
        </div>
        <div className={css.panelActions}>
          {activeState !== undefined && (
            <button
              type="button"
              className={css.tool}
              aria-label={t('panel.refresh')}
              title={refreshReason ?? t('panel.refresh')}
              aria-description={refreshReason}
              disabled={!activeState.enabled}
              data-code-intel-action="panel-refresh"
              onClick={onRefresh}
            >
              <RefreshIcon />
            </button>
          )}
          <button
            type="button"
            className={css.tool}
            aria-label={t('panel.close')}
            title={t('panel.close')}
            data-code-intel-action="panel-close"
            onClick={onClose}
          >
            <CloseIcon />
          </button>
        </div>
      </div>
      <div
        className={css.panelBody}
        role="tabpanel"
        id={panelId}
        aria-labelledby={`${baseId}-tab-${tab}`}
        tabIndex={0}
      >
        {content}
      </div>
    </section>
  )
}
