/** SQL 视图：编辑器 + 只读执行 + 脚本执行（事务 / 遇错停止）+ 结果网格。 */

import React from 'react'
import type { ResultSet } from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import { ApiError, runConfirmed, type ScriptResponse } from './api.ts'
import type { ViewProps } from './types.ts'
import { formatDuration, readFileText } from './format.ts'
import {
  dangerousStatements,
  scriptBannerText,
  scriptConfirmSummaryLines,
  scriptRunOutcome,
} from './confirm-text.ts'
import { DataGrid } from './DataGrid.tsx'
import {
  Badge,
  Button,
  ErrorBanner,
  Icon,
  Loading,
  Modal,
} from './ui.tsx'

/** 脚本确认状态。 */
interface ScriptConfirm {
  statements: ScriptResponse['statements']
  dangerous: boolean
  useTransaction: boolean
  stopOnError: boolean
}

/** 请求是否因取消而失败。 */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** SQL 视图。 */
export function SqlView(props: ViewProps): React.ReactElement {
  const { tab, api, t, onToast, onDirtyChange } = props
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
  const runSeq = React.useRef(0)
  const fileRef = React.useRef<HTMLInputElement>(null)
  const editorRef = React.useRef<HTMLTextAreaElement>(null)

  React.useEffect(() => {
    setSql(tab.initialSql ?? '')
    setResult(null)
    setScript(null)
    setError(null)
    setConfirm(null)
  }, [tab.id, tab.initialSql])

  // SQL 草稿与打开标签时的文本不同即为 dirty；Panel 关闭标签前会确认。
  const dirty = sql !== (tab.initialSql ?? '')
  React.useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty])

  React.useEffect(() => () => controller.current?.abort(), [])

  /** 有选区时只执行选区（与编辑器提示一致），否则执行全文。 */
  const currentSql = (): string => {
    const editor = editorRef.current
    if (editor !== null) {
      const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd).trim()
      if (selected !== '') return selected
    }
    return sql.trim()
  }

  /** 开启一次新的请求；旧请求被取消，序号保证只有最新响应能写状态。 */
  const beginRun = (): { seq: number; signal: AbortSignal } => {
    controller.current?.abort()
    const next = new AbortController()
    controller.current = next
    const seq = runSeq.current + 1
    runSeq.current = seq
    return { seq, signal: next.signal }
  }

  const runQuery = async (): Promise<void> => {
    const text = currentSql()
    if (text === '') return
    const { seq, signal } = beginRun()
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
      }, { signal })
      if (runSeq.current !== seq) return
      setResult(response.result)
    } catch (runError) {
      if (runSeq.current !== seq || isAbortError(runError)) {
        if (isAbortError(runError) && runSeq.current === seq) onToast('info', t('cancel'))
        return
      }
      setResult(null)
      setError(runError)
    } finally {
      // 旧请求不得提前复位新请求的 running。
      if (runSeq.current === seq) setRunning(false)
    }
  }

  /**
   * 执行脚本。
   *
   * `snapshot` 是用户点确认那一刻的取值：执行时必须用它而不是实时 state，
   * 否则确认框里展示的「事务 / 遇错停止」可能和真正执行的不一致（E-5 / 契约 D）。
   */
  const executeScript = async (confirmed: boolean, snapshot?: ScriptConfirm): Promise<void> => {
    const text = currentSql()
    if (text === '') return
    const { seq, signal } = beginRun()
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
        }, { signal })
        if (runSeq.current !== seq) return
        const dangerous = preview.statements.some(item => item.statementClass === 'dangerous')
        setConfirm({ statements: preview.statements, dangerous, useTransaction, stopOnError })
        return
      }
      const useTx = snapshot?.useTransaction ?? useTransaction
      const stop = snapshot?.stopOnError ?? stopOnError
      const body: Record<string, unknown> = {
        connectionId: tab.connectionId,
        database: tab.database,
        schema: tab.schema,
        sql: text,
        useTransaction: useTx,
        stopOnError: stop,
      }
      // 契约 B：危险脚本先签票据再执行；普通脚本仍直接执行（服务端只对危险脚本要求票据）。
      const confirmedRun = (): Promise<ScriptResponse> => runConfirmed(
        () => api.issueConfirmation(body, { kind: 'script', signal }),
        ticket => api.script({ ...body, ticket }, { signal }),
      )
      let response: ScriptResponse
      if (snapshot?.dangerous === true) {
        response = await confirmedRun()
      } else {
        try {
          response = await api.script(body, { signal })
        } catch (scriptFailure) {
          // 服务端还有一类「未分类为 dangerous 但仍要票据」的脚本（如 SQLite ATTACH）：
          // 用户已经在确认框点过执行，这里按契约 B 自动补签一次即可。
          if (scriptFailure instanceof ApiError && scriptFailure.code === 'CONFIRM_REQUIRED') {
            response = await confirmedRun()
          } else {
            throw scriptFailure
          }
        }
      }
      if (runSeq.current !== seq) return
      setScript(response)
      setResult(null)
      setConfirm(null)
      const failed = response.results?.find(item => item.ok === false)
      if (scriptRunOutcome(response) !== 'ok') onToast('error', failed?.error?.message ?? t('failed'))
      else onToast('ok', t('statementCount', { count: response.statements.length }))
    } catch (scriptError) {
      if (runSeq.current !== seq) return
      if (isAbortError(scriptError)) {
        onToast('info', t('cancel'))
        return
      }
      setResult(null)
      setScript(null)
      setError(scriptError)
      setConfirm(null)
    } finally {
      if (runSeq.current === seq) setRunning(false)
    }
  }

  const resultView = (): React.ReactElement => {
    if (script !== null) {
      const outcome = scriptRunOutcome(script)
      return (
        <div className="dbc-detail">
          <div
            className={`dbc-banner${outcome === 'rolled-back' ? ' dbc-banner--warn' : outcome === 'ok' ? ' dbc-banner--ok' : ''}`}
            role={outcome === 'irreversible' ? 'alert' : 'status'}
          >
            <div className="dbc-banner-body">{scriptBannerText(t, script)}</div>
          </div>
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
          {/* 被 maxRows 截断时服务端会置 hasMore：没有这个徽标，用户会以为这就是全部结果。 */}
          {result.hasMore === true ? <Badge tone="warn">{t('loadMore')}</Badge> : null}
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
            setSql(await readFileText(file, t))
          }}
        />
        <Button loading={running} onClick={() => { void runQuery() }} variant="primary"><Icon name="play" />{t('run')}</Button>
        <Button loading={running} onClick={() => { void executeScript(false) }}>{t('executeScript')}</Button>
        {running ? <Button onClick={() => controller.current?.abort()}>{t('cancelRun')}</Button> : null}
      </div>
      <div className="dbc-split-view">
        <div className="dbc-editor-pane">
          <textarea
            ref={editorRef}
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
          closeLabel={t('close')}
          Portal={props.Portal}
          footer={(
            <>
              <Button onClick={() => setConfirm(null)}>{t('cancel')}</Button>
              <Button
                variant={confirm.dangerous ? 'danger' : 'primary'}
                loading={running}
                onClick={() => { void executeScript(true, confirm) }}
              >{t('execute')}</Button>
            </>
          )}
        >
          <div className="dbc-detail" style={{ marginBottom: 8 }}>
            {scriptConfirmSummaryLines(t, confirm).map((line, index) => (
              <div
                key={line}
                className={index === 2 ? 'dbc-warning-mark' : 'dbc-mono'}
                style={{ fontSize: 12 }}
              >{line}</div>
            ))}
          </div>
          <div className="dbc-hint" style={{ marginBottom: 8 }}>{t('confirmDangerHint')}</div>
          <pre className="dbc-code-block">
            {confirm.statements.map((item, index) => `${index + 1}. [${item.statementClass}] ${item.sql}`).join('\n')}
          </pre>
          {confirm.dangerous ? (
            <>
              <div className="dbc-hint" style={{ margin: '8px 0' }}>{t('scriptDangerousStatements')}</div>
              <pre className="dbc-code-block">
                {dangerousStatements(confirm.statements).map((item, index) => `${index + 1}. ${item.sql}`).join('\n')}
              </pre>
            </>
          ) : null}
        </Modal>
      ) : null}

      {cell !== null ? (
        <Modal
          title={cell.columns[cell.index]?.name ?? t('viewCell')}
          onClose={() => setCell(null)}
          closeLabel={t('close')}
          Portal={props.Portal}
          footer={<Button onClick={() => setCell(null)}>{t('close')}</Button>}
        >
          <pre className="dbc-code-block">{JSON.stringify(cell.row[cell.index], null, 2)}</pre>
        </Modal>
      ) : null}
    </div>
  )
}
