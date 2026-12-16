/**
 * IMAP 文件夹用途识别与排序。
 *
 * 用途优先取服务器给的 SPECIAL-USE（imapflow 已解析到 `specialUse` / `flags`），
 * 取不到时按常见的英文 / 中文文件夹名回退；界面固定按
 * 收件箱、草稿箱、已发送、已删除、垃圾邮件、归档、其它的顺序展示。
 */

import type { FolderInfo, FolderRole } from '../protocol.ts'

/** IMAP LIST 返回的文件夹条目里本插件用到的字段（与 imapflow 的 ListResponse 结构兼容）。 */
export interface MailboxEntry {
  path: string
  name?: string | undefined
  delimiter?: string | undefined
  specialUse?: string | undefined
  flags?: Iterable<string> | undefined
  status?: { messages?: number | undefined; unseen?: number | undefined } | undefined
}

/** 固定展示顺序。 */
export const FOLDER_ROLE_ORDER: readonly FolderRole[] = ['inbox', 'drafts', 'sent', 'trash', 'junk', 'archive', 'other']

const SPECIAL_USE_ROLES: Record<string, FolderRole> = {
  '\\inbox': 'inbox',
  '\\drafts': 'drafts',
  '\\sent': 'sent',
  '\\trash': 'trash',
  '\\junk': 'junk',
  '\\archive': 'archive',
}

const NAME_ROLES: ReadonlyArray<{ role: FolderRole; names: readonly string[] }> = [
  { role: 'inbox', names: ['inbox', '收件箱'] },
  {
    role: 'drafts',
    names: ['drafts', 'draft', '草稿', '草稿箱'],
  },
  {
    role: 'sent',
    names: ['sent', 'sent items', 'sent messages', 'sent mail', '已发送', '已发送邮件', '已发邮件'],
  },
  {
    role: 'trash',
    names: ['trash', 'deleted', 'deleted items', 'deleted messages', 'bin', '已删除', '已删除邮件', '废纸篓', '垃圾箱'],
  },
  {
    role: 'junk',
    names: ['junk', 'spam', 'junk e-mail', 'junk email', 'junk mail', 'bulk mail', '垃圾邮件', '广告邮件', '骚扰邮件'],
  },
  {
    role: 'archive',
    names: ['archive', 'archives', '归档', '归档邮件', '存档'],
  },
]

/** 文件夹展示名：优先用服务器给的 name，否则取路径最后一段。 */
export function folderDisplayName(entry: MailboxEntry): string {
  if (typeof entry.name === 'string' && entry.name.trim() !== '') return entry.name.trim()
  const delimiter = entry.delimiter || '/'
  const parts = entry.path.split(delimiter).filter(part => part !== '')
  return parts[parts.length - 1] ?? entry.path
}

function folderDelimiter(entry: MailboxEntry): string {
  return entry.delimiter && entry.delimiter.length > 0 ? entry.delimiter : '/'
}

function normalizeName(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** 是否为可选中（可打开、可承载邮件）的邮件箱；\Noselect / \NonExistent 不算。 */
export function isSelectableMailbox(entry: MailboxEntry): boolean {
  if (!entry || typeof entry.path !== 'string' || entry.path === '') return false
  if (!entry.flags) return true
  for (const rawFlag of entry.flags) {
    if (typeof rawFlag !== 'string') continue
    const flag = rawFlag.trim().toLowerCase()
    if (flag === '\\noselect' || flag === '\\nonexistent') return false
  }
  return true
}

/** 识别一个文件夹的用途。 */
export function detectFolderRole(entry: MailboxEntry): FolderRole {
  if (typeof entry.path === 'string' && entry.path.trim().toUpperCase() === 'INBOX') return 'inbox'
  if (typeof entry.specialUse === 'string' && entry.specialUse.trim() !== '') {
    const mapped = SPECIAL_USE_ROLES[entry.specialUse.trim().toLowerCase()]
    if (mapped) return mapped
  }
  if (entry.flags) {
    for (const rawFlag of entry.flags) {
      if (typeof rawFlag !== 'string') continue
      const mapped = SPECIAL_USE_ROLES[rawFlag.trim().toLowerCase()]
      if (mapped) return mapped
    }
  }
  const name = normalizeName(folderDisplayName(entry))
  for (const { role, names } of NAME_ROLES) {
    if (names.includes(name)) return role
  }
  // 「已发送（xxx）」这类带后缀的名称也按用途归位。
  if (/^已发送/.test(name)) return 'sent'
  if (/^草稿/.test(name)) return 'drafts'
  if (/^已删除/.test(name)) return 'trash'
  if (/^垃圾邮件/.test(name)) return 'junk'
  if (/^归档/.test(name)) return 'archive'
  return 'other'
}

/** 构造 FolderInfo；status 缺失时计数为 0。 */
export function toFolderInfo(entry: MailboxEntry, status?: { messages?: number; unseen?: number } | false): FolderInfo {
  const resolved = status === false || status === undefined ? entry.status : status
  const total = typeof resolved?.messages === 'number' && Number.isFinite(resolved.messages) ? Math.max(0, resolved.messages) : 0
  const unread = typeof resolved?.unseen === 'number' && Number.isFinite(resolved.unseen) ? Math.max(0, resolved.unseen) : 0
  return {
    path: entry.path,
    name: folderDisplayName(entry),
    role: detectFolderRole(entry),
    delimiter: folderDelimiter(entry),
    unread,
    total,
  }
}

/** 按固定用途顺序排序；同用途内按名称排序，最后按路径兜底保证稳定。 */
export function sortFolders(folders: readonly FolderInfo[]): FolderInfo[] {
  const roleIndex = new Map<FolderRole, number>(FOLDER_ROLE_ORDER.map((role, index) => [role, index]))
  return [...folders].sort((a, b) => {
    const ra = roleIndex.get(a.role) ?? FOLDER_ROLE_ORDER.length
    const rb = roleIndex.get(b.role) ?? FOLDER_ROLE_ORDER.length
    if (ra !== rb) return ra - rb
    const byName = a.name.localeCompare(b.name, 'zh-CN')
    if (byName !== 0) return byName
    return a.path.localeCompare(b.path)
  })
}

/** 在 LIST 结果里找一个用途对应的文件夹路径；不存在返回 null。 */
export function pickFolderPath(entries: readonly MailboxEntry[], role: FolderRole): string | null {
  const matched: FolderInfo[] = []
  for (const entry of entries) {
    if (!isSelectableMailbox(entry)) continue
    const info = toFolderInfo(entry)
    if (info.role === role) matched.push(info)
  }
  if (matched.length === 0) return null
  matched.sort((a, b) => {
    const byName = a.name.localeCompare(b.name, 'zh-CN')
    if (byName !== 0) return byName
    return a.path.localeCompare(b.path)
  })
  return matched[0]?.path ?? null
}
