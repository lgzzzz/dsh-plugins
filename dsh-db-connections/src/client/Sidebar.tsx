/** 左侧栏：连接列表 + 对象树（库 / schema / 表 / 集合 / Redis 键空间入口）。 */

import React from 'react'
import type { ConnectionView, DatabaseInfo, SchemaInfo, TableInfo, TypeCapabilities } from '../protocol.ts'
import type { Translate } from './format.ts'
import { Badge, Button, EmptyState, Icon, Input } from './ui.tsx'

/** 树控制器：由 Panel 实现，Sidebar 只负责触发。 */
export interface TreeController {
  toggleConnection: (connection: ConnectionView) => void
  toggleDatabase: (connection: ConnectionView, database: string) => void
  toggleSchema: (connection: ConnectionView, database: string, schema: string) => void
  openData: (connection: ConnectionView, database?: string, schema?: string, table?: string) => void
  openStructure: (connection: ConnectionView, database?: string, schema?: string, table?: string) => void
  openSql: (connection: ConnectionView, database?: string, schema?: string) => void
  openMongo: (connection: ConnectionView, database: string, collection: string) => void
  openRedis: (connection: ConnectionView, database: string) => void
  edit: (connection: ConnectionView) => void
  duplicate: (connection: ConnectionView) => void
  remove: (connection: ConnectionView) => void
  create: () => void
  refresh: () => void
  /** 重新加载某个层级的节点；database / schema 为空时按层级推断。 */
  retry: (connection: ConnectionView, database?: string, schema?: string) => void
}

/** Sidebar props。 */
export interface SidebarProps {
  t: Translate
  connections: ConnectionView[]
  /** 按连接 id 关联的类型能力（ConnectionView 本身不带 capabilities）。 */
  capabilities: Record<string, TypeCapabilities | undefined>
  search: string
  onSearchChange: (value: string) => void
  selectedId: string | null
  onSelect: (id: string) => void
  databases: Record<string, DatabaseInfo[]>
  schemas: Record<string, SchemaInfo[]>
  tables: Record<string, TableInfo[]>
  expanded: Record<string, boolean>
  loading: Record<string, boolean>
  errors: Record<string, string>
  controller: TreeController
}

/** 颜色标记 → CSS 颜色。 */
const COLOR_DOT: Record<string, string> = {
  default: 'var(--dsw-alias-state-idle-primary, #9ca3af)',
  blue: '#2f6bff',
  green: '#16a34a',
  amber: '#d97706',
  red: '#d93026',
  purple: '#7c3aed',
}

/** 树节点 key。 */
const connectionKey = (id: string): string => `conn:${id}`
const databaseKey = (id: string, database: string): string => `db:${id}|${database}`
const schemaKey = (id: string, database: string, schema: string): string => `schema:${id}|${database}|${schema}`

/** 行容器。 */
function TreeRow(props: {
  depth: number
  active?: boolean
  icon?: React.ReactNode
  label: React.ReactNode
  meta?: React.ReactNode
  actions?: React.ReactNode
  onClick?: () => void
  onKeyDown?: (event: React.KeyboardEvent<HTMLDivElement>) => void
  title?: string
  expanded?: boolean
  selected?: boolean
  level?: number
}): React.ReactElement {
  return (
    <div
      className={`dbc-tree-node${props.active === true ? ' dbc-tree-node--active' : ''}`}
      style={{ paddingLeft: 4 + props.depth * 14 }}
      onClick={props.onClick}
      onKeyDown={event => {
        // 只处理行本身的按键；行内按钮（操作 / 折叠箭头）的 Enter / Space 不冒泡成整行点击。
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          props.onClick?.()
          return
        }
        props.onKeyDown?.(event)
      }}
      title={props.title}
      role="treeitem"
      tabIndex={0}
      aria-expanded={props.expanded}
      aria-selected={props.selected}
      aria-level={props.level ?? props.depth + 1}
    >
      {props.icon}
      <span className="dbc-tree-label">{props.label}</span>
      {props.meta}
      {props.actions === undefined ? null : (
        <span className="dbc-tree-actions" onClick={event => event.stopPropagation()}>{props.actions}</span>
      )}
    </div>
  )
}

/** 折叠箭头。 */
function Chevron(props: { open: boolean; onClick: () => void; expandLabel: string; collapseLabel: string }): React.ReactElement {
  return (
    <button
      type="button"
      className="dbc-button dbc-button--ghost dbc-button--small"
      style={{ padding: 0, width: 16, height: 16, transform: props.open ? 'rotate(90deg)' : 'none' }}
      onClick={event => {
        event.stopPropagation()
        props.onClick()
      }}
      aria-label={props.open ? props.collapseLabel : props.expandLabel}
    >
      <Icon name="chevron" size={12} />
    </button>
  )
}

