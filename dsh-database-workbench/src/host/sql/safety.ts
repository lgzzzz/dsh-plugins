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
  hasQuotedIdentifier,
  hasUnterminatedQuotedRegion,
  keywordsOutsideQuotes,
  scanTokens,
  skipParentheses,
  skipWhitespaceAndComments,
  splitStatements,
  stripComments,
  stripLeadingComments,
  type SqlDialect,
  type SqlToken,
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
function isDataChangingUpdate(tokens: readonly SqlToken[], index: number): boolean {
  const before = tokens[index - 1]?.word
  return before !== 'FOR' && before !== 'KEY' && before !== 'DO'
}

/** 范围判定需要的语句摘要：原文、方言与带括号深度的词序列。 */
interface StatementContext {
  text: string
  dialect: SqlDialect
  tokens: readonly SqlToken[]
}

/** 条件表达式的三值结果（`unknown` 表示无法判定，按「有约束」处理）。 */
type Truth = 'true' | 'false' | 'unknown'

/** 数值字面量。 */
const NUMBER_LITERAL = /^[+-]?\d+(?:\.\d+)?$/

/** 比较表达式：`操作数 运算符 操作数`（运算符按最长匹配排前面）。 */
const COMPARISON = /^(.+?)\s*(<=>|<>|!=|>=|<=|=|>|<)\s*(.+)$/s

/** 从 `from` 起找第一个「与 depth 同层」的指定词，返回下标；找不到返回 -1。 */
function findTokenAtDepth(tokens: readonly SqlToken[], from: number, depth: number, word: string): number {
  for (let index = from; index < tokens.length; index += 1) {
    if (tokens[index].depth === depth && tokens[index].word === word) return index
  }
  return -1
}

/** `LIMIT` 之后是否真的是分页子句（而不是名为 limit 的列）。 */
function isLimitClause(rest: string): boolean {
  return /^\s*(?:\d+|\?|\$\d+|ALL\b)/i.test(rest)
}

/** WHERE 条件的原文（截止到同层的 `RETURNING` / `ORDER BY` / `LIMIT` / `PROCEDURE`）。 */
function whereConditionText(context: StatementContext, whereIndex: number): string {
  const { tokens, text } = context
  const depth = tokens[whereIndex].depth
  let end = text.length
  for (let index = whereIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.depth !== depth) continue
    if (token.word === 'RETURNING' || token.word === 'PROCEDURE') {
      end = token.start
      break
    }
    if (token.word === 'ORDER' && findTokenAtDepth(tokens, index + 1, depth, 'BY') !== -1) {
      end = token.start
      break
    }
    if (token.word === 'LIMIT' && isLimitClause(text.slice(token.end))) {
      end = token.start
      break
    }
  }
  return stripComments(text.slice(tokens[whereIndex].end, end), context.dialect).trim()
}

/**
 * 条件里不可能是列引用的词：字面量、谓词 / 逻辑连接词、类型修饰词与子查询关键字。
 *
 * 判定只用来回答「这个条件有没有可能引用列」：名单越短越保守（宁可把函数名当列引用，
 * 少判几条 dangerous），因此这里只列谓词与保留字，不收录函数名与类型名 ——
 * `NOW()` / `CAST(… AS INT)` 之类仍按「可能引用列」处理，保持既有的不误伤行为。
 */
const NON_COLUMN_WORDS = new Set([
  // 字面量与空值。
  'TRUE',
  'FALSE',
  'NULL',
  'UNKNOWN',
  'DUAL',
  // 逻辑连接词 / 谓词。
  'AND',
  'OR',
  'XOR',
  'NOT',
  'IS',
  'IN',
  'BETWEEN',
  'LIKE',
  'ILIKE',
  'RLIKE',
  'REGEXP',
  'SIMILAR',
  'ESCAPE',
  'DIV',
  'MOD',
  'ALL',
  'ANY',
  'SOME',
  'EXISTS',
  'BINARY',
  'COLLATE',
  // 子查询结构。
  'SELECT',
  'FROM',
  'WHERE',
  'DISTINCT',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'AS',
  'OVER',
  'PARTITION',
  'BY',
  'ORDER',
  'GROUP',
  'HAVING',
  'LIMIT',
  'OFFSET',
  'UNION',
  'INTERSECT',
  'EXCEPT',
])

/** 按相对深度 0 的 `AND` / `OR` 切分条件；没有该连接词时返回 undefined。 */
function splitCondition(text: string, keyword: 'AND' | 'OR', dialect: SqlDialect): string[] | undefined {
  const cuts = scanTokens(text, dialect).filter(token => token.depth === 0 && token.word === keyword)
  if (cuts.length === 0) return undefined
  const parts: string[] = []
  let start = 0
  for (const token of cuts) {
    parts.push(text.slice(start, token.start))
    start = token.end
  }
  parts.push(text.slice(start))
  return parts
}

