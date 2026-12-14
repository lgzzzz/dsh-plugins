/** 表数据视图：分页、排序、筛选、行内编辑、增删行、导入导出。 */

import React from 'react'
import type { TableDescription, TableFilter, TableSort } from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import { runConfirmed, type RowWriteResponse, type TablePageResponse } from './api.ts'
import type { ViewProps } from './types.ts'
import { downloadText, formatDuration, primaryKeyColumnNames, readFileText, timestampSuffix } from './format.ts'
import { buildDeleteRowsMessage, deleteRowsToast } from './confirm-text.ts'
import { toCsv, toJson, toSqlInsert } from './export-formats.ts'
import { importErrorsNotice, summarizeImportErrors } from './import-error-text.ts'
import { DataGrid, type CellPosition } from './DataGrid.tsx'
import {
  Badge,
  Button,
  ConfirmDialog,
  ErrorBanner,
  errorText,
  Field,
  Icon,
  Input,
  Loading,
  Modal,
  Select,
  TextArea,
} from './ui.tsx'

/** 对话框状态。 */
type Dialog =
  | { kind: 'cell'; rowIndex: number; columnIndex: number }
  | { kind: 'preview'; title: string; statements: { sql: string; params: unknown[] }[]; apply: () => Promise<void> }
  | { kind: 'insert' }
  | { kind: 'delete' }
  | { kind: 'import' }
  | null

/** 待保存的一行修改：主键是编辑时刻的快照，与当前页的行号无关。 */
interface PendingRow {
  /** 编辑时刻的主键值。 */
  key: Record<string, unknown>
  /** 列名 → 新值。 */
  changes: Record<string, unknown>
}

/** 保存 / 导入失败的行。 */
interface RowError {
  label: string
  message: string
}

/** 导出格式。 */
type ExportFormat = 'csv' | 'json' | 'sql'

/** 筛选运算符。 */
const OPERATORS: TableFilter['operator'][] = ['=', '!=', '>', '>=', '<', '<=', 'LIKE', 'IS NULL', 'IS NOT NULL']

/** 请求是否因取消而失败。 */
function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** 主键快照的展示文本。 */
function describeKey(key: Record<string, unknown>): string {
  try {
    return JSON.stringify(key)
  } catch {
    return String(key)
  }
}

/** 参数值展示文本。 */
function describeParams(params: readonly unknown[]): string {
  try {
    return JSON.stringify(params)
  } catch {
    return String(params)
  }
}

