/**
 * `shell.overlay` 里的 root 权限卡片。
 *
 * 组件常驻（没有待处理提示时返回 `null`），每秒轮询 `/root-password-api/pending`，
 * 有提示时渲染模态卡片：显示目标、目录、模型给的用途说明与**完整命令**，要求用户确认或
 * 输入 sudo 密码。密码只存在于本地 React 状态和一次 POST 请求体里，不写 storage、不写草稿、
 * 不打印日志。提交成功后立即清空输入并移除卡片；下一个提示（例如密码错误后的重试）出现时
 * 重新聚焦。
 *
 * 卡片通过 `useDocumentPortal` 挂到 document.body，避免被 `shell.overlay` 所在层的
 * stacking context 压在 DSH Modal / 移动端抽屉下面；键盘归属由 document 捕获阶段监听器
 * 持有（Escape 取消、Tab 在卡片内循环），所以焦点意外落到 body 时仍然有效。
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ComponentType,
  type FormEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import {
  ANSWER_PATH,
  MAX_PASSWORD_LENGTH,
  PENDING_PATH,
  type PendingResponse,
  type PromptAction,
  type PromptView,
} from '../protocol.ts'
import type { Translate } from './locale.ts'
import {
  buildAnswer,
  formatRemaining,
  isInsecureTransport,
  remainingMs,
  sortPrompts,
} from './model.ts'

/** 文档 portal 组件的最小形状（由 `useDocumentPortal` 返回）。 */
type PortalComponent = ComponentType<{ children?: ReactNode }>

/** 卡片 props：翻译函数与标准 `useDocumentPortal` 座位。 */
export interface PromptCardProps {
  readonly t: Translate
  readonly useDocumentPortal?: () => PortalComponent | null
}

/** 轮询间隔（毫秒）。 */
const POLL_MS = 1000
/** 回答请求的超时（毫秒）；超时后恢复输入并提示网络错误。 */
const ANSWER_TIMEOUT_MS = 30_000
/** 卡片内可聚焦元素。 */
const FOCUSABLE_SELECTOR = 'button:not([disabled]), input:not([disabled]), [tabindex="0"]'

/** 取当前页面是否经由非本机明文 HTTP 打开。 */
function pageUsesInsecureTransport(): boolean {
  return isInsecureTransport(window.location.protocol, window.location.hostname)
}

/** 卡片内当前可见、可聚焦的控件（含用于阅读 / 滚动的命令块）。 */
function focusablesWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter(element => element.getClientRects().length > 0)
}

/**
 * root 权限提示卡片。
 * @param props - 翻译函数与标准 portal 座位。
 * @returns 卡片元素；没有待处理提示时为 `null`。
 */
