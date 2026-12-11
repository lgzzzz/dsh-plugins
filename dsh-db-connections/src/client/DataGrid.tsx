/** 结果网格：只读展示 + 可选行选择 + 可编辑单元格（双击进入）。 */

import React from 'react'
import type { ColumnMeta, TableSort } from '../protocol.ts'
import type { Translate } from './format.ts'
import { formatValue } from './format.ts'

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
  /** 允许双击编辑。 */
  editable?: boolean
  /** 待保存的修改：`${rowIndex}:${columnIndex}` → 新值。 */
  changes?: Record<string, unknown>
  onCellChange?: (rowIndex: number, columnIndex: number, value: unknown) => void
  /** 单击单元格（查看详情）。 */
  onCellClick?: (rowIndex: number, columnIndex: number) => void
  /** 空数据文案。 */
  emptyText?: string
}

/** 修改 key。 */
export function changeKey(rowIndex: number, columnIndex: number): string {
  return `${rowIndex}:${columnIndex}`
}

/** 单元格展示文本。 */
function displayCell(value: unknown, t: Translate): string {
  return formatValue(value, t)
}

/** 数据网格。 */
export function DataGrid(props: DataGridProps): React.ReactElement {
  const { columns, rows, t } = props
  const [editing, setEditing] = React.useState<{ row: number; column: number; value: string } | null>(null)
  const changes = props.changes ?? {}

  const commit = (): void => {
    if (editing === null) return
    const text = editing.value
    props.onCellChange?.(editing.row, editing.column, text === '' ? null : text)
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

  return (
    <div className="dbc-grid-wrap">
      <table className="dbc-grid">
        <thead>
          <tr>
            {props.selectable === true ? (
              <th className="dbc-col-check">
                <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="select all" />
              </th>
            ) : null}
            {props.rowNumbers === true ? <th className="dbc-rowno">#</th> : null}
            {columns.map(column => {
              const sorted = props.sort?.column === column.name
              return (
                <th
                  key={column.name}
                  className={props.onSort === undefined ? undefined : 'dbc-th--sortable'}
                  onClick={() => props.onSort?.(column.name)}
                  title={column.dataType}
                >
                  {column.name}
                  {column.dataType === '' ? null : <span className="dbc-muted" style={{ fontWeight: 400, marginLeft: 4 }}>{column.dataType}</span>}
                  {sorted ? <span style={{ marginLeft: 4 }}>{props.sort?.direction === 'desc' ? '↓' : '↑'}</span> : null}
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
                    aria-label={`select row ${rowIndex + 1}`}
                  />
                </td>
              ) : null}
              {props.rowNumbers === true ? <td className="dbc-rowno">{rowIndex + 1}</td> : null}
              {columns.map((column, columnIndex) => {
                const key = changeKey(rowIndex, columnIndex)
                const changed = Object.hasOwn(changes, key)
                const value = changed ? changes[key] : row[columnIndex]
                const isEditing = editing !== null && editing.row === rowIndex && editing.column === columnIndex
                return (
                  <td
                    key={column.name}
                    className={[
                      value === null || value === undefined ? 'dbc-cell--null' : '',
                      changed ? 'dbc-cell--changed' : '',
                      props.editable === true ? 'dbc-cell--editable' : '',
                    ].filter(Boolean).join(' ') || undefined}
                    onDoubleClick={() => {
                      if (props.editable !== true) return
                      setEditing({ row: rowIndex, column: columnIndex, value: value === null || value === undefined ? '' : String(value) })
                    }}
                    onClick={() => props.onCellClick?.(rowIndex, columnIndex)}
                    title={displayCell(value, t)}
                  >
                    {isEditing ? (
                      <input
                        className="dbc-cell-input"
                        autoFocus
                        value={editing.value}
                        onChange={event => setEditing({ ...editing, value: event.target.value })}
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
