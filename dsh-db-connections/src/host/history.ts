/**
 * 查询历史：`history.json`，上限 {@link LIMITS.historyLimit} 条，最新的在前。
 *
 * 历史只记录「谁在哪个库执行了什么」，不记录密码：写入前把 SQL / Redis 命令里的
 * 敏感字面量（`AUTH <pass>`、`IDENTIFIED BY '<pass>'`、`SET PASSWORD…`、
 * `requirepass <pass>` 等）替换成 `***`，SQL 文本再截断到
 * {@link LIMITS.historyTextChars} 字符。
 *
 * 写盘按 {@link HISTORY_WRITE_DEBOUNCE_MS} 去抖批量：`add()` 只更新内存快照并安排
 * 一次合并写盘，避免每次查询都整份重写；`flush()` 强制落盘，`clear()` 立即落盘。
 * 写入失败只告警，不影响查询结果。
 */

import { randomBytes } from 'node:crypto'
import type { HistoryEntry } from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import { HISTORY_WRITE_DEBOUNCE_MS } from './limits.ts'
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
  /** 追加一条历史；只更新内存并安排合并写盘。 */
  add(entry: HistoryEntry): Promise<void>
  /** 清空历史（可限定连接）；立即落盘。 */
  clear(connectionId?: string): Promise<void>
  /** 只清某个连接的历史（删除连接时调用）；立即落盘。 */
  clearConnection(connectionId: string): Promise<void>
  /** 立即写出尚未落盘的历史（插件禁用 / 测试用）。 */
  flush(): Promise<void>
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

/**
 * 通用词法分隔：一个或多个空白、块注释 `/*...*\/` 或行注释（`--...` / MySQL `#...`）。
 * 注释可以出现在 token 之间（`IDENTIFIED /*c*\/ BY`），所有关键字之间都用它匹配。
 *
 * `#` 只在 MySQL 里是注释（SQLite / PostgreSQL 中是运算符）；`redactHistoryText`
 * 没有方言参数，这里按「宽松匹配、宁可多脱敏」处理：`#` 到行尾一律视作分隔。
 */
const SEP = String.raw`(?:\s|/\*[\s\S]*?\*/|--[^\r\n]*(?:\r\n|\r|\n|$)|#[^\r\n]*(?:\r\n|\r|\n|$))+`

/**
 * 带引号的敏感值：支持 PostgreSQL 的 `E'...'` / `U&'...'` 前缀、
 * 单双引号、SQL 的 `''` / `""` 双写与反斜杠转义。
 */
const STRING_VALUE = String.raw`(?:(?:[Ee](?=['"])|[Uu]&)?(?:'(?:''|\\.|[^'\\])*'|"(?:""|\\.|[^"\\])*"))`

/** 裸 token：排除空白与注释起始，`*` / `/` 只在不是注释开头时作为普通字符。 */
const TOKEN = String.raw`(?:[^\s/*]|\*(?!/)|\/(?!\*))+`

/** 敏感值：带引号字面量或裸 token。 */
const VALUE = `(?:${STRING_VALUE}|${TOKEN})`

/** 用户名引用：`u` / `'u'@'h'` / `"user name"@'h'`。 */
const USER_REF = `(?:${STRING_VALUE}|${TOKEN})(?:@(?:${STRING_VALUE}|${TOKEN}))?`

/** 一条脱敏规则。 */
interface RedactionRule {
  pattern: RegExp
  replacement: string
}

/** SQL 里的敏感字面量；规则集中在本表，调用方只调用 {@link redactHistoryText}。 */
const SQL_REDACTIONS: readonly RedactionRule[] = Object.freeze([
  {
    // GRANT ... IDENTIFIED [WITH plugin] BY PASSWORD 'hash'：先吃掉整个 PASSWORD 子句。
    pattern: new RegExp(
      String.raw`(\bIDENTIFIED${SEP}(?:(?:WITH|USING)${SEP}${TOKEN}${SEP})?BY${SEP}PASSWORD${SEP})${VALUE}`,
      'gi',
    ),
    replacement: `$1'***'`,
  },
  {
    // MySQL 8：IDENTIFIED WITH <plugin> AS '<hash>'。
    pattern: new RegExp(
      String.raw`(\bIDENTIFIED${SEP}(?:WITH|USING)${SEP}${TOKEN}${SEP}AS${SEP})${VALUE}`,
      'gi',
    ),
    replacement: `$1'***'`,
  },
  {
    // CREATE / ALTER USER ... IDENTIFIED [WITH plugin] BY '<pass>'（含注释分隔）。
    pattern: new RegExp(
      String.raw`(\bIDENTIFIED${SEP}(?:(?:WITH|USING)${SEP}${TOKEN}${SEP})?BY${SEP})(?!PASSWORD\b)${VALUE}`,
      'gi',
    ),
    replacement: `$1'***'`,
  },
  {
    // MySQL PASSWORD('<pass>') / PASSWORD(E'<pass>') / PASSWORD(plain)。
    pattern: new RegExp(
      String.raw`(\bPASSWORD(?:${SEP})?\((?:${SEP})?)${VALUE}(?=(?:${SEP})?\))`,
      'gi',
    ),
    replacement: `$1'***'`,
  },
  {
    // SET PASSWORD [FOR user] = '<pass>'。
    pattern: new RegExp(
      String.raw`(\bPASSWORD(?:${SEP}FOR${SEP}${USER_REF})?(?:${SEP})?=(?:${SEP})?)${VALUE}`,
      'gi',
    ),
    replacement: `$1'***'`,
  },
  {
    // ALTER ROLE / ALTER USER ... PASSWORD '<pass>' / E'<pass>'。
    pattern: new RegExp(String.raw`(\bPASSWORD${SEP})(?!\()${STRING_VALUE}`, 'gi'),
    replacement: `$1'***'`,
  },
])

