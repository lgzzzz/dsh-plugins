/**
 * SQL 语句分类：read / write / dangerous。
 *
 * 规则刻意保守：识别不了的语句按 dangerous 处理（fail closed），
 * 锁读（FOR UPDATE / FOR SHARE / …）按 write 处理，
 * `EXPLAIN ANALYZE` 会真正执行语句，按 dangerous 处理；
 * 无 WHERE 的 UPDATE / DELETE、LOAD、只读语句里的副作用函数同样按 dangerous 处理。
 */

import {
  firstKeyword,
  hasMysqlExecutableComment,
  hasPhrase,
  hasUnterminatedQuotedRegion,
  keywordsOutsideQuotes,
  skipParentheses,
  skipWhitespaceAndComments,
  splitStatements,
  stripLeadingComments,
  type SqlDialect,
} from './tokenize.ts'

/** 语句类别。 */
export type StatementClass = 'read' | 'write' | 'dangerous'

/** 分类结果。 */
export interface ClassifiedStatement {
  text: string
  keyword: string
  class: StatementClass
}

/** 只读语句的首关键字。 */
const READ_KEYWORDS = new Set([
  'SELECT',
  'SHOW',
  'DESCRIBE',
  'DESC',
  'EXPLAIN',
  'VALUES',
  'TABLE',
  'PRAGMA',
  'WITH',
])

/** 写语句的首关键字。 */
const WRITE_KEYWORDS = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'REPLACE',
  'MERGE',
  'COPY',
  'UPSERT',
])

/** 危险语句的首关键字。 */
const DANGEROUS_KEYWORDS = new Set([
  'DROP',
  'TRUNCATE',
  'ALTER',
  'CREATE',
  'RENAME',
  'GRANT',
  'REVOKE',
  'ATTACH',
  'DETACH',
  'VACUUM',
  'REINDEX',
  'ANALYZE',
  'SET',
  'RESET',
  'USE',
  'LOCK',
  'UNLOCK',
  'BEGIN',
  'START',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'CALL',
  'DO',
  'FLUSH',
  'KILL',
  'SHUTDOWN',
  'OPTIMIZE',
  'REPAIR',
  'INSTALL',
  'UNINSTALL',
  'CLUSTER',
  // `LOAD DATA` / `LOAD XML`（MySQL）会把主机文件读进表，`LOAD 'lib'`（PG）加载共享库，
  // 都不该只用「允许写操作」就放行。
  'LOAD',
])

/** 只读语句里出现这些短语说明它会写文件。 */
const DANGEROUS_PHRASES: readonly (readonly string[])[] = [
  ['INTO', 'OUTFILE'],
  ['INTO', 'DUMPFILE'],
  ['OUTFILE'],
  ['DUMPFILE'],
]

/**
 * 只读语句里也会产生副作用的函数：命中即判 dangerous。
 *
 * 这些函数可以让「首关键字是 SELECT」的语句读宿主文件（`pg_read_file` / `LOAD_FILE`）、
 * 在另一个连接上执行任意 SQL（`dblink_exec`）、终止或重载服务端（`pg_terminate_backend`、
 * `pg_reload_conf`）、加锁（`pg_advisory_lock*`）、加载扩展（`load_extension`）。
 * 名单刻意保守：宁可多拦，也不把「SELECT 就一定无副作用」当成前提。
 */
const SIDE_EFFECT_FUNCTIONS = new Set([
  'PG_TERMINATE_BACKEND',
  'PG_CANCEL_BACKEND',
  'PG_RELOAD_CONF',
  'PG_READ_FILE',
  'PG_READ_BINARY_FILE',
  'PG_LS_DIR',
  'LO_IMPORT',
  'LO_EXPORT',
  'SET_CONFIG',
  'LOAD_FILE',
  'LOAD_EXTENSION',
  'FTS3_TOKENIZER',
  'SYS_EXEC',
  'SYS_EVAL',
])

/** 锁读短语：都会加行锁，按 write 处理（WITH 分支也要跑）。 */
const LOCKING_PHRASES: readonly (readonly string[])[] = [
  ['FOR', 'UPDATE'],
  ['FOR', 'NO', 'KEY', 'UPDATE'],
  ['FOR', 'SHARE'],
  ['FOR', 'NO', 'KEY', 'SHARE'],
  ['FOR', 'KEY', 'SHARE'],
  ['LOCK', 'IN', 'SHARE', 'MODE'],
  ['NOWAIT'],
  ['SKIP', 'LOCKED'],
]

