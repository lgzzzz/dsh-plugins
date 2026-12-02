/**
 * 主面板：状态头部、访问地址与设置（端口 + 两侧 TLS + 启停）。
 * 所有文案走 {@link useTranslate}，颜色与描边走 `--dsw-alias-*` 令牌。
 */

import { useEffect, useState } from 'react'
import { saveSettings, type ProxyStatus, type SettingsInput } from './api.ts'
import type { LocaleKey } from './locale.ts'
import { fill } from './locale.ts'
import { useTranslate } from './locale-context.tsx'
import { useProxyStatus } from './use-status.ts'
import css from './Panel.module.css'

type Translate = (key: LocaleKey) => string

/** 状态标签。 */
function phaseLabel(phase: ProxyStatus['phase'], t: Translate): string {
  switch (phase) {
    case 'running': return t('status.running')
    case 'starting': return t('status.starting')
    case 'error': return t('status.error')
    default: return t('status.stopped')
  }
}

/** 是否回环地址（用于区分「本机」与「局域网」）。 */
function isLoopback(url: string): boolean {
  try {
    const host = new URL(url).hostname
    return host === 'localhost' || host === '::1' || host === '[::1]' || host.startsWith('127.')
  } catch {
    return false
  }
}

/**
 * 写剪贴板。优先用异步 Clipboard API；它只在安全上下文可用，
 * 经代理用局域网地址打开面板时退回临时 textarea，避免「复制」直接失效。
 */
async function writeClipboard(text: string): Promise<void> {
  if (navigator.clipboard !== undefined) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      // 权限被拒或页面失焦：继续走兼容路径。
    }
  }

  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-1000px'
  area.style.opacity = '0'
  document.body.appendChild(area)
  try {
    area.select()
    area.setSelectionRange(0, text.length)
    if (!document.execCommand('copy')) throw new Error('copy command failed')
  } finally {
    area.remove()
    active?.focus()
  }
}

/** 一行访问地址：分类、URL、打开与复制。 */
function AddressRow({
  url,
  copied,
  onOpen,
  onCopy,
}: {
  url: string
  copied: string | null
  onOpen: (url: string) => void
  onCopy: (url: string) => void
}) {
  const t = useTranslate()
  const local = isLoopback(url)
  return (
    <div className={css['addressRow']}>
      <span className={css['actions']}>
        <button
          type="button"
          className={css['button']}
          data-variant="primary"
          aria-label={`${t('action.open')} ${url}`}
          onClick={() => {
            onOpen(url)
          }}
        >
          {t('action.open')}
        </button>
        <button
          type="button"
          className={css['button']}
          aria-label={`${t('action.copy')} ${url}`}
          onClick={() => {
            onCopy(url)
          }}
        >
          {copied === url ? t('action.copied') : t('action.copy')}
        </button>
      </span>
      <span className={css['addressKind']} data-secure={url.startsWith('https:') ? 'true' : undefined}>
        {local ? t('label.local') : t('label.lan')}
      </span>
      <code className={css['addressUrl']} title={url}>{url}</code>
    </div>
  )
}

/** 可选值：跟随 / 显式列出。 */
interface Choice<T extends string> {
  value: T | null
  label: string
}

/** 一个下拉字段。 */
function SelectField<T extends string>({
  label,
  value,
  choices,
  disabled,
  onChange,
}: {
  label: string
  value: T | null
  choices: Choice<T>[]
  disabled: boolean
  onChange: (next: T | null) => void
}) {
  return (
    <label className={css['settingRow']}>
      <span className={css['settingLabel']}>{label}</span>
      <select
        className={css['select']}
        value={value ?? '__follow'}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value
          onChange(next === '__follow' ? null : next as T)
        }}
      >
        {choices.map((choice) => (
          <option key={choice.value ?? '__follow'} value={choice.value ?? '__follow'}>{choice.label}</option>
        ))}
      </select>
    </label>
  )
}

/** 一个文本框字段。 */
function TextField({
  label,
  value,
  placeholder,
  disabled,
  onChange,
}: {
  label: string
  value: string
  placeholder?: string
  disabled: boolean
  onChange: (next: string) => void
}) {
  return (
    <label className={css['settingRow']}>
      <span className={css['settingLabel']}>{label}</span>
      <input
        className={css['input']}
        type="text"
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        disabled={disabled}
        onChange={(event) => {
          onChange(event.target.value)
        }}
      />
    </label>
  )
}

