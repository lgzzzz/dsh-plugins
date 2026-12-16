/**
 * 中栏邮件列表：搜索、未读筛选、刷新、分页与空态 / 错误态。
 */

import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { DEFAULT_PAGE_SIZE } from '../protocol.ts'
import type { FolderInfo, MessageListResult, MessageSummary } from '../protocol.ts'
import { formatDate, formatFullDate, folderLabel, pageRange, senderDisplay } from './format.ts'
import { isListSelectKey, moveListOption } from './list-nav.ts'
import { fill } from './locale.ts'
import { useTranslate, useUiLocale } from './locale-context.tsx'
import { Banner, Button, EmptyState, ErrorState, Icon, Loading } from './ui.tsx'
import css from './Panel.module.css'

/** {@link MessageList} 的入参。 */
export interface MessageListProps {
  folder: FolderInfo | null
  result: MessageListResult | null
  loading: boolean
  error: string | null
  searchInput: string
  /** 已应用的搜索词（区别于输入框里的草稿）。 */
  appliedQuery: string
  unreadOnly: boolean
  selectedUid: number | null
  onSearchInput: (value: string) => void
  onSearch: () => void
  onClearSearch: () => void
  onToggleUnread: () => void
  onRefresh: () => void
  onPrev: () => void
  onNext: () => void
  onRetry: () => void
  onSelect: (message: MessageSummary) => void
}

/**
 * 渲染邮件列表。
 * @param props - 当前文件夹、分页结果与回调。
 * @returns 列表元素。
 */
