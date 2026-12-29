/**
 * 「设置 → 通用设置 → 会话偏好」里的「提前自动压缩」设置项。
 *
 * 读写 Host 的 volatile 配置 `thresholdRatio`（entry id / configForms 命名空间：
 * dsh-early-compaction）。界面用百分比编辑（1–90，步进 0.1），说明给出 1M 窗口的预估触发
 * token 与“只下调、不上调”提示；应用调用 `form.set('thresholdRatio', ratio)`，Host 收到
 * `loader/volatile-update` 后立即重算阈值，无需重挂插件或重启。
 *
 * 快照通过 `useSyncExternalStore` 订阅 ConfigForm；不可用时显示不可用文案且不渲染控件，
 * loading / 只读 / 保存中禁用控件。草稿用 `null` 表示“跟随快照”，外部快照换算出的百分比
 * 变化时才重新挂回，用户输入期间不会被每次 render 覆盖。
 *
 * 运行时只 import react 与本地文件；DSH 包全部 `import type`（构建纯度门要求）。
 */
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { ConfigForm } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { NS, translateZh, type EarlyCompactionKey } from './client-locales.ts'
import {
  DEFAULT_CONTEXT_WINDOW,
  MAX_PERCENT,
  MIN_PERCENT,
  estimateThresholdTokens,
  formatPercent,
  formatTokens,
  parsePercentInput,
  percentToThresholdRatio,
  resolveThresholdRatio,
  roundPercent,
  samePercent,
  thresholdRatioToPercent,
} from './settings-model.ts'
import css from './settings.module.css'

/** 「已保存」提示的展示时长（毫秒）。 */
const SAVED_NOTICE_MS = 2500

/** 注入面：本插件 entry 的配置表单（读取快照并写回 thresholdRatio）。 */
export interface EarlyCompactionSettingsInjected {
  readonly form: ConfigForm<{ thresholdRatio: number }>
}

/** 完整槽位 props：槽位运行时 + 本插件字典 + 配置表单注入面。 */
export type EarlyCompactionSettingsRowProps =
  PropsRuntime<'settings.general.group.display.item'>
  & PropsLocale<typeof NS>
  & InjectFace<EarlyCompactionSettingsInjected>

/**
 * 渲染「提前自动压缩」设置行。
 * @param props - 槽位运行时、注入的配置表单与翻译函数。
 * @returns 设置行；配置命名空间不可用时只显示不可用文案。
 */
