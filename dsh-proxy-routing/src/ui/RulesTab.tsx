/**
 * 「规则」页签：临时规则只读提示 + 默认出口 + 有序规则列表 + 校验 / 应用 / 重置。
 *
 * 规则的新增由模型通过工具完成，面板不提供新增表单，只调整启用、顺序与默认出口，
 * 并为失效规则选择新的可用出口。
 * 列表顺序即匹配顺序，上移 / 下移直接改草稿数组；应用前先由 `/check` 拿诊断，
 * 与 `proxy_routing_check` 工具共用同一份后端校验。
 */

import type { Diagnostic, Routing, Rule, TemporaryRuleView } from './api.ts'
import { Button, Chip, Empty, Field, SelectInput, Tag } from './Controls.tsx'
import { DiagnosticList } from './Diagnostics.tsx'
import { exitText, verdictOf, withChinaFlag } from './labels.ts'
import type { ExitLabels } from './labels.ts'
import { fill } from './locale.ts'
import type { LocaleKey } from './locale.ts'
import { useTranslate } from './locale-context.tsx'
import css from './Panel.module.css'

/** 面板词条的翻译函数。 */
type Translate = (key: LocaleKey) => string

/**
 * 规则实际落到哪个节点上：`out` 是某个节点出口时就是这个节点，是 `proxy` 时是当前选中的节点。
 *
 * 节点名永远排在规则名之后；直连 / 拦截与「有 `proxy` 但没选节点」都返回 null，让行内不出现
 * 空的节点徽标。
 * @param rule - 规则。
 * @param labels - 出口名 → 展示名。
 * @param proxyLabel - 当前 `proxy` 出口绑定的节点展示名；没有选中节点时为 null。
 * @param t - 翻译函数。
 * @returns 节点展示名；不需要显示节点时返回 null。
 */
function exitNodeName(
  rule: Rule,
  labels: ExitLabels,
  proxyLabel: string | null,
  t: Translate,
): string | null {
  if (rule.invalid === true) return null
  if (verdictOf(rule.out) !== 'proxy') return null
  return rule.out === 'proxy' ? proxyLabel : exitText(rule.out, labels, t)
}

/**
 * 规则名：有名字显示名字，否则退回 id。
 * @param rule - 带可选名字的规则。
 * @returns 展示文本。
 */
function ruleTitle(rule: { id: string; name?: string }): string {
  return rule.name === undefined || rule.name === '' ? rule.id : rule.name
}

/**
 * 把 match 折成一行摘要（`domain: a, b  ·  port: 443`），规则行与临时规则提示共用。
 * @param match - 匹配条件。
 * @param empty - 没有任何有效条件时的占位文本。
 * @returns 摘要文本。
 */
function matchSummary(match: Rule['match'], empty: string): string {
  const parts: string[] = []
  for (const [key, values] of Object.entries(match)) {
    if (!Array.isArray(values) || values.length === 0) continue
    parts.push(`${key}: ${values.join(', ')}`)
  }
  return parts.length === 0 ? empty : parts.join('  ·  ')
}

/**
 * 临时规则的出口展示文本：内置出口按当前语言显示（代理 / 直连 / 拦截），节点出口显示节点名字。
 * @param rule - 临时规则视图。
 * @param labels - 出口名 → 展示名；作为 `outLabel` 缺席时按出口名显示的兜底。
 * @param t - 翻译函数。
 * @returns 展示文本。
 */
function temporaryTarget(rule: TemporaryRuleView, labels: ExitLabels, t: Translate): string {
  if (rule.out === 'proxy' || rule.out === 'direct' || rule.out === 'block') {
    return exitText(rule.out, labels, t)
  }
  if (rule.outLabel !== '' && rule.outLabel !== rule.out) return withChinaFlag(rule.outLabel)
  return exitText(rule.out, labels, t)
}

/**
 * 临时规则的到期时刻：当天只显示本地时间，跨天带上日期，免得只看时分秒误判。
 * @param expiresAt - 绝对过期时间，毫秒时间戳。
 * @returns 本地时间文本。
 */
function expiryTime(expiresAt: number): string {
  const date = new Date(expiresAt)
  const now = new Date()
  const sameDay = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate()
  return sameDay ? date.toLocaleTimeString() : date.toLocaleString()
}

