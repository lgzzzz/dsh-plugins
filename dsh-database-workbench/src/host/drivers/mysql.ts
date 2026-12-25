/**
 * MySQL 适配器（mysql2/promise）。
 *
 * - 读路径用 mysql2 原始连接的 `query()/execute().stream()` 逐行读取：到 `maxRows` 立即销毁底层
 *   socket 真中断，不把整张表读进内存；单语句请求才启用该路径，多语句脚本保持「先读完再截断」，
 *   避免中断把事务一起丢掉；
 * - 写路径在单连接事务里执行，`execute` 走预处理语句；
 * - `database` 参数用 `USE` 切换，结束后切回连接默认库（无默认库则销毁连接），切换失败直接报错；
 * - 列类型把 mysql2 的数字类型码映射成可读的 MySQL 类型名（`BIGINT` / `DECIMAL(10,2)` / `JSON` …）。
 *
 * S7（依赖 mysql2 私有成员，升级必须复验）：下面的 `hardAbortConnection()` 直接用到了
 * `mysql2@3.26.6` 的内部结构 —— `PoolConnection#connection.stream`（底层 socket）、
 * `PoolConnection#_removeFromPool()`（把连接摘出池）以及 `Connection#_closing` 的时序假设
 * （先销毁 socket 再摘连接）。这些都不是 mysql2 的公开 API：换 mysql2 版本后必须重新验证
 * 「超时 / 取消能真正中断服务端查询」「被放弃的连接不会回到池里」两条，否则会退化成
 * 「客户端返回了但服务端语句仍在跑」或「半死连接被复用」。
 */

import { checkServerIdentity } from 'node:tls'
import type {
  ColumnMeta,
  DatabaseInfo,
  ResultSet,
  SchemaInfo,
  StatementResult,
  TableDescription,
  TableInfo,
  TestResult,
} from '../../protocol.ts'
import { CONNECT_TIMEOUT_MS } from '../limits.ts'
import { buildResult } from '../serialize.ts'
import { DbError } from '../errors.ts'
import {
  firstKeyword,
  hasMysqlExecutableComment,
  hasPhrase,
  keywordsOutsideQuotes,
  scanTokens,
} from '../sql/tokenize.ts'
import type { ConnectionRecord } from '../../protocol.ts'
import { resolveNetworkEndpoint } from './endpoint.ts'
import { wrapDriverError } from './errors.ts'
import { isTlsUnsupportedError } from './ssl.ts'
import type {
  DescribeOptions,
  DriverAdapter,
  DriverDeps,
  ListTablesOptions,
  RunStatementsOptions,
} from './types.ts'

/** mysql2 FieldPacket 的最小形状。 */
interface MysqlField {
  name?: string
  /** MariaDB 扩展协议会给；MySQL 8 运行时不带（只有 typings 声明）。 */
  typeName?: string
  columnType?: number
  type?: number
  /** 列显示长度：字符串类型是字节数，数字类型是显示宽度。 */
  columnLength?: number
  decimals?: number
  flags?: number | string[]
  characterSet?: number
}

/**
 * mysql2 的数字类型码 → 类型名。
 *
 * 来源：`mysql2@3.26.6` 的 `lib/constants/types.js`（CJS，`toPacket()` 不会把类型名放进 FieldPacket，
 * 运行时只有 `columnType` 数字码；`typeName` 只在 `column_definition.js` 的 inspect() 里合成）。
 * 这里在本地维护一份，避免 ESM 下直接 `require` CJS 包内路径；升级 mysql2 时对照该文件更新。
 */
const MYSQL_TYPE_NAMES: Record<number, string> = {
  0x00: 'DECIMAL',
  0x01: 'TINY',
  0x02: 'SHORT',
  0x03: 'LONG',
  0x04: 'FLOAT',
  0x05: 'DOUBLE',
  0x06: 'NULL',
  0x07: 'TIMESTAMP',
  0x08: 'LONGLONG',
  0x09: 'INT24',
  0x0a: 'DATE',
  0x0b: 'TIME',
  0x0c: 'DATETIME',
  0x0d: 'YEAR',
  0x0e: 'NEWDATE',
  0x0f: 'VARCHAR',
  0x10: 'BIT',
  0xf2: 'VECTOR',
  0xf5: 'JSON',
  0xf6: 'NEWDECIMAL',
  0xf7: 'ENUM',
  0xf8: 'SET',
  0xf9: 'TINY_BLOB',
  0xfa: 'MEDIUM_BLOB',
  0xfb: 'LONG_BLOB',
  0xfc: 'BLOB',
  0xfd: 'VAR_STRING',
  0xfe: 'STRING',
  0xff: 'GEOMETRY',
}

/** field_flags.js 里的位（与 mysql2@3.26.6 一致）。 */
const FLAG_UNSIGNED = 32
const FLAG_ZEROFILL = 64
const FLAG_BINARY = 128
const FLAG_ENUM = 256
const FLAG_SET = 2048

/** MySQL 的二进制字符集编号。 */
const BINARY_CHARSET = 63

/** 数字类型码里会出现 UNSIGNED / ZEROFILL 修饰的那些。 */
const NUMERIC_TYPES = new Set([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x08, 0x09, 0xf6])

/**
 * 把 mysql2 的字段元数据映射成可读的 MySQL 类型名（与 `describe` 的 `COLUMN_TYPE` 风格一致）。
 *
 * 字符串长度按 utf8mb4 的 4 字节上限还原（`VARCHAR(120)` 的 `columnLength` 是 480）；二进制列
 * 用 `BINARY` flag 区分 `VARBINARY` / `BINARY`，不按 4 字节折算。BLOB / TEXT 变体按 mysql2
 * `column_definition.js` 的 inspect() 同一张长度表还原。
 */
export function mysqlDataTypeName(field: MysqlField): string {
  const code = field.columnType ?? field.type
  if (code === undefined) return ''
  const flags = typeof field.flags === 'number' ? field.flags : 0
  const length = typeof field.columnLength === 'number' ? field.columnLength : undefined
  const decimals = typeof field.decimals === 'number' ? field.decimals : 0
  const binary = (flags & FLAG_BINARY) !== 0 || field.characterSet === BINARY_CHARSET
  const name = MYSQL_TYPE_NAMES[code]
  const textLength = length === undefined ? undefined : Math.ceil(length / 4)

  let out: string
  switch (code) {
    case 0x00:
      out = 'DECIMAL'
      break
    case 0x01:
      out = 'TINYINT'
      break
    case 0x02:
      out = 'SMALLINT'
      break
    case 0x03:
      out = 'INT'
      break
    case 0x04:
      out = 'FLOAT'
      break
    case 0x05:
      out = 'DOUBLE'
      break
    case 0x06:
      out = 'NULL'
      break
    case 0x07:
      out = decimals > 0 ? `TIMESTAMP(${decimals})` : 'TIMESTAMP'
      break
    case 0x08:
      out = 'BIGINT'
      break
    case 0x09:
      out = 'MEDIUMINT'
      break
    case 0x0a:
    case 0x0e:
      out = 'DATE'
      break
    case 0x0b:
      out = decimals > 0 ? `TIME(${decimals})` : 'TIME'
      break
    case 0x0c:
      out = decimals > 0 ? `DATETIME(${decimals})` : 'DATETIME'
      break
    case 0x0d:
      out = 'YEAR'
      break
    case 0x0f:
      out = binary
        ? (length === undefined ? 'VARBINARY' : `VARBINARY(${length})`)
        : (textLength === undefined ? 'VARCHAR' : `VARCHAR(${textLength})`)
      break
    case 0x10:
      out = length === undefined ? 'BIT' : `BIT(${length})`
      break
    case 0xf2:
      out = 'VECTOR'
      break
    case 0xf5:
      out = 'JSON'
      break
    case 0xf6: {
      // mysql2 inspect()：DECIMAL 的 columnLength = 精度 + 符号位 + 小数点。
      if (length === undefined) {
        out = 'DECIMAL'
      } else if (decimals === 0) {
        const precision = (flags & FLAG_UNSIGNED) !== 0 ? length : length - 1
        out = `DECIMAL(${Math.max(1, precision)})`
      } else {
        out = `DECIMAL(${Math.max(1, length - 2)},${decimals})`
      }
      break
    }
    case 0xf7:
      out = 'ENUM'
      break
    case 0xf8:
      out = 'SET'
      break
    case 0xf9:
      out = binary ? 'TINYBLOB' : 'TINYTEXT'
      break
    case 0xfa:
      out = binary ? 'MEDIUMBLOB' : 'MEDIUMTEXT'
      break
    case 0xfb:
      out = binary ? 'LONGBLOB' : 'LONGTEXT'
      break
    case 0xfc: {
      // BLOB / TEXT 共用类型码，靠 BINARY flag 区分；长度表来自 mysql2 inspect()。
      if (binary) {
        if (length === 255) out = 'TINYBLOB'
        else if (length === 65535) out = 'BLOB'
        else if (length === 16777215) out = 'MEDIUMBLOB'
        else if (length === 4294967295) out = 'LONGBLOB'
        else out = length === undefined ? 'BLOB' : `BLOB(${length})`
      } else if (length === 1020) out = 'TINYTEXT'
      else if (length === 262140) out = 'TEXT'
      else if (length === 67108860) out = 'MEDIUMTEXT'
      else if (length === 4294967295) out = 'LONGTEXT'
      else out = length === undefined ? 'TEXT' : `TEXT(${length})`
      break
    }
    case 0xfd:
      out = binary
        ? (length === undefined ? 'VARBINARY' : `VARBINARY(${length})`)
        : (textLength === undefined ? 'VARCHAR' : `VARCHAR(${textLength})`)
      break
    case 0xfe:
      if ((flags & FLAG_ENUM) !== 0) out = 'ENUM'
      else if ((flags & FLAG_SET) !== 0) out = 'SET'
      else if (binary) out = length === undefined ? 'BINARY' : `BINARY(${length})`
      else out = textLength === undefined ? 'CHAR' : `CHAR(${textLength})`
      break
    case 0xff:
      out = 'GEOMETRY'
      break
    default:
      return name ?? String(code)
  }
  if (NUMERIC_TYPES.has(code)) {
    if ((flags & FLAG_UNSIGNED) !== 0) out += ' unsigned'
    if ((flags & FLAG_ZEROFILL) !== 0) out += ' zerofill'
  }
  return out
}

