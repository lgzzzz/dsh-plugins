/**
 * 邮箱主面板：账户引导 / 设置、三栏邮箱（文件夹、列表、阅读）与写邮件视图的编排。
 *
 * 所有数据都经同源 `/email-api/*` 取；本文件只持有状态、发请求并把结果分发给子组件。
 * 取数用递增序号丢弃过期响应；新邮件由同源 SSE 事件驱动刷新（见 mail-events.ts），
 * 不做轮询；唯一的定时器是提示条自动收起与附件下载后回收 Blob URL，二者都会在卸载时清理。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import {
  DEFAULT_PAGE_SIZE,
  INBOX_PATH,
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from '../protocol.ts'
import type {
  AccountSummary,
  AttachmentMeta,
  DraftSaveResult,
  FolderInfo,
  MessageDetail,
  MessageListResult,
  MessageSummary,
  ReplyMode,
  SendResult,
} from '../protocol.ts'
import * as api from './api.ts'
import { AccountSettings } from './AccountSettings.tsx'
import { Composer } from './Composer.tsx'
import {
  attachmentInputToComposer,
  draftAttachmentsWithoutInline,
  emptyComposerInitial,
} from './compose.ts'
import type { ComposerAttachment, ComposerInitial, ComposerKind } from './compose.ts'
import { clearContactsCache } from './contact-cache.ts'
import { ContactsView } from './Contacts.tsx'
import { errorText } from './error-text.ts'
import { readFileAsBase64 } from './files.ts'
import { clampPageOffset, folderLabel as labelFolder, sortFolders } from './format.ts'
import { localizeHostWarnings } from './host-messages.ts'
import { fill } from './locale.ts'
import { useTranslate, useUiLocale } from './locale-context.tsx'
import { FolderNav } from './FolderNav.tsx'
import { MessageList } from './MessageList.tsx'
import { MessageReader } from './MessageReader.tsx'
import type { ReaderUpdateAction } from './MessageReader.tsx'
import { subscribeMailEvents } from './mail-events.ts'
import type { InboxEvent } from './mail-events.ts'
import {
  clearMailCache,
  mailCacheKey,
  readActiveMailCache,
  saveMailCache,
} from './mail-cache.ts'
import type { MailCacheSnapshot, MailListParams, MailScreen } from './mail-cache.ts'
import { Banner, Button, ErrorState, Icon, Loading } from './ui.tsx'
import css from './Panel.module.css'

/** 当前显示的页面。 */
type Screen = MailScreen

/** 提示条种类。 */
type NoticeKind = 'success' | 'warn' | 'error' | 'info'

/** 顶部提示条。 */
interface Notice {
  kind: NoticeKind
  text: string
}

/** 打开中的写邮件视图。 */
interface ComposerState {
  /** 每次打开换 key，确保新邮件不继承上一封的本地状态。 */
  key: number
  kind: ComposerKind
  initial: ComposerInitial
}

/** 列表查询参数（与缓存快照共用形状）；变更时会重新取当前文件夹的一页。 */
type ListParams = MailListParams

const INITIAL_PARAMS: ListParams = { folder: null, offset: 0, query: '', unreadOnly: false }

/** 列表查询键：参数变化时才清空旧列表并重新加载。 */
function listKeyOf(params: ListParams): string {
  return JSON.stringify([params.folder, params.offset, params.query, params.unreadOnly])
}

/** 账户来源的词条键。 */
function sourceKey(source: AccountSummary['source']): 'account.source.credentials' | 'account.source.environment' | 'account.source.none' {
  if (source === 'credentials') return 'account.source.credentials'
  if (source === 'environment') return 'account.source.environment'
  return 'account.source.none'
}

/**
 * 渲染邮箱面板。
 * @returns 面板根元素。
 */
