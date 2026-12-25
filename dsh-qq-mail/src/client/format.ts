/**
 * 纯展示格式：地址、日期、大小、分页范围与文件夹名。
 *
 * 不依赖 React 或 DOM，浏览器半部与纯函数测试共用；所有面向用户的固定文案由调用方
 * 传入翻译函数 `t`，这里不硬编码中文。
 */

import { DEFAULT_PAGE_SIZE } from '../protocol.ts'
import type { EmailAddress, FolderInfo, FolderRole } from '../protocol.ts'
import type { LocaleKey, Translate } from './locale.ts'

/** 界面当前语言；未列出的语言按英文处理。 */
export type UiLocale = 'zh' | 'en'

/** 文件夹固定用途的展示顺序。 */
export const ROLE_ORDER: readonly FolderRole[] = ['inbox', 'drafts', 'sent', 'trash', 'junk', 'archive', 'other']

/**
 * 按固定用途顺序排列文件夹；同一用途内按名称排序，保持原相对顺序。
 * @param folders - 接口返回的文件夹。
 * @returns 新数组，不修改入参。
 */
export function sortFolders(folders: readonly FolderInfo[]): FolderInfo[] {
  const rank = (role: FolderRole): number => {
    const index = ROLE_ORDER.indexOf(role)
    return index === -1 ? ROLE_ORDER.length : index
  }
  return folders
    .map((folder, index) => ({ folder, index }))
    .sort((left, right) => {
      const roleDiff = rank(left.folder.role) - rank(right.folder.role)
      if (roleDiff !== 0) return roleDiff
      const nameDiff = left.folder.name.localeCompare(right.folder.name)
      return nameDiff !== 0 ? nameDiff : left.index - right.index
    })
    .map(entry => entry.folder)
}

/**
 * 把一条地址拆成展示名与邮箱地址。
 * @param address - 解析后的地址对象。
 * @returns 展示名（可能为空）与地址（可能为空）。
 */
export function addressParts(address: EmailAddress | undefined): { name: string; address: string } {
  return {
    name: address?.name.trim() ?? '',
    address: address?.address.trim() ?? '',
  }
}

/**
 * 完整地址展示（详情里的发件人 / 收件人列表）。
 * @param address - 地址对象。
 * @returns 有名字时 `Name <address>`，否则只有地址；全空时返回空串。
 */
export function formatAddressFull(address: EmailAddress): string {
  const parts = addressParts(address)
  if (parts.name !== '' && parts.address !== '') return `${parts.name} <${parts.address}>`
  return parts.name !== '' ? parts.name : parts.address
}

/**
 * 把地址列表拼成一行；空列表返回调用方给的占位文案。
 * @param list - 地址列表。
 * @param fallback - 空列表时的文案。
 * @returns 逗号分隔的地址串。
 */
export function formatAddressList(list: readonly EmailAddress[], fallback: string): string {
  const parts = list.map(formatAddressFull).filter(part => part !== '')
  return parts.length === 0 ? fallback : parts.join(', ')
}

/**
 * 列表里的发件人展示：优先展示名，没有名字时退回地址。
 * @param from - 发件人地址列表。
 * @param fallback - 没有任何地址时的文案。
 * @returns 展示文本。
 */
export function senderDisplay(from: readonly EmailAddress[], fallback: string): string {
  const first = from[0]
  if (first === undefined) return fallback
  const { name, address } = addressParts(first)
  return name !== '' ? name : address !== '' ? address : fallback
}

/**
 * 头像里的首字母：展示名或地址的第一个字符。
 * @param address - 发件人地址。
 * @returns 单个大写字符；没有地址时为 `?`。
 */
export function initialsOf(email: EmailAddress | undefined): string {
  const parts = addressParts(email)
  const source = parts.name !== '' ? parts.name : parts.address
  return source === '' ? '?' : source.slice(0, 1).toUpperCase()
}

/** 把 ISO 时间解析成 Date；无效或为空时返回 null。 */
function parseIso(iso: string | null): Date | null {
  if (iso === null || iso === '') return null
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? null : date
}

