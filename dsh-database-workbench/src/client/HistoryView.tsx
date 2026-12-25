/** 查询历史视图：全局历史列表，支持刷新、清空与把记录恢复成 SQL 标签。 */

import React from 'react'
import type { HistoryEntry } from '../protocol.ts'
import type { ViewProps } from './types.ts'
import { formatDuration } from './format.ts'
import { isHistoryTruncated } from './confirm-text.ts'
import { runConfirmed } from './api.ts'
import { Badge, Button, ConfirmDialog, EmptyState, ErrorBanner, errorText, Icon, Loading } from './ui.tsx'

/** 历史记录恢复成标签时的标题：专有名词，不翻译。 */
function entryTitle(entry: HistoryEntry): string {
  return entry.kind === 'sql' ? 'SQL' : entry.kind === 'mongo' ? 'MongoDB' : 'Redis'
}

/** 查询历史视图。 */
export function HistoryView(props: ViewProps): React.ReactElement {
  const { api, t } = props
  const [entries, setEntries] = React.useState<HistoryEntry[]>([])
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<unknown>(null)
  const [reloadToken, setReloadToken] = React.useState(0)
  const [confirmClear, setConfirmClear] = React.useState(false)
  const [clearing, setClearing] = React.useState(false)

  // 每次刷新取最近 200 条；组件卸载或再次刷新时取消旧请求。
  React.useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    api.history({ limit: 200 }, { signal: controller.signal })
      .then(response => {
        if (!controller.signal.aborted) setEntries(response.entries)
      })
      .catch(loadError => {
        if (controller.signal.aborted) return
        if (loadError instanceof Error && loadError.name === 'AbortError') return
        setError(loadError)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [api, reloadToken])

  const reload = (): void => setReloadToken(value => value + 1)

  /** 清空全部历史（接口未给 connectionId 时清空全局）。 */
  const clearHistory = async (): Promise<void> => {
    if (clearing) return
    setClearing(true)
    try {
      // 契约 B：清空历史是全局危险操作，先签票据再执行。
      const body: Record<string, unknown> = {}
      const response = await runConfirmed(
        () => api.issueConfirmation(body, { kind: 'history-clear' }),
        ticket => api.clearHistory(undefined, undefined, { ticket }),
      )
      setEntries(response.entries)
      setConfirmClear(false)
      props.onToast('ok', t('historyCleared'))
    } catch (clearError) {
      props.onToast('error', errorText(clearError))
    } finally {
      setClearing(false)
    }
  }

  /** 把一条历史恢复成 SQL 标签（Redis / MongoDB 也按同样方式恢复成文本）。 */
  const openEntry = (entry: HistoryEntry): void => {
    props.onOpenTab({
      kind: 'sql',
      connectionId: entry.connectionId,
      connectionName: entry.connectionName,
      ...(entry.database === undefined ? {} : { database: entry.database }),
      ...(entry.schema === undefined ? {} : { schema: entry.schema }),
      title: entryTitle(entry),
      initialSql: entry.text,
    })
  }

  /** 历史行：时间、SQL / 命令、耗时、行数、成功 / 失败。 */
  const historyRow = (entry: HistoryEntry): React.ReactElement => {
    const time = new Date(entry.startedAt).toLocaleString()
    return (
      <div
        key={entry.id}
        className="dbc-history-row"
        style={{ gridTemplateColumns: '150px minmax(0, 1fr) 80px 80px max-content' }}
        role="button"
        tabIndex={0}
        title={entry.text}
        onClick={() => openEntry(entry)}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            openEntry(entry)
          }
        }}
      >
        <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
          <span className="dbc-nowrap">{time}</span>
          <span
            className="dbc-tree-meta"
            style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {entry.connectionName}{entry.database === undefined ? '' : ` · ${entry.database}`}
          </span>
        </span>
        <span className="dbc-history-sql">{entry.text}</span>
        <span className="dbc-nowrap">{formatDuration(entry.durationMs, t)}</span>
        <span className="dbc-nowrap">{t('rowCount', { count: entry.rowCount })}</span>
        <span style={{ display: 'inline-flex', justifyContent: 'flex-end', gap: 4 }}>
          {isHistoryTruncated(entry) ? <Badge tone="warn">{t('historyTruncated')}</Badge> : null}
          {entry.ok ? (
            <Badge><span style={{ color: 'var(--dsw-alias-state-success-primary, #16a34a)', display: 'inline-flex' }}><Icon name="check" size={12} /></span></Badge>
          ) : (
            <Badge tone="error">{t('failed')}</Badge>
          )}
        </span>
      </div>
    )
  }

  return (
    <div className="dbc-content">
      <div className="dbc-toolbar">
        <Icon name="history" />
        <strong>{t('historyTitle')}</strong>
        <Badge>{entries.length}</Badge>
        <span className="dbc-toolbar-spacer" />
        <Button size="small" loading={loading} onClick={reload}>
          <Icon name="refresh" size={12} />{t('refresh')}
        </Button>
        <Button
          size="small"
          variant="danger"
          disabled={entries.length === 0 || loading || clearing}
          onClick={() => setConfirmClear(true)}
        >
          <Icon name="trash" size={12} />{t('clearHistory')}
        </Button>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        {error === null ? null : <ErrorBanner error={error} retryLabel={t('retry')} onRetry={reload} />}
        {entries.length === 0 ? (
          loading
            ? <Loading label={t('loading')} />
            : error === null ? <EmptyState title={t('noHistory')} /> : null
        ) : entries.map(entry => historyRow(entry))}
      </div>

      {confirmClear ? (
        <ConfirmDialog
          title={t('historyTitle')}
          message={`${t('clearHistory')}?`}
          confirmLabel={t('clearHistory')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          danger
          Portal={props.Portal}
          onCancel={() => setConfirmClear(false)}
          onConfirm={() => { void clearHistory() }}
        />
      ) : null}
    </div>
  )
}
