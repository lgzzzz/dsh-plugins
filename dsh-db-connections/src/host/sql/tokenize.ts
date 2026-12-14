/**
 * SQL 词法切分：只做「安全分类」需要的最小工作。
 *
 * - 跳过单 / 双引号字符串、反引号标识符、`--` / `#` 行注释、`/* *\/` 块注释、
 *   PostgreSQL 的 `$tag$…$tag$`、SQLite 的 `[标识符]`；
 * - 按方言处理字符串转义：MySQL 的 `\`；PostgreSQL 中 `E'…'` / `U&'…'` 的 `\`
 *   （普通 `'…'` 在 standard_conforming_strings 默认开启时不认反斜杠转义）；
 *   MySQL 反引号标识符只认双写 `` `` ``，反斜杠按字面处理；
 * - 行注释在 `\r` / `\n` 中先出现者处结束（PostgreSQL 的 `--` 注释在 `\r` 处结束，
 *   只认 `\n` 会把后面的语句吞进注释，造成「分类只看到 write、服务端却执行了 DDL」）；
 * - 引号 / 反引号 / dollar-quote / SQLite 方括号标识符未闭合时交给分类器 fail-closed 判 dangerous；
 * - 只在顶层分号切分语句；
 * - 额外提供「引号外关键字序列」，用于识别写关键字与锁读短语。
 */

/** 支持的 SQL 方言。 */
export type SqlDialect = 'mysql' | 'postgres' | 'sqlite'

/** 一条语句切片。 */
export interface StatementSlice {
  text: string
  keyword: string
}

/** 空白或控制字符；MySQL 的 `--` 注释要求第二个 `-` 后面是这类字符。 */
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/

/** PostgreSQL 标识符字符：字母（含非 ASCII）、数字、下划线、`$`。 */
const IDENTIFIER_CHAR = /[\p{L}\p{N}_$]/u

/** 单个字符是否属于标识符字符。 */
function isIdentifierChar(char: string | undefined): boolean {
  return char !== undefined && IDENTIFIER_CHAR.test(char)
}

/** `index` 前一个字符（按码点）是否属于标识符字符。 */
function isIdentifierCharBefore(text: string, index: number): boolean {
  if (index <= 0) return false
  let point = text.codePointAt(index - 1)
  if (point === undefined) return false
  // 前一个码位是代理对的后半段时，向前合并成完整码点。
  if (point >= 0xdc00 && point <= 0xdfff && index >= 2) {
    const high = text.codePointAt(index - 2)
    if (high !== undefined && high >= 0xd800 && high <= 0xdbff) {
      point = (high - 0xd800) * 0x400 + (point - 0xdc00) + 0x10000
    }
  }
  return IDENTIFIER_CHAR.test(String.fromCodePoint(point))
}

/**
 * 是否为行注释开头。
 *
 * MySQL 要求 `--` 后跟空白 / 控制字符（到行尾也算），否则是 `- -` 运算；
 * PostgreSQL / SQLite 不要求。
 */
function isDashCommentStart(text: string, index: number, dialect: SqlDialect | undefined): boolean {
  if (text[index] !== '-' || text[index + 1] !== '-') return false
  if (dialect !== 'mysql') return true
  const next = text[index + 2]
  return next === undefined || CONTROL_OR_SPACE.test(next)
}

/**
 * 行注释结束位置（`\r` 或 `\n` 中先出现者为行尾，`\r\n` 算一个行尾）。
 *
 * PostgreSQL 的词法器把行注释定义为 `--` 到 `\r` 或 `\n`（`scan.l` 的 `non_newline [^\n\r]`），
 * 只认 `\n` 会让 `DELETE FROM t -- x\r; DROP TABLE victim;` 整段被当成一条语句。
 * MySQL / SQLite 的行尾通常只有 `\n`，把 `\r` 也当行尾是更保守的切分（多切出语句只会多判危险）。
 */
