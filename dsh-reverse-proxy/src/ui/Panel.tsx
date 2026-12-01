/**
 * 主面板：状态头部、访问地址、运行计数与两条安全说明。
 * 所有文案走 {@link useTranslate}，颜色与描边走 `--dsw-alias-*` 令牌。
 */

import { useEffect, useState } from 'react'
import { savePorts, type ProxyStatus } from './api.ts'
import { fill, type LocaleKey } from './locale.ts'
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

/** 把毫秒格式化成不啰嗦的时长。 */
function formatUptime(status: ProxyStatus, t: Translate): string {
  if (status.phase !== 'running') return '—'
  const totalSeconds = Math.max(0, Math.floor(status.uptimeMs / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) return fill(t('uptime.hours'), { h: String(hours), m: String(minutes) })
  if (minutes > 0) return fill(t('uptime.minutes'), { m: String(minutes), s: String(seconds) })
  return fill(t('uptime.seconds'), { s: String(seconds) })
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
      <span className={css['addressKind']}>{local ? t('label.local') : t('label.lan')}</span>
      <code className={css['addressUrl']} title={url}>{url}</code>
    </div>
  )
}

/** 一个指标卡片。 */
function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className={css['stat']}>
      <span className={css['statLabel']}>{label}</span>
      <span className={css['statValue']}>{value}</span>
    </div>
  )
}

/**
 * 端口设置：改监听端口与目标端口并写回插件配置。
 * Host 等其余字段仍在 `cordis.patch.yml` 里改。
 */
function PortSettings({ status, onSaved }: { status: ProxyStatus; onSaved: () => void }) {
  const t = useTranslate()
  const [listen, setListen] = useState(String(status.listen.port))
  const [target, setTarget] = useState(String(status.target.port))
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

  const submit = async (): Promise<void> => {
    if (!valid) {
      setError(t('ports.invalid'))
      return
    }
    if (!dirty) return
    setSaving(true)
    setError('')
    try {
      await savePorts({ listenPort, targetPort })
      setDirty(false)
      setPending({ listenPort, targetPort })
      setSaving(false)
      onSaved()
      // 插件正在重启；状态轮询会读到新端口，启动失败也会出现在 lastError。
    } catch (caught) {
      const detail = caught instanceof Error ? caught.message : String(caught)
      setError(`${t('ports.saveFailed')}：${detail}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className={css['section']}>
      <h2 className={css['sectionTitle']}>{t('section.ports')}</h2>
      <form
        className={css['ports']}
        onSubmit={(event) => {
          event.preventDefault()
          void submit()
        }}
      >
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
            disabled={saving}
            onChange={(event) => {
              setDirty(true)
              setListen(event.target.value)
              setError('')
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
            disabled={saving}
            onChange={(event) => {
              setDirty(true)
              setTarget(event.target.value)
              setError('')
            }}
          />
        </label>
        <div className={css['portsAction']}>
          <button
            type="submit"
            className={css['button']}
            data-variant="primary"
            disabled={!dirty || saving}
          >
            {saving ? t('action.saving') : t('action.savePorts')}
          </button>
          {error === '' ? null : <span className={css['settingError']} role="alert">{error}</span>}
        </div>
      </form>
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

  const active = status.counters.activeRequests + status.counters.activeUpgrades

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
          <code>{status.listen.authority}</code>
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
              {t('action.retry')}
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

        <section className={css['section']}>
          <h2 className={css['sectionTitle']}>{t('section.stats')}</h2>
          <div className={css['stats']}>
            <Stat label={t('label.uptime')} value={formatUptime(status, t)} />
            <Stat label={t('label.requests')} value={String(status.counters.requests)} />
            <Stat label={t('label.upgrades')} value={String(status.counters.upgrades)} />
            <Stat label={t('label.active')} value={String(active)} />
          </div>
        </section>

        <PortSettings
          status={status}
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
