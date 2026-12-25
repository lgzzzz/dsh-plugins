/** 数据库工作台主面板：连接 / 对象树、标签页、视图分派、连接表单与全局提示。 */

import React from 'react'
import type { ConnectionView, DatabaseInfo, SchemaInfo, TableInfo, TypeCapabilities, TypeInfo } from '../protocol.ts'
import type { DataApi } from './api.ts'
import { createDataApi, runConfirmed } from './api.ts'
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
  /** 各标签是否有未保存内容（SQL 草稿 / 行内编辑）；关闭前据此确认。 */
  const [dirtyTabs, setDirtyTabs] = React.useState<Record<string, boolean>>({})
  const [pendingCloseTab, setPendingCloseTab] = React.useState<Tab | null>(null)
  const [dialog, setDialog] = React.useState<DialogState>(null)
  const [toast, setToast] = React.useState<ToastState | null>(null)
  const [sidebarWidth, setSidebarWidth] = React.useState(300)
  const [refreshing, setRefreshing] = React.useState(false)
  /** 存储健康度提示（E-4 / E-12）：只在本会话显示一次，可关闭。 */
  const [storageNotice, setStorageNotice] = React.useState<{ backup?: string; dropped?: number } | null>(null)
  const stateSeq = React.useRef(0)
  const treeSeq = React.useRef<Record<string, number>>({})
  const resizeCleanup = React.useRef<(() => void) | null>(null)

  const showToast = React.useCallback((kind: ToastState['kind'], text: string): void => {
    setToast({ kind, text })
  }, [])

  React.useEffect(() => {
    if (toast === null) return
    const timer = setTimeout(() => setToast(null), toast.kind === 'error' ? 6000 : 3000)
    return () => clearTimeout(timer)
  }, [toast])

  const loadState = React.useCallback(async (): Promise<void> => {
    const seq = stateSeq.current + 1
    stateSeq.current = seq
    setRefreshing(true)
    try {
      const state = await api.state()
      if (stateSeq.current !== seq) return
      setConnections(state.connections)
      setTypes(state.types)
      setStorageNotice(
        state.lastBackup === undefined && (state.droppedRecords === undefined || state.droppedRecords === 0)
          ? null
          : { ...(state.lastBackup === undefined ? {} : { backup: state.lastBackup.file }), ...(state.droppedRecords === undefined ? {} : { dropped: state.droppedRecords }) },
      )
      setPhase('ready')
      setError(null)
      if (state.connections.length > 0) {
        setSelectedId(previous => previous ?? state.connections[0].id)
      }
    } catch (loadError) {
      if (stateSeq.current !== seq) return
      setError(loadError)
      setPhase('failed')
    } finally {
      if (stateSeq.current === seq) setRefreshing(false)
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
    const seq = (treeSeq.current[key] ?? 0) + 1
    treeSeq.current[key] = seq
    setTreeLoading(previous => ({ ...previous, [key]: true }))
    setTreeErrors(previous => {
      const next = { ...previous }
      delete next[key]
      return next
    })
    try {
      const result = await api.databases(connection.id)
      if (treeSeq.current[key] !== seq) return
      setDatabases(previous => ({ ...previous, [connection.id]: result.databases }))
    } catch (loadError) {
      if (treeSeq.current[key] !== seq) return
      setTreeErrors(previous => ({ ...previous, [key]: errorText(loadError) }))
    } finally {
      if (treeSeq.current[key] === seq) setTreeLoading(previous => ({ ...previous, [key]: false }))
    }
  }, [api])

  /** 加载某库的 schema（PostgreSQL）。 */
  const loadSchemas = React.useCallback(async (connection: ConnectionView, database: string): Promise<void> => {
    const key = `schemas:${connection.id}|${database}`
    const seq = (treeSeq.current[key] ?? 0) + 1
    treeSeq.current[key] = seq
    setTreeLoading(previous => ({ ...previous, [key]: true }))
    setTreeErrors(previous => {
      const next = { ...previous }
      delete next[key]
      return next
    })
    try {
      const result = await api.schemas(connection.id, database)
      if (treeSeq.current[key] !== seq) return
      setSchemas(previous => ({ ...previous, [`${connection.id}|${database}`]: result.schemas }))
    } catch (loadError) {
      if (treeSeq.current[key] !== seq) return
      setTreeErrors(previous => ({ ...previous, [key]: errorText(loadError) }))
    } finally {
      if (treeSeq.current[key] === seq) setTreeLoading(previous => ({ ...previous, [key]: false }))
    }
  }, [api])

  /** 加载某库 / schema 的表。 */
  const loadTables = React.useCallback(async (
    connection: ConnectionView,
    database: string,
    schema?: string,
  ): Promise<void> => {
    const key = `${connection.id}|${database}${schema === undefined ? '' : `|${schema}`}`
    const seq = (treeSeq.current[key] ?? 0) + 1
    treeSeq.current[key] = seq
    setTreeLoading(previous => ({ ...previous, [key]: true }))
    setTreeErrors(previous => {
      const next = { ...previous }
      delete next[key]
      return next
    })
    try {
      const result = await api.tables(connection.id, database, schema)
      if (treeSeq.current[key] !== seq) return
      setTables(previous => ({ ...previous, [key]: result.tables }))
    } catch (loadError) {
      if (treeSeq.current[key] !== seq) return
      setTreeErrors(previous => ({ ...previous, [key]: errorText(loadError) }))
    } finally {
      if (treeSeq.current[key] === seq) setTreeLoading(previous => ({ ...previous, [key]: false }))
    }
  }, [api])

  const openTab = React.useCallback((tab: Omit<Tab, 'id'>): void => {
    const existing = tabs.find(item => sameTab(item, tab))
    if (existing !== undefined) {
      setActiveTabId(existing.id)
      return
    }
    const created: Tab = { ...tab, id: newTabId() }
    setTabs(previous => [...previous, created])
    setActiveTabId(created.id)
  }, [tabs])

  const closeTab = React.useCallback((id: string): void => {
    const index = tabs.findIndex(tab => tab.id === id)
    const next = tabs.filter(tab => tab.id !== id)
    setTabs(next)
    setDirtyTabs(previous => {
      if (previous[id] === undefined) return previous
      const copy = { ...previous }
      delete copy[id]
      return copy
    })
    if (activeTabId === id) setActiveTabId(next[Math.min(index, next.length - 1)]?.id ?? null)
  }, [activeTabId, tabs])

  /** 视图上报 dirty 状态；关闭标签时按它决定是否确认。 */
  const reportDirty = React.useCallback((tabId: string, dirty: boolean): void => {
    setDirtyTabs(previous => (previous[tabId] === dirty ? previous : { ...previous, [tabId]: dirty }))
  }, [])

  const requestCloseTab = React.useCallback((tab: Tab): void => {
    if (dirtyTabs[tab.id] === true) setPendingCloseTab(tab)
    else closeTab(tab.id)
  }, [closeTab, dirtyTabs])

  /** 删除连接后关闭它的标签，避免留下指向已删除连接的视图。 */
  const closeTabsForConnection = React.useCallback((connectionId: string): void => {
    const removedIds = new Set(tabs.filter(tab => tab.connectionId === connectionId).map(tab => tab.id))
    const next = tabs.filter(tab => tab.connectionId !== connectionId)
    setTabs(next)
    setDirtyTabs(previous => {
      const affected = [...removedIds].filter(id => previous[id] !== undefined)
      if (affected.length === 0) return previous
      const copy = { ...previous }
      for (const id of affected) delete copy[id]
      return copy
    })
    setActiveTabId(current => (
      next.some(tab => tab.id === current) ? current : next[next.length - 1]?.id ?? null
    ))
  }, [tabs])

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
    retry: (connection, database, schema) => {
      if (database === undefined) void loadDatabases(connection)
      else if (schema === undefined && connection.type === 'postgres') void loadSchemas(connection, database)
      else void loadTables(connection, database, schema)
    },
  }), [api, databases, expanded, loadDatabases, loadSchemas, loadState, loadTables, openTab, schemas, showToast, t, tables])

  const selected = selectedId === null ? undefined : connectionById(selectedId)

  /** 类型目录里每条连接的能力（ConnectionView 不带 capabilities，需要按 type 关联）。 */
  const capabilitiesById = React.useMemo(() => {
    const typeByKey = new Map<string, TypeInfo>()
    for (const entry of types) typeByKey.set(entry.key, entry)
    const map: Record<string, TypeCapabilities | undefined> = {}
    for (const connection of connections) map[connection.id] = typeByKey.get(connection.type)?.capabilities
    return map
  }, [connections, types])

  const selectedCapabilities = selected === undefined ? undefined : capabilitiesById[selected.id]
  const canOpenSqlTab = selected !== undefined && selectedCapabilities?.sql === true
  const canOpenRedisTab = selected !== undefined && selectedCapabilities?.command === true

  const viewProps = (tab: Tab): React.ReactElement => {
    const shared = {
      tab,
      api,
      t,
      connection: connectionById(tab.connectionId),
      onToast: showToast,
      onOpenTab: openTab,
      onDirtyChange: (dirty: boolean) => reportDirty(tab.id, dirty),
      Portal,
    }
    switch (tab.kind) {
      case 'data':
        return <DataView key={tab.id} {...shared} />
      case 'structure':
        return <StructureView key={tab.id} {...shared} />
      case 'sql':
        return <SqlView key={tab.id} {...shared} />
      case 'mongo':
        return <MongoView key={tab.id} {...shared} />
      case 'redis':
        return <RedisView key={tab.id} {...shared} />
      case 'history':
        return <HistoryView key={tab.id} {...shared} />
      default:
        return <div className="dbc-empty"><p className="dbc-empty-title">{t('empty')}</p></div>
    }
  }

  const startResize = (event: React.MouseEvent<HTMLDivElement>): void => {
    event.preventDefault()
    resizeCleanup.current?.()
    const startX = event.clientX
    const startWidth = sidebarWidth
    const move = (moveEvent: MouseEvent): void => {
      setSidebarWidth(Math.max(220, Math.min(520, startWidth + moveEvent.clientX - startX)))
    }
    const up = (): void => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      resizeCleanup.current = null
    }
    resizeCleanup.current = up
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  // 组件卸载时清掉仍在监听的拖拽处理器。
  React.useEffect(() => () => resizeCleanup.current?.(), [])

  /** 标签上的键盘操作：Enter / Space 激活，左右方向键在标签间移动。 */
  const handleTabKey = (event: React.KeyboardEvent<HTMLDivElement>, tab: Tab): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      setActiveTabId(tab.id)
      return
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const index = tabs.findIndex(item => item.id === tab.id)
    if (index < 0) return
    const offset = event.key === 'ArrowLeft' ? -1 : 1
    const next = tabs[(index + offset + tabs.length) % tabs.length]
    if (next === undefined) return
    setActiveTabId(next.id)
    const node = document.getElementById(`dbc-tab-${next.id}`)
    node?.focus()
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
          <Button onClick={() => openTab({ kind: 'history', connectionId: '', connectionName: '', title: t('history') })}>
            <Icon name="history" />{t('history')}
          </Button>
          <Button loading={refreshing} onClick={() => { void loadState() }}><Icon name="refresh" />{t('refresh')}</Button>
          <Button variant="primary" onClick={() => setDialog({ kind: 'connection', mode: 'create' })}><Icon name="plus" />{t('create')}</Button>
        </div>
      </header>

      {phase === 'failed' ? <ErrorBanner error={error} retryLabel={t('retry')} onRetry={() => { void loadState() }} /> : null}
      {storageNotice === null ? null : (
        <div className="dbc-banner dbc-banner--warn" role="status">
          <div className="dbc-banner-body">
            <strong>{t('storageBackupTitle')}</strong>
            {' '}
            {storageNotice.backup === undefined ? null : t('storageBackupHint', { file: storageNotice.backup })}
            {storageNotice.dropped === undefined || storageNotice.dropped === 0 ? null : ` ${t('storageDroppedHint', { count: storageNotice.dropped })}`}
          </div>
          <Button variant="ghost" size="small" ariaLabel={t('close')} onClick={() => setStorageNotice(null)}>
            <Icon name="close" />
          </Button>
        </div>
      )}
      {phase === 'loading' && connections.length === 0 ? <Loading label={t('loading')} /> : null}

      <div className="dbc-body">
        <div
          style={{
            width: sidebarWidth,
            display: 'flex',
            flexDirection: 'column',
            flex: 'none',
            alignSelf: 'stretch',
            minHeight: 0,
            overflow: 'hidden',
          }}
        >
          <Sidebar
            t={t}
            connections={connections}
            capabilities={capabilitiesById}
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
                id={`dbc-tab-${tab.id}`}
                className={`dbc-tab${tab.id === activeTabId ? ' dbc-tab--active' : ''}`}
                role="tab"
                aria-selected={tab.id === activeTabId}
                tabIndex={tab.id === activeTabId ? 0 : -1}
                onClick={() => setActiveTabId(tab.id)}
                onKeyDown={event => handleTabKey(event, tab)}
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
                    requestCloseTab(tab)
                  }}
                >×</button>
              </div>
            ))}
            {!canOpenSqlTab && !canOpenRedisTab ? null : (
              <Button
                size="small"
                variant="ghost"
                title={t('newQuery')}
                onClick={() => {
                  if (selected === undefined) return
                  if (canOpenSqlTab) controller.openSql(selected, selected.database)
                  else controller.openRedis(selected, selected.database ?? '0')
                }}
              ><Icon name="plus" size={12} /></Button>
            )}
          </div>
          <div className="dbc-content">
            {tabs.length === 0 ? (
              <div className="dbc-empty">
                <p className="dbc-empty-title">{t('title')}</p>
                <p className="dbc-hint">{t('emptyHint')}</p>
                <Button variant="primary" onClick={() => setDialog({ kind: 'connection', mode: 'create' })}>{t('create')}</Button>
              </div>
            ) : tabs.map(tab => (
              // 所有标签保持挂载：切回时不会丢掉 SQL 文本、分页 / 筛选与未保存的行内编辑。
              <div
                key={tab.id}
                className="dbc-view"
                role="tabpanel"
                aria-labelledby={`dbc-tab-${tab.id}`}
                hidden={tab.id !== activeTabId}
              >
                {viewProps(tab)}
              </div>
            ))}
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
        <span>{t('tabCount', { count: tabs.length })}</span>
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
          onSaved={(saved, passwordCleared) => {
            setDialog(null)
            setSelectedId(saved.id)
            if (passwordCleared === true) showToast('error', t('passwordClearedHint'))
            else showToast('ok', t('save'))
            void loadState()
          }}
        />
      ) : null}

      {dialog?.kind === 'delete' ? (
        <ConfirmDialog
          title={t('deleteTitle')}
          message={`${t('deleteHint')}\n\n${dialog.connection.name}\n${dialog.connection.endpoint}`}
          confirmLabel={t('delete')}
          cancelLabel={t('cancel')}
          closeLabel={t('close')}
          danger
          Portal={Portal}
          onCancel={() => setDialog(null)}
          onConfirm={() => {
            const target = dialog.connection
            setDialog(null)
            const body = { action: 'delete', id: target.id, confirmName: target.name }
            // 契约 B：删除连接属于危险操作，先签票据再执行。
            void runConfirmed(
              () => api.issueConfirmation(body, { kind: 'config' }),
              ticket => api.action({ ...body, ticket }),
            )
              .then(() => {
                closeTabsForConnection(target.id)
                setSelectedId(previous => (previous === target.id ? null : previous))
              })
              .then(() => loadState())
              .then(() => showToast('ok', t('delete')))
              .catch(deleteError => showToast('error', errorText(deleteError)))
          }}
        />
      ) : null}

      {pendingCloseTab === null ? null : (
        <ConfirmDialog
          title={t('discardTabTitle')}
          message={t('discardTabHint', { title: pendingCloseTab.title })}
          confirmLabel={t('discardTabConfirm')}
          cancelLabel={t('keepTab')}
          closeLabel={t('close')}
          danger
          Portal={Portal}
          onCancel={() => setPendingCloseTab(null)}
          onConfirm={() => {
            const tab = pendingCloseTab
            setPendingCloseTab(null)
            closeTab(tab.id)
          }}
        />
      )}

      <Toast toast={toast} onDismiss={() => setToast(null)} closeLabel={t('close')} />
    </div>
  )
}