/** 数值比较求值。 */
function compareNumbers(left: string, right: string, operator: string): Truth {
  const a = Number(left)
  const b = Number(right)
  switch (operator) {
    case '=':
    case '<=>':
      return a === b ? 'true' : 'false'
    case '<>':
    case '!=':
      return a !== b ? 'true' : 'false'
    case '>':
      return a > b ? 'true' : 'false'
    case '<':
      return a < b ? 'true' : 'false'
    case '>=':
      return a >= b ? 'true' : 'false'
    default:
      return a <= b ? 'true' : 'false'
  }
}

/** 单个原子条件的真值：`TRUE` / 非零字面量 / 两侧相同的等式。 */
function evaluateAtom(text: string, dialect: SqlDialect): Truth {
  let atom = text.trim()
  // 去掉整体包住条件的括号：`(1 = 1)` 与 `1 = 1` 等价。
  while (atom.startsWith('(')) {
    const end = skipParentheses(atom, 0, dialect)
    if (end !== atom.length) break
    atom = atom.slice(1, Math.max(1, end - 1)).trim()
  }
  if (atom === '') return 'unknown'
  const upper = atom.toUpperCase()
  if (upper === 'TRUE') return 'true'
  if (upper === 'FALSE') return 'false'
  if (NUMBER_LITERAL.test(atom)) return Number(atom) === 0 ? 'false' : 'true'
  const match = COMPARISON.exec(atom)
  if (match === null) return 'unknown'
  const [, left, operator, right] = match
  const lhs = left.trim()
  const rhs = right.trim()
  // 数值字面量直接比较：`1=1` 真、`1=0` 假、`1<>0` 真。
  if (NUMBER_LITERAL.test(lhs) && NUMBER_LITERAL.test(rhs)) return compareNumbers(lhs, rhs, operator)
  // 两侧完全相同的操作数（方言标识符不区分大小写）：`a = a` / `'x' = 'x'` 恒真。
  if (lhs.toLowerCase() === rhs.toLowerCase()) return operator === '=' || operator === '<=>' ? 'true' : 'unknown'
  return 'unknown'
}

/**
 * WHERE 条件里是否可能引用列（含引用标识符里的列名）。
 *
 * 字符串字面量不会出现在词序列里（词法器整体跳过），所以它们不干扰判定；
 * 反引号 / 方括号 / 双引号（非 MySQL）标识符由 `hasQuotedIdentifier` 单独补上 ——
 * 否则 ``WHERE `id` = 1`` 会因为没有「可见的词」被误判成没有列引用。
 *
 * 两类词不是列引用，必须排除，否则「纯常量条件」会被误判成有约束：
 * - 紧邻 `(` 的词是函数名（`UNIX_TIMESTAMP()` / `COUNT(*)` / `LOWER('A')`），SQL 里
 *   列后面不会直接跟括号；
 * - `FROM` / `JOIN` 之后的词是表名（`EXISTS (SELECT 1 FROM t2)` 里没有任何列引用）。
 * 子查询里的别名（`FROM t2 o` 的 `o`）仍按可能引用列处理：宁可多判「有约束」，
 * 也不把带相关子查询的正常约束误伤成无范围。
 */
function hasPossibleColumnReference(condition: string, dialect: SqlDialect): boolean {
  if (hasQuotedIdentifier(condition, dialect)) return true
  const tokens = scanTokens(condition, dialect)
  let previous = ''
  for (const token of tokens) {
    const literal = NUMBER_LITERAL.test(token.word)
    // `COLLATE utf8mb4_bin` 后面那个词是排序规则名，不是列。
    // `FROM t2` 的 `t2` 是表名；`COUNT(*)` 的 `COUNT` 是函数名。
    if (
      !literal
      && !NON_COLUMN_WORDS.has(token.word)
      && previous !== 'COLLATE'
      && previous !== 'FROM'
      && previous !== 'JOIN'
      && !isFunctionName(condition, token.end)
    ) return true
    previous = token.word
  }
  return false
}

/** `end` 之后（跳过空白）是否紧跟 `(`：是则当前词是函数调用而不是列。 */
function isFunctionName(text: string, end: number): boolean {
  let cursor = end
  while (cursor < text.length && /\s/.test(text[cursor])) cursor += 1
  return text[cursor] === '('
}

