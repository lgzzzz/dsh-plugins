/**
 * SQL 语句分类：read / write / dangerous。
 *
 * 规则刻意保守：识别不了的语句按 dangerous 处理（fail closed），
 * 锁读（FOR UPDATE / FOR SHARE / …）按 write 处理，
 * `EXPLAIN ANALYZE` 会真正执行语句，按 dangerous 处理。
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
  'LOAD',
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
])

/** 只读语句里出现这些短语说明它会写文件。 */
const DANGEROUS_PHRASES: readonly (readonly string[])[] = [
  ['INTO', 'OUTFILE'],
  ['INTO', 'DUMPFILE'],
  ['OUTFILE'],
  ['DUMPFILE'],
]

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

/** EXPLAIN 递归分类的最大层数，超过即 fail closed。 */
const MAX_EXPLAIN_DEPTH = 8

/** 关键字序列里是否出现锁读短语。 */
function hasLockingPhrase(words: readonly string[]): boolean {
  return LOCKING_PHRASES.some(phrase => hasPhrase(words, phrase))
}

/** WITH 语句分类：扫描引号外的单词，区分 CTE 内的写 / 危险 / 锁读。 */
function classifyWith(words: readonly string[]): StatementClass {
  const inner = words.slice(1)
  if (inner.some(word => DANGEROUS_KEYWORDS.has(word))) return 'dangerous'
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
  if (parsed.call) return readOnly ? 'read' : 'dangerous'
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

  if (keyword === 'WITH') return classifyWith(words)
  if (keyword === 'EXPLAIN') return classifyExplain(text, dialect, depth)
  if (keyword === 'SELECT' || keyword === 'VALUES' || keyword === 'TABLE') return classifySelect(words)
  if (keyword === 'SHOW' || keyword === 'DESCRIBE' || keyword === 'DESC') return 'read'
  if (keyword === 'PRAGMA') return classifyPragma(text, dialect)
  if (keyword === 'COPY') return classifyCopy(words)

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
