/**
 * 全局新邮件通知器：挂在 `shell.overlay`，不受邮箱面板是否打开影响。
 *
 * 始终建立一条同源 SSE 订阅（邮箱面板未打开时也让宿主 watcher 保持活动），只在
 * `reason === 'new'` 的事件上显示通知卡片；首次连接 / 重连的 `snapshot` 快照与重连
 * null 信号不提示。通知持续显示直到用户打开邮箱或手动关闭；新的新邮件事件会更新
 * 数量。卡片显示在窗口顶部居中。浏览器已授权系统通知时同步发一条系统通知，
 * 不主动请求权限。
 */

import { useEffect, useReducer, useRef } from 'react'
import type { ReactNode } from 'react'
import { useTranslate } from './locale-context.tsx'
import { subscribeMailEvents } from './mail-events.ts'
import {
  INITIAL_NOTIFIER_STATE,
  deliverSystemNotification,
  notifierReducer,
  notificationBody,
} from './notifier-state.ts'
import { Button, Icon } from './ui.tsx'
import css from './MailNotifier.module.css'

/** {@link MailNotifier} 的入参。 */
export interface MailNotifierProps {
  /** 打开邮箱面板（由插件入口调用 layout.selectPanel('email')）。 */
  onOpenMailbox: () => void
}

/**
 * 渲染全局新邮件通知卡片。
 * @param props - 打开邮箱面板的动作。
 * @returns 有通知时的卡片；否则为 null。
 */
export function MailNotifier({ onOpenMailbox }: MailNotifierProps): ReactNode {
  const t = useTranslate()
  const tRef = useRef(t)
  tRef.current = t
  const [state, dispatch] = useReducer(notifierReducer, INITIAL_NOTIFIER_STATE)
  const notice = state.notice

  // 全局订阅只建立一次；locale / 回调变化不会重建连接。
  useEffect(() => {
    const close = subscribeMailEvents((event) => {
      if (event !== null && event.reason === 'new') {
        const currentT = tRef.current
        const body = notificationBody(event.count, currentT)
        deliverSystemNotification(currentT('notify.title'), body)
      }
      dispatch({ type: 'inbox', event })
    })
    return () => { close() }
  }, [])

  if (notice === null) return null

  const dismiss = (): void => {
    dispatch({ type: 'dismiss' })
  }
  const openMailbox = (): void => {
    dispatch({ type: 'open' })
    onOpenMailbox()
  }
  const body = notificationBody(notice.count, t)

  return (
    <div className={css['notifier']} role="status" aria-live="polite" aria-atomic="true">
      <span className={css['icon']} aria-hidden="true">
        <Icon name="mail" size={17} />
      </span>
      <div className={css['content']}>
        <p className={css['title']}>{t('notify.title')}</p>
        <p className={css['body']}>{body}</p>
      </div>
      <div className={css['actions']}>
        <Button size="small" variant="primary" onClick={openMailbox}>
          {t('notify.openMailbox')}
        </Button>
        <Button
          size="small"
          variant="icon"
          aria-label={t('notify.close')}
          title={t('notify.close')}
          onClick={dismiss}
        >
          <Icon name="close" size={13} />
        </Button>
      </div>
    </div>
  )
}