export function MailPanel() {
  const t = useTranslate()
  const locale = useUiLocale()

  // 模块内存缓存：重新进入邮箱时同步还原上次已加载的界面，随后在后台刷新。
  const [restored] = useState<MailCacheSnapshot | null>(() => {
    const cached = readActiveMailCache()
    return cached !== null && cached.account.configured ? cached : null
  })
  const restoredList = restored !== null
    && restored.list !== null
    && restored.listParams.folder !== null
    && restored.list.folder === restored.listParams.folder
    ? restored.list
    : null
  const restoredListKey = restored !== null && restoredList !== null
    ? listKeyOf(restored.listParams)
    : ''
  const restoredDetail = restored !== null
    && restored.detail !== null
    && restored.selectedUid === restored.detail.uid
    ? restored.detail
    : null
  const restoredSelectedUid = restoredDetail === null ? null : restoredDetail.uid

  const [screen, setScreen] = useState<Screen>('mailbox')
  const [panelView, setPanelView] = useState<'mail' | 'contacts'>('mail')
  const [account, setAccount] = useState<AccountSummary | null>(() => restored?.account ?? null)
  const [accountPhase, setAccountPhase] = useState<'loading' | 'ready' | 'error'>(() => (restored !== null ? 'ready' : 'loading'))
  const [accountError, setAccountError] = useState<string | null>(null)
  const [accountRefreshError, setAccountRefreshError] = useState<string | null>(null)
  const [accountRefreshing, setAccountRefreshing] = useState(false)
  const [notice, setNotice] = useState<Notice | null>(null)

  const [folders, setFolders] = useState<FolderInfo[] | null>(() => restored?.folders ?? null)
  const [foldersLoading, setFoldersLoading] = useState(() => restored !== null && restored.folders !== null)
  const [foldersError, setFoldersError] = useState<string | null>(null)
  const [listParams, setListParams] = useState<ListParams>(() => restored?.listParams ?? INITIAL_PARAMS)
  const [list, setList] = useState<MessageListResult | null>(() => restoredList)
  const [listLoading, setListLoading] = useState(() => restored !== null && restored.list !== null)
  const [listError, setListError] = useState<string | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const [searchInput, setSearchInput] = useState(() => restored?.searchInput ?? '')

  const [selectedUid, setSelectedUid] = useState<number | null>(() => restoredSelectedUid)
  const [detail, setDetail] = useState<MessageDetail | null>(() => restoredDetail)
  const [readerLoading, setReaderLoading] = useState(false)
  const [readerLoadingLabel, setReaderLoadingLabel] = useState('')
  const [readerError, setReaderError] = useState<string | null>(null)
  const [readerBusy, setReaderBusy] = useState<string | null>(null)
  const [downloadingIndex, setDownloadingIndex] = useState<number | null>(null)
  const [composer, setComposer] = useState<ComposerState | null>(null)

  const paramsRef = useRef<ListParams>(listParams)
  paramsRef.current = listParams
  const accountRef = useRef<AccountSummary | null>(account)
  accountRef.current = account
  const screenRef = useRef<Screen>(screen)
  screenRef.current = screen
  const detailRef = useRef<MessageDetail | null>(detail)
  detailRef.current = detail
  const readerBusyRef = useRef<string | null>(readerBusy)
  readerBusyRef.current = readerBusy
  const readerRevisionRef = useRef(0)
  const accountSeq = useRef(0)
  const foldersSeq = useRef(0)
  const listSeq = useRef(0)
  const readerSeq = useRef(0)
  const composerKey = useRef(0)
  const lastSummaryRef = useRef<MessageSummary | null>(restoredDetail)
  const lastListKeyRef = useRef(restoredListKey)
  const downloadTimersRef = useRef<Map<ReturnType<typeof setTimeout>, string>>(new Map())
  const mailTabRef = useRef<HTMLButtonElement>(null)
  const contactsTabRef = useRef<HTMLButtonElement>(null)
  const composerOpenerRef = useRef<HTMLElement | null>(null)
  const prevComposerRef = useRef<ComposerState | null>(null)

  // 提示条自动收起：成功 / 提示 6 秒后收起；警告与错误保留到用户手动关闭，
  // 避免「部分收件人被拒绝」「副本未写入已发送」等关键提示一闪而过。
  useEffect(() => {
    if (notice === null) return
    if (notice.kind === 'warn' || notice.kind === 'error') return
    const timer = setTimeout(() => { setNotice(null) }, 6_000)
    return () => { clearTimeout(timer) }
  }, [notice])

  // 卸载时回收还没到期的 Blob URL。
  useEffect(() => () => {
    const timers = downloadTimersRef.current
    for (const [timer, url] of timers) {
      clearTimeout(timer)
      URL.revokeObjectURL(url)
    }
    timers.clear()
  }, [])

  // 编辑器关闭后把焦点还给打开它的按钮；原按钮已被卸载时退回面板 tab。
  useEffect(() => {
    const wasOpen = prevComposerRef.current !== null
    prevComposerRef.current = composer
    if (!wasOpen || composer !== null) return
    const opener = composerOpenerRef.current
    composerOpenerRef.current = null
    if (opener !== null && opener.isConnected && !opener.hasAttribute('disabled')) {
      opener.focus()
      return
    }
    const fallback = mailTabRef.current ?? contactsTabRef.current
    fallback?.focus()
  }, [composer])

  /** 清空邮箱相关本地状态与模块内存缓存（账户清除 / 切换 / 未配置时使用）。 */
  const resetMailboxState = useCallback((): void => {
    foldersSeq.current += 1
    listSeq.current += 1
    readerSeq.current += 1
    lastListKeyRef.current = ''
    clearMailCache()
    clearContactsCache()
    setFolders(null)
    setFoldersError(null)
    setFoldersLoading(false)
    setListParams(INITIAL_PARAMS)
    setList(null)
    setListError(null)
    setListLoading(false)
    setSearchInput('')
    setSelectedUid(null)
    setDetail(null)
    setReaderLoading(false)
    setReaderError(null)
    setReaderBusy(null)
    setDownloadingIndex(null)
    setComposer(null)
    setAccountRefreshError(null)
    setAccountRefreshing(false)
    lastSummaryRef.current = null
  }, [])

  const loadAccount = useCallback(async (): Promise<void> => {
    const seq = ++accountSeq.current
    const previous = accountRef.current
    const hasContent = previous !== null && previous.configured
    if (hasContent) {
      // 已有缓存内容：后台刷新账户摘要，不清空界面，也不切回整屏 loading。
      setAccountRefreshing(true)
    } else {
      setAccountPhase('loading')
    }
    setAccountError(null)
    setAccountRefreshError(null)
    try {
      const summary = await api.fetchAccount()
      if (accountSeq.current !== seq) return
      const before = accountRef.current
      const switched = before !== null && mailCacheKey(before.address) !== mailCacheKey(summary.address)
      if (!summary.configured) {
        clearMailCache()
        resetMailboxState()
        setScreen('onboarding')
        setPanelView('mail')
      } else if (switched || before === null || !before.configured) {
        if (switched) resetMailboxState()
        setScreen('mailbox')
      } else if (screenRef.current === 'onboarding') {
        setScreen('mailbox')
      }
      setAccount(summary)
      setAccountPhase('ready')
    } catch (caught) {
      if (accountSeq.current !== seq) return
      const message = errorText(caught, t, locale)
      if (hasContent) {
        // 后台刷新失败：保留缓存内容与已就绪状态，只显示可重试的错误提示。
        setAccountRefreshError(message)
      } else {
        setAccountError(message)
        setAccountPhase('error')
      }
    } finally {
      if (accountSeq.current === seq && hasContent) setAccountRefreshing(false)
    }
  }, [t, locale, resetMailboxState])

  useEffect(() => {
    void loadAccount()
  }, [loadAccount])

  const loadFolders = useCallback(async (keepFolder = true): Promise<void> => {
    const seq = ++foldersSeq.current
    setFoldersLoading(true)
    setFoldersError(null)
    try {
      const fetched = sortFolders(await api.fetchFolders())
      if (foldersSeq.current !== seq) return
      setFolders(fetched)
      const previous = paramsRef.current.folder
      const keep = keepFolder && previous !== null && fetched.some(folder => folder.path === previous)
      const target = keep
        ? previous
        : fetched.find(folder => folder.role === 'inbox')?.path
          ?? fetched.find(folder => folder.path === INBOX_PATH)?.path
          ?? fetched[0]?.path
          ?? null
      if (target !== previous) {
        readerSeq.current += 1
        lastSummaryRef.current = null
        setSelectedUid(null)
        setDetail(null)
        setReaderError(null)
        setReaderLoading(false)
        setReaderBusy(null)
        setDownloadingIndex(null)
        setSearchInput('')
        setListParams({ folder: target, offset: 0, query: '', unreadOnly: false })
      }
    } catch (caught) {
      if (foldersSeq.current !== seq) return
      setFoldersError(errorText(caught, t, locale))
    } finally {
      if (foldersSeq.current === seq) setFoldersLoading(false)
    }
  }, [t, locale])

  const configured = account !== null && account.configured
  const showContacts = configured && panelView === 'contacts'

  // SSE 刷新回调放进 ref：订阅 effect 只依赖 configured，普通 state 更新不会重建连接。
  const inboxRefreshRef = useRef<(event: InboxEvent | null) => void>(() => {})
  inboxRefreshRef.current = (event: InboxEvent | null): void => {
    if (!configured) return
    // 始终刷新文件夹未读数；只重取当前列表（保留 offset / 搜索筛选），不清空阅读详情或编辑器。
    void loadFolders(true)
    const eventFolder = (event === null ? INBOX_PATH : event.folder).toUpperCase()
    const currentFolderPath = paramsRef.current.folder
    if (currentFolderPath !== null && currentFolderPath.toUpperCase() === eventFolder) {
      setReloadToken(token => token + 1)
    }
  }

  // 账户已配置时维持一条 SSE 订阅；卸载或账户变为未配置时关闭。
  useEffect(() => {
    if (!configured) return
    return subscribeMailEvents((event) => { inboxRefreshRef.current(event) })
  }, [configured])

  // 账户未配置时隐藏通讯录入口并回退到邮件视图。
  useEffect(() => {
    if (!configured && panelView !== 'mail') setPanelView('mail')
  }, [configured, panelView])

  // 重新进入时还原上次停留的邮件 / 通讯录视图（邮件侧状态保留在常驻挂载的面板里）。
  useEffect(() => {
    if (restored === null || restored.panelView !== 'contacts') return
    if (restored.account.configured) setPanelView('contacts')
  }, [restored])

  // 界面状态变化后同步更新模块内存缓存；离开面板后缓存仍在，重新进入即可同步还原。
  useEffect(() => {
    if (!configured || account === null) return
    const cachedList = list !== null
      && listParams.folder !== null
      && list.folder === listParams.folder
      ? list
      : null
    const cachedDetail = detail !== null && selectedUid === detail.uid ? detail : null
    saveMailCache({
      account,
      panelView,
      folders,
      listParams,
      list: cachedList,
      searchInput,
      selectedUid: cachedDetail === null ? null : cachedDetail.uid,
      detail: cachedDetail,
    })
  }, [configured, account, panelView, folders, listParams, list, searchInput, selectedUid, detail])

  // 进入邮箱（或从设置返回、账户变更）时加载文件夹；列表由下面的参数 / token 变更驱动。
  useEffect(() => {
    if (screen !== 'mailbox' || account === null || !account.configured) return
    void loadFolders(true)
  }, [screen, account, loadFolders])

  useEffect(() => {
    const params = listParams
    if (params.folder === null) {
      listSeq.current += 1
      lastListKeyRef.current = ''
      setList(null)
      setListError(null)
      setListLoading(false)
      return
    }
    const seq = ++listSeq.current
    const key = listKeyOf(params)
    if (lastListKeyRef.current !== key) {
      lastListKeyRef.current = key
      setList(null)
      setListError(null)
    }
    setListLoading(true)
    api.fetchMessages({
      folder: params.folder,
      limit: DEFAULT_PAGE_SIZE,
      offset: params.offset,
      unreadOnly: params.unreadOnly,
      query: params.query === '' ? undefined : params.query,
    }).then(result => {
      if (listSeq.current !== seq) return
      setListError(null)
      const pageLimit = result.limit > 0 ? result.limit : DEFAULT_PAGE_SIZE
      const clamped = clampPageOffset(result.offset, result.matched, pageLimit)
      if (clamped !== result.offset) {
        setListParams(previous => {
          if (previous.folder !== params.folder || previous.offset !== params.offset) return previous
          return { ...previous, offset: clamped }
        })
        return
      }
      setList(result)
    }).catch((caught: unknown) => {
      if (listSeq.current !== seq) return
      setListError(errorText(caught, t, locale))
    }).finally(() => {
      if (listSeq.current === seq) setListLoading(false)
    })
  }, [listParams, reloadToken, t, locale])

  // 后台刷新还原出来的阅读详情：保留缓存内容直接展示，不显示 loading；
  // 用户切换邮件 / 文件夹（readerSeq 变化）或做标记操作（revision 变化）后丢弃过期响应。
  useEffect(() => {
    if (restored === null || restoredDetail === null) return
    const cached = restoredDetail
    const seq = ++readerSeq.current
    const revision = readerRevisionRef.current
    api.readMessage({ folder: cached.folder, uid: cached.uid, markSeen: false }).then(message => {
      if (readerSeq.current !== seq || readerRevisionRef.current !== revision) return
      if (readerBusyRef.current !== null) return
      const current = detailRef.current
      if (current === null || current.folder !== cached.folder || current.uid !== cached.uid) return
      setDetail(message)
      setSelectedUid(message.uid)
    }).catch((caught: unknown) => {
      if (readerSeq.current !== seq || readerRevisionRef.current !== revision) return
      // 刷新失败保留已展示的详情，只给出可关闭的错误提示。
      setReaderError(errorText(caught, t, locale))
    })
    // 只在挂载时执行一次：restored 来自组件挂载时读取的缓存。
  }, [restored])

  const currentFolder = folders?.find(folder => folder.path === listParams.folder) ?? null
  const currentRole = currentFolder?.role ?? null

  const refreshMailbox = useCallback((): void => {
    if (account === null || !account.configured) return
    void loadFolders(true)
    setReloadToken(token => token + 1)
  }, [account, loadFolders])

  const selectFolder = (path: string): void => {
    readerSeq.current += 1
    lastSummaryRef.current = null
    setSelectedUid(null)
    setDetail(null)
    setReaderError(null)
    setReaderLoading(false)
    setReaderBusy(null)
    setDownloadingIndex(null)
    setSearchInput('')
    setListParams({ folder: path, offset: 0, query: '', unreadOnly: false })
  }

  const clearReaderSelection = (): void => {
    readerSeq.current += 1
    lastSummaryRef.current = null
    setSelectedUid(null)
    setDetail(null)
    setReaderError(null)
    setReaderLoading(false)
  }

  const applySearch = (): void => {
    clearReaderSelection()
    const query = searchInput.trim()
    setListParams(previous => ({ ...previous, offset: 0, query }))
  }

  /** 输入框被清空时立即撤销已应用的搜索，避免列表看起来「凭空变少」。 */
  const changeSearchInput = (value: string): void => {
    setSearchInput(value)
    if (value.trim() !== '' || paramsRef.current.query === '') return
    clearReaderSelection()
    setListParams(previous => ({ ...previous, offset: 0, query: '' }))
  }

  const clearSearch = (): void => {
    setSearchInput('')
    if (paramsRef.current.query === '') return
    clearReaderSelection()
    setListParams(previous => ({ ...previous, offset: 0, query: '' }))
  }

  const toggleUnreadOnly = (): void => {
    setListParams(previous => ({ ...previous, offset: 0, unreadOnly: !previous.unreadOnly }))
  }

  const goPage = (direction: -1 | 1): void => {
    clearReaderSelection()
    setListParams(previous => ({
      ...previous,
      offset: Math.max(0, previous.offset + direction * DEFAULT_PAGE_SIZE),
    }))
  }

  /** 局部更新列表里的一封邮件（已读 / 星标）。 */
  const patchListMessage = (uid: number, patch: Partial<MessageSummary>): void => {
    setList(previous => previous === null
      ? previous
      : { ...previous, messages: previous.messages.map(message => message.uid === uid ? { ...message, ...patch } : message) })
  }

  /** 局部调整文件夹未读数（标记已读 / 未读）。 */
  const adjustUnread = (path: string, delta: number): void => {
    setFolders(previous => previous === null
      ? previous
      : previous.map(folder => folder.path === path ? { ...folder, unread: Math.max(0, folder.unread + delta) } : folder))
  }

  const rememberComposerOpener = (): void => {
    composerOpenerRef.current = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
  }

  const openDraft = async (summary: MessageSummary, folderPath: string): Promise<void> => {
    rememberComposerOpener()
    const seq = ++readerSeq.current
    setSelectedUid(summary.uid)
    setDetail(null)
    setReaderError(null)
    setReaderBusy(null)
    setDownloadingIndex(null)
    setReaderLoadingLabel(t('reader.draftOpening'))
    setReaderLoading(true)
    try {
      const draft = await api.readDraft({ folder: folderPath, uid: summary.uid })
      if (readerSeq.current !== seq) return
      let inlineIndexes: number[] = []
      if (draft.attachments.length > 0) {
        try {
          // 宿主 readDraft 会带回正文内联资源；用同一条邮件的附件 inline 标记按 index 排除。
          const meta = await api.readMessage({ folder: folderPath, uid: summary.uid, markSeen: false })
          if (readerSeq.current !== seq) return
          inlineIndexes = meta.attachments
            .filter(attachment => attachment.inline)
            .map(attachment => attachment.index)
        } catch {
          if (readerSeq.current !== seq) return
          // 无法取得内联标记时不阻塞草稿编辑，退回原附件清单。
        }
      }
      if (readerSeq.current !== seq) return
      const attachments = draftAttachmentsWithoutInline(draft.attachments, inlineIndexes)
        .map(attachmentInputToComposer)
      setReaderLoading(false)
      setSelectedUid(null)
      lastSummaryRef.current = null
      setComposer({
        key: ++composerKey.current,
        kind: 'draft',
        initial: {
          to: draft.to,
          cc: draft.cc ?? '',
          bcc: draft.bcc ?? '',
          subject: draft.subject ?? '',
          text: draft.text,
          attachments,
          inReplyTo: draft.inReplyTo,
          references: draft.references,
          draftUid: draft.draftUid,
          draftFolder: folderPath,
        },
      })
    } catch (caught) {
      if (readerSeq.current !== seq) return
      setReaderError(errorText(caught, t, locale))
    } finally {
      if (readerSeq.current === seq) setReaderLoading(false)
    }
  }

  const openMessage = async (summary: MessageSummary): Promise<void> => {
    const folderPath = paramsRef.current.folder ?? summary.folder
    if (folderPath === '') return
    lastSummaryRef.current = summary
    const role = folders?.find(folder => folder.path === folderPath)?.role ?? null
    if (role === 'drafts') {
      await openDraft(summary, folderPath)
      return
    }
    const seq = ++readerSeq.current
    setSelectedUid(summary.uid)
    setDetail(null)
    setReaderError(null)
    setReaderBusy(null)
    setDownloadingIndex(null)
    setReaderLoadingLabel(t('reader.loading'))
    setReaderLoading(true)
    try {
      const message = await api.readMessage({ folder: folderPath, uid: summary.uid, markSeen: true })
      if (readerSeq.current !== seq) return
      setDetail(message)
      setSelectedUid(message.uid)
      if (!summary.seen && message.seen) {
        patchListMessage(summary.uid, { seen: true })
        adjustUnread(folderPath, -1)
        // 「仅未读」筛选下，读完的邮件不再匹配当前列表：重新拉取以移除它并更新总数。
        if (paramsRef.current.unreadOnly) setReloadToken(token => token + 1)
      }
    } catch (caught) {
      if (readerSeq.current !== seq) return
      setReaderError(errorText(caught, t, locale))
    } finally {
      if (readerSeq.current === seq) setReaderLoading(false)
    }
  }

  const handleUpdate = async (action: ReaderUpdateAction): Promise<void> => {
    if (detail === null || readerBusy !== null) return
    const seq = readerSeq.current
    const target = detail
    setReaderBusy(action)
    setReaderError(null)
    try {
      const result = await api.updateMessage({ folder: target.folder, uid: target.uid, action })
      if (readerSeq.current !== seq) return
      readerRevisionRef.current += 1
      if (action === 'delete') {
        setDetail(null)
        setSelectedUid(null)
        lastSummaryRef.current = null
        const movedFolder = result.movedTo === null
          ? null
          : folders?.find(folder => folder.path === result.movedTo) ?? null
        const text = result.deleted
          ? t('reader.notice.deleted')
          : result.movedTo !== null
            ? fill(t('reader.notice.moved'), {
              folder: movedFolder !== null ? labelFolder(movedFolder, t) : result.movedTo,
            })
            : t('reader.notice.deleted')
        setNotice({ kind: 'success', text })
        const currentList = list
        if (currentList !== null && currentList.messages.length === 1 && currentList.offset > 0) {
          setListParams(previous => ({ ...previous, offset: Math.max(0, previous.offset - DEFAULT_PAGE_SIZE) }))
        } else {
          setReloadToken(token => token + 1)
        }
        void loadFolders(true)
      } else if (action === 'markRead') {
        if (!target.seen) adjustUnread(target.folder, -1)
        setDetail(previous => previous !== null && previous.uid === target.uid ? { ...previous, seen: true } : previous)
        patchListMessage(target.uid, { seen: true })
        // 「仅未读」筛选下，标为已读的邮件不再匹配当前列表，重新拉取以移除它并更新总数。
        if (paramsRef.current.unreadOnly) {
          const currentList = list
          if (currentList !== null && currentList.messages.length === 1 && currentList.offset > 0) {
            setListParams(previous => ({ ...previous, offset: Math.max(0, previous.offset - DEFAULT_PAGE_SIZE) }))
          } else {
            setReloadToken(token => token + 1)
          }
        }
        setNotice({ kind: 'success', text: t('reader.notice.read') })
      } else if (action === 'markUnread') {
        if (target.seen) adjustUnread(target.folder, 1)
        setDetail(previous => previous !== null && previous.uid === target.uid ? { ...previous, seen: false } : previous)
        patchListMessage(target.uid, { seen: false })
        // 「仅未读」筛选下，标回未读的邮件应重新出现在列表里。
        if (paramsRef.current.unreadOnly) setReloadToken(token => token + 1)
        setNotice({ kind: 'success', text: t('reader.notice.unread') })
      } else if (action === 'flag') {
        setDetail(previous => previous !== null && previous.uid === target.uid ? { ...previous, flagged: true } : previous)
        patchListMessage(target.uid, { flagged: true })
        setNotice({ kind: 'success', text: t('reader.notice.flagged') })
      } else {
        setDetail(previous => previous !== null && previous.uid === target.uid ? { ...previous, flagged: false } : previous)
        patchListMessage(target.uid, { flagged: false })
        setNotice({ kind: 'success', text: t('reader.notice.unflagged') })
      }
    } catch (caught) {
      if (readerSeq.current === seq) setReaderError(errorText(caught, t, locale))
    } finally {
      if (readerSeq.current === seq) setReaderBusy(null)
    }
  }

  const handleReply = async (mode: ReplyMode): Promise<void> => {
    if (detail === null || readerBusy !== null) return
    rememberComposerOpener()
    const seq = readerSeq.current
    const target = detail
    setReaderBusy(mode)
    setReaderError(null)
    try {
      const prepared = await api.prepareReply({ folder: target.folder, uid: target.uid, mode, locale })
      if (readerSeq.current !== seq) return
      // 转发时自动带上原邮件的非内联附件（受与发信相同的数量 / 大小上限约束）；
      // 超限或读取失败的附件不阻塞转发，改为提示用户手动添加。
      const forwardedAttachments: ComposerAttachment[] = []
      if (mode === 'forward') {
        let total = 0
        let skipped = false
        for (const attachment of target.attachments) {
          if (readerSeq.current !== seq) return
          if (attachment.inline) continue
          if (
            forwardedAttachments.length >= MAX_ATTACHMENTS
            || attachment.size > MAX_ATTACHMENT_BYTES
            || total + attachment.size > MAX_TOTAL_ATTACHMENT_BYTES
          ) {
            skipped = true
            continue
          }
          try {
            const { blob, filename } = await api.downloadAttachment(
              { folder: target.folder, uid: target.uid, index: attachment.index },
              attachment.filename,
            )
            if (readerSeq.current !== seq) return
            if (blob.size > MAX_ATTACHMENT_BYTES || total + blob.size > MAX_TOTAL_ATTACHMENT_BYTES) {
              skipped = true
              continue
            }
            const dataBase64 = await readFileAsBase64(blob)
            if (readerSeq.current !== seq) return
            forwardedAttachments.push({
              filename: filename !== ''
                ? filename
                : attachment.filename !== '' ? attachment.filename : t('reader.unnamedAttachment'),
              contentType: attachment.contentType !== ''
                ? attachment.contentType
                : (blob.type !== '' ? blob.type : 'application/octet-stream'),
              dataBase64,
              size: blob.size,
            })
            total += blob.size
          } catch {
            if (readerSeq.current !== seq) return
            skipped = true
          }
        }
        if (readerSeq.current !== seq) return
        if (skipped) setNotice({ kind: 'warn', text: t('compose.forwardAttachmentNotice') })
      }
      if (readerSeq.current !== seq) return
      setComposer({
        key: ++composerKey.current,
        kind: mode,
        initial: {
          to: prepared.to,
          cc: prepared.cc ?? '',
          bcc: prepared.bcc ?? '',
          subject: prepared.subject ?? '',
          text: prepared.text,
          attachments: forwardedAttachments,
          inReplyTo: prepared.inReplyTo,
          references: prepared.references,
        },
      })
    } catch (caught) {
      if (readerSeq.current === seq) setReaderError(errorText(caught, t, locale))
    } finally {
      if (readerSeq.current === seq) setReaderBusy(null)
    }
  }

  const handleDownload = async (attachment: AttachmentMeta): Promise<void> => {
    if (detail === null || downloadingIndex !== null) return
    const seq = readerSeq.current
    const target = detail
    setDownloadingIndex(attachment.index)
    setReaderError(null)
    try {
      const { blob, filename } = await api.downloadAttachment(
        { folder: target.folder, uid: target.uid, index: attachment.index },
        attachment.filename,
      )
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename !== ''
        ? filename
        : attachment.filename !== '' ? attachment.filename : t('reader.unnamedAttachment')
      anchor.rel = 'noopener'
      anchor.style.display = 'none'
      anchor.click()
      const timer = setTimeout(() => {
        downloadTimersRef.current.delete(timer)
        URL.revokeObjectURL(url)
      }, 30_000)
      downloadTimersRef.current.set(timer, url)
    } catch (caught) {
      if (readerSeq.current === seq) setReaderError(errorText(caught, t, locale))
    } finally {
      if (readerSeq.current === seq) setDownloadingIndex(null)
    }
  }

  const openCompose = (): void => {
    rememberComposerOpener()
    setComposer({ key: ++composerKey.current, kind: 'new', initial: emptyComposerInitial() })
  }

  const handleSent = (result: SendResult, sentFromDraft: boolean): void => {
    setComposer(null)
    const warnings: string[] = []
    if (result.rejected.length > 0) {
      warnings.push(fill(t('compose.sendRejected'), { list: result.rejected.join(', ') }))
    }
    if (!result.savedToSent) warnings.push(t('compose.notSavedToSent'))
    if (sentFromDraft && !result.draftDeleted) warnings.push(t('compose.draftNotDeleted'))
    for (const warning of localizeHostWarnings(result.warnings, t, locale)) warnings.push(warning)
    const unique = warnings.filter((item, index) => warnings.indexOf(item) === index)
    setNotice(unique.length === 0
      ? { kind: 'success', text: t('compose.sendSuccess') }
      : { kind: 'warn', text: `${t('compose.sendSuccess')}\n${unique.join('\n')}` })
    // 刷新文件夹计数（已发送 / 草稿箱）与当前列表；如果正在草稿箱里，旧草稿会消失。
    void loadFolders(true)
    setReloadToken(token => token + 1)
  }

  const handleDraftSaved = (result: DraftSaveResult): void => {
    const warnings = localizeHostWarnings(result.warnings, t, locale)
    setNotice(warnings.length === 0
      ? { kind: 'success', text: t('compose.draftSaved') }
      : { kind: 'warn', text: `${t('compose.draftSaved')}\n${warnings.join('\n')}` })
    void loadFolders(true)
    if (paramsRef.current.folder === result.folder) setReloadToken(token => token + 1)
  }

  const handleDraftDeleted = (): void => {
    setComposer(null)
    setNotice({ kind: 'success', text: t('compose.draftDeleted') })
    void loadFolders(true)
    setReloadToken(token => token + 1)
  }

  const handleAccountChange = (summary: AccountSummary): void => {
    accountSeq.current += 1
    setAccountRefreshing(false)
    if (!summary.configured) {
      clearMailCache()
      resetMailboxState()
      setScreen('onboarding')
    } else if (account === null || mailCacheKey(account.address) !== mailCacheKey(summary.address)) {
      resetMailboxState()
    }
    setAccount(summary)
  }

  const enterMailbox = (): void => {
    setNotice(null)
    setScreen('mailbox')
    setReloadToken(token => token + 1)
  }

  const handleCleared = (summary: AccountSummary): void => {
    accountSeq.current += 1
    setAccount(summary)
    resetMailboxState()
    if (!summary.configured) {
      setScreen('onboarding')
      setNotice({ kind: 'success', text: t('settings.cleared') })
    }
  }

  const openSettings = (): void => {
    setNotice(null)
    setScreen('settings')
  }

  const switchPanelView = (view: 'mail' | 'contacts', focusTab = false): void => {
    setPanelView(view)
    if (!focusTab) return
    if (view === 'mail') mailTabRef.current?.focus()
    else contactsTabRef.current?.focus()
  }

  const handleViewTabKeys = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      switchPanelView(showContacts ? 'mail' : 'contacts', true)
    } else if (event.key === 'Home') {
      event.preventDefault()
      switchPanelView('mail', true)
    } else if (event.key === 'End') {
      event.preventDefault()
      switchPanelView('contacts', true)
    }
  }

  const accountReady = accountPhase === 'ready' && account !== null
  const showViewTabs = accountReady && configured
  const listPanelError = listError ?? (currentFolder === null ? foldersError : null)
  // 切换文件夹的同一帧里 list 还是旧文件夹的结果：按文件夹路径过滤掉，避免把旧邮件显示在新文件夹标题下。
  const listForDisplay = list !== null && listParams.folder !== null && list.folder === listParams.folder
    ? list
    : null

  return (
    <div className={css['root']}>
      <header className={css['topbar']}>
        <h1 className={css['title']}>{t('panel')}</h1>
        {showViewTabs ? (
          <div
            className={css['viewTabs']}
            role="tablist"
            aria-label={t('panel.views')}
            onKeyDown={handleViewTabKeys}
          >
            <button
              ref={mailTabRef}
              id="dsh-email-mail-tab"
              type="button"
              role="tab"
              className={css['viewTab']}
              aria-selected={!showContacts}
              aria-controls="dsh-email-mail-panel"
              tabIndex={showContacts ? -1 : 0}
              onClick={() => { switchPanelView('mail') }}
            >
              <Icon name="mail" size={13} />
              <span>{t('panel.viewMail')}</span>
            </button>
            <button
              ref={contactsTabRef}
              id="dsh-email-contacts-tab"
              type="button"
              role="tab"
              className={css['viewTab']}
              aria-selected={showContacts}
              aria-controls="dsh-email-contacts-panel"
              tabIndex={showContacts ? 0 : -1}
              onClick={() => { switchPanelView('contacts') }}
            >
              <Icon name="contact" size={13} />
              <span>{t('panel.viewContacts')}</span>
            </button>
          </div>
        ) : null}
        <div className={css['accountInfo']}>
          {account !== null && account.configured ? (
            <>
              <span className={css['accountAddress']} title={account.address}>
                {account.displayName !== '' ? `${account.displayName} · ${account.address}` : account.address}
              </span>
              <span className={css['sourceBadge']} data-source={account.source}>
                {t(sourceKey(account.source))}
              </span>
            </>
          ) : (
            <span className={css['sourceBadge']}>{t('account.notConfigured')}</span>
          )}
        </div>
        <div className={css['topbarActions']}>
          {!showContacts && screen === 'mailbox' && composer === null ? (
            <>
              <Button
                variant="icon"
                size="small"
                aria-label={t('common.refresh')}
                title={t('common.refresh')}
                loading={listLoading || foldersLoading || accountRefreshing}
                onClick={refreshMailbox}
              >
                <Icon name="refresh" size={15} />
              </Button>
              <Button variant="primary" icon={<Icon name="edit" size={14} />} onClick={openCompose}>
                {t('compose.newTitle')}
              </Button>
              <Button
                variant="icon"
                size="small"
                aria-label={t('settings.title')}
                title={t('settings.title')}
                onClick={openSettings}
              >
                <Icon name="settings" size={15} />
              </Button>
            </>
          ) : null}
          {!showContacts && screen === 'settings' ? (
            <Button icon={<Icon name="chevronLeft" size={14} />} onClick={enterMailbox}>
              {t('common.back')}
            </Button>
          ) : null}
        </div>
      </header>

      {notice !== null && !showContacts ? (
        <div className={css['noticeWrap']}>
          <Banner severity={notice.kind} onDismiss={() => { setNotice(null) }}>{notice.text}</Banner>
        </div>
      ) : null}

      {accountPhase === 'loading' ? (
        <div className={css['bootLoading']}>
          <Loading label={t('account.bootLoading')} />
        </div>
      ) : null}

      {accountPhase === 'error' ? (
        <div className={css['bootError']}>
          <ErrorState
            title={t('account.bootError')}
            message={accountError ?? t('error.generic')}
            onRetry={() => { void loadAccount() }}
          />
        </div>
      ) : null}

      {accountReady ? (
        <div className={css['content']}>
          {accountRefreshError !== null ? (
            <div className={css['syncError']}>
              <Banner severity="error">
                {fill(t('account.refreshFailed'), { detail: accountRefreshError })}{' '}
                <Button
                  size="small"
                  variant="ghost"
                  loading={accountRefreshing}
                  onClick={() => { void loadAccount() }}
                >
                  {t('common.retry')}
                </Button>
              </Banner>
            </div>
          ) : null}
          <div
            id="dsh-email-mail-panel"
            className={css['viewPane']}
            data-hidden={showContacts}
            hidden={showContacts}
            role={showViewTabs ? 'tabpanel' : undefined}
            aria-labelledby={showViewTabs ? 'dsh-email-mail-tab' : undefined}
          >
            {screen === 'onboarding' ? (
            <AccountSettings
              key="onboarding"
              mode="onboarding"
              account={account}
              onAccountChange={handleAccountChange}
              onCleared={handleCleared}
              onEnterMailbox={enterMailbox}
            />
            ) : null}

            {screen === 'settings' ? (
            <AccountSettings
              key="settings"
              mode="settings"
              account={account}
              onAccountChange={handleAccountChange}
              onCleared={handleCleared}
              onEnterMailbox={enterMailbox}
            />
            ) : null}

            {screen === 'mailbox' ? (
            composer !== null ? (
              <Composer
                key={composer.key}
                kind={composer.kind}
                initial={composer.initial}
                onClose={() => { setComposer(null) }}
                onSent={handleSent}
                onDraftSaved={handleDraftSaved}
                onDraftDeleted={handleDraftDeleted}
              />
            ) : (
              <div className={css['mailbox']}>
                <FolderNav
                  folders={folders}
                  loading={foldersLoading}
                  error={foldersError}
                  activePath={listParams.folder}
                  onSelect={selectFolder}
                  onRefresh={refreshMailbox}
                  onRetry={() => { void loadFolders(true) }}
                />
                <MessageList
                  folder={currentFolder}
                  result={listForDisplay}
                  loading={listLoading || (currentFolder === null && folders === null && foldersError === null)}
                  error={listPanelError}
                  searchInput={searchInput}
                  appliedQuery={listParams.query}
                  unreadOnly={listParams.unreadOnly}
                  selectedUid={selectedUid}
                  onSearchInput={changeSearchInput}
                  onSearch={applySearch}
                  onClearSearch={clearSearch}
                  onToggleUnread={toggleUnreadOnly}
                  onRefresh={refreshMailbox}
                  onPrev={() => { goPage(-1) }}
                  onNext={() => { goPage(1) }}
                  onRetry={() => {
                    if (currentFolder === null) void loadFolders(true)
                    setReloadToken(token => token + 1)
                  }}
                  onSelect={(message) => { void openMessage(message) }}
                />
                <MessageReader
                  key={detail === null ? 'empty' : `${detail.folder}\u0000${detail.uid}`}
                  detail={detail}
                  loading={readerLoading}
                  loadingLabel={readerLoadingLabel === '' ? t('reader.loading') : readerLoadingLabel}
                  error={readerError}
                  busy={readerBusy}
                  downloadingIndex={downloadingIndex}
                  permanentDelete={
                    currentRole === 'trash'
                    || (folders !== null && !folders.some(folder => folder.role === 'trash'))
                  }
                  onReply={(mode) => { void handleReply(mode) }}
                  onUpdate={(action) => { void handleUpdate(action) }}
                  onDownload={(attachment) => { void handleDownload(attachment) }}
                  onRetry={() => {
                    const summary = lastSummaryRef.current
                    if (summary !== null) void openMessage(summary)
                  }}
                  onDismissError={() => { setReaderError(null) }}
                />
              </div>
            )
            ) : null}
          </div>
          {configured && account !== null ? (
            <div
              id="dsh-email-contacts-panel"
              className={css['viewPane']}
              data-hidden={!showContacts}
              hidden={!showContacts}
              role={showViewTabs ? 'tabpanel' : undefined}
              aria-labelledby={showViewTabs ? 'dsh-email-contacts-tab' : undefined}
            >
              <ContactsView key={account.address} accountAddress={account.address} active={showContacts} />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