function lineCommentEnd(text: string, index: number): number {
  let cursor = index + 1
  while (cursor < text.length && text[cursor] !== '\n' && text[cursor] !== '\r') cursor += 1
  if (cursor >= text.length) return text.length
  // `\r\n` 是同一个行尾，整段跳过。
  return text[cursor] === '\r' && text[cursor + 1] === '\n' ? cursor + 2 : cursor + 1
}

/** 块注释结束位置（`*\/` 之后；未闭合则为文本末尾）。 */
function blockCommentEnd(text: string, index: number): number {
  const end = text.indexOf('*/', index + 2)
  return end === -1 ? text.length : end + 2
}

/**
 * MySQL / MariaDB 可执行注释开头：`/*!` 或 `/*M!`（M 大小写不敏感，宁可多判）。
 * 只有 mysql 方言会返回 true；其它方言按普通块注释处理。
 */
function isExecutableCommentStart(text: string, index: number, dialect: SqlDialect): boolean {
  if (dialect !== 'mysql') return false
  if (text[index] !== '/' || text[index + 1] !== '*') return false
  const marker = text[index + 2]
  if (marker === '!') return true
  return (marker === 'M' || marker === 'm') && text[index + 3] === '!'
}

/**
 * PostgreSQL 单引号字符串是否启用反斜杠转义。
 * 仅 `E'…'` / `U&'…'` 且前缀左侧不是标识符字符时成立（`xE'…'` 里的 `xE` 是标识符）。
 */
function pgStringUsesBackslash(text: string, quoteIndex: number): boolean {
  if (quoteIndex >= 2 && text[quoteIndex - 1] === '&') {
    const prefix = text[quoteIndex - 2]
    if ((prefix === 'U' || prefix === 'u') && !isIdentifierCharBefore(text, quoteIndex - 2)) return true
  }
  if (quoteIndex >= 1) {
    const prefix = text[quoteIndex - 1]
    if ((prefix === 'E' || prefix === 'e') && !isIdentifierCharBefore(text, quoteIndex - 1)) return true
  }
  return false
}

/** 引号 / dollar-quote 扫描结果：结束位置，以及是否正常闭合。 */
interface QuotedScan {
  end: number
  terminated: boolean
}

/**
 * 跳过一个引号字符串 / 引用标识符。
 *
 * MySQL 单引号 / 双引号字符串认 `\` 转义，但反引号标识符只认双写反引号，
 * 反斜杠是字面字符；PostgreSQL 只有 `E'…'` / `U&'…'` 认 `\`；SQLite 不认。
 */
function scanQuoted(text: string, start: number, dialect: SqlDialect): QuotedScan {
  const quote = text[start]
  const backslashEscapes = (dialect === 'mysql' && quote !== '`')
    || (dialect === 'postgres' && quote === '\'' && pgStringUsesBackslash(text, start))
  let index = start + 1
  while (index < text.length) {
    if (backslashEscapes && text[index] === '\\') {
      index += 2
      continue
    }
    if (text[index] === quote) {
      if (text[index + 1] === quote) {
        index += 2
        continue
      }
      return { end: index + 1, terminated: true }
    }
    index += 1
  }
  return { end: text.length, terminated: false }
}

/**
 * 跳过 SQLite 的 `[标识符]`（从 `[` 开始）。
 * SQLite 的方括号标识符在第一个 `]` 结束，内部没有转义；未闭合时标记未终止。
 */
function scanBracket(text: string, start: number): QuotedScan {
  const end = text.indexOf(']', start + 1)
  return end === -1
    ? { end: text.length, terminated: false }
    : { end: end + 1, terminated: true }
}

/**
 * PostgreSQL dollar-quote 的开头（返回结束标记与长度）；不是 dollar-quote 时返回 undefined。
 * `$` 左边必须是标识符边界，否则 `a$b$` 这类标识符会被误判成 dollar-quote。
 */
