/**
 * 右栏阅读窗格：邮件头、HTML 隔离渲染（sandbox iframe + CSP）、纯文本切换、
 * 外部图片默认显示 / 可手动阻止、附件下载与回复 / 星标 / 已读 / 删除操作。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type { AttachmentMeta, MessageDetail, ReplyMode } from '../protocol.ts'
import { addressParts, formatAddressList, formatFileSize, formatFullDate, initialsOf } from './format.ts'
import { buildHtmlDocument, hasExternalImages } from './html-doc.ts'
import { fill } from './locale.ts'
import { useTranslate, useUiLocale } from './locale-context.tsx'
import { Banner, Button, EmptyState, ErrorState, Icon, Loading } from './ui.tsx'
import css from './Reader.module.css'

/** 阅读窗格的更新动作。 */
export type ReaderUpdateAction = 'markRead' | 'markUnread' | 'flag' | 'unflag' | 'delete'

/** {@link MessageReader} 的入参。 */
export interface MessageReaderProps {
  detail: MessageDetail | null
  loading: boolean
  loadingLabel: string
  error: string | null
  /** 正在进行的动作（reply / replyAll / forward / markRead / …）；没有时为 null。 */
  busy: string | null
  /** 正在下载的附件 index；没有时为 null。 */
  downloadingIndex: number | null
  /** 删除是否会绕过垃圾箱（当前在垃圾箱里，或账户根本没有垃圾箱文件夹）。 */
  permanentDelete: boolean
  onReply: (mode: ReplyMode) => void
  onUpdate: (action: ReaderUpdateAction) => void
  onDownload: (attachment: AttachmentMeta) => void
  onRetry: () => void
  onDismissError: () => void
}

/** 详情里的标签 / 值行。 */
function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className={css['detailRow']}>
      <span className={css['detailLabel']}>{label}</span>
      <span className={css['detailValue']}>{value}</span>
    </div>
  )
}

/**
 * 渲染阅读窗格。
 * @param props - 当前邮件、加载 / 错误状态与操作回调。
 * @returns 阅读窗格元素。
 */
