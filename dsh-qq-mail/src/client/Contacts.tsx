/**
 * 通讯录视图：联系人列表（搜索 / 分页 / 刷新 / 加载更多）与新增 / 编辑表单。
 *
 * 视图本身由父级 `MailPanel` 常驻挂载并通过 hidden 切换显示。挂载时同步还原会话内存缓存
 * （按账户隔离、不落盘）中上次已加载的联系人列表与已加载详情，首次激活时若命中缓存则先展示
 * 缓存内容再在后台刷新，避免每次都停在整块 Loading；没有缓存时仍按原流程加载第一页。
 * 所有网络访问都经 `api.ts`，删除使用内联二次确认与进行中锁。
 */

import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import type { ContactRecord } from '../protocol.ts'
import * as api from './api.ts'
import {
  contactsCacheSnapshotFromState,
  contactsStateFromCache,
  readContactsCache,
  saveContactsCache,
} from './contact-cache.ts'
import type { ContactsCacheSnapshot } from './contact-cache.ts'
import {
  MAX_CONTACT_BIRTHDAY_LENGTH,
  MAX_CONTACT_COMPANY_LENGTH,
  MAX_CONTACT_NAME_LENGTH,
  MAX_CONTACT_NOTE_LENGTH,
  MAX_CONTACT_TITLE_LENGTH,
  contactDeleteInputFromRecord,
  contactDisplayName,
  contactInputFromForm,
  contactListQuery,
  contactUpdateInputFromForm,
  contactsReducer,
  isContactFormDirty,
  validateContactForm,
} from './contacts.ts'
import type { ContactConflictKind, ContactDiscardAction, ContactFormField } from './contacts.ts'
import { errorText } from './error-text.ts'
import { fill } from './locale.ts'
import { useTranslate, useUiLocale } from './locale-context.tsx'
import { Banner, Button, EmptyState, ErrorState, Field, Icon, Loading, TextArea, TextInput } from './ui.tsx'
import css from './Contacts.module.css'

/** {@link ContactsView} 的入参。 */
export interface ContactsViewProps {
  /** 当前是否为可见的通讯录视图；隐藏时不做首次加载、不抢焦点。 */
  active: boolean
  /** 当前邮箱账户地址，用于按账户隔离会话级内存缓存；省略时不读写缓存。 */
  accountAddress?: string
}

/**
 * 渲染通讯录视图。
 * @param props - 可见性。
 * @returns 通讯录视图元素。
 */
