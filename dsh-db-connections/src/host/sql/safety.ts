/**
 * SQL 语句分类：read / write / dangerous。
 *
 * 规则刻意保守：识别不了的语句按 dangerous 处理（fail closed），
 * 锁读（FOR UPDATE / FOR SHARE / LOCK IN SHARE MODE）按 write 处理，
 * `EXPLAIN ANALYZE` 会真正执行语句，同样按 write 处理。
 */

import {
  firstKeyword,
  hasPhrase,
  keywordsOutsideQuotes,
  splitStatements,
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

/** 只读语句里出现这些短语说明它会写文件或锁行。 */
const DANGEROUS_PHRASES: readonly (readonly string[])[] = [
  ['INTO', 'OUTFILE'],
  ['INTO', 'DUMPFILE'],
  ['OUTFILE'],
  ['DUMPFILE'],
]

/** 锁读短语。 */
const LOCKING_PHRASES: readonly (readonly string[])[] = [
  ['FOR', 'UPDATE'],
  ['FOR', 'SHARE'],
  ['FOR', 'KEY', 'SHARE'],
  ['LOCK', 'IN', 'SHARE', 'MODE'],
]

/** 判断语句是否包含写 / 危险关键字（用于 WITH 与 SELECT 内部）。 */
function classifyTokens(keyword: string, words: readonly string[]): StatementClass {
  if (keyword === 'WITH') {
    const inner = words.slice(1)
    if (inner.some(word => DANGEROUS_KEYWORDS.has(word))) return 'dangerous'
    if (inner.some(word => WRITE_KEYWORDS.has(word))) return 'write'
    if (inner.some(word => word === 'UPDATE' || word === 'DELETE' || word === 'INSERT')) return 'write'
    return 'read'
  }
  return 'read'
}

/**
 * 分类单条语句。
 */
export function classifyStatement(text: string, dialect: SqlDialect): StatementClass {
  const keyword = firstKeyword(text)
  if (keyword === '') return 'dangerous'
  const words = keywordsOutsideQuotes(text, dialect)

  if (DANGEROUS_PHRASES.some(phrase => hasPhrase(words, phrase))) return 'dangerous'

  if (keyword === 'WITH') return classifyTokens(keyword, words)

  if (keyword === 'EXPLAIN') {
    return words.includes('ANALYZE') ? 'write' : 'read'
  }

  if (keyword === 'SELECT' || keyword === 'VALUES' || keyword === 'TABLE') {
    if (LOCKING_PHRASES.some(phrase => hasPhrase(words, phrase))) return 'write'
    return 'read'
  }

  if (keyword === 'SHOW' || keyword === 'DESCRIBE' || keyword === 'DESC') return 'read'

  if (keyword === 'PRAGMA') {
    return text.includes('=') ? 'dangerous' : 'read'
  }

  if (keyword === 'COPY') {
    return hasPhrase(words, ['COPY']) && words.includes('TO') ? 'dangerous' : 'write'
  }

  if (WRITE_KEYWORDS.has(keyword)) return 'write'
  if (DANGEROUS_KEYWORDS.has(keyword)) return 'dangerous'
  if (READ_KEYWORDS.has(keyword)) return 'read'
  return 'dangerous'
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
