/**
 * MongoDB 文档视图：过滤 / 排序查询、结果网格与文档增删改。
 *
 * 查询走 `mongoQuery`；写操作走 `mongoWrite`，需要连接开启「允许写操作」，
 * 服务端拒绝时按 `WRITES_DISABLED` 提示用户去打开开关。
 */

import React from 'react'
import type { ColumnMeta, MongoWriteOperation, ResultSet } from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import { ApiError, runConfirmed } from './api.ts'
import type { ViewProps } from './types.ts'
import { cellText, copyText, formatDuration, formatValue, type Translate } from './format.ts'
import { mongoReplaceToast } from './confirm-text.ts'
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorBanner,
  Field,
  Icon,
  Input,
  Loading,
  Modal,
  TextArea,
  errorText,
} from './ui.tsx'

/** 打开的文档详情。 */
interface DocumentDetail {
  /** 文档对象（EJSON 形态，`_id` 是写操作的过滤依据）。 */
  document: Record<string, unknown>
}

/** JSON 对象解析结果。 */
type JsonObjectResult = { ok: true; value: Record<string, unknown> } | { ok: false }

/** JSON 对象解析结果（排序）。 */
type SortResult = { ok: true; value: Record<string, number> } | { ok: false }

/** 解析 JSON 对象文本；空文本视作空对象，数组 / 标量视作非法。 */
function parseJsonObject(text: string): JsonObjectResult {
  const trimmed = text.trim()
  if (trimmed === '') return { ok: true, value: {} }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed) as unknown
  } catch {
    return { ok: false }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false }
  return { ok: true, value: parsed as Record<string, unknown> }
}

/** 解析排序 JSON：排序值只接受 1（升序）/ -1（降序）。 */
function parseSort(text: string): SortResult {
  const parsed = parseJsonObject(text)
  if (!parsed.ok) return { ok: false }
  const sort: Record<string, number> = {}
  for (const [field, direction] of Object.entries(parsed.value)) {
    if (direction !== 1 && direction !== -1) return { ok: false }
    sort[field] = direction
  }
  return { ok: true, value: sort }
}

/** 查询条数：夹在 1..1000 之间，非法输入回落到默认值。 */
function clampLimit(text: string): number {
  const parsed = Number.parseInt(text, 10)
  if (!Number.isInteger(parsed)) return LIMITS.toolDefaultRows
  return Math.min(Math.max(parsed, 1), LIMITS.toolMaxRows)
}

/** 把结果行按列名转回文档对象。 */
function rowToDocument(columns: readonly ColumnMeta[], row: readonly unknown[]): Record<string, unknown> {
  const document: Record<string, unknown> = {}
  columns.forEach((column, index) => {
    document[column.name] = row[index] ?? null
  })
  return document
}

/** 把值压成确认提示里的短文本。 */
function shorten(text: string, max = 120): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 覆盖写前的字段差异摘要（顶层字段）。 */
interface ReplacementSummary {
  added: string[]
  removed: string[]
  changed: string[]
}

/** 计算顶层字段差异；嵌套值整体算作一个字段的变化。 */
function replacementSummary(before: Record<string, unknown>, after: Record<string, unknown>): ReplacementSummary {
  const added: string[] = []
  const removed: string[] = []
  const changed: string[] = []
  for (const key of Object.keys(after)) {
    if (!Object.hasOwn(before, key)) added.push(key)
    else if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed.push(key)
  }
  for (const key of Object.keys(before)) {
    if (!Object.hasOwn(after, key)) removed.push(key)
  }
  return { added, removed, changed }
}

/** 请求是否因取消而失败。 */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** 覆盖写确认框的正文：_id + 顶层字段差异摘要。 */
function replacementMessage(summary: ReplacementSummary, document: Record<string, unknown>, t: Translate): string {
  const lines = [t('mongoReplaceHint'), `_id: ${formatValue(document._id, t)}`]
  if (summary.added.length > 0) lines.push(`+ ${t('mongoFieldsAdded')}: ${summary.added.join(', ')}`)
  if (summary.removed.length > 0) lines.push(`- ${t('mongoFieldsRemoved')}: ${summary.removed.join(', ')}`)
  if (summary.changed.length > 0) lines.push(`~ ${t('mongoFieldsChanged')}: ${summary.changed.join(', ')}`)
  return lines.join('\n')
}

