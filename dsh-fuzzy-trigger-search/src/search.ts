/**
 * 宽松模糊匹配的纯函数核心：文本折叠、按空白切词、分层打分。
 *
 * 分层与上游 `dsh-util-text-search` 同序（整词 > 前缀 > 子串 > 子序列），
 * 区别只在最后一级：子序列允许从字段**任意位置**起跳，并尝试多个起点取最紧凑的对齐；
 * 上游要求子序列从词首开始，所以 `stfft` 这类跳字母缩写常常一个都匹配不到。
 *
 * 描述这类长文本只按连续子串命中（{@link SUBSTRING_ONLY}）：让长句参与子序列会把
 * 大量无关条目拉进列表，也会让每次击键的扫描变成噪声源。
 *
 * 本文件不碰 DOM、不读服务，宿主半部与浏览器半部共用；测试可以直接驱动。
 */

/** 整词相等的得分。 */
const EXACT = 1000
/** 前缀命中的得分。 */
const PREFIX = 900
/** 子串命中的基准分；按命中位置与是否词首加减。 */
const SUBSTRING = 800
/** 子序列命中的基准分；加上对齐得分。 */
const LOOSE = 400
/** 长文本（描述等）只按连续子串命中时的固定分。 */
export const SUBSTRING_ONLY = 100

/** 子序列最多尝试的起点数：只为了拿更紧凑的得分，再往后收益很小。 */
const MAX_STARTS = 6

/** 可打印 ASCII 没有宽度形式与组合符号，折叠时可以整段跳过归一化。 */
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/
/** 组合用变音符号；其它文字的组合符号（假名浊点、印度语元音符）会改变字母，保留。 */
const DIACRITIC = /[\u0300-\u036f]/gu
/** 自带笔画、NFKD 分解不掉的字母，映射回基字母。 */
const STROKED: Readonly<Record<string, string>> = {
  'ø': 'o', 'Ø': 'o', 'ł': 'l', 'Ł': 'l', 'đ': 'd', 'Đ': 'd', 'ð': 'd', 'Ð': 'd',
  'ı': 'i', 'ħ': 'h', 'Ħ': 'h', 'ŧ': 't', 'Ŧ': 't',
}
const STROKED_CHAR = /[øØłŁđĐðÐıħĦŧŦ]/gu

/** 字母或数字；用来判断「词首」。 */
const WORD_CHAR = /[\p{L}\p{N}]/u

/**
 * 折叠一个字符串：NFKC 归一化、去掉变音符号与笔画、转小写。
 *
 * 折叠后的文本只用于匹配与打分；候选显示仍然用原文。
 * @param value - 原文。
 * @returns 大小写、全半角、变音符号都不敏感的匹配文本。
 */
export function foldText(value: string): string {
  const stripped = PRINTABLE_ASCII.test(value)
    ? value
    : value
      .normalize('NFKD')
      .replace(DIACRITIC, '')
      .normalize('NFKC')
      .replace(STROKED_CHAR, char => STROKED[char] ?? char)
  return stripped.toLowerCase()
}

/**
 * 把查询词切成若干词：每个词都必须命中候选的某个字段，该候选才留下。
 * 中文不靠空格分词，通常只有一个词。
 * @param query - 输入框里的原文。
 * @returns 折叠后的非空词列表；空查询时是空数组。
 */
export function queryTerms(query: string): string[] {
  return query.trim().split(/\s+/u).map(foldText).filter(term => term !== '')
}

/**
 * 某个下标是否是一段词的起点：字段开头，或前一个字符不是字母 / 数字。
 * @param text - 已折叠的文本。
 * @param index - 光标下标。
 * @returns 是否为词首。
 */
function isWordStart(text: string, index: number): boolean {
  return index <= 0 || !WORD_CHAR.test(text.charAt(index - 1))
}

