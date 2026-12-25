/**
 * `@` 会话候选的宽松排序（宿主半部）。
 *
 * 上游 `SessionReferenceResolver.listCandidates` 用共享文本索引：标题只认「从词首开始的
 * 子序列」，所以跳字母缩写（如 `ssfn` 找 `session-search` 尾部的片段）经常落空。这里在
 * 同一份已建好的会话索引上重新打分：标题 / 展示名按宽松子序列，会话 id 与工作目录仍只按
 * 连续子串；排序保留上游的「工作目录亲和」优先，再按相关度。
 *
 * 命中字段的区分照抄上游：标题恰好等于会话 id 时，id 不参与模糊匹配，只作为子串键，
 * 否则一串随机 id 会被任意字母序命中。
 */

import { queryTerms, scoreFields } from './search.ts'

/** 上游索引条目：会话记录加投影出来的标签。 */
export interface LabelledSession {
  readonly record: {
    readonly header: {
      readonly id: string
      readonly cwd?: string
      readonly createdAt: number
    }
  }
  readonly label: string
  readonly displayTitle: string
}

/** 上游返回的会话候选（本插件只重排、不改形状）。 */
export interface RankedSessionCandidate {
  readonly sessionId: string
  readonly label: string
  readonly displayTitle: string
  readonly cwd?: string
  readonly sameWorkspace: boolean
  readonly createdAt: number
}

/**
 * 工作目录亲和等级：0 = 与目标会话同工作区，1 = 工作目录未知，2 = 其它工作区。
 * @param candidateCwd - 候选会话的工作目录。
 * @param targetCwd - 发起 `@` 的会话工作目录。
 * @returns 等级，越小越靠前。
 */
function affinityRank(candidateCwd: string | undefined, targetCwd: string | undefined): number {
  if (candidateCwd !== undefined && targetCwd !== undefined && candidateCwd === targetCwd) return 0
  if (candidateCwd === undefined) return 1
  return 2
}

/**
 * 给会话索引条目排序并投影成候选。
 * @param items - 上游会话索引里的全部条目（`index.search('')`）。
 * @param query - `@` 后面的查询词。
 * @param targetCwd - 发起 `@` 的会话工作目录。
 * @param limit - 最多返回多少条。
 * @returns 排好序的候选；没有命中时是空数组。
 */
export function rankSessionCandidates(
  items: readonly LabelledSession[],
  query: string,
  targetCwd: string | undefined,
  limit: number,
): RankedSessionCandidate[] {
  const terms = queryTerms(query)
  if (terms.length === 0) return []
  const scored: { readonly item: LabelledSession; readonly score: number; readonly order: number }[] = []
  let order = 0
  for (const item of items) {
    order += 1
    const id = item.record.header.id
    const score = scoreFields({
      fuzzy: [item.label, item.displayTitle].filter(name => name !== id),
      substring: [id, item.record.header.cwd],
    }, terms)
    if (score !== undefined) scored.push({ item, score, order })
  }
  scored.sort((left, right) =>
    affinityRank(left.item.record.header.cwd, targetCwd) - affinityRank(right.item.record.header.cwd, targetCwd)
    || right.score - left.score
    || left.order - right.order)
  return scored.slice(0, limit).map(({ item }) => {
    const { id, cwd, createdAt } = item.record.header
    return {
      sessionId: id,
      label: item.label,
      displayTitle: item.displayTitle,
      ...(cwd === undefined ? {} : { cwd }),
      sameWorkspace: cwd !== undefined && cwd === targetCwd,
      createdAt,
    }
  })
}
