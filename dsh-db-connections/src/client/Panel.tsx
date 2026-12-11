/** 数据库工作台主面板：连接 / 对象树、标签页、视图分派、连接表单与全局提示。 */

import React from 'react'
import type { ConnectionView, DatabaseInfo, SchemaInfo, TableInfo, TypeInfo } from '../protocol.ts'
import type { DataApi } from './api.ts'
import { createDataApi } from './api.ts'
import type { Translate } from './format.ts'
import type { Tab, ToastState } from './types.ts'
import { ConnectionForm } from './ConnectionForm.tsx'
import { DataView } from './DataView.tsx'
import { HistoryView } from './HistoryView.tsx'
import { MongoView } from './MongoView.tsx'
import { RedisView } from './RedisView.tsx'
import { Sidebar, type TreeController } from './Sidebar.tsx'
import { SqlView } from './SqlView.tsx'
import { StructureView } from './StructureView.tsx'
import { Badge, Button, ConfirmDialog, ErrorBanner, errorText, Icon, Loading, Toast, type PortalComponent } from './ui.tsx'

/** 对话框状态。 */
type DialogState =
  | { kind: 'connection'; mode: 'create' | 'edit'; connection?: ConnectionView }
  | { kind: 'delete'; connection: ConnectionView }
  | null

/** 面板 props（由插槽注入）。 */
export interface WorkspacePanelProps {
  t: Translate
  useDocumentPortal?: () => PortalComponent | null
}

