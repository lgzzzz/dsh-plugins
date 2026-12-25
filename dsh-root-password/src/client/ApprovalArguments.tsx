/**
 * 工具审批卡里的参数区：按 JSON 顺序直接展示全部顶层参数；命令字段由卡片单独的
 * 「将执行的命令」块展示，这里通过 `omitKey` 避免重复。纯展示组件。
 */
import type { ReactElement } from 'react'
import type { Translate } from './locale.ts'
import type { ApprovalArgumentRow, ApprovalArgumentView } from './queue.ts'

/** 参数区 props。 */
export interface ApprovalArgumentsProps {
  /** 参数区容器 id，供卡片 `aria-describedby` 使用。 */
  readonly id?: string
  /** `approvalArguments()` 的结果；null 表示没有关联到 tool/call。 */
  readonly view: ApprovalArgumentView | null
  /** 已在命令块展示的参数名（bash 的 `command` / terminal_send 的 `text`）。 */
  readonly omitKey?: string | null
  /** 本插件的 locale 翻译函数。 */
  readonly t: Translate
}

/**
 * 渲染一条参数值的展示文本；超长截断时在末尾标注原始字符数。
 * @param row - 参数行。
 * @param t - 翻译函数。
 * @returns 可渲染文本。
 */
function displayText(row: ApprovalArgumentRow, t: Translate): string {
  if (!row.truncated) return row.text
  return `${row.text}\n${t('approvalArgTruncated', { total: row.totalChars })}`
}

/**
 * 渲染一条参数（参数名 + 文本或代码块）。
 * @param props - 参数行、是否原始回退与翻译函数。
 * @returns 参数元素。
 */
function ArgumentRow({ row, rawFallback, t }: {
  readonly row: ApprovalArgumentRow
  readonly rawFallback: boolean
  readonly t: Translate
}): ReactElement {
  const text = displayText(row, t)
  return (
    <div className="dsh-root-password-field" data-root-password-param-key={row.key}>
      <div className="dsh-root-password-label dsh-root-password-param-key">
        {rawFallback ? t('approvalRawArguments') : row.key}
      </div>
      {row.block ? (
        <pre className="dsh-root-password-command" tabIndex={0}>{text}</pre>
      ) : (
        <div className="dsh-root-password-param-value">{text}</div>
      )}
    </div>
  )
}

/**
 * 渲染审批卡的参数区。没有参数且不存在命令块时返回 null；参数为空对象时仍明确显示
 * 「无参数」；坏 JSON / 非对象等原始回退和正常对象都直接显示全部参数。
 * @param props - 参数视图、命令块占用的键与翻译函数。
 * @returns 参数区元素，或 null。
 */
export function ApprovalArguments({
  id,
  view,
  omitKey,
  t,
}: ApprovalArgumentsProps): ReactElement | null {
  if (view === null) return null
  const rows = omitKey === undefined || omitKey === null
    ? view.rows
    : view.rows.filter(row => row.key !== omitKey)
  if (rows.length === 0) {
    if (!view.empty) return null
    return (
      <div id={id} className="dsh-root-password-params" data-root-password-params="">
        <div className="dsh-root-password-params-title">{t('approvalParamsLabel')}</div>
        <div className="dsh-root-password-param-empty">{t('approvalParamsEmpty')}</div>
      </div>
    )
  }
  return (
    <div id={id} className="dsh-root-password-params" data-root-password-params="">
      <div className="dsh-root-password-params-title">{t('approvalParamsLabel')}</div>
      {rows.map((row, index) => (
        <ArgumentRow
          key={`${row.key}-${String(index)}`}
          row={row}
          rawFallback={view.rawFallback}
          t={t}
        />
      ))}
    </div>
  )
}