/** EXPLAIN 的修饰词（不是被解释语句的首关键字）。 */
const EXPLAIN_MODIFIERS = new Set([
  'ANALYZE',
  'VERBOSE',
  'FORMAT',
  'COSTS',
  'BUFFERS',
  'WAL',
  'TIMING',
  'SUMMARY',
  'SETTINGS',
  'GENERIC_PLAN',
  'SERIALIZE',
  'MEMORY',
  'DIST',
  'FOR',
  'CONNECTION',
  'JSON',
  'TEXT',
  'XML',
  'TRADITIONAL',
  'TREE',
  'TRUE',
  'FALSE',
  'ON',
  'OFF',
  'EXTENDED',
  'PARTITIONS',
])

/** SQLite 只读 PRAGMA 白名单：不带参数或只带查询参数时无副作用。 */
const READ_ONLY_PRAGMAS = new Set([
  'table_info',
  'table_xinfo',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'database_list',
  'compile_options',
  'integrity_check',
  'quick_check',
  'encoding',
  'page_count',
  'page_size',
  'freelist_count',
  'collation_list',
  'function_list',
  'module_list',
  'pragma_list',
])

/**
 * 带括号参数仍然只读的 PRAGMA：`PRAGMA name(value)` 与 `PRAGMA name = value`
 * 在 SQLite 里语义相同，白名单只校验名字会把 `page_size(8192)` / `encoding('UTF-16le')`
 * 这类写操作判成 read。因此带参数时只放行真正只读的查询形态。
 */
const READ_ONLY_PRAGMA_CALLS = new Set([
  'table_info',
  'table_xinfo',
  'index_list',
  'index_info',
  'index_xinfo',
  'foreign_key_list',
  'compile_options',
  // 校验类 PRAGMA 的参数只是「最多报多少个错误」，仍然只读。
  'integrity_check',
  'quick_check',
])

/** EXPLAIN 递归分类的最大层数，超过即 fail closed。 */
const MAX_EXPLAIN_DEPTH = 8

/** 关键字序列里是否出现锁读短语。 */
function hasLockingPhrase(words: readonly string[]): boolean {
  return LOCKING_PHRASES.some(phrase => hasPhrase(words, phrase))
}

/** 引号外词序列里是否出现只读语句中的副作用函数。 */
function hasSideEffectFunction(words: readonly string[]): boolean {
  return words.some(word =>
    SIDE_EFFECT_FUNCTIONS.has(word)
    // `dblink` / `dblink_exec` / `dblink_connect` 等一整个家族。
    || word.startsWith('DBLINK')
    // `pg_advisory_lock*` / `pg_try_advisory_*` 等一整个家族。
    || word.startsWith('PG_ADVISORY')
    || word.startsWith('PG_TRY_ADVISORY'))
}

/**
 * `UPDATE` 这个词是否在修改数据（而不是锁读 / upsert 子句的一部分）。
 * 排除 `FOR UPDATE`、`FOR NO KEY UPDATE`、`ON DUPLICATE KEY UPDATE`、`ON CONFLICT … DO UPDATE`。
 */
function isDataChangingUpdate(words: readonly string[], index: number): boolean {
  const before = words[index - 1]
  return before !== 'FOR' && before !== 'KEY' && before !== 'DO'
}

/**
 * 是否含「没有 WHERE 约束」的数据修改：`DELETE` 一律算，`UPDATE` 排除锁读 / upsert 子句。
 *
 * 判定用两条保守规则（不解析条件是否恒真）：
 * - `WHERE` 数量少于数据修改点数时，必然至少有一个修改没有约束（覆盖 CTE 里「一个带 WHERE、
 *   一个不带」的混合形态）；
 * - 每个修改点之后都必须能遇到 `WHERE`；有 `RETURNING` 时 `WHERE` 必须出现在它之前，
 *   因为数据修改型 CTE 的删除范围在 `RETURNING` 之前就已经确定。
 */
function hasUnscopedDataChange(words: readonly string[]): boolean {
  const changes: number[] = []
  let wheres = 0
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]
    if (word === 'WHERE') {
      wheres += 1
      continue
    }
    if (word === 'DELETE' || (word === 'UPDATE' && isDataChangingUpdate(words, index))) changes.push(index)
  }
  if (changes.length === 0) return false
  if (wheres < changes.length) return true
  return changes.some((index) => {
    const rest = words.slice(index + 1)
    const where = rest.indexOf('WHERE')
    if (where === -1) return true
    const returning = rest.indexOf('RETURNING')
    return returning !== -1 && where > returning
  })
}