/** 把字段元数据转成列元数据。 */
export function columnsFromMysqlFields(fields: unknown): ColumnMeta[] {
  if (!Array.isArray(fields)) return []
  return (fields as MysqlField[]).map((field, index) => ({
    name: typeof field.name === 'string' ? field.name : `column_${index + 1}`,
    dataType: typeof field.typeName === 'string' && field.typeName !== ''
      ? field.typeName
      : mysqlDataTypeName(field),
    nullable: typeof field.flags === 'number' ? (field.flags & 1) === 0 : true,
  }))
}

/**
 * MySQL 的 `COLUMN_KEY` 归一成契约 C 的主键标记：`PRI` → `'PK'`，其余一律 `null`。
 *
 * MySQL 还会给出 `UNI`（唯一索引）与 `MUL`（普通索引首列）这类非主键标记；
 * `ColumnInfo.key` 的语义只有「主键」，索引信息由 `indexes` 单独给出，所以这里不保留它们。
 */
export function columnKeyOfMysql(value: unknown): string | null {
  if (typeof value !== 'string') return null
  return value.trim().toUpperCase() === 'PRI' ? 'PK' : null
}

/** 会改变物理连接会话状态的首关键字：这类语句执行后连接不能还回池。 */
const MYSQL_SESSION_KEYWORDS = new Set([
  'USE', 'SET', 'LOCK', 'UNLOCK', 'PREPARE', 'EXECUTE', 'DEALLOCATE',
])

/** 会持有 / 释放命名锁的函数：命名锁绑定在物理连接上，不能用 ROLLBACK 复位。 */
const MYSQL_LOCK_FUNCTIONS = new Set([
  'GET_LOCK', 'RELEASE_LOCK', 'RELEASE_ALL_LOCKS', 'IS_USED_LOCK', 'IS_FREE_LOCK',
])

/** 读语句首关键字：只有这些语句会检查是否调用了未知存储函数。 */
const MYSQL_READ_KEYWORDS = new Set(['SELECT', 'WITH', 'SHOW', 'EXPLAIN', 'VALUES', 'TABLE'])

/** 会按行影响数据的写语句首关键字（事务外需要执行前估算的行数）。 */
const MYSQL_ROW_WRITE_KEYWORDS = new Set(['INSERT', 'REPLACE', 'UPDATE', 'DELETE', 'LOAD', 'MERGE'])

/**
 * `SELECT` 里允许出现在 `name(` 位置的词：SQL 关键字与 MySQL 内置函数。
 *
 * 不在表里的 `name(` 一律按「可能是存储函数」处理（执行后销毁连接）。白名单只影响
 * 连接复用率，不影响正确性；漏列某个内置函数只是多销毁一条连接。
 */
const MYSQL_SAFE_PAREN_WORDS = new Set([
  // SQL 关键字 / 语法结构
  'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'XOR', 'IN', 'EXISTS', 'ANY', 'ALL', 'SOME',
  'BETWEEN', 'LIKE', 'RLIKE', 'REGEXP', 'ESCAPE', 'IS', 'NULL', 'TRUE', 'FALSE', 'CASE', 'WHEN',
  'THEN', 'ELSE', 'END', 'AS', 'ON', 'USING', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'OUTER',
  'CROSS', 'STRAIGHT_JOIN', 'UNION', 'INTERSECT', 'EXCEPT', 'DISTINCT', 'ORDER', 'BY', 'GROUP',
  'HAVING', 'LIMIT', 'OFFSET', 'INTO', 'VALUES', 'SET', 'INSERT', 'UPDATE', 'DELETE', 'CREATE',
  'TABLE', 'INDEX', 'VIEW', 'WITH', 'OVER', 'PARTITION', 'WINDOW', 'ROWS', 'RANGE', 'PRECEDING',
  'FOLLOWING', 'CURRENT', 'ROW', 'ASC', 'DESC', 'COLLATE', 'BINARY', 'INTERVAL', 'DIV', 'MOD',
  'GLOBAL', 'SESSION', 'LOCAL', 'FOR', 'LOCK', 'SHARE', 'MODE', 'NOWAIT', 'SKIP', 'LOCKED',
  'DUPLICATE', 'KEY', 'IGNORE', 'REPLACE', 'MATCH', 'AGAINST', 'BOOLEAN', 'NATURAL', 'USE',
  'FORCE', 'STRAIGHT_JOIN', 'JSON_TABLE', 'LATERAL', 'RECURSIVE',
  // 内置函数
  'ABS', 'ACOS', 'ADDDATE', 'ADDTIME', 'AES_DECRYPT', 'AES_ENCRYPT', 'ANY_VALUE', 'ASCII', 'ASIN',
  'ATAN', 'ATAN2', 'AVG', 'BENCHMARK', 'BIN', 'BIN_TO_UUID', 'BIT_AND', 'BIT_COUNT', 'BIT_LENGTH',
  'BIT_OR', 'BIT_XOR', 'CAST', 'CEIL', 'CEILING', 'CHAR', 'CHAR_LENGTH', 'CHARACTER_LENGTH',
  'CHARSET', 'COALESCE', 'COERCIBILITY', 'COLLATION', 'COMPRESS', 'CONCAT', 'CONCAT_WS',
  'CONNECTION_ID', 'CONV', 'CONVERT', 'CONVERT_TZ', 'COS', 'COT', 'COUNT', 'CRC32', 'CURDATE',
  'CURRENT_DATE', 'CURRENT_ROLE', 'CURRENT_TIME', 'CURRENT_TIMESTAMP', 'CURRENT_USER', 'CURTIME',
  'DATABASE', 'DATE', 'DATE_ADD', 'DATE_FORMAT', 'DATE_SUB', 'DATEDIFF', 'DAY', 'DAYNAME',
  'DAYOFMONTH', 'DAYOFWEEK', 'DAYOFYEAR', 'DECODE', 'DEFAULT', 'DEGREES', 'ELT', 'ENCODE', 'EXP',
  'EXPORT_SET', 'EXTRACT', 'FIELD', 'FIND_IN_SET', 'FLOOR', 'FORMAT', 'FORMAT_BYTES',
  'FORMAT_PICO_TIME', 'FOUND_ROWS', 'FROM_BASE64', 'FROM_DAYS', 'FROM_UNIXTIME', 'GET_FORMAT',
  'GET_LOCK', 'GREATEST', 'GROUP_CONCAT', 'HEX', 'HOUR', 'IF', 'IFNULL', 'INET_ATON', 'INET_NTOA',
  'INET6_ATON', 'INET6_NTOA', 'INSTR', 'ISNULL', 'IS_FREE_LOCK', 'IS_IPV4', 'IS_IPV6',
  'IS_USED_LOCK', 'JSON_ARRAY', 'JSON_ARRAYAGG', 'JSON_CONTAINS', 'JSON_CONTAINS_PATH', 'JSON_DEPTH',
  'JSON_EXTRACT', 'JSON_INSERT', 'JSON_KEYS', 'JSON_LENGTH', 'JSON_MERGE', 'JSON_MERGE_PATCH',
  'JSON_MERGE_PRESERVE', 'JSON_OBJECT', 'JSON_OBJECTAGG', 'JSON_OVERLAPS', 'JSON_PRETTY',
  'JSON_QUOTE', 'JSON_REMOVE', 'JSON_REPLACE', 'JSON_SEARCH', 'JSON_SET', 'JSON_TYPE',
  'JSON_UNQUOTE', 'JSON_VALID', 'LAST_DAY', 'LAST_INSERT_ID', 'LCASE', 'LEAST', 'LENGTH', 'LN',
  'LOAD_FILE', 'LOCALTIME', 'LOCALTIMESTAMP', 'LOCATE', 'LOG', 'LOG10', 'LOG2', 'LOWER', 'LPAD',
  'LTRIM', 'MAKEDATE', 'MAKETIME', 'MAKE_SET', 'MD5', 'MICROSECOND', 'MID', 'MIN', 'MINUTE',
  'MONTH', 'MONTHNAME', 'NOW', 'NULLIF', 'OCT', 'OCTET_LENGTH', 'ORD', 'PERIOD_ADD', 'PERIOD_DIFF',
  'PI', 'POSITION', 'POW', 'POWER', 'QUARTER', 'QUOTE', 'RADIANS', 'RAND', 'RANDOM_BYTES',
  'REGEXP_INSTR', 'REGEXP_LIKE', 'REGEXP_REPLACE', 'REGEXP_SUBSTR', 'RELEASE_ALL_LOCKS',
  'RELEASE_LOCK', 'REPEAT', 'REVERSE', 'ROUND', 'ROW_COUNT', 'RPAD', 'RTRIM', 'SCHEMA',
  'SEC_TO_TIME', 'SECOND', 'SESSION_USER', 'SHA', 'SHA1', 'SHA2', 'SIGN', 'SIN', 'SLEEP',
  'SOUNDEX', 'SPACE', 'SQRT', 'STD', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP', 'STR_TO_DATE',
  'STRCMP', 'SUBDATE', 'SUBSTR', 'SUBSTRING', 'SUBSTRING_INDEX', 'SUBTIME', 'SUM', 'SYSDATE',
  'SYSTEM_USER', 'TAN', 'TIME', 'TIME_FORMAT', 'TIME_TO_SEC', 'TIMEDIFF', 'TIMESTAMP',
  'TIMESTAMPADD', 'TIMESTAMPDIFF', 'TO_BASE64', 'TO_DAYS', 'TO_SECONDS', 'TRIM', 'TRUNCATE',
  'UCASE', 'UNCOMPRESS', 'UNCOMPRESSED_LENGTH', 'UNHEX', 'UNIX_TIMESTAMP', 'UPPER', 'UUID',
  'UUID_SHORT', 'UUID_TO_BIN', 'VAR_POP', 'VAR_SAMP', 'VARIANCE', 'VERSION', 'WEEK', 'WEEKDAY',
  'WEEKOFYEAR', 'WEIGHT_STRING', 'YEAR', 'YEARWEEK',
  // 窗口函数
  'CUME_DIST', 'DENSE_RANK', 'FIRST_VALUE', 'LAG', 'LAST_VALUE', 'LEAD', 'NTH_VALUE', 'NTILE',
  'PERCENT_RANK', 'RANK', 'ROW_NUMBER',
])

