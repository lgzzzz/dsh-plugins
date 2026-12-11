/**
 * Redis 命令行解析与分类。
 *
 * - 解析：按空白切分，支持单 / 双引号与反斜杠转义；命令以 token 数组发送，不拼 shell。
 * - 分类：只读白名单 → read；显式高危集合 → dangerous；其余 → write（需要「允许写操作」）。
 *   未知命令落在 write 桶里，写入开关默认关闭，因此不会因为漏列命令而静默放行写。
 */

import { DbError } from '../errors.ts'
import type { RedisWriteOp } from '../drivers/types.ts'

/** 命令类别。 */
export type RedisCommandClass = 'read' | 'write' | 'dangerous'

/** 只读命令白名单。 */
const READ_COMMANDS = new Set([
  'GET',
  'MGET',
  'STRLEN',
  'GETRANGE',
  'TYPE',
  'TTL',
  'PTTL',
  'EXISTS',
  'KEYS',
  'SCAN',
  'SSCAN',
  'HSCAN',
  'ZSCAN',
  'SMEMBERS',
  'SISMEMBER',
  'SMISMEMBER',
  'SRANDMEMBER',
  'SCARD',
  'HLEN',
  'HGET',
  'HMGET',
  'HGETALL',
  'HEXISTS',
  'HKEYS',
  'HVALS',
  'HRANDFIELD',
  'LLEN',
  'LRANGE',
  'LINDEX',
  'LPOS',
  'ZCARD',
  'ZRANGE',
  'ZREVRANGE',
  'ZRANGEBYSCORE',
  'ZSCORE',
  'ZMSCORE',
  'ZCOUNT',
  'ZRANK',
  'ZREVRANK',
  'ZRANDMEMBER',
  'XLEN',
  'XRANGE',
  'XREVRANGE',
  'XINFO',
  'DUMP',
  'INFO',
  'DBSIZE',
  'PING',
  'ECHO',
  'TIME',
  'LASTSAVE',
  'COMMAND',
  'OBJECT',
])

/** 显式高危命令（整条命令名）。 */
const DANGEROUS_COMMANDS = new Set([
  'FLUSHALL',
  'FLUSHDB',
  'CONFIG',
  'DEBUG',
  'SHUTDOWN',
  'SLAVEOF',
  'REPLICAOF',
  'MIGRATE',
  'SCRIPT',
  'FUNCTION',
  'MODULE',
  'ACL',
  'CLIENT',
  'MONITOR',
  'SYNC',
  'PSYNC',
  'SAVE',
  'BGSAVE',
  'BGREWRITEAOF',
  'SWAPDB',
  'MOVE',
  'SELECT',
  'EVAL',
  'EVALSHA',
  'EVAL_RO',
  'EVALSHA_RO',
  'FCALL',
  'FCALL_RO',
  'SORT',
  'SORT_RO',
  'XGROUP',
  'RESTORE',
  'SHUTDOWN',
  'MULTI',
  'EXEC',
  'DISCARD',
  'WATCH',
  'UNWATCH',
  'SUBSCRIBE',
  'PSUBSCRIBE',
  'UNSUBSCRIBE',
  'AUTH',
  'HELLO',
  'RESET',
  'SLOWLOG',
])

/** 高危命令前缀（脚本 / 集群 / 复制类）。 */
const DANGEROUS_PREFIXES = ['EVAL', 'FCALL', 'SCRIPT', 'FUNCTION', 'ACL', 'CLIENT', 'CLUSTER', 'CONFIG', 'MODULE']

/** 会改变共享连接状态的命令：执行后必须丢弃该客户端，避免污染后续请求。 */
const CONNECTION_STATE_COMMANDS = new Set([
  'MULTI',
  'EXEC',
  'DISCARD',
  'WATCH',
  'UNWATCH',
  'SUBSCRIBE',
  'PSUBSCRIBE',
  'UNSUBSCRIBE',
  'SSUBSCRIBE',
  'SUNSUBSCRIBE',
  'AUTH',
  'HELLO',
  'RESET',
  'MONITOR',
  'CLIENT',
  'SLOWLOG',
])

/** 命令名是否合法。 */
function assertCommandName(name: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) {
    throw new DbError('INVALID_INPUT', `不是合法的 Redis 命令：${name}`, { field: 'command' })
  }
  return name.toUpperCase()
}

/**
 * 解析一行 Redis 命令，返回 token 数组（第一个是命令名）。
 * 空行或只有空白时返回空数组。
 */
export function parseCommandLine(text: string): string[] {
  if (typeof text !== 'string') {
    throw new DbError('INVALID_INPUT', '命令必须是字符串', { field: 'command' })
  }
  const tokens: string[] = []
  let current = ''
  let tokenStarted = false
  let quote: string | null = null
  let index = 0
  const flush = (): void => {
    if (!tokenStarted) return
    tokens.push(current)
    current = ''
    tokenStarted = false
  }
  while (index < text.length) {
    const char = text[index]
    if (quote !== null) {
      if (char === '\\' && index + 1 < text.length) {
        current += text[index + 1]
        tokenStarted = true
        index += 2
        continue
      }
      if (char === quote) {
        quote = null
        index += 1
        continue
      }
      current += char
      tokenStarted = true
      index += 1
      continue
    }
    if (char === '"' || char === '\'') {
      quote = char
      // 空串参数（`SET k ""`）也要保留：进入引号即视为 token 已开始。
      tokenStarted = true
      index += 1
      continue
    }
    if (char === ' ' || char === '\t' || char === '\r' || char === '\n') {
      flush()
      index += 1
      continue
    }
    current += char
    tokenStarted = true
    index += 1
  }
  if (quote !== null) {
    throw new DbError('INVALID_INPUT', '命令里的引号没有闭合', { field: 'command' })
  }
  flush()
  return tokens
}