/**
 * 设置：改端口与两侧 TLS 并写回插件配置。
 * 动作行只有「停止」与「启动 / 重启」；有未保存的改动时，启动会先保存。
 * 其余字段（监听地址、上游主机）仍在 `cordis.patch.yml` 里改。
 */
function Settings({
  status,
  busy,
  onStartOrRestart,
  onStop,
  onSaved,
}: {
  status: ProxyStatus
  busy: boolean
  onStartOrRestart: () => Promise<void>
  onStop: () => Promise<void>
  onSaved: () => void
}) {
  const t = useTranslate()
  const followListen = status.transport.listen
  const followVerify = status.transport.verify

  // 表单初值取当前生效值；「跟随 DSH」这类推断值只在用户显式选择后才写进 patch。
  const [listen, setListen] = useState(String(status.listen.port))
  const [target, setTarget] = useState(String(status.target.port))
  const [listenTls, setListenTls] = useState<boolean | null>(null)
  const [certFile, setCertFile] = useState('')
  const [keyFile, setKeyFile] = useState('')
  const [verify, setVerify] = useState<SettingsInput['targetVerify']>(null)
  const [caFile, setCaFile] = useState('')
  const [fingerprint, setFingerprint] = useState('')
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<{ listenPort: number; targetPort: number } | null>(null)

  useEffect(() => {
    // 保存成功后先保留提交的值，等状态快照真正读到新端口再对齐。
    if (dirty) return
    if (pending !== null) {
      if (status.listen.port !== pending.listenPort || status.target.port !== pending.targetPort) return
      setPending(null)
    }
    setListen(String(status.listen.port))
    setTarget(String(status.target.port))
  }, [status.listen.port, status.target.port, dirty, pending])

  const listenPort = Number(listen)
  const targetPort = Number(target)
  const valid = Number.isInteger(listenPort) && listenPort >= 1 && listenPort <= 65_535
    && Number.isInteger(targetPort) && targetPort >= 1 && targetPort <= 65_535
  const tlsFieldsValid = listenTls !== true || (certFile.trim() !== '' && keyFile.trim() !== '')

  const markDirty = (): void => {
    setDirty(true)
    setError('')
  }

  /** 把未保存的设置写回配置；没有改动或保存失败时返回是否成功。 */
  const saveIfDirty = async (): Promise<boolean> => {
    if (!dirty) return true
    if (!valid) {
      setError(t('ports.invalid'))
      return false
    }
    if (!tlsFieldsValid) {
      setError(t('tls.invalid'))
      return false
    }
    setSaving(true)
    setError('')
    try {
      await saveSettings({
        listenPort,
        targetPort,
        listenTls,
        listenCertFile: certFile.trim() === '' ? null : certFile.trim(),
        listenKeyFile: keyFile.trim() === '' ? null : keyFile.trim(),
        targetVerify: verify,
        caFile: caFile.trim() === '' ? null : caFile.trim(),
        fingerprintSha256: fingerprint.trim() === '' ? null : fingerprint.trim(),
      })
      setDirty(false)
      setPending({ listenPort, targetPort })
      setSaving(false)
      onSaved()
      // 插件正在重启；状态轮询会读到新端口，启动失败也会出现在 lastError。
      return true
    } catch (caught) {
      const detail = caught instanceof Error ? caught.message : String(caught)
      setError(`${t('ports.saveFailed')}：${detail}`)
      return false
    } finally {
      setSaving(false)
    }
  }

  /** 启动或重启监听；有未保存的设置时先保存，保存后插件会按新配置自动开始监听。 */
  const startOrRestart = async (): Promise<void> => {
    const hasPendingChanges = dirty
    if (!(await saveIfDirty())) return
    if (!hasPendingChanges) await onStartOrRestart()
  }

  const locked = saving || busy
  const active = status.phase === 'running' || status.phase === 'starting'
  const startLabel = saving
    ? active ? t('action.restarting') : t('action.starting')
    : active ? t('action.restart') : t('action.start')

  const listenChoices: Choice<'http' | 'https'>[] = [
    {
      value: null,
      label: fill(t('label.listenTlsFollow'), { protocol: followListen === 'https' ? 'HTTPS' : 'HTTP' }),
    },
    { value: 'https', label: t('label.listenTlsOn') },
    { value: 'http', label: t('label.listenTlsOff') },
  ]
  const verifyChoices: Choice<'ca' | 'fingerprint' | 'insecure'>[] = [
    { value: null, label: fill(t('label.verifyFollow'), { mode: followVerify }) },
    { value: 'ca', label: t('label.verifyCa') },
    { value: 'fingerprint', label: t('label.verifyFingerprint') },
    { value: 'insecure', label: t('label.verifyInsecure') },
  ]

  return (
    <section className={css['section']}>
      <h2 className={css['sectionTitle']}>{t('section.settings')}</h2>
      <div className={css['ports']}>
        <label className={css['settingRow']}>
          <span className={css['settingLabel']}>{t('label.listenPort')}</span>
          <input
            className={css['input']}
            type="number"
            inputMode="numeric"
            min={1}
            max={65_535}
            step={1}
            value={listen}
            disabled={locked}
            onChange={(event) => {
              markDirty()
              setListen(event.target.value)
            }}
          />
        </label>
        <label className={css['settingRow']}>
          <span className={css['settingLabel']}>{t('label.targetPort')}</span>
          <input
            className={css['input']}
            type="number"
            inputMode="numeric"
            min={1}
            max={65_535}
            step={1}
            value={target}
            disabled={locked}
            onChange={(event) => {
              markDirty()
              setTarget(event.target.value)
            }}
          />
        </label>

        <SelectField
          label={t('label.listenTls')}
          value={listenTls === null ? null : listenTls ? 'https' : 'http'}
          choices={listenChoices}
          disabled={locked}
          onChange={(next) => {
            markDirty()
            setListenTls(next === null ? null : next === 'https')
          }}
        />
        {listenTls === true ? (
          <>
            <TextField
              label={t('label.certFile')}
              value={certFile}
              placeholder={status.listen.certFile ?? ''}
              disabled={locked}
              onChange={(next) => {
                markDirty()
                setCertFile(next)
              }}
            />
            <TextField
              label={t('label.keyFile')}
              value={keyFile}
              disabled={locked}
              onChange={(next) => {
                markDirty()
                setKeyFile(next)
              }}
            />
          </>
        ) : null}
        <p className={css['hint']}>{t('hint.tls')}</p>

        <SelectField
          label={t('label.targetVerify')}
          value={verify}
          choices={verifyChoices}
          disabled={locked}
          onChange={(next) => {
            markDirty()
            setVerify(next)
          }}
        />
        {verify === 'ca' ? (
          <>
            <TextField
              label={t('label.caFile')}
              value={caFile}
              placeholder={status.transport.target === 'https' ? '/path/to/ca.pem' : ''}
              disabled={locked}
              onChange={(next) => {
                markDirty()
                setCaFile(next)
              }}
            />
            <p className={css['hint']}>{t('hint.caFile')}</p>
          </>
        ) : null}
        {verify === 'fingerprint' ? (
          <>
            <TextField
              label={t('label.fingerprint')}
              value={fingerprint}
              disabled={locked}
              onChange={(next) => {
                markDirty()
                setFingerprint(next)
              }}
            />
            <p className={css['hint']}>{t('hint.fingerprint')}</p>
          </>
        ) : null}
        {verify === 'insecure' ? <p className={css['hint']}>{t('hint.insecure')}</p> : null}

        <div className={css['portsAction']}>
          <button
            type="button"
            className={css['button']}
            disabled={locked || status.phase === 'stopped'}
            onClick={() => {
              void onStop()
            }}
          >
            {t('action.stop')}
          </button>
          <button
            type="button"
            className={css['button']}
            data-variant="primary"
            disabled={locked}
            onClick={() => {
              void startOrRestart()
            }}
          >
            {startLabel}
          </button>
          {error === '' ? null : <span className={css['settingError']} role="alert">{error}</span>}
        </div>
        <p className={css['hint']}>{t('hint.actions')}</p>
      </div>
    </section>
  )
}