/**
 * 条件里是否存在「真的能限制行范围」的分支。
 *
 * 兜底判据不能只看「整段条件里有没有列引用」：恒真表达式后面随手接一个自比较就能
 * 把判定拉回「有约束」——`WHERE NOT (1=0) AND id = id`、`WHERE NOT (1=0) OR id = 0`
 * 都会整表改写却只算 write（A-2 的组合形态）。因此按顶层连接词递归：
 * - 顶层 `OR`：只要有「无法求值为假、又不含列引用」的分支，整体就可能恒真 → 无约束；
 * - 顶层 `AND`：不含列引用的合取项（`1=1`、`NOT (1=0)`）与能求值为真的恒真项
 *   （`id = id`）都不构成约束，剔除后看剩余项；
 * - 其它（原子条件）：含列引用即构成约束。
 */
function hasConstrainingReference(condition: string, dialect: SqlDialect): boolean {
  const orParts = splitCondition(condition, 'OR', dialect)
  if (orParts !== undefined) {
    const tautologicalBranch = orParts.some(part =>
      evaluateCondition(part, dialect) !== 'false' && !hasPossibleColumnReference(part, dialect))
    if (tautologicalBranch) return false
    return orParts.some(part => hasConstrainingReference(part, dialect))
  }
  const andParts = splitCondition(condition, 'AND', dialect)
  if (andParts !== undefined) {
    const remaining = andParts.filter(part =>
      evaluateCondition(part, dialect) !== 'true' && hasPossibleColumnReference(part, dialect))
    return remaining.some(part => hasConstrainingReference(part, dialect))
  }
  return hasPossibleColumnReference(condition, dialect)
}

/**
 * 条件表达式的真值。
 *
 * `OR` 只要有恒真分支即恒真；`AND` 只要有一个恒假分支即恒假、全部恒真才恒真；
 * 其它形态（子查询、列比较、函数调用…）一律 `unknown`，按「有约束」处理 ——
 * 只有确实没有其它有效条件时才把 WHERE 当成没有约束。
 */
function evaluateCondition(text: string, dialect: SqlDialect): Truth {
  const condition = stripLeadingComments(text, dialect).trim()
  if (condition === '') return 'unknown'
  const orParts = splitCondition(condition, 'OR', dialect)
  if (orParts !== undefined) {
    const truths = orParts.map(part => evaluateCondition(part, dialect))
    if (truths.includes('true')) return 'true'
    return truths.every(truth => truth === 'false') ? 'false' : 'unknown'
  }
  const andParts = splitCondition(condition, 'AND', dialect)
  if (andParts !== undefined) {
    const truths = andParts.map(part => evaluateCondition(part, dialect))
    if (truths.includes('false')) return 'false'
    return truths.every(truth => truth === 'true') ? 'true' : 'unknown'
  }
  return evaluateAtom(condition, dialect)
}

/**
 * 同层 WHERE 是否「没有实际约束」。
 *
 * - 条件恒真（`1=1` / `TRUE` / `a=a` / `1=1 AND 1=1`）→ 等价于没有约束；
 * - 条件恒假（`1=0` / `2 < 1`）→ 不会命中任何行，按「有约束」保持 write；
 * - 求值不了、但条件里**不含任何可能的列引用**（`NOT (1=0)`、`EXISTS (SELECT 1)`、
 *   `(SELECT 1)=1`、`1 IN (1)`、`1 BETWEEN 0 AND 2`、`1 XOR 0`、`'a' LIKE 'a'`、
 *   `BINARY 1=1`、`1 COLLATE … = 1`）→ fail-closed 视为没有范围（A-2）；
 * - 含列引用的条件（`id = 1`、`a = b AND c IS NOT NULL`、`created_at > NOW() - INTERVAL 1 DAY`、
 *   `id IN (SELECT …)`、`EXISTS (SELECT 1 FROM o WHERE o.tid = t.id)`）→ 视为有约束。
 *
 * 「含列引用」不等于「有约束」：`id = id` 这类恒真自比较、以及 `OR` 里的恒真分支
 * 都不限制范围，必须按无约束处理（`hasConstrainingReference`）。
 */
function isUnscopedWhereCondition(context: StatementContext, whereIndex: number): boolean {
  const condition = whereConditionText(context, whereIndex)
  // `WHERE` 后为空（或只有注释）无法确认范围，fail-closed。
  if (condition === '') return true
  const truth = evaluateCondition(condition, context.dialect)
  if (truth === 'true') return true
  if (truth === 'false') return false
  return !hasConstrainingReference(condition, context.dialect)
}

