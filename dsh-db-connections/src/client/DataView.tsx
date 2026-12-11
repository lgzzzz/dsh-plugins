/** 表数据视图：分页、排序、筛选、行内编辑、增删行、导入导出。 */

import React from 'react'
import type { TableDescription, TableFilter, TableSort } from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import type { TablePageResponse } from './api.ts'
import type { ViewProps } from './types.ts'
import { downloadText, formatDuration, readFileText, timestampSuffix } from './format.ts'
import { toCsv, toJson, toSqlInsert } from './export-formats.ts'
import { changeKey, DataGrid } from './DataGrid.tsx'
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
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

/** 导出格式。 */
type ExportFormat = 'csv' | 'json' | 'sql'

/** 筛选运算符。 */
const OPERATORS: TableFilter['operator'][] = ['=', '!=', '>', '>=', '<', '<=', 'LIKE', 'IS NULL', 'IS NOT NULL']

/** 数据视图。 */
export function DataView(props: ViewProps): React.ReactElement {
  const { tab, api, t, onToast } = props
  const [data, setData] = React.useState<TablePageResponse | null>(null)
  const [loading, setLoading] = React.useState(true)
  const [error, setError] = React.useState<unknown>(null)
  const [page, setPage] = React.useState(1)
  const [pageSize, setPageSize] = React.useState<number>(LIMITS.defaultPageSize)
  const [sort, setSort] = React.useState<TableSort | undefined>()
  const [filters, setFilters] = React.useState<TableFilter[]>([])
  const [showFilters, setShowFilters] = React.useState(false)
  const [selected, setSelected] = React.useState<Set<number>>(new Set())
  const [changes, setChanges] = React.useState<Record<string, unknown>>({})
  const [structure, setStructure] = React.useState<TableDescription | null>(null)
  const [dialog, setDialog] = React.useState<Dialog>(null)
  const [busy, setBusy] = React.useState(false)
  const [exportOpen, setExportOpen] = React.useState(false)
  const [insertText, setInsertText] = React.useState('{}')
  const [insertError, setInsertError] = React.useState<string | null>(null)
  const [importState, setImportState] = React.useState<{ format: 'csv' | 'json'; header: boolean; text: string; mapping: string; fileName: string }>({
    format: 'csv', header: true, text: '', mapping: '', fileName: '',
  })
  const fileRef = React.useRef<HTMLInputElement>(null)

  const load = React.useCallback(async () => {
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
        ...(filters.length === 0 ? {} : { filters }),
      })
      setData(result)
      setSelected(new Set())
    } catch (loadError) {
      setError(loadError)
    } finally {
      setLoading(false)
    }
  }, [api, tab.connectionId, tab.database, tab.schema, tab.table, page, pageSize, sort, filters])

  React.useEffect(() => {
    void load()
  }, [load])

  React.useEffect(() => {
    let cancelled = false
    void api.describe({
      connectionId: tab.connectionId,
      database: tab.database,
      schema: tab.schema,
      table: tab.table ?? '',
    }).then(result => {
      if (!cancelled) setStructure(result.description)
    }).catch(() => {
      if (!cancelled) setStructure(null)
    })
    return () => { cancelled = true }
  }, [api, tab.connectionId, tab.database, tab.schema, tab.table])

  React.useEffect(() => {
    setChanges({})
    setSelected(new Set())
  }, [tab.connectionId, tab.database, tab.schema, tab.table])

  const primaryKey = (structure?.columns ?? []).filter(column => column.key === 'PK').map(column => column.name)
  const editable = props.connection?.allowWrites === true && primaryKey.length > 0

  const columnNames = data?.columns.map(column => column.name) ?? []

  const rowKey = (rowIndex: number): Record<string, unknown> => {
    if (data === null) return {}
    const row = data.rows[rowIndex] ?? []
    const key: Record<string, unknown> = {}
    for (const name of primaryKey) {
      const index = data.columns.findIndex(column => column.name === name)
      if (index >= 0) key[name] = row[index] ?? null
    }
    return key
  }

  const updateCell = (rowIndex: number, columnIndex: number, value: unknown): void => {
    const column = data?.columns[columnIndex]
    if (column === undefined) return
    setChanges(previous => ({ ...previous, [changeKey(rowIndex, columnIndex)]: value }))
  }

  /** 按行汇总待保存修改。 */
  const groupedChanges = (): Map<number, Record<string, unknown>> => {
    const grouped = new Map<number, Record<string, unknown>>()
    for (const [key, value] of Object.entries(changes)) {
      const [rowText, columnText] = key.split(':')
      const rowIndex = Number(rowText)
      const columnIndex = Number(columnText)
      const column = data?.columns[columnIndex]
      if (column === undefined) continue
      const row = grouped.get(rowIndex) ?? {}
      row[column.name] = value
      grouped.set(rowIndex, row)
    }
    return grouped
  }

  const saveChanges = async (): Promise<void> => {
    if (data === null) return
    const grouped = groupedChanges()
    if (grouped.size === 0) return
    setBusy(true)
    try {
      const statements: { sql: string; params: unknown[] }[] = []
      for (const [rowIndex, rowChanges] of grouped) {
        const preview = await api.updateRow({
          connectionId: tab.connectionId,
          database: tab.database,
          schema: tab.schema,
          table: tab.table,
          key: rowKey(rowIndex),
          changes: rowChanges,
          dryRun: true,
        })
        statements.push(...(preview.statements ?? []))
      }
      setDialog({
        kind: 'preview',
        title: t('saveChanges'),
        statements,
        apply: async () => {
          for (const [rowIndex, rowChanges] of grouped) {
            await api.updateRow({
              connectionId: tab.connectionId,
              database: tab.database,
              schema: tab.schema,
              table: tab.table,
              key: rowKey(rowIndex),
              changes: rowChanges,
            })
          }
          setChanges({})
          onToast('ok', t('rowsAffected', { count: grouped.size }))
          await load()
        },
      })
    } catch (saveError) {
      onToast('error', errorText(saveError))
    } finally {
      setBusy(false)
    }
  }

  const deleteSelected = async (): Promise<void> => {
    if (data === null) return
    const keys = [...selected].map(rowIndex => rowKey(rowIndex))
    setBusy(true)
    try {
      await api.deleteRow({
        connectionId: tab.connectionId,
        database: tab.database,
        schema: tab.schema,
        table: tab.table,
        keys,
        confirm: true,
      })
      onToast('ok', t('rowsAffected', { count: keys.length }))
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
        setDialog({
          kind: 'preview',
          title: `${t('importPreview')} · ${t('rowCount', { count: result.total })}`,
          statements: (result.preview ?? []).map(row => ({
            sql: `-- ${row.map(value => (value === null ? 'NULL' : String(value))).join(' | ')}`,
            params: [],
          })),
          apply: async () => {
            await api.importRows({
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
            setDialog(null)
            onToast('ok', t('imported', { count: result.total }))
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
        const collected: unknown[][] = [...rows]
        let nextPage = page + 1
        while (collected.length < LIMITS.exportMaxRows) {
          const result = await api.rows({
            connectionId: tab.connectionId,
            database: tab.database,
            schema: tab.schema,
            table: tab.table ?? '',
            page: nextPage,
            pageSize: 500,
            ...(sort === undefined ? {} : { sort }),
            ...(filters.length === 0 ? {} : { filters }),
          })
          columns = result.columns
          collected.push(...result.rows)
          if (!result.hasMore) break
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
    setPage(1)
    setSort(previous => {
      if (previous?.column !== column) return { column, direction: 'asc' }
      return previous.direction === 'asc' ? { column, direction: 'desc' } : undefined
    })
  }

  const addFilter = (): void => {
    setFilters(previous => [...previous, { column: columnNames[0] ?? '', operator: '=', value: '' }])
    setShowFilters(true)
  }

  const updateFilter = (index: number, patch: Partial<TableFilter>): void => {
    setFilters(previous => previous.map((filter, position) => (position === index ? { ...filter, ...patch } : filter)))
  }

  const rowCount = data?.rows.length ?? 0
  const pending = Object.keys(changes).length

  return (
    <div className="dbc-content">
      <div className="dbc-toolbar">
        <strong>{tab.table}</strong>
        {data?.truncated === true ? <Badge tone="warn">{t('truncated')}</Badge> : null}
        {editable ? null : <Badge>{props.connection?.allowWrites !== true ? t('readonlyConnection') : t('readonlyTable')}</Badge>}
        <span className="dbc-toolbar-spacer" />
        {pending > 0 ? (
          <>
            <span className="dbc-muted">{t('pendingChanges', { count: pending })}</span>
            <Button variant="primary" loading={busy} onClick={() => { void saveChanges() }}>{t('saveChanges')}</Button>
            <Button onClick={() => setChanges({})}>{t('discardChanges')}</Button>
          </>
        ) : null}
        <Button loading={loading} onClick={() => { void load() }} title={t('refresh')}><Icon name="refresh" />{t('refresh')}</Button>
        <Button onClick={() => setShowFilters(previous => !previous)}>{t('filter')}{filters.length === 0 ? '' : ` (${filters.length})`}</Button>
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
                ...(filters.length === 0 ? {} : { filters }),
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
        <div style={{ position: 'relative' }}>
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
          {filters.map((filter, index) => (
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
              <Button size="small" variant="ghost" onClick={() => setFilters(previous => previous.filter((_, position) => position !== index))}>
                <Icon name="close" size={12} />
              </Button>
            </div>
          ))}
          <div className="dbc-form-actions">
            <Button size="small" onClick={addFilter}><Icon name="plus" size={12} />{t('addFilter')}</Button>
            <Button size="small" disabled={filters.length === 0} onClick={() => { setFilters([]); setPage(1) }}>{t('clearFilters')}</Button>
            <Button size="small" variant="primary" onClick={() => { setPage(1); void load() }}>{t('apply')}</Button>
          </div>
        </div>
      ) : null}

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
          changes={changes}
          onCellChange={updateCell}
          onCellClick={(rowIndex, columnIndex) => setDialog({ kind: 'cell', rowIndex, columnIndex })}
          emptyText={t('noRows')}
        />
      ) : null}

      <div className="dbc-footer">
        <span>{t('rowCount', { count: rowCount })}</span>
        {data?.total === undefined ? null : <span>{t('total', { total: data.total })}</span>}
        {data?.durationMs === undefined ? null : <span>{formatDuration(data.durationMs, t)}</span>}
        <span className="dbc-grow" />
        <Select
          value={String(pageSize)}
          options={LIMITS.pageSizes.map(size => ({ value: String(size), label: `${t('pageSize')} ${size}` }))}
          onChange={event => { setPageSize(Number(event.target.value)); setPage(1) }}
        />
        <Button size="small" disabled={page <= 1} onClick={() => setPage(previous => Math.max(1, previous - 1))}>{t('prev')}</Button>
        <span>{t('page', { page })}</span>
        <Button size="small" disabled={data?.hasMore !== true} onClick={() => setPage(previous => previous + 1)}>{t('next')}</Button>
      </div>

      {dialog?.kind === 'cell' && data !== null ? (
        <Modal
          title={`${data.columns[dialog.columnIndex]?.name ?? ''}`}
          onClose={() => setDialog(null)}
          Portal={props.Portal}
          footer={<Button onClick={() => setDialog(null)}>{t('close')}</Button>}
        >
          <pre className="dbc-code-block">{JSON.stringify(data.rows[dialog.rowIndex]?.[dialog.columnIndex], null, 2)}</pre>
        </Modal>
      ) : null}

      {dialog?.kind === 'preview' ? (
        <Modal
          title={dialog.title}
          onClose={() => setDialog(null)}
          wide
          Portal={props.Portal}
          footer={(
            <>
              <Button onClick={() => setDialog(null)}>{t('cancel')}</Button>
              <Button
                variant="primary"
                loading={busy}
                onClick={() => {
                  setBusy(true)
                  void dialog.apply().catch(applyError => onToast('error', errorText(applyError))).finally(() => setBusy(false))
                }}
              >{t('execute')}</Button>
            </>
          )}
        >
          <div className="dbc-hint" style={{ marginBottom: 8 }}>{t('confirmDangerHint')}</div>
          <pre className="dbc-code-block">{dialog.statements.map(item => item.sql).join('\n')}</pre>
        </Modal>
      ) : null}

      {dialog?.kind === 'insert' ? (
        <Modal
          title={t('insertRow')}
          onClose={() => setDialog(null)}
          Portal={props.Portal}
          footer={(
            <>
              <Button onClick={() => setDialog(null)}>{t('cancel')}</Button>
              <Button variant="primary" loading={busy} onClick={() => { void insertRow() }}>{t('previewSql')}</Button>
            </>
          )}
        >
          <Field label="JSON">
            <TextArea mono rows={8} value={insertText} onChange={event => setInsertText(event.target.value)} />
          </Field>
          {insertError === null ? null : <ErrorBanner error={insertError} />}
        </Modal>
      ) : null}

      {dialog?.kind === 'delete' ? (
        <ConfirmDialog
          title={t('deleteRows')}
          message={t('confirmDeleteRows', { count: selected.size })}
          confirmLabel={t('delete')}
          cancelLabel={t('cancel')}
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
                  const text = await readFileText(file)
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
            <Field label={t('importMapping')} span hint={t('optional')}>
              <TextArea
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
    </div>
  )
}
