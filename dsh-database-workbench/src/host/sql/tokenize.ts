/**
 * SQL 词法切分：只做「安全分类」需要的最小工作。
 *
 * - 跳过单 / 双引号字符串、反引号标识符、`--` / `#` 行注释、`/* *\/` 块注释、
 *   PostgreSQL 的 `$tag$…$tag$`、SQLite 的 `[标识符]`；
 * - 按方言处理字符串转义：MySQL 的 `\`；PostgreSQL 中 `E'…'` / `U&'…'` 的 `\`
 *   （普通 `'…'` 在 standard_conforming_strings 默认开启时不认反斜杠转义）；
 *   MySQL 反引号标识符只认双写 `` `` ``，反斜杠按字面处理；
 * - 行注释按方言结束：PostgreSQL 的 `--` 注释在 `\r` 或 `\n` 处结束（只认 `\n` 会把后面的
 *   语句吞进注释，造成「分类只看到 write、服务端却执行了 DDL」）；MySQL 服务端实测只在
 *   `\n` 结束（`\r` 不结束注释），因此 MySQL 方言同样只认 `\n`，否则会把服务端视作注释的
 *   `DROP` 拆出来执行；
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
  /**
   * 结构无法确认时的 fail-closed 标记：该切片是「整段脚本」而不是按 `;` 切开的一条语句，
   * 分类器必须按 dangerous 处理。只有 `splitStatements` 在遇到无法确认的复合块结构时设置。
   */
  failClosed?: boolean
}

