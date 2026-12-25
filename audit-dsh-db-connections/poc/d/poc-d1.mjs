// PoC D-1: Redis 命令分类表 + 多行命令解析 + 连接态命令集合
import {
  classifyRedisCommand,
  parseCommandLine,
  isConnectionStateCommand,
} from '/Users/lz/dsh-plugins/dsh-database-workbench/src/host/redis/commands.ts'

const cases = [
  'GET k', 'KEYS *', 'SCAN 0', 'INFO server', 'OBJECT ENCODING k', 'SORT mylist',
  'SORT mylist STORE dest', 'SET k v', 'MSET a 1 b 2', 'DEL a b c', 'UNLINK a b c',
  'RENAME a b', 'COPY a b', 'LPOP k 100', 'LTRIM k 0 0', 'ZREMRANGEBYRANK z 0 -1',
  'SINTERSTORE dest a b', 'SUNIONSTORE dest a b', 'HSET h f v', 'PEXPIRE k 1000',
  'FLUSHALL', 'FLUSHDB', 'FLUSHALL ASYNC', 'EVAL "return 1" 0', 'EVALSHA abc 0',
  'SCRIPT FLUSH', 'FUNCTION DELETE f', 'CONFIG SET appendonly no', 'DEBUG SLEEP 10',
  'SHUTDOWN NOSAVE', 'CLUSTER RESET HARD', 'MIGRATE h 1 k 0 10', 'RESTORE k 0 "x" REPLACE',
  'REPLICAOF NO ONE', 'SLAVEOF NO ONE', 'SWAPDB 0 1', 'SELECT 3', 'MULTI', 'EXEC',
  'ACL SETUSER', 'CLIENT KILL ALL', 'MODULE UNLOAD x', 'MONITOR', 'RESET', 'SORT_RO z',
]

const rows = []
for (const text of cases) {
  const tokens = parseCommandLine(text)
  let cls
  try {
    cls = classifyRedisCommand(tokens)
  } catch (error) {
    cls = `ERR:${error.code}`
  }
  rows.push({
    text,
    tokens: tokens.join('|'),
    cls,
    stateCommand: isConnectionStateCommand(tokens),
  })
}
console.table(rows)

// 多行 / 追加命令能否被“走私”：分类只看 tokens[0]，实际执行同一 tokens 数组
const smuggles = ['GET k\nFLUSHALL', 'PING\r\nDEL key', 'GET k;; DEL key', 'FLUSHALL\nGET k']
for (const text of smuggles) {
  const tokens = parseCommandLine(text)
  console.log(JSON.stringify(text), '=> tokens', JSON.stringify(tokens),
    '=> class', classifyRedisCommand(tokens))
}