/** Redis 命令里的敏感参数。 */
const REDIS_REDACTIONS: readonly RedactionRule[] = Object.freeze([
  {
    // AUTH <password> / AUTH <username> <password>（含 HELLO 3 AUTH ...、注释分隔）。
    pattern: new RegExp(String.raw`(\bAUTH${SEP})${VALUE}(?:${SEP}${VALUE})?`, 'gi'),
    replacement: '$1***',
  },
  {
    // CONFIG SET requirepass / masterauth，以及 SENTINEL 的 auth-pass。
    pattern: new RegExp(String.raw`(\b(?:requirepass|masterauth|auth-pass)${SEP})${VALUE}`, 'gi'),
    replacement: '$1***',
  },
])

/** ACL SETUSER 命令行；密码参数在后续参数里单独处理。 */
const ACL_SETUSER_PATTERN = new RegExp(
  String.raw`(\bACL${SEP}SETUSER${SEP}(?:${STRING_VALUE}|${TOKEN}))([^\r\n]*)`,
  'gi',
)

/** ACL SETUSER 的密码参数：`>newpass` / `#hash`，可带引号（含转义）。 */
const ACL_PASSWORD_PATTERN = /(\s)(?:"[>#](?:[^"\\]|\\.)*"|'[>#](?:[^'\\]|\\.)*'|[>#][^\s]+)/g

/**
 * 对写入历史的 SQL / Redis 命令做敏感字面量脱敏。
 * 只遮蔽凭据，不改动其余语句；规则可重复应用（幂等）。
 */
export function redactHistoryText(text: string, kind: HistoryEntry['kind'] = 'sql'): string {
  const rules = kind === 'redis-command' ? REDIS_REDACTIONS : SQL_REDACTIONS
  let redacted = text
  for (const rule of rules) redacted = redacted.replace(rule.pattern, rule.replacement)
  // ACL SETUSER 的密码是散落在参数里的 `>newpass` / `#hash`，按参数位置单独遮蔽。
  if (kind === 'redis-command') {
    redacted = redacted.replace(
      ACL_SETUSER_PATTERN,
      (_match: string, prefix: string, rest: string) => `${prefix}${rest.replace(ACL_PASSWORD_PATTERN, '$1***')}`,
    )
  }
  return redacted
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
    const kind: HistoryEntry['kind'] = entry.kind === 'mongo' || entry.kind === 'redis-command' ? entry.kind : 'sql'
    entries.push({
      id: entry.id,
      connectionId: entry.connectionId,
      connectionName: typeof entry.connectionName === 'string' ? entry.connectionName : '',
      ...(typeof entry.database === 'string' && entry.database !== '' ? { database: entry.database } : {}),
      ...(typeof entry.schema === 'string' && entry.schema !== '' ? { schema: entry.schema } : {}),
      kind,
      // 旧版本可能把明文密码写进了历史：读回时先脱敏，下一次写盘就会覆盖掉明文。
      text: redactHistoryText(entry.text, kind).slice(0, LIMITS.historyTextChars),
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
  const now = typeof options.now === 'function' ? options.now : () => new Date()
  let current: HistoryState = emptyHistory(now())
  let loading: Promise<void> | undefined
  let dirty = false
  let timer: NodeJS.Timeout | undefined
  let writeChain: Promise<void> = Promise.resolve()

  /** 立即落盘；并发调用排在同一条写链上。 */
  const flush = (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    writeChain = writeChain.then(writePending, writePending)
    return writeChain
  }

  /** 安排一次去抖写盘；已有计时器时不重复安排。 */
  const schedule = (): void => {
    dirty = true
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, HISTORY_WRITE_DEBOUNCE_MS)
    timer.unref?.()
  }

  /** 把当前内存快照写进 store；写盘期间新增的条目留给下一次 flush。 */
  const writePending = async (): Promise<void> => {
    if (!dirty) return
    dirty = false
    const entries = current.entries.map(entry => ({ ...entry }))
    try {
      const next = await store.update(state => ({
        version: STATE_VERSION,
        updatedAt: state.updatedAt,
        entries,
      }))
      // 不要用旧 entries 覆盖写盘期间新增的条目，只同步元数据。
      current = { ...current, updatedAt: next.updatedAt }
    } catch (error) {
      dirty = true
      report('查询历史写入失败', error)
    }
  }

  const clearHistory = async (connectionId?: string): Promise<void> => {
    const entries = connectionId === undefined
      ? []
      : current.entries.filter(entry => entry.connectionId !== connectionId)
    if (entries.length === current.entries.length) return
    current = { ...current, entries }
    dirty = true
    await flush()
  }

  return {
    load(): Promise<void> {
      loading ??= (async () => {
        current = await store.load()
        // 旧版本可能把明文凭据写进了 history.json：读回时已脱敏，安排一次写盘把文件也洗掉。
        if (current.entries.length > 0) schedule()
      })()
      return loading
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
        text: redactHistoryText(entry.text, entry.kind).slice(0, LIMITS.historyTextChars),
      }
      current = {
        ...current,
        entries: [normalized, ...current.entries].slice(0, LIMITS.historyLimit),
      }
      schedule()
    },

    clear(connectionId?: string): Promise<void> {
      return clearHistory(connectionId)
    },

    clearConnection(connectionId: string): Promise<void> {
      return clearHistory(connectionId)
    },

    flush,

    size(): number {
      return current.entries.length
    },
  }
}