/**
 * 列表日期：今天显示时间、今年显示月日、更早显示年月日。
 * @param iso - ISO 8601 时间；取不到时为 null。
 * @param locale - 当前界面语言。
 * @param now - 参照时间（测试可注入）。
 * @returns 可展示的日期文本；无效时间返回空串。
 */
export function formatDate(iso: string | null, locale: UiLocale, now: Date = new Date()): string {
  const date = parseIso(iso)
  if (date === null) return ''
  const tag = locale === 'zh' ? 'zh-CN' : 'en-US'
  try {
    const sameDay = date.getFullYear() === now.getFullYear()
      && date.getMonth() === now.getMonth()
      && date.getDate() === now.getDate()
    if (sameDay) {
      return new Intl.DateTimeFormat(tag, { hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
    }
    if (date.getFullYear() === now.getFullYear()) {
      return new Intl.DateTimeFormat(tag, { month: 'short', day: 'numeric' }).format(date)
    }
    return new Intl.DateTimeFormat(tag, { year: 'numeric', month: 'short', day: 'numeric' }).format(date)
  } catch {
    return date.toISOString().slice(0, 10)
  }
}

/**
 * 完整时间（阅读窗格与悬停提示）。
 * @param iso - ISO 8601 时间；取不到时为 null。
 * @param locale - 当前界面语言。
 * @returns 年月日与时分秒；无效时间返回空串。
 */
export function formatFullDate(iso: string | null, locale: UiLocale): string {
  const date = parseIso(iso)
  if (date === null) return ''
  try {
    return new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en-US', {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(date)
  } catch {
    return date.toISOString()
  }
}

/**
 * 附件大小：B / KB / MB，保留一位小数（末尾 `.0` 省略）。
 * @param bytes - 字节数；负数或非有限值按 0 处理。
 * @returns 例如 `1.5 KB`、`20 MB`。
 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${trimFixed(kb < 10 ? kb.toFixed(1) : String(Math.round(kb)))} KB`
  const mb = kb / 1024
  return `${trimFixed(mb < 10 ? mb.toFixed(1) : String(Math.round(mb)))} MB`
}

/** 去掉 `1.0` 这样的尾零。 */
function trimFixed(value: string): string {
  return value.replace(/\.0$/, '')
}

/**
 * 当前页的范围（用于分页说明）。
 * @param offset - 本页起点（0 起）。
 * @param count - 本页条数。
 * @returns 1 起的闭区间；空页时 start 与 end 都为 0。
 */
export function pageRange(offset: number, count: number): { start: number; end: number } {
  if (count <= 0) return { start: 0, end: 0 }
  const start = Math.max(0, offset) + 1
  return { start, end: start + count - 1 }
}

/**
 * 把越界的页 offset 钳制到最后一页。
 *
 * 发送、删除草稿或筛选后总数可能变小，继续按旧 offset 请求会拿到空页；调用方在拿到空页
 * 结果时用本函数把 offset 收回到最后一页再重新请求。
 * @param offset - 请求使用的 offset。
 * @param matched - 服务端返回的匹配总数。
 * @param limit - 服务端返回的页大小。
 * @returns 不超过最后一页的 offset；无匹配时为 0。
 */
export function clampPageOffset(offset: number, matched: number, limit: number): number {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : DEFAULT_PAGE_SIZE
  if (!Number.isFinite(matched) || matched <= 0) return 0
  const lastOffset = Math.floor((Math.floor(matched) - 1) / safeLimit) * safeLimit
  const current = Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0
  return current > lastOffset ? lastOffset : current
}

/**
 * 文件夹的界面展示名：固定用途取本地化名称，其余文件夹用 IMAP 名称。
 * @param folder - 文件夹的 role 与 name。
 * @param t - 翻译函数。
 * @returns 展示名。
 */
export function folderLabel(folder: Pick<FolderInfo, 'role' | 'name'>, t: Translate): string {
  if (folder.role === 'other') return folder.name
  return t(`folder.${folder.role}` as LocaleKey)
}

/**
 * 本地校验邮箱地址的基本形状。
 * @param value - 用户输入的地址。
 * @returns 看起来像邮箱地址时为 true。
 */
export function isEmailAddress(value: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())
}