/**
 * 是否含「没有实际 WHERE 约束」的数据修改：`DELETE` 一律算，`UPDATE` 排除锁读 / upsert 子句。
 *
 * 三条规则：
 * - 只认**同层**（与修改点相同括号深度）的 `WHERE`：`UPDATE t SET n = (SELECT … WHERE …)`
 *   的 `WHERE` 在子查询里，不能给顶层全表改写作约束（P1-1）；
 * - 有 `RETURNING` 时 `WHERE` 必须出现在它之前，因为修改范围在 `RETURNING` 前已确定；
 * - 同层 `WHERE` 的条件恒真或「不含任何列引用」等价于没有约束（P2-9 / A-2）。
 */
function hasUnscopedDataChange(context: StatementContext): boolean {
  const { tokens } = context
  const changes: number[] = []
  for (let index = 0; index < tokens.length; index += 1) {
    const word = tokens[index].word
    if (word === 'DELETE' || (word === 'UPDATE' && isDataChangingUpdate(tokens, index))) changes.push(index)
  }
  if (changes.length === 0) return false
  return changes.some((index) => {
    const depth = tokens[index].depth
    const whereIndex = findTokenAtDepth(tokens, index + 1, depth, 'WHERE')
    if (whereIndex === -1) return true
    const returningIndex = findTokenAtDepth(tokens, index + 1, depth, 'RETURNING')
    if (returningIndex !== -1 && returningIndex < whereIndex) return true
    return isUnscopedWhereCondition(context, whereIndex)
  })
}

/** WITH 的结构：各 CTE 体与主动词之后的语句原文。 */
interface WithParts {
  ctes: string[]
  main: string
}

/**
 * 解析 WITH 语句结构：`WITH [RECURSIVE] name [(列)] AS [NOT] [MATERIALIZED] (…) , … 主动词 …`。
 * 无法解析时返回 undefined，调用方 fail-closed 判 dangerous。
 */
function parseWith(text: string, dialect: SqlDialect): WithParts | undefined {
  const rest = stripLeadingComments(text, dialect)
  const keyword = /^WITH\b/i.exec(rest)
  if (keyword === null) return undefined
  let index = keyword[0].length
  const ctes: string[] = []
  let recursiveSeen = false
  for (;;) {
    index = skipWhitespaceAndComments(rest, index, dialect)
    if (!recursiveSeen) {
      const recursive = /^RECURSIVE\b/i.exec(rest.slice(index))
      if (recursive !== null) {
        recursiveSeen = true
        index = skipWhitespaceAndComments(rest, index + recursive[0].length, dialect)
      }
    }
    const name = readPragmaIdentifier(rest, index)
    if (name === undefined) return undefined
    index = skipWhitespaceAndComments(rest, name.end, dialect)
    // 可选的列名列表 `cte_name(col, …)`。
    if (rest[index] === '(') index = skipWhitespaceAndComments(rest, skipParentheses(rest, index, dialect), dialect)
    const as = /^AS\b/i.exec(rest.slice(index))
    if (as === null) return undefined
    index = skipWhitespaceAndComments(rest, index + as[0].length, dialect)
    // `AS MATERIALIZED (…)` / `AS NOT MATERIALIZED (…)`
    const materialized = /^(?:NOT\s+)?MATERIALIZED\b/i.exec(rest.slice(index))
    if (materialized !== null) index = skipWhitespaceAndComments(rest, index + materialized[0].length, dialect)
    if (rest[index] !== '(') return undefined
    const end = skipParentheses(rest, index, dialect)
    ctes.push(rest.slice(index + 1, Math.max(index + 1, end - 1)))
    index = skipWhitespaceAndComments(rest, end, dialect)
    if (rest[index] !== ',') break
    index += 1
  }
  const main = rest.slice(index).trim()
  if (main === '') return undefined
  return { ctes, main }
}

/** 分类等级：合并 WITH 的 CTE 体与主动词时取最严重者。 */
const CLASS_SEVERITY: Record<StatementClass, number> = { read: 0, write: 1, dangerous: 2 }

/** 取两个分类里更严重的一个。 */
function worseClass(a: StatementClass, b: StatementClass): StatementClass {
  return CLASS_SEVERITY[a] >= CLASS_SEVERITY[b] ? a : b
}

/**
 * 词扫描兜底分类：只用于主动词无法按语句解析的形态（例如括号包裹的 SELECT 组之间的
 * `UNION` 连接词）。判据与 P3-5 修复前一致，宁可多拦。
 */
function classifyWithWordsText(text: string, dialect: SqlDialect): StatementClass {
  const words = keywordsOutsideQuotes(text, dialect)
  if (words.some(word => DANGEROUS_KEYWORDS.has(word))) return 'dangerous'
  if (words.some(word => WRITE_KEYWORDS.has(word))) return 'write'
  if (words.includes('INTO')) return 'dangerous'
  if (hasLockingPhrase(words)) return 'write'
  return 'read'
}

