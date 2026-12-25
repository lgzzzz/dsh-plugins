/**
 * 查询历史：`history.json`，上限 {@link LIMITS.historyLimit} 条，最新的在前。
 *
 * 历史只记录「谁在哪个库执行了什么」，不记录密码：写入前把 SQL / Redis / Mongo
 * 命令里的敏感字面量替换成 `***`，包括：
 *   - SQL 关键字形态（`AUTH <pass>`、`IDENTIFIED BY '<pass>'`、`SET PASSWORD…`、
 *     `requirepass <pass>` 等）；
 *   - Mongo JSON / shell 键值形态（`"pwd": "…"`、`{ password: '…' }`、`changeUserPassword("u","p")`）；
 *   - 连接串 userinfo（`mysql://user:pass@host`、`mongodb+srv://…`）。
 *
 * SQL 文本再截断到 {@link LIMITS.historyTextChars} 字符；被截断时末尾追加
 * {@link HISTORY_TRUNCATION_MARKER} 并给条目带上 `truncated: true`（P2-33/E-9：
 * 界面与客户端可以据此提示「这不是原文，不要直接执行」）。
 *
 * 写盘按 {@link HISTORY_WRITE_DEBOUNCE_MS} 去抖批量：`add()` 只更新内存快照并安排
 * 一次合并写盘，避免每次查询都整份重写；`flush()` 强制落盘，`clear()` 立即落盘。
 * 写入失败会带退避重试（E-11：原来只置 dirty 不重排，要等下一次 add 才可能写出）；
 * 进程退出时由 {@link flushSync} 同步落盘兜底（宿主 `ctx.effect` 的清理函数不 await
 * `flush()` 时，最后一批历史也不会丢）。
 */

import { randomBytes } from 'node:crypto'
import type { HistoryEntry } from '../protocol.ts'
import { LIMITS } from '../protocol.ts'
import { DbError } from './errors.ts'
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
  /** 列出历史（最新在前）；条目带 `truncated` 标记时表示文本已被截断。 */
  list(options?: { connectionId?: string; limit?: number }): HistoryEntry[]
  /** 追加一条历史；只更新内存并安排合并写盘。 */
  add(entry: HistoryEntry): Promise<void>
  /** 清空历史（可限定连接）；立即落盘。 */
  clear(connectionId?: string): Promise<void>
  /** 只清某个连接的历史（删除连接时调用）；立即落盘。 */
  clearConnection(connectionId: string): Promise<void>
  /** 立即写出尚未落盘的历史（插件禁用 / 测试用）。 */
  flush(): Promise<void>
  /**
   * 同步写出尚未落盘的历史：只给进程 exit 钩子兜底用。
   * 与 `flush()` 的区别是「不等 promise」——宿主清理函数不 await 时仍能落盘。
   */
  flushSync(): void
  /** 注销退出钩子并清掉待写计时器（测试 / 热重载用；不落盘）。 */
  dispose(): void
  /** 当前条数。 */
  size(): number
}

/** 截断标记：只追加在文本末尾，作为「不是原文」的显式证据。 */
export const HISTORY_TRUNCATION_MARKER = '\n…[截断]'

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

/**
 * 与 kind 无关的凭据规则（E-8）：连接串 userinfo 与 JSON / shell 的密码键。
 * 放在 kind 规则之前执行，SQL、Mongo、Redis 文本都会过一遍。
 */