/** WITH 语句分类：扫描引号外的单词，区分 CTE 内的写 / 危险 / 锁读。 */
function classifyWith(words: readonly string[]): StatementClass {
  const inner = words.slice(1)
  if (inner.some(word => DANGEROUS_KEYWORDS.has(word))) return 'dangerous'
  // `WITH x AS (DELETE FROM t RETURNING *) …` 这类整表修改与直接 `DELETE` 同等对待。
  if (hasUnscopedDataChange(inner)) return 'dangerous'
  if (inner.some(word => WRITE_KEYWORDS.has(word))) return 'write'
  // `WITH … SELECT … INTO` 是 CTAS；`INSERT INTO` 已在上面按 write 返回。
  if (inner.includes('INTO')) return 'dangerous'
  if (hasLockingPhrase(inner)) return 'write'
  return 'read'
}

/** SELECT / VALUES / TABLE 分类。 */
function classifySelect(words: readonly string[]): StatementClass {
  // PG 的 `SELECT … INTO <table>` = CTAS；MySQL 的 `INTO OUTFILE/DUMPFILE` 由短语先命中。
  if (words.includes('INTO')) return 'dangerous'
  if (hasLockingPhrase(words)) return 'write'
  return 'read'
}

/** COPY 分类：FROM 会读服务端文件，TO … PROGRAM 会执行命令。 */
function classifyCopy(words: readonly string[]): StatementClass {
  if (hasPhrase(words, ['FROM'])) return 'dangerous'
  if (hasPhrase(words, ['TO']) && hasPhrase(words, ['PROGRAM'])) return 'dangerous'
  return 'write'
}

/** PRAGMA 目标：名字与结束位置。 */
interface PragmaTarget {
  name: string
  end: number
}

/** 读取 PRAGMA 的标识符（支持双引号 / 单引号 / 反引号引用）。 */
function readPragmaIdentifier(text: string, start: number): PragmaTarget | undefined {
  const quote = text[start]
  if (quote === '"' || quote === '\'' || quote === '`') {
    let index = start + 1
    let value = ''
    while (index < text.length) {
      if (text[index] === quote) {
        if (text[index + 1] === quote) {
          value += quote
          index += 2
          continue
        }
        return { name: value, end: index + 1 }
      }
      value += text[index]
      index += 1
    }
    return undefined
  }
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(text.slice(start))
  if (match === null) return undefined
  return { name: match[0], end: start + match[0].length }
}

/** PRAGMA 解析结果：名称与参数形式。 */
interface ParsedPragma {
  name: string
  assignment: boolean
  call: boolean
}

/** 解析 PRAGMA 的名称与参数形式；无法解析时返回 undefined。 */
function parsePragma(text: string, dialect: SqlDialect): ParsedPragma | undefined {
  const rest = stripLeadingComments(text, dialect)
  const keyword = /^PRAGMA\b/i.exec(rest)
  if (keyword === null) return undefined
  let index = skipWhitespaceAndComments(rest, keyword[0].length, dialect)
  let target = readPragmaIdentifier(rest, index)
  if (target === undefined) return undefined
  index = skipWhitespaceAndComments(rest, target.end, dialect)
  if (rest[index] === '.') {
    index = skipWhitespaceAndComments(rest, index + 1, dialect)
    const qualified = readPragmaIdentifier(rest, index)
    if (qualified === undefined) return undefined
    target = qualified
    index = skipWhitespaceAndComments(rest, qualified.end, dialect)
  }
  const remainder = rest.slice(index)
  return {
    name: target.name.toLowerCase(),
    assignment: remainder.startsWith('='),
    call: remainder.startsWith('('),
  }
}

/**
 * PRAGMA 分类：
 * - 任何 `=` 形式都视为写（如 `journal_mode = WAL`）；
 * - 白名单里的只读 PRAGMA（可带查询参数，如 `table_info(t)`）判 read；
 * - 非白名单带括号参数（如 `user_version(42)`、`journal_mode(WAL)`）判 dangerous；
 * - 其余无参 PRAGMA 保守判 write。
 */
function classifyPragma(text: string, dialect: SqlDialect): StatementClass {
  const parsed = parsePragma(text, dialect)
  if (parsed === undefined) return 'dangerous'
  if (parsed.assignment) return 'dangerous'
  const readOnly = READ_ONLY_PRAGMAS.has(parsed.name)
  // 带括号参数不全是只读：`PRAGMA page_size(8192)` 与 `PRAGMA page_size = 8192` 等价。
  if (parsed.call) return READ_ONLY_PRAGMA_CALLS.has(parsed.name) ? 'read' : 'dangerous'
  return readOnly ? 'read' : 'write'
}

