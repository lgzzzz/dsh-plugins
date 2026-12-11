/**
 * SQL 词法切分：只做「安全分类」需要的最小工作。
 *
 * - 跳过单 / 双引号字符串、反引号标识符、`--` / `#` 行注释、`/* *\/` 块注释、
 *   PostgreSQL 的 `$tag$…$tag$`；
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

/** 去掉前导空白与注释。 */
export function stripLeadingComments(text: string): string {
  let index = 0
  while (index < text.length) {
    const char = text[index]
    if (char === ' ' || char === '\t' || char === '\r' || char === '\n') {
      index += 1
      continue
    }
    if (char === '-' && text[index + 1] === '-') {
      const end = text.indexOf('\n', index + 2)
      index = end === -1 ? text.length : end + 1
      continue
    }
    if (char === '#') {
      const end = text.indexOf('\n', index + 1)
      index = end === -1 ? text.length : end + 1
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2)
      index = end === -1 ? text.length : end + 2
      continue
    }
    break
  }
  return text.slice(index)
}

/** 语句的第一个关键字（大写）；空语句返回空串。 */
export function firstKeyword(text: string): string {
  const stripped = stripLeadingComments(text)
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(stripped)
  return match === null ? '' : match[0].toUpperCase()
}

/** PostgreSQL dollar-quote 的开头（返回结束标记与长度）；不是 dollar-quote 时返回 undefined。 */
function matchDollarTag(text: string, index: number): { tag: string; length: number } | undefined {
  const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(index))
  if (match === null) return undefined
  return { tag: match[0], length: match[0].length }
}

/**
 * 引号与注释之外的关键字序列（大写）。用于判断 WITH / SELECT 内部是否出现写关键字。
 */
export function keywordsOutsideQuotes(text: string, dialect: SqlDialect): string[] {
  const words: string[] = []
  let index = 0
  let buffer = ''
  const flush = (): void => {
    if (buffer !== '') {
      words.push(buffer.toUpperCase())
      buffer = ''
    }
  }
  while (index < text.length) {
    const char = text[index]
    if (char === '-' && text[index + 1] === '-') {
      flush()
      const end = text.indexOf('\n', index + 2)
      index = end === -1 ? text.length : end + 1
      continue
    }
    if (char === '#' && dialect === 'mysql') {
      flush()
      const end = text.indexOf('\n', index + 1)
      index = end === -1 ? text.length : end + 1
      continue
    }
    if (char === '/' && text[index + 1] === '*') {
      flush()
      const end = text.indexOf('*/', index + 2)
      index = end === -1 ? text.length : end + 2
      continue
    }
    if (char === '\'' || char === '"' || char === '`') {
      flush()
      const quote = char
      index += 1
      while (index < text.length) {
        if (text[index] === '\\' && dialect !== 'postgres') {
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
    if (char === '$' && dialect === 'postgres') {
      const tag = matchDollarTag(text, index)
      if (tag !== undefined) {
        flush()
        const end = text.indexOf(tag.tag, index + tag.length)
        index = end === -1 ? text.length : end + tag.tag.length
        continue
      }
    }
    if (/[A-Za-z0-9_$]/.test(char)) {
      buffer += char
      index += 1
      continue
    }
    flush()
    index += 1
  }
  flush()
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
 * 返回的 `text` 已 trim，空语句被丢弃。
 */
export function splitStatements(sql: string, dialect: SqlDialect): StatementSlice[] {
  const out: StatementSlice[] = []
  let start = 0
  let index = 0
  const push = (end: number): void => {
    const text = sql.slice(start, end).trim()
    if (text === '' || stripLeadingComments(text).trim() === '') return
    out.push({ text, keyword: firstKeyword(text) })
  }
  while (index < sql.length) {
    const char = sql[index]
    if (char === '-' && sql[index + 1] === '-') {
      const end = sql.indexOf('\n', index + 2)
      index = end === -1 ? sql.length : end + 1
      continue
    }
    if (char === '#' && dialect === 'mysql') {
      const end = sql.indexOf('\n', index + 1)
      index = end === -1 ? sql.length : end + 1
      continue
    }
    if (char === '/' && sql[index + 1] === '*') {
      const end = sql.indexOf('*/', index + 2)
      index = end === -1 ? sql.length : end + 2
      continue
    }
    if (char === '\'' || char === '"' || char === '`') {
      const quote = char
      index += 1
      while (index < sql.length) {
        if (sql[index] === '\\' && dialect !== 'postgres') {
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
    if (char === '$' && dialect === 'postgres') {
      const tag = matchDollarTag(sql, index)
      if (tag !== undefined) {
        const end = sql.indexOf(tag.tag, index + tag.length)
        index = end === -1 ? sql.length : end + tag.tag.length
        continue
      }
    }
    if (char === ';') {
      push(index)
      index += 1
      start = index
      continue
    }
    index += 1
  }
  push(sql.length)
  return out
}