/** 侧栏。 */
export function Sidebar(props: SidebarProps): React.ReactElement {
  const { t, controller } = props
  const query = props.search.trim().toLowerCase()
  const visible = props.connections.filter(connection => (
    query === ''
    || connection.name.toLowerCase().includes(query)
    || connection.endpoint.toLowerCase().includes(query)
    || (connection.database ?? '').toLowerCase().includes(query)
  ))

  const renderTables = (
    connection: ConnectionView,
    database: string,
    schema: string | undefined,
    depth: number,
    key: string,
  ): React.ReactNode => {
    const nodeKey = schema === undefined ? databaseKey(connection.id, database) : schemaKey(connection.id, database, schema)
    const open = props.expanded[nodeKey] === true
    const list = props.tables[key] ?? []
    const busy = props.loading[key] === true
    const error = props.errors[key]
    if (!open) return null
    if (busy) return <div className="dbc-loading" style={{ paddingLeft: 8 + depth * 14 }}><span className="dbc-spinner" /><span>{t('loading')}</span></div>
    if (error !== undefined) {
      return (
        <div className="dbc-banner" style={{ marginLeft: 8 + depth * 14 }}>
          <div className="dbc-banner-body">{error}</div>
          <Button size="small" onClick={() => controller.retry(connection, database, schema)}>{t('retry')}</Button>
        </div>
      )
    }
    if (list.length === 0) return <div className="dbc-muted" style={{ padding: '2px 8px', paddingLeft: 8 + depth * 14 }}>{t('noTables')}</div>
    return (
      <>
        {list.map(table => (
          <TreeRow
            key={`${key}:${table.name}`}
            depth={depth}
            icon={<Icon name={table.kind === 'collection' ? 'database' : table.kind === 'view' ? 'table' : 'table'} />}
            label={table.name}
            meta={table.kind === 'view' ? <Badge>{t('views')}</Badge> : table.kind === 'collection' ? <Badge>{t('collections')}</Badge> : null}
            onClick={() => {
              if (table.kind === 'collection') controller.openMongo(connection, database, table.name)
              else controller.openData(connection, database, schema, table.name)
            }}
            actions={(
              <>
                {table.kind === 'collection' ? null : (
                  <Button size="small" variant="ghost" title={t('openStructure')} onClick={() => controller.openStructure(connection, database, schema, table.name)}>
                    <Icon name="structure" size={12} />
                  </Button>
                )}
              </>
            )}
          />
        ))}
      </>
    )
  }

  const renderDatabase = (connection: ConnectionView, database: string, depth: number): React.ReactNode => {
    if (connection.type === 'redis') {
      return (
        <TreeRow
          key={databaseKey(connection.id, database)}
          depth={depth}
          icon={<Icon name="key" />}
          label={`${t('redisDatabase')} ${database}`}
          onClick={() => controller.openRedis(connection, database)}
        />
      )
    }
    const key = databaseKey(connection.id, database)
    const open = props.expanded[key] === true
    const hasSchema = connection.type === 'postgres'
    return (
      <React.Fragment key={key}>
        <TreeRow
          depth={depth}
          icon={(
            <Chevron
              open={open}
              onClick={() => controller.toggleDatabase(connection, database)}
              expandLabel={t('expand')}
              collapseLabel={t('collapse')}
            />
          )}
          label={database}
          expanded={open}
          onClick={() => controller.toggleDatabase(connection, database)}
        />
        {open && hasSchema ? (
          props.loading[`schemas:${connection.id}|${database}`] === true
            ? <div className="dbc-loading" style={{ paddingLeft: 8 + (depth + 1) * 14 }}><span className="dbc-spinner" /><span>{t('loading')}</span></div>
            : props.errors[`schemas:${connection.id}|${database}`] !== undefined
              ? (
                <div className="dbc-banner" style={{ marginLeft: 8 + (depth + 1) * 14 }}>
                  <div className="dbc-banner-body">{props.errors[`schemas:${connection.id}|${database}`]}</div>
                  <Button size="small" onClick={() => controller.retry(connection, database)}>{t('retry')}</Button>
                </div>
              )
              : (props.schemas[`${connection.id}|${database}`] ?? []).map(schema => {
              const skey = schemaKey(connection.id, database, schema.name)
              const sopen = props.expanded[skey] === true
              const tableKey = `${connection.id}|${database}|${schema.name}`
              return (
                <React.Fragment key={skey}>
                  <TreeRow
                    depth={depth + 1}
                    icon={(
                      <Chevron
                        open={sopen}
                        onClick={() => controller.toggleSchema(connection, database, schema.name)}
                        expandLabel={t('expand')}
                        collapseLabel={t('collapse')}
                      />
                    )}
                    label={schema.name}
                    meta={<Badge>{t('schema')}</Badge>}
                    expanded={sopen}
                    onClick={() => controller.toggleSchema(connection, database, schema.name)}
                  />
                  {sopen ? renderTables(connection, database, schema.name, depth + 2, tableKey) : null}
                </React.Fragment>
              )
              })
        ) : null}
        {open && !hasSchema ? renderTables(connection, database, undefined, depth + 1, `${connection.id}|${database}`) : null}
      </React.Fragment>
    )
  }

  return (
    <div className="dbc-sidebar">
      <div className="dbc-sidebar-toolbar">
        <Input
          type="search"
          value={props.search}
          placeholder={t('searchConnections')}
          aria-label={t('searchConnections')}
          onChange={event => props.onSearchChange(event.target.value)}
          style={{ flex: 1 }}
        />
        <Button title={t('refreshConnections')} onClick={controller.refresh}>
          <Icon name="refresh" />
        </Button>
        <Button variant="primary" title={t('create')} onClick={controller.create}>
          <Icon name="plus" />
        </Button>
      </div>
      <div className="dbc-tree" role="tree">
        {visible.length === 0 ? (
          <EmptyState
            title={t('empty')}
            hint={t('emptyHint')}
          />
        ) : visible.map(connection => {
          const key = connectionKey(connection.id)
          const open = props.expanded[key] === true
          const selected = props.selectedId === connection.id
          const databases = props.databases[connection.id] ?? []
          const busy = props.loading[key] === true
          const error = props.errors[key]
          return (
            <React.Fragment key={connection.id}>
              <TreeRow
                depth={0}
                active={selected}
                selected={selected}
                expanded={connection.supported ? open : undefined}
                icon={connection.supported
                  ? (
                    <Chevron
                      open={open}
                      onClick={() => controller.toggleConnection(connection)}
                      expandLabel={t('expand')}
                      collapseLabel={t('collapse')}
                    />
                  )
                  : <span className="dbc-dot" />}
                label={(
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ color: COLOR_DOT[connection.color] ?? COLOR_DOT.default, fontSize: 14 }}>●</span>
                    {connection.name}
                  </span>
                )}
                meta={(
                  <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                    {connection.allowWrites ? <Badge tone="warn">{t('allowWrites')}</Badge> : null}
                    <Badge>{connection.typeLabel}</Badge>
                  </span>
                )}
                title={`${connection.endpoint}${connection.database === undefined ? '' : ` · ${connection.database}`}`}
                onClick={() => {
                  props.onSelect(connection.id)
                  controller.toggleConnection(connection)
                }}
                actions={(
                  <>
                    {props.capabilities[connection.id]?.sql === true ? (
                      <Button size="small" variant="ghost" title={t('newQuery')} onClick={() => controller.openSql(connection, connection.database)}>
                        <Icon name="play" size={12} />
                      </Button>
                    ) : props.capabilities[connection.id]?.command === true ? (
                      <Button
                        size="small"
                        variant="ghost"
                        title={t('newQuery')}
                        onClick={() => controller.openRedis(connection, connection.database ?? '0')}
                      >
                        <Icon name="play" size={12} />
                      </Button>
                    ) : null}
                    <Button size="small" variant="ghost" title={t('editConnection')} onClick={() => controller.edit(connection)}>
                      <Icon name="structure" size={12} />
                    </Button>
                    <Button size="small" variant="ghost" title={t('deleteConnection')} onClick={() => controller.remove(connection)}>
                      <Icon name="trash" size={12} />
                    </Button>
                  </>
                )}
              />
              {!connection.supported ? (
                <div className="dbc-muted" style={{ paddingLeft: 20, fontSize: 11 }}>{t('unsupported')}</div>
              ) : null}
              {open && connection.supported ? (
                busy
                  ? <div className="dbc-loading" style={{ paddingLeft: 20 }}><span className="dbc-spinner" /><span>{t('loading')}</span></div>
                  : error !== undefined
                    ? (
                      <div className="dbc-banner" style={{ marginLeft: 20 }}>
                        <div className="dbc-banner-body">{error}</div>
                        <Button size="small" onClick={() => controller.retry(connection)}>{t('retry')}</Button>
                      </div>
                    )
                    : databases.length === 0
                      ? <div className="dbc-muted" style={{ paddingLeft: 20, fontSize: 12 }}>{t('databases')}: 0</div>
                      : databases.map(database => renderDatabase(connection, database.name, 1))
              ) : null}
            </React.Fragment>
          )
        })}
      </div>
    </div>
  )
}
