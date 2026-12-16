/**
 * 账户设置 / 首次引导：QQ 邮箱地址、授权码（password 输入，永不回显）、显示名，
 * 连接测试（IMAP / SMTP 分别报告）与清除已保存账户。
 *
 * `onboarding` 模式在未配置账户时显示，提供获取授权码的步骤与「保存并测试 / 仅保存」；
 * `settings` 模式从邮箱界面进入，可更新配置、测试已保存连接与清除凭据。授权码留空表示
 * 沿用已保存的值；保存成功后父级会更新账户摘要，表单不会回填授权码。
 */

import { useState } from 'react'
import type { FormEvent } from 'react'
import type { AccountInput, AccountSummary, ConnectionTestResult } from '../protocol.ts'
import * as api from './api.ts'
import { errorText } from './error-text.ts'
import { isEmailAddress } from './format.ts'
import { localizeConnectionMessage } from './host-messages.ts'
import { fill } from './locale.ts'
import { useTranslate, useUiLocale } from './locale-context.tsx'
import { Banner, Button, Field, Icon, TextInput } from './ui.tsx'
import css from './Settings.module.css'

/** {@link AccountSettings} 的入参。 */
export interface AccountSettingsProps {
  mode: 'onboarding' | 'settings'
  account: AccountSummary
  /** 保存 / 清除成功后父级更新账户摘要。 */
  onAccountChange: (account: AccountSummary) => void
  /** 清除成功：父级按返回的摘要决定留在设置页（环境变量回退）还是回到引导页。 */
  onCleared: (account: AccountSummary) => void
  /** 进入邮箱界面（仅保存成功或从引导页点击「进入邮箱」）。 */
  onEnterMailbox: () => void
}

/** 在 IMAP / SMTP 两行里复用的一行测试结果。 */
function TestRow({ label, part }: { label: string; part: { ok: boolean; message: string } }) {
  const t = useTranslate()
  const locale = useUiLocale()
  const message = localizeConnectionMessage(part.message, t, locale)
  return (
    <div className={css['testRow']}>
      <span className={part.ok ? css['okIcon'] : css['failIcon']} aria-hidden="true">
        <Icon name={part.ok ? 'check' : 'alert'} size={14} />
      </span>
      <span className={css['testProto']}>{label}</span>
      <span className={css['testMsg']}>
        {part.ok ? t('settings.testOk') : t('settings.testFailed')}
        {message !== '' ? ` · ${message}` : ''}
      </span>
    </div>
  )
}

/** 连接测试结果卡片：总体状态 + IMAP / SMTP 分别结果与消息。 */
function TestResultCard({ result }: { result: ConnectionTestResult }) {
  const t = useTranslate()
  return (
    <div className={css['testCard']} data-ok={result.ok} role="status">
      <div className={css['testTitle']}>
        <span className={result.ok ? css['okIcon'] : css['failIcon']} aria-hidden="true">
          <Icon name={result.ok ? 'check' : 'alert'} size={15} />
        </span>
        <span>
          {t('settings.testTitle')} · {result.ok ? t('settings.testOk') : t('settings.testFailed')}
        </span>
      </div>
      <TestRow label={t('settings.testImap')} part={result.imap} />
      <TestRow label={t('settings.testSmtp')} part={result.smtp} />
    </div>
  )
}

/** 账户来源的本地化文案。 */
function sourceLabel(account: AccountSummary, t: (key: 'account.source.credentials' | 'account.source.environment' | 'account.source.none') => string): string {
  if (account.source === 'credentials') return t('account.source.credentials')
  if (account.source === 'environment') return t('account.source.environment')
  return t('account.source.none')
}

/**
 * 渲染账户设置 / 引导卡片。
 * @param props - 模式、当前账户摘要与回调。
 * @returns 设置页元素。
 */