/**
 * WITH 的主动词分类。
 *
 * PostgreSQL 允许 `WITH x AS (…) (SELECT …) UNION (SELECT …)` 这种「括号包住的 SELECT 组」，
 * 首关键字不是语句词；这里逐个括号组分类，组间连接词（`UNION` / `INTERSECT` / `EXCEPT` /
 * `ALL` / `DISTINCT`）走词扫描兜底，避免把合法的只读 CTE 判成 dangerous。
 */
function classifyWithMain(main: string, dialect: SqlDialect, depth: number): StatementClass {
  let rest = stripLeadingComments(main, dialect).trim()
  if (!rest.startsWith('(')) return classifyStatementAt(rest, dialect, depth + 1)
  let result: StatementClass = 'read'
  for (;;) {
    rest = rest.trim()
    if (rest === '') return result
    if (!rest.startsWith('(')) return worseClass(result, classifyWithWordsText(rest, dialect))
    const end = skipParentheses(rest, 0, dialect)
    result = worseClass(result, classifyStatementAt(rest.slice(1, Math.max(1, end - 1)), dialect, depth + 1))
    rest = rest.slice(end)
  }
}

/**
 * WITH 语句分类：各 CTE 体与主动词分别按普通语句分类，再取最严重者。
 *
 * 修复前按「整段词序列里是否出现危险关键字」判定：`WITH … UPDATE … SET …` 的 `SET`
 * 命中危险关键字被误判 dangerous（带 WHERE 也弹审批），而 `WITH … DELETE …` 却按 write
 * 放行（P3-5，同类语句不一致）。现在 `SET` 这类子句关键字只在主动词自己的分类里起作用：
 * `WITH … UPDATE … WHERE …` 判 write、`WITH … UPDATE …`（无 WHERE）判 dangerous，
 * 与 `WITH … DELETE …` 完全一致；CTE 体里的整表 DELETE 仍判 dangerous。
 */
function classifyWith(text: string, dialect: SqlDialect, depth: number): StatementClass {
  const parts = parseWith(text, dialect)
  if (parts === undefined) return 'dangerous'
  let result: StatementClass = 'read'
  for (const cte of parts.ctes) result = worseClass(result, classifyStatementAt(cte, dialect, depth + 1))
  return worseClass(result, classifyWithMain(parts.main, dialect, depth))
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

  const tokens = scanTokens(text, dialect)
  const words = tokens.map(token => token.word)
  if (DANGEROUS_PHRASES.some(phrase => hasPhrase(words, phrase))) return 'dangerous'
  // 只读语句里的高危函数（`SELECT pg_read_file(…)` / `SELECT LOAD_FILE(…)` 等）。
  if (hasSideEffectFunction(words)) return 'dangerous'

  if (keyword === 'WITH') return classifyWith(text, dialect, depth)
  if (keyword === 'EXPLAIN') return classifyExplain(text, dialect, depth)
  if (keyword === 'SELECT' || keyword === 'VALUES' || keyword === 'TABLE') return classifySelect(words)
  if (keyword === 'SHOW' || keyword === 'DESCRIBE' || keyword === 'DESC') return 'read'
  if (keyword === 'PRAGMA') return classifyPragma(text, dialect)
  if (keyword === 'COPY') return classifyCopy(words)

  // 没有 WHERE 的 UPDATE / DELETE 影响面是整张表，需要用户确认。
  if (
    (keyword === 'DELETE' || keyword === 'UPDATE')
    && hasUnscopedDataChange({ text, dialect, tokens })
  ) return 'dangerous'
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
 *
 * 复合块结构无法确认时 `splitStatements` 返回覆盖全文的 fail-closed 切片，
 * 这里必须把这类切片判 dangerous —— 否则「整段文本」的首关键字若是 SELECT 之类，
 * 会被误判成只读而放行（A-2 / B-2 的 fail-closed 通道）。
 */
export function classifyScript(sql: string, dialect: SqlDialect): ClassifiedStatement[] {
  return splitStatements(sql, dialect).map(statement => ({
    text: statement.text,
    keyword: statement.keyword,
    class: statement.failClosed === true ? 'dangerous' : classifyStatement(statement.text, dialect),
  }))
}

/**
 * 是否只包含一条只读语句（`db_query` 的门槛）。
 */
export function isSingleReadStatement(sql: string, dialect: SqlDialect): boolean {
  const statements = classifyScript(sql, dialect)
  return statements.length === 1 && statements[0].class === 'read'
}
