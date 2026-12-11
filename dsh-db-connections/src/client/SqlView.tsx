/** SQL 视图：编辑器 + 只读执行 + 脚本执行（事务 / 遇错停止）+ 结果网格。 */

import React from 'react'
import type { ResultSet } from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import type { ScriptResponse } from './api.ts'
import type { ViewProps } from './types.ts'
import { formatDuration, readFileText } from './format.ts'
import { DataGrid } from './DataGrid.tsx'
import {
  Badge,
  Button,
  ConfirmDialog,
  ErrorBanner,
  errorText,
  Field,
  Icon,
  Loading,
  Modal,
  Select,
} from './ui.tsx'

/** 脚本确认状态。 */
interface ScriptConfirm {
  statements: ScriptResponse['statements']
  dangerous: boolean
  useTransaction: boolean
  stopOnError: boolean
}

/** SQL 视图。 */
export function SqlView(props: ViewProps): React.ReactElement {
  const { tab, api, t, onToast } = props
  const [sql, setSql] = React.useState(tab.initialSql ?? '')
  const [running, setRunning] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)
  const [result, setResult] = React.useState<ResultSet | null>(null)
  const [script, setScript] = React.useState<ScriptResponse | null>(null)
  const [useTransaction, setUseTransaction] = React.useState(true)
  const [stopOnError, setStopOnError] = React.useState(true)
  const [confirm, setConfirm] = React.useState<ScriptConfirm | null>(null)
  const [cell, setCell] = React.useState<{ columns: ResultSet['columns']; row: unknown[]; index: number } | null>(null)
  const controller = React.useRef<AbortController | null>(null)
  const fileRef = React.useRef<HTMLInputElement>(null)

  React.useEffect(() => {
    setSql(tab.initialSql ?? '')
    setResult(null)
    setScript(null)
    setError(null)
  }, [tab.id, tab.initialSql])

  const runQuery = async (): Promise<void> => {
    const text = sql.trim()
    if (text === '') return
    controller.current?.abort()
    controller.current = new AbortController()
    setRunning(true)
    setError(null)
    setScript(null)
    try {
      const response = await api.query({
        connectionId: tab.connectionId,
        database: tab.database,
        schema: tab.schema,
        sql: text,
        maxRows: LIMITS.uiMaxRows,
      }, { signal: controller.current.signal })
      setResult(response.result)
    } catch (runError) {
      if (runError instanceof Error && runError.name === 'AbortError') onToast('info', t('cancel'))
      else setError(runError)
    } finally {
      setRunning(false)
    }
  }

  const executeScript = async (confirmed: boolean): Promise<void> => {
    const text = sql.trim()
    if (text === '') return
    setRunning(true)
    setError(null)
    try {
      if (!confirmed) {
        const preview = await api.script({
          connectionId: tab.connectionId,
          database: tab.database,
          schema: tab.schema,
          sql: text,
          dryRun: true,
        })
        const dangerous = preview.statements.some(item => item.statementClass === 'dangerous')
        setConfirm({ statements: preview.statements, dangerous, useTransaction, stopOnError })
        return
      }
      const response = await api.script({
        connectionId: tab.connectionId,
        database: tab.database,
        schema: tab.schema,
        sql: text,
        useTransaction,
        stopOnError,
        confirm: true,
      })
      setScript(response)
      setResult(null)
      setConfirm(null)
      const failed = response.results?.find(item => item.ok === false)
      if (failed !== undefined) onToast('error', failed.error?.message ?? t('failed'))
      else onToast('ok', t('statementCount', { count: response.statements.length }))
    } catch (scriptError) {
      setError(scriptError)
      setConfirm(null)
    } finally {
      setRunning(false)
    }
  }

  const resultView = (): React.ReactElement => {
    if (script !== null) {
      return (
        <div className="dbc-detail">
          <div className="dbc-kv">
            <Badge>{t('statementCount', { count: script.statements.length })}</Badge>
            {script.useTransaction === true ? <Badge>{t('useTransaction')}</Badge> : null}
          </div>
          <table className="dbc-preview-table">
            <thead>
              <tr>
                <th>#</th>
                <th>{t('statements')}</th>
                <th>{t('result')}</th>
                <th>{t('duration')}</th>
              </tr>
            </thead>
            <tbody>
              {(script.results ?? []).map(item => (
                <tr key={item.index}>
                  <td>{item.index + 1}</td>
                  <td className="dbc-mono">{script.statements[item.index]?.sql ?? ''}</td>
                  <td>
                    {item.ok
                      ? item.affectedRows === undefined
                        ? t('rowCount', { count: item.rowCount ?? 0 })
                        : t('rowsAffected', { count: item.affectedRows })
                      : <span style={{ color: 'var(--dsw-alias-state-error-primary, #d93026)' }}>{item.error?.message}</span>}
                  </td>
                  <td>{formatDuration(item.durationMs, t)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    }
    if (result === null) {
      return <div className="dbc-empty"><p className="dbc-empty-title">{t('result')}</p></div>
    }
    return (
      <>
        <div className="dbc-footer">
          <span>{t('rowCount', { count: result.rowCount })}</span>
          <span>{formatDuration(result.durationMs, t)}</span>
          {result.truncated ? <Badge tone="warn">{t('truncated')}</Badge> : null}
        </div>
        <DataGrid
          columns={result.columns}
          rows={result.rows}
          t={t}
          rowNumbers
          onCellClick={(rowIndex, columnIndex) => setCell({ columns: result.columns, row: result.rows[rowIndex] ?? [], index: columnIndex })}
          emptyText={t('noRows')}
        />
      </>
    )
  }

  return (
    <div className="dbc-content">
      <div className="dbc-toolbar">
        <strong>{tab.connectionName}</strong>
        {tab.database === undefined ? null : <Badge>{tab.database}</Badge>}
        {tab.schema === undefined ? null : <Badge>{tab.schema}</Badge>}
        <span className="dbc-toolbar-spacer" />
        <label className="dbc-checkbox">
          <input type="checkbox" checked={useTransaction} onChange={event => setUseTransaction(event.target.checked)} />
          {t('useTransaction')}
        </label>
        <label className="dbc-checkbox">
          <input type="checkbox" checked={stopOnError} onChange={event => setStopOnError(event.target.checked)} />
          {t('stopOnError')}
        </label>
        <Button onClick={() => fileRef.current?.click()}><Icon name="upload" />{t('openFile')}</Button>
        <input
          ref={fileRef}
          type="file"
          accept=".sql,text/plain"
          className="dbc-file-input"
          onChange={async event => {
            const file = event.target.files?.[0]
            if (file === undefined) return
            setSql(await readFileText(file))
          }}
        />
        <Button loading={running} onClick={() => { void runQuery() }} variant="primary"><Icon name="play" />{t('run')}</Button>
        <Button loading={running} onClick={() => { void executeScript(false) }}>{t('executeScript')}</Button>
        {running ? <Button onClick={() => controller.current?.abort()}>{t('cancelRun')}</Button> : null}
      </div>
      <div className="dbc-split-view">
        <div className="dbc-editor-pane">
          <textarea
            className="dbc-editor"
            value={sql}
            spellCheck={false}
            placeholder={t('editorPlaceholder')}
            onChange={event => setSql(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                void runQuery()
              }
            }}
          />
        </div>
        <div className="dbc-result-pane">
          {error === null ? null : <ErrorBanner error={error} />}
          {running && result === null ? <Loading label={t('running')} /> : resultView()}
        </div>
      </div>

      {confirm !== null ? (
        <Modal
          title={t('confirmDangerTitle')}
          onClose={() => setConfirm(null)}
          wide
          Portal={props.Portal}
          footer={(
            <>
              <Button onClick={() => setConfirm(null)}>{t('cancel')}</Button>
              <Button
                variant={confirm.dangerous ? 'danger' : 'primary'}
                loading={running}
                onClick={() => { void executeScript(true) }}
              >{t('execute')}</Button>
            </>
          )}
        >
          <div className="dbc-hint" style={{ marginBottom: 8 }}>{t('confirmDangerHint')}</div>
          <pre className="dbc-code-block">
            {confirm.statements.map((item, index) => `${index + 1}. [${item.statementClass}] ${item.sql}`).join('\n')}
          </pre>
        </Modal>
      ) : null}

      {cell !== null ? (
        <Modal
          title={cell.columns[cell.index]?.name ?? t('viewCell')}
          onClose={() => setCell(null)}
          Portal={props.Portal}
          footer={<Button onClick={() => setCell(null)}>{t('close')}</Button>}
        >
          <pre className="dbc-code-block">{JSON.stringify(cell.row[cell.index], null, 2)}</pre>
        </Modal>
      ) : null}
    </div>
  )
}