export function AccountSettings({ mode, account, onAccountChange, onCleared, onEnterMailbox }: AccountSettingsProps) {
  const t = useTranslate()
  const locale = useUiLocale()
  const [address, setAddress] = useState(account.address)
  const [displayName, setDisplayName] = useState(account.displayName)
  const [authCode, setAuthCode] = useState('')
  const [addressError, setAddressError] = useState<string | null>(null)
  const [authCodeError, setAuthCodeError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [clearError, setClearError] = useState<string | null>(null)
  const [test, setTest] = useState<ConnectionTestResult | null>(null)
  const [busy, setBusy] = useState<'save' | 'saveTest' | 'test' | 'clear' | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  const [savedOnce, setSavedOnce] = useState(false)

  const locked = busy !== null

  /** 字段被编辑后清掉旧提示与测试结果，避免显示过期的成功状态。 */
  const clearFeedback = (): void => {
    setError(null)
    setNotice(null)
    setTest(null)
    setClearError(null)
  }

  const handleSave = async (andTest: boolean): Promise<void> => {
    if (locked) return
    const trimmedAddress = address.trim()
    const trimmedCode = authCode.trim()
    let invalid = false
    if (trimmedAddress === '') {
      setAddressError(t('settings.addressRequired'))
      invalid = true
    } else if (!isEmailAddress(trimmedAddress)) {
      setAddressError(t('settings.addressInvalid'))
      invalid = true
    } else {
      setAddressError(null)
    }
    if (!account.authCodeSet && trimmedCode === '') {
      setAuthCodeError(t('settings.authCodeRequired'))
      invalid = true
    } else {
      setAuthCodeError(null)
    }
    if (invalid) return

    setError(null)
    setNotice(null)
    setTest(null)
    setBusy(andTest ? 'saveTest' : 'save')
    try {
      const input: AccountInput = { address: trimmedAddress, displayName: displayName.trim() }
      if (trimmedCode !== '') input.authCode = trimmedCode
      const saved = await api.saveAccount(input)
      onAccountChange(saved)
      setAuthCode('')
      setNotice(t('settings.saved'))
      if (mode === 'onboarding') setSavedOnce(true)
      if (andTest) {
        try {
          setTest(await api.testAccount())
        } catch (testError) {
          setError(errorText(testError, t, locale))
        }
      }
      if (mode === 'onboarding' && !andTest) onEnterMailbox()
    } catch (saveError) {
      setError(errorText(saveError, t, locale))
    } finally {
      setBusy(null)
    }
  }

  const handleTestSaved = async (): Promise<void> => {
    if (locked) return
    setError(null)
    setNotice(null)
    setTest(null)
    setBusy('test')
    try {
      setTest(await api.testAccount())
    } catch (testError) {
      setError(errorText(testError, t, locale))
    } finally {
      setBusy(null)
    }
  }

  const handleClear = async (): Promise<void> => {
    if (locked) return
    setClearError(null)
    setNotice(null)
    setTest(null)
    setBusy('clear')
    try {
      const cleared = await api.clearAccount()
      setConfirmClear(false)
      onCleared(cleared)
      if (cleared.configured) {
        // 环境变量仍提供账户：留在设置页，把表单重置为返回的摘要。
        setAddress(cleared.address)
        setDisplayName(cleared.displayName)
        setAuthCode('')
        setNotice(t('settings.clearedEnv'))
      }
    } catch (caught) {
      setClearError(errorText(caught, t, locale))
    } finally {
      setBusy(null)
    }
  }

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    void handleSave(mode === 'onboarding')
  }

  const onboarding = mode === 'onboarding'
  const authCodePlaceholder = account.authCodeSet
    ? t('settings.authCodeKeepPlaceholder')
    : t('settings.authCodePlaceholder')
  const authCodeHint = account.source === 'environment'
    ? `${t('settings.authCodeHint')} ${t('settings.authCodeEnvNote')}`
    : t('settings.authCodeHint')

  return (
    <div className={css['page']}>
      <div className={css['card']}>
        <header>
          <h2 className={css['title']}>{onboarding ? t('onboarding.title') : t('settings.title')}</h2>
          <p className={css['subtitle']}>{onboarding ? t('onboarding.intro') : t('settings.subtitle')}</p>
        </header>

        {onboarding ? (
          <section className={css['steps']}>
            <h3 className={css['stepsTitle']}>{t('settings.stepsTitle')}</h3>
            <ol className={css['stepsList']}>
              <li>{t('settings.step1')}</li>
              <li>{t('settings.step2')}</li>
              <li>{t('settings.step3')}</li>
              <li>{t('settings.step4')}</li>
            </ol>
            <p className={css['note']}>{t('settings.stepsNote')}</p>
          </section>
        ) : (
          <section className={css['summary']} aria-label={t('settings.accountTitle')}>
            <div className={css['summaryRow']}>
              <span className={css['summaryLabel']}>{t('settings.accountTitle')}</span>
              <span className={css['summaryValue']}>{account.address !== '' ? account.address : t('account.notConfigured')}</span>
              <span className={css['badge']}>{sourceLabel(account, t)}</span>
            </div>
            <div className={css['summaryRow']}>
              <span className={css['summaryLabel']}>{t('settings.server')}</span>
              <span className={css['summaryValue']}>
                {fill(t('settings.serverDetail'), {
                  imapHost: account.imapHost,
                  imapPort: String(account.imapPort),
                  smtpHost: account.smtpHost,
                  smtpPort: String(account.smtpPort),
                })}
              </span>
            </div>
            {account.source === 'environment' ? (
              <p className={css['sectionHint']}>{t('account.envNote')}</p>
            ) : null}
          </section>
        )}

        <form className={css['form']} onSubmit={handleSubmit} noValidate>
          <Field label={t('settings.address')} htmlFor="email-account-address" required error={addressError}>
            <TextInput
              id="email-account-address"
              type="email"
              inputMode="email"
              autoComplete="email"
              value={address}
              onChange={(event) => {
                setAddress(event.currentTarget.value)
                setAddressError(null)
                clearFeedback()
              }}
              placeholder={t('settings.addressPlaceholder')}
              disabled={locked}
              aria-invalid={addressError !== null}
            />
          </Field>

          <Field label={t('settings.displayName')} htmlFor="email-account-display-name">
            <TextInput
              id="email-account-display-name"
              value={displayName}
              onChange={(event) => {
                setDisplayName(event.currentTarget.value)
                clearFeedback()
              }}
              placeholder={t('settings.displayNamePlaceholder')}
              autoComplete="name"
              disabled={locked}
            />
          </Field>

          <Field
            label={t('settings.authCode')}
            htmlFor="email-account-auth-code"
            required={!account.authCodeSet}
            hint={authCodeHint}
            error={authCodeError}
          >
            <TextInput
              id="email-account-auth-code"
              type="password"
              value={authCode}
              onChange={(event) => {
                setAuthCode(event.currentTarget.value)
                setAuthCodeError(null)
                clearFeedback()
              }}
              placeholder={authCodePlaceholder}
              autoComplete="new-password"
              spellCheck={false}
              disabled={locked}
              aria-invalid={authCodeError !== null}
            />
          </Field>

          <div className={css['actions']}>
            {onboarding ? (
              <>
                <Button type="submit" variant="primary" loading={busy === 'saveTest'} disabled={locked}>
                  {busy === 'saveTest' ? t('settings.saveTesting') : t('settings.saveAndTest')}
                </Button>
                <Button
                  loading={busy === 'save'}
                  disabled={locked}
                  onClick={() => { void handleSave(false) }}
                >
                  {busy === 'save' ? t('settings.saving') : t('settings.saveOnly')}
                </Button>
              </>
            ) : (
              <>
                <Button type="submit" variant="primary" loading={busy === 'save'} disabled={locked}>
                  {busy === 'save' ? t('settings.saving') : t('settings.save')}
                </Button>
                <Button
                  loading={busy === 'saveTest'}
                  disabled={locked}
                  onClick={() => { void handleSave(true) }}
                >
                  {busy === 'saveTest' ? t('settings.saveTesting') : t('settings.saveAndTest')}
                </Button>
                <Button
                  icon={<Icon name="refresh" size={13} />}
                  loading={busy === 'test'}
                  disabled={locked}
                  onClick={() => { void handleTestSaved() }}
                >
                  {busy === 'test' ? t('settings.testing') : t('settings.testSaved')}
                </Button>
              </>
            )}
          </div>
          {!onboarding ? <p className={css['sectionHint']}>{t('settings.testHint')}</p> : null}
        </form>

        {error !== null ? <Banner severity="error">{error}</Banner> : null}
        {notice !== null ? <Banner severity="success">{notice}</Banner> : null}

        {test !== null ? <TestResultCard result={test} /> : null}

        {onboarding && savedOnce ? (
          <div className={css['actions']}>
            <Button
              variant="primary"
              icon={<Icon name="mail" size={14} />}
              disabled={locked}
              onClick={onEnterMailbox}
            >
              {t('settings.enterMailbox')}
            </Button>
          </div>
        ) : null}

        {!onboarding ? (
          <section className={css['section']}>
            <h3 className={css['sectionTitle']}>{t('settings.clearTitle')}</h3>
            <p className={css['sectionHint']}>{t('settings.clearHint')}</p>
            {confirmClear ? (
              <div className={css['confirmBox']} role="alert">
                <span>{t('settings.clearConfirmText')}</span>
                {clearError !== null ? <span className={css['clearError']}>{clearError}</span> : null}
                <div className={css['confirmActions']}>
                  <Button
                    variant="danger"
                    loading={busy === 'clear'}
                    disabled={locked}
                    onClick={() => { void handleClear() }}
                  >
                    {busy === 'clear' ? t('settings.clearing') : t('settings.clearConfirm')}
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={locked}
                    onClick={() => {
                      setConfirmClear(false)
                      setClearError(null)
                    }}
                  >
                    {t('settings.clearCancel')}
                  </Button>
                </div>
              </div>
            ) : (
              <div className={css['actions']}>
                <Button
                  variant="danger"
                  icon={<Icon name="trash" size={13} />}
                  disabled={locked}
                  onClick={() => { setConfirmClear(true) }}
                >
                  {t('settings.clearAction')}
                </Button>
              </div>
            )}
          </section>
        ) : null}
      </div>
    </div>
  )
}
