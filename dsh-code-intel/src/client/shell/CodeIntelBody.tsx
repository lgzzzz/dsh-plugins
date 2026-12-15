/**
 * 代码智能标签页页面：页头、编辑器、底部面板与状态栏。
 *
 * 连接订阅按“打开的标签页”由页级 manager 持有：组件挂载时 acquire，
 * tab.signal 中止（关闭/插件卸载）时 manager 释放。组件卸载（切到隐藏标签页）
 * 不会关闭订阅，因此隐藏标签页的诊断仍会更新；再次挂载直接读取页级 store。
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import type {
  InjectFace, PropsLocale, PropsRenderFactories, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-files/client'
import { parseFileAddress } from '@deepseek-ai/dsh-util-workspace-path'
import { CodeEditor } from '../editor/index.ts'
import type { CodeEditorHandle, CodeEditorLabels, DefinitionRequestResult } from '../contracts.ts'
import {
  NO_CAPABILITIES,
  type DiagnosticItem,
  type HoverInfo,
  type LocationItem,
  type OutlineResult,
  type Position,
  type ReferencesResult,
} from '../../shared/protocol.ts'
import type { CommandContext } from './commands.ts'
import { buildMenuModel, commandAvailability } from './commands.ts'
import { errorInfoOf } from './connection.ts'
import {
  errorMessageKey,
  isReferencesShortcut,
  navigationParamsForPosition,
  navigationRequestFromTab,
  serverStateKey,
} from './logic.ts'
import type { ShellInjected } from './types.ts'
import { Header } from './Header.tsx'
import { Panel, type PanelTab, type RequestView } from './Panel.tsx'
import { StatusBar } from './StatusBar.tsx'
import css from './CodeIntel.module.css'

const EMPTY_DIAGNOSTICS: readonly DiagnosticItem[] = []

/** 编辑器所在标签页的完整 props。 */
export type CodeIntelBodyProps =
  & PropsRuntime<'sidebar.right.pane.tab'>
  & PropsRenderFactories
  & InjectFace<ShellInjected>
  & PropsLocale<'codeIntel'>

type SeatProps = Pick<PropsRuntime<'sidebar.right.pane.tab'>, 'useTabInfo'> & PropsRenderFactories

/** 文件树开关座位：仅接收 useTabInfo / renderFactorySlot，单独 memo。 */
const NavigatorToggleSeat = memo(function NavigatorToggleSeat({ useTabInfo, renderFactorySlot }: SeatProps): ReactNode {
  return renderFactorySlot('sidebar.files.navigator.toggle', { useTabInfo })
})

/** 文件树座位：仅接收 useTabInfo / renderFactorySlot，单独 memo；点击文件沿用 replaceTab 语义。 */
const NavigatorSeat = memo(function NavigatorSeat({ useTabInfo, renderFactorySlot }: SeatProps): ReactNode {
  const { tab } = useTabInfo()
  const onOpen = useCallback((target: string): void => {
    tab.actions.openResource(target, { replaceTab: true })
  }, [tab.actions])
  return renderFactorySlot('sidebar.files.navigator', { useTabInfo, page: false, onOpen })
})

type LooseTabActions = {
  openResource(address: string, options: { params: { line: number; column?: number } }): void
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText !== undefined) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 回退到临时 textarea 复制。
  }
  if (typeof document === 'undefined') return false
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    return ok
  } catch {
    return false
  }
}

