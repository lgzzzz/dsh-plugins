/**
 * 面板内的写邮件 / 回复 / 转发 / 草稿编辑视图。
 *
 * 字段：收件人（必填）、可折叠的抄送 / 密送、主题、正文 textarea、本地附件（base64）。
 * 回复 / 转发打开时正文已预填引用原文，光标落在最前，新内容写在上方；发送时带
 * `inReplyTo` / `references`。草稿保存走 `POST /drafts`，成功后草稿 uid 更新到编辑器
 * 状态里，后续保存或发送沿用同一个草稿。
 */

import { useEffect, useId, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_BYTES,
  MAX_TOTAL_ATTACHMENT_BYTES,
} from '../protocol.ts'
import type { DraftSaveResult, SendResult } from '../protocol.ts'
import * as api from './api.ts'
import {
  buildDraftInput,
  buildSendInput,
  checkAttachmentLimit,
  checkInitialAttachments,
  shouldRestoreConfirmFocus,
  validateComposeRecipients,
} from './compose.ts'
import type {
  ComposerAttachment,
  ComposerForm,
  ComposerInitial,
  ComposerKind,
  ConfirmDismissSource,
} from './compose.ts'
import { errorText } from './error-text.ts'
import { readFileAsBase64 } from './files.ts'
import { formatFileSize } from './format.ts'
import { fill } from './locale.ts'
import { useTranslate, useUiLocale } from './locale-context.tsx'
import { Banner, Button, Field, Icon, TextArea, TextInput } from './ui.tsx'
import css from './Composer.module.css'

/** {@link Composer} 的入参。 */
export interface ComposerProps {
  kind: ComposerKind
  initial: ComposerInitial
  /** 无未保存改动或用户已在内联确认条里确认放弃时调用。 */
  onClose: () => void
  /** 发送成功：由面板关闭编辑器、显示提示并刷新列表。 */
  onSent: (result: SendResult, sentFromDraft: boolean) => void
  /** 草稿保存成功（结果里带新 uid 与警告）。 */
  onDraftSaved: (result: DraftSaveResult) => void
  /** 草稿已删除：由面板关闭编辑器、显示提示并刷新列表。 */
  onDraftDeleted: () => void
}

/** 标题词条键。 */
function titleKey(kind: ComposerKind):
  | 'compose.newTitle'
  | 'compose.replyTitle'
  | 'compose.replyAllTitle'
  | 'compose.forwardTitle'
  | 'compose.draftTitle' {
  switch (kind) {
    case 'reply': return 'compose.replyTitle'
    case 'replyAll': return 'compose.replyAllTitle'
    case 'forward': return 'compose.forwardTitle'
    case 'draft': return 'compose.draftTitle'
    default: return 'compose.newTitle'
  }
}

/**
 * 渲染编辑器。
 * @param props - 打开方式、初始内容与关闭 / 发送 / 草稿回调。
 * @returns 编辑器元素。
 */
