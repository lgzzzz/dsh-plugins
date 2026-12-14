/**
 * `@` 文件候选的宽松排序（宿主半部）。
 *
 * 上游 `WorkspaceFileSearch` 已经会用「任意位置起跳的贪心子序列」兜底，所以能命中的文件
 * 集合本身不缺；缺的是**排序**：贪心总是从路径里第一个匹配字符开始，跳字母缩写经常被排到
 * 二十名开外，看起来就像「搜不到」。这里用同一份索引条目重新排序：先保住上游的分层
 * （目录优先、整名 / 前缀 / 名内子串 / 路径子串），再让「文件名内紧凑对齐」排在
 * 「路径上东一个西一个」前面，并对每个起点做一次更紧凑的对齐。
 *
 * 索引条目按对象缓存折叠结果与字符掩码：一次遍历工作区只折叠一次，之后每次击键只做
 * 匹配，不再 toLowerCase 全部路径。查询里带 `/` 时仍走上游的目录列举逻辑，本模块不介入。
 */

import { foldText, looseScore, queryTerms } from './search.ts'

/** 一条索引条目：`path` 是相对工作区的展示路径，`kind` 决定目录优先。 */
export interface FileEntry {
  readonly path: string
  readonly kind: 'file' | 'directory'
}

/** 折叠后的索引条目；按条目对象缓存，条目由上游索引持有，引用稳定。 */
interface PreparedEntry {
  readonly folded: string
  /** 文件名部分（最后一段），已折叠。 */
  readonly name: string
  /** 32 位字符掩码：查询词里的每个字符都必须出现过。 */
  readonly mask: number
  /** 路径任一段以 `.` 开头（隐藏条目）。 */
  readonly hidden: boolean
}

/** 折叠缓存；用 WeakMap 跟着索引条目走，索引重建后旧条目自然回收。 */
const PREPARED = new WeakMap<object, PreparedEntry>()

/**
 * 32 位出现掩码：字符码点 & 31 落到一位上。掩码只用来廉价排除，不保证命中。
 * @param text - 已折叠的文本。
 * @returns 出现过的字符位集合。
 */
function maskOf(text: string): number {
  let mask = 0
  for (let index = 0; index < text.length; index += 1) {
    mask |= 1 << (text.charCodeAt(index) & 31)
  }
  return mask
}

/**
 * 取（或首次计算）一条索引条目的折叠视图。
 * @param entry - 上游索引条目。
 * @returns 供匹配使用的折叠字段与缓存。
 */
function prepare(entry: FileEntry): PreparedEntry {
  const cached = PREPARED.get(entry)
  if (cached !== undefined) return cached
  const folded = foldText(entry.path.replaceAll('\\', '/'))
  const slash = folded.lastIndexOf('/')
  const prepared: PreparedEntry = {
    folded,
    name: slash < 0 ? folded : folded.slice(slash + 1),
    mask: maskOf(folded),
    hidden: folded.startsWith('.') || folded.includes('/.'),
  }
  PREPARED.set(entry, prepared)
  return prepared
}

/**
 * 一个查询词对一条路径的得分。
 *
 * 分层与上游一致：文件名整词 > 文件名前缀 > 文件名子串 > 路径子串 > 文件名子序列 >
 * 路径子序列；目录行在每一层都加 25，和上游一样让目录先于文件。
 * @param prepared - 折叠后的索引条目。
 * @param kind - 条目类型。
 * @param term - 已折叠的查询词（非空）。
 * @returns 得分；不匹配时 undefined。
 */
function termScore(prepared: PreparedEntry, kind: FileEntry['kind'], term: string): number | undefined {
  const bonus = kind === 'directory' ? 25 : 0
  const { name, folded } = prepared
  if (name === term) return 1000 + bonus
  if (name.startsWith(term)) return 900 + bonus
  if (name.includes(term)) return 700 + bonus
  if (folded.includes(term)) return 500 + bonus
  const byName = looseScore(name, term)
  if (byName !== undefined) return 350 + byName + bonus
  const byPath = looseScore(folded, term)
  return byPath === undefined ? undefined : 250 + byPath + bonus
}

/**
 * 按宽松模糊规则给索引条目排序。
 * @param entries - 工作区索引条目（顺序不重要）。
 * @param query - `@` 后面的路径文本（不含 `/`，调用方已分流）。
 * @param maxResults - 最多返回多少条。
 * @param signal - 取消信号；每扫 512 条检查一次。
 * @returns 排序后的条目；被取消或没有命中时是空数组。
 */
export function rankFileEntries(
  entries: readonly FileEntry[],
  query: string,
  maxResults: number,
  signal?: AbortSignal,
): FileEntry[] {
  const terms = queryTerms(query)
  if (terms.length === 0) return entries.slice(0, maxResults)
  const masks = terms.map(maskOf)
  const hiddenAllowed = query.startsWith('.') || query.includes('/.')
  const ranked: { readonly entry: FileEntry; readonly score: number; readonly order: number }[] = []
  let order = 0
  for (const entry of entries) {
    order += 1
    if (order % 512 === 0 && signal?.aborted === true) return []
    const prepared = prepare(entry)
    if (!hiddenAllowed && prepared.hidden) continue
    let total = 0
    let matched = true
    for (let index = 0; index < terms.length; index += 1) {
      const term = terms[index] as string
      const mask = masks[index] as number
      if ((prepared.mask & mask) !== mask) {
        matched = false
        break
      }
      const score = termScore(prepared, entry.kind, term)
      if (score === undefined) {
        matched = false
        break
      }
      total += score
    }
    if (matched) ranked.push({ entry, score: total, order })
  }
  ranked.sort((left, right) =>
    right.score - left.score
    || (left.entry.kind === 'directory' ? 0 : 1) - (right.entry.kind === 'directory' ? 0 : 1)
    || left.entry.path.length - right.entry.path.length
    || (left.entry.path < right.entry.path ? -1 : left.entry.path > right.entry.path ? 1 : 0))
  return ranked.slice(0, maxResults).map(item => item.entry)
}