function matchDollarTag(text: string, index: number): { tag: string; length: number } | undefined {
  if (isIdentifierCharBefore(text, index)) return undefined
  const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(index))
  if (match === null) return undefined
  return { tag: match[0], length: match[0].length }
}

/** 跳过 dollar-quote 内容（含结束标记）；找不到结束标记时标记为未闭合。 */
function scanDollarQuote(text: string, index: number, tag: { tag: string; length: number }): QuotedScan {
  const end = text.indexOf(tag.tag, index + tag.length)
  return end === -1
    ? { end: text.length, terminated: false }
    : { end: end + tag.tag.length, terminated: true }
}

/** 词法遍历回调。 */
interface WalkHooks {
  onWord?: (word: string) => void
  onSemicolon?: (index: number) => void
  onExecutableComment?: () => void
  onUnterminatedQuote?: () => void
}

/** 词法遍历：跳过注释与字符串，把引号外单词与顶层分号交给回调。 */
function walkSql(text: string, dialect: SqlDialect, hooks: WalkHooks): void {
  let index = 0
  let buffer = ''
  const flush = (): void => {
    if (buffer !== '') {
      hooks.onWord?.(buffer.toUpperCase())
      buffer = ''
    }
  }
  while (index < text.length) {
    const char = text[index]
    if (isDashCommentStart(text, index, dialect)) {
      flush()
      index = lineCommentEnd(text, index)
      continue
    }
    if (char === '#' && dialect === 'mysql') {
      flush()
      index = lineCommentEnd(text, index)
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      flush()
      if (isExecutableCommentStart(text, index, dialect)) hooks.onExecutableComment?.()
      index = blockCommentEnd(text, index)
      continue
    }
    if (char === '\'' || char === '"' || char === '`') {
      flush()
      const scan = scanQuoted(text, index, dialect)
      if (!scan.terminated) hooks.onUnterminatedQuote?.()
      index = scan.end
      continue
    }
    if (char === '[' && dialect === 'sqlite') {
      flush()
      const scan = scanBracket(text, index)
      if (!scan.terminated) hooks.onUnterminatedQuote?.()
      index = scan.end
      continue
    }
    if (char === '$' && dialect === 'postgres') {
      const tag = matchDollarTag(text, index)
      if (tag !== undefined) {
        flush()
        const scan = scanDollarQuote(text, index, tag)
        if (!scan.terminated) hooks.onUnterminatedQuote?.()
        index = scan.end
        continue
      }
    }
    if (isIdentifierChar(char)) {
      buffer += char
      index += 1
      continue
    }
    flush()
    if (char === ';') hooks.onSemicolon?.(index)
    index += 1
  }
  flush()
}

/** 从任意位置起跳过空白与注释。 */
function skipIgnorables(text: string, start: number, dialect: SqlDialect | undefined): number {
  let index = start
  while (index < text.length) {
    const char = text[index]
    if (CONTROL_OR_SPACE.test(char)) {
      index += 1
      continue
    }
    if (isDashCommentStart(text, index, dialect)) {
      index = lineCommentEnd(text, index)
      continue
    }
    if (char === '#' && (dialect === undefined || dialect === 'mysql')) {
      index = lineCommentEnd(text, index)
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      index = blockCommentEnd(text, index)
      continue
    }
    break
  }
  return index
}

/** 去掉前导空白与注释。 */
export function stripLeadingComments(text: string, dialect?: SqlDialect): string {
  return text.slice(skipIgnorables(text, 0, dialect))
}

/** 从指定位置起跳过空白与注释，返回第一个非空白非注释字符的位置。 */
export function skipWhitespaceAndComments(text: string, start: number, dialect: SqlDialect): number {
  return skipIgnorables(text, start, dialect)
}

/** 语句的第一个关键字（大写）；空语句返回空串。 */
export function firstKeyword(text: string, dialect?: SqlDialect): string {
  const stripped = stripLeadingComments(text, dialect)
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(stripped)
  return match === null ? '' : match[0].toUpperCase()
}