/** 代码智能标签页正文。 */
export function CodeIntelBody({
  useTabInfo, renderFactorySlot, manager, previewAvailability, openStandardPreview, t,
}: CodeIntelBodyProps): ReactNode {
  const { tab } = useTabInfo()
  const address = tab.contentId
  const tabId = tab.id
  const tabSignal = tab.signal

  // 打开的标签页持有订阅；隐藏/切换会话不会中止 signal，卸载组件也不会释放。
  useEffect(() => {
    manager.acquire(String(tabId), address, tabSignal)
  }, [manager, tabId, address, tabSignal])

  const subscribeManager = useCallback((listener: () => void) => manager.subscribe(listener), [manager])
  const getManagerSnapshot = useCallback(() => manager.getSnapshot(), [manager])
  const snapshot = useSyncExternalStore(subscribeManager, getManagerSnapshot, getManagerSnapshot)

  const subscribePreview = useCallback((listener: () => void) => previewAvailability.subscribe(listener), [previewAvailability])
  const getPreviewSnapshot = useCallback(() => previewAvailability.getSnapshot(), [previewAvailability])
  const canPreview = useSyncExternalStore(subscribePreview, getPreviewSnapshot, getPreviewSnapshot)

  const doc = snapshot.docs[address]
  const connection = snapshot.connection
  const connected = connection.phase === 'open'
  const document = doc?.document ?? null
  const fileGone = doc?.fileGone === true
  const fileError = doc?.fileError ?? null
  const diagnostics = doc?.diagnostics ?? EMPTY_DIAGNOSTICS
  const serverStatus = doc?.serverStatus ?? null
  const serverState = serverStatus?.state
  const capabilities = serverStatus?.capabilities ?? NO_CAPABILITIES
  const hasDocument = document !== null && !fileGone && fileError === null
  const path = useMemo(() => parseFileAddress(address)?.path ?? address, [address])

  const navigation = useMemo(
    () => navigationRequestFromTab(tab.navigation.params, tab.navigation.revision),
    [tab.navigation.params, tab.navigation.revision],
  )

  const editorRef = useRef<CodeEditorHandle | null>(null)
  const [editorReady, setEditorReady] = useState(false)
  const setEditorHandle = useCallback((handle: CodeEditorHandle | null): void => {
    editorRef.current = handle
    setEditorReady(handle !== null)
  }, [])
  const [cursor, setCursor] = useState<Position | null>(null)
  const handleCursorChange = useCallback((position: Position | null): void => {
    setCursor(position)
  }, [])
  useEffect(() => {
    if (!editorReady) {
      setCursor(null)
      return
    }
    setCursor(editorRef.current?.getCursorPosition() ?? null)
  }, [editorReady, document?.version])

  const commandContext: CommandContext = {
    connected,
    serverState,
    capabilities,
    editorReady,
    hasCursor: cursor !== null,
    hasDocument,
    canPreview,
    hasPath: path !== '',
  }
  const availability = commandAvailability(commandContext)
  const menuModel = buildMenuModel(commandContext)

  const openAt = useCallback((targetAddress: string, position: Position): void => {
    const params = navigationParamsForPosition(position)
    const actions = tab.actions as unknown as LooseTabActions
    actions.openResource(targetAddress, { params })
  }, [tab.actions])

  const handleNavigate = useCallback((target: LocationItem): void => {
    openAt(target.address, target.selectionRange.start)
  }, [openAt])

  const requestHover = useCallback((position: Position, signal?: AbortSignal): Promise<HoverInfo | null> => {
    return manager.request(address, { kind: 'hover', position }, signal === undefined ? {} : { signal })
      .catch(() => null)
  }, [manager, address])
  const requestDefinition = useCallback((position: Position, signal?: AbortSignal): Promise<DefinitionRequestResult> => {
    return manager.request(address, { kind: 'definition', position }, signal === undefined ? {} : { signal })
      .catch(() => null)
  }, [manager, address])

  // ---- 底部面板 ----
  const [panelOpen, setPanelOpen] = useState(false)
  const [panelTab, setPanelTab] = useState<PanelTab>('problems')
  const [referencesView, setReferencesView] = useState<RequestView<ReferencesResult>>({ status: 'idle' })
  const [outlineView, setOutlineView] = useState<RequestView<OutlineResult>>({ status: 'idle' })
  const referencesAbort = useRef<AbortController | null>(null)
  const outlineAbort = useRef<AbortController | null>(null)
  const [announcement, setAnnouncement] = useState('')

  useEffect(() => {
    referencesAbort.current?.abort()
    outlineAbort.current?.abort()
    referencesAbort.current = null
    outlineAbort.current = null
    setReferencesView({ status: 'idle' })
    setOutlineView({ status: 'idle' })
    setPanelOpen(false)
    setPanelTab('problems')
  }, [address])

  useEffect(() => () => {
    referencesAbort.current?.abort()
    outlineAbort.current?.abort()
  }, [])

  const startReferences = useCallback((): void => {
    if (!availability.references.enabled) return
    const position = editorRef.current?.getCursorPosition() ?? cursor
    if (position === null) return
    referencesAbort.current?.abort()
    const controller = new AbortController()
    referencesAbort.current = controller
    setPanelOpen(true)
    setPanelTab('references')
    setReferencesView({ status: 'loading' })
    manager.request(address, { kind: 'references', position, includeDeclaration: true }, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return
        setReferencesView({ status: 'ready', data: result })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setReferencesView({ status: 'error', error: errorInfoOf(error) })
      })
  }, [availability.references.enabled, manager, address, cursor])

  const startOutline = useCallback((): void => {
    if (!availability.outline.enabled) return
    outlineAbort.current?.abort()
    const controller = new AbortController()
    outlineAbort.current = controller
    setPanelOpen(true)
    setPanelTab('outline')
    setOutlineView({ status: 'loading' })
    manager.request(address, { kind: 'documentSymbol' }, { signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return
        setOutlineView({ status: 'ready', data: result })
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setOutlineView({ status: 'error', error: errorInfoOf(error) })
      })
  }, [availability.outline.enabled, manager, address])

  const selectPanelTab = useCallback((next: PanelTab): void => {
    setPanelTab(next)
    if (next === 'outline' && (outlineView.status === 'idle' || outlineView.status === 'error')) startOutline()
    else if (next === 'references' && (referencesView.status === 'idle' || referencesView.status === 'error')) startReferences()
  }, [outlineView.status, referencesView.status, startOutline, startReferences])

  const handlePanelRefresh = useCallback((): void => {
    if (panelTab === 'references') startReferences()
    else if (panelTab === 'outline') startOutline()
  }, [panelTab, startReferences, startOutline])

  const handleClosePanel = useCallback((): void => {
    setPanelOpen(false)
    editorRef.current?.focus()
  }, [])

  const handleShowProblems = useCallback((): void => {
    setPanelOpen(true)
    setPanelTab('problems')
  }, [])

  const handleGotoDefinition = useCallback((): void => {
    editorRef.current?.gotoDefinition()
  }, [])

  const handleReload = useCallback((): void => {
    manager.reload(address)
  }, [manager, address])

  const handleRestart = useCallback((): void => {
    manager.restart(address)
  }, [manager, address])

  const handleOpenPreview = useCallback((): void => {
    openStandardPreview(address, tabId)
  }, [openStandardPreview, address, tabId])

  const handleCopyPath = useCallback((): void => {
    void copyText(path).then((ok) => {
      setAnnouncement(ok ? t('copied') : t('copyFailed'))
    })
  }, [path, t])

  const handleRetryConnection = useCallback((): void => {
    manager.retryNow()
  }, [manager])

  const labels = useMemo<CodeEditorLabels>(() => ({
    ariaLabel: t('editor.ariaLabel'),
    searchPhrases: {
      Find: t('search.Find'),
      next: t('search.next'),
      previous: t('search.previous'),
      all: t('search.all'),
      matchCase: t('search.matchCase'),
      regexp: t('search.regexp'),
      byWord: t('search.byWord'),
      close: t('search.close'),
      currentMatch: t('search.currentMatch'),
      onLine: t('search.onLine'),
    },
    definitionsTitle: t('editor.definitionsTitle'),
    noDefinitions: t('editor.noDefinitions'),
    definitionFailed: t('editor.definitionFailed'),
    definitionsTruncated: t('editor.definitionsTruncated'),
    close: t('editor.close'),
  }), [t])

  const onRootKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const handled = isReferencesShortcut({
      key: event.key,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      isComposing: event.nativeEvent.isComposing,
      defaultPrevented: event.defaultPrevented,
    })
    if (!handled || !availability.references.enabled) return
    event.preventDefault()
    event.stopPropagation()
    startReferences()
  }

  const serviceReady = hasDocument && connected && serverState === 'ready'
  const canHover = serviceReady && capabilities.hover
  const canDefinition = serviceReady && capabilities.definition

  const serverUnavailable = connected && (serverState === 'failed' || serverState === 'stopped')
  const serverErrorMessage = serverStatus?.error === undefined
    ? undefined
    : t(errorMessageKey(serverStatus.error.code))

  const banner = hasDocument && !connected
    ? (
      <div className={css.banner} role="status" data-code-intel-banner="connection">
        <span>
          {connection.phase === 'reconnecting' ? t('banner.reconnecting') : t('banner.disconnected')}
        </span>
        {connection.phase === 'reconnecting' && (
          <button
            type="button"
            className={css.button}
            data-code-intel-action="retry-connection"
            onClick={handleRetryConnection}
          >
            {t('action.retryConnection')}
          </button>
        )}
      </div>
    )
    : hasDocument && serverUnavailable
      ? (
        <div className={css.banner} role="status" data-code-intel-banner="server">
          <span>
            {t('banner.serverUnavailable', {
              message: serverErrorMessage ?? t(serverStateKey(serverState)),
            })}
          </span>
          <button
            type="button"
            className={css.button}
            data-code-intel-action="restart-server"
            onClick={handleRestart}
          >
            {t('action.restartServer')}
          </button>
        </div>
      )
      : null

  let mainContent: ReactNode
  if (fileGone) {
    mainContent = (
      <div className={css.placeholder} data-code-intel-empty="file-gone">
        <p className={css.placeholderTitle}>{t('empty.fileGone.title')}</p>
        <p className={css.placeholderText}>{t('empty.fileGone.description')}</p>
        <div className={css.placeholderActions}>
          {canPreview && (
            <button type="button" className={css.button} data-code-intel-action="preview" onClick={handleOpenPreview}>
              {t('action.openPreview')}
            </button>
          )}
          {availability.reload.enabled && (
            <button type="button" className={css.button} data-code-intel-action="reload" onClick={handleReload}>
              {t('action.reload')}
            </button>
          )}
        </div>
      </div>
    )
  } else if (fileError !== null) {
    mainContent = (
      <div className={css.placeholder} data-code-intel-empty="file-error" data-code-intel-error={fileError.code}>
        <p className={css.placeholderTitle} title={fileError.message}>
          {t(errorMessageKey(fileError.code))}
        </p>
        <div className={css.placeholderActions}>
          {canPreview && (
            <button type="button" className={css.button} data-code-intel-action="preview" onClick={handleOpenPreview}>
              {t('action.openPreview')}
            </button>
          )}
          {availability.reload.enabled && (
            <button type="button" className={css.button} data-code-intel-action="reload" onClick={handleReload}>
              {t('action.reload')}
            </button>
          )}
        </div>
      </div>
    )
  } else if (document !== null) {
    mainContent = (
      <CodeEditor
        ref={setEditorHandle}
        address={address}
        languageId={document.languageId}
        text={document.text}
        version={document.version}
        diagnostics={diagnostics}
        navigation={navigation}
        canHover={canHover}
        canDefinition={canDefinition}
        requestHover={requestHover}
        requestDefinition={requestDefinition}
        onNavigate={handleNavigate}
        onCursorChange={handleCursorChange}
        labels={labels}
      />
    )
  } else {
    mainContent = (
      <div className={css.placeholder} data-code-intel-empty="loading">
        <span className={css.spinner} aria-hidden="true" />
        <p className={css.placeholderText}>{connected ? t('loading') : t('loading.connecting')}</p>
        {connection.phase === 'reconnecting' && (
          <div className={css.placeholderActions}>
            <button
              type="button"
              className={css.button}
              data-code-intel-action="retry-connection"
              onClick={handleRetryConnection}
            >
              {t('action.retryConnection')}
            </button>
          </div>
        )}
      </div>
    )
  }

  const stage = fileGone ? 'gone' : fileError !== null ? 'error' : document !== null ? 'ready' : 'loading'
  const navigatorToggle = <NavigatorToggleSeat useTabInfo={useTabInfo} renderFactorySlot={renderFactorySlot} />

  return (
    <div
      className={css.root}
      data-code-intel-root
      data-code-intel-state={stage}
      onKeyDown={onRootKeyDown}
    >
      <Header
        path={path}
        availability={availability}
        menu={menuModel}
        onGotoDefinition={handleGotoDefinition}
        onReferences={startReferences}
        onOutline={startOutline}
        onProblems={handleShowProblems}
        onReload={handleReload}
        onRestart={handleRestart}
        onCopyPath={handleCopyPath}
        onOpenPreview={handleOpenPreview}
        navigatorToggle={navigatorToggle}
        t={t}
      />
      <div className={css.content} data-code-intel-content>
        <div className={css.main}>
          {banner}
          <div className={css.editorArea}>
            {mainContent}
          </div>
          {hasDocument && panelOpen && (
            <Panel
              tab={panelTab}
              onSelectTab={selectPanelTab}
              onClose={handleClosePanel}
              onRefresh={handlePanelRefresh}
              references={referencesView}
              outline={outlineView}
              problems={diagnostics}
              currentAddress={address}
              currentPath={path}
              availability={availability}
              onJump={openAt}
              t={t}
            />
          )}
          <StatusBar
            connection={connection}
            serverStatus={serverStatus}
            diagnostics={diagnostics}
            cursor={cursor}
            t={t}
          />
        </div>
        <NavigatorSeat useTabInfo={useTabInfo} renderFactorySlot={renderFactorySlot} />
      </div>
      <div className={css.srOnly} role="status" aria-live="polite" aria-label={t('aria.notifications')}>
        {announcement}
      </div>
    </div>
  )
}
