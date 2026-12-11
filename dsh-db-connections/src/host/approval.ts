/**
 * `tools/pre-execute` 写操作审批：
 *
 * - `db_execute` / `db_mongo_write` / `db_redis_command` 先看连接是否开启「允许写操作」，
 *   未开启直接拒绝（比执行到服务层再报错更早、信息更清楚）；
 * - 危险 SQL（DDL / 权限 / 事务控制等）、批量 Mongo 写、Redis 高危命令返回 `ask`，
 *   由 DSH 的审批通道交给用户确认；审批服务缺席时调用按拒绝处理。
 */

import type { ConnectionRecord } from '../protocol.ts'
import type { ConnectionsService } from './connections.ts'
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

/** 审批钩子依赖。 */
export interface ApprovalDependencies {
  connections: ConnectionsService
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

/** 构造一次审批请求。 */
function askFor(record: ConnectionRecord, what: string, detail: string): PreToolDecision {
  return {
    kind: 'ask',
    reason: `连接「${record.name}」要执行${what}：${clip(detail)}`,
    displayReason: {
      zh: `连接「${record.name}」要执行${what}：${clip(detail)}`,
      en: `Connection "${record.name}" will run a risky ${what}: ${clip(detail)}`,
    },
  }
}

/**
 * 判断一次工具调用是否需要拦截 / 审批。
 * 返回 `undefined` 表示放行。
 */
export function decidePreExecute(exec: PreToolExec, connections: ConnectionsService): PreToolDecision | undefined {
  const args = objectOf(exec.arguments)
  const connectionId = args.id ?? args.connectionId
  if (typeof connectionId !== 'string' || connectionId === '') return undefined
  let record: ConnectionRecord
  try {
    record = connections.requireRecord(connectionId)
  } catch {
    return undefined
  }

  if (exec.name === 'db_execute') {
    if (record.allowWrites !== true) return writesDisabled(record)
    const dialect = dialectOf(record)
    if (dialect === undefined || typeof args.sql !== 'string') return undefined
    const classified = classifyScript(args.sql, dialect)
    if (classified.some(item => item.class === 'dangerous')) {
      const keywords = [...new Set(classified.filter(item => item.class === 'dangerous').map(item => item.keyword))].join(' / ')
      return askFor(record, '危险 SQL', `${keywords}；${clip(args.sql.replace(/\s+/g, ' '), 120)}`)
    }
    return undefined
  }

  if (exec.name === 'db_mongo_write') {
    if (record.allowWrites !== true) return writesDisabled(record)
    const operation = objectOf(args.operation)
    const op = operation.op
    if (op === 'deleteMany' || op === 'updateMany') {
      return askFor(record, '批量文档操作', `${String(op)} ${String(operation.collection ?? '')}`)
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
      return askFor(record, '高危 Redis 命令', tokens.join(' '))
    }
    return undefined
  }

  return undefined
}

/**
 * 注册审批钩子；返回注销函数。
 */
export function registerApproval(
  ctx: {
    on: (event: 'tools/pre-execute', listener: (exec: PreToolExec, next: () => Promise<unknown>) => Promise<unknown>) => () => void
  },
  deps: ApprovalDependencies,
): () => void {
  return ctx.on('tools/pre-execute', async (exec, next) => {
    const decision = decidePreExecute(exec, deps.connections)
    if (decision === undefined) return await next()
    return decision
  })
}