export function Composer({ kind, initial, onClose, onSent, onDraftSaved, onDraftDeleted }: ComposerProps) {
  const t = useTranslate()
  const locale = useUiLocale()
  const ids = useId()
  const initialLimitsRef = useRef<ReturnType<typeof checkInitialAttachments> | null>(null)
  if (initialLimitsRef.current === null) initialLimitsRef.current = checkInitialAttachments(initial.attachments)
  const initialLimits = initialLimitsRef.current
  const [to, setTo] = useState(initial.to)
  const [cc, setCc] = useState(initial.cc)
  const [bcc, setBcc] = useState(initial.bcc)
  const [subject, setSubject] = useState(initial.subject)
  const [text, setText] = useState(initial.text)
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(initialLimits.accepted)
  const [inReplyTo] = useState<string | null>(initial.inReplyTo)
  const [references] = useState<string[]>(initial.references)
  const [draftUid, setDraftUid] = useState<number | undefined>(initial.draftUid)
  const [draftFolder, setDraftFolder] = useState<string | undefined>(initial.draftFolder)
  const [showCcBcc, setShowCcBcc] = useState(initial.cc !== '' || initial.bcc !== '')
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState<'send' | 'draft' | 'delete' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attachmentError, setAttachmentError] = useState<string | null>(
    initialLimits.dropped > 0
      ? fill(t('compose.initialAttachmentsDropped'), { count: String(initialLimits.dropped) })
      : null,
  )
  const [toError, setToError] = useState<string | null>(null)
  const [ccError, setCcError] = useState<string | null>(null)
  const [bccError, setBccError] = useState<string | null>(null)
  const [pendingConfirm, setPendingConfirm] = useState<'close' | 'send-empty' | 'delete-draft' | null>(null)
  const [readingFiles, setReadingFiles] = useState(false)
  const toRef = useRef<HTMLInputElement | null>(null)
  const ccRef = useRef<HTMLInputElement | null>(null)
  const bccRef = useRef<HTMLInputElement | null>(null)
  const bodyRef = useRef<HTMLTextAreaElement | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)
  const sectionRef = useRef<HTMLElement | null>(null)
  const keepEditingRef = useRef<HTMLButtonElement | null>(null)
  const sendButtonRef = useRef<HTMLButtonElement | null>(null)
  const confirmReturnFocusRef = useRef<HTMLElement | null>(null)
  const restoreConfirmFocusRef = useRef(false)
  const prevConfirmRef = useRef<'close' | 'send-empty' | 'delete-draft' | null>(null)

  const replyLike = kind === 'reply' || kind === 'replyAll' || kind === 'forward'

  // 回复 / 转发时光标落在正文最前（引用之前）；其它情况聚焦收件人。
  useEffect(() => {
    if (replyLike && bodyRef.current !== null) {
      bodyRef.current.focus()
      bodyRef.current.setSelectionRange(0, 0)
      return
    }
    if (!replyLike && toRef.current !== null) toRef.current.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只在打开时定位一次焦点
  }, [])

  // 内联确认出现时聚焦「继续编辑」；仅显式取消关闭确认后才把焦点还给触发按钮（不可用时退回编辑器区域）。
  useEffect(() => {
    const previous = prevConfirmRef.current
    prevConfirmRef.current = pendingConfirm
    if (pendingConfirm !== null && previous !== pendingConfirm) {
      keepEditingRef.current?.focus()
      return
    }
    if (pendingConfirm === null && previous !== null) {
      const restoreFocus = restoreConfirmFocusRef.current
      restoreConfirmFocusRef.current = false
      const target = confirmReturnFocusRef.current
      confirmReturnFocusRef.current = null
      if (!restoreFocus) return
      if (target !== null && target.isConnected && !target.hasAttribute('disabled')) {
        target.focus()
      } else {
        sectionRef.current?.focus()
      }
    }
  }, [pendingConfirm])

  const form: ComposerForm = { to, cc, bcc, subject, text, attachments, inReplyTo, references, draftUid }
  const locked = busy !== null
  const actionsLocked = locked || readingFiles
  const ccBccHasValue = cc.trim() !== '' || bcc.trim() !== ''
  const canHideCcBcc = !showCcBcc || !ccBccHasValue
  const attachmentSizes = attachments.map(attachment => attachment.size)
  const totalAttachmentSize = attachmentSizes.reduce((sum, size) => sum + size, 0)
  const atAttachmentLimit = attachments.length >= MAX_ATTACHMENTS

  /** 打开内联确认条并记录关闭后是否允许归还焦点（默认不归还）。 */
  const openConfirm = (
    kind: 'close' | 'send-empty' | 'delete-draft',
    trigger: HTMLElement | null,
  ): void => {
    restoreConfirmFocusRef.current = false
    confirmReturnFocusRef.current = trigger
    setPendingConfirm(kind)
  }

  /** 清除内联确认条；只有显式继续编辑 / 取消才允许随后归还焦点。 */
  const dismissConfirm = (source: ConfirmDismissSource): void => {
    restoreConfirmFocusRef.current = shouldRestoreConfirmFocus(source)
    setPendingConfirm(null)
  }

  /** 修改任一字段：标脏、清掉旧错误。 */
  const touch = (): void => {
    setDirty(true)
    setError(null)
    setAttachmentError(null)
    setCcError(null)
    setBccError(null)
    dismissConfirm('touch')
  }

  /** 读取用户选中的本地文件；超限的跳过并给出提示。 */
  const handleFiles = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const input = event.currentTarget
    const files = Array.from(input.files ?? [])
    input.value = ''
    if (files.length === 0 || readingFiles) return
    setAttachmentError(null)
    setReadingFiles(true)
    const added: ComposerAttachment[] = []
    const sizes = [...attachmentSizes]
    let limitMessage: string | null = null
    try {
      for (const file of files) {
        const failure = checkAttachmentLimit(sizes, file.size)
        if (failure !== null) {
          if (failure.reason === 'count') {
            limitMessage = fill(t('compose.attachmentTooMany'), {
              name: file.name,
              count: String(failure.limit),
            })
            break
          }
          if (failure.reason === 'single') {
            limitMessage = fill(t('compose.attachmentTooLarge'), {
              name: file.name,
              limit: formatFileSize(failure.limit),
            })
            continue
          }
          limitMessage = fill(t('compose.attachmentTotalTooLarge'), {
            name: file.name,
            limit: formatFileSize(failure.limit),
          })
          continue
        }
        try {
          const dataBase64 = await readFileAsBase64(file)
          added.push({
            filename: file.name,
            contentType: file.type !== '' ? file.type : 'application/octet-stream',
            dataBase64,
            size: file.size,
          })
          sizes.push(file.size)
        } catch {
          limitMessage = fill(t('compose.attachmentReadFailed'), { name: file.name })
        }
      }
    } finally {
      setReadingFiles(false)
    }
    if (added.length > 0) {
      setAttachments(previous => [...previous, ...added])
      setDirty(true)
      dismissConfirm('attachments')
    }
    if (limitMessage !== null) setAttachmentError(limitMessage)
  }

  /** 移除一个附件。 */
  const removeAttachment = (index: number): void => {
    setAttachments(previous => previous.filter((_, position) => position !== index))
    setDirty(true)
    setAttachmentError(null)
  }

  /** 保存草稿；成功后把新 uid 记到本地并通知面板刷新。 */
  const doSaveDraft = async (): Promise<void> => {
    if (busy !== null || readingFiles) return
    dismissConfirm('save')
    setBusy('draft')
    setError(null)
    try {
      const result = await api.saveDraft(buildDraftInput(form))
      setDraftUid(result.uid)
      setDraftFolder(result.folder)
      setDirty(false)
      onDraftSaved(result)
    } catch (caught) {
      setError(errorText(caught, t, locale))
    } finally {
      setBusy(null)
    }
  }

  /** 真正发送（收件人已校验、空正文已确认）。 */
  const doSend = async (): Promise<void> => {
    if (busy !== null || readingFiles) return
    setBusy('send')
    setError(null)
    dismissConfirm('send')
    try {
      const result = await api.send(buildSendInput(form))
      onSent(result, draftUid !== undefined)
    } catch (caught) {
      setError(errorText(caught, t, locale))
    } finally {
      setBusy(null)
    }
  }

  /** 发送入口：先检查收件人，再对空正文做一次可继续的内联确认。 */
  const requestSend = (): void => {
    if (busy !== null || readingFiles) return
    const recipients = validateComposeRecipients(to, cc, bcc)
    setToError(recipients.toInvalid
      ? t('compose.toInvalid')
      : !recipients.hasRecipient ? t('compose.toRequired') : null)
    setCcError(recipients.ccInvalid ? t('compose.ccInvalid') : null)
    setBccError(recipients.bccInvalid ? t('compose.bccInvalid') : null)
    if (!recipients.valid) {
      if (recipients.toInvalid || !recipients.hasRecipient) toRef.current?.focus()
      else if (recipients.ccInvalid) ccRef.current?.focus()
      else if (recipients.bccInvalid) bccRef.current?.focus()
      return
    }
    if (text.trim() === '') {
      openConfirm('send-empty', sendButtonRef.current)
      return
    }
    void doSend()
  }

  /** 删除当前草稿：移入垃圾箱，成功后由面板关闭编辑器并刷新。 */
  const doDeleteDraft = async (): Promise<void> => {
    if (busy !== null || readingFiles || draftUid === undefined) return
    setBusy('delete')
    setError(null)
    dismissConfirm('delete')
    try {
      let folder = draftFolder
      if (folder === undefined || folder === '') {
        const folders = await api.fetchFolders()
        const drafts = folders.find(entry => entry.role === 'drafts')
        if (drafts === undefined) throw new Error(t('compose.draftFolderMissing'))
        folder = drafts.path
      }
      await api.updateMessage({ folder, uid: draftUid, action: 'delete' })
      onDraftDeleted()
    } catch (caught) {
      setError(errorText(caught, t, locale))
    } finally {
      setBusy(null)
    }
  }

  /** 关闭入口：有未保存改动时先给内联确认。 */
  const requestClose = (trigger?: HTMLElement | null): void => {
    if (actionsLocked) return
    if (dirty) {
      openConfirm('close', trigger ?? null)
      return
    }
    onClose()
  }

  const toId = `${ids}-to`
  const ccId = `${ids}-cc`
  const bccId = `${ids}-bcc`
  const subjectId = `${ids}-subject`
  const bodyId = `${ids}-body`

  return (
    <section className={css['composer']} aria-label={t(titleKey(kind))} tabIndex={-1} ref={sectionRef}>
      <div className={css['header']}>
        <h2 className={css['title']}>{t(titleKey(kind))}</h2>
        <Button
          variant="icon"
          size="small"
          aria-label={t('compose.close')}
          title={t('compose.close')}
          disabled={actionsLocked}
          onClick={(event) => { requestClose(event.currentTarget) }}
        >
          <Icon name="close" size={15} />
        </Button>
      </div>

      {/* 只由「发送」按钮显式触发发送；禁用表单的隐式提交，避免在收件人 / 主题框按 Enter 误发。 */}
      <form className={css['formWrap']} onSubmit={(event) => { event.preventDefault() }} noValidate>
        {error !== null || attachmentError !== null ? (
          <div className={css['banners']}>
            {error !== null ? <Banner severity="error">{error}</Banner> : null}
            {attachmentError !== null ? <Banner severity="error">{attachmentError}</Banner> : null}
          </div>
        ) : null}
        <div className={css['form']}>
          <Field
            label={t('compose.to')}
            htmlFor={toId}
            required
            error={toError}
            trailing={(
              <button
                type="button"
                className={css['ccToggle']}
                aria-expanded={showCcBcc}
                disabled={!canHideCcBcc}
                title={!canHideCcBcc ? t('compose.ccBccNotEmpty') : undefined}
                onClick={() => {
                  if (!canHideCcBcc) return
                  setShowCcBcc(open => !open)
                }}
              >
                {showCcBcc ? t('compose.hideCcBcc') : t('compose.showCcBcc')}
              </button>
            )}
          >
            <TextInput
              inputRef={toRef}
              id={toId}
              value={to}
              onChange={(event) => {
                setTo(event.currentTarget.value)
                setToError(null)
                touch()
              }}
              placeholder={t('compose.toPlaceholder')}
              autoComplete="off"
              disabled={locked}
              aria-invalid={toError !== null}
            />
          </Field>

          {showCcBcc ? (
            <>
              <Field label={t('compose.cc')} htmlFor={ccId} error={ccError}>
                <TextInput
                  inputRef={ccRef}
                  id={ccId}
                  value={cc}
                  onChange={(event) => {
                    setCc(event.currentTarget.value)
                    setCcError(null)
                    touch()
                  }}
                  placeholder={t('compose.toPlaceholder')}
                  autoComplete="off"
                  disabled={locked}
                  aria-invalid={ccError !== null}
                />
              </Field>
              <Field label={t('compose.bcc')} htmlFor={bccId} error={bccError}>
                <TextInput
                  inputRef={bccRef}
                  id={bccId}
                  value={bcc}
                  onChange={(event) => {
                    setBcc(event.currentTarget.value)
                    setBccError(null)
                    touch()
                  }}
                  placeholder={t('compose.toPlaceholder')}
                  autoComplete="off"
                  disabled={locked}
                  aria-invalid={bccError !== null}
                />
              </Field>
            </>
          ) : null}

          <Field label={t('compose.subject')} htmlFor={subjectId}>
            <TextInput
              id={subjectId}
              value={subject}
              onChange={(event) => {
                setSubject(event.currentTarget.value)
                touch()
              }}
              placeholder={t('compose.subjectPlaceholder')}
              autoComplete="off"
              disabled={locked}
            />
          </Field>

          <div className={css['bodyField']}>
            <div className={css['bodyLabelRow']}>
              <label className={css['label']} htmlFor={bodyId}>{t('compose.body')}</label>
            </div>
            {replyLike ? <p className={css['replyHint']}>{t('compose.replyHint')}</p> : null}
            <TextArea
              inputRef={bodyRef}
              id={bodyId}
              className={css['textarea']}
              value={text}
              onChange={(event) => {
                setText(event.currentTarget.value)
                touch()
              }}
              placeholder={t('compose.bodyPlaceholder')}
              disabled={locked}
            />
          </div>

          <div className={css['attachments']}>
            <div className={css['attachmentsHead']}>
              <span className={css['label']}>{t('compose.attachments')}</span>
              <Button
                size="small"
                variant="ghost"
                icon={<Icon name="paperclip" size={13} />}
                disabled={locked || atAttachmentLimit || readingFiles}
                onClick={() => { fileRef.current?.click() }}
              >
                {t('compose.addAttachment')}
              </Button>
              <input
                ref={fileRef}
                type="file"
                multiple
                className={css['fileInput']}
                onChange={(event) => { void handleFiles(event) }}
                disabled={locked || atAttachmentLimit || readingFiles}
                aria-hidden="true"
                tabIndex={-1}
              />
            </div>
            <p className={css['attachHint']}>
              {readingFiles
                ? t('compose.attachmentReading')
                : fill(t('compose.attachmentsLimit'), {
                  count: String(MAX_ATTACHMENTS),
                  single: formatFileSize(MAX_ATTACHMENT_BYTES),
                  total: formatFileSize(MAX_TOTAL_ATTACHMENT_BYTES),
                })}
            </p>
            {attachments.length > 0 ? (
              <>
                <ul className={css['attachList']}>
                  {attachments.map((attachment, index) => (
                    <li key={`${attachment.filename}-${index}`} className={css['attachItem']}>
                      <span className={css['attachIcon']} aria-hidden="true">
                        <Icon name="file" size={14} />
                      </span>
                      <span className={css['attachName']} title={attachment.filename}>{attachment.filename}</span>
                      <span className={css['attachSize']}>{formatFileSize(attachment.size)}</span>
                      <Button
                        variant="icon"
                        size="small"
                        disabled={actionsLocked}
                        aria-label={t('compose.removeAttachment')}
                        title={t('compose.removeAttachment')}
                        onClick={() => { removeAttachment(index) }}
                      >
                        <Icon name="close" size={12} />
                      </Button>
                    </li>
                  ))}
                </ul>
                <p className={css['attachSummary']}>
                  {fill(t('compose.attachmentsSummary'), {
                    count: String(attachments.length),
                    max: String(MAX_ATTACHMENTS),
                    size: formatFileSize(totalAttachmentSize),
                  })}
                </p>
              </>
            ) : null}
          </div>
        </div>

        {pendingConfirm === 'close' ? (
          <div className={css['confirm']} role="alert">
            <span className={css['confirmText']}>{t('compose.unsavedClose')}</span>
            <div className={css['confirmActions']}>
              <Button variant="ghost" buttonRef={keepEditingRef} disabled={locked} onClick={() => { dismissConfirm('keep-editing') }}>
                {t('compose.keepEditing')}
              </Button>
              <Button variant="danger" disabled={locked} onClick={onClose}>
                {t('compose.discard')}
              </Button>
            </div>
          </div>
        ) : null}

        {pendingConfirm === 'send-empty' ? (
          <div className={css['confirm']} role="alert">
            <span className={css['confirmText']}>{t('compose.emptyBodyConfirm')}</span>
            <div className={css['confirmActions']}>
              <Button variant="ghost" buttonRef={keepEditingRef} disabled={locked} onClick={() => { dismissConfirm('keep-editing') }}>
                {t('compose.keepEditing')}
              </Button>
              <Button variant="primary" loading={busy === 'send'} disabled={locked} onClick={() => { void doSend() }}>
                {t('compose.sendAnyway')}
              </Button>
            </div>
          </div>
        ) : null}

        {pendingConfirm === 'delete-draft' ? (
          <div className={css['confirm']} role="alert">
            <span className={css['confirmText']}>{t('compose.deleteDraftConfirm')}</span>
            <div className={css['confirmActions']}>
              <Button variant="ghost" buttonRef={keepEditingRef} disabled={locked} onClick={() => { dismissConfirm('keep-editing') }}>
                {t('compose.keepEditing')}
              </Button>
              <Button variant="danger" loading={busy === 'delete'} disabled={locked} onClick={() => { void doDeleteDraft() }}>
                {t('compose.deleteDraft')}
              </Button>
            </div>
          </div>
        ) : null}

        <div className={css['footer']}>
          <div className={css['footerLeft']}>
            <Button disabled={actionsLocked} onClick={(event) => { requestClose(event.currentTarget) }}>
              {t('compose.close')}
            </Button>
            {draftUid !== undefined ? (
              <Button
                variant="danger"
                disabled={actionsLocked}
                onClick={(event) => {
                  openConfirm('delete-draft', event.currentTarget)
                }}
              >
                {t('compose.deleteDraft')}
              </Button>
            ) : null}
          </div>
          <div className={css['footerRight']}>
            <Button
              loading={busy === 'draft'}
              disabled={actionsLocked}
              onClick={() => { void doSaveDraft() }}
            >
              {busy === 'draft' ? t('compose.savingDraft') : t('compose.saveDraft')}
            </Button>
            <Button
              type="button"
              variant="primary"
              loading={busy === 'send'}
              disabled={actionsLocked}
              onClick={requestSend}
              buttonRef={sendButtonRef}
            >
              {busy === 'send' ? t('compose.sending') : t('compose.send')}
            </Button>
          </div>
        </div>
      </form>
    </section>
  )
}