/**
 * 是否为会改变连接状态的命令（事务 / 订阅 / 认证 / 监控等）。
 * 这类命令执行后共享客户端可能停在事务、订阅或切换后的身份上，必须丢弃重建。
 * @param tokens 命令 token 数组。
 * @returns 需要丢弃客户端时为 true。
 */
export function isConnectionStateCommand(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false
  const name = typeof tokens[0] === 'string' ? tokens[0].toUpperCase() : ''
  return CONNECTION_STATE_COMMANDS.has(name)
}

/** 分类一条 Redis 命令。 */
export function classifyRedisCommand(tokens: readonly string[]): RedisCommandClass {
  if (tokens.length === 0) {
    throw new DbError('INVALID_INPUT', '命令不能为空', { field: 'command' })
  }
  const name = assertCommandName(tokens[0])
  const upper = tokens.map(token => token.toUpperCase())

  if (name === 'SORT' || name === 'SORT_RO') {
    return name === 'SORT' && upper.includes('STORE') ? 'dangerous' : 'read'
  }
  if (name === 'OBJECT' && upper[1] !== 'ENCODING' && upper[1] !== 'REFCOUNT' && upper[1] !== 'IDLETIME' && upper[1] !== 'FREQ') {
    return 'read'
  }
  if (DANGEROUS_COMMANDS.has(name)) return 'dangerous'
  if (DANGEROUS_PREFIXES.some(prefix => name.startsWith(prefix))) return 'dangerous'
  if (READ_COMMANDS.has(name)) return 'read'
  return 'write'
}

/** 写操作需要的参数字段。 */
export interface RedisWriteCommandOptions {
  op: RedisWriteOp
  key: string
  field?: string
  value?: string
  score?: number
  index?: number
  count?: number
  side?: 'left' | 'right'
  ttlMs?: number
  newKey?: string
}

/** 必填参数断言。 */
function requireArg(value: unknown, field: string): string {
  if (typeof value !== 'string' || value === '') {
    throw new DbError('INVALID_INPUT', `缺少 ${field}`, { field })
  }
  return value
}

/** 把结构化写操作翻译成 Redis 命令 token。 */
export function buildRedisWriteCommand(options: RedisWriteCommandOptions): string[] {
  const key = requireArg(options.key, 'key')
  switch (options.op) {
    case 'set':
      return ['SET', key, requireArg(options.value, 'value')]
    case 'hashSet':
      return ['HSET', key, requireArg(options.field, 'field'), requireArg(options.value, 'value')]
    case 'hashDel':
      return ['HDEL', key, requireArg(options.field, 'field')]
    case 'listPush':
      return [options.side === 'left' ? 'LPUSH' : 'RPUSH', key, requireArg(options.value, 'value')]
    case 'listSet': {
      if (typeof options.index !== 'number' || !Number.isInteger(options.index)) {
        throw new DbError('INVALID_INPUT', '缺少 index', { field: 'index' })
      }
      return ['LSET', key, String(options.index), requireArg(options.value, 'value')]
    }
    case 'listRemove':
      return [
        'LREM',
        key,
        String(typeof options.count === 'number' && Number.isInteger(options.count) ? options.count : 0),
        requireArg(options.value, 'value'),
      ]
    case 'setAdd':
      return ['SADD', key, requireArg(options.value, 'value')]
    case 'setRemove':
      return ['SREM', key, requireArg(options.value, 'value')]
    case 'zsetAdd': {
      if (typeof options.score !== 'number' || !Number.isFinite(options.score)) {
        throw new DbError('INVALID_INPUT', '缺少 score', { field: 'score' })
      }
      return ['ZADD', key, String(options.score), requireArg(options.value, 'value')]
    }
    case 'zsetRemove':
      return ['ZREM', key, requireArg(options.value, 'value')]
    case 'expire': {
      if (typeof options.ttlMs !== 'number' || !Number.isInteger(options.ttlMs) || options.ttlMs <= 0) {
        throw new DbError('INVALID_INPUT', 'ttlMs 必须是正整数', { field: 'ttlMs' })
      }
      return ['PEXPIRE', key, String(options.ttlMs)]
    }
    case 'persist':
      return ['PERSIST', key]
    case 'del':
      return ['DEL', key]
    case 'rename':
      return ['RENAME', key, requireArg(options.newKey, 'newKey')]
    case 'copy':
      return ['COPY', key, requireArg(options.newKey, 'newKey')]
    default:
      throw new DbError('INVALID_INPUT', `不支持的 Redis 写操作：${String(options.op)}`, { field: 'op' })
  }
}