/** 生成标签 id。 */
function newTabId(): string {
  return `tab_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/** 标签是否等价（同类型、同连接、同库、同 schema、同表）。 */
function sameTab(left: Omit<Tab, 'id'>, right: Omit<Tab, 'id'>): boolean {
  return left.kind === right.kind
    && left.connectionId === right.connectionId
    && left.database === right.database
    && left.schema === right.schema
    && left.table === right.table
}

/** 工作台面板。 */
export function WorkspacePanel(props: WorkspacePanelProps): React.ReactElement {
  const { t } = props
  const api = React.useMemo<DataApi>(() => createDataApi(), [])
  const Portal = typeof props.useDocumentPortal === 'function' ? props.useDocumentPortal() : null

  const [phase, setPhase] = React.useState<'loading' | 'ready' | 'failed'>('loading')
  const [error, setError] = React.useState<unknown>(null)
  const [connections, setConnections] = React.useState<ConnectionView[]>([])
  const [types, setTypes] = React.useState<TypeInfo[]>([])
  const [selectedId, setSelectedId] = React.useState<string | null>(null)
  const [search, setSearch] = React.useState('')
  const [expanded, setExpanded] = React.useState<Record<string, boolean>>({})
  const [databases, setDatabases] = React.useState<Record<string, DatabaseInfo[]>>({})
  const [schemas, setSchemas] = React.useState<Record<string, SchemaInfo[]>>({})
  const [tables, setTables] = React.useState<Record<string, TableInfo[]>>({})
  const [treeLoading, setTreeLoading] = React.useState<Record<string, boolean>>({})
  const [treeErrors, setTreeErrors] = React.useState<Record<string, string>>({})
  const [tabs, setTabs] = React.useState<Tab[]>([])
  const [activeTabId, setActiveTabId] = React.useState<string | null>(null)
  const [dialog, setDialog] = React.useState<DialogState>(null)
  const [toast, setToast] = React.useState<ToastState | null>(null)
  const [sidebarWidth, setSidebarWidth] = React.useState(300)

  const showToast = React.useCallback((kind: ToastState['kind'], text: string): void => {
    setToast({ kind, text })
  }, [])

  React.useEffect(() => {
    if (toast === null) return
    const timer = setTimeout(() => setToast(null), toast.kind === 'error' ? 6000 : 3000)
    return () => clearTimeout(timer)
  }, [toast])

  const loadState = React.useCallback(async (): Promise<void> => {
    try {
      const state = await api.state()
      setConnections(state.connections)
      setTypes(state.types)
      setPhase('ready')
      setError(null)
      if (state.connections.length > 0) {
        setSelectedId(previous => previous ?? state.connections[0].id)
      }
    } catch (loadError) {
      setError(loadError)
      setPhase('failed')
    }
  }, [api])

  React.useEffect(() => {
    void loadState()
  }, [loadState])

  const connectionById = React.useCallback(
    (id: string): ConnectionView | undefined => connections.find(connection => connection.id === id),
    [connections],
  )

  /** 加载某连接的库列表。 */
  const loadDatabases = React.useCallback(async (connection: ConnectionView): Promise<void> => {
    const key = `conn:${connection.id}`
    setTreeLoading(previous => ({ ...previous, [key]: true }))
    setTreeErrors(previous => {
      const next = { ...previous }
      delete next[key]
      return next
    })
    try {
      const result = await api.databases(connection.id)
      setDatabases(previous => ({ ...previous, [connection.id]: result.databases }))
    } catch (loadError) {
      setTreeErrors(previous => ({ ...previous, [key]: errorText(loadError) }))
    } finally {
      setTreeLoading(previous => ({ ...previous, [key]: false }))
    }
  }, [api])

  /** 加载某库的 schema（PostgreSQL）。 */
  const loadSchemas = React.useCallback(async (connection: ConnectionView, database: string): Promise<void> => {
    const key = `schemas:${connection.id}|${database}`
    setTreeLoading(previous => ({ ...previous, [key]: true }))
    try {
      const result = await api.schemas(connection.id, database)
      setSchemas(previous => ({ ...previous, [`${connection.id}|${database}`]: result.schemas }))
    } catch (loadError) {
      setTreeErrors(previous => ({ ...previous, [key]: errorText(loadError) }))
    } finally {
      setTreeLoading(previous => ({ ...previous, [key]: false }))
    }
  }, [api])

  /** 加载某库 / schema 的表。 */
  const loadTables = React.useCallback(async (
    connection: ConnectionView,
    database: string,
    schema?: string,
  ): Promise<void> => {
    const key = `${connection.id}|${database}${schema === undefined ? '' : `|${schema}`}`
    setTreeLoading(previous => ({ ...previous, [key]: true }))
    setTreeErrors(previous => {
      const next = { ...previous }
      delete next[key]
      return next
    })
    try {
      const result = await api.tables(connection.id, database, schema)
      setTables(previous => ({ ...previous, [key]: result.tables }))
    } catch (loadError) {
      setTreeErrors(previous => ({ ...previous, [key]: errorText(loadError) }))
    } finally {
      setTreeLoading(previous => ({ ...previous, [key]: false }))
    }
  }, [api])

  const openTab = React.useCallback((tab: Omit<Tab, 'id'>): void => {
    setTabs(previous => {
      const existing = previous.find(item => sameTab(item, tab))
      if (existing !== undefined) {
        setActiveTabId(existing.id)
        return previous
      }
      const created: Tab = { ...tab, id: newTabId() }
      setActiveTabId(created.id)
      return [...previous, created]
    })
  }, [])

  const closeTab = React.useCallback((id: string): void => {
    setTabs(previous => {
      const index = previous.findIndex(tab => tab.id === id)
      const next = previous.filter(tab => tab.id !== id)
      setActiveTabId(current => {
        if (current !== id) return current
        return next[Math.min(index, next.length - 1)]?.id ?? null
      })
      return next
    })
  }, [])

  const controller = React.useMemo<TreeController>(() => ({
    toggleConnection: connection => {
      setSelectedId(connection.id)
      const key = `conn:${connection.id}`
      const open = expanded[key] !== true
      setExpanded(previous => ({ ...previous, [key]: open }))
      if (open && connection.supported && databases[connection.id] === undefined) void loadDatabases(connection)
    },
    toggleDatabase: (connection, database) => {
      const key = `db:${connection.id}|${database}`
      const open = expanded[key] !== true
      setExpanded(previous => ({ ...previous, [key]: open }))
      if (!open || !connection.supported) return
      if (connection.type === 'postgres') {
        if (schemas[`${connection.id}|${database}`] === undefined) void loadSchemas(connection, database)
      } else if (tables[`${connection.id}|${database}`] === undefined) {
        void loadTables(connection, database)
      }
    },
    toggleSchema: (connection, database, schema) => {
      const key = `schema:${connection.id}|${database}|${schema}`
      const open = expanded[key] !== true
      setExpanded(previous => ({ ...previous, [key]: open }))
      if (open && tables[`${connection.id}|${database}|${schema}`] === undefined) {
        void loadTables(connection, database, schema)
      }
    },
    openData: (connection, database, schema, table) => openTab({
      kind: 'data',
      connectionId: connection.id,
      connectionName: connection.name,
      ...(database === undefined ? {} : { database }),
      ...(schema === undefined ? {} : { schema }),
      ...(table === undefined ? {} : { table }),
      title: table ?? connection.name,
    }),
    openStructure: (connection, database, schema, table) => openTab({
      kind: 'structure',
      connectionId: connection.id,
      connectionName: connection.name,
      ...(database === undefined ? {} : { database }),
      ...(schema === undefined ? {} : { schema }),
      ...(table === undefined ? {} : { table }),
      title: `${t('structure')} · ${table ?? ''}`,
    }),
    openSql: (connection, database, schema) => openTab({
      kind: 'sql',
      connectionId: connection.id,
      connectionName: connection.name,
      ...(database === undefined ? {} : { database }),
      ...(schema === undefined ? {} : { schema }),
      title: 'SQL',
    }),
    openMongo: (connection, database, collection) => openTab({
      kind: 'mongo',
      connectionId: connection.id,
      connectionName: connection.name,
      database,
      table: collection,
      title: collection,
    }),
    openRedis: (connection, database) => openTab({
      kind: 'redis',
      connectionId: connection.id,
      connectionName: connection.name,
      database,
      title: `Redis ${database}`,
    }),
    edit: connection => setDialog({ kind: 'connection', mode: 'edit', connection }),
    duplicate: connection => {
      void api.action({ action: 'duplicate', id: connection.id })
        .then(() => loadState())
        .then(() => showToast('ok', t('duplicated')))
        .catch(duplicateError => showToast('error', errorText(duplicateError)))
    },
    remove: connection => setDialog({ kind: 'delete', connection }),
    create: () => setDialog({ kind: 'connection', mode: 'create' }),
    refresh: () => {
      setDatabases({})
      setSchemas({})
      setTables({})
      setExpanded({})
      void loadState()
    },
  }), [api, databases, expanded, loadDatabases, loadSchemas, loadState, loadTables, openTab, schemas, showToast, t, tables])

  const activeTab = tabs.find(tab => tab.id === activeTabId) ?? null
  const selected = selectedId === null ? undefined : connectionById(selectedId)

  const viewProps = (tab: Tab): React.ReactElement => {
    const shared = {
      tab,
      api,
      t,
      connection: connectionById(tab.connectionId),
      onToast: showToast,
      onOpenTab: openTab,
      Portal,
    }
    switch (tab.kind) {
      case 'data':
        return <DataView {...shared} />
      case 'structure':
        return <StructureView {...shared} />
      case 'sql':
        return <SqlView {...shared} />
      case 'mongo':
        return <MongoView {...shared} />
      case 'redis':
        return <RedisView {...shared} />
      case 'history':
        return <HistoryView {...shared} />
      default:
        return <div className="dbc-empty"><p className="dbc-empty-title">{t('empty')}</p></div>
    }
  }

  const startResize = (event: React.MouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = sidebarWidth
    const move = (moveEvent: MouseEvent): void => {
      setSidebarWidth(Math.max(220, Math.min(520, startWidth + moveEvent.clientX - startX)))
    }
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  return (
    <div className="dbc-root">
      <header className="dbc-header">
        <div>
          <h1 className="dbc-title">{t('title')}</h1>
          <p className="dbc-subtitle">{t('subtitle')}</p>
        </div>
        <div className="dbc-header-actions">
          <Badge>{t('total', { total: connections.length })}</Badge>
          <Button onClick={() => { setTabs([]); setActiveTabId(null); openTab({ kind: 'history', connectionId: '', connectionName: '', title: t('history') }) }}>
            <Icon name="history" />{t('history')}
          </Button>
          <Button loading={phase === 'loading'} onClick={() => { void loadState() }}><Icon name="refresh" />{t('refresh')}</Button>
          <Button variant="primary" onClick={() => setDialog({ kind: 'connection', mode: 'create' })}><Icon name="plus" />{t('create')}</Button>
        </div>
      </header>

      {phase === 'failed' ? <ErrorBanner error={error} retryLabel={t('retry')} onRetry={() => { void loadState() }} /> : null}
      {phase === 'loading' && connections.length === 0 ? <Loading label={t('loading')} /> : null}

      <div className="dbc-body">
        <div style={{ width: sidebarWidth, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
          <Sidebar
            t={t}
            connections={connections}
            search={search}
            onSearchChange={setSearch}
            selectedId={selectedId}
            onSelect={setSelectedId}
            databases={databases}
            schemas={schemas}
            tables={tables}
            expanded={expanded}
            loading={treeLoading}
            errors={treeErrors}
            controller={controller}
          />
        </div>
        <div className="dbc-splitter" onMouseDown={startResize} role="separator" aria-orientation="vertical" />
        <div className="dbc-main">
          <div className="dbc-tabs" role="tablist">
            {tabs.map(tab => (
              <div
                key={tab.id}
                className={`dbc-tab${tab.id === activeTabId ? ' dbc-tab--active' : ''}`}
                role="tab"
                aria-selected={tab.id === activeTabId}
                onClick={() => setActiveTabId(tab.id)}
                title={tab.title}
              >
                <span>{tab.title}</span>
                {tab.database === undefined ? null : <span className="dbc-tree-meta">{tab.database}</span>}
                <button
                  type="button"
                  className="dbc-tab-close"
                  aria-label={t('closeTab')}
                  onClick={event => {
                    event.stopPropagation()
                    closeTab(tab.id)
                  }}
                >×</button>
              </div>
            ))}
            <Button
              size="small"
              variant="ghost"
              title={t('newQuery')}
              disabled={selected === undefined || selected.supported !== true}
              onClick={() => {
                if (selected === undefined) return
                controller.openSql(selected, selected.database)
              }}
            ><Icon name="plus" size={12} /></Button>
          </div>
          <div className="dbc-content">
            {activeTab === null ? (
              <div className="dbc-empty">
                <p className="dbc-empty-title">{t('title')}</p>
                <p className="dbc-hint">{t('emptyHint')}</p>
                <Button variant="primary" onClick={() => setDialog({ kind: 'connection', mode: 'create' })}>{t('create')}</Button>
              </div>
            ) : viewProps(activeTab)}
          </div>
        </div>
      </div>

      <div className="dbc-status">
        <span>{connections.length} {t('panel')}</span>
        {selected === undefined ? null : (
          <>
            <span>{selected.name}</span>
            <span className="dbc-mono">{selected.endpoint}</span>
            <Badge>{selected.typeLabel}</Badge>
            {selected.allowWrites ? <Badge tone="warn">{t('allowWrites')}</Badge> : null}
          </>
        )}
        <span className="dbc-grow" />
        <span>{tabs.length} tabs</span>
      </div>

      {dialog?.kind === 'connection' ? (
        <ConnectionForm
          mode={dialog.mode}
          {...(dialog.connection === undefined ? {} : { connection: dialog.connection })}
          types={types}
          api={api}
          t={t}
          Portal={Portal}
          onClose={() => setDialog(null)}
          onSaved={saved => {
            setDialog(null)
            setSelectedId(saved.id)
            showToast('ok', t('save'))
            void loadState()
          }}
        />
      ) : null}

      {dialog?.kind === 'delete' ? (
        <ConfirmDialog
          title={t('deleteTitle')}
          message={`${t('deleteHint')}\n\n${dialog.connection.name}`}
          confirmLabel={t('delete')}
          cancelLabel={t('cancel')}
          danger
          Portal={Portal}
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const target = dialog.connection
            setDialog(null)
            void api.action({ action: 'delete', id: target.id, confirmName: target.name })
              .then(() => loadState())
              .then(() => showToast('ok', t('delete')))
              .catch(deleteError => showToast('error', errorText(deleteError)))
          }}
        />
      ) : null}

      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  )
}
