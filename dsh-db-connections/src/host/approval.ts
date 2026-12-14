/**
 * `tools/pre-execute` 写操作审批：
 *
 * - `db_execute` / `db_mongo_write` / `db_redis_command` 先看连接是否开启「允许写操作」，
 *   未开启直接拒绝（比执行到服务层再报错更早、信息更清楚）；
 * - 配置写里模型不能自行提权：`db_connection_create` / `db_connection_update` 打开
 *   「允许写操作」、`db_connection_delete` 删除配置都必须返回 `ask`；
 * - 危险 SQL（DDL / 权限 / 事务控制等）、Mongo 文档写、Redis 高危命令返回 `ask`，
 *   由 DSH 的审批通道交给用户确认；审批服务缺席时调用按拒绝处理。
 * - 审批文案按原始内容展示：换行 / `\r` / 制表符 / 零宽字符转义成可见形式，绝不折叠成空格，
 *   并逐条列出全部危险语句（不是只截原文头部），避免「批准 A、执行 B」。
 *
 * 本模块只导出纯判定函数；`tools/pre-execute` 监听器由 `index.ts` 内联注册。
 */

import type { ConnectionRecord, HistoryEntry } from '../protocol.ts'
import type { ConnectionsService } from './connections.ts'
import { redactHistoryText } from './history.ts'
import { classifyScript, type ClassifiedStatement } from './sql/safety.ts'
import type { SqlDialect } from './sql/tokenize.ts'
import { classifyRedisCommand, parseCommandLine } from './redis/commands.ts'

/** 审批决定（与宿主 `PreToolDecision` 兼容的子集）。 */
export type PreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string }
  | { kind: 'ask'; reason: string; displayReason: { zh: string; en: string } }

/** 工具执行上下文（只取本插件用到的字段）。 */
export interface PreToolExec {
  name: string
  arguments: unknown
}

/** 审批文案总长度上限（按码点）；超出时保留头尾并标明省略了多少字符。 */
const DETAIL_MAX_CHARS = 4000

/** 逐条列出危险语句时单条的最大长度（按码点）。 */
const DANGEROUS_STATEMENT_MAX_CHARS = 300

/** 审批文案里最多逐条列出的危险语句条数，其余只给数量。 */
const MAX_LISTED_DANGEROUS = 20

/**
 * 会隐式提交事务（或脱离脚本事务）从而「无法用事务回滚」的危险语句首关键字。
 *
 * MySQL 的 DDL 与 `COMMIT` 都会隐式提交当前事务；PostgreSQL 的 DDL 虽然在显式事务里
 * 可回滚，但脚本事务的边界由驱动决定、插件不保证，因此审批文案统一提示「不可回滚」。
 * 用户看到这句话才不会把一次 DDL 当成可撤销的事务操作。
 *
 * A-1：`BEGIN` / `START` / 事务类 `SET` 同样会改变事务边界（`SET autocommit=1`、
 * `SET SESSION TRANSACTION …`、`START TRANSACTION` 都会先提交在途事务），`USE` / `CALL` / `DO`
 * 则可能带着过程体里的会话状态或提交跑出脚本事务，审批文案必须一并提示，避免「可回滚」的错觉。
 * 注意 `SET` 不能整体入列：`SET @x = 1` / `SET sql_mode = …` 并不提交在途事务，一律提示
 * 「不可回滚」会让提示失去意义；只有涉及 `AUTOCOMMIT` / `TRANSACTION` 的 `SET` 才算边界语句。
 */
const NO_ROLLBACK_KEYWORDS = new Set([
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'RENAME',
  'INDEX',
  'VIEW',
  'COMMIT',
  'BEGIN',
  'START',
  'USE',
  'CALL',
  'DO',
])

/** 会改变事务边界的 `SET`：`SET autocommit=…` / `SET [SESSION|GLOBAL] TRANSACTION …`。 */
const SET_TRANSACTION_BOUNDARY = /\b(?:AUTOCOMMIT|TRANSACTION)\b/iu