/**
 * 剩余时间：按天 / 小时 / 分钟 / 秒取两个最大单位，随 `/state` 轮询刷新。
 * @param seconds - 剩余秒数（临时规则视图的 `expiresInSeconds`）。
 * @param t - 翻译函数。
 * @returns 例如 `1 天 3 小时`、`2 小时 5 分`、`3 分 20 秒`、`45 秒`。
 */
function remainingText(seconds: number, t: Translate): string {
  const total = Math.max(0, Math.ceil(seconds))
  if (total >= 86400) {
    return fill(t('rules.temp.remaining.days'), {
      days: String(Math.floor(total / 86400)),
      hours: String(Math.floor((total % 86400) / 3600)),
    })
  }
  if (total >= 3600) {
    return fill(t('rules.temp.remaining.hours'), {
      hours: String(Math.floor(total / 3600)),
      minutes: String(Math.floor((total % 3600) / 60)),
    })
  }
  if (total >= 60) {
    return fill(t('rules.temp.remaining.minutes'), {
      minutes: String(Math.floor(total / 60)),
      seconds: String(total % 60),
    })
  }
  return fill(t('rules.temp.remaining.seconds'), { seconds: String(total) })
}

/** {@link RulesTab} 的入参。 */
export interface RulesTabProps {
  /** 正在编辑的规则库。 */
  draft: Routing
  /** 草稿是否偏离服务端。 */
  dirty: boolean
  /** 是否有写操作在途。 */
  busy: boolean
  /** 可用出口名（默认出口 + 节点 tag + 内置出口）。 */
  exits: readonly string[]
  /** 出口名 → 展示名：默认出口选择框与规则行的节点徽标显示节点名字，`value` / `out` 仍是出口名。 */
  exitLabels: ExitLabels
  /** 当前 `proxy` 出口绑定的节点展示名；没有选中节点时为 null。 */
  proxyLabel: string | null
  /** 当前生效的临时规则；没有（或旧宿主不给）时为 null。只读展示，不提供清除。 */
  temporaryRule: TemporaryRuleView | null
  /** 本次校验 / 应用产生的诊断。 */
  diagnostics: readonly Diagnostic[]
  /** 服务端当前生效规则库的诊断。 */
  storedDiagnostics: readonly Diagnostic[]
  /** 用新草稿替换当前草稿。 */
  onChange: (next: Routing) => void
  /** 只校验。 */
  onCheck: () => void
  /** 校验并应用。 */
  onApply: () => void
  /** 丢弃改动。 */
  onReset: () => void
}

/**
 * 渲染规则页签。
 * @param props - 草稿、诊断与动作回调。
 * @returns 页签内容。
 */
