/**
 * 邮箱面板的会话级内存缓存。
 *
 * 面板重新进入时组件会重新挂载，模块内存里的快照让界面同步还原上次加载的账户、
 * 文件夹、列表与正在阅读的邮件，随后在后台刷新。缓存只存在于当前页面内存中，
 * 按邮箱地址隔离，不写入任何持久化存储（刷新页面即失效），避免邮件内容落盘。
 */

import type {
  AccountSummary,
  FolderInfo,
  MessageDetail,
  MessageListResult,
} from '../protocol.ts'

/** 当前显示的页面。 */
export type MailScreen = 'mailbox' | 'settings' | 'onboarding'

/** 邮件 / 通讯录视图。 */
export type MailPanelView = 'mail' | 'contacts'

/** 列表查询参数；变更时会重新取当前文件夹的一页。 */
export interface MailListParams {
  folder: string | null
  offset: number
  query: string
  unreadOnly: boolean
}

/** 重新进入邮箱时可同步还原的界面快照。 */
export interface MailCacheSnapshot {
  account: AccountSummary
  panelView: MailPanelView
  folders: FolderInfo[] | null
  listParams: MailListParams
  list: MessageListResult | null
  searchInput: string
  selectedUid: number | null
  detail: MessageDetail | null
}

/** 按归一化邮箱地址索引的会话缓存。 */
const snapshots = new Map<string, MailCacheSnapshot>()

/** 最近一次写入的地址键；面板重新挂载时按它找到要还原的账户。 */
let activeKey: string | null = null

/**
 * 归一化缓存键：邮箱地址去首尾空白并转小写。
 * @param address - 邮箱地址。
 * @returns 缓存键。
 */
export function mailCacheKey(address: string): string {
  return address.trim().toLowerCase()
}

/**
 * 保存（覆盖）某个邮箱账户的界面快照。未配置的账户不缓存，并清除该地址的旧快照。
 * @param snapshot - 当前界面快照；快照对象视为只读，调用方不要原地修改。
 */
export function saveMailCache(snapshot: MailCacheSnapshot): void {
  const key = mailCacheKey(snapshot.account.address)
  if (key === '') return
  if (!snapshot.account.configured) {
    snapshots.delete(key)
    if (activeKey === key) activeKey = null
    return
  }
  snapshots.set(key, snapshot)
  activeKey = key
}

/**
 * 读取指定邮箱账户的快照。
 * @param address - 邮箱地址。
 * @returns 该账户的快照；没有缓存时为 null。
 */
export function readMailCache(address: string): MailCacheSnapshot | null {
  return snapshots.get(mailCacheKey(address)) ?? null
}

/**
 * 读取最近一次保存的快照，供面板重新挂载时同步还原。
 * @returns 最近保存的快照；没有缓存时为 null。
 */
export function readActiveMailCache(): MailCacheSnapshot | null {
  if (activeKey === null) return null
  return snapshots.get(activeKey) ?? null
}

/**
 * 清除缓存；省略地址时清空全部账户。
 * @param address - 只清除这个邮箱地址；省略则清空全部。
 */
export function clearMailCache(address?: string): void {
  if (address === undefined) {
    snapshots.clear()
    activeKey = null
    return
  }
  const key = mailCacheKey(address)
  snapshots.delete(key)
  if (activeKey === key) activeKey = null
}