/** 一条危险语句是否属于「隐式提交 / 脱离事务」类（决定审批文案是否追加不可回滚提示）。 */
function isNoRollbackStatement(item: ClassifiedStatement): boolean {
  const keyword = item.keyword.toUpperCase()
  if (keyword === 'SET') return SET_TRANSACTION_BOUNDARY.test(item.text)
  return NO_ROLLBACK_KEYWORDS.has(keyword)
}

/** 会弹审批的 Mongo 写操作：批量写与单文档写都会改动数据，全部要用户确认。 */
const MONGO_APPROVAL_OPS = new Set([
  'deleteMany',
  'deleteOne',
  'updateMany',
  'updateOne',
  'replaceOne',
])

/** 需要转义成 `U+XXXX` 的不可见字符（零宽、方向控制、BOM、行分隔符、软连字符等）。 */
const INVISIBLE_EXTRA = /[\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/

/** 参数对象。 */
function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

/** 连接类型对应的 SQL 方言。 */
function dialectOf(record: ConnectionRecord): SqlDialect | undefined {
  if (record.type === 'mysql') return 'mysql'
  if (record.type === 'postgres') return 'postgres'
  if (record.type === 'sqlite') return 'sqlite'
  return undefined
}

/**
 * 把不可见字符转成可见形式。
 *
 * 审批卡是用户唯一的判断依据：`\r` / 换行绝不能折叠成空格，否则
 * `ALTER … -- 说明\r; DROP TABLE victim;` 会显示成「DROP 在注释里」。
 */
function escapeInvisible(text: string): string {
  let out = ''
  for (const char of text) {
    if (char === '\r') {
      out += '␍'
      continue
    }
    if (char === '\n') {
      out += '⏎'
      continue
    }
    if (char === '\t') {
      out += '⇥'
      continue
    }
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || INVISIBLE_EXTRA.test(char)) {
      out += `U+${code.toString(16).toUpperCase().padStart(4, '0')}`
      continue
    }
    out += char
  }
  return out
}

/** 按码点截断（不会把代理对切成半个字符），尾部带省略号。 */
function clip(text: string, max: number): string {
  const chars = [...text]
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text
}

/** 超长文案保留头尾：危险语句已在前面单列，结尾也可能是用户要看的证据。 */
function clipMiddle(text: string, max = DETAIL_MAX_CHARS): string {
  const chars = [...text]
  if (chars.length <= max) return text
  const budget = max - 16
  const head = Math.ceil(budget * 0.7)
  const tail = budget - head
  const omitted = chars.length - head - tail
  return `${chars.slice(0, head).join('')}…（已省略 ${omitted} 字符）…${chars.slice(-tail).join('')}`
}

/** 拒绝：未开启写操作。 */
function writesDisabled(record: ConnectionRecord): PreToolDecision {
  return {
    kind: 'deny',
    reason: `连接「${record.name}」没有开启「允许写操作」；先在连接编辑里打开它，或改用只读查询。`,
  }
}

/** 展示文本：先脱敏（规则依赖原始注释 / 换行结构），再转义不可见字符并限制长度。 */
function displayDetail(detail: string, kind: HistoryEntry['kind']): string {
  return clipMiddle(escapeInvisible(redactHistoryText(detail, kind)))
}

/**
 * 逐条列出危险语句（每条带首关键字），超过上限只给剩余数量。
 * 只截头部 200 字符会把危险尾部藏起来；这里是「全部危险语句 + 完整原文（头尾保留）」。
 */