export function MessageList(props: MessageListProps) {
  const t = useTranslate()
  const locale = useUiLocale()
  const {
    folder, result, loading, error, searchInput, appliedQuery, unreadOnly,
    selectedUid, onSearchInput, onSearch, onClearSearch, onToggleUnread,
    onRefresh, onPrev, onNext, onRetry, onSelect,
  } = props

  const title = folder === null ? t('panel') : folderLabel(folder, t)
  const pageLimit = result !== null && result.limit > 0 ? result.limit : DEFAULT_PAGE_SIZE
  const hasPrev = result !== null && result.offset > 0
  const hasNext = result !== null && result.offset + pageLimit < result.matched
  const range = result === null ? null : pageRange(result.offset, result.messages.length)
  const messages = result?.messages ?? []

  // roving tabindex：选中项优先，否则记住上次键盘/焦点位置；列表变化时把索引钳制在范围内。
  const [activeIndex, setActiveIndex] = useState(0)
  const rowRefs = useRef<Array<HTMLButtonElement | null>>([])
  useEffect(() => {
    const current = result?.messages ?? []
    const selectedIndex = current.findIndex(message => message.uid === selectedUid)
    setActiveIndex(previous => {
      if (selectedIndex >= 0) return selectedIndex
      return Math.min(Math.max(0, previous), Math.max(0, current.length - 1))
    })
  }, [selectedUid, result])
  const activeOptionIndex = messages.length === 0
    ? 0
    : Math.min(Math.max(0, activeIndex), messages.length - 1)

  const focusOption = (index: number): void => {
    if (messages.length === 0) return
    const next = Math.min(Math.max(0, index), messages.length - 1)
    setActiveIndex(next)
    rowRefs.current[next]?.focus()
  }

  const handleOptionKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
    message: MessageSummary,
  ): void => {
    if (isListSelectKey(event.key)) {
      event.preventDefault()
      setActiveIndex(index)
      onSelect(message)
      return
    }
    const next = moveListOption(event.key, index, messages.length)
    if (next === null) return
    event.preventDefault()
    focusOption(next)
  }

  /** 无结果时按「搜索 / 未读筛选 / 空文件夹 / 其它」给出具体说明。 */
  const emptyTitle = (): string => {
    if (appliedQuery !== '') return fill(t('list.emptySearch'), { query: appliedQuery })
    if (unreadOnly) return t('list.emptyUnread')
    if (result !== null && result.total === 0) return t('list.emptyFolder')
    return t('list.emptyFiltered')
  }

  return (
    <section className={css['listPane']} aria-label={title}>
      <div className={css['listHeader']}>
        <h2 className={css['listTitle']} title={folder?.path ?? title}>{title}</h2>
      </div>

      <div className={css['listToolbar']}>
        <form
          className={css['searchForm']}
          role="search"
          onSubmit={(event) => {
            event.preventDefault()
            onSearch()
          }}
        >
          <span className={css['searchIcon']} aria-hidden="true">
            <Icon name="search" size={13} />
          </span>
          <input
            className={css['searchInput']}
            type="search"
            value={searchInput}
            onChange={(event) => { onSearchInput(event.currentTarget.value) }}
            placeholder={t('list.searchPlaceholder')}
            aria-label={t('list.searchLabel')}
          />
          {searchInput !== '' ? (
            <Button
              variant="icon"
              size="small"
              aria-label={t('list.searchClear')}
              title={t('list.searchClear')}
              onClick={onClearSearch}
            >
              <Icon name="close" size={12} />
            </Button>
          ) : null}
        </form>
        <div className={css['filterRow']}>
          <button
            type="button"
            className={css['toggle']}
            aria-pressed={unreadOnly}
            onClick={onToggleUnread}
          >
            <Icon name="mailClosed" size={12} />
            <span>{t('list.unreadOnly')}</span>
          </button>
          <span className={css['spacer']} />
          {loading && result !== null ? (
            <span className={css['refreshStatus']} role="status" aria-live="polite">
              {t('list.refreshing')}
            </span>
          ) : null}
          <Button
            variant="icon"
            size="small"
            aria-label={t('list.refresh')}
            title={t('list.refresh')}
            loading={loading}
            onClick={onRefresh}
          >
            <Icon name="refresh" size={13} />
          </Button>
        </div>
      </div>

      <div className={css['listBody']}>
        {error !== null && result !== null ? (
          <div className={css['listBanner']}>
            <Banner severity="error">
              {error}{' '}
              <Button size="small" variant="ghost" onClick={onRetry}>{t('common.retry')}</Button>
            </Banner>
          </div>
        ) : null}

        {error !== null && result === null ? (
          <ErrorState title={t('list.error')} message={error} onRetry={onRetry} />
        ) : null}

        {error === null && result === null && (loading || folder !== null) ? (
          <Loading label={t('list.loading')} />
        ) : null}

        {error === null && result === null && !loading && folder === null ? (
          <EmptyState icon="folder" title={t('folder.empty')} />
        ) : null}

        {error === null && result !== null && result.messages.length === 0 ? (
          <EmptyState icon="mail" title={emptyTitle()} />
        ) : null}

        {result !== null && result.messages.length > 0 ? (
          <div className={css['rows']} role="listbox" aria-label={title} aria-orientation="vertical">
            {result.messages.map((message, index) => {
              const dateLabel = formatDate(message.date, locale)
              const fullDate = formatFullDate(message.date, locale)
              const subject = message.subject.trim() === '' ? t('list.noSubject') : message.subject.trim()
              const sender = senderDisplay(message.from, t('list.noSender'))
              const selected = selectedUid === message.uid
              return (
                <button
                  key={message.uid}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  tabIndex={index === activeOptionIndex ? 0 : -1}
                  className={css['row']}
                  data-selected={selected}
                  data-unread={!message.seen}
                  title={fullDate === '' ? subject : `${subject}\n${fullDate}`}
                  ref={(element) => { rowRefs.current[index] = element }}
                  onFocus={() => { setActiveIndex(index) }}
                  onKeyDown={(event) => { handleOptionKeyDown(event, index, message) }}
                  onClick={() => {
                    setActiveIndex(index)
                    onSelect(message)
                  }}
                >
                  <span className={css['rowTop']}>
                    <span
                      className={css['unreadDot']}
                      data-visible={!message.seen}
                      role={message.seen ? undefined : 'img'}
                      aria-label={message.seen ? undefined : t('list.unreadDot')}
                      aria-hidden={message.seen ? true : undefined}
                    />
                    <span className={css['rowSender']}>{sender}</span>
                    <span className={css['rowIcons']}>
                      {message.flagged ? (
                        <Icon name="star" size={12} filled className={css['starIcon']} title={t('list.starred')} />
                      ) : null}
                      {message.hasAttachments ? (
                        <Icon name="paperclip" size={12} title={t('list.hasAttachments')} />
                      ) : null}
                    </span>
                    <time className={css['rowDate']} dateTime={message.date ?? undefined}>{dateLabel}</time>
                  </span>
                  <span className={css['rowSubject']}>{subject}</span>
                </button>
              )
            })}
          </div>
        ) : null}
      </div>

      {result !== null && range !== null && (result.messages.length > 0 || result.offset > 0) ? (
        <div className={css['pager']}>
          <span className={css['pagerRange']}>
            {result.messages.length > 0
              ? fill(t('list.range'), {
                start: String(range.start),
                end: String(range.end),
                total: String(result.matched),
              })
              : t('list.emptyPage')}
          </span>
          <span className={css['pagerButtons']}>
            <Button
              size="small"
              variant="ghost"
              icon={<Icon name="chevronLeft" size={12} />}
              disabled={!hasPrev}
              onClick={onPrev}
            >
              {t('list.prev')}
            </Button>
            <Button
              size="small"
              variant="ghost"
              disabled={!hasNext}
              onClick={onNext}
            >
              {t('list.next')}
              <Icon name="chevronRight" size={12} />
            </Button>
          </span>
        </div>
      ) : null}
    </section>
  )
}
