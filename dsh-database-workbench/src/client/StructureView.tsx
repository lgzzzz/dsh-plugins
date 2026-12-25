/** 表结构视图：字段、索引、外键与额外选项，只读。 */

import React from 'react'
import type { TableDescription } from '../protocol.ts'
import type { ViewProps } from './types.ts'
import { formatValue } from './format.ts'
import { Badge, Button, EmptyState, ErrorBanner, Icon, Loading } from './ui.tsx'

/** 结构分区：标题 + 可选计数 + 内容。 */
function Section(props: {
  title: React.ReactNode
  count?: number
  children: React.ReactNode
}): React.ReactElement {
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <strong style={{ fontSize: 12.5 }}>{props.title}</strong>
        {props.count === undefined ? null : <Badge>{props.count}</Badge>}
      </div>
      {props.children}
    </section>
  )
}

/** 布尔标记：索引的唯一 / 主键为真时用本地化徽标回显，否则显示破折号。 */
function Flag(props: { on: boolean; label: string }): React.ReactElement {
  return props.on
    ? <Badge>{props.label}</Badge>
    : <span className="dbc-muted">—</span>
}

/** 表结构视图。 */
export function StructureView(props: ViewProps): React.ReactElement {
  const { tab, api, t } = props
  const table = tab.table
  const [description, setDescription] = React.useState<TableDescription | null>(null)
  const [loading, setLoading] = React.useState(false)
  const [error, setError] = React.useState<unknown>(null)
  const [reloadToken, setReloadToken] = React.useState(0)

  // 表身份变化或手动刷新时重新 describe；旧请求用 AbortController 取消。
  React.useEffect(() => {
    if (table === undefined || table === '') {
      setDescription(null)
      setError(null)
      setLoading(false)
      return
    }
    const controller = new AbortController()
    setDescription(null)
    setError(null)
    setLoading(true)
    api.describe({
      connectionId: tab.connectionId,
      ...(tab.database === undefined ? {} : { database: tab.database }),
      ...(tab.schema === undefined ? {} : { schema: tab.schema }),
      table,
    }, { signal: controller.signal })
      .then(response => {
        if (!controller.signal.aborted) setDescription(response.description)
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
  }, [api, reloadToken, tab.connectionId, tab.database, tab.schema, table])

  const reload = (): void => setReloadToken(value => value + 1)

  /** 结构内容：字段表、索引表、外键表与可选的 JSON 区块。 */
  const descriptionView = (data: TableDescription): React.ReactElement => {
    const options = data.options
    const collection = data.collection
    const empty = data.columns.length === 0
      && data.indexes.length === 0
      && data.foreignKeys.length === 0
      && options === undefined
      && collection === undefined
    if (empty) return <EmptyState title={t('noRows')} />
    return (
      <>
        <Section title={t('columns')} count={data.columns.length}>
          {data.columns.length === 0 ? <div className="dbc-muted">{t('noRows')}</div> : (
            <div className="dbc-scroll-x">
              <table className="dbc-preview-table">
                <thead>
                  <tr>
                    <th>{t('name')}</th>
                    <th>{t('type')}</th>
                    <th>{t('nullable')}</th>
                    <th>{t('defaultValue')}</th>
                    <th>{t('key')}</th>
                    <th>{t('extra')}</th>
                    <th>{t('comment')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.columns.map((column, index) => (
                    <tr key={`${column.name}:${index}`}>
                      <td>{column.name}</td>
                      <td className="dbc-mono">{column.dataType}</td>
                      {/* locale 没有「是 / 否」词条，用语义接近的「可选 / 必填」表达可空性。 */}
                      <td>{column.nullable ? t('optional') : t('required')}</td>
                      <td className={column.defaultValue === null || column.defaultValue === undefined ? 'dbc-muted' : undefined}>
                        {formatValue(column.defaultValue, t)}
                      </td>
                      <td>{column.key ?? ''}</td>
                      <td>{column.extra ?? ''}</td>
                      <td title={column.comment}>{column.comment ?? ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        <Section title={t('indexes')} count={data.indexes.length}>
          {data.indexes.length === 0 ? <div className="dbc-muted">{t('noRows')}</div> : (
            <div className="dbc-scroll-x">
              <table className="dbc-preview-table">
                <thead>
                  <tr>
                    <th>{t('name')}</th>
                    <th>{t('unique')}</th>
                    <th>{t('primary')}</th>
                    <th>{t('columns')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.indexes.map((index, position) => (
                    <tr key={`${index.name}:${position}`}>
                      <td>{index.name}</td>
                      <td><Flag on={index.unique} label={t('unique')} /></td>
                      <td><Flag on={index.primary} label={t('primary')} /></td>
                      <td>{index.columns.join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        <Section title={t('foreignKeys')} count={data.foreignKeys.length}>
          {data.foreignKeys.length === 0 ? <div className="dbc-muted">{t('noRows')}</div> : (
            <div className="dbc-scroll-x">
              <table className="dbc-preview-table">
                <thead>
                  <tr>
                    <th>{t('name')}</th>
                    <th>{t('columns')}</th>
                    <th>{t('refTable')}</th>
                    <th>{t('refColumns')}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.foreignKeys.map((foreignKey, position) => (
                    <tr key={`${foreignKey.name}:${position}`}>
                      <td>{foreignKey.name}</td>
                      <td>{foreignKey.columns.join(', ')}</td>
                      <td>{foreignKey.refTable}</td>
                      <td>{foreignKey.refColumns.join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        {options === undefined ? null : (
          <Section title={t('options')}>
            <pre className="dbc-code-block">{JSON.stringify(options, null, 2)}</pre>
          </Section>
        )}
        {collection === undefined ? null : (
          <Section title={t('collection')}>
            <pre className="dbc-code-block">{JSON.stringify(collection, null, 2)}</pre>
          </Section>
        )}
      </>
    )
  }

  return (
    <div className="dbc-content">
      <div className="dbc-toolbar">
        <Icon name="structure" />
        <strong>{table ?? t('structure')}</strong>
        {tab.database === undefined ? null : <Badge>{tab.database}</Badge>}
        {tab.schema === undefined ? null : <Badge>{tab.schema}</Badge>}
        <span className="dbc-toolbar-spacer" />
        <Button size="small" loading={loading} onClick={reload}>
          <Icon name="refresh" size={12} />{t('refresh')}
        </Button>
      </div>
      <div className="dbc-detail" style={{ flex: 1, minHeight: 0 }}>
        {error === null ? null : <ErrorBanner error={error} retryLabel={t('retry')} onRetry={reload} />}
        {description !== null ? (
          descriptionView(description)
        ) : loading ? (
          <Loading label={t('loading')} />
        ) : error !== null ? null : (
          <EmptyState title={table === undefined ? t('noTables') : t('noRows')} />
        )}
      </div>
    </div>
  )
}