function listDangerousStatements(classified: readonly ClassifiedStatement[]): string {
  const dangerous = classified.filter(item => item.class === 'dangerous')
  const parts = dangerous.slice(0, MAX_LISTED_DANGEROUS).map((item, index) => {
    // 逐条先脱敏：语句被拆开展示后，靠整段文本做正则可能匹配不到。
    const text = escapeInvisible(redactHistoryText(item.text, 'sql'))
    return `[${index + 1}] ${item.keyword === '' ? '未知' : item.keyword}：${clip(text, DANGEROUS_STATEMENT_MAX_CHARS)}`
  })
  if (dangerous.length > MAX_LISTED_DANGEROUS) {
    parts.push(`…其余 ${dangerous.length - MAX_LISTED_DANGEROUS} 条危险语句未列出`)
  }
  return parts.join('；')
}

/**
 * 危险语句里出现哪些 DDL / `COMMIT`（去重，保持出现顺序）。
 * 空数组表示本次脚本没有「隐式提交 / 不可回滚」类语句，不需要追加提示。
 */
function noRollbackKeywords(classified: readonly ClassifiedStatement[]): string[] {
  const found: string[] = []
  for (const item of classified) {
    if (item.class !== 'dangerous') continue
    if (!isNoRollbackStatement(item)) continue
    if (!found.includes(item.keyword)) found.push(item.keyword)
  }
  return found
}

/** 构造一次审批请求。 */
function askFor(
  record: ConnectionRecord,
  what: string,
  detail: string,
  kind: HistoryEntry['kind'] = 'sql',
): PreToolDecision {
  const safeDetail = displayDetail(detail, kind)
  return {
    kind: 'ask',
    reason: `连接「${record.name}」要执行${what}：${safeDetail}`,
    displayReason: {
      zh: `连接「${record.name}」要执行${what}：${safeDetail}`,
      en: `Connection "${record.name}" will run a risky ${what}: ${safeDetail}`,
    },
  }
}

/** 写开关 false → true 的审批：连接名、旧值、新值都要写进 reason。 */
function askForWrites(name: string, before: boolean, after: boolean, created = false): PreToolDecision {
  const label = name.trim() === '' ? '未命名连接' : name.trim()
  const reason = created
    ? `新建连接「${label}」将打开「允许写操作」（${before} → ${after}）；确认后该连接可执行写操作。`
    : `连接「${label}」要把「允许写操作」从 ${before} 改为 ${after}；确认后该连接可执行写操作。`
  return {
    kind: 'ask',
    reason,
    displayReason: {
      zh: reason,
      en: created
        ? `Creating connection "${label}" with writes enabled (${before} → ${after}).`
        : `Connection "${label}" will change "allow writes" from ${before} to ${after}.`,
    },
  }
}

/** 删除连接配置的审批：只删本机配置，不可恢复。 */
function askForDelete(record: ConnectionRecord): PreToolDecision {
  const reason = `连接「${record.name}」的配置将被删除（不可恢复）；只删除本机保存的配置，不操作数据库。`
  return {
    kind: 'ask',
    reason,
    displayReason: {
      zh: reason,
      en: `Connection "${record.name}" will be deleted (irreversible). This only removes the saved local configuration.`,
    },
  }
}

/** filter 是否缺省或为空对象（等价于「无条件」）。 */
function isEmptyFilter(filter: unknown): boolean {
  if (filter === undefined || filter === null) return true
  if (typeof filter !== 'object' || Array.isArray(filter)) return false
  return Object.keys(filter as Record<string, unknown>).length === 0
}

/** 把 Mongo filter 转成展示文本；无法序列化时退化成 String()。 */
function filterText(filter: unknown): string {
  if (filter === undefined) return '未提供'
  try {
    return JSON.stringify(filter) ?? String(filter)
  } catch {
    return String(filter)
  }
}

/**
 * Mongo 写操作的审批文案：op + collection + filter 全文。
 * 空 filter 与定向 filter 必须有明显区别，否则「删一条」和「删全集合」的确认文字一样。
 */
function mongoWriteDetail(op: string, operation: Record<string, unknown>): string {
  const collection = typeof operation.collection === 'string' ? operation.collection : ''
  const filter = operation.filter
  const scope = isEmptyFilter(filter)
    ? `filter 为空（${filterText(filter)}）——无条件：将删除/修改集合内全部文档`
    : `filter：${filterText(filter)}`
  return `操作 ${op}；集合「${collection}」；${scope}`
}

