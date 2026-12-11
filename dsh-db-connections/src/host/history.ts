/**
 * 查询历史：`history.json`，上限 {@link LIMITS.historyLimit} 条，最新的在前。
 *
 * 历史只记录「谁在哪个库执行了什么」，不记录密码；SQL 文本截断到
 * {@link LIMITS.historyTextChars} 字符。写入失败只告警，不影响查询结果。
 */

import { randomBytes } from 'node:crypto'
import type { HistoryEntry } from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import { STATE_VERSION, createJsonStore, type JsonStore, type StoredDocument } from './store.ts'

/** 历史文件信封。 */
export interface HistoryState extends StoredDocument {
  entries: HistoryEntry[]
}

/** 历史服务。 */
export interface HistoryStore {
  /** 读回磁盘历史；必须在使用前调用一次。 */
  load(): Promise<void>
  /** 列出历史（最新在前）。 */
  list(options?: { connectionId?: string; limit?: number }): HistoryEntry[]
  /** 追加一条历史；内部裁剪到上限并串行写盘。 */
  add(entry: HistoryEntry): Promise<void>
  /** 清空历史（可限定连接）。 */
  clear(connectionId?: string): Promise<void>
  /** 当前条数。 */
  size(): number
}

/** 生成历史条目 id。 */
export function createHistoryId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  let id = 'q_'
  for (const byte of randomBytes(10)) id += alphabet[byte % alphabet.length]
  return id
}

/** 空历史。 */
function emptyHistory(now: Date): HistoryState {
  return { version: STATE_VERSION, updatedAt: now.toISOString(), entries: [] }
}

/** 校验并规范化历史信封；单条脏记录被丢弃而不是让整份历史失效。 */
function sanitizeHistory(value: unknown): HistoryState {
  const source = value as Partial<HistoryState>
  if (!Array.isArray(source.entries)) throw new Error('历史文件缺少 entries 数组')
  const entries: HistoryEntry[] = []
  for (const raw of source.entries) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const entry = raw as Partial<HistoryEntry>
    if (typeof entry.id !== 'string' || entry.id === '') continue
    if (typeof entry.connectionId !== 'string') continue
    if (typeof entry.text !== 'string') continue
    entries.push({
      id: entry.id,
      connectionId: entry.connectionId,
      connectionName: typeof entry.connectionName === 'string' ? entry.connectionName : '',
      ...(typeof entry.database === 'string' && entry.database !== '' ? { database: entry.database } : {}),
      ...(typeof entry.schema === 'string' && entry.schema !== '' ? { schema: entry.schema } : {}),
      kind: entry.kind === 'mongo' || entry.kind === 'redis-command' ? entry.kind : 'sql',
      text: entry.text.slice(0, LIMITS.historyTextChars),
      startedAt: typeof entry.startedAt === 'string' ? entry.startedAt : new Date(0).toISOString(),
      durationMs: typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) ? entry.durationMs : 0,
      rowCount: typeof entry.rowCount === 'number' && Number.isFinite(entry.rowCount) ? entry.rowCount : 0,
      ok: entry.ok === true,
      ...(typeof entry.errorCode === 'string' && entry.errorCode !== '' ? { errorCode: entry.errorCode } : {}),
    })
    if (entries.length >= LIMITS.historyLimit) break
  }
  return {
    version: STATE_VERSION,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : new Date(0).toISOString(),
    entries,
  }
}

/** 创建历史服务。 */
export function createHistoryStore(options: {
  file: string
  onError?: (message: string, error?: unknown) => void
  now?: () => Date
}): HistoryStore {
  const store: JsonStore<HistoryState> = createJsonStore<HistoryState>({
    file: options.file,
    version: STATE_VERSION,
    empty: emptyHistory,
    sanitize: sanitizeHistory,
    ...(options.onError === undefined ? {} : { onError: options.onError }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  const report = typeof options.onError === 'function' ? options.onError : () => {}
  let current: HistoryState = emptyHistory(new Date())
  let loaded = false

  const sync = (next: HistoryState): void => {
    current = next
  }

  return {
    async load(): Promise<void> {
      if (loaded) return
      loaded = true
      sync(await store.load())
    },

    list(listOptions = {}): HistoryEntry[] {
      const limit = Math.max(1, Math.min(listOptions.limit ?? 50, LIMITS.historyLimit))
      return current.entries
        .filter(entry => listOptions.connectionId === undefined || entry.connectionId === listOptions.connectionId)
        .slice(0, limit)
        .map(entry => ({ ...entry }))
    },

    async add(entry: HistoryEntry): Promise<void> {
      const normalized: HistoryEntry = {
        ...entry,
        text: entry.text.slice(0, LIMITS.historyTextChars),
      }
      try {
        sync(await store.update(state => ({
          version: STATE_VERSION,
          updatedAt: state.updatedAt,
          entries: [normalized, ...state.entries].slice(0, LIMITS.historyLimit),
        })))
      } catch (error) {
        report('查询历史写入失败', error)
      }
    },

    async clear(connectionId?: string): Promise<void> {
      try {
        sync(await store.update(state => ({
          version: STATE_VERSION,
          updatedAt: state.updatedAt,
          entries: connectionId === undefined
            ? []
            : state.entries.filter(entry => entry.connectionId !== connectionId),
        })))
      } catch (error) {
        report('查询历史清空失败', error)
      }
    },

    size(): number {
      return current.entries.length
    },
  }
}