const COMMON_REDACTIONS: readonly RedactionRule[] = Object.freeze([
  {
    // scheme://user:pass@host —— mysql://、postgres://、mongodb+srv://、redis:// 都覆盖。
    // 只遮蔽密码段，保留用户名与主机，便于事后辨认是哪条连接。
    pattern: /\b([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^\s/@:]*):([^\s/@]*)@/g,
    replacement: '$1$2:***@',
  },
  {
    // 双引号 JSON：`"pwd": "hunter2"` / `"password":"…"`（键名保留，只换值）。
    pattern: /(\b(?:password|passwd|pwd|pass|secret|token|authtoken|privatekey)\b["']?\s*:\s*)"(?:\\.|[^"\\])*"/gi,
    replacement: '$1"***"',
  },
  {
    // 单引号 / Mongo shell：`{ password: 'hunter2' }`、`'passwd': '…'`。
    pattern: /(\b(?:password|passwd|pwd|pass|secret|token|authtoken|privatekey)\b["']?\s*:\s*)'(?:\\.|[^'\\])*'/gi,
    replacement: "$1'***'",
  },
  {
    // Mongo shell 函数：db.changeUserPassword("app", "hunter2") 的第二个参数。
    pattern: /(\.changeUserPassword\(\s*)((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))(\s*,\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g,
    replacement: '$1$2$3"***"',
  },
  {
    // Mongo 旧式认证：db.auth("user", "pass") 的第二个参数。
    pattern: /(\.auth\(\s*)((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'))(\s*,\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g,
    replacement: '$1$2$3"***"',
  },
  {
    // 裸值形态：注释 / DSN 里的 `password=hunter2`、`/* password: hunter2 *\/`。
    // 引号值由上面两条规则处理（这里用负向前瞻跳过已经写成 '***' / "***" 的值，保持幂等）。
    pattern: /(\b(?:password|passwd|pwd|pass|secret|token)\b["']?\s*[=:]\s*)(?!['"*])([^\s,;)&"']+)/gi,
    replacement: '$1***',
  },
])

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
 * 对写入历史的 SQL / Redis / Mongo 文本做敏感字面量脱敏。
 * 只遮蔽凭据，不改动其余语句；规则可重复应用（幂等）。
 */
export function redactHistoryText(text: string, kind: HistoryEntry['kind'] = 'sql'): string {
  let redacted = text
  // 先跑与 kind 无关的通用规则（连接串 / JSON 键），再跑方言规则。
  for (const rule of COMMON_REDACTIONS) redacted = redacted.replace(rule.pattern, rule.replacement)
  const rules = kind === 'redis-command' ? REDIS_REDACTIONS : SQL_REDACTIONS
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

/**
 * 截断历史文本：超限时保留前 `limit - 标记长度` 个字符并追加显式标记。
 * 返回 `truncated` 供条目字段与界面徽标使用（P2-33 / E-9）。
 */
export function truncateHistoryText(text: string): { text: string; truncated: boolean } {
  const limit = LIMITS.historyTextChars
  if (text.length <= limit) return { text, truncated: false }
  const keep = Math.max(0, limit - HISTORY_TRUNCATION_MARKER.length)
  return { text: `${text.slice(0, keep)}${HISTORY_TRUNCATION_MARKER}`, truncated: true }
}

/** 空历史。 */
function emptyHistory(now: Date): HistoryState {
  return { version: STATE_VERSION, updatedAt: now.toISOString(), entries: [] }
}

/**
 * 合并两份历史条目：按 id 去重（本实例的新条目优先），按 `startedAt` 倒序截到上限。
 * 用于跨实例写冲突后「以磁盘为准但不丢自己刚写的条目」。
 */
function mergeEntries(own: readonly HistoryEntry[], disk: readonly HistoryEntry[]): HistoryEntry[] {
  const seen = new Set<string>()
  const merged: HistoryEntry[] = []
  for (const entry of [...own, ...disk]) {
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    merged.push(entry)
  }
  merged.sort((left, right) => {
    if (left.startedAt === right.startedAt) return 0
    return left.startedAt < right.startedAt ? 1 : -1
  })
  return merged.slice(0, LIMITS.historyLimit)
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
    // 旧版本可能把明文密码写进了历史：读回时先脱敏，下一次写盘就会覆盖掉明文。
    const cut = truncateHistoryText(redactHistoryText(entry.text, kind))
    // 旧版本「只 slice 不加标记」的历史：长度正好等于上限时无法区分是否截断，
    // 按截断标记为 true 保守处理（宁可多提示一次，也不要让用户误以为是完整脚本）。
    const truncated = entry.truncated === true || cut.truncated || entry.text.length >= LIMITS.historyTextChars
    entries.push({
      id: entry.id,
      connectionId: entry.connectionId,
      connectionName: typeof entry.connectionName === 'string' ? entry.connectionName : '',
      ...(typeof entry.database === 'string' && entry.database !== '' ? { database: entry.database } : {}),
      ...(typeof entry.schema === 'string' && entry.schema !== '' ? { schema: entry.schema } : {}),
      kind,
      text: cut.text,
      startedAt: typeof entry.startedAt === 'string' ? entry.startedAt : new Date(0).toISOString(),
      durationMs: typeof entry.durationMs === 'number' && Number.isFinite(entry.durationMs) ? entry.durationMs : 0,
      rowCount: typeof entry.rowCount === 'number' && Number.isFinite(entry.rowCount) ? entry.rowCount : 0,
      ok: entry.ok === true,
      ...(typeof entry.errorCode === 'string' && entry.errorCode !== '' ? { errorCode: entry.errorCode } : {}),
      ...(truncated ? { truncated: true } : {}),
    })
    if (entries.length >= LIMITS.historyLimit) break
  }
  return {
    version: STATE_VERSION,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : new Date(0).toISOString(),
    entries,
  }
}

/**
 * 进程退出兜底：只注册一个 `exit` 监听，把所有「还有未写条目」的历史 store
 * 同步落盘。宿主不 await `flush()` 时这是最后一道防线（E-11）。
 */
const exitFlushers = new Set<() => void>()
let exitHookInstalled = false

/** 注册退出兜底，返回注销函数。 */
function registerExitFlusher(flush: () => void): () => void {
  exitFlushers.add(flush)
  if (!exitHookInstalled) {
    exitHookInstalled = true
    process.once('exit', () => {
      for (const flusher of exitFlushers) {
        try {
          flusher()
        } catch {
          // 退出阶段不能再抛错：单个 store 失败不影响其他 store。
        }
      }
    })
  }
  return () => {
    exitFlushers.delete(flush)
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
  /** 连续写盘失败次数：用于退避重试，成功后清零。 */
  let failures = 0

  /** 安排一次去抖写盘；已有计时器时不重复安排。 */
  const schedule = (delayMs: number = HISTORY_WRITE_DEBOUNCE_MS): void => {
    dirty = true
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void flush()
    }, delayMs)
    timer.unref?.()
  }

  /** 立即落盘；并发调用排在同一条写链上。 */
  const flush = (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    writeChain = writeChain.then(writePending, writePending)
    return writeChain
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
      failures = 0
    } catch (error) {
      dirty = true
      failures += 1
      report('查询历史写入失败', error)
      // 另一个宿主实例写过这份历史：store 已把内存切到磁盘版本。
      // 这里以磁盘条目为准合并自己刚写的条目，避免退避重试时把对方的历史整份覆盖。
      if (error instanceof DbError && error.code === 'CONFLICT') {
        current = { ...current, entries: mergeEntries(current.entries, store.snapshot().entries) }
      }
      // E-11：失败后重新排程（带指数退避），不要等下一次 add 才可能写出。
      if (failures <= 5) schedule(Math.min(HISTORY_WRITE_DEBOUNCE_MS * 2 ** failures, 5000))
    }
  }

  /** 同步落盘（进程退出兜底）：跳过去抖，直接走 store 的同步写盘。 */
  const flushSync = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (!dirty) return
    dirty = false
    const entries = current.entries.map(entry => ({ ...entry }))
    try {
      const next = store.updateSync(state => ({
        version: STATE_VERSION,
        updatedAt: state.updatedAt,
        entries,
      }))
      current = { ...current, updatedAt: next.updatedAt }
      failures = 0
    } catch (error) {
      dirty = true
      report('查询历史退出前同步落盘失败', error)
    }
  }

  const unregisterExit = registerExitFlusher(flushSync)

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
      const cut = truncateHistoryText(redactHistoryText(entry.text, entry.kind))
      const normalized: HistoryEntry = {
        ...entry,
        text: cut.text,
        ...(entry.truncated === true || cut.truncated ? { truncated: true } : {}),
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
    flushSync,

    dispose(): void {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      unregisterExit()
    },

    size(): number {
      return current.entries.length
    },
  }
}
