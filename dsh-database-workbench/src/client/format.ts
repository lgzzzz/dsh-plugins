/** 浏览器半部的展示格式化工具。 */

/** 词条函数。 */
export type Translate = (key: string, params?: Record<string, string | number>) => string

/**
 * 主键标记的兼容集合：SQLite 驱动给 `PK`，MySQL 给 `PRI`，PostgreSQL 旧实现给 `P`。
 *
 * 服务端 describe 现在统一输出 `PK`（契约 C），但历史连接 / 缓存里的旧数据仍可能是
 * `PRI` / `P`，客户端必须按同一口径归一化，否则行编辑入口会整体消失（P1-9）。
 */
const PRIMARY_KEY_MARKERS = new Set(['PK', 'PRI', 'P'])

/** 列是否为主键（大小写不敏感，兼容旧口径）。 */
export function isPrimaryKeyColumn(column: { key?: string | null } | null | undefined): boolean {
  const key = column?.key
  return typeof key === 'string' && PRIMARY_KEY_MARKERS.has(key.trim().toUpperCase())
}

/** 从 describe 的列定义里取主键列名（保持列的原始顺序）。 */
export function primaryKeyColumnNames(
  columns: readonly { name: string; key?: string | null }[] | null | undefined,
): string[] {
  return (columns ?? []).filter(column => isPrimaryKeyColumn(column)).map(column => column.name)
}

/** 值是否为二进制预览对象。 */
export function isBinaryValue(value: unknown): value is { type: 'binary'; bytes: number; base64: string; truncated?: boolean } {
  return typeof value === 'object' && value !== null && (value as { type?: unknown }).type === 'binary'
}

/** 单元格展示文本。 */
export function formatValue(value: unknown, t: Translate, max = 240): string {
  if (value === null || value === undefined) return t('nullValue')
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}…` : value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (isBinaryValue(value)) {
    const preview = value.base64.slice(0, 48)
    return `0x${preview}${value.base64.length > 48 ? '…' : ''} (${value.bytes} B)`
  }
  try {
    const text = JSON.stringify(value)
    return text.length > max ? `${text.slice(0, max)}…` : text
  } catch {
    return String(value)
  }
}

/** 单元格原始文本（复制用）。 */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (isBinaryValue(value)) return value.base64
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/** 耗时。 */
export function formatDuration(ms: number, t: Translate): string {
  return t('duration', { ms: Math.max(0, Math.round(ms)) })
}

/** TTL 展示。 */
export function formatTtl(ttlMs: number, t: Translate): string {
  if (ttlMs < 0) return t('noExpiry')
  if (ttlMs < 1000) return `${ttlMs} ms`
  if (ttlMs < 60_000) return `${Math.round(ttlMs / 1000)} s`
  if (ttlMs < 3_600_000) return `${Math.round(ttlMs / 60_000)} min`
  return `${Math.round(ttlMs / 3_600_000)} h`
}

/** 触发浏览器下载。 */
export function downloadText(filename: string, text: string, mime: string): void {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** 复制文本到剪贴板；失败时抛出。 */
export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text)
}

/** 时间戳文件名。 */
export function timestampSuffix(date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** 读取本地文件文本。 */
export function readFileText(file: File, t?: Translate): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(reader.error ?? new Error(t?.('fileReadFailed') ?? 'Failed to read file'))
    reader.readAsText(file)
  })
}