export function EarlyCompactionSettingsRow({
  form,
  t = translateZh,
}: EarlyCompactionSettingsRowProps): ReactNode {
  // ConfigFormController 的方法依赖 `this`，必须经 form.xxx(...) 调用，不能裸传方法引用。
  const subscribe = useCallback((listener: () => void) => form.subscribe(listener), [form])
  const getSnapshot = useCallback(() => form.getSnapshot(), [form])
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const currentRatio = resolveThresholdRatio(snapshot.value)
  const currentPercent = currentRatio === undefined ? undefined : thresholdRatioToPercent(currentRatio)
  const unavailable = snapshot.status === 'unavailable'
    || (snapshot.status === 'ready' && currentRatio === undefined)

  const [draft, setDraft] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<EarlyCompactionKey | null>(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveToken = useRef(0)
  const ids = useId()

  // 外部快照换算出的百分比变化时重新跟随快照；用户输入期间 currentPercent 不变，不会覆盖草稿。
  useEffect(() => {
    setDraft(null)
  }, [currentPercent])

  // 卸载后让在途保存失效，并清掉「已保存」计时器。
  useEffect(() => () => {
    saveToken.current += 1
    if (savedTimer.current !== null) {
      clearTimeout(savedTimer.current)
      savedTimer.current = null
    }
  }, [])

  const ready = snapshot.status === 'ready' && currentRatio !== undefined && currentPercent !== undefined
  const writable = ready && snapshot.writable
  const loading = !ready

  const displayedDraft = draft ?? (currentPercent === undefined ? '' : formatPercent(currentPercent))
  const parsed = parsePercentInput(displayedDraft)
  const normalizedDraftPercent = parsed.ok ? roundPercent(parsed.percent) : undefined
  const unchanged = parsed.ok && currentPercent !== undefined && samePercent(parsed.percent, currentPercent)
  const canApply = writable && !saving && parsed.ok && !unchanged
  const draftError: EarlyCompactionKey | null = parsed.ok
    ? null
    : parsed.error === 'range' ? 'errorRange' : 'errorNumber'
  const errorKey: EarlyCompactionKey | null = writable ? saveError ?? draftError : null

  const description = currentRatio !== undefined && currentPercent !== undefined && snapshot.status === 'ready'
    ? t('description', {
        percent: formatPercent(currentPercent),
        tokens: formatTokens(estimateThresholdTokens(currentRatio)),
        window: formatTokens(DEFAULT_CONTEXT_WINDOW),
      })
    : t('loading')

  const clearSavedTimer = (): void => {
    if (savedTimer.current !== null) {
      clearTimeout(savedTimer.current)
      savedTimer.current = null
    }
  }

  const onDraftChange = (value: string): void => {
    setDraft(value)
    setSaveError(null)
    setSaved(false)
    clearSavedTimer()
  }

  const apply = async (): Promise<void> => {
    if (!canApply || !parsed.ok || normalizedDraftPercent === undefined) return
    const token = saveToken.current + 1
    saveToken.current = token
    clearSavedTimer()
    setSaveError(null)
    setSaved(false)
    setSaving(true)
    let accepted = false
    try {
      accepted = await form.set('thresholdRatio', percentToThresholdRatio(normalizedDraftPercent))
    } catch {
      accepted = false
    }
    if (token !== saveToken.current) return
    setSaving(false)
    if (!accepted) {
      setSaveError('errorSave')
      return
    }
    setDraft(formatPercent(normalizedDraftPercent))
    setSaved(true)
    savedTimer.current = setTimeout(() => {
      savedTimer.current = null
      setSaved(false)
    }, SAVED_NOTICE_MS)
  }

  if (unavailable) {
    return (
      <div className={css.row}>
        <div className={css.rowText}>
          <div className={css.title}>{t('title')}</div>
          <div className={css.desc}>{t('errorUnavailable')}</div>
        </div>
      </div>
    )
  }

  const descriptionId = `${ids}-description`
  const readOnlyId = `${ids}-readonly`
  const errorId = `${ids}-error`
  const describedBy = [
    descriptionId,
    ready && !snapshot.writable ? readOnlyId : null,
    errorKey !== null ? errorId : null,
  ].filter((id): id is string => id !== null).join(' ')

  return (
    <div className={css.row} aria-busy={loading || saving}>
      <div className={css.rowText}>
        <div className={css.title}>{t('title')}</div>
        <div className={css.desc} id={descriptionId}>{description}</div>
        {ready && !snapshot.writable && (
          <div className={css.desc} id={readOnlyId}>{t('readOnly')}</div>
        )}
        {errorKey !== null && (
          <div className={css.error} id={errorId} role="alert">{t(errorKey)}</div>
        )}
        {saved && ready && (
          <div className={css.saved} role="status">{t('saved')}</div>
        )}
      </div>
      <div className={css.controls}>
        <div className={css.field}>
          <input
            id={`${ids}-input`}
            className={css.input}
            type="number"
            min={MIN_PERCENT}
            max={MAX_PERCENT}
            step={0.1}
            inputMode="decimal"
            autoComplete="off"
            value={displayedDraft}
            placeholder="50"
            aria-label={t('inputLabel')}
            aria-invalid={errorKey !== null}
            aria-describedby={describedBy === '' ? undefined : describedBy}
            disabled={!writable || saving}
            onChange={(event) => { onDraftChange(event.target.value) }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
              event.preventDefault()
              void apply()
            }}
          />
          <span className={css.unit} aria-hidden="true">%</span>
        </div>
        <button
          type="button"
          className={css.apply}
          disabled={!canApply}
          onClick={() => { void apply() }}
        >
          {saving ? t('saving') : t('apply')}
        </button>
      </div>
    </div>
  )
}