/**
 * 跳过一个括号组（从 `(` 开始），返回 `)` 之后的位置；未闭合则为文本末尾。
 * 内部字符串 / 注释里的括号不参与配对。
 */
export function skipParentheses(text: string, start: number, dialect: SqlDialect): number {
  if (text[start] !== '(') return start
  let depth = 0
  let index = start
  while (index < text.length) {
    const char = text[index]
    if (isDashCommentStart(text, index, dialect)) {
      index = lineCommentEnd(text, index)
      continue
    }
    if (char === '#' && dialect === 'mysql') {
      index = lineCommentEnd(text, index)
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      index = blockCommentEnd(text, index)
      continue
    }
    if (char === '\'' || char === '"' || char === '`') {
      index = scanQuoted(text, index, dialect).end
      continue
    }
    if (char === '[' && dialect === 'sqlite') {
      index = scanBracket(text, index).end
      continue
    }
    if (char === '$' && dialect === 'postgres') {
      const tag = matchDollarTag(text, index)
      if (tag !== undefined) {
        index = scanDollarQuote(text, index, tag).end
        continue
      }
    }
    if (char === '(') {
      depth += 1
      index += 1
      continue
    }
    if (char === ')') {
      depth -= 1
      index += 1
      if (depth === 0) return index
      continue
    }
    index += 1
  }
  return text.length
}

/** 是否包含 MySQL 会真正执行的可执行注释（`/*!` / `/*M!`）。 */
export function hasMysqlExecutableComment(text: string, dialect: SqlDialect): boolean {
  if (dialect !== 'mysql' || !text.includes('/*')) return false
  let found = false
  walkSql(text, dialect, {
    onExecutableComment: () => {
      found = true
    },
  })
  return found
}

/**
 * 是否存在未闭合的引号 / 反引号 / dollar-quote。
 * 这类文本服务端必然语法错误；调用方据此 fail-closed，避免把残缺字符串当普通文本继续解析。
 */
export function hasUnterminatedQuotedRegion(text: string, dialect: SqlDialect): boolean {
  let found = false
  walkSql(text, dialect, {
    onUnterminatedQuote: () => {
      found = true
    },
  })
  return found
}

/**
 * 引号与注释之外的关键字序列（大写）。用于判断 WITH / SELECT 内部是否出现写关键字。
 */
export function keywordsOutsideQuotes(text: string, dialect: SqlDialect): string[] {
  const words: string[] = []
  walkSql(text, dialect, {
    onWord: (word) => {
      words.push(word)
    },
  })
  return words
}

/** 关键字序列里是否出现连续短语。 */
export function hasPhrase(words: readonly string[], phrase: readonly string[]): boolean {
  if (phrase.length === 0 || words.length < phrase.length) return false
  for (let start = 0; start <= words.length - phrase.length; start += 1) {
    let matched = true
    for (let offset = 0; offset < phrase.length; offset += 1) {
      if (words[start + offset] !== phrase[offset]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

/**
 * 按顶层分号切分 SQL；忽略注释与字符串里的分号。
 * 返回的 `text` 已 trim；空语句与「只有普通注释」的片段被丢弃，
 * 只含 MySQL 可执行注释的片段会保留，交给分类器判 dangerous。
 */
export function splitStatements(sql: string, dialect: SqlDialect): StatementSlice[] {
  const out: StatementSlice[] = []
  let start = 0
  const push = (end: number): void => {
    const text = sql.slice(start, end).trim()
    if (text === '') return
    if (stripLeadingComments(text, dialect).trim() === '' && !hasMysqlExecutableComment(text, dialect)) return
    out.push({ text, keyword: firstKeyword(text, dialect) })
  }
  walkSql(sql, dialect, {
    onSemicolon: (index) => {
      push(index)
      start = index + 1
    },
  })
  push(sql.length)
  return out
}
