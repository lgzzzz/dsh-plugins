/** 结果网格：只读展示 + 可选行选择 + 可编辑单元格（单击进入编辑）。 */

import React from 'react'
import type { ColumnMeta, TableSort } from '../protocol.ts'
import type { Translate } from './format.ts'
import { formatValue } from './format.ts'

/** 单元格坐标。 */
export interface CellPosition {
  rowIndex: number
  columnIndex: number
}

/** 网格 props。 */
export interface DataGridProps {
  columns: readonly ColumnMeta[]
  rows: readonly unknown[][]
  t: Translate
  /** 显示行号列。 */
  rowNumbers?: boolean
  /** 显示选择列。 */
  selectable?: boolean
  selected?: ReadonlySet<number>
  onSelectedChange?: (next: Set<number>) => void
  /** 列头点击排序。 */
  sort?: TableSort
  onSort?: (column: string) => void
  /**
   * 允许单击进入单元格编辑。
   *
   * 可编辑网格的单击 = 编辑（详情改由调用方的按钮提供）；只读网格的单击 = 查看详情。
   * 两者不共用同一个手势，避免双击时第二击落在详情遮罩上。
   */
  editable?: boolean
  /** 待保存的修改：行下标 → 列名 → 新值；只用于显示，权威状态在 DataView（按主键快照）。 */
  edits?: Readonly<Record<number, Readonly<Record<string, unknown>>>>
  onCellChange?: (rowIndex: number, columnName: string, value: unknown) => void
  /** 只读网格的单击单元格（查看详情）。 */
  onCellClick?: (rowIndex: number, columnIndex: number) => void
  /** 当前聚焦的单元格；可编辑网格用于工具栏「查看单元格」。 */
  activeCell?: CellPosition | null
  onCellFocus?: (cell: CellPosition | null) => void
  /** 空数据文案。 */
  emptyText?: string
  /** 全选框的无障碍文案。 */
  selectAllLabel?: string
  /** 行选择框的无障碍文案（{index} 从 1 开始）。 */
  selectRowLabel?: (index: number) => string
}

/** 单元格展示文本。 */
function displayCell(value: unknown, t: Translate): string {
  return formatValue(value, t)
}

/** 单元格编辑器的初始文本：对象 / 数组用 JSON，避免 `[object Object]`。 */
function editText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** MySQL 的 JSON 类型码（`MYSQL_TYPE_JSON`）；驱动侧会转成可读名，这里做兼容。 */
const MYSQL_JSON_TYPE_CODE = 245

/**
 * 是否 JSON 列（编辑时按 JSON 解析）。
 *
 * 列类型名来自驱动：PostgreSQL 给 `json` / `jsonb`，MySQL 在旧驱动里可能只有数字类型码
 * `245`（`mysql2` 的 `FieldPacket` 没有 `typeName` 时回退成数字）。两种形状都认。
 */
function isJsonColumn(dataType: string | number | undefined | null): boolean {
  if (dataType === undefined || dataType === null) return false
  if (typeof dataType === 'number') return dataType === MYSQL_JSON_TYPE_CODE
  const text = dataType.trim()
  return text === String(MYSQL_JSON_TYPE_CODE) || /json/i.test(text)
}

/** 编辑态。 */
interface Editing {
  row: number
  column: number
  text: string
  /** true 表示提交 NULL（而不是空串）。 */
  nullMode: boolean
  error: string | null
}