/**
 * 引号 / 注释之外是否出现用户变量 `@x`。
 *
 * `@@` 是系统变量（只读引用，不改变会话状态），`@x := 1`、`INTO @x` 才是写会话状态；
 * 字符串与注释里的 `@`、反引号标识符里的 `@` 都跳过。
 */
function hasUserVariable(sql: string): boolean {
  let index = 0
  while (index < sql.length) {
    const char = sql[index]
    if (char === "'" || char === '"') {
      const quote = char
      index += 1
      while (index < sql.length) {
        if (sql[index] === '\\' && quote === "'") {
          index += 2
          continue
        }
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === '`') {
      index += 1
      while (index < sql.length) {
        if (sql[index] === '`') {
          if (sql[index + 1] === '`') {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === '#') {
      const end = sql.indexOf('\n', index)
      index = end === -1 ? sql.length : end + 1
      continue
    }
    if (char === '-' && sql[index + 1] === '-') {
      // MySQL 的 `--` 注释要求后面是空白 / 控制字符（或到结尾），否则是两个减号。
      const next = sql[index + 2]
      if (next === undefined || /[\s\u0000-\u001f]/.test(next)) {
        const end = sql.indexOf('\n', index)
        index = end === -1 ? sql.length : end + 1
        continue
      }
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2)
      index = end === -1 ? sql.length : end + 2
      continue
    }
    if (char === '@') {
      if (sql[index + 1] === '@') {
        index += 2
        continue
      }
      return true
    }
    index += 1
  }
  return false
}

/**
 * 语句是否改变了会话状态（`USE` / `SET` / `LOCK` / 临时表 / 用户变量 / 命名锁 / 预处理语句）。
 *
 * 事务级回滚清不掉这些状态：`USE` 换库、`SET autocommit=0`、`LOCK TABLES`、`@x :=`、`GET_LOCK()`
 * 都绑定在物理连接上，随 `release()` 泄漏给下一个请求。检测到就销毁连接而不是归还。
 *
 * 注意 `SELECT @@sql_mode` 只是读系统变量，不算会话状态；`SELECT @x` 读用户变量虽然本身无副作用，
 * 但读到的值来自上一个请求的泄漏，所以与赋值一起按会话脏处理（宁可多销毁一次连接）。
 */
function touchesSessionState(sql: string): boolean {
  if (hasUserVariable(sql)) return true
  const words = keywordsOutsideQuotes(sql, 'mysql')
  if (words.length === 0) return false
  if (MYSQL_SESSION_KEYWORDS.has(words[0])) return true
  if (words.some(word => MYSQL_LOCK_FUNCTIONS.has(word))) return true
  return hasPhrase(words, ['CREATE', 'TEMPORARY', 'TABLE']) || hasPhrase(words, ['CREATE', 'TEMP', 'TABLE'])
}

/**
 * 语句里是否含 MySQL 会**真正执行**的可执行注释（`/*! … *\/` / `/*M! … *\/`）。
 *
 * 词法扫描（{@link touchesSessionState}）会跳过注释内容，但服务端会执行它：
 * `/*!50000 USE db2 *\/` 能切库、`/*!50000 SET @x := 1 *\/` 能写会话变量。
 * 因此只要出现可执行注释，无论扫描结果如何，执行后一律销毁连接（A-4 第一层）。
 */
function hasExecutableComment(sql: string): boolean {
  return hasMysqlExecutableComment(sql, 'mysql')
}

/** 是否是 `CALL` 存储过程 / 函数：过程体可以任意改写会话状态与数据。 */
function isCallStatement(sql: string): boolean {
  return firstKeyword(sql, 'mysql') === 'CALL'
}

/** 只在顶层（括号外）匹配关键字用的词表判断。 */
function hasTopLevelWord(tokens: readonly { word: string; depth: number }[], word: string): boolean {
  return tokens.some(token => token.depth === 0 && token.word === word)
}

/** 只在顶层查找关键字。 */
function findTopLevelWord(
  tokens: readonly { word: string; depth: number; start: number; end: number }[],
  word: string,
): { word: string; depth: number; start: number; end: number } | undefined {
  return tokens.find(token => token.depth === 0 && token.word === word)
}

/** 标识符字符（MySQL 允许字母、数字、`_`、`$` 与非 ASCII）。 */
function isMysqlWordChar(char: string | undefined): boolean {
  return char !== undefined && /[\p{L}\p{N}_$]/u.test(char)
}

/**
 * 读语句里是否出现「白名单之外的 `name(`」——可能是用户自定义存储函数。
 *
 * MySQL 无法从 SQL 文本区分内置函数与存储函数，而存储函数体可以 `SET @x := …`、
 * 改 `sql_mode`、甚至写表；执行完这条连接就不能再还回池。白名单只影响「是否多销毁
 * 一条连接」：误判只会损失一次连接复用，漏判会把被污染的会话交给下一个请求，
 * 所以这里宁可多销毁。
 */
function readStatementCallsUnknownRoutine(sql: string): boolean {
  if (!MYSQL_READ_KEYWORDS.has(firstKeyword(sql, 'mysql'))) return false
  let index = 0
  while (index < sql.length) {
    const char = sql[index]
    if (char === "'" || char === '"') {
      const quote = char
      index += 1
      while (index < sql.length) {
        if (sql[index] === '\\' && quote === "'") {
          index += 2
          continue
        }
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === '`') {
      index += 1
      while (index < sql.length) {
        if (sql[index] === '`') {
          if (sql[index + 1] === '`') {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === '#') {
      const end = sql.indexOf('\n', index)
      index = end === -1 ? sql.length : end + 1
      continue
    }
    if (char === '-' && sql[index + 1] === '-') {
      const next = sql[index + 2]
      if (next === undefined || /[\s\u0000-\u001f]/.test(next)) {
        const end = sql.indexOf('\n', index)
        index = end === -1 ? sql.length : end + 1
        continue
      }
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2)
      index = end === -1 ? sql.length : end + 2
      continue
    }
    if (isMysqlWordChar(char)) {
      let end = index + 1
      while (end < sql.length && isMysqlWordChar(sql[end])) end += 1
      const word = sql.slice(index, end).toUpperCase()
      let next = end
      while (next < sql.length && /\s/.test(sql[next])) next += 1
      if (sql[next] === '(' && !MYSQL_SAFE_PAREN_WORDS.has(word)) return true
      index = end
      continue
    }
    index += 1
  }
  return false
}

/**
 * 是否需要把这条语句视为「执行后连接不可信」。
 *
 * 这里只做**词法层**的判定；真正的兜底是执行前后比对会话基线（见
 * {@link readSessionBaseline}），能覆盖词法漏判的会话变化。
 */
function statementLeavesSessionDirty(sql: string): boolean {
  return touchesSessionState(sql)
    || hasExecutableComment(sql)
    || isCallStatement(sql)
    || readStatementCallsUnknownRoutine(sql)
}

/** 会话基线：连接首次使用时的库名与会话变量。 */
interface MysqlSessionBaseline {
  database: string | null
  sqlMode: string | null
  autocommit: string | null
  timeZone: string | null
}

/**
 * 会话基线查询。
 *
 * `DATABASE()` 能发现词法漏判的 `USE`；`sql_mode` / `autocommit` / `time_zone` 是最常被
 * `SET SESSION` / 存储例程改写的三项，直接影响后续请求的执行语义。
 */
const MYSQL_SESSION_BASELINE_SQL = 'SELECT DATABASE() AS dsh_db, @@SESSION.sql_mode AS dsh_sql_mode, '
  + '@@SESSION.autocommit AS dsh_autocommit, @@SESSION.time_zone AS dsh_time_zone'

/** 物理连接 → 首次使用时的会话基线（WeakMap：连接被回收后条目自然消失）。 */
const sessionBaselines = new WeakMap<object, MysqlSessionBaseline>()

/** 读基线结果的一列：兼容数组行（`rowsAsArray`）与对象行。 */
function baselineCell(row: unknown, index: number, key: string): string | null {
  const value = Array.isArray(row)
    ? row[index]
    : (typeof row === 'object' && row !== null ? (row as Record<string, unknown>)[key] : undefined)
  return value === undefined || value === null ? null : String(value)
}

/** 读取当前会话基线；查询失败或驱动未返回行时返回 undefined（无法比对，不据此销毁连接）。 */
async function readSessionBaseline(connection: any): Promise<MysqlSessionBaseline | undefined> {
  try {
    const [rows] = await connection.query(MYSQL_SESSION_BASELINE_SQL)
    if (!Array.isArray(rows) || rows.length === 0) return undefined
    return {
      database: baselineCell(rows[0], 0, 'dsh_db'),
      sqlMode: baselineCell(rows[0], 1, 'dsh_sql_mode'),
      autocommit: baselineCell(rows[0], 2, 'dsh_autocommit'),
      timeZone: baselineCell(rows[0], 3, 'dsh_time_zone'),
    }
  } catch {
    return undefined
  }
}

/** 两份会话基线是否一致。 */
function sameSessionBaseline(a: MysqlSessionBaseline, b: MysqlSessionBaseline): boolean {
  return a.database === b.database
    && a.sqlMode === b.sqlMode
    && a.autocommit === b.autocommit
    && a.timeZone === b.timeZone
}

/**
 * 取连接首次使用时的会话基线（缓存）；没有缓存时读一次并记下。
 *
 * 不采用 `COM_RESET_CONNECTION`（mysql2 没有稳定的公开入口，且它会把连接上的
 * 临时对象 / 会话变量整体清空、额外多一次往返）——这里改为「基线比对 + 不一致即销毁」，
 * 语义更窄、代价只在异常路径上。
 */
async function establishSessionBaseline(connection: any): Promise<MysqlSessionBaseline | undefined> {
  const known = sessionBaselines.get(connection)
  if (known !== undefined) return known
  const observed = await readSessionBaseline(connection)
  if (observed !== undefined) sessionBaselines.set(connection, observed)
  return observed
}

/** 语句是否可能按行改写数据（只有这类语句才需要「执行前影响行数估算」）。 */
function appearsToAffectRows(tokens: readonly { word: string; depth: number }[]): boolean {
  if (tokens.length === 0) return false
  const first = tokens[0].word
  if (MYSQL_ROW_WRITE_KEYWORDS.has(first)) return true
  // `WITH … UPDATE / DELETE / INSERT`：主语句关键字在顶层，CTE 体在括号里（depth > 0）。
  return first === 'WITH' && tokens.some(token => token.depth === 0 && MYSQL_ROW_WRITE_KEYWORDS.has(token.word))
}

/** 单表引用是否足够简单（不带别名空格 / 多表逗号 / 子查询），可以安全复用到 COUNT 查询。 */
function isSimpleTableRef(text: string): boolean {
  return text !== '' && !/[\s,()]/u.test(text)
}

/**
 * 数 `VALUES` 后面的顶层元组数：`VALUES (1,2),(3,4)` → 2。
 * 顶层出现元组之外的内容（如 `ON DUPLICATE KEY`）时返回 undefined（不能按元组数估算）。
 */
function countValueTuples(text: string): number | undefined {
  let depth = 0
  let tuples = 0
  let index = 0
  let strayContent = false
  while (index < text.length) {
    const char = text[index]
    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      index += 1
      while (index < text.length) {
        if (sqlEscapeAt(text, index, quote)) {
          index += 2
          continue
        }
        if (text[index] === quote) {
          if (text[index + 1] === quote) {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      continue
    }
    if (char === '(') {
      if (depth === 0) tuples += 1
      depth += 1
      index += 1
      continue
    }
    if (char === ')') {
      depth = Math.max(0, depth - 1)
      index += 1
      continue
    }
    if (depth === 0 && char !== ',' && !/\s/.test(char)) strayContent = true
    index += 1
  }
  return tuples > 0 && !strayContent ? tuples : undefined
}

/** 引号内是否处于反斜杠转义（MySQL 字符串认 `\`，反引号标识符与双引号字符串按方言处理）。 */
function sqlEscapeAt(text: string, index: number, quote: string): boolean {
  return quote !== '`' && text[index] === '\\'
}

/** 执行一条 `SELECT COUNT(*)` 估算查询并取回数字。 */
async function countRowsOf(connection: any, sql: string, timeoutMs: number): Promise<number | undefined> {
  try {
    const [rows] = await connection.query({ sql, timeout: timeoutMs })
    if (!Array.isArray(rows) || rows.length === 0) return undefined
    const row = rows[0]
    const value = Array.isArray(row) ? row[0] : (row as Record<string, unknown> | null)?.dsh_affected
    const numeric = typeof value === 'number' ? value : Number(value)
    return Number.isFinite(numeric) ? numeric : undefined
  } catch {
    return undefined
  }
}

/**
 * 执行前估算一条写语句的影响行数；无法可靠估算时返回 undefined。
 *
 * 只处理「单表 UPDATE / DELETE」「INSERT … VALUES」「INSERT … SELECT」这几类可以
 * 原样复用到 `SELECT COUNT(*)` 的形态；`CALL`、多表 UPDATE、复合 CTE 改写等一律返回
 * undefined，由调用方 fail-closed 拒绝（事务外无法回滚，事后报错是假安全）。
 * 并发写入仍可能让实际行数超过估算值，所以只在事务外作为**前置闸门**使用；
 * 事务内以驱动回报的真实 `affectedRows` 为准。
 */
async function estimateAffectedRows(
  connection: any,
  sql: string,
  timeoutMs: number,
): Promise<number | undefined> {
  const tokens = scanTokens(sql, 'mysql')
  if (tokens.length === 0) return undefined
  const first = tokens[0].word
  if (first === 'INSERT' || first === 'REPLACE') {
    const values = findTopLevelWord(tokens, 'VALUES')
    if (values !== undefined) return countValueTuples(sql.slice(values.end))
    const select = findTopLevelWord(tokens, 'SELECT')
    if (select === undefined) return undefined
    // `ON DUPLICATE KEY UPDATE` / MariaDB 的 `RETURNING` 会让影响行数口径变化。
    if (hasTopLevelWord(tokens, 'ON') || hasTopLevelWord(tokens, 'DUPLICATE') || hasTopLevelWord(tokens, 'RETURNING')) {
      return undefined
    }
    const body = sql.slice(select.start).trim()
    if (body === '') return undefined
    return await countRowsOf(
      connection,
      `SELECT COUNT(*) AS dsh_affected FROM (${body}) AS dsh_estimate`,
      timeoutMs,
    )
  }
  if (first === 'UPDATE') {
    if (hasTopLevelWord(tokens, 'JOIN') || hasTopLevelWord(tokens, 'LIMIT') || hasTopLevelWord(tokens, 'RETURNING')) {
      return undefined
    }
    const set = findTopLevelWord(tokens, 'SET')
    if (set === undefined) return undefined
    const table = sql.slice(tokens[0].end, set.start).trim()
    if (!isSimpleTableRef(table)) return undefined
    const where = findTopLevelWord(tokens, 'WHERE')
    if (where !== undefined && hasTopLevelWord(tokens, 'ORDER')) return undefined
    const condition = where === undefined ? '' : ` ${sql.slice(where.start).trim()}`
    return await countRowsOf(connection, `SELECT COUNT(*) AS dsh_affected FROM ${table}${condition}`, timeoutMs)
  }
  if (first === 'DELETE') {
    if (hasTopLevelWord(tokens, 'JOIN') || hasTopLevelWord(tokens, 'USING') || hasTopLevelWord(tokens, 'LIMIT')) {
      return undefined
    }
    const where = findTopLevelWord(tokens, 'WHERE')
    if (where !== undefined && hasTopLevelWord(tokens, 'ORDER')) return undefined
    const anchor = findTopLevelWord(tokens, 'FROM') ?? tokens[0]
    const table = sql.slice(anchor.end, where?.start ?? sql.length).trim()
    if (!isSimpleTableRef(table)) return undefined
    const condition = where === undefined ? '' : ` ${sql.slice(where.start).trim()}`
    return await countRowsOf(connection, `SELECT COUNT(*) AS dsh_affected FROM ${table}${condition}`, timeoutMs)
  }
  return undefined
}

/**
 * `MULTI_ROW_AFFECTED` 的两种语义要用 hint 分开。
 *
 * 同一个错误码还表示「写操作命中的主键不唯一」（宿主行写路径），如果 hint 只说
 * 「缩小 WHERE」，调用方会往错误方向修；反之亦然。
 */
const MULTI_ROW_HINT = '该错误码有两种语义，按本条消息处置：影响行数超过单次上限'
  + '（缩小 WHERE 范围、拆分执行，或改用事务以便超限回滚）；主键定位不唯一命中多行'
  + '（修正 key / WHERE 条件，不要当成行数超限）。'

/** 构造影响行数超限错误。 */
function multiRowAffectedError(
  message: string,
  options: { hint?: string; detail?: string } = {},
): DbError {
  return new DbError('MULTI_ROW_AFFECTED', message, {
    hint: options.hint ?? MULTI_ROW_HINT,
    ...(options.detail === undefined ? {} : { detail: options.detail }),
  })
}

/**
 * 给连接挂一个「吞掉后续 error」的空监听（每个连接最多一个）。
 *
 * mysql2 废弃连接、或原始 query 出错后可能再发 'error'；没有监听者时 Node 会抛进程级未捕获异常。
 * 用标记位保证只挂一次，避免连接复用后监听器越积越多（11 个就会触发 MaxListenersExceededWarning）。
 */
function ensureQuietErrorListener(emitter: any): void {
  if (emitter === undefined || typeof emitter.on !== 'function' || emitter.__dshQuietError === true) return
  try {
    emitter.on('error', () => {})
    emitter.__dshQuietError = true
  } catch {
    // 忽略。
  }
}

/**
 * 真正中断在途查询。
 *
 * mysql2@3.26.6 的 `Connection#destroy()` 只是 `close()`（`lib/base/connection.js:1056`：
 * `stream.end()` 半关闭），不发送 COM_QUIT、也不打断已经发出的命令 —— 服务端会继续把语句跑完，
 * `await` 要等结果才 settle。真正的中断必须销毁底层 socket：promise 包装连接是
 * `connection.connection.stream`（`lib/pool_connection.js` 里 `this.connection = 核心 Connection`）。
 *
 * 顺序很关键：**先销毁 socket，不能先调 `connection.destroy()`**。`close()` 会把 `_closing` 置 true，
 * 而 socket 的 `close` 事件处理器在 `_closing` 为 true 时直接 return（`lib/base/connection.js:137`），
 * 在途命令就永远不 settle（只能等查询超时）。socket 销毁后再用 mysql2 内部的
 * `PoolConnection._removeFromPool()`（`lib/pool_connection.js:66`）把连接从池里摘掉：它只清引用、
 * 不会 set `_closing`，池的 `releaseConnection()` 会走「已移除」分支，不会把连接放回空闲列表。
 * 这条连接不会再被复用。
 */
function hardAbortConnection(connection: any): void {
  const core = connection?.connection ?? connection
  const stream = core?.stream ?? core?.connection?.stream ?? connection?.stream
  let socketDestroyed = false
  if (stream !== undefined && typeof stream.destroy === 'function') {
    try {
      stream.destroy()
      socketDestroyed = true
    } catch {
      // 已销毁时忽略。
    }
  }
  // 丢弃中的连接可能再触发一次 'error'；挂一个（每连接仅一次的）空监听，避免无监听导致进程级未捕获异常。
  ensureQuietErrorListener(core !== undefined && core !== connection ? core : undefined)
  try {
    if (typeof core?._removeFromPool === 'function') {
      core._removeFromPool()
      return
    }
  } catch {
    // 私有方法在其它版本可能不存在，退回公开 destroy()。
  }
  if (!socketDestroyed) {
    try {
      connection?.destroy?.()
    } catch {
      // 已断开时忽略。
    }
  }
}

/** 流式读取一条语句的结果。 */
interface StreamedStatement {
  rows: unknown[][]
  fields: unknown
  affectedRows: number
  hasMore: boolean
  /** 是否返回过行（区分 SELECT 与 INSERT/UPDATE/DDL）。 */
  rowResult: boolean
}

/**
 * 用 mysql2 原始连接的 `stream()` 读取一条语句。
 *
 * 返回 `undefined` 表示当前连接没有可用的原始连接（测试替身 / 旧版驱动），调用方走缓冲路径。
 * `maxRows` 命中时调用 `abort()` 真中断并返回 `hasMore: true`，不会把半截结果当完整结果。
 */
function tryStreamStatement(
  connection: any,
  sql: string,
  params: unknown[] | undefined,
  timeoutMs: number,
  maxRows: number,
  abort: () => void,
): Promise<StreamedStatement> | undefined {
  const raw = connection?.connection
  const hasParams = params !== undefined && params.length > 0
  if (typeof raw?.query !== 'function') return undefined
  if (hasParams && typeof raw.execute !== 'function') return undefined

  return new Promise<StreamedStatement>((resolve, reject) => {
    const rows: unknown[][] = []
    let fields: unknown
    let affectedRows = 0
    let hasMore = false
    let rowResult = false
    let settled = false
    let handle: any
    // 原始 query（不带回调）出错时 mysql2 不会回调命令，而是把错误发到连接的 'error' 事件
    // （lib/base/connection.js `_notifyError`：命令没有 onResult 就 bubbleErrorToConnection）。
    // 只听 stream 的 'error' 会在取消 / 断连时永远不 settle，所以同时监听连接错误。
    const onConnectionError = (error: unknown): void => finish(error)
    const finish = (error?: unknown): void => {
      if (settled) return
      settled = true
      try {
        raw.removeListener?.('error', onConnectionError)
        // 提前清掉 mysql2 的查询超时定时器：网络中断不会走 done()，不清会白占事件循环到 timeoutMs
        // （默认 30s），也会在之后触发一次无意义的超时处理。
        if (handle?.queryTimeout !== undefined && handle?.queryTimeout !== null) {
          clearTimeout(handle.queryTimeout)
          handle.queryTimeout = null
        }
      } catch {
        // 忽略。
      }
      ensureQuietErrorListener(raw)
      if (error === undefined) resolve({ rows, fields, affectedRows, hasMore, rowResult })
      else reject(error)
    }
    // 连接级别的兜底空监听只挂一次；本请求的错误监听在 finish 时移除。
    ensureQuietErrorListener(raw)
    try {
      raw.on?.('error', onConnectionError)
    } catch {
      // 忽略。
    }
    try {
      handle = hasParams
        ? raw.execute({ sql, values: params, timeout: timeoutMs, rowsAsArray: true })
        : raw.query({ sql, timeout: timeoutMs, rowsAsArray: true })
    } catch (error) {
      finish(error)
      return
    }
    // 命令对象本身可能发 'error'；stream() 会接管错误，但销毁后命令仍可能再抛一次。
    handle.on('error', () => {})
    handle.on('fields', (value: unknown) => {
      fields = value
      // 有字段列表就是结果集（哪怕 0 行）；INSERT/UPDATE/DDL 的 fields 是 undefined。
      if (Array.isArray(value)) rowResult = true
    })
    const stream = handle.stream()
    stream.on('data', (row: unknown) => {
      if (settled) return
      if (Array.isArray(row)) {
        if (rows.length >= maxRows) {
          // 已经读满：真中断，不再接收后续行。
          hasMore = true
          abort()
          finish()
          return
        }
        rows.push(row as unknown[])
        return
      }
      // 非结果集（INSERT/UPDATE/DDL）的 ResultSetHeader。
      if (row !== null && typeof row === 'object') {
        const affected = (row as { affectedRows?: unknown }).affectedRows
        if (typeof affected === 'number') affectedRows = affected
      }
    })
    stream.on('error', (error: unknown) => finish(error))
    stream.on('end', () => finish())
  })
}

/** 引号：`USE` 的库名用反引号，内部反引号双写。 */
function quoteMysqlIdentifier(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``
}

/**
 * 元数据列表的硬上限：正常库远达不到；命中时说明被截断。
 *
 * 已知限制：`TableInfo[]` / `DatabaseInfo[]` 的契约（`protocol.ts`）没有截断字段，本轮不改契约，
 * 所以超过 10000 个对象时结果仍会被静默截断、调用方拿不到标志。选 10000 而不是无限，
 * 是为了给 information_schema 全量查询一个上界（几万张表时单次 `listTables` 的 JSON 也会很大）。
 */
const MYSQL_TABLE_LIMIT = 10000
const MYSQL_DATABASE_LIMIT = 10000

/** 把流式读取结果转成 StatementResult。 */
function streamedStatementResult(
  index: number,
  streamed: StreamedStatement,
  durationMs: number,
  maxRows: number,
): StatementResult {
  if (!streamed.rowResult) {
    return { index, ok: true, affectedRows: streamed.affectedRows, durationMs }
  }
  const result = buildResult(streamed.rows, columnsFromMysqlFields(streamed.fields), {
    maxRows,
    durationMs,
    hasMore: streamed.hasMore,
  })
  return {
    index,
    ok: true,
    columns: result.columns,
    rows: result.rows,
    rowCount: result.rowCount,
    truncated: result.truncated,
    ...(result.hasMore === true ? { hasMore: true } : {}),
    durationMs: result.durationMs,
  }
}

/** 把 mysql2 的查询结果转成 StatementResult（缓冲路径）。 */
function statementResultOf(
  index: number,
  raw: unknown,
  fields: unknown,
  durationMs: number,
  maxRows: number,
): StatementResult {
  if (Array.isArray(raw)) {
    const result = buildResult(raw as unknown[][], columnsFromMysqlFields(fields), { maxRows, durationMs })
    return {
      index,
      ok: true,
      columns: result.columns,
      rows: result.rows,
      rowCount: result.rowCount,
      truncated: result.truncated,
      ...(result.hasMore === true ? { hasMore: true } : {}),
      durationMs: result.durationMs,
    }
  }
  const affected = typeof (raw as { affectedRows?: unknown })?.affectedRows === 'number'
    ? (raw as { affectedRows: number }).affectedRows
    : 0
  return { index, ok: true, affectedRows: affected, durationMs }
}

/**
 * 连接上是否仍有进行中的事务。
 *
 * mysql2 核心连接在每个 OK / EOF 包后把服务端状态位写进 `connection.serverStatus`
 * （`lib/packets/resultset_header.js`、`lib/commands/query.js`）；`SERVER_STATUS_IN_TRANS = 1`
 * （`lib/constants/server_status.js`）。MySQL 没有 `@@in_transaction`（26.10 实测 Unknown system
 * variable），所以用这个标志位。假驱动没有该字段时返回 false（不改变既有测试行为）。
 */
function hasOpenTransaction(connection: any): boolean {
  const status = connection?.connection?.serverStatus ?? connection?.serverStatus
  return typeof status === 'number' && (status & 1) !== 0
}

/** 创建 MySQL 适配器。 */
export function createMysqlAdapter(record: ConnectionRecord, deps: DriverDeps = {}): DriverAdapter {
  const endpoint = resolveNetworkEndpoint(record)
  const now = deps.now ?? Date.now
  let poolPromise: Promise<any> | undefined
  /** 是否仍在尝试 TLS；prefer 只在服务器不支持 TLS 时回落一次明文。 */
  let tlsEnabled = endpoint.sslMode !== 'disable'
  let closed = false
  /**
   * verify-full 专用：池 → 它用的 ssl 配置对象，以及已经通过「完整握手 + 证书身份校验」的 ssl 配置。
   * mysql2 的 TLS session 缓存按 ssl 对象区分；TLS 1.3 续用 session 时不再发送证书
   * （`getPeerCertificate()` 为空），只有确认过身份的 ssl 配置的续用连接才能放行。
   */
  const sslConfigOfPool = new WeakMap<object, object>()
  const verifiedSslConfigs = new WeakSet<object>()

  const loadDriver = async (): Promise<any> => {
    if (deps.loadMysql !== undefined) return await deps.loadMysql()
    return await import('mysql2/promise')
  }

  const getPool = async (): Promise<any> => {
    if (closed) throw new DbError('CONNECTION_FAILED', '连接已关闭')
    if (poolPromise === undefined) {
      poolPromise = (async () => {
        let mysql: any
        try {
          mysql = await loadDriver()
        } catch (error) {
          throw new DbError(
            'DRIVER_UNAVAILABLE',
            '缺少 mysql2 驱动：在插件仓库根目录执行 pnpm install 后重试',
            { detail: error instanceof Error ? error.message : String(error) },
          )
        }
        const options: Record<string, unknown> = {
          host: endpoint.host,
          port: endpoint.port,
          user: endpoint.username,
          password: endpoint.password,
          database: endpoint.database,
          connectTimeout: CONNECT_TIMEOUT_MS,
          connectionLimit: 4,
          waitForConnections: true,
          queueLimit: 8,
          dateStrings: true,
          supportBigNumbers: true,
          bigNumberStrings: true,
          decimalNumbers: false,
          multipleStatements: false,
          charset: 'utf8mb4',
        }
        if (tlsEnabled) {
          // prefer / require：只加密，不校验证书；verify-full：校验证书链与主机名。
          // 主机名对 IP 字面量的校验由 acquireConnection 用 node:tls 按真实 host 复核（见 verifyPeerIdentity）。
          options.ssl = endpoint.sslMode === 'verify-full'
            ? { rejectUnauthorized: true, verifyIdentity: true }
            : { rejectUnauthorized: false }
        } else {
          // 明文连接（disable，以及 prefer 回落明文）下 caching_sha2_password 的完整认证需要向服务端
          // 索取 RSA 公钥：mysql2 默认禁止自动取公钥，遇到冷缓存（服务重启 / FLUSH PRIVILEGES 后）
          // 会直接 PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED，表现为「明文连接认证失败」。这里显式允许：
          // 代价是明文连接上公钥可被中间人替换（密码可被其解密）；本插件的 prefer / require 本来
          // 就不校验证书，disable 是用户显式选择明文，与既有威胁模型一致。require / verify-full
          // 走 TLS，不设置该项。
          options.allowPublicKeyRetrieval = true
        }
        try {
          const pool = mysql.createPool(options)
          if (tlsEnabled && endpoint.sslMode === 'verify-full') {
            sslConfigOfPool.set(pool, options.ssl as object)
          }
          return pool
        } catch (error) {
          throw wrapDriverError(error)
        }
      })()
    }
    try {
      return await poolPromise
    } catch (error) {
      poolPromise = undefined
      throw wrapDriverError(error)
    }
  }

  /** 丢弃一个池（失败 / 回落时调用），错误不影响调用方。 */
  const dropPool = async (pool: any): Promise<void> => {
    try {
      await pool.end()
    } catch {
      // 池已结束时忽略。
    }
  }

  /** 回落前清掉 TLS 池缓存：只清理仍指向该池的那个 promise。 */
  const resetPool = (pool: any): void => {
    const current = poolPromise
    poolPromise = undefined
    if (current === undefined) {
      void dropPool(pool)
      return
    }
    void current.then(value => (value === pool ? dropPool(value) : Promise.resolve())).catch(() => undefined)
  }

  /**
   * verify-full：拿到连接后按真实 endpoint.host 再校验一次对端证书身份。
   *
   * mysql2@3.26.6 在 host 是 IP 字面量时不会把 host 交给 TLS 身份校验：`lib/base/connection.js`
   * 里 `Net.isIP(host)` 为真时 servername=undefined，而 `Tls.connect` 拿到的是已有 socket、没传 host，
   * Node 就用默认主机名 "localhost" 调 checkServerIdentity。结果「只签给 localhost 的证书」连任意
   * IP 都能过 verify-full，只带 IP SAN 的证书反而会被拒。证书链仍由 mysql2 的 rejectUnauthorized
   * 校验；这里只补「按 endpoint.host 校验身份」。
   *
   * TLS 1.3 续用 session 时不带证书、getPeerCertificate() 为空：只有该 ssl 配置此前出现过
   * 「完整握手 + 身份校验通过」的连接才放行续用（mysql2 的 session 缓存键含 host:port）。
   * 校验失败 / 无法校验时销毁连接并重建池（新 ssl 对象 = 新 session 缓存），绝不回落明文。
   */
  const verifyPeerIdentity = (pool: any, connection: any): void => {
    const sslConfig = sslConfigOfPool.get(pool)
    const stream = connection?.connection?.stream ?? connection?.stream
    const fail = (message: string, detail: string): never => {
      if (sslConfig !== undefined) verifiedSslConfigs.delete(sslConfig)
      hardAbortConnection(connection)
      resetPool(pool)
      throw new DbError('CONNECTION_FAILED', message, {
        detail,
        hint: '检查连接的主机名 / IP 是否在服务器证书的 SAN 里；或把 SSL 模式改为 require（加密但不校验证书）。',
      })
    }
    if (typeof stream?.getPeerCertificate !== 'function') {
      // 测试替身（通过 deps.loadMysql 注入的假驱动）没有 TLS socket，读不到证书也证明不了
      // 任何事；生产驱动（默认动态 import mysql2/promise）走到这里说明连接不是 TLS，fail-closed。
      if (deps.loadMysql !== undefined) return
      fail('TLS 证书校验失败：连接不是 TLS，已拒绝该连接。', '连接流没有 getPeerCertificate：mysql2 没有完成 TLS 升级')
    }
    const certificate = stream.getPeerCertificate(true)
    const readable = certificate !== null && typeof certificate === 'object' && Object.keys(certificate).length > 0
    if (readable) {
      const identityError = checkServerIdentity(endpoint.host, certificate)
      if (identityError !== undefined) {
        fail('TLS 证书校验失败：证书与连接主机名不匹配，已拒绝连接。', identityError.message)
      }
      if (sslConfig !== undefined) verifiedSslConfigs.add(sslConfig)
      return
    }
    // 读不到证书：只接受「已校验过身份的 ssl 配置」上的 TLS session 续用。
    if (stream?.isSessionReused?.() === true && sslConfig !== undefined && verifiedSslConfigs.has(sslConfig)) return
    fail(
      'TLS 证书校验失败：无法读取服务器证书，已拒绝连接。',
      '连接没有对端证书，且该连接池没有校验通过的完整握手（不允许用 TLS session 续用绕过身份校验）',
    )
  }

  /** 从池里借一条连接；prefer 模式下证书之外的不支持 TLS 错误回落一次明文。 */
  const acquireConnection = async (): Promise<any> => {
    const pool = await getPool()
    try {
      const connection = await pool.getConnection()
      if (endpoint.sslMode === 'verify-full') verifyPeerIdentity(pool, connection)
      return connection
    } catch (error) {
      if (endpoint.sslMode !== 'prefer' || !isTlsUnsupportedError(error)) throw error
      if (tlsEnabled) {
        // 只回落一次：标记后重建不加密的池。
        tlsEnabled = false
        resetPool(pool)
      }
      const plain = await getPool()
      return await plain.getConnection()
    }
  }

  /** 查询 / 操作超时后连接不能回池：标记后统一 destroy。 */
  const isTimeoutFailure = (error: unknown): boolean => {
    const wrapped = wrapDriverError(error)
    if (wrapped.code === 'TIMEOUT') return true
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase()
    return message.includes('inactivity timeout') || message.includes('query inactivity timeout')
  }

  /**
   * 服务端 KILL QUERY（best-effort）。
   *
   * 只销毁客户端 socket 时，MySQL 的 SLEEP / 长查询线程不会立刻发现对端已断开，会继续跑完 ——
   * 取消后服务端仍有残留查询。这里用一个独立池连接发 `KILL QUERY <threadId>` 显式杀掉语句
   * （同一账号可杀自己的线程，权限不足时静默忽略）。与 socket 销毁并行发出，不阻塞取消返回。
   */
  const killRemoteQuery = (threadId: unknown): Promise<void> => {
    if (typeof threadId !== 'number' || !Number.isSafeInteger(threadId) || threadId <= 0) return Promise.resolve()
    return (async () => {
      let killer: any
      try {
        const pool = await getPool()
        killer = await pool.getConnection()
        await killer.query(`KILL QUERY ${threadId}`)
      } catch {
        // 权限不足 / 线程已结束：忽略，客户端 socket 已经销毁。
      } finally {
        try {
          killer?.release()
        } catch {
          // 忽略。
        }
      }
    })()
  }

  const threadIdOf = (connection: any): unknown => (connection?.connection ?? connection)?.threadId

  /**
   * 放弃一条连接：先发服务端 KILL QUERY，再销毁客户端 socket 并把连接摘出池。
   *
   * `waitKillMs > 0` 时等 KILL 落地（或到预算）再 resolve。超时路径用它保证调用方拿到 TIMEOUT 时
   * 服务端语句已经终止 —— 否则 KILL 是异步的，紧跟着采样 processlist 还能看到残留查询。
   */
  const abandonConnection = (connection: any, waitKillMs = 0): Promise<void> => {
    const kill = killRemoteQuery(threadIdOf(connection))
    hardAbortConnection(connection)
    if (waitKillMs <= 0) return Promise.resolve()
    return new Promise<void>(resolve => {
      let timer: NodeJS.Timeout | undefined
      const done = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        resolve()
      }
      timer = setTimeout(done, waitKillMs)
      void kill.then(done, done)
    })
  }

  const query = async (
    sql: string,
    params: unknown[] | undefined,
    maxRows: number,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<ResultSet> => {
    const started = now()
    let connection: any
    try {
      connection = await acquireConnection()
    } catch (error) {
      throw wrapDriverError(error)
    }
    let destroyed = false
    const destroy = (): void => {
      if (destroyed) return
      destroyed = true
      void abandonConnection(connection)
    }
    const onAbort = (): void => {
      destroy()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const streamed = tryStreamStatement(connection, sql, params, timeoutMs, maxRows, destroy)
      if (streamed !== undefined) {
        const outcome = await streamed
        if (signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
        return buildResult(outcome.rows, columnsFromMysqlFields(outcome.fields), {
          maxRows,
          durationMs: now() - started,
          hasMore: outcome.hasMore,
          ...(outcome.rowResult ? {} : { affectedRows: outcome.affectedRows }),
        })
      }
      if (params !== undefined && params.length > 0) {
        // mysql2 的 execute 默认返回对象行；buildResult 需要数组行，显式要求数组。
        const [rows, fields] = await connection.execute({
          sql,
          values: params,
          timeout: timeoutMs,
          rowsAsArray: true,
        })
        if (!Array.isArray(rows)) {
          return buildResult([], [], {
            maxRows,
            durationMs: now() - started,
            affectedRows: typeof rows?.affectedRows === 'number' ? rows.affectedRows : 0,
          })
        }
        return buildResult(rows as unknown[][], columnsFromMysqlFields(fields), {
          maxRows,
          durationMs: now() - started,
        })
      }
      const [rows, fields] = await connection.query({ sql, timeout: timeoutMs, rowsAsArray: true })
      if (!Array.isArray(rows)) {
        return buildResult([], [], {
          maxRows,
          durationMs: now() - started,
          affectedRows: typeof rows?.affectedRows === 'number' ? rows.affectedRows : 0,
        })
      }
      return buildResult(rows as unknown[][], columnsFromMysqlFields(fields), {
        maxRows,
        durationMs: now() - started,
      })
    } catch (error) {
      if (signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      if (isTimeoutFailure(error)) {
        // 超时：等 KILL 落地（最多 250ms），保证返回 TIMEOUT 时服务端语句已被终止。
        if (!destroyed) {
          destroyed = true
          await abandonConnection(connection, 250)
        }
      }
      throw wrapDriverError(error)
    } finally {
      signal?.removeEventListener('abort', onAbort)
      // 中断路径由 hardAbortConnection 把连接摘出池；这里只需要归还正常完成的连接。
      if (!destroyed) {
        try {
          connection.release()
        } catch {
          // 连接已被销毁时 release 会抛错，忽略。
        }
      }
    }
  }

  const runStatements = async (options: RunStatementsOptions): Promise<StatementResult[]> => {
    let connection: any
    try {
      connection = await acquireConnection()
    } catch (error) {
      throw wrapDriverError(error)
    }
    const results: StatementResult[] = []
    let failed = false
    let destroyed = false
    /** 是否执行过会话级语句（USE/SET/LOCK/临时表/用户变量/命名锁）：连接不能还回池。 */
    let sessionDirty = false
    /**
     * 连接首次使用时的会话基线。执行前后各比对一次：任何词法扫描漏判的会话变化
     * （可执行注释里的 `USE` / `SET`、存储例程里的 `SET SESSION` 等）都会在这里暴露，
     * 不一致就销毁而不是还回池（A-4 第二层）。
     *
     * 在「请求显式切库」的 `USE` 之后才采基线，归还时也在切回默认库之前比对：
     * 这样基线里记录的是本次请求的目标库，不会把宿主自己发起的切库当成会话污染。
     */
    let sessionBaseline: MysqlSessionBaseline | undefined
    /** readOnly 单独使用时也要开事务，保证语句跑在只读事务里。 */
    const transactional = options.useTransaction || options.readOnly === true
    /** 请求里显式指定的库与连接默认库不同：执行前 USE，结束后切回默认库。 */
    const targetDatabase = options.database
    const switchedDatabase = targetDatabase !== undefined && targetDatabase !== endpoint.database
    /**
     * 只有单语句请求才用「读满即真中断」的流式路径：多语句脚本（`data.script`）在事务里，
     * 中途销毁连接会把事务一起丢掉（未提交的写入全部回滚、后续语句失败），所以保持缓冲读取。
     */
    const streamTruncation = options.statements.length === 1
    /**
     * 影响行数上限的两条路径：
     * - 事务内：执行后按驱动回报的真实 `affectedRows` 累计，超限立即回滚并抛
     *   `MULTI_ROW_AFFECTED`；
     * - 事务外（`useTransaction:false`）：已经提交、无法回滚，必须在执行**前**用
     *   `SELECT COUNT(*)` 估算，估算不出来就 fail-closed 拒绝（事后报错是假安全）。
     */
    const affectedLimit = options.maxAffectedRows
    const enforceAffectedLimit = affectedLimit !== undefined && transactional
    let affectedTotal = 0
    const destroy = (): void => {
      if (destroyed) return
      destroyed = true
      void abandonConnection(connection)
    }
    const onAbort = (): void => {
      destroy()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (switchedDatabase) {
        // 切库失败必须报错：静默用默认库会把写语句打到错误的库。
        try {
          await connection.query(`USE ${quoteMysqlIdentifier(targetDatabase)}`)
        } catch (error) {
          const wrapped = wrapDriverError(error)
          throw new DbError(
            wrapped.code,
            `切换到数据库 ${targetDatabase} 失败：${wrapped.message}`,
            { ...(wrapped.detail === undefined ? {} : { detail: wrapped.detail }) },
          )
        }
      }
      sessionBaseline = await establishSessionBaseline(connection)
      if (transactional) {
        if (options.readOnly === true) await connection.query('START TRANSACTION READ ONLY')
        else await connection.beginTransaction()
      }
      if (affectedLimit !== undefined && !transactional) {
        // 事务外无法回滚：先把要执行的写语句按 SELECT COUNT(*) 估算一遍，超限或无法估算
        // 都在执行前拒绝（一条都不会落到库里）。
        let estimatedTotal = 0
        for (const statement of options.statements) {
          if (!appearsToAffectRows(scanTokens(statement.sql, 'mysql'))) continue
          const estimate = await estimateAffectedRows(connection, statement.sql, options.timeoutMs)
          if (estimate === undefined) {
            throw multiRowAffectedError(
              '当前语句可能在执行期按行改写数据，且无法在执行前可靠估算影响行数：已拒绝执行，未修改数据。',
              {
                hint: '该错误码有两种语义：影响行数超过单次上限（改用事务执行，让超限时可在事务内回滚；'
                  + '或缩小 WHERE 范围 / 拆分为可估算的单表 UPDATE、DELETE、INSERT … VALUES / SELECT）；'
                  + '主键定位不唯一命中多行（修正 key，不要当成行数超限）。CALL、多表 UPDATE、'
                  + 'INSERT … ON DUPLICATE KEY 等无法在执行前计数，会一律跳过执行。',
                detail: `maxAffectedRows=${affectedLimit}`,
              },
            )
          }
          estimatedTotal += estimate
          if (estimate > affectedLimit || estimatedTotal > affectedLimit) {
            throw multiRowAffectedError(
              `预估将影响约 ${estimatedTotal} 行，超过单次上限 ${affectedLimit} 行：已在执行前拒绝，库内没有留下本次变更。`,
              {
                hint: '该错误码有两种语义：影响行数超过单次上限（缩小 WHERE 范围、拆分执行，'
                  + '或改用事务以便超限时回滚）；主键定位不唯一命中多行（修正 key）。这里属于前者。',
                detail: `estimatedAffectedRows=${estimatedTotal}, maxAffectedRows=${affectedLimit}`,
              },
            )
          }
        }
      }
      for (let index = 0; index < options.statements.length; index += 1) {
        if (options.signal?.aborted === true) {
          failed = true
          break
        }
        const statement = options.statements[index]
        // 会话级命令即使报错也可能已经生效一半，先标记，收尾时直接销毁连接。
        // 可执行注释（/*! … */）、CALL、未知函数调用同样按会话脏处理：词法扫描看不见
        // 注释 / 例程体里的 USE、SET、@x := …，不能依赖它。
        if (statementLeavesSessionDirty(statement.sql)) sessionDirty = true
        const started = now()
        try {
          const streamed = streamTruncation
            ? tryStreamStatement(connection, statement.sql, statement.params, options.timeoutMs, options.maxRows, destroy)
            : undefined
          if (streamed !== undefined) {
            const outcome = await streamed
            const result = streamedStatementResult(index, outcome, now() - started, options.maxRows)
            results.push(result)
            affectedTotal += result.affectedRows ?? 0
          } else if (statement.params !== undefined && statement.params.length > 0) {
            const [raw, fields] = await connection.execute({
              sql: statement.sql,
              values: statement.params,
              timeout: options.timeoutMs,
              rowsAsArray: true,
            })
            const result = statementResultOf(index, raw, fields, now() - started, options.maxRows)
            results.push(result)
            affectedTotal += result.affectedRows ?? 0
          } else {
            const [raw, fields] = await connection.query({
              sql: statement.sql,
              timeout: options.timeoutMs,
              rowsAsArray: true,
            })
            const result = statementResultOf(index, raw, fields, now() - started, options.maxRows)
            results.push(result)
            affectedTotal += result.affectedRows ?? 0
          }
        } catch (error) {
          const wrapped = wrapDriverError(error)
          results.push({
            index,
            ok: false,
            error: { code: wrapped.code, message: wrapped.message },
            durationMs: now() - started,
          })
          // 与 PostgreSQL 一致：事务里任一条失败就整体回滚，除非调用方明确要求继续。
          failed = true
          if (isTimeoutFailure(error) && !destroyed) {
            // 超时：等 KILL 落地（最多 250ms），保证超时结果返回时服务端语句已被终止。
            destroyed = true
            await abandonConnection(connection, 250)
          }
          if (options.stopOnError || destroyed) break
        }
        if (
          enforceAffectedLimit
          && affectedLimit !== undefined
          && affectedTotal > affectedLimit
        ) {
          // 事务内已执行完、尚未提交：回滚后抛错，库内不留下本次变更。
          failed = true
          let rolledBack = true
          try {
            await connection.rollback()
          } catch {
            rolledBack = false
            destroy()
          }
          throw multiRowAffectedError(
            rolledBack
              ? `本次操作累计影响 ${affectedTotal} 行，超过单次上限 ${affectedLimit} 行：已在事务内回滚，库内没有留下本次变更。`
              : `本次操作累计影响 ${affectedTotal} 行，超过单次上限 ${affectedLimit} 行；回滚失败、连接已断开，请复核库内数据。`,
            {
              hint: '该错误码有两种语义：影响行数超过单次上限（缩小 WHERE 范围、拆分执行，或分批提交）；'
                + '主键定位不唯一命中多行（修正 key）。这里属于前者。',
              ...(rolledBack ? {} : { detail: `affectedRows=${affectedTotal}, maxAffectedRows=${affectedLimit}` }),
            },
          )
        }
        if (!transactional && affectedLimit !== undefined && affectedTotal > affectedLimit) {
          // 事务外已经提交：估算被并发写入突破时只能如实上报「已执行、无法回滚」。
          throw multiRowAffectedError(
            `本次操作累计影响 ${affectedTotal} 行，超过单次上限 ${affectedLimit} 行：语句已在事务外执行并提交，无法回滚，请复核库内数据。`,
            {
              hint: '该错误码有两种语义：影响行数超过单次上限（下次改用事务执行，超限即可回滚）；'
                + '主键定位不唯一命中多行（修正 key）。这里属于前者，且本次变更已经落库。',
              detail: `affectedRows=${affectedTotal}, maxAffectedRows=${affectedLimit}, irreversible=true`,
            },
          )
        }
      }
      if (transactional && !destroyed) {
        if (failed || options.signal?.aborted === true) await connection.rollback()
        else await connection.commit()
      }
      // useTransaction:false 的脚本里显式 BEGIN / START TRANSACTION 却没有 COMMIT（或 SET autocommit=0
      // 留下隐式事务）：插件没有常驻会话，这个事务不能留给下一个请求。finally 里的收尾 ROLLBACK
      // 会把变更撤掉，不能返回 ok:true 却让数据悄悄消失 —— 先回滚，脚本本身没失败时明确报错。
      // 与 PostgreSQL 的 getTransactionStatus() 检查同口径（'T' / 'E' → ROLLBACK + QUERY_FAILED）。
      if (!destroyed && hasOpenTransaction(connection)) {
        let rolledBack = true
        try {
          await connection.query('ROLLBACK')
        } catch {
          rolledBack = false
          destroy()
        }
        if (!failed) {
          throw new DbError(
            'QUERY_FAILED',
            rolledBack
              ? '脚本在未提交的事务中结束（BEGIN 之后没有 COMMIT）：已回滚，库内没有留下本次变更。'
              : '脚本在未提交的事务中结束（BEGIN 之后没有 COMMIT）；回滚失败、连接已断开，请复核库内数据。',
            { hint: '请在脚本里显式 COMMIT，或去掉 BEGIN 使用自动提交 / 默认的事务模式。' },
          )
        }
      }
      if (options.signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      return results
    } catch (error) {
      if (options.signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      throw wrapDriverError(error)
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      // 归还前先清掉可能残留的事务：脚本里的显式 BEGIN、autocommit=0 或失败的提交都可能留下它。
      if (!destroyed) {
        try {
          await connection.query('ROLLBACK')
        } catch {
          // 回滚失败说明连接状态已不可信，只能销毁。
          destroy()
        }
      }
      // 会话基线比对（A-4 第二层）：词法扫描漏判也要兜住。前后不一致、或归还前读不到基线，
      // 都说明连接状态不可信 —— 销毁而不是还回池。放在切回默认库之前比对：此时连接的库
      // 应当仍是本次请求的目标库（或未切库时的默认库）。
      if (!destroyed && sessionBaseline !== undefined) {
        const finalBaseline = await readSessionBaseline(connection)
        if (finalBaseline === undefined || !sameSessionBaseline(sessionBaseline, finalBaseline)) destroy()
      }
      // 切过库的连接要切回默认库才能回池；连接没有默认库时无法复位，只能销毁。
      if (!destroyed && switchedDatabase) {
        if (endpoint.database === undefined) {
          destroy()
        } else {
          try {
            await connection.query(`USE ${quoteMysqlIdentifier(endpoint.database)}`)
          } catch {
            destroy()
          }
        }
      }
      // 会话级语句（USE/SET/LOCK/临时表/用户变量/命名锁）无法用 ROLLBACK 复位，必须销毁连接而不是还回池。
      if (sessionDirty) destroy()
      if (!destroyed) {
        try {
          connection.release()
        } catch {
          // 忽略。
        }
      }
    }
  }

  return {
    type: 'mysql',

    async test(signal?: AbortSignal): Promise<TestResult> {
      const started = now()
      const result = await query('SELECT VERSION() AS version', undefined, 1, CONNECT_TIMEOUT_MS, signal)
      return {
        serverVersion: String(result.rows[0]?.[0] ?? ''),
        latencyMs: now() - started,
        ...(endpoint.database === undefined ? {} : { database: endpoint.database }),
      }
    },

    async listDatabases(): Promise<DatabaseInfo[]> {
      const result = await query('SHOW DATABASES', undefined, MYSQL_DATABASE_LIMIT, 15000, undefined)
      return result.rows
        .map(row => String(row[0] ?? ''))
        .filter(name => name !== '')
        .map(name => ({ name }))
    },

    async listSchemas(database?: string): Promise<SchemaInfo[]> {
      const name = database ?? endpoint.database
      return name === undefined ? [] : [{ name }]
    },

    async listTables(options: ListTablesOptions): Promise<TableInfo[]> {
      const database = options.database ?? endpoint.database
      if (database === undefined) {
        throw new DbError('INVALID_INPUT', '请先选择数据库', { field: 'database' })
      }
      const params: unknown[] = [database]
      let like = ''
      if (typeof options.like === 'string' && options.like.trim() !== '') {
        like = ' AND TABLE_NAME LIKE ?'
        params.push(options.like.trim())
      }
      const result = await query(
        'SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES'
        + ` WHERE TABLE_SCHEMA = ?${like} ORDER BY TABLE_NAME`,
        params,
        MYSQL_TABLE_LIMIT,
        15000,
        undefined,
      )
      return result.rows.map(row => ({
        name: String(row[0] ?? ''),
        kind: String(row[1] ?? '').toUpperCase().includes('VIEW') ? 'view' as const : 'table' as const,
        database,
      }))
    },

    async describe(options: DescribeOptions): Promise<TableDescription> {
      const database = options.database ?? endpoint.database
      if (database === undefined) {
        throw new DbError('INVALID_INPUT', '请先选择数据库', { field: 'database' })
      }
      const columnsResult = await query(
        'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT, ORDINAL_POSITION'
        + ' FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION',
        [database, options.table],
        2000,
        15000,
        undefined,
      )
      const indexesResult = await query(
        'SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME FROM information_schema.STATISTICS'
        + ' WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX',
        [database, options.table],
        2000,
        15000,
        undefined,
      )
      const foreignResult = await query(
        'SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME'
        + ' FROM information_schema.KEY_COLUMN_USAGE'
        + ' WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL'
        + ' ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION',
        [database, options.table],
        2000,
        15000,
        undefined,
      )
      const optionsResult = await query(
        'SELECT ENGINE, TABLE_COLLATION, TABLE_COMMENT, TABLE_TYPE FROM information_schema.TABLES'
        + ' WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
        [database, options.table],
        1,
        15000,
        undefined,
      )
      const indexes = new Map<string, { unique: boolean; primary: boolean; columns: string[] }>()
      for (const row of indexesResult.rows) {
        const name = String(row[0] ?? '')
        const unique = Number(row[1] ?? 1) === 0
        const entry = indexes.get(name) ?? { unique, primary: name === 'PRIMARY', columns: [] }
        entry.columns.push(String(row[2] ?? ''))
        indexes.set(name, entry)
      }
      const foreignKeys = new Map<string, { columns: string[]; refTable: string; refColumns: string[] }>()
      for (const row of foreignResult.rows) {
        const name = String(row[0] ?? '')
        const entry = foreignKeys.get(name) ?? { columns: [], refTable: String(row[2] ?? ''), refColumns: [] }
        entry.columns.push(String(row[1] ?? ''))
        entry.refColumns.push(String(row[3] ?? ''))
        foreignKeys.set(name, entry)
      }
      const optionRow = optionsResult.rows[0]
      return {
        columns: columnsResult.rows.map(row => ({
          name: String(row[0] ?? ''),
          dataType: String(row[1] ?? ''),
          nullable: String(row[2] ?? 'YES').toUpperCase() === 'YES',
          defaultValue: row[3] ?? null,
          key: columnKeyOfMysql(row[4]),
          extra: row[5] === undefined || row[5] === null ? undefined : String(row[5]),
          comment: row[6] === undefined || row[6] === null || row[6] === '' ? undefined : String(row[6]),
          position: Number(row[7] ?? 0),
        })),
        indexes: [...indexes.entries()].map(([name, value]) => ({
          name,
          unique: value.unique,
          primary: value.primary,
          columns: value.columns,
        })),
        foreignKeys: [...foreignKeys.entries()].map(([name, value]) => ({
          name,
          columns: value.columns,
          refTable: value.refTable,
          refColumns: value.refColumns,
        })),
        options: optionRow === undefined
          ? {}
          : {
            engine: optionRow[0] ?? null,
            collation: optionRow[1] ?? null,
            comment: optionRow[2] ?? null,
            tableType: optionRow[3] ?? null,
          },
      }
    },

    runStatements,

    async close(): Promise<void> {
      closed = true
      if (poolPromise === undefined) return
      try {
        const pool = await poolPromise
        await pool.end()
      } catch {
        // 关闭失败不改变插件卸载结果。
      }
      poolPromise = undefined
    },
  }
}