/** 词法单元：引号 / 注释之外的一个词，带括号深度与原文位置。 */
export interface SqlToken {
  /** 大写词面（数字与标识符同样算词）。 */
  word: string
  /** 括号深度：顶层为 0，每进入一层 `(` 加一。 */
  depth: number
  /** 在原文中的起始偏移。 */
  start: number
  /** 在原文中的结束偏移（不含）。 */
  end: number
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
    // 必须按 UTF-16 码元读：`codePointAt(index - 2)` 会把整对代理合并后返回，
    // 得到的值永远不落在高位代理区间，另一半的判断就永远不成立。
    const high = text.charCodeAt(index - 2)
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
 * 行注释结束位置（按方言区分注释终止符）。
 *
 * - PostgreSQL 的词法器把行注释定义为 `--` 到 `\r` 或 `\n`（`scan.l` 的 `non_newline [^\n\r]`），
 *   只认 `\n` 会让 `DELETE FROM t -- x\r; DROP TABLE victim;` 整段被当成一条语句。
 * - MySQL 服务端实测 `--` / `#` 注释只在 `\n` 结束，`\r` 不会结束注释
 *   （`SELECT 1 -- x␍; SELECT 2` 只返回一列）。若这里按 `\r` 结束，会把服务端视作注释的
 *   `DROP` 拆出来当独立语句执行 —— 「插件执行了服务端本来会忽略的语句」。
 * - SQLite（方言未指定时同此）行尾通常只有 `\n`，把 `\r` 也当行尾是更保守的切分
 *   （多切出语句只会多判危险）。
 */
function lineCommentEnd(text: string, index: number, dialect: SqlDialect | undefined): number {
  if (dialect === 'mysql') {
    // `\r\n` 里的 `\r` 属于注释内容，`\n` 才是行尾。
    const end = text.indexOf('\n', index + 1)
    return end === -1 ? text.length : end + 1
  }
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
  /** 引号外的词：大写词面、原文起止偏移、括号深度。 */
  onWord?: (word: string, start: number, end: number, depth: number) => void
  onSemicolon?: (index: number) => void
  onExecutableComment?: () => void
  onUnterminatedQuote?: () => void
  /** 引号 / 反引号 / 方括号 / dollar-quote 区间：分隔符与原文起止偏移。 */
  onQuoted?: (delimiter: string, start: number, end: number) => void
}

/** 词法遍历：跳过注释与字符串，把引号外单词（带括号深度）与顶层分号交给回调。 */
function walkSql(text: string, dialect: SqlDialect, hooks: WalkHooks): void {
  let index = 0
  let buffer = ''
  let bufferStart = 0
  let depth = 0
  const flush = (): void => {
    if (buffer !== '') {
      hooks.onWord?.(buffer.toUpperCase(), bufferStart, bufferStart + buffer.length, depth)
      buffer = ''
    }
  }
  while (index < text.length) {
    const char = text[index]
    if (isDashCommentStart(text, index, dialect)) {
      flush()
      index = lineCommentEnd(text, index, dialect)
      continue
    }
    if (char === '#' && dialect === 'mysql') {
      flush()
      index = lineCommentEnd(text, index, dialect)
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
      hooks.onQuoted?.(char, index, scan.end)
      index = scan.end
      continue
    }
    if (char === '[' && dialect === 'sqlite') {
      flush()
      const scan = scanBracket(text, index)
      if (!scan.terminated) hooks.onUnterminatedQuote?.()
      hooks.onQuoted?.(char, index, scan.end)
      index = scan.end
      continue
    }
    if (char === '$' && dialect === 'postgres') {
      const tag = matchDollarTag(text, index)
      if (tag !== undefined) {
        flush()
        const scan = scanDollarQuote(text, index, tag)
        if (!scan.terminated) hooks.onUnterminatedQuote?.()
        hooks.onQuoted?.(char, index, scan.end)
        index = scan.end
        continue
      }
    }
    if (isIdentifierChar(char)) {
      if (buffer === '') bufferStart = index
      buffer += char
      index += 1
      continue
    }
    flush()
    if (char === ';') hooks.onSemicolon?.(index)
    if (char === '(') depth += 1
    if (char === ')' && depth > 0) depth -= 1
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
      index = lineCommentEnd(text, index, dialect)
      continue
    }
    if (char === '#' && (dialect === undefined || dialect === 'mysql')) {
      index = lineCommentEnd(text, index, dialect)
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

/**
 * 去掉引号外的注释（字符串 / 标识符 / dollar-quote 内部原样保留），注释替换成一个空格。
 *
 * 用于「把 WHERE 条件原文归一化后再判断是否恒真」：注释可能夹在操作数之间
 * （`WHERE 1 /* x *\/ = 1`）或吞掉后半段条件（`WHERE 1=1 -- AND id = 1`），
 * 不先去掉会让恒真判定漏掉。
 */
export function stripComments(text: string, dialect: SqlDialect): string {
  let out = ''
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (isDashCommentStart(text, index, dialect) || (char === '#' && dialect === 'mysql')) {
      index = lineCommentEnd(text, index, dialect)
      out += ' '
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      index = blockCommentEnd(text, index)
      out += ' '
      continue
    }
    if (char === '\'' || char === '"' || char === '`') {
      const scan = scanQuoted(text, index, dialect)
      out += text.slice(index, scan.end)
      index = scan.end
      continue
    }
    if (char === '[' && dialect === 'sqlite') {
      const scan = scanBracket(text, index)
      out += text.slice(index, scan.end)
      index = scan.end
      continue
    }
    if (char === '$' && dialect === 'postgres') {
      const tag = matchDollarTag(text, index)
      if (tag !== undefined) {
        const scan = scanDollarQuote(text, index, tag)
        out += text.slice(index, scan.end)
        index = scan.end
        continue
      }
    }
    out += char
    index += 1
  }
  return out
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
      index = lineCommentEnd(text, index, dialect)
      continue
    }
    if (char === '#' && dialect === 'mysql') {
      index = lineCommentEnd(text, index, dialect)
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
 * 是否含「引用标识符」（反引号 / SQLite 方括号 / 非 MySQL 方言的双引号）。
 *
 * `scanTokens` / `keywordsOutsideQuotes` 会把引号区间整体跳过，因此 `WHERE `id` = 1`
 * 在词序列里看不到 `id`。判断「WHERE 条件里是否可能引用列」时必须把这类标识符算进去，
 * 否则会给反引号写法的正常约束误加审批（fail-closed 方向正确，但没必要误伤）。
 */
export function hasQuotedIdentifier(text: string, dialect: SqlDialect): boolean {
  let found = false
  walkSql(text, dialect, {
    onQuoted: (delimiter) => {
      if (delimiter === '`' || delimiter === '[') found = true
      // MySQL 的双引号是字符串（ANSI_QUOTES 未开时），PostgreSQL / SQLite 才是标识符。
      else if (delimiter === '"' && dialect !== 'mysql') found = true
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

/**
 * 引号与注释之外的词序列（带括号深度与原文位置）。
 *
 * 分类器用它区分「同层」与「子查询里」的 `WHERE`（P1-1：子查询里的 WHERE 不能给顶层
 * 全表 UPDATE/DELETE 背书），以及判断恒真 WHERE 的条件原文（P2-9）。
 */
export function scanTokens(text: string, dialect: SqlDialect): SqlToken[] {
  const tokens: SqlToken[] = []
  walkSql(text, dialect, {
    onWord: (word, start, end, depth) => {
      tokens.push({ word, depth, start, end })
    },
  })
  return tokens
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

/** `CREATE` 之后跟着这些词时，语句是存储程序定义（体内可以有 `BEGIN … END` 等复合块）。 */
const ROUTINE_TARGETS = new Set(['PROCEDURE', 'FUNCTION', 'TRIGGER', 'EVENT'])

/**
 * 存储在栈里的复合块类型。
 *
 * `BEGIN` / `CASE` / `WHILE` / `LOOP` 在存储程序体里只可能是块开头（`CASE` 作表达式时
 * 同样以 `END` 收尾），因此无条件计层；`IF` 与 `REPEAT` 可能与同名函数调用混淆，
 * 需要按语句位置 / 是否紧跟 `(` 区分。
 */
type CompoundBlockKind = 'BEGIN' | 'CASE' | 'IF' | 'LOOP' | 'REPEAT' | 'WHILE'

/** `END` 之后可以紧跟的块结束词（`END IF` / `END LOOP` / `END CASE` …）。 */
const COMPOUND_BLOCK_CLOSERS = new Set<string>(['IF', 'LOOP', 'CASE', 'WHILE', 'REPEAT'])

/** 出现在这些词之后的位置属于「语句位置」：新语句（块开头）可以从此开始。 */
const STATEMENT_POSITION_PREFIX = new Set<string>([
  'BEGIN',
  'THEN',
  'ELSE',
  'ELSEIF',
  'LOOP',
  'DO',
  'REPEAT',
  'WHILE',
])

/**
 * `index` 之后（跳过空白）是否紧跟 `(`。
 * 用于区分 `IF(…)` 函数调用与 `IF … THEN … END IF` 语句块。
 */
function nextNonSpaceIsParen(text: string, index: number): boolean {
  let cursor = index
  while (cursor < text.length && CONTROL_OR_SPACE.test(text[cursor])) cursor += 1
  return text[cursor] === '('
}

/**
 * 前一个词结束到当前词开始之间是否只有一个标签冒号 `:`。
 *
 * `lbl: IF (1) THEN …` 的标签会让 `IF` 既不在语句起始、前一词也不在语句位置前缀里，
 * 只靠这两条判定会把它当成 `IF(…)` 函数调用而漏计一层。`:=` / `::` 这类间隔不算标签。
 */
function isLabelColon(text: string, from: number, to: number): boolean {
  return /^\s*:\s*$/.test(text.slice(from, to))
}

/**
 * 按顶层分号切分 SQL；忽略注释与字符串里的分号。
 *
 * MySQL 的存储程序（`CREATE PROCEDURE / FUNCTION / TRIGGER / EVENT`）体内用 `BEGIN … END`
 * 复合块（含 `CASE … END`、`IF … END IF`、`LOOP … END LOOP`、`REPEAT`、`WHILE`）组织语句，
 * 块内的 `;` 属于程序体而不是语句分隔符。盲目按 `;` 切分会把
 * `CREATE TRIGGER … BEGIN SET @a = 1; DROP TABLE victim; END` 切成三条，
 * 让 `DROP` 成为独立语句被执行（P2-6）。这里只对存储程序定义做复合块保护：
 * 普通脚本里的 `BEGIN; …; COMMIT;` 仍按 `;` 切分。
 *
 * 复合块结构无法确认时（块未闭合、`END` 没有对应的块开头、`END IF` 关掉的不是 `IF` 等）
 * **整段脚本拒绝切分**：返回一个覆盖全文的切片并标 `failClosed: true`，分类器据此判
 * dangerous 并要求审批。这样即使预置了「层数少算一层」的写法，隐藏语句也不会被拆成
 * 独立片段在 `stopOnError:false` 下执行。
 *
 * 返回的 `text` 已 trim；空语句与「只有普通注释」的片段被丢弃，
 * 只含 MySQL 可执行注释的片段会保留，交给分类器判 dangerous。
 */
export function splitStatements(sql: string, dialect: SqlDialect): StatementSlice[] {
  const out: StatementSlice[] = []
  let start = 0
  // 当前片段开头的几个词，用来识别 `CREATE [OR REPLACE] PROCEDURE/FUNCTION/TRIGGER/EVENT`。
  let headWords: string[] = []
  // 当前片段是否是存储程序定义（只有它是，才启用复合块保护）。
  let routine = false
  // 复合块栈（空表示当前不在块内；非空时块内的 `;` 不切分）。
  let stack: CompoundBlockKind[] = []
  // 上一词是 `END` 时，紧跟的 IF / LOOP / CASE 是块结束词，不是新块开头。
  let afterEnd = false
  // 上面那个 `END` 关掉的块类型，用来校验 `END IF` 确实关的是 `IF`。
  let afterEndPopped: CompoundBlockKind | undefined
  // 是否处于语句起始位置（片段开头、块内 `;` 之后）：`IF` 在这里一定是块开头。
  let statementStart = false
  // 上一词可能是标签名：下一词与它之间只有 `:` 时，下一词处于语句位置。
  let pendingLabel = false
  // 上一个词与它的结束偏移（标签冒号判定要看两词之间的原文）。
  let previousWord = ''
  let previousEnd = 0
  // 整个脚本里出现过无法确认的复合块结构：必须整段 fail-closed。
  let structureUncertain = false
  const push = (end: number): void => {
    const text = sql.slice(start, end).trim()
    if (text !== '') {
      if (stripLeadingComments(text, dialect).trim() !== '' || hasMysqlExecutableComment(text, dialect)) {
        out.push({ text, keyword: firstKeyword(text, dialect) })
      }
    }
    start = end + 1
    headWords = []
    routine = false
    stack = []
    afterEnd = false
    afterEndPopped = undefined
    statementStart = false
    pendingLabel = false
    previousWord = ''
    previousEnd = 0
  }
  /** 结构无法确认：整段脚本作为一条 fail-closed 切片返回（分类器判 dangerous）。 */
  const failClosed = (): StatementSlice[] => {
    const text = sql.trim()
    if (text === '') return []
    if (stripLeadingComments(text, dialect).trim() === '' && !hasMysqlExecutableComment(text, dialect)) return []
    return [{ text, keyword: firstKeyword(text, dialect), failClosed: true }]
  }
  walkSql(sql, dialect, {
    onWord: (word, wordStart, wordEnd) => {
      if (headWords.length < 4) headWords.push(word)
      if (!routine && headWords[0] === 'CREATE' && ROUTINE_TARGETS.has(word) && headWords.length <= 4) {
        routine = true
      }
      if (!routine) {
        previousWord = word
        previousEnd = wordEnd
        return
      }
      // 标签特例：`lbl: IF …` / `lbl: LOOP …` 的标签后面是语句位置。
      const afterLabel = pendingLabel && isLabelColon(sql, previousEnd, wordStart)
      pendingLabel = false
      const statementPosition = statementStart || afterLabel || STATEMENT_POSITION_PREFIX.has(previousWord)
      // `END IF` / `END LOOP` … 的第二个词：只校验它关掉的是同一种块，本身不是块开头。
      let consumedAsCloser = false
      if (afterEnd) {
        afterEnd = false
        const closed = afterEndPopped
        afterEndPopped = undefined
        if (COMPOUND_BLOCK_CLOSERS.has(word)) {
          if (closed !== word) structureUncertain = true
          consumedAsCloser = true
        }
      }
      if (!consumedAsCloser) {
        if (word === 'END') {
          if (stack.length === 0) {
            // 没有对应的块开头：层数算错或语句残缺，不能相信按 `;` 切分的结果。
            structureUncertain = true
          } else {
            afterEndPopped = stack.pop()
            afterEnd = true
          }
        } else if (word === 'IF' || word === 'REPEAT') {
          // `IF(…)` / `REPEAT(…)` 是函数调用；语句位置（含 `END;` 之后、标签之后）一律按
          // 块开头计层 —— 这正是「`END;` 后紧跟 `IF`」被当成 `END IF` 第二词而少算一层的根因。
          if (statementPosition || !nextNonSpaceIsParen(sql, wordEnd)) stack.push(word)
        } else if (word === 'BEGIN' || word === 'CASE' || word === 'WHILE' || word === 'LOOP') {
          stack.push(word)
        }
      }
      statementStart = false
      pendingLabel = !consumedAsCloser
      previousWord = word
      previousEnd = wordEnd
    },
    onSemicolon: (index) => {
      // 存储程序复合块内部的分号不切分，但标记「下一条语句的开始」，并清掉 `END` 状态：
      // `END;` 之后的 `IF` / `BEGIN` / `WHILE` / `LOOP` / `CASE` 是新语句的块开头，
      // 不能当成 `END IF` 的第二个词吞掉。
      if (routine && stack.length > 0) {
        statementStart = true
        afterEnd = false
        afterEndPopped = undefined
        pendingLabel = false
        return
      }
      push(index)
    },
  })
  if (routine && stack.length > 0) structureUncertain = true
  if (structureUncertain) return failClosed()
  push(sql.length)
  return out
}