export function RulesTab(props: RulesTabProps) {
  const t = useTranslate()
  const {
    draft, dirty, busy, exits, exitLabels, proxyLabel, temporaryRule, diagnostics, storedDiagnostics,
  } = props

  const update = (next: Routing): void => {
    props.onChange(next)
  }

  const move = (index: number, delta: number): void => {
    const to = index + delta
    if (to < 0 || to >= draft.rules.length) return
    const rules = [...draft.rules]
    const [moved] = rules.splice(index, 1)
    if (moved === undefined) return
    rules.splice(to, 0, moved)
    update({ ...draft, rules })
  }

  const toggle = (index: number, enabled: boolean): void => {
    const rules = draft.rules.map((entry, at) => (
      at === index ? { ...entry, enabled: enabled ? undefined : false } : entry
    ))
    update({ ...draft, rules })
  }

  /**
   * 为失效规则选择可用出口：只改草稿里的 `out` 并显式写 `invalid: false`，不改 `enabled`。
   * 原来停用的规则修复后仍保持停用，由用户决定何时启用。
   */
  const repair = (index: number, out: string): void => {
    if (out === '' || !exits.includes(out)) return
    const rules = draft.rules.map((entry, at) => (
      at === index ? { ...entry, out, invalid: false } : entry
    ))
    update({ ...draft, rules })
  }

  const remove = (index: number): void => {
    update({ ...draft, rules: draft.rules.filter((_, at) => at !== index) })
  }

  // 默认出口不提供 `proxy`：它只是「当前选中节点」的别名，默认出口落到具体节点或
  // direct / block 更明确。旧规则库若已把默认出口写成 proxy，保留一个隐藏项显示真实值，
  // 否则选择框会错位到第一个选项、看起来像是改了配置。
  const defaultExits = exits.filter((exit) => exit !== 'proxy')

  return (
    <div>
      {temporaryRule === null ? null : (
        <div className={css['tempRule']} role="note" data-temporary-rule={temporaryRule.id}>
          <div className={css['tempHead']}>
            <Chip>{t('rules.temp.badge')}</Chip>
            <span className={css['tempName']} title={temporaryRule.id}>{ruleTitle(temporaryRule)}</span>
            <Tag title={temporaryRule.out}>{temporaryTarget(temporaryRule, exitLabels, t)}</Tag>
          </div>
          <span className={css['tempMatch']}>{matchSummary(temporaryRule.match, t('common.none'))}</span>
          <span className={css['tempNote']}>
            {t('rules.temp.overrides')}{' '}
            {fill(t('rules.temp.expires'), {
              time: expiryTime(temporaryRule.expiresAt),
              remaining: remainingText(temporaryRule.expiresInSeconds, t),
            })}
          </span>
        </div>
      )}

      <div className={css['rulesHead']}>
        <Field label={t('rules.default')} layout="inline">
          <SelectInput
            value={draft.default}
            onChange={(event) => { update({ ...draft, default: event.target.value }) }}
          >
            {defaultExits.map((exit) => (
              <option key={exit} value={exit}>{exitText(exit, exitLabels, t)}</option>
            ))}
            {draft.default === 'proxy' ? (
              <option value="proxy" hidden>{exitText('proxy', exitLabels, t)}</option>
            ) : null}
          </SelectInput>
        </Field>
        <div className={css['rulesActions']}>
          <Button disabled={busy} onClick={props.onCheck}>{t('rules.check')}</Button>
          <Button variant="primary" disabled={busy || !dirty} onClick={props.onApply}>{t('rules.apply')}</Button>
          <Button disabled={busy || !dirty} onClick={props.onReset}>{t('rules.reset')}</Button>
          {dirty ? <Chip>{t('rules.dirty')}</Chip> : null}
        </div>
      </div>

      {draft.rules.length === 0 ? <Empty>{t('rules.empty')}</Empty> : null}
      {draft.rules.map((rule, index) => {
        const invalid = rule.invalid === true
        // 节点名放规则名之后：出口列只显示策略（代理 / 直连 / 拦截），与实际去向分两处，顺序固定。
        const nodeName = invalid ? null : exitNodeName(rule, exitLabels, proxyLabel, t)
        return (
          <div
            key={rule.id}
            className={css['row']}
            data-disabled={rule.enabled === false}
            data-invalid={invalid}
          >
            <input
              type="checkbox"
              checked={rule.enabled !== false}
              aria-label={t('rules.enabled')}
              onChange={(event) => {
                toggle(index, event.target.checked)
              }}
            />
            <Button variant="icon" title={t('rules.up')} disabled={index === 0} onClick={() => { move(index, -1) }}>
              ↑
            </Button>
            <Button
              variant="icon"
              title={t('rules.down')}
              disabled={index === draft.rules.length - 1}
              onClick={() => { move(index, 1) }}
            >
              ↓
            </Button>
            <Button variant="icon" title={t('rules.remove')} onClick={() => { remove(index) }}>
              X
            </Button>
            {invalid ? (
              <span className={css['invalidBadge']}>{t('rules.invalid')}</span>
            ) : (
              <Tag title={rule.out}>{exitText(verdictOf(rule.out), exitLabels, t)}</Tag>
            )}
            <span className={css['ruleMain']}>
              <span className={css['ruleName']}>{ruleTitle(rule)}</span>
              <span className={css['ruleMatch']}>{matchSummary(rule.match, '')}</span>
              {invalid ? (
                <span className={css['invalidNote']}>
                  {fill(t('rules.invalid.oldExit'), { exit: rule.out })}
                </span>
              ) : null}
            </span>
            {invalid ? (
              <SelectInput
                className={css['invalidSelect']}
                value=""
                aria-label={t('rules.invalid.select')}
                onChange={(event) => { repair(index, event.target.value) }}
              >
                <option value="" disabled>{t('rules.invalid.select')}</option>
                {exits.map((exit) => (
                  <option key={exit} value={exit}>{exitText(exit, exitLabels, t)}</option>
                ))}
              </SelectInput>
            ) : nodeName === null ? null : <Tag title={rule.out}>{nodeName}</Tag>}
          </div>
        )
      })}

      <DiagnosticList diagnostics={diagnostics} />
      <DiagnosticList diagnostics={storedDiagnostics} />
    </div>
  )
}