/** 解析 EXPLAIN：返回是否 ANALYZE，以及被解释语句的文本。 */
function parseExplain(text: string, dialect: SqlDialect): { analyzed: boolean; inner: string } {
  const rest = stripLeadingComments(text, dialect)
  const keyword = /^EXPLAIN\b/i.exec(rest)
  if (keyword === null) return { analyzed: false, inner: '' }
  let index = keyword[0].length
  let analyzed = false
  while (index < rest.length) {
    index = skipWhitespaceAndComments(rest, index, dialect)
    if (index >= rest.length) break
    const char = rest[index]
    if (char === '(') {
      const end = skipParentheses(rest, index, dialect)
      const group = rest.slice(index + 1, Math.max(index + 1, end - 1))
      if (keywordsOutsideQuotes(group, dialect).includes('ANALYZE')) analyzed = true
      index = end
      continue
    }
    if (char === '=') {
      index += 1
      continue
    }
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest.slice(index))
    if (word === null) break
    const upper = word[0].toUpperCase()
    if (upper === 'ANALYZE') analyzed = true
    if (!EXPLAIN_MODIFIERS.has(upper)) break
    index += word[0].length
  }
  return { analyzed, inner: rest.slice(index).trim() }
}

/** EXPLAIN：ANALYZE 会真正执行；否则递归分类被解释语句。 */
function classifyExplain(text: string, dialect: SqlDialect, depth: number): StatementClass {
  const parsed = parseExplain(text, dialect)
  if (parsed.analyzed) return 'dangerous'
  if (parsed.inner === '') return 'dangerous'
  if (depth >= MAX_EXPLAIN_DEPTH) return 'dangerous'
  // MySQL 的 `EXPLAIN <表名>` 等价 `DESCRIBE <表名>`：单个裸标识符不可能是语句，
  // 也不会有副作用，按 read 处理；其它无法识别的内容继续走递归（fail-closed）。
  if (/^[\p{L}\p{N}_$]+(?:\.[\p{L}\p{N}_$]+)?$/u.test(parsed.inner)) return 'read'
  return classifyStatementAt(parsed.inner, dialect, depth + 1)
}

/** 分类单条语句（内部版本，带 EXPLAIN 递归深度）。 */
function classifyStatementAt(text: string, dialect: SqlDialect, depth: number): StatementClass {
  const keyword = firstKeyword(text, dialect)
  if (keyword === '') return 'dangerous'
  // MySQL 的 `/*! … *\/` 会被服务端执行，整体 fail closed。
  if (hasMysqlExecutableComment(text, dialect)) return 'dangerous'
  // 未闭合的引号 / 反引号 / dollar-quote：服务端必然语法错误，按 dangerous 处理。
  if (hasUnterminatedQuotedRegion(text, dialect)) return 'dangerous'

  const words = keywordsOutsideQuotes(text, dialect)
  if (DANGEROUS_PHRASES.some(phrase => hasPhrase(words, phrase))) return 'dangerous'
  // 只读语句里的高危函数（`SELECT pg_read_file(…)` / `SELECT LOAD_FILE(…)` 等）。
  if (hasSideEffectFunction(words)) return 'dangerous'

  if (keyword === 'WITH') return classifyWith(words)
  if (keyword === 'EXPLAIN') return classifyExplain(text, dialect, depth)
  if (keyword === 'SELECT' || keyword === 'VALUES' || keyword === 'TABLE') return classifySelect(words)
  if (keyword === 'SHOW' || keyword === 'DESCRIBE' || keyword === 'DESC') return 'read'
  if (keyword === 'PRAGMA') return classifyPragma(text, dialect)
  if (keyword === 'COPY') return classifyCopy(words)

  // 没有 WHERE 的 UPDATE / DELETE 影响面是整张表，需要用户确认。
  if ((keyword === 'DELETE' || keyword === 'UPDATE') && hasUnscopedDataChange(words)) return 'dangerous'
  if (WRITE_KEYWORDS.has(keyword)) return 'write'
  if (DANGEROUS_KEYWORDS.has(keyword)) return 'dangerous'
  if (READ_KEYWORDS.has(keyword)) return 'read'
  return 'dangerous'
}

/**
 * 分类单条语句。
 */
export function classifyStatement(text: string, dialect: SqlDialect): StatementClass {
  return classifyStatementAt(text, dialect, 0)
}

/**
 * 切分并分类一段 SQL 脚本。
 */
export function classifyScript(sql: string, dialect: SqlDialect): ClassifiedStatement[] {
  return splitStatements(sql, dialect).map(statement => ({
    text: statement.text,
    keyword: statement.keyword,
    class: classifyStatement(statement.text, dialect),
  }))
}

/**
 * 是否只包含一条只读语句（`db_query` 的门槛）。
 */
export function isSingleReadStatement(sql: string, dialect: SqlDialect): boolean {
  const statements = classifyScript(sql, dialect)
  return statements.length === 1 && statements[0].class === 'read'
}