/** 数据视图。 */
export function DataView(props: ViewProps): React.ReactElement {
  const { tab, api, t, onToast, onDirtyChange } = props
  const [data, setData] = React.useState<TablePageResponse | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<unknown>(null)
  const [page, setPage] = React.useState(1)
  const [pageSize, setPageSize] = React.useState<number>(LIMITS.defaultPageSize)
  const [sort, setSort] = React.useState<TableSort | undefined>()
  /** 筛选草稿（界面里正在编辑的）；点「应用」才成为 appliedFilters 并触发请求。 */
  const [filterDraft, setFilterDraft] = React.useState<TableFilter[]>([])
  const [appliedFilters, setAppliedFilters] = React.useState<TableFilter[]>([])
  const [showFilters, setShowFilters] = React.useState(false)
  const [selected, setSelected] = React.useState<Set<number>>(new Set())
  /** 权威的未保存修改：主键快照 → 行修改。 */
  const [changes, setChanges] = React.useState<Record<string, PendingRow>>({})
  const [structure, setStructure] = React.useState<TableDescription | null>(null)
  const [structureError, setStructureError] = React.useState<unknown>(null)
  const [structureToken, setStructureToken] = React.useState(0)
  const [dialog, setDialog] = React.useState<Dialog>(null)
  const [busy, setBusy] = React.useState(false)
  const [applyError, setApplyError] = React.useState<string | null>(null)
  const [saveErrors, setSaveErrors] = React.useState<RowError[]>([])
  /** 导入错误被截断时的「另有 N 条」提示；null 表示没有隐藏项。 */
  const [importNotice, setImportNotice] = React.useState<string | null>(null)
  const [confirmDiscard, setConfirmDiscard] = React.useState<{ run: () => void } | null>(null)
  const [activeCell, setActiveCell] = React.useState<CellPosition | null>(null)
  const [exportOpen, setExportOpen] = React.useState(false)
  const [insertText, setInsertText] = React.useState('{}')
  const [insertError, setInsertError] = React.useState<string | null>(null)
  const [importState, setImportState] = React.useState<{ format: 'csv' | 'json'; header: boolean; text: string; mapping: string; fileName: string }>({
    format: 'csv', header: true, text: '', mapping: '', fileName: '',
  })
  const fileRef = React.useRef<HTMLInputElement>(null)
  const exportRef = React.useRef<HTMLDivElement>(null)
  const loadSeq = React.useRef(0)
  const loadAbort = React.useRef<AbortController | null>(null)

  const load = React.useCallback(async (): Promise<void> => {
    const seq = loadSeq.current + 1
    loadSeq.current = seq
    loadAbort.current?.abort()
    const controller = new AbortController()
    loadAbort.current = controller
    setLoading(true)
    setError(null)
    try {
      const result = await api.rows({
        connectionId: tab.connectionId,
        database: tab.database,
        schema: tab.schema,
        table: tab.table ?? '',
        page,
        pageSize,
        ...(sort === undefined ? {} : { sort }),
        ...(appliedFilters.length === 0 ? {} : { filters: appliedFilters }),
      }, { signal: controller.signal })
      if (loadSeq.current !== seq) return
      setData(result)
      setSelected(new Set())
    } catch (loadError) {
      if (loadSeq.current !== seq || isAbortError(loadError)) return
      setData(null)
      setError(loadError)
    } finally {
      if (loadSeq.current === seq) setLoading(false)
    }
  }, [api, tab.connectionId, tab.database, tab.schema, tab.table, page, pageSize, sort, appliedFilters])

  React.useEffect(() => {
    void load()
    return () => loadAbort.current?.abort()
  }, [load])

  // 导出菜单：点击外部或按 Esc 关闭。
  React.useEffect(() => {
    if (!exportOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      if (exportRef.current?.contains(event.target as Node) === true) return
      setExportOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setExportOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [exportOpen])

  // 结构单独加载：失败时显式报错，不能伪装成「该表没有主键」。
  React.useEffect(() => {
    const controller = new AbortController()
    setStructure(null)
    setStructureError(null)
    void api.describe({
      connectionId: tab.connectionId,
      database: tab.database,
      schema: tab.schema,
      table: tab.table ?? '',
    }, { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setStructure(result.description)
    }).catch(describeError => {
      if (controller.signal.aborted || isAbortError(describeError)) return
      setStructureError(describeError)
    })
    return () => controller.abort()
  }, [api, tab.connectionId, tab.database, tab.schema, tab.table, structureToken])

  const primaryKey = React.useMemo(
    () => primaryKeyColumnNames(structure?.columns),
    [structure],
  )
  const columnIndexByName = React.useMemo(() => {
    const map = new Map<string, number>()
    ;(data?.columns ?? []).forEach((column, index) => map.set(column.name, index))
    return map
  }, [data])
  const editable = props.connection?.allowWrites === true && primaryKey.length > 0 && structureError === null

  const columnNames = data?.columns.map(column => column.name) ?? []

  /** 某一行的主键快照（取当前已加载的数据）。 */
  const rowKey = (rowIndex: number): Record<string, unknown> => {
    if (data === null) return {}
    const row = data.rows[rowIndex] ?? []
    const key: Record<string, unknown> = {}
    for (const name of primaryKey) {
      const index = columnIndexByName.get(name)
      if (index !== undefined) key[name] = row[index] ?? null
    }
    return key
  }

  /** 主键快照的稳定 key；翻页 / 排序后仍然指向同一行。 */
  const signatureOfRow = React.useCallback((rowIndex: number): string => {
    if (data === null || primaryKey.length === 0) return ''
    const row = data.rows[rowIndex] ?? []
    return JSON.stringify(primaryKey.map(name => {
      const index = columnIndexByName.get(name)
      return index === undefined ? null : row[index] ?? null
    }))
  }, [columnIndexByName, data, primaryKey])

  /** 保存时真正使用的行：主键取编辑时刻的快照。 */
  const pendingRows = (): { signature: string; key: Record<string, unknown>; changes: Record<string, unknown>; label: string }[] => (
    Object.entries(changes).map(([signature, row]) => ({
      signature,
      key: row.key,
      changes: row.changes,
      label: describeKey(row.key),
    }))
  )

  const pendingCellCount = Object.values(changes).reduce((sum, row) => sum + Object.keys(row.changes).length, 0)
  const pendingRowCount = Object.keys(changes).length

  const dirty = pendingRowCount > 0
  React.useEffect(() => {
    onDirtyChange?.(dirty)
  }, [dirty])

  /** 有未保存修改时先确认；确认后丢弃修改再执行动作。 */
  const guardPending = (action: () => void): void => {
    if (pendingRowCount === 0) {
      action()
      return
    }
    setConfirmDiscard({ run: action })
  }

  const discardAndRun = (): void => {
    const action = confirmDiscard?.run
    setConfirmDiscard(null)
    setChanges({})
    setActiveCell(null)
    action?.()
  }

  const editCell = (rowIndex: number, columnName: string, value: unknown): void => {
    if (data === null || structure === null) return
    const signature = signatureOfRow(rowIndex)
    if (signature === '') return
    const snapshot = rowKey(rowIndex)
    setChanges(previous => {
      const existing = previous[signature]
      return {
        ...previous,
        [signature]: {
          key: existing?.key ?? snapshot,
          changes: { ...(existing?.changes ?? {}), [columnName]: value },
        },
      }
    })
  }

  /** 每行待显示的修改：按当前页行的主键快照匹配。 */
  const editsByRow = React.useMemo(() => {
    const map: Record<number, Record<string, unknown>> = {}
    if (data === null) return map
    data.rows.forEach((_, index) => {
      const pending = changes[signatureOfRow(index)]
      if (pending !== undefined) map[index] = pending.changes
    })
    return map
  }, [changes, data, signatureOfRow])

  const replaceList = async (items: ReturnType<typeof pendingRows>): Promise<void> => {
    setApplyError(null)
    setSaveErrors([])
    setImportNotice(null)
    const failed: RowError[] = []
    const failedSignatures = new Set<string>()
    let succeeded = 0
    for (const item of items) {
      try {
        await api.updateRow({
          connectionId: tab.connectionId,
          database: tab.database,
          schema: tab.schema,
          table: tab.table,
          key: item.key,
          changes: item.changes,
        })
        succeeded += 1
      } catch (rowError) {
        failed.push({ label: item.label, message: errorText(rowError) })
        failedSignatures.add(item.signature)
      }
    }
    // 成功的行从待保存里移除；失败的行保留，方便直接重试。
    setChanges(previous => {
      const next: Record<string, PendingRow> = {}
      for (const [signature, value] of Object.entries(previous)) {
        if (failedSignatures.has(signature)) next[signature] = value
      }
      return next
    })
    setDialog(null)
    setSaveErrors(failed)
    if (failed.length === 0) onToast('ok', t('rowsAffected', { count: succeeded }))
    else onToast('error', t('savePartial', { failed: failed.length, total: items.length }))
    await load()
  }

  const saveChanges = async (): Promise<void> => {
    if (data === null) return
    const items = pendingRows()
    if (items.length === 0) return
    setBusy(true)
    setApplyError(null)
    setSaveErrors([])
    setImportNotice(null)
    try {
      const statements: { sql: string; params: unknown[] }[] = []
      for (const item of items) {
        const preview = await api.updateRow({
          connectionId: tab.connectionId,
          database: tab.database,
          schema: tab.schema,
          table: tab.table,
          key: item.key,
          changes: item.changes,
          dryRun: true,
        })
        statements.push(...(preview.statements ?? []))
      }
      setDialog({
        kind: 'preview',
        title: t('saveChanges'),
        statements,
        apply: () => replaceList(items),
      })
    } catch (saveError) {
      onToast('error', errorText(saveError))
    } finally {
      setBusy(false)
    }
  }

  const deleteSelected = async (): Promise<void> => {
    if (data === null) return
    const indexes = [...selected]
    const keys = indexes.map(rowIndex => rowKey(rowIndex))
    const removed = new Set(indexes.map(rowIndex => signatureOfRow(rowIndex)))
    const body: Record<string, unknown> = {
      connectionId: tab.connectionId,
      database: tab.database,
      schema: tab.schema,
      table: tab.table,
      keys,
    }
    setBusy(true)
    try {
      // 契约 B：批量删除（>1 个主键）必须先签票据；单行删除不需要二次确认。
      let response: RowWriteResponse
      if (keys.length > 1) {
        response = await runConfirmed(
          () => api.issueConfirmation(body, { kind: 'rows-write' }),
          ticket => api.deleteRow({ ...body, ticket }),
        )
      } else {
        response = await api.deleteRow(body)
      }
      setChanges(previous => {
        const next: Record<string, PendingRow> = {}
        for (const [signature, value] of Object.entries(previous)) {
          if (!removed.has(signature)) next[signature] = value
        }
        return next
      })
      const toast = deleteRowsToast(t, keys.length, response.affectedRows)
      onToast(toast.tone, toast.text)
      setDialog(null)
      await load()
    } catch (deleteError) {
      onToast('error', errorText(deleteError))
    } finally {
      setBusy(false)
    }
  }

  const insertRow = async (): Promise<void> => {
    setInsertError(null)
    let values: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(insertText)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(t('invalidJson'))
      }
      values = parsed as Record<string, unknown>
    } catch (parseError) {
      setInsertError(parseError instanceof Error ? parseError.message : String(parseError))
      return
    }
    setBusy(true)
    try {
      const preview = await api.insertRow({
        connectionId: tab.connectionId,
        database: tab.database,
        schema: tab.schema,
        table: tab.table,
        values,
        dryRun: true,
      })
      setApplyError(null)
      setDialog({
        kind: 'preview',
        title: t('insertRow'),
        statements: preview.statements ?? [],
        apply: async () => {
          await api.insertRow({
            connectionId: tab.connectionId,
            database: tab.database,
            schema: tab.schema,
            table: tab.table,
            values,
          })
          setDialog(null)
          onToast('ok', t('rowsAffected', { count: 1 }))
          await load()
        },
      })
    } catch (insertFailure) {
      setInsertError(errorText(insertFailure))
    } finally {
      setBusy(false)
    }
  }

  const importRows = async (dryRun: boolean): Promise<void> => {
    setBusy(true)
    try {
      let mapping: Record<string, unknown> | undefined
      if (importState.mapping.trim() !== '') {
        const parsed: unknown = JSON.parse(importState.mapping)
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(t('invalidJson'))
        mapping = parsed as Record<string, unknown>
      }
      const result = await api.importRows({
        connectionId: tab.connectionId,
        database: tab.database,
        schema: tab.schema,
        table: tab.table,
        format: importState.format,
        text: importState.text,
        header: importState.header,
        ...(mapping === undefined ? {} : { mapping }),
        dryRun,
      })
      if (dryRun) {
        setApplyError(null)
        setDialog({
          kind: 'preview',
          title: `${t('importPreview')} · ${t('rowCount', { count: result.total })}`,
          statements: (result.preview ?? []).map((row, index) => ({
            sql: `-- ${index + 1}: ${row.map(value => (value === null ? 'NULL' : String(value))).join(' | ')}`,
            params: row,
          })),
          apply: async () => {
            const applied = await api.importRows({
              connectionId: tab.connectionId,
              database: tab.database,
              schema: tab.schema,
              table: tab.table,
              format: importState.format,
              text: importState.text,
              header: importState.header,
              ...(mapping === undefined ? {} : { mapping }),
              dryRun: false,
            })
            // 只渲染前 N 条；剩下的条数（含宿主侧截断）必须显式提示，不能静默丢弃。
            const summary = summarizeImportErrors(applied)
            const shown = (applied.errors ?? []).slice(0, summary.shown)
            setSaveErrors(shown.map(item => ({
              label: t('rowNumber', { row: item.row }),
              message: item.message,
            })))
            setImportNotice(importErrorsNotice(t, applied))
            setDialog(null)
            onToast('ok', t('imported', { count: applied.inserted ?? applied.total }))
            await load()
          },
        })
      }
    } catch (importError) {
      onToast('error', errorText(importError))
    } finally {
      setBusy(false)
    }
  }

  const exportData = async (format: ExportFormat, all: boolean): Promise<void> => {
    if (data === null) return
    setExportOpen(false)
    setBusy(true)
    try {
      let columns = data.columns
      let rows = data.rows
      if (all) {
        // 整表导出固定从第 1 页开始，不能拼接「当前页之后」的分页。
        const collected: unknown[][] = []
        let nextPage = 1
        while (collected.length < LIMITS.exportMaxRows) {
          const result = await api.rows({
            connectionId: tab.connectionId,
            database: tab.database,
            schema: tab.schema,
            table: tab.table ?? '',
            page: nextPage,
            pageSize: 500,
            ...(sort === undefined ? {} : { sort }),
            ...(appliedFilters.length === 0 ? {} : { filters: appliedFilters }),
          })
          columns = result.columns
          collected.push(...result.rows)
          if (result.hasMore !== true || result.rows.length === 0) break
          nextPage += 1
        }
        rows = collected.slice(0, LIMITS.exportMaxRows)
        if (collected.length >= LIMITS.exportMaxRows) onToast('info', t('exportLimit', { count: LIMITS.exportMaxRows }))
      }
      const base = `${tab.table ?? 'result'}-${timestampSuffix()}`
      if (format === 'csv') downloadText(`${base}.csv`, toCsv(columns, rows), 'text/csv')
      else if (format === 'json') downloadText(`${base}.json`, toJson(columns, rows), 'application/json')
      else {
        const dialect = props.connection?.type === 'postgres' ? 'postgres' : props.connection?.type === 'sqlite' ? 'sqlite' : 'mysql'
        downloadText(`${base}.sql`, toSqlInsert(tab.table ?? 'table', columns, rows, dialect), 'text/plain')
      }
    } catch (exportError) {
      onToast('error', errorText(exportError))
    } finally {
      setBusy(false)
    }
  }

  const toggleSort = (column: string): void => {
    guardPending(() => {
      setPage(1)
      setSort(previous => {
        if (previous?.column !== column) return { column, direction: 'asc' }
        return previous.direction === 'asc' ? { column, direction: 'desc' } : undefined
      })
    })
  }

  const addFilter = (): void => {
    setFilterDraft(previous => [...previous, { column: columnNames[0] ?? '', operator: '=', value: '' }])
    setShowFilters(true)
  }

  /** 只更新草稿；请求由「应用」触发，避免每敲一个字符发一次请求。 */
  const updateFilter = (index: number, patch: Partial<TableFilter>): void => {
    setFilterDraft(previous => previous.map((filter, position) => (position === index ? { ...filter, ...patch } : filter)))
  }

  const applyFilters = (): void => {
    guardPending(() => {
      setAppliedFilters(filterDraft)
      setPage(1)
    })
  }

  const clearFilters = (): void => {
    guardPending(() => {
      setFilterDraft([])
      setAppliedFilters([])
      setPage(1)
    })
  }

  const rowCount = data?.rows.length ?? 0
  /** 删除确认框里的主键样本（当前页选中行）。 */
  const selectedKeys = [...selected].map(rowIndex => rowKey(rowIndex))

  return (
    <div className="dbc-content">
      <div className="dbc-toolbar">
        <strong>{tab.table}</strong>
        {data?.truncated === true ? <Badge tone="warn">{t('truncated')}</Badge> : null}
        {structureError !== null
          ? <Badge tone="error">{t('structureLoadFailed')}</Badge>
          : editable
            ? null
            : <Badge>{props.connection?.allowWrites !== true ? t('readonlyConnection') : t('readonlyTable')}</Badge>}
        <span className="dbc-toolbar-spacer" />
        {pendingCellCount > 0 ? (
          <>
            <span className="dbc-muted">{t('pendingChanges', { count: pendingCellCount })}</span>
            <Button variant="primary" loading={busy} onClick={() => { void saveChanges() }}>{t('saveChanges')}</Button>
            <Button onClick={() => setChanges({})}>{t('discardChanges')}</Button>
          </>
        ) : null}
        <Button loading={loading} onClick={() => guardPending(() => { void load() })} title={t('refresh')}><Icon name="refresh" />{t('refresh')}</Button>
        <Button onClick={() => setShowFilters(previous => !previous)}>{t('filter')}{appliedFilters.length === 0 ? '' : ` (${appliedFilters.length})`}</Button>
        <Button
          onClick={async () => {
            try {
              const result = await api.rows({
                connectionId: tab.connectionId,
                database: tab.database,
                schema: tab.schema,
                table: tab.table ?? '',
                page,
                pageSize,
                ...(sort === undefined ? {} : { sort }),
                ...(appliedFilters.length === 0 ? {} : { filters: appliedFilters }),
                count: true,
              })
              setData(result)
            } catch (countError) {
              onToast('error', errorText(countError))
            }
          }}
        >
          {t('total', { total: data?.total ?? '—' })}
        </Button>
        <div style={{ position: 'relative' }} ref={exportRef}>
          <Button onClick={() => setExportOpen(previous => !previous)}><Icon name="download" />{t('exportTitle')}</Button>
          {exportOpen ? (
            <div style={{
              position: 'absolute', right: 0, top: '100%', zIndex: 20, marginTop: 4, padding: 6,
              background: 'var(--dsw-alias-bg-base, #fff)', border: '0.5px solid var(--dsw-alias-border-l2, rgba(0,0,0,.2))',
              borderRadius: 8, display: 'flex', flexDirection: 'column', gap: 2, minWidth: 180,
            }}>
              <Button variant="ghost" size="small" onClick={() => { void exportData('csv', false) }}>CSV · {t('exportRows')}</Button>
              <Button variant="ghost" size="small" onClick={() => { void exportData('json', false) }}>JSON · {t('exportRows')}</Button>
              <Button variant="ghost" size="small" onClick={() => { void exportData('sql', false) }}>SQL · {t('exportRows')}</Button>
              <Button variant="ghost" size="small" onClick={() => { void exportData('csv', true) }}>CSV · {t('exportTable')}</Button>
              <Button variant="ghost" size="small" onClick={() => { void exportData('json', true) }}>JSON · {t('exportTable')}</Button>
            </div>
          ) : null}
        </div>
        {editable ? (
          <>
            <Button onClick={() => { setInsertText('{}'); setInsertError(null); setDialog({ kind: 'insert' }) }}><Icon name="plus" />{t('insertRow')}</Button>
            <Button
              disabled={selected.size === 0}
              onClick={() => setDialog({ kind: 'delete' })}
            ><Icon name="trash" />{t('deleteRows')}</Button>
            <Button onClick={() => setDialog({ kind: 'import' })}><Icon name="upload" />{t('importTitle')}</Button>
          </>
        ) : null}
      </div>

      {showFilters ? (
        <div className="dbc-filters">
          {filterDraft.map((filter, index) => (
            <div className="dbc-filter-row" key={index}>
              <Select
                value={filter.column}
                options={columnNames.map(name => ({ value: name, label: name }))}
                onChange={event => updateFilter(index, { column: event.target.value })}
              />
              <Select
                value={filter.operator}
                options={OPERATORS.map(operator => ({ value: operator, label: operator }))}
                onChange={event => updateFilter(index, { operator: event.target.value as TableFilter['operator'] })}
              />
              <Input
                value={filter.value ?? ''}
                disabled={filter.operator === 'IS NULL' || filter.operator === 'IS NOT NULL'}
                onChange={event => updateFilter(index, { value: event.target.value })}
                placeholder={t('value')}
              />
              <Button size="small" variant="ghost" onClick={() => setFilterDraft(previous => previous.filter((_, position) => position !== index))}>
                <Icon name="close" size={12} />
              </Button>
            </div>
          ))}
          <div className="dbc-form-actions">
            <Button size="small" onClick={addFilter}><Icon name="plus" size={12} />{t('addFilter')}</Button>
            <Button size="small" disabled={filterDraft.length === 0} onClick={clearFilters}>{t('clearFilters')}</Button>
            <Button size="small" variant="primary" onClick={applyFilters}>{t('apply')}</Button>
          </div>
        </div>
      ) : null}

      {structureError !== null ? (
        <ErrorBanner
          error={structureError}
          retryLabel={t('retry')}
          onRetry={() => setStructureToken(value => value + 1)}
        >
          {`${t('structureLoadFailed')}\n${errorText(structureError)}`}
        </ErrorBanner>
      ) : null}
      {saveErrors.length === 0 && importNotice === null ? null : (
        <div className="dbc-banner" role="alert">
          <div className="dbc-banner-body">
            {saveErrors.length === 0 ? null : (
              <div>{t('saveFailedRows', { count: saveErrors.length })}</div>
            )}
            {saveErrors.map(item => (
              <div key={`${item.label}:${item.message}`} className="dbc-mono">{item.label} · {item.message}</div>
            ))}
            {importNotice === null ? null : <div>{importNotice}</div>}
          </div>
          <Button size="small" onClick={() => { setSaveErrors([]); setImportNotice(null) }}>{t('close')}</Button>
        </div>
      )}
      {error !== null ? <ErrorBanner error={error} retryLabel={t('retry')} onRetry={() => { void load() }} /> : null}
      {loading && data === null ? <Loading label={t('loading')} /> : null}
      {data !== null ? (
        <DataGrid
          columns={data.columns}
          rows={data.rows}
          t={t}
          rowNumbers
          selectable={editable}
          selected={selected}
          onSelectedChange={setSelected}
          sort={sort}
          onSort={toggleSort}
          editable={editable}
          edits={editsByRow}
          onCellChange={editCell}
          activeCell={activeCell}
          onCellFocus={setActiveCell}
          onCellClick={(rowIndex, columnIndex) => setDialog({ kind: 'cell', rowIndex, columnIndex })}
          emptyText={t('noRows')}
          selectAllLabel={t('selectAll')}
          selectRowLabel={index => t('selectRow', { index })}
        />
      ) : null}

      <div className="dbc-footer">
        <span>{t('rowCount', { count: rowCount })}</span>
        {data?.total === undefined ? null : <span>{t('total', { total: data.total })}</span>}
        {data?.warnings === undefined || data.warnings.length === 0 ? null : (
          <span
            className="dbc-warning-mark"
            role="status"
            title={data.warnings.join('\n')}
            aria-label={t('warningCount', { count: data.warnings.length })}
          >⚠</span>
        )}
        {data?.durationMs === undefined ? null : <span>{formatDuration(data.durationMs, t)}</span>}
        <span className="dbc-grow" />
        <Select
          value={String(pageSize)}
          options={LIMITS.pageSizes.map(size => ({ value: String(size), label: `${t('pageSize')} ${size}` }))}
          onChange={event => {
            const next = Number(event.target.value)
            guardPending(() => {
              setPageSize(next)
              setPage(1)
            })
          }}
        />
        <Button size="small" disabled={page <= 1} onClick={() => guardPending(() => setPage(previous => Math.max(1, previous - 1)))}>{t('prev')}</Button>
        <span>{t('page', { page })}</span>
        <Button size="small" disabled={data?.hasMore !== true} onClick={() => guardPending(() => setPage(previous => previous + 1))}>{t('next')}</Button>
      </div>

      {dialog?.kind === 'cell' && data !== null ? (
        <Modal
          title={`${data.columns[dialog.columnIndex]?.name ?? ''}`}
          onClose={() => setDialog(null)}
          closeLabel={t('close')}
          Portal={props.Portal}
          footer={<Button onClick={() => setDialog(null)}>{t('close')}</Button>}
        >
          <pre className="dbc-code-block">{JSON.stringify(data.rows[dialog.rowIndex]?.[dialog.columnIndex], null, 2)}</pre>
        </Modal>
      ) : null}

      {dialog?.kind === 'preview' ? (
        <Modal
          title={dialog.title}
          onClose={() => { if (!busy) setDialog(null) }}
          wide
          closeLabel={t('close')}
          Portal={props.Portal}
          footer={(
            <>
              <Button onClick={() => setDialog(null)}>{t('cancel')}</Button>
              <Button
                variant="primary"
                loading={busy}
                onClick={() => {
                  setBusy(true)
                  setApplyError(null)
                  void dialog.apply()
                    .catch((applyFailure: unknown) => {
                      setApplyError(errorText(applyFailure))
                      onToast('error', errorText(applyFailure))
                    })
                    .finally(() => setBusy(false))
                }}
              >{t('execute')}</Button>
            </>
          )}
        >
          <div className="dbc-hint" style={{ marginBottom: 8 }}>{t('confirmDangerHint')}</div>
          {applyError === null ? null : <ErrorBanner error={applyError} />}
          <pre className="dbc-code-block">{dialog.statements.length === 0
            ? '—'
            : dialog.statements.map(item => `${item.sql}\n  ${t('params')}: ${describeParams(item.params)}`).join('\n\n')}</pre>
        </Modal>
      ) : null}

      {dialog?.kind === 'insert' ? (
        <Modal
          title={t('insertRow')}
          onClose={() => setDialog(null)}
          closeLabel={t('close')}
          Portal={props.Portal}
          footer={(
            <>
              <Button onClick={() => setDialog(null)}>{t('cancel')}</Button>
              <Button variant="primary" loading={busy} onClick={() => { void insertRow() }}>{t('previewSql')}</Button>
            </>
          )}
        >
          <Field label="JSON" htmlFor="dbc-insert-json">
            <TextArea id="dbc-insert-json" mono rows={8} value={insertText} onChange={event => setInsertText(event.target.value)} />
          </Field>
          {insertError === null ? null : <ErrorBanner error={insertError} />}
        </Modal>
      ) : null}

      {dialog?.kind === 'delete' ? (
        <ConfirmDialog
          title={t('deleteRows')}
          message={buildDeleteRowsMessage(t, {
            database: tab.database,
            schema: tab.schema,
            table: tab.table ?? '',
            count: selected.size,
            keys: selectedKeys,
          })}
          confirmLabel={t('delete')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          danger
          onCancel={() => setDialog(null)}
          onConfirm={() => { void deleteSelected() }}
          Portal={props.Portal}
        />
      ) : null}

      {dialog?.kind === 'import' ? (
        <Modal
          title={t('importTitle')}
          onClose={() => setDialog(null)}
          closeLabel={t('close')}
          Portal={props.Portal}
          footer={(
            <>
              <Button onClick={() => setDialog(null)}>{t('cancel')}</Button>
              <Button variant="primary" loading={busy} disabled={importState.text === ''} onClick={() => { void importRows(true) }}>{t('importPreview')}</Button>
            </>
          )}
        >
          <div className="dbc-form-grid">
            <Field label={t('importFormat')}>
              <Select
                value={importState.format}
                options={[{ value: 'csv', label: 'CSV' }, { value: 'json', label: 'JSON' }]}
                onChange={event => setImportState(previous => ({ ...previous, format: event.target.value === 'json' ? 'json' : 'csv' }))}
              />
            </Field>
            <Field label={t('importFile')}>
              <input
                ref={fileRef}
                type="file"
                accept=".csv,.json,text/csv,application/json"
                onChange={async event => {
                  const file = event.target.files?.[0]
                  if (file === undefined) return
                  const text = await readFileText(file, t)
                  setImportState(previous => ({
                    ...previous,
                    text,
                    fileName: file.name,
                    format: file.name.toLowerCase().endsWith('.json') ? 'json' : 'csv',
                  }))
                }}
              />
            </Field>
            <Field label={t('importHeader')} span>
              <label className="dbc-checkbox">
                <input
                  type="checkbox"
                  checked={importState.header}
                  onChange={event => setImportState(previous => ({ ...previous, header: event.target.checked }))}
                />
                {t('importHeader')}
              </label>
            </Field>
            <Field label={t('importMapping')} htmlFor="dbc-import-mapping" span hint={t('optional')}>
              <TextArea
                id="dbc-import-mapping"
                mono
                rows={3}
                value={importState.mapping}
                placeholder='{"target_column": "source_column"}'
                onChange={event => setImportState(previous => ({ ...previous, mapping: event.target.value }))}
              />
            </Field>
          </div>
          {importState.fileName === '' ? <div className="dbc-hint">{t('importFile')}</div> : <div className="dbc-hint">{importState.fileName} · {importState.text.length} B</div>}
        </Modal>
      ) : null}

      {confirmDiscard === null ? null : (
        <ConfirmDialog
          title={t('discardPendingTitle')}
          message={t('discardPendingHint')}
          confirmLabel={t('discardAndContinue')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          danger
          onCancel={() => setConfirmDiscard(null)}
          onConfirm={discardAndRun}
          Portal={props.Portal}
        />
      )}
    </div>
  )
}
