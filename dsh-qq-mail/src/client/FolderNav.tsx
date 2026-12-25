/**
 * 面板内的文件夹导航：按用途固定顺序展示文件夹、未读数与总数。
 *
 * 宽度由 Panel 的网格决定；窄屏下横向滚动。
 */

import type { FolderInfo, FolderRole } from '../protocol.ts'
import { folderLabel } from './format.ts'
import { fill } from './locale.ts'
import { useTranslate } from './locale-context.tsx'
import { Button, Icon, Loading } from './ui.tsx'
import type { IconName } from './ui.tsx'
import css from './Panel.module.css'

/** 固定用途对应的图标。 */
const ROLE_ICON: Record<FolderRole, IconName> = {
  inbox: 'inbox',
  drafts: 'drafts',
  sent: 'sent',
  trash: 'trash',
  junk: 'junk',
  archive: 'archive',
  other: 'folder',
}

/** {@link FolderNav} 的入参。 */
export interface FolderNavProps {
  folders: FolderInfo[] | null
  loading: boolean
  error: string | null
  activePath: string | null
  onSelect: (path: string) => void
  onRefresh: () => void
  onRetry: () => void
}

/**
 * 渲染文件夹导航。
 * @param props - 文件夹、加载状态与选择回调。
 * @returns 导航元素。
 */
export function FolderNav({ folders, loading, error, activePath, onSelect, onRefresh, onRetry }: FolderNavProps) {
  const t = useTranslate()
  const firstLoad = folders === null
  return (
    <nav className={css['nav']} aria-label={t('folder.navLabel')}>
      <div className={css['navHeader']}>
        <span>{t('folder.title')}</span>
        <Button
          variant="icon"
          size="small"
          aria-label={t('folder.refresh')}
          title={t('folder.refresh')}
          loading={loading}
          onClick={onRefresh}
        >
          <Icon name="refresh" size={13} />
        </Button>
      </div>
      <div className={css['navList']}>
        {firstLoad && loading ? <Loading label={t('folder.loading')} /> : null}
        {firstLoad && !loading && error !== null ? (
          <div className={css['navState']} role="alert">
            <span>{t('folder.error')}</span>
            <span>{error}</span>
            <Button size="small" onClick={onRetry}>{t('common.retry')}</Button>
          </div>
        ) : null}
        {!firstLoad && error !== null ? (
          <div className={css['navState']} role="alert">
            <span>{error}</span>
            <Button size="small" onClick={onRetry}>{t('common.retry')}</Button>
          </div>
        ) : null}
        {folders !== null && folders.length === 0 ? (
          <div className={css['navState']}>{t('folder.empty')}</div>
        ) : null}
        {folders?.map(folder => {
          const active = folder.path === activePath
          return (
            <button
              key={folder.path}
              type="button"
              className={css['folder']}
              data-active={active}
              title={folder.path}
              aria-current={active ? 'page' : undefined}
              onClick={() => onSelect(folder.path)}
            >
              <span className={css['folderIcon']}>
                <Icon name={ROLE_ICON[folder.role]} size={15} />
              </span>
              <span className={css['folderName']}>{folderLabel(folder, t)}</span>
              {folder.unread > 0 ? (
                <span
                  className={css['unreadBadge']}
                  title={fill(t('folder.unreadCount'), { count: String(folder.unread) })}
                >
                  {folder.unread > 99 ? '99+' : folder.unread}
                </span>
              ) : null}
              <span className={css['folderTotal']}>{folder.total}</span>
            </button>
          )
        })}
      </div>
    </nav>
  )
}