/**
 * 渲染反向代理面板。
 * @returns 面板元素；首次取数完成前显示加载 / 错误占位。
 */
export function ReverseProxyPanel() {
  const t = useTranslate()
  const controller = useProxyStatus()
  const { status, error, busy } = controller
  const [copied, setCopied] = useState<string | null>(null)
  const [copyFailed, setCopyFailed] = useState(false)

  useEffect(() => {
    if (copied === null) return
    const timer = window.setTimeout(() => {
      setCopied(null)
    }, 1600)
    return () => {
      window.clearTimeout(timer)
    }
  }, [copied])

  const open = (url: string): void => {
    window.open(url, '_blank', 'noopener,noreferrer')
  }

  const copy = async (url: string): Promise<void> => {
    try {
      await writeClipboard(url)
      setCopyFailed(false)
      setCopied(url)
    } catch {
      setCopied(null)
      setCopyFailed(true)
    }
  }

  if (status === null) {
    return (
      <div className={css['panel']}>
        <header className={css['header']}>
          <div className={css['heading']}>
            <h1 className={css['title']}>{t('panel')}</h1>
          </div>
        </header>
        <div className={css['body']}>
          {error === '' ? (
            <p className={css['empty']}>{t('common.loading')}</p>
          ) : (
            <div className={css['banner']} role="alert">
              <span className={css['bannerText']}>{t('common.error')}：{error}</span>
              <button
                type="button"
                className={css['button']}
                onClick={() => {
                  void controller.refresh()
                }}
              >
                {t('action.retry')}
              </button>
            </div>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className={css['panel']}>
      <header className={css['header']}>
        <div className={css['heading']}>
          <span className={css['dot']} data-phase={status.phase} aria-hidden="true" />
          <h1 className={css['title']}>{t('panel')}</h1>
          <span className={css['phase']} aria-live="polite">{phaseLabel(status.phase, t)}</span>
        </div>
        <div className={css['route']}>
          <span>{t('label.listen')}</span>
          <code>{status.listen.origin}</code>
          <span className={css['arrow']}>→</span>
          <span>{t('label.target')}</span>
          <code title={status.target.origin}>{status.target.authority}</code>
        </div>
      </header>

      <div className={css['body']}>
        {error === '' ? null : (
          <div className={css['banner']} role="alert">
            <span className={css['bannerText']}>{t('common.error')}：{error}</span>
            <button
              type="button"
              className={css['button']}
              onClick={() => {
                void controller.refresh()
              }}
            >
              {t('action.retry')}
            </button>
          </div>
        )}

        {status.lastError !== null ? (
          <div className={css['banner']} role="alert">
            <span className={css['bannerText']}>
              <strong>{t('error.last')}</strong>：{status.lastError}
            </span>
            {status.phase === 'running' ? null : (
              <button
                type="button"
                className={css['button']}
                disabled={busy}
                onClick={() => {
                  void controller.restart()
                }}
              >
                {t('action.retry')}
              </button>
            )}
          </div>
        ) : null}

        {status.phase === 'error' && status.lastError === null ? (
          <div className={css['banner']} role="alert">
            <span className={css['bannerText']}>{t('status.error')}</span>
            <button
              type="button"
              className={css['button']}
              disabled={busy}
              onClick={() => {
                void controller.restart()
              }}
            >
              {t('action.retry')}
            </button>
          </div>
        ) : null}

        {status.phase === 'stopped' ? (
          <div className={css['banner']} role="alert">
            <span className={css['bannerText']}>{t('status.stopped')}</span>
            <button
              type="button"
              className={css['button']}
              disabled={busy}
              onClick={() => {
                void controller.restart()
              }}
            >
              {t('action.start')}
            </button>
          </div>
        ) : null}

        <section className={css['section']}>
          <h2 className={css['sectionTitle']}>{t('section.addresses')}</h2>
          {status.addresses.length === 0 ? (
            <p className={css['empty']}>
              {status.phase === 'starting' ? t('common.loading') : t('empty.addresses')}
            </p>
          ) : (
            <div className={css['addressList']}>
              {status.addresses.map((url) => (
                <AddressRow
                  key={url}
                  url={url}
                  copied={copied}
                  onOpen={open}
                  onCopy={(target) => {
                    void copy(target)
                  }}
                />
              ))}
            </div>
          )}
          {copyFailed ? <p className={css['copyError']}>{t('copy.failed')}</p> : null}
        </section>

        <Settings
          status={status}
          busy={busy}
          onStartOrRestart={controller.restart}
          onStop={controller.stop}
          onSaved={() => {
            window.setTimeout(() => {
              void controller.refresh()
            }, 1200)
          }}
        />
      </div>
    </div>
  )
}
