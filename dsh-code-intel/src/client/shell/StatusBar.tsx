/** 底部状态栏：语言服务状态/错误、错误与警告计数、1 基行列光标。 */
import type { ReactNode } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DiagnosticItem, Position, ServerStatus } from '../../shared/protocol.ts'
import type { ConnectionInfo } from './connection.ts'
import type { CodeIntelKey } from '../locale.ts'
import { countDiagnostics, errorMessageKey, formatCursorPosition, serverStateKey } from './logic.ts'
import css from './CodeIntel.module.css'

/** 状态栏 props。 */
export interface StatusBarProps {
  readonly connection: ConnectionInfo
  readonly serverStatus: ServerStatus | null
  readonly diagnostics: readonly DiagnosticItem[]
  readonly cursor: Position | null
  readonly t: TranslateNS<'codeIntel'>
}

type DotState = 'idle' | 'busy' | 'ok' | 'error'

/** 底部状态栏。 */
export function StatusBar({ connection, serverStatus, diagnostics, cursor, t }: StatusBarProps): ReactNode {
  const { errors, warnings } = countDiagnostics(diagnostics)
  const connected = connection.phase === 'open'
  const phase = connection.phase
  let labelKey: CodeIntelKey
  let dot: DotState
  let labelParams: Record<string, string> | undefined
  if (phase === 'open') {
    if (serverStatus === null) {
      labelKey = 'status.server.starting'
      dot = 'busy'
    } else {
      labelKey = serverStateKey(serverStatus.state)
      dot = serverStatus.state === 'ready' ? 'ok'
        : serverStatus.state === 'failed' || serverStatus.state === 'stopped' ? 'error' : 'busy'
    }
  } else if (phase === 'reconnecting') {
    labelKey = 'status.reconnecting'
    dot = 'busy'
    labelParams = { attempt: String(connection.attempt) }
  } else {
    labelKey = 'status.connecting'
    dot = 'busy'
  }
  const label = labelParams === undefined ? t(labelKey) : t(labelKey, labelParams)
  const errorLabel = connected && serverStatus?.error !== undefined
    ? t(errorMessageKey(serverStatus.error.code))
    : undefined
  const progress = connected ? serverStatus?.progress ?? null : null
  const position = formatCursorPosition(cursor)
  const cursorLabel = position === null
    ? t('status.cursorEmpty')
    : t('status.cursor', { line: String(position.line), column: String(position.column) })
  return (
    <footer className={css.statusBar} aria-label={t('aria.status')} data-code-intel-statusbar>
      <div
        className={css.statusLeft}
        role="status"
        aria-live="polite"
        data-code-intel-connection={phase}
        data-code-intel-server={serverStatus?.state ?? 'none'}
      >
        <span className={css.statusDot} data-state={dot} aria-hidden="true" />
        <span className={css.statusText} title={label}>{label}</span>
        {errorLabel !== undefined && (
          <span className={css.statusError} title={serverStatus?.error?.message}>{errorLabel}</span>
        )}
        {progress !== null && (
          <span className={css.statusProgress} title={progress.message ?? progress.title}>
            {progress.title}
            {typeof progress.percentage === 'number' ? ` ${String(Math.round(progress.percentage))}%` : ''}
          </span>
        )}
      </div>
      <div className={css.statusRight}>
        <span className={css.statusCount} data-code-intel-errors={errors}>
          <span className={css.severityDot} data-severity="error" aria-hidden="true" />
          <span>{t('status.errors', { count: String(errors) })}</span>
        </span>
        <span className={css.statusCount} data-code-intel-warnings={warnings}>
          <span className={css.severityDot} data-severity="warning" aria-hidden="true" />
          <span>{t('status.warnings', { count: String(warnings) })}</span>
        </span>
        <span className={css.cursor} data-code-intel-cursor>{cursorLabel}</span>
      </div>
    </footer>
  )
}