/**
 * 判断一次工具调用是否需要拦截 / 审批。
 * 返回 `undefined` 表示放行。
 */
export function decidePreExecute(exec: PreToolExec, connections: ConnectionsService): PreToolDecision | undefined {
  const args = objectOf(exec.arguments)

  // create 没有连接 id：显式打开写操作必须经用户确认，模型不能自我授权。
  if (exec.name === 'db_connection_create') {
    if (args.allowWrites === true) {
      return askForWrites(typeof args.name === 'string' ? args.name : '', false, true, true)
    }
    return undefined
  }

  const connectionId = args.id ?? args.connectionId
  if (typeof connectionId !== 'string' || connectionId === '') return undefined
  let record: ConnectionRecord
  try {
    record = connections.requireRecord(connectionId)
  } catch {
    return undefined
  }

  if (exec.name === 'db_connection_update') {
    // 只拦「从关闭改成打开」的提权；已经允许写、或把开关关掉都不需要审批。
    if (record.allowWrites !== true && args.allowWrites === true) {
      return askForWrites(record.name, false, true)
    }
    return undefined
  }

  if (exec.name === 'db_connection_delete') return askForDelete(record)

  if (exec.name === 'db_execute') {
    if (record.allowWrites !== true) return writesDisabled(record)
    const dialect = dialectOf(record)
    if (dialect === undefined || typeof args.sql !== 'string') return undefined
    const classified = classifyScript(args.sql, dialect)
    const dangerousCount = classified.filter(item => item.class === 'dangerous').length
    if (dangerousCount > 0) {
      const summary = `危险语句 ${dangerousCount} 条（脚本共 ${classified.length} 条）`
      // P2-8：DDL / COMMIT 会隐式提交，失败或中断也无法用事务回滚。文案必须说清，
      // 否则用户会以为批准的是一个可以撤销的事务操作。
      const irreversible = noRollbackKeywords(classified)
      const rollbackHint = irreversible.length === 0
        ? ''
        : `不可回滚提示：脚本含 DDL / 事务控制 / 会话语句（${irreversible.join(' / ')}），`
          + '这类语句会隐式提交或脱离脚本事务，失败或中断后也无法用事务回滚（不可撤销）；'
      // 完整原文交给 displayDetail 统一脱敏 / 转义 / 限制长度。
      const detail = `${summary}；${rollbackHint}${listDangerousStatements(classified)}；完整 SQL：${args.sql}`
      return askFor(record, '危险 SQL', detail, 'sql')
    }
    return undefined
  }

  if (exec.name === 'db_mongo_write') {
    if (record.allowWrites !== true) return writesDisabled(record)
    const operation = objectOf(args.operation)
    const op = typeof operation.op === 'string' ? operation.op : ''
    // 单文档写同样要审批：deleteOne / updateOne / replaceOne 也会改动真实数据。
    if (!MONGO_APPROVAL_OPS.has(op)) return undefined
    const what = op.startsWith('delete') ? '文档删除操作' : '文档修改操作'
    return askFor(record, what, mongoWriteDetail(op, operation), 'mongo')
  }

  if (exec.name === 'db_redis_command') {
    if (typeof args.command !== 'string') return undefined
    let tokens: string[]
    try {
      tokens = parseCommandLine(args.command)
    } catch {
      return undefined
    }
    if (tokens.length === 0) return undefined
    let commandClass: 'read' | 'write' | 'dangerous'
    try {
      commandClass = classifyRedisCommand(tokens)
    } catch {
      return undefined
    }
    if (commandClass === 'read') return undefined
    if (record.allowWrites !== true) return writesDisabled(record)
    if (commandClass === 'dangerous') {
      return askFor(record, '高危 Redis 命令', tokens.join(' '), 'redis-command')
    }
    return undefined
  }

  return undefined
}