/** MongoDB 文档视图。 */
export function MongoView(props: ViewProps): React.ReactElement {
  const { tab, api, t, onToast } = props
  const collection = tab.table ?? ''
  const database = tab.database
  const writesAllowed = props.connection?.allowWrites === true

  const [filterJson, setFilterJson] = React.useState('{}')
  const [sortJson, setSortJson] = React.useState('{}')
  const [limitText, setLimitText] = React.useState(String(LIMITS.toolDefaultRows))
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)
  const [result, setResult] = React.useState<ResultSet | null>(null)
  const [inputError, setInputError] = React.useState<string | null>(null)
  const [detail, setDetail] = React.useState<DocumentDetail | null>(null)
  const [editing, setEditing] = React.useState(false)
  const [draft, setDraft] = React.useState('')
  const [draftError, setDraftError] = React.useState<string | null>(null)
  const [insertOpen, setInsertOpen] = React.useState(false)
  const [insertDraft, setInsertDraft] = React.useState('{}')
  const [insertError, setInsertError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [pendingDelete, setPendingDelete] = React.useState<DocumentDetail | null>(null)
  const [pendingDiscard, setPendingDiscard] = React.useState<'detail' | 'insert' | null>(null)
  const [pendingReplace, setPendingReplace] = React.useState<{
    target: DocumentDetail
    document: Record<string, unknown>
    summary: ReplacementSummary
  } | null>(null)
  const querySeq = React.useRef(0)
  const queryAbort = React.useRef<AbortController | null>(null)

  /** 写操作失败的统一提示：写开关关闭时引导用户去打开。 */
  const reportWriteError = (writeError: unknown): void => {
    if (writeError instanceof ApiError && writeError.code === 'WRITES_DISABLED') {
      onToast('error', `${t('readonlyConnection')}：${t('allowWritesHint')}`)
      return
    }
    onToast('error', errorText(writeError))
  }

  /** 执行 find 查询；过滤 / 排序非法时只提示、不发请求。 */
  const runQuery = async (filterText: string, sortText: string, limitValue: string): Promise<void> => {
    const filter = parseJsonObject(filterText)
    if (!filter.ok) {
      setInputError(t('invalidJson'))
      return
    }
    const sort = parseSort(sortText)
    if (!sort.ok) {
      setInputError(t('invalidJson'))
      return
    }
    setInputError(null)
    queryAbort.current?.abort()
    const controller = new AbortController()
    queryAbort.current = controller
    const seq = querySeq.current + 1
    querySeq.current = seq
    setLoading(true)
    setError(null)
    try {
      const response = await api.mongoQuery({
        connectionId: tab.connectionId,
        database,
        operation: {
          op: 'find',
          collection,
          filter: filter.value,
          sort: sort.value,
          limit: clampLimit(limitValue),
        },
      }, { signal: controller.signal })
      if (querySeq.current !== seq) return
      setResult(response.result)
    } catch (queryError) {
      if (querySeq.current !== seq || isAbortError(queryError)) return
      setResult(null)
      setError(queryError)
    } finally {
      if (querySeq.current === seq) setLoading(false)
    }
  }

  React.useEffect(() => {
    setFilterJson('{}')
    setSortJson('{}')
    setLimitText(String(LIMITS.toolDefaultRows))
    setResult(null)
    setDetail(null)
    setEditing(false)
    setInsertOpen(false)
    setError(null)
    setInputError(null)
    queryAbort.current?.abort()
    void runQuery('{}', '{}', String(LIMITS.toolDefaultRows))
    // 只在切换到另一个 Mongo 标签时重置；runQuery 使用显式参数，不依赖状态。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id])

  React.useEffect(() => () => queryAbort.current?.abort(), [])

  /** 复制单元格文本。 */
  const copyCell = async (value: unknown): Promise<void> => {
    try {
      await copyText(cellText(value))
      onToast('ok', t('copied'))
    } catch (copyError) {
      onToast('error', errorText(copyError))
    }
  }

  /** 打开某行的文档详情。 */
  const openDetail = (rowIndex: number): void => {
    if (result === null) return
    const row = result.rows[rowIndex]
    if (row === undefined) return
    const document = rowToDocument(result.columns, row)
    setDetail({ document })
    setEditing(false)
    setDraftError(null)
    setDraft(JSON.stringify(document, null, 2))
  }

  /** 进入编辑态，草稿里放当前文档的完整 JSON。 */
  const beginEdit = (target: DocumentDetail): void => {
    setDraft(JSON.stringify(target.document, null, 2))
    setDraftError(null)
    setEditing(true)
  }

  /** 详情 / 新增弹窗里有未保存草稿时，关闭前确认。 */
  const detailDraftDirty = editing && detail !== null && draft !== JSON.stringify(detail.document, null, 2)
  const insertDraftDirty = insertOpen && insertDraft !== '{}'

  const closeDetail = (): void => {
    setDetail(null)
    setEditing(false)
    setDraftError(null)
  }

  const requestCloseDetail = (): void => {
    if (busy) return
    if (detailDraftDirty) setPendingDiscard('detail')
    else closeDetail()
  }

  const requestCloseInsert = (): void => {
    if (busy) return
    if (insertDraftDirty) setPendingDiscard('insert')
    else setInsertOpen(false)
  }

  /** 解析编辑结果，并弹出覆盖写确认（不直接写库）。 */
  const saveDocument = async (target: DocumentDetail): Promise<void> => {
    const parsed = parseJsonObject(draft)
    if (!parsed.ok) {
      setDraftError(t('invalidJson'))
      return
    }
    const id = target.document._id
    if (id === undefined) {
      setDraftError(`${t('required')}: _id`)
      return
    }
    const document = parsed.value
    if (document._id === undefined) document._id = id
    setDraftError(null)
    const summary = replacementSummary(target.document, document)
    if (summary.added.length === 0 && summary.removed.length === 0 && summary.changed.length === 0) {
      onToast('info', t('noDocumentChanges'))
      return
    }
    setPendingReplace({ target, document, summary })
  }

  /** 确认后用 replaceOne 整文档覆盖。 */
  const replaceDocument = async (): Promise<void> => {
    if (pendingReplace === null) return
    const id = pendingReplace.target.document._id
    const body: { connectionId: string; database?: string; operation: MongoWriteOperation } = {
      connectionId: tab.connectionId,
      database,
      operation: {
        op: 'replaceOne',
        collection,
        filter: { _id: id },
        document: pendingReplace.document,
      },
    }
    setBusy(true)
    try {
      // 契约 B / W5：整文档覆盖写属于不可逆操作，用户确认后先签票据再执行；
      // 服务端核验票据后会自行注入内部 confirm，请求体不再自带授权字段。
      const response = await runConfirmed(
        () => api.issueConfirmation(body, { kind: 'mongo-write' }),
        ticket => api.mongoWrite({ ...body, ticket }),
      )
      const toast = mongoReplaceToast(t, response.matched)
      onToast(toast.tone, toast.text)
      setPendingReplace(null)
      setDetail(null)
      setEditing(false)
      await runQuery(filterJson, sortJson, limitText)
    } catch (writeError) {
      reportWriteError(writeError)
    } finally {
      setBusy(false)
    }
  }

  /** 用 deleteOne 删除当前文档。 */
  const deleteDocument = async (target: DocumentDetail): Promise<void> => {
    const id = target.document._id
    if (id === undefined) {
      onToast('error', `${t('required')}: _id`)
      return
    }
    const body: { connectionId: string; database?: string; operation: MongoWriteOperation } = {
      connectionId: tab.connectionId,
      database,
      operation: { op: 'deleteOne' as const, collection, filter: { _id: id } },
    }
    setBusy(true)
    try {
      const response = await runConfirmed(
        () => api.issueConfirmation(body, { kind: 'mongo-write' }),
        ticket => api.mongoWrite({ ...body, ticket }),
      )
      onToast('ok', t('rowsAffected', { count: response.deleted }))
      setPendingDelete(null)
      setDetail(null)
      await runQuery(filterJson, sortJson, limitText)
    } catch (writeError) {
      reportWriteError(writeError)
    } finally {
      setBusy(false)
    }
  }

  /** 用 insertOne 新增文档。 */
  const insertDocument = async (): Promise<void> => {
    const parsed = parseJsonObject(insertDraft)
    if (!parsed.ok) {
      setInsertError(t('invalidJson'))
      return
    }
    setBusy(true)
    setInsertError(null)
    try {
      const response = await api.mongoWrite({
        connectionId: tab.connectionId,
        database,
        operation: { op: 'insertOne', collection, document: parsed.value },
      })
      onToast('ok', t('rowsAffected', { count: response.inserted }))
      setInsertOpen(false)
      setInsertDraft('{}')
      await runQuery(filterJson, sortJson, limitText)
    } catch (writeError) {
      reportWriteError(writeError)
    } finally {
      setBusy(false)
    }
  }

  /** 结果网格。 */
  const grid = result === null ? null : (
    <div className="dbc-grid-wrap">
      <table className="dbc-grid">
        <thead>
          <tr>
            <th className="dbc-rowno">#</th>
            {result.columns.map(column => (
              <th key={column.name} title={column.dataType}>{column.name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.rows.map((row, rowIndex) => (
            <tr key={rowIndex} style={{ cursor: 'pointer' }} onClick={() => openDetail(rowIndex)}>
              <td className="dbc-rowno">{rowIndex + 1}</td>
              {result.columns.map((column, columnIndex) => {
                const value = row[columnIndex]
                return (
                  <td
                    key={column.name}
                    className={value === null || value === undefined ? 'dbc-cell--null' : undefined}
                    title={t('copyCell')}
                    onClick={event => {
                      event.stopPropagation()
                      void copyCell(value)
                    }}
                  >
                    {formatValue(value, t)}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )

  return (
    <div className="dbc-content">
      <div className="dbc-toolbar">
        <strong className="dbc-mono">{collection}</strong>
        <Badge>{t('collection')}</Badge>
        {database === undefined ? null : <Badge>{database}</Badge>}
        {writesAllowed ? null : <Badge tone="warn">{t('readonlyConnection')}</Badge>}
        <Input
          className="dbc-mono"
          value={filterJson}
          spellCheck={false}
          placeholder={t('filterJson')}
          title={t('filterJson')}
          aria-label={t('filterJson')}
          style={{ width: 220 }}
          onChange={event => {
            setFilterJson(event.target.value)
            setInputError(null)
          }}
        />
        <Input
          className="dbc-mono"
          value={sortJson}
          spellCheck={false}
          placeholder={t('sortJson')}
          title={`${t('sortJson')} 1 / -1`}
          aria-label={t('sortJson')}
          style={{ width: 160 }}
          onChange={event => {
            setSortJson(event.target.value)
            setInputError(null)
          }}
        />
        <span className="dbc-muted">{t('limit')}</span>
        <Input
          type="number"
          min={1}
          max={LIMITS.toolMaxRows}
          value={limitText}
          title={`${t('limit')} ≤ ${LIMITS.toolMaxRows}`}
          aria-label={t('limit')}
          style={{ width: 72 }}
          onChange={event => {
            setLimitText(event.target.value)
            setInputError(null)
          }}
        />
        <Button variant="primary" loading={loading} onClick={() => { void runQuery(filterJson, sortJson, limitText) }}>
          <Icon name="play" />{t('run')}
        </Button>
        <Button loading={loading} onClick={() => { void runQuery(filterJson, sortJson, limitText) }}>
          <Icon name="refresh" />{t('refresh')}
        </Button>
        <span className="dbc-toolbar-spacer" />
        <Button disabled={!writesAllowed} onClick={() => { setInsertOpen(true); setInsertError(null) }}>
          <Icon name="plus" />{t('newDocument')}
        </Button>
      </div>

      {inputError === null ? null : <ErrorBanner error={inputError} tone="warn" />}
      {error === null ? null : (
        <ErrorBanner
          error={error}
          retryLabel={t('retry')}
          onRetry={() => { void runQuery(filterJson, sortJson, limitText) }}
        />
      )}

      {result === null ? (
        loading ? <Loading label={t('loading')} /> : <EmptyState title={t('queryResult')} hint={t('noRows')} />
      ) : (
        <>
          <div className="dbc-footer">
            <span>{t('rowCount', { count: result.rowCount })}</span>
            <span>{formatDuration(result.durationMs, t)}</span>
            {result.truncated ? <Badge tone="warn">{t('truncated')}</Badge> : null}
            {result.hasMore === true ? <Badge tone="warn">{t('loadMore')}</Badge> : null}
            <span className="dbc-grow" />
            <span className="dbc-hint">{t('ejsonHint')}</span>
          </div>
          {result.rows.length === 0 ? <EmptyState title={t('noRows')} /> : grid}
        </>
      )}

      {detail === null ? null : (
        <Modal
          title={editing ? t('editDocument') : t('document')}
          onClose={requestCloseDetail}
          wide
          closeLabel={t('close')}
          Portal={props.Portal}
          footer={editing ? (
            <>
              <Button onClick={() => { setEditing(false); setDraftError(null) }}>{t('cancel')}</Button>
              <Button
                variant="primary"
                loading={busy}
                disabled={!writesAllowed}
                onClick={() => { void saveDocument(detail) }}
              >{t('saveDocument')}</Button>
            </>
          ) : (
            <>
              <Button variant="danger" disabled={!writesAllowed} onClick={() => setPendingDelete(detail)}>
                <Icon name="trash" />{t('deleteDocument')}
              </Button>
              <span className="dbc-grow" />
              <Button disabled={!writesAllowed} onClick={() => beginEdit(detail)}>{t('editDocument')}</Button>
              <Button onClick={() => setDetail(null)}>{t('close')}</Button>
            </>
          )}
        >
          <div className="dbc-detail">
            <div className="dbc-detail-grid">
              <span className="dbc-detail-key">{t('collection')}</span>
              <span className="dbc-mono">{collection}</span>
              <span className="dbc-detail-key">_id</span>
              <span className="dbc-mono">{formatValue(detail.document._id, t)}</span>
            </div>
            {editing ? (
              <Field label={t('document')} htmlFor="dbc-mongo-document" hint={t('ejsonHint')} error={draftError}>
                <TextArea
                  id="dbc-mongo-document"
                  mono
                  rows={18}
                  value={draft}
                  spellCheck={false}
                  onChange={event => {
                    setDraft(event.target.value)
                    setDraftError(null)
                  }}
                />
              </Field>
            ) : (
              <pre className="dbc-code-block">{JSON.stringify(detail.document, null, 2)}</pre>
            )}
            {writesAllowed ? null : (
              <span className="dbc-hint">{t('readonlyConnection')}：{t('allowWritesHint')}</span>
            )}
          </div>
        </Modal>
      )}

      {pendingDelete === null ? null : (
        <ConfirmDialog
          title={t('deleteDocument')}
          message={`${t('deleteDocument')}\n${shorten(JSON.stringify(pendingDelete.document._id ?? null))}`}
          confirmLabel={t('delete')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          danger
          Portal={props.Portal}
          onCancel={() => setPendingDelete(null)}
          onConfirm={() => { void deleteDocument(pendingDelete) }}
        />
      )}

      {pendingReplace === null ? null : (
        <ConfirmDialog
          title={t('mongoReplaceTitle')}
          message={replacementMessage(pendingReplace.summary, pendingReplace.document, t)}
          confirmLabel={t('saveDocument')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          danger
          Portal={props.Portal}
          onCancel={() => setPendingReplace(null)}
          onConfirm={() => { void replaceDocument() }}
        />
      )}

      {pendingDiscard === null ? null : (
        <ConfirmDialog
          title={t('discardDraftTitle')}
          message={t('discardDraftHint')}
          confirmLabel={t('discardAndContinue')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          danger
          Portal={props.Portal}
          onCancel={() => setPendingDiscard(null)}
          onConfirm={() => {
            const target = pendingDiscard
            setPendingDiscard(null)
            if (target === 'detail') closeDetail()
            else setInsertOpen(false)
          }}
        />
      )}

      {insertOpen ? (
        <Modal
          title={t('newDocument')}
          onClose={requestCloseInsert}
          wide
          closeLabel={t('close')}
          Portal={props.Portal}
          footer={(
            <>
              <Button onClick={() => setInsertOpen(false)}>{t('cancel')}</Button>
              <Button
                variant="primary"
                loading={busy}
                disabled={!writesAllowed}
                onClick={() => { void insertDocument() }}
              >{t('saveDocument')}</Button>
            </>
          )}
        >
          <Field label={t('document')} htmlFor="dbc-mongo-insert" hint={t('ejsonHint')} error={insertError}>
            <TextArea
              id="dbc-mongo-insert"
              mono
              rows={14}
              value={insertDraft}
              spellCheck={false}
              onChange={event => {
                setInsertDraft(event.target.value)
                setInsertError(null)
              }}
            />
          </Field>
        </Modal>
      ) : null}
    </div>
  )
}