export function ContactsView({ active, accountAddress }: ContactsViewProps) {
  const t = useTranslate()
  const locale = useUiLocale()
  // 挂载时同步读取本账户的缓存快照，首帧就渲染上次的列表与已加载详情；没有缓存则回到空初始态。
  const [restored] = useState<ContactsCacheSnapshot | null>(() => (
    accountAddress === undefined ? null : readContactsCache(accountAddress)
  ))
  const [state, dispatch] = useReducer(contactsReducer, undefined, () => contactsStateFromCache(restored))

  const listSeq = useRef(0)
  const listBusyRef = useRef(false)
  /** 当前在途的列表请求是否为后台刷新；后台刷新可被用户的新搜索直接替代（旧响应按 seq 丢弃）。 */
  const listBackgroundRef = useRef(false)
  const detailSeq = useRef(0)
  const saveBusyRef = useRef(false)
  const deleteBusyRef = useRef(false)
  const autoLoadedRef = useRef(false)

  const activeRef = useRef(active)
  activeRef.current = active
  const headingRef = useRef<HTMLHeadingElement>(null)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const cancelDeleteRef = useRef<HTMLButtonElement>(null)
  const deleteButtonRef = useRef<HTMLButtonElement>(null)
  const keepEditingRef = useRef<HTMLButtonElement>(null)
  const prevEditorRef = useRef(state.editorMode)
  const prevConfirmRef = useRef(state.confirmDelete)
  const prevPendingRef = useRef<ContactDiscardAction | null>(state.pendingDiscard)
  const focusEditorAfterDiscardCancelRef = useRef(false)

  const fetchList = useCallback(async (
    query: string,
    offset: number,
    append: boolean,
    background = false,
  ): Promise<void> => {
    const seq = ++listSeq.current
    listBusyRef.current = true
    listBackgroundRef.current = background
    try {
      const result = await api.fetchContacts(contactListQuery(query, offset))
      if (listSeq.current !== seq) return
      dispatch({ type: 'listLoaded', result, append })
    } catch (caught) {
      if (listSeq.current !== seq) return
      dispatch({ type: 'listFailed', message: errorText(caught, t, locale), append })
    } finally {
      if (listSeq.current === seq) {
        listBusyRef.current = false
        listBackgroundRef.current = false
      }
    }
  }, [t, locale])

  // 首次切到通讯录时：有缓存快照则保留已显示内容并后台刷新当前查询的第一页；无缓存仍加载第一页。
  // 之后切换视图/普通重渲染都不再自动请求。
  useEffect(() => {
    if (!active || autoLoadedRef.current) return
    autoLoadedRef.current = true
    if (restored === null || !restored.loaded) {
      dispatch({ type: 'refresh' })
      void fetchList('', 0, false)
      return
    }
    dispatch({ type: 'backgroundRefresh' })
    void fetchList(restored.appliedQuery, 0, false, true)
  }, [active, fetchList, restored])

  // 界面状态变化后写入会话内存缓存（只在加载稳定后写入，避免把加载中 / 失败的空列表当成缓存）。
  // 缓存只保存列表、查询词与已加载详情基线；未保存的表单编辑不入缓存。
  useEffect(() => {
    if (accountAddress === undefined || accountAddress.trim() === '') return
    if (!state.loaded || state.listLoading) return
    if (state.contacts.length === 0 && state.listError !== null) return
    saveContactsCache(accountAddress, contactsCacheSnapshotFromState(state))
  }, [accountAddress, state])

  // 姓名聚焦只发生在显式新建 / 选中联系人并加载完详情时；切换 tab 激活视图不抢焦点。
  useEffect(() => {
    if (!activeRef.current) return
    if (state.editorMode === 'create' || (state.editorMode === 'edit' && state.editing !== null)) {
      nameInputRef.current?.focus()
    }
  }, [state.editorMode, state.editing?.id])

  useEffect(() => {
    const previous = prevEditorRef.current
    prevEditorRef.current = state.editorMode
    if (activeRef.current && previous !== 'closed' && state.editorMode === 'closed') headingRef.current?.focus()
  }, [state.editorMode])

  useEffect(() => {
    const wasConfirming = prevConfirmRef.current
    prevConfirmRef.current = state.confirmDelete
    if (!activeRef.current) return
    if (state.confirmDelete && !wasConfirming && !state.deleting) {
      cancelDeleteRef.current?.focus()
      return
    }
    if (
      wasConfirming
      && !state.confirmDelete
      && !state.deleting
      && !state.conflictRefreshing
      && state.editorMode === 'edit'
      && state.editing !== null
    ) {
      deleteButtonRef.current?.focus()
    }
  }, [state.confirmDelete, state.deleting, state.conflictRefreshing, state.editorMode, state.editing])

  useEffect(() => {
    const wasPending = prevPendingRef.current !== null
    prevPendingRef.current = state.pendingDiscard
    if (!activeRef.current) return
    if (!wasPending && state.pendingDiscard !== null) {
      keepEditingRef.current?.focus()
      return
    }
    if (wasPending && state.pendingDiscard === null && focusEditorAfterDiscardCancelRef.current) {
      focusEditorAfterDiscardCancelRef.current = false
      nameInputRef.current?.focus()
    }
  }, [state.pendingDiscard])

  const busy = state.saving || state.deleting || state.conflictRefreshing
  const listBlocked = state.listLoading || state.loadingMore
  const interactionLocked = busy || state.pendingDiscard !== null
  const dirty = isContactFormDirty(state.form, state.editorMode, state.editing)

  const handleRefresh = (): void => {
    if (listBusyRef.current || interactionLocked) return
    dispatch({ type: 'refresh' })
    void fetchList(state.appliedQuery, 0, false)
  }

  const handleSearch = (): void => {
    if (interactionLocked || (listBusyRef.current && !listBackgroundRef.current)) return
    const query = state.queryInput.trim()
    if (dirty) {
      dispatch({ type: 'discardRequest', pending: { kind: 'search', query } })
      return
    }
    dispatch({ type: 'search', query })
    void fetchList(query, 0, false)
  }

  const handleClearSearch = (): void => {
    if (state.queryInput === '' || interactionLocked
      || (listBusyRef.current && !listBackgroundRef.current)) return
    if (state.appliedQuery === '') {
      dispatch({ type: 'queryInput', value: '' })
      return
    }
    if (dirty) {
      dispatch({ type: 'discardRequest', pending: { kind: 'search', query: '', clearInput: true } })
      return
    }
    dispatch({ type: 'queryInput', value: '' })
    dispatch({ type: 'search', query: '' })
    void fetchList('', 0, false)
  }

  const handleLoadMore = (): void => {
    if (listBusyRef.current || !state.hasMore || state.listRefreshing || interactionLocked) return
    dispatch({ type: 'loadMore' })
    void fetchList(state.appliedQuery, state.offset, true)
  }

  const loadContactDetail = async (id: string): Promise<void> => {
    if (state.saving || state.deleting) return
    const seq = ++detailSeq.current
    dispatch({ type: 'select', id })
    try {
      const contact = await api.fetchContact(id)
      if (detailSeq.current !== seq) return
      dispatch({ type: 'detailLoaded', contact })
    } catch (caught) {
      if (detailSeq.current !== seq) return
      dispatch({ type: 'detailFailed', message: errorText(caught, t, locale) })
    }
  }

  const openContact = (id: string): void => {
    if (interactionLocked) return
    // 重复点击当前已选中联系人：不重新拉取、不重置表单。
    if (state.selectedId === id && (state.detailLoading || (state.editorMode === 'edit' && state.editing !== null))) {
      return
    }
    if (dirty) {
      dispatch({ type: 'discardRequest', pending: { kind: 'select', id } })
      return
    }
    void loadContactDetail(id)
  }

  const retryDetail = (): void => {
    if (state.selectedId !== null && !busy) void loadContactDetail(state.selectedId)
  }

  const beginCreate = (): void => {
    if (state.saving || state.deleting) return
    detailSeq.current += 1
    dispatch({ type: 'create' })
  }

  const openCreate = (): void => {
    if (interactionLocked) return
    if (dirty) {
      dispatch({ type: 'discardRequest', pending: { kind: 'create' } })
      return
    }
    beginCreate()
  }

  const closeEditorNow = (): void => {
    if (state.saving || state.deleting) return
    detailSeq.current += 1
    dispatch({ type: 'closeEditor' })
  }

  const closeEditor = (): void => {
    if (interactionLocked) return
    if (dirty) {
      dispatch({ type: 'discardRequest', pending: { kind: 'close' } })
      return
    }
    closeEditorNow()
  }

  const confirmDiscard = (): void => {
    const pending = state.pendingDiscard
    if (pending === null || busy) return
    dispatch({ type: 'discardCancel' })
    if (pending.kind === 'select') {
      void loadContactDetail(pending.id)
    } else if (pending.kind === 'create') {
      beginCreate()
    } else if (pending.kind === 'search') {
      if (pending.clearInput === true) dispatch({ type: 'queryInput', value: '' })
      dispatch({ type: 'search', query: pending.query })
      void fetchList(pending.query, 0, false)
    } else {
      closeEditorNow()
    }
  }

  const cancelDiscard = (): void => {
    if (busy) return
    focusEditorAfterDiscardCancelRef.current = true
    dispatch({ type: 'discardCancel' })
  }

  const requestDelete = (): void => {
    if (interactionLocked || state.conflictError !== null) return
    dispatch({ type: 'deleteRequest' })
  }

  const cancelDelete = (): void => {
    if (!state.deleting && !state.conflictRefreshing) dispatch({ type: 'deleteCancel' })
  }

  const recoverConflict = async (kind: ContactConflictKind, id: string): Promise<void> => {
    const seq = ++detailSeq.current
    dispatch({ type: 'conflictStart', kind })
    try {
      const latest = await api.fetchContact(id)
      if (detailSeq.current !== seq) return
      dispatch({ type: 'conflictResolved', contact: latest, kind })
    } catch (caught) {
      if (detailSeq.current !== seq) return
      dispatch({ type: 'conflictFailed', message: errorText(caught, t, locale) })
    }
  }

  const retryConflict = (): void => {
    const kind = state.conflictKind
    const target = state.editing
    if (kind === null || target === null || state.conflictRefreshing) return
    void recoverConflict(kind, target.id)
  }

  const handleDelete = async (): Promise<void> => {
    const target = state.editing
    if (target === null || deleteBusyRef.current || busy) return
    deleteBusyRef.current = true
    dispatch({ type: 'deleteStart' })
    try {
      await api.deleteContact(contactDeleteInputFromRecord(target))
      detailSeq.current += 1
      dispatch({ type: 'deleteSucceeded', id: target.id })
      dispatch({ type: 'refresh' })
      void fetchList(state.appliedQuery, 0, false)
    } catch (caught) {
      if (caught instanceof api.ApiError && caught.code === 'CONTACT_CONFLICT') {
        await recoverConflict('delete', target.id)
      } else {
        dispatch({ type: 'deleteFailed', message: errorText(caught, t, locale) })
      }
    } finally {
      deleteBusyRef.current = false
    }
  }

  const handleSave = async (): Promise<void> => {
    if (saveBusyRef.current || busy || state.pendingDiscard !== null || state.conflictError !== null) return
    const validation = validateContactForm(state.form)
    if (!validation.valid) {
      dispatch({ type: 'saveInvalid', errors: validation.errors })
      return
    }
    const target = state.editing
    saveBusyRef.current = true
    dispatch({ type: 'saveStart' })
    try {
      let saved: ContactRecord
      let created = false
      if (state.editorMode === 'create' || target === null) {
        saved = await api.createContact(contactInputFromForm(state.form))
        created = true
      } else {
        saved = await api.updateContact(contactUpdateInputFromForm(state.form, target))
      }
      dispatch({ type: 'saveSucceeded', contact: saved, created })
      dispatch({ type: 'refresh' })
      void fetchList(state.appliedQuery, 0, false)
    } catch (caught) {
      if (caught instanceof api.ApiError && caught.code === 'CONTACT_CONFLICT' && target !== null) {
        await recoverConflict('save', target.id)
      } else {
        dispatch({ type: 'saveFailed', message: errorText(caught, t, locale) })
      }
    } finally {
      saveBusyRef.current = false
    }
  }

  const setField = (field: ContactFormField, value: string): void => {
    if (interactionLocked) return
    dispatch({ type: 'formField', field, value })
  }

  const editingRecord = state.editorMode === 'edit' ? state.editing : null
  const editorOpen = state.editorMode !== 'closed'
  const detailPending = editorOpen && state.editorMode === 'edit' && state.editing === null
    && !state.detailLoading && state.actionError === null
  const detailError = editorOpen && state.editorMode === 'edit' && state.editing === null
    && !state.detailLoading && state.actionError !== null
  const showEditor = editorOpen && !state.detailLoading && !detailPending && !detailError
  const editorLocked = busy || state.pendingDiscard !== null
  const saveDisabled = editorLocked || state.detailLoading || state.conflictError !== null
  const infoNotice = state.notice === 'contacts.notice.conflictRefreshed'
    || state.notice === 'contacts.notice.deleteConflictRefreshed'

  return (
    <section className={css['contacts']} aria-labelledby="dsh-email-contacts-title">
      <header className={css['header']}>
        <div className={css['headingGroup']}>
          <h2 className={css['title']} id="dsh-email-contacts-title" tabIndex={-1} ref={headingRef}>
            {t('contacts.title')}
          </h2>
          <p className={css['subtitle']}>{t('contacts.subtitle')}</p>
        </div>
        <Button
          variant="primary"
          icon={<Icon name="edit" size={14} />}
          onClick={openCreate}
          disabled={interactionLocked}
        >
          {t('contacts.new')}
        </Button>
      </header>

      {state.notice !== null ? (
        <div className={css['noticeWrap']}>
          <Banner
            severity={infoNotice ? 'info' : 'success'}
            onDismiss={() => { dispatch({ type: 'dismissNotice' }) }}
          >
            {t(state.notice)}
          </Banner>
        </div>
      ) : null}

      <div className={css['layout']}>
        <section className={css['listPane']} aria-label={t('contacts.listLabel')}>
          <div className={css['toolbar']}>
            <form
              className={css['searchForm']}
              role="search"
              onSubmit={(event) => {
                event.preventDefault()
                handleSearch()
              }}
            >
              <span className={css['searchIcon']} aria-hidden="true">
                <Icon name="search" size={13} />
              </span>
              <input
                className={css['searchInput']}
                type="search"
                value={state.queryInput}
                onChange={(event) => { dispatch({ type: 'queryInput', value: event.currentTarget.value }) }}
                placeholder={t('contacts.searchPlaceholder')}
                aria-label={t('contacts.searchLabel')}
                disabled={interactionLocked || listBlocked}
              />
              {state.queryInput !== '' ? (
                <Button
                  variant="icon"
                  size="small"
                  aria-label={t('contacts.searchClear')}
                  title={t('contacts.searchClear')}
                  onClick={handleClearSearch}
                  disabled={interactionLocked || listBlocked}
                >
                  <Icon name="close" size={12} />
                </Button>
              ) : null}
              <Button
                variant="icon"
                size="small"
                type="submit"
                aria-label={t('contacts.search')}
                title={t('contacts.search')}
                disabled={interactionLocked || listBlocked}
              >
                <Icon name="search" size={13} />
              </Button>
            </form>
            {(state.listRefreshing || state.listLoading) && state.contacts.length > 0 ? (
              <span className={css['refreshStatus']} role="status" aria-live="polite">
                {t('contacts.refreshing')}
              </span>
            ) : null}
            <Button
              variant="icon"
              size="small"
              aria-label={t('common.refresh')}
              title={t('common.refresh')}
              loading={state.listLoading || state.listRefreshing}
              disabled={listBlocked || state.listRefreshing || interactionLocked}
              onClick={handleRefresh}
            >
              <Icon name="refresh" size={15} />
            </Button>
          </div>

          <div className={css['listBody']}>
            {state.listError !== null && state.contacts.length > 0 ? (
              <div className={css['listBanner']}>
                <Banner severity="error">
                  {state.listError}{' '}
                  <Button
                    size="small"
                    variant="ghost"
                    onClick={handleRefresh}
                    disabled={listBlocked || interactionLocked}
                  >
                    {t('common.retry')}
                  </Button>
                </Banner>
              </div>
            ) : null}

            {state.listError === null && (!state.loaded || (state.listLoading && state.contacts.length === 0)) ? (
              <Loading label={t('contacts.loading')} />
            ) : null}

            {state.listError !== null && state.contacts.length === 0 && !state.listLoading ? (
              <ErrorState
                title={t('contacts.loadError')}
                message={state.listError}
                onRetry={handleRefresh}
              />
            ) : null}

            {state.loaded && !state.listLoading && state.listError === null && state.contacts.length === 0 ? (
              state.appliedQuery !== '' ? (
                <EmptyState
                  icon="search"
                  title={fill(t('contacts.emptySearch'), { query: state.appliedQuery })}
                />
              ) : (
                <EmptyState
                  icon="contact"
                  title={t('contacts.empty')}
                  hint={t('contacts.emptyHint')}
                  action={(
                    <Button
                      variant="primary"
                      icon={<Icon name="edit" size={14} />}
                      onClick={openCreate}
                      disabled={interactionLocked}
                    >
                      {t('contacts.new')}
                    </Button>
                  )}
                />
              )
            ) : null}

            {state.contacts.length > 0 ? (
              <ul className={css['rows']} aria-label={t('contacts.listLabel')}>
                {state.contacts.map(contact => {
                  const selected = state.selectedId === contact.id
                  const email = contact.emails.find(item => item.trim() !== '')
                  const phone = contact.phones.find(item => item.trim() !== '')
                  const meta = [email, phone, contact.company]
                    .filter((item): item is string => item !== undefined && item.trim() !== '')
                  return (
                    <li key={contact.id}>
                      <button
                        type="button"
                        className={css['row']}
                        data-selected={selected}
                        aria-current={selected ? 'true' : undefined}
                        onClick={() => { openContact(contact.id) }}
                        disabled={interactionLocked}
                      >
                        <span className={css['rowName']}>{contactDisplayName(contact)}</span>
                        {meta.length > 0 ? (
                          <span className={css['rowMeta']}>{meta.join(' · ')}</span>
                        ) : null}
                      </button>
                    </li>
                  )
                })}
              </ul>
            ) : null}
          </div>

          {state.contacts.length > 0 ? (
            <div className={css['listFooter']}>
              <span className={css['count']}>
                {fill(t('contacts.count'), {
                  shown: String(state.contacts.length),
                  total: String(state.total),
                })}
              </span>
              {state.hasMore ? (
                <Button
                  size="small"
                  loading={state.loadingMore}
                  disabled={listBlocked || state.listRefreshing || interactionLocked}
                  onClick={handleLoadMore}
                >
                  {t('contacts.loadMore')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </section>

        <section className={css['detailPane']} aria-label={t('contacts.detailLabel')}>
          {state.editorMode === 'closed' ? (
            <EmptyState
              icon="contact"
              title={t('contacts.noSelection')}
              hint={t('contacts.noSelectionHint')}
            />
          ) : state.detailLoading || detailPending ? (
            <Loading label={t('contacts.loadingDetail')} />
          ) : detailError ? (
            <div className={css['detailError']}>
              <ErrorState
                title={t('contacts.detailError')}
                message={state.actionError ?? t('error.generic')}
                onRetry={state.selectedId !== null ? retryDetail : undefined}
              />
              <div className={css['detailErrorActions']}>
                <Button
                  icon={<Icon name="close" size={13} />}
                  onClick={closeEditor}
                  disabled={busy}
                >
                  {t('common.close')}
                </Button>
              </div>
            </div>
          ) : showEditor ? (
            <div className={css['editor']}>
              <div className={css['detailHeader']}>
                <h3 className={css['detailTitle']}>
                  {t(state.editorMode === 'create' ? 'contacts.newTitle' : 'contacts.editTitle')}
                </h3>
                <Button
                  variant="icon"
                  size="small"
                  aria-label={t('common.close')}
                  title={t('common.close')}
                  onClick={closeEditor}
                  disabled={editorLocked}
                >
                  <Icon name="close" size={14} />
                </Button>
              </div>

              {state.conflictRefreshing ? (
                <div className={css['bannerWrap']}>
                  <Banner severity="info">{t('contacts.notice.conflictRefreshing')}</Banner>
                </div>
              ) : null}
              {state.conflictError !== null ? (
                <div className={css['bannerWrap']}>
                  <Banner severity="error">
                    {state.conflictError}{' '}
                    <Button
                      size="small"
                      variant="ghost"
                      onClick={retryConflict}
                      disabled={busy}
                    >
                      {t('contacts.conflictRetry')}
                    </Button>
                  </Banner>
                </div>
              ) : null}
              {state.actionError !== null ? (
                <div className={css['bannerWrap']}>
                  <Banner severity="error">{state.actionError}</Banner>
                </div>
              ) : null}
              {state.pendingDiscard !== null ? (
                <div className={css['confirmBox']} role="alert">
                  <p className={css['confirmText']}>{t('contacts.unsavedConfirm')}</p>
                  <div className={css['confirmActions']}>
                    <Button
                      variant="ghost"
                      buttonRef={keepEditingRef}
                      disabled={busy}
                      onClick={cancelDiscard}
                    >
                      {t('contacts.keepEditing')}
                    </Button>
                    <Button variant="danger" disabled={busy} onClick={confirmDiscard}>
                      {t('contacts.discard')}
                    </Button>
                  </div>
                </div>
              ) : null}

              <form
                className={css['form']}
                onSubmit={(event) => {
                  event.preventDefault()
                  void handleSave()
                }}
                noValidate
              >
                <Field
                  label={t('contacts.field.name')}
                  htmlFor="dsh-email-contact-name"
                  required
                  error={state.formErrors.name === undefined ? null : t(state.formErrors.name)}
                >
                  <TextInput
                    id="dsh-email-contact-name"
                    inputRef={nameInputRef}
                    type="text"
                    value={state.form.name}
                    onChange={(event) => { setField('name', event.currentTarget.value) }}
                    aria-invalid={state.formErrors.name === undefined ? undefined : true}
                    aria-required="true"
                    autoComplete="name"
                    maxLength={MAX_CONTACT_NAME_LENGTH}
                    disabled={editorLocked}
                  />
                </Field>

                <Field
                  label={t('contacts.field.emails')}
                  htmlFor="dsh-email-contact-emails"
                  hint={t('contacts.field.emailsHint')}
                  error={state.formErrors.emailsText === undefined ? null : t(state.formErrors.emailsText)}
                >
                  <TextArea
                    id="dsh-email-contact-emails"
                    rows={3}
                    value={state.form.emailsText}
                    onChange={(event) => { setField('emailsText', event.currentTarget.value) }}
                    aria-invalid={state.formErrors.emailsText === undefined ? undefined : true}
                    autoComplete="email"
                    disabled={editorLocked}
                  />
                </Field>

                <Field
                  label={t('contacts.field.phones')}
                  htmlFor="dsh-email-contact-phones"
                  hint={t('contacts.field.phonesHint')}
                  error={state.formErrors.phonesText === undefined ? null : t(state.formErrors.phonesText)}
                >
                  <TextArea
                    id="dsh-email-contact-phones"
                    rows={2}
                    value={state.form.phonesText}
                    onChange={(event) => { setField('phonesText', event.currentTarget.value) }}
                    aria-invalid={state.formErrors.phonesText === undefined ? undefined : true}
                    autoComplete="tel"
                    disabled={editorLocked}
                  />
                </Field>

                <div className={css['formRow']}>
                  <Field
                    label={t('contacts.field.company')}
                    htmlFor="dsh-email-contact-company"
                    error={state.formErrors.company === undefined ? null : t(state.formErrors.company)}
                  >
                    <TextInput
                      id="dsh-email-contact-company"
                      type="text"
                      value={state.form.company}
                      onChange={(event) => { setField('company', event.currentTarget.value) }}
                      aria-invalid={state.formErrors.company === undefined ? undefined : true}
                      autoComplete="organization"
                      maxLength={MAX_CONTACT_COMPANY_LENGTH}
                      disabled={editorLocked}
                    />
                  </Field>
                  <Field
                    label={t('contacts.field.title')}
                    htmlFor="dsh-email-contact-title"
                    error={state.formErrors.title === undefined ? null : t(state.formErrors.title)}
                  >
                    <TextInput
                      id="dsh-email-contact-title"
                      type="text"
                      value={state.form.title}
                      onChange={(event) => { setField('title', event.currentTarget.value) }}
                      aria-invalid={state.formErrors.title === undefined ? undefined : true}
                      autoComplete="organization-title"
                      maxLength={MAX_CONTACT_TITLE_LENGTH}
                      disabled={editorLocked}
                    />
                  </Field>
                </div>

                <Field
                  label={t('contacts.field.birthday')}
                  htmlFor="dsh-email-contact-birthday"
                  hint={t('contacts.field.birthdayHint')}
                  error={state.formErrors.birthday === undefined ? null : t(state.formErrors.birthday)}
                >
                  <TextInput
                    id="dsh-email-contact-birthday"
                    type="text"
                    value={state.form.birthday}
                    onChange={(event) => { setField('birthday', event.currentTarget.value) }}
                    aria-invalid={state.formErrors.birthday === undefined ? undefined : true}
                    autoComplete="bday"
                    maxLength={MAX_CONTACT_BIRTHDAY_LENGTH}
                    disabled={editorLocked}
                  />
                </Field>

                <Field
                  label={t('contacts.field.note')}
                  htmlFor="dsh-email-contact-note"
                  error={state.formErrors.note === undefined ? null : t(state.formErrors.note)}
                >
                  <TextArea
                    id="dsh-email-contact-note"
                    rows={4}
                    value={state.form.note}
                    onChange={(event) => { setField('note', event.currentTarget.value) }}
                    aria-invalid={state.formErrors.note === undefined ? undefined : true}
                    maxLength={MAX_CONTACT_NOTE_LENGTH}
                    disabled={editorLocked}
                  />
                </Field>

                <div className={css['actions']}>
                  <Button
                    type="submit"
                    variant="primary"
                    loading={state.saving}
                    disabled={saveDisabled}
                  >
                    {t(state.saving ? 'contacts.saving' : 'contacts.save')}
                  </Button>
                  <Button onClick={closeEditor} disabled={editorLocked}>
                    {t('common.cancel')}
                  </Button>
                  {editingRecord !== null && !state.confirmDelete ? (
                    <Button
                      variant="danger"
                      icon={<Icon name="trash" size={13} />}
                      buttonRef={deleteButtonRef}
                      onClick={requestDelete}
                      disabled={editorLocked || state.conflictError !== null}
                    >
                      {t('contacts.delete')}
                    </Button>
                  ) : null}
                </div>

                {editingRecord !== null && state.confirmDelete ? (
                  <div className={css['confirmBox']} role="group" aria-label={t('contacts.deleteConfirmTitle')}>
                    <p className={css['confirmText']}>
                      {fill(t('contacts.deleteConfirm'), { name: contactDisplayName(editingRecord) })}
                    </p>
                    <div className={css['confirmActions']}>
                      <Button
                        variant="danger"
                        loading={state.deleting}
                        disabled={state.saving || state.conflictRefreshing}
                        onClick={() => { void handleDelete() }}
                      >
                        {t(state.deleting ? 'contacts.deleting' : 'contacts.deleteConfirmAction')}
                      </Button>
                      <Button
                        buttonRef={cancelDeleteRef}
                        onClick={cancelDelete}
                        disabled={state.deleting || state.conflictRefreshing}
                      >
                        {t('common.cancel')}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </form>
            </div>
          ) : null}
        </section>
      </div>
    </section>
  )
}