export function PromptCard({ t, useDocumentPortal }: PromptCardProps): ReactElement | null {
  const [prompts, setPrompts] = useState<PromptView[]>([])
  const [receivedAt, setReceivedAt] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [password, setPassword] = useState('')
  const [revealed, setRevealed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [offline, setOffline] = useState(false)

  const cardRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const expiredRef = useRef(false)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  /** 已在本页提交 / 取消过的提示 id；用于挡住回答之前发出的那一次轮询回包。 */
  const answeredRef = useRef<Set<string>>(new Set())
  /** 供 document 级键盘监听器读取的最新状态 / 动作，避免每次重挂监听。 */
  const busyRef = useRef(false)
  busyRef.current = busy
  const answerRef = useRef<(action: PromptAction) => void>(() => {})
  const baseId = useId()
  const titleId = `${baseId}-title`
  const introId = `${baseId}-intro`
  const warningId = `${baseId}-warning`
  const insecureId = `${baseId}-insecure`
  const commandId = `${baseId}-command`
  const lastErrorId = `${baseId}-last-error`

  const current = prompts[0] ?? null
  const currentId = current?.id ?? null
  const kind = current?.kind ?? null
  const open = current !== null
  const remaining = current === null ? 0 : remainingMs(current, receivedAt, now)
  const expired = current !== null && remaining <= 0
  expiredRef.current = expired

  // 轮询：串行执行，回答前发出的回包不会把已结束的提示又带回来。
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined

    const tick = async (): Promise<void> => {
      if (stopped || controller !== undefined) return
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      const next = new AbortController()
      controller = next
      try {
        const response = await fetch(PENDING_PATH, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
          signal: next.signal,
        })
        if (stopped) return
        if (response.status === 401 || response.status === 403) {
          // 非 owner 视角（或会话失效）不显示也不保留任何提示。
          setPrompts([])
          setOffline(false)
          return
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = await response.json() as PendingResponse
        if (stopped) return
        const raw = Array.isArray(data?.prompts) ? data.prompts : []
        const answered = answeredRef.current
        for (const id of [...answered]) {
          if (!raw.some(prompt => prompt.id === id)) answered.delete(id)
        }
        const list = sortPrompts(raw).filter(prompt => !answered.has(prompt.id))
        setPrompts(list)
        const stamp = Date.now()
        setReceivedAt(stamp)
        setNow(stamp)
        setOffline(false)
      } catch (caught) {
        if (stopped || next.signal.aborted) return
        void caught
        setOffline(true)
      } finally {
        if (controller === next) controller = undefined
        if (!stopped) timer = setTimeout(() => { void tick() }, POLL_MS)
      }
    }

    const refreshSoon = (): void => {
      if (document.visibilityState === 'visible') void tick()
    }
    void tick()
    document.addEventListener('visibilitychange', refreshSoon)
    window.addEventListener('focus', refreshSoon)
    window.addEventListener('online', refreshSoon)
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      controller?.abort()
      document.removeEventListener('visibilitychange', refreshSoon)
      window.removeEventListener('focus', refreshSoon)
      window.removeEventListener('online', refreshSoon)
    }
  }, [])

  // 新提示出现时清空敏感状态并把焦点交给输入框 / 确认按钮。
  useEffect(() => {
    setPassword('')
    setRevealed(false)
    setError(null)
    if (currentId === null) return
    const focusTimer = setTimeout(() => {
      if (expiredRef.current) {
        cancelRef.current?.focus()
      } else if (kind === 'password' && inputRef.current !== null && !inputRef.current.disabled) {
        inputRef.current.focus()
      } else if (kind === 'confirm' && confirmRef.current !== null && !confirmRef.current.disabled) {
        confirmRef.current.focus()
      } else {
        cardRef.current?.focus()
      }
    }, 0)
    return () => clearTimeout(focusTimer)
  }, [currentId, kind])

  // 卡片打开期间记住之前的焦点，关闭时交还（通常是会话输入框）。
  useEffect(() => {
    if (!open) return
    const active = document.activeElement
    previousFocusRef.current = active instanceof HTMLElement ? active : null
    return () => {
      const previous = previousFocusRef.current
      previousFocusRef.current = null
      if (previous !== null && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [open])

  // 倒计时每秒刷新；每轮轮询也会重置到服务器给的剩余时间。
  useEffect(() => {
    if (currentId === null) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [currentId])

  // 请求结束 / 失败 / 超时导致控件禁用时，如果焦点落到 body，交还给仍可操作的控件。
  useEffect(() => {
    if (currentId === null) return
    if (expired) {
      if (!busy) cancelRef.current?.focus()
      return
    }
    if (busy) return
    const root = cardRef.current
    if (root === null || root.contains(document.activeElement)) return
    if (kind === 'password' && inputRef.current !== null && !inputRef.current.disabled) {
      inputRef.current.focus()
    } else if (kind === 'confirm' && confirmRef.current !== null && !confirmRef.current.disabled) {
      confirmRef.current.focus()
    } else {
      root.focus()
    }
  }, [busy, currentId, kind, expired])

  const submitAnswer = async (action: PromptAction): Promise<void> => {
    if (current === null || busy) return
    const body = buildAnswer(current, action, password)
    if (body === null) return
    setBusy(true)
    setError(null)
    try {
      const response = await fetch(ANSWER_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
      })
      if (response.status === 401 || response.status === 403) {
        answeredRef.current.add(current.id)
        setPassword('')
        setRevealed(false)
        setPrompts(prev => prev.filter(item => item.id !== current.id))
        return
      }
      if (response.ok) {
        answeredRef.current.add(current.id)
        setPassword('')
        setRevealed(false)
        setPrompts(prev => prev.filter(item => item.id !== current.id))
        return
      }
      if (response.status === 404 || response.status === 409) {
        // 另一个标签页先回答了，或提示已超时；安静地撤下当前卡片。
        answeredRef.current.add(current.id)
        setPassword('')
        setRevealed(false)
        setPrompts(prev => prev.filter(item => item.id !== current.id))
        return
      }
      let message: string | null = null
      try {
        const failure = await response.json() as { error?: { message?: unknown } }
        if (typeof failure.error?.message === 'string') message = failure.error.message
      } catch {
        // 非 JSON 错误体：使用通用文案。
      }
      setError(message === null ? t('errorSubmit') : t('errorSubmitDetail', { message }))
    } catch {
      setError(t('errorNetwork'))
    } finally {
      setBusy(false)
    }
  }
  answerRef.current = (action) => { void submitAnswer(action) }

  // 键盘归属放在 document 捕获阶段：焦点在不相关的元素上（点了遮罩、控件临时禁用导致
  // 焦点落到 body、下方还有 DSH Modal 的焦点陷阱）时，Escape / Tab 仍由本卡片处理。
  useEffect(() => {
    if (currentId === null) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.ctrlKey || event.altKey || event.metaKey) return
      if (event.key === 'Escape') {
        if (event.shiftKey) return
        event.preventDefault()
        event.stopPropagation()
        if (!busyRef.current) answerRef.current('cancel')
        return
      }
      if (event.key !== 'Tab') return
      const root = cardRef.current
      if (root === null) return
      event.preventDefault()
      event.stopPropagation()
      const items = focusablesWithin(root)
      if (items.length === 0) {
        root.focus()
        return
      }
      const active = document.activeElement
      const index = active instanceof HTMLElement ? items.indexOf(active) : -1
      let next: number
      if (event.shiftKey) next = index <= 0 ? items.length - 1 : index - 1
      else next = index === -1 || index === items.length - 1 ? 0 : index + 1
      items[next]?.focus()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [currentId])

  const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    if (current === null || busy) return
    if (current.kind === 'confirm') {
      void submitAnswer('confirm')
      return
    }
    if (password.length === 0) {
      setError(t('passwordRequired'))
      return
    }
    void submitAnswer('submit')
  }

  const Portal = useDocumentPortal?.() ?? null
  if (current === null) return null

  const targetText = current.hostLabel === null
    ? t('localTarget')
    : t('remoteTarget', { name: current.hostLabel })
  const intro = current.kind === 'password'
    ? t('introPassword', { user: current.user })
    : current.reason === 'root'
      ? t('introConfirmRoot', { target: targetText })
      : t('introConfirmPasswordless', { target: targetText })
  const queued = Math.max(0, prompts.length - 1)
  const insecure = current.kind === 'password' && pageUsesInsecureTransport()
  const hasLastError = current.lastError !== null && current.lastError !== ''
  const primaryDisabled = busy || expired || (current.kind === 'password' && password.length === 0)
  const describedBy = [introId, warningId, insecure ? insecureId : null, commandId, hasLastError ? lastErrorId : null]
    .filter((id): id is string => id !== null)
    .join(' ')

  /** 点击遮罩时把焦点留在卡片里（默认会落到 body）。 */
  const focusPrimary = (): void => {
    if (current.kind === 'password' && inputRef.current !== null && !inputRef.current.disabled) {
      inputRef.current.focus()
      return
    }
    if (current.kind === 'confirm' && confirmRef.current !== null && !confirmRef.current.disabled) {
      confirmRef.current.focus()
      return
    }
    cardRef.current?.focus()
  }

  const overlay = (
    <div className="dsh-root-password-overlay" data-root-password-overlay="">
      <div
        className="dsh-root-password-backdrop"
        aria-hidden="true"
        onMouseDown={(event) => {
          event.preventDefault()
          focusPrimary()
        }}
      />
      <div
        ref={cardRef}
        className="dsh-root-password-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={describedBy}
        aria-busy={busy}
        tabIndex={-1}
        data-root-password-card=""
        onClick={(event) => { event.stopPropagation() }}
      >
        <form className="dsh-root-password-form" onSubmit={onSubmit}>
          <div className="dsh-root-password-head">
            <h2 id={titleId} className="dsh-root-password-title">
              {current.kind === 'password' ? t('cardTitlePassword') : t('cardTitleConfirm')}
            </h2>
            {current.kind === 'password' ? (
              <span className="dsh-root-password-attempt">
                {t('attemptLabel', { attempt: current.attempt, max: current.maxAttempts })}
              </span>
            ) : null}
          </div>

          <p id={introId} className="dsh-root-password-intro">{intro}</p>
          <p id={warningId} className="dsh-root-password-warning">{t('warning')}</p>
          {insecure ? <p id={insecureId} className="dsh-root-password-insecure">{t('insecure')}</p> : null}

          <div className="dsh-root-password-meta">
            <span className="dsh-root-password-meta-label">{t('targetLabel')}</span>
            <span className="dsh-root-password-meta-value">{targetText}</span>
            <span className="dsh-root-password-meta-label">{t('cwdLabel')}</span>
            <span className="dsh-root-password-meta-value">{current.cwd}</span>
            <span className="dsh-root-password-meta-label">{t('descriptionLabel')}</span>
            <span className="dsh-root-password-meta-value dsh-root-password-description">{current.description}</span>
          </div>

          <div className="dsh-root-password-field">
            <div className="dsh-root-password-label">{t('commandLabel')}</div>
            <pre id={commandId} className="dsh-root-password-command" tabIndex={0} data-root-password-command="">{current.command}</pre>
          </div>

          {hasLastError ? (
            <p id={lastErrorId} className="dsh-root-password-last-error" role="alert">
              {t('lastErrorLabel', { message: current.lastError })}
            </p>
          ) : null}

          {current.kind === 'password' ? (
            <div className="dsh-root-password-field">
              <label className="dsh-root-password-label" htmlFor={`${baseId}-password`}>
                {t('passwordLabel')}
              </label>
              <div className="dsh-root-password-input-row">
                <input
                  ref={inputRef}
                  id={`${baseId}-password`}
                  className="dsh-root-password-input"
                  type={revealed ? 'text' : 'password'}
                  value={password}
                  maxLength={MAX_PASSWORD_LENGTH}
                  placeholder={t('passwordPlaceholder')}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  disabled={busy || expired}
                  aria-invalid={error !== null}
                  onChange={(event) => {
                    setPassword(event.target.value)
                    if (error !== null) setError(null)
                  }}
                />
                <button
                  type="button"
                  className="dsh-root-password-eye"
                  aria-label={revealed ? t('hidePassword') : t('showPassword')}
                  aria-pressed={revealed}
                  disabled={busy || expired}
                  onClick={() => { setRevealed(value => !value) }}
                >
                  {revealed ? t('hide') : t('show')}
                </button>
              </div>
            </div>
          ) : null}

          {error !== null ? <p className="dsh-root-password-error" role="alert">{error}</p> : null}
          {offline ? <p className="dsh-root-password-offline" role="status">{t('offline')}</p> : null}

          <div className="dsh-root-password-foot">
            <span
              className={expired ? 'dsh-root-password-expired' : undefined}
              role={expired ? 'status' : undefined}
            >
              {expired ? t('expired') : t('remaining', { time: formatRemaining(remaining) })}
            </span>
            {queued > 0 ? <span>{t('queued', { count: queued })}</span> : null}
          </div>

          <div className="dsh-root-password-actions">
            <button
              ref={cancelRef}
              type="button"
              className="dsh-root-password-button"
              disabled={busy}
              onClick={() => { void submitAnswer('cancel') }}
            >
              {t('cancel')}
            </button>
            <button
              ref={confirmRef}
              type="submit"
              className="dsh-root-password-button dsh-root-password-primary"
              disabled={primaryDisabled}
            >
              {busy ? t('submitting') : current.kind === 'password' ? t('submit') : t('confirm')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )

  return Portal === null ? overlay : <Portal>{overlay}</Portal>
}
