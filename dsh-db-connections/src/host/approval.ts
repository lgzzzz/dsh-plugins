/**
 * `tools/pre-execute` 写操作审批：
 *
 * - `db_execute` / `db_mongo_write` / `db_redis_command` 先看连接是否开启「允许写操作」，
 *   未开启直接拒绝（比执行到服务层再报错更早、信息更清楚）；
 * - 配置写里模型不能自行提权：`db_connection_create` / `db_connection_update` 打开
 *   「允许写操作」、`db_connection_delete` 删除配置都必须返回 `ask`；
 * - 危险 SQL（DDL / 权限 / 事务控制等）、批量 Mongo 写、Redis 高危命令返回 `ask`，
 *   由 DSH 的审批通道交给用户确认；审批服务缺席时调用按拒绝处理。
 *
 * 本模块只导出纯判定函数；`tools/pre-execute` 监听器由 `index.ts` 内联注册。
 */

import type { ConnectionRecord, HistoryEntry } from '../protocol.ts'
import type { ConnectionsService } from './connections.ts'
import { redactHistoryText } from './history.ts'
import { classifyScript } from './sql/safety.ts'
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

/** 截断展示文本。 */
function clip(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 拒绝：未开启写操作。 */
function writesDisabled(record: ConnectionRecord): PreToolDecision {
  return {
    kind: 'deny',
    reason: `连接「${record.name}」没有开启「允许写操作」；先在连接编辑里打开它，或改用只读查询。`,
  }
}

/** 展示文本：先按历史规则脱敏（保留注释 / 换行供规则匹配），再折叠空白、截断。 */
function displayDetail(detail: string, kind: HistoryEntry['kind']): string {
  return clip(redactHistoryText(detail, kind).replace(/\s+/g, ' '))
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
    if (classified.some(item => item.class === 'dangerous')) {
      const keywords = [...new Set(classified.filter(item => item.class === 'dangerous').map(item => item.keyword))].join(' / ')
      return askFor(record, '危险 SQL', `${keywords}；${args.sql}`, 'sql')
    }
    return undefined
  }

  if (exec.name === 'db_mongo_write') {
    if (record.allowWrites !== true) return writesDisabled(record)
    const operation = objectOf(args.operation)
    const op = operation.op
    if (op === 'deleteMany' || op === 'updateMany') {
      return askFor(record, '批量文档操作', `${String(op)} ${String(operation.collection ?? '')}`, 'mongo')
    }
    return undefined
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