/** 数据网格。 */
export function DataGrid(props: DataGridProps): React.ReactElement {
  const { columns, rows, t } = props
  const [editing, setEditing] = React.useState<Editing | null>(null)
  const edits = props.edits ?? {}

  const beginEdit = (rowIndex: number, columnIndex: number, value: unknown): void => {
    setEditing({
      row: rowIndex,
      column: columnIndex,
      text: editText(value),
      nullMode: value === null || value === undefined,
      error: null,
    })
  }

  /** 提交编辑：显式区分空串与 NULL；JSON 列先校验再提交。 */
  const commit = (): void => {
    if (editing === null) return
    const column = columns[editing.column]
    if (column === undefined) {
      setEditing(null)
      return
    }
    const isJson = isJsonColumn(column.dataType)
    const original = rows[editing.row]?.[editing.column]
    let next: unknown
    if (editing.nullMode) {
      next = null
    } else if (editing.text === '') {
      // 文本列保留空串；服务端只会在非文本列把空串归一为 NULL。
      if (isJson) {
        setEditing({ ...editing, error: t('invalidJson') })
        return
      }
      next = ''
    } else if (isJson || (typeof original === 'object' && original !== null)) {
      try {
        next = JSON.parse(editing.text) as unknown
      } catch {
        setEditing({ ...editing, error: t('invalidJson') })
        return
      }
    } else {
      next = editing.text
    }
    props.onCellChange?.(editing.row, column.name, next)
    setEditing(null)
  }

  const selected = props.selected ?? new Set<number>()
  const allSelected = rows.length > 0 && rows.every((_, index) => selected.has(index))
  const toggleAll = (): void => {
    const next = new Set<number>()
    if (!allSelected) rows.forEach((_, index) => next.add(index))
    props.onSelectedChange?.(next)
  }
  const toggleRow = (index: number): void => {
    const next = new Set(selected)
    if (next.has(index)) next.delete(index)
    else next.add(index)
    props.onSelectedChange?.(next)
  }

  if (rows.length === 0) {
    return <div className="dbc-empty"><p className="dbc-empty-title">{props.emptyText ?? t('noRows')}</p></div>
  }

  /** 表头排序：可排序时用真正的按钮，键盘可聚焦。 */
  const headerContent = (column: ColumnMeta): React.ReactNode => {
    const sorted = props.sort?.column === column.name
    const inner = (
      <>
        {column.name}
        {column.dataType === '' ? null : <span className="dbc-muted" style={{ fontWeight: 400, marginLeft: 4 }}>{column.dataType}</span>}
        {sorted ? <span style={{ marginLeft: 4 }}>{props.sort?.direction === 'desc' ? '↓' : '↑'}</span> : null}
      </>
    )
    if (props.onSort === undefined) return inner
    return (
      <button
        type="button"
        className="dbc-th-button"
        onClick={() => props.onSort?.(column.name)}
        aria-label={`${column.name} ${sorted && props.sort?.direction === 'asc' ? t('sortDesc') : t('sortAsc')}`}
      >
        {inner}
      </button>
    )
  }

  return (
    <div className="dbc-grid-wrap">
      <table className="dbc-grid">
        <thead>
          <tr>
            {props.selectable === true ? (
              <th className="dbc-col-check">
                <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label={props.selectAllLabel ?? 'select all'} />
              </th>
            ) : null}
            {props.rowNumbers === true ? <th className="dbc-rowno">#</th> : null}
            {columns.map(column => {
              const sorted = props.sort?.column === column.name
              return (
                <th
                  key={column.name}
                  className={props.onSort === undefined ? undefined : 'dbc-th--sortable'}
                  title={column.dataType}
                  aria-sort={sorted ? (props.sort?.direction === 'asc' ? 'ascending' : 'descending') : undefined}
                >
                  {headerContent(column)}
                </th>
              )
            })}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {props.selectable === true ? (
                <td className="dbc-col-check">
                  <input
                    type="checkbox"
                    checked={selected.has(rowIndex)}
                    onChange={() => toggleRow(rowIndex)}
                    aria-label={props.selectRowLabel?.(rowIndex + 1) ?? `select row ${rowIndex + 1}`}
                  />
                </td>
              ) : null}
              {props.rowNumbers === true ? <td className="dbc-rowno">{rowIndex + 1}</td> : null}
              {columns.map((column, columnIndex) => {
                const rowEdits = edits[rowIndex]
                const changed = rowEdits !== undefined && Object.hasOwn(rowEdits, column.name)
                const value = changed ? rowEdits[column.name] : row[columnIndex]
                const isEditing = editing !== null && editing.row === rowIndex && editing.column === columnIndex
                const active = props.activeCell?.rowIndex === rowIndex && props.activeCell.columnIndex === columnIndex
                return (
                  <td
                    key={column.name}
                    className={[
                      value === null || value === undefined ? 'dbc-cell--null' : '',
                      changed ? 'dbc-cell--changed' : '',
                      props.editable === true ? 'dbc-cell--editable' : '',
                      active ? 'dbc-cell--active' : '',
                      isEditing ? 'dbc-cell--editing' : '',
                      isEditing && editing.error !== null ? 'dbc-cell--invalid' : '',
                    ].filter(Boolean).join(' ') || undefined}
                    tabIndex={props.editable === true ? 0 : undefined}
                    onFocus={() => props.onCellFocus?.({ rowIndex, columnIndex })}
                    onKeyDown={event => {
                      if (props.editable !== true || isEditing) return
                      if (event.key === 'Enter' || event.key === 'F2') {
                        event.preventDefault()
                        beginEdit(rowIndex, columnIndex, value)
                      }
                    }}
                    onClick={() => {
                      // 正在编辑时，点击输入框 / NULL 按钮不能重新进入编辑（否则会清掉已输入的文本）。
                      if (isEditing) return
                      props.onCellFocus?.({ rowIndex, columnIndex })
                      if (props.editable === true) beginEdit(rowIndex, columnIndex, value)
                      else props.onCellClick?.(rowIndex, columnIndex)
                    }}
                    title={isEditing && editing.error !== null ? editing.error : displayCell(value, t)}
                  >
                    {isEditing ? (
                      <span className="dbc-cell-editor">
                        <input
                          className="dbc-cell-input"
                          autoFocus
                          value={editing.nullMode ? '' : editing.text}
                          placeholder={editing.nullMode ? 'NULL' : undefined}
                          onChange={event => setEditing({ ...editing, text: event.target.value, nullMode: false, error: null })}
                          onBlur={commit}
                          onKeyDown={event => {
                            if (event.key === 'Enter') {
                              event.preventDefault()
                              commit()
                            } else if (event.key === 'Escape') {
                              event.preventDefault()
                              setEditing(null)
                            }
                          }}
                        />
                        <button
                          type="button"
                          className={`dbc-null-toggle${editing.nullMode ? ' dbc-null-toggle--active' : ''}`}
                          title={t('setNull')}
                          aria-label={t('setNull')}
                          onMouseDown={event => event.preventDefault()}
                          onClick={() => setEditing({ ...editing, nullMode: true, text: '', error: null })}
                        >∅</button>
                      </span>
                    ) : displayCell(value, t)}
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