/**
 * 从指定起点开始贪心对齐一个子序列。
 *
 * 子串存在性上，从**最早**的第一字符起点贪心就足够（从更晚的起点能匹配，从更早的也能）；
 * 但从更晚、更紧凑的起点重新对齐能拿到明显更高的得分，这正是「宽松缩写」想要的排序。
 * @param text - 已折叠的字段。
 * @param term - 已折叠的查询词。
 * @param start - 第一字符的起点（调用方保证 `text[start] === term[0]`）。
 * @returns 对齐得分；该起点开始无法匹配时 undefined。
 */
function alignFrom(text: string, term: string, start: number): number | undefined {
  let at = start
  let previous = -2
  let gaps = 0
  let run = 0
  let longest = 0
  for (let index = 0; index < term.length; index += 1) {
    const found = text.indexOf(term[index] as string, at)
    if (found < 0) return undefined
    if (found === previous + 1) {
      run += 1
    } else {
      run = 1
      if (previous >= 0) gaps += found - previous - 1
    }
    if (run > longest) longest = run
    previous = found
    at = found + 1
  }
  return longest * 12 - gaps * 3 - Math.min(start, 120) + (isWordStart(text, start) ? 40 : 0)
}

/**
 * 子序列匹配的得分：查询词按顺序出现在字段里，允许跳过字符，起点不限。
 *
 * 连续命中的片段越长、跳过的字符越少、起点越靠前（或正好在词首），得分越高。
 * @param text - 已折叠的字段。
 * @param term - 已折叠的查询词（非空）。
 * @returns 得分（≥1）；完全匹配不上时 undefined。
 */
export function looseScore(text: string, term: string): number | undefined {
  const first = term[0] as string
  let best: number | undefined
  let start = text.indexOf(first)
  let tries = 0
  while (start >= 0 && tries < MAX_STARTS) {
    const score = alignFrom(text, term, start)
    if (score === undefined) {
      // 贪心从更早起点失败时，更晚的起点只会在更短的剩余文本上重来，不可能成功。
      break
    }
    if (best === undefined || score > best) best = score
    start = text.indexOf(first, start + 1)
    tries += 1
  }
  return best === undefined ? undefined : Math.max(1, best)
}

/**
 * 短标识字段（名字、标题、标签）的得分：整词、前缀、子串，最后才退到子序列。
 * @param text - 已折叠的字段。
 * @param term - 已折叠的查询词（非空）。
 * @returns 得分；不匹配时 undefined。
 */
export function fuzzyFieldScore(text: string, term: string): number | undefined {
  if (text === term) return EXACT
  if (text.startsWith(term)) return PREFIX
  const at = text.indexOf(term)
  if (at > 0) return SUBSTRING - Math.min(at, 120) + (isWordStart(text, at) ? 60 : 0)
  const loose = looseScore(text, term)
  return loose === undefined ? undefined : LOOSE + Math.min(loose, 199)
}

/** 参与打分的字段：短标识走模糊，长文本只收子串。 */
export interface ScoreFields {
  /** 名字、标题、标签这类短标识。 */
  readonly fuzzy?: readonly (string | undefined)[]
  /** 描述、路径、id 这类长文本或定位串，只按连续子串命中。 */
  readonly substring?: readonly (string | undefined)[]
}

/**
 * 一个候选对一组查询词的得分：每个词取它在某个字段里的最高分，全部命中才算命中。
 * @param fields - 候选的字段。
 * @param terms - 已折叠的查询词；空数组表示没有查询（得分为 0）。
 * @returns 总分；有任意一个词没命中时 undefined。
 */
export function scoreFields(fields: ScoreFields, terms: readonly string[]): number | undefined {
  if (terms.length === 0) return 0
  let total = 0
  for (const term of terms) {
    let best: number | undefined
    for (const value of fields.fuzzy ?? []) {
      if (value === undefined || value === '') continue
      const score = fuzzyFieldScore(foldText(value), term)
      if (score !== undefined && (best === undefined || score > best)) best = score
    }
    for (const value of fields.substring ?? []) {
      if (value === undefined || value === '') continue
      if (foldText(value).includes(term) && (best === undefined || best < SUBSTRING_ONLY)) {
        best = SUBSTRING_ONLY
      }
    }
    if (best === undefined) return undefined
    total += best
  }
  return total
}