export function MessageReader(props: MessageReaderProps) {
  const t = useTranslate()
  const locale = useUiLocale()
  const {
    detail, loading, loadingLabel, error, busy, downloadingIndex, permanentDelete,
    onReply, onUpdate, onDownload, onRetry, onDismissError,
  } = props

  const html = detail !== null && detail.html !== null && detail.html.trim() !== '' ? detail.html : null
  const [mode, setMode] = useState<'html' | 'text'>('html')
  // 外部图片默认显示；切换邮件时组件按 key 重挂载，恢复默认允许。
  const [allowImages, setAllowImages] = useState(true)
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const deleteButtonRef = useRef<HTMLButtonElement | null>(null)
  const cancelDeleteRef = useRef<HTMLButtonElement | null>(null)
  const prevConfirmRef = useRef(confirmDelete)
  const restoreFocusOnCancelRef = useRef(false)

  useEffect(() => {
    const wasConfirming = prevConfirmRef.current
    prevConfirmRef.current = confirmDelete
    if (confirmDelete && !wasConfirming) {
      cancelDeleteRef.current?.focus()
      return
    }
    if (!confirmDelete && wasConfirming && restoreFocusOnCancelRef.current) {
      restoreFocusOnCancelRef.current = false
      deleteButtonRef.current?.focus()
    }
  }, [confirmDelete])

  const external = html !== null && hasExternalImages(html)
  const document = useMemo(
    () => (html === null ? '' : buildHtmlDocument(html, { allowExternalImages: allowImages })),
    [html, allowImages],
  )

  if (loading) {
    return (
      <section className={css['reader']}>
        <Loading label={loadingLabel} />
      </section>
    )
  }

  if (detail === null) {
    return (
      <section className={css['reader']}>
        {error === null
          ? <EmptyState icon="mail" title={t('reader.emptyTitle')} hint={t('reader.emptyHint')} />
          : <ErrorState title={t('reader.error')} message={error} onRetry={onRetry} />}
      </section>
    )
  }

  const fromParts = addressParts(detail.from[0])
  const fromName = fromParts.name !== '' ? fromParts.name : fromParts.address !== '' ? fromParts.address : t('list.noSender')
  const fullDate = formatFullDate(detail.date, locale)
  const subject = detail.subject.trim() === '' ? t('reader.noSubject') : detail.subject.trim()
  const markAction: ReaderUpdateAction = detail.seen ? 'markUnread' : 'markRead'
  const markLabel = detail.seen ? t('reader.action.markUnread') : t('reader.action.markRead')
  const flagAction: ReaderUpdateAction = detail.flagged ? 'unflag' : 'flag'
  const flagLabel = detail.flagged ? t('reader.action.unflag') : t('reader.action.flag')
  const attachments = detail.attachments.filter(attachment => !attachment.inline)
  const busyNow = busy !== null
  const response = (detail.replyTo ?? [])
  const showPlain = html === null || mode === 'text'

  return (
    <section className={css['reader']} aria-label={subject}>
      <div className={css['actions']}>
        <Button
          variant="ghost"
          size="small"
          icon={<Icon name="reply" size={14} />}
          loading={busy === 'reply'}
          disabled={busyNow}
          onClick={() => { onReply('reply') }}
        >
          {t('reader.action.reply')}
        </Button>
        <Button
          variant="ghost"
          size="small"
          icon={<Icon name="replyAll" size={14} />}
          loading={busy === 'replyAll'}
          disabled={busyNow}
          onClick={() => { onReply('replyAll') }}
        >
          {t('reader.action.replyAll')}
        </Button>
        <Button
          variant="ghost"
          size="small"
          icon={<Icon name="forward" size={14} />}
          loading={busy === 'forward'}
          disabled={busyNow}
          onClick={() => { onReply('forward') }}
        >
          {t('reader.action.forward')}
        </Button>

        <span className={css['actionSpacer']} />

        <Button
          variant="ghost"
          size="small"
          icon={<Icon name={detail.seen ? 'mailClosed' : 'mailOpen'} size={14} />}
          loading={busy === markAction}
          disabled={busyNow}
          onClick={() => { onUpdate(markAction) }}
        >
          {markLabel}
        </Button>
        <Button
          variant="ghost"
          size="small"
          icon={<Icon name="star" size={14} filled={detail.flagged} />}
          loading={busy === flagAction}
          disabled={busyNow}
          onClick={() => { onUpdate(flagAction) }}
        >
          {flagLabel}
        </Button>
        <Button
          variant="ghost"
          size="small"
          className={css['dangerAction']}
          buttonRef={deleteButtonRef}
          icon={<Icon name="trash" size={14} />}
          loading={busy === 'delete'}
          disabled={busyNow}
          onClick={() => {
            if (permanentDelete) setConfirmDelete(true)
            else onUpdate('delete')
          }}
        >
          {permanentDelete ? t('reader.action.deleteForever') : t('reader.action.delete')}
        </Button>
      </div>

      {confirmDelete ? (
        <div className={css['deleteConfirm']} role="alert">
          <span className={css['deleteConfirmText']}>{t('reader.deleteForeverConfirm')}</span>
          <div className={css['deleteConfirmActions']}>
            <Button
              buttonRef={cancelDeleteRef}
              size="small"
              variant="ghost"
              disabled={busyNow}
              onClick={() => {
                restoreFocusOnCancelRef.current = true
                setConfirmDelete(false)
              }}
            >
              {t('common.cancel')}
            </Button>
            <Button
              size="small"
              variant="danger"
              loading={busy === 'delete'}
              disabled={busyNow}
              onClick={() => {
                setConfirmDelete(false)
                onUpdate('delete')
              }}
            >
              {t('reader.action.deleteForever')}
            </Button>
          </div>
        </div>
      ) : null}

      <div className={css['content']}>
        {error !== null ? (
          <Banner severity="error" onDismiss={onDismissError}>{error}</Banner>
        ) : null}

        <h2 className={css['subject']}>{subject}</h2>

        <div className={css['meta']}>
          <div className={css['metaTop']}>
            <span className={css['avatar']} aria-hidden="true">{initialsOf(detail.from[0])}</span>
            <div className={css['senderBlock']}>
              <span className={css['senderName']}>{fromName}</span>
              {fromParts.name !== '' && fromParts.address !== '' ? (
                <span className={css['senderAddress']}>{`<${fromParts.address}>`}</span>
              ) : null}
            </div>
            {fullDate !== '' ? <time className={css['date']} dateTime={detail.date ?? undefined}>{fullDate}</time> : null}
          </div>
          <div className={css['summaryRow']}>
            <span className={css['summaryText']}>
              {fill(t('reader.toSummary'), { names: formatAddressList(detail.to, t('reader.noRecipients')) })}
            </span>
            <button
              type="button"
              className={css['detailsToggle']}
              aria-expanded={detailsOpen}
              onClick={() => { setDetailsOpen(open => !open) }}
            >
              {detailsOpen ? t('common.hideDetails') : t('reader.showDetails')}
              <Icon name={detailsOpen ? 'chevronUp' : 'chevronDown'} size={12} />
            </button>
          </div>
          {detailsOpen ? (
            <div className={css['details']}>
              <DetailRow label={t('reader.from')} value={formatAddressList(detail.from, t('list.noSender'))} />
              <DetailRow label={t('reader.to')} value={formatAddressList(detail.to, t('reader.noRecipients'))} />
              {detail.cc.length > 0 ? <DetailRow label={t('reader.cc')} value={formatAddressList(detail.cc, '')} /> : null}
              {detail.bcc.length > 0 ? <DetailRow label={t('reader.bcc')} value={formatAddressList(detail.bcc, '')} /> : null}
              {response.length > 0 ? <DetailRow label={t('reader.replyTo')} value={formatAddressList(response, '')} /> : null}
              <DetailRow label={t('reader.date')} value={fullDate === '' ? detail.date ?? '—' : fullDate} />
            </div>
          ) : null}
        </div>

        {html !== null ? (
          <div className={css['bodyBar']}>
            <div className={css['modes']} role="group" aria-label={t('reader.bodyMode')}>
              <button
                type="button"
                className={css['mode']}
                aria-pressed={mode === 'html'}
                onClick={() => { setMode('html') }}
              >
                {t('reader.modeHtml')}
              </button>
              <button
                type="button"
                className={css['mode']}
                aria-pressed={mode === 'text'}
                onClick={() => { setMode('text') }}
              >
                {t('reader.modeText')}
              </button>
            </div>
          </div>
        ) : null}

        {html !== null && external && !showPlain ? (
          <div
            className={css['externalBar']}
            data-allowed={allowImages}
            role="status"
            aria-live="polite"
          >
            <span className={css['externalText']}>
              {allowImages ? t('reader.externalAllowed') : t('reader.externalBlocked')}
            </span>
            {allowImages ? (
              <Button size="small" variant="ghost" onClick={() => { setAllowImages(false) }}>
                {t('reader.blockExternalImages')}
              </Button>
            ) : (
              <Button
                size="small"
                icon={<Icon name="image" size={13} />}
                onClick={() => { setAllowImages(true) }}
              >
                {t('reader.showExternalImages')}
              </Button>
            )}
          </div>
        ) : null}

        {showPlain ? (
          html === null && detail.text.trim() === '' ? (
            <div className={css['emptyInline']}>{t('reader.noBody')}</div>
          ) : (
            <pre className={css['plainBody']}>{detail.text !== '' ? detail.text : t('reader.noText')}</pre>
          )
        ) : (
          <iframe
            className={css['frame']}
            title={t('reader.bodyFrameTitle')}
            sandbox="allow-popups allow-popups-to-escape-sandbox"
            referrerPolicy="no-referrer"
            srcDoc={document}
          />
        )}

        {attachments.length > 0 ? (
          <section className={css['attachments']}>
            <h3 className={css['attachmentsTitle']}>
              {fill(t('reader.attachments'), { count: String(attachments.length) })}
            </h3>
            <ul className={css['attachmentList']}>
              {attachments.map(attachment => (
                <li key={attachment.index} className={css['attachment']}>
                  <span className={css['attachmentIcon']}>
                    <Icon name="file" size={15} />
                  </span>
                  <span className={css['attachmentName']} title={attachment.filename}>
                    {attachment.filename !== '' ? attachment.filename : t('reader.unnamedAttachment')}
                  </span>
                  <span className={css['attachmentSize']}>{formatFileSize(attachment.size)}</span>
                  <Button
                    size="small"
                    icon={<Icon name="download" size={12} />}
                    loading={downloadingIndex === attachment.index}
                    disabled={downloadingIndex !== null}
                    onClick={() => { onDownload(attachment) }}
                  >
                    {t('reader.action.download')}
                  </Button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </section>
  )
}
