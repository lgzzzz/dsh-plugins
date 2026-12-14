/**
 * 宿主半部补丁：`@` 会话候选改走宽松排序。
 *
 * 锚点是 `sessionReferenceResolver` 实例上的 `listCandidates`；Remote 的 `candidates`
 * 端点（`remoteExportCandidates`）每次都经 `this.listCandidates` 转发，所以改实例方法
 * 就同时覆盖 Web 与其它读这份 Remote 的入口。
 *
 * 不额外列会话：上游每次调用都会把全部会话写进同一个 `candidateIndex`；补丁在调用之后
 * 直接 `search('')` 取这份条目重新打分，没有第二次 `sessionQuery.listSessions`。
 * 上游结果里没被本插件重新命中的候选会补在后面兜底，保证集合只增不减。
 */

import type { Diagnostics } from './cordis.ts'
import { rawServiceOf } from './cordis.ts'
import { rankSessionCandidates, type LabelledSession, type RankedSessionCandidate } from './session-rank.ts'

/** 诊断前缀。 */
const LOG_PREFIX = '[dsh-trigger-fuzzy-search]'

/** 上游默认候选上限；读不到 config 时兜底。 */
const DEFAULT_CANDIDATE_LIMIT = 50

/** 上游 `SessionReferenceResolver` 补丁需要的运行期形状。 */
interface SessionResolverLike {
  listCandidates(
    agent: unknown,
    query?: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<readonly RankedSessionCandidate[]>
  /** 最近一次调用留下的会话索引（TS private，产物里是普通属性）。 */
  readonly candidateIndex?: { search(query: string): readonly LabelledSession[] }
  readonly config?: { readonly candidateLimit?: number }
}

/** 发起 `@` 的 Agent 只需要工作目录这一项。 */
interface AgentLike {
  readonly session?: { readonly header?: { readonly cwd?: string } }
}

/**
 * 安装会话候选补丁。
 * @param service - `ctx.sessionReferenceResolver`（代理视图或原始实例）。
 * @param diagnostics - 诊断输出。
 * @returns 卸载函数；锚点缺失时是空操作。
 */
export function installSessionReferencePatch(service: unknown, diagnostics: Diagnostics = console): () => void {
  if (typeof service !== 'object' || service === null) {
    diagnostics.warn(`${LOG_PREFIX} sessionReferenceResolver 服务不可用，@ 会话搜索保持上游行为`)
    return () => {}
  }
  const raw = rawServiceOf(service) as unknown as SessionResolverLike & Record<string, unknown>
  const original = raw.listCandidates
  if (typeof original !== 'function') {
    diagnostics.warn(`${LOG_PREFIX} sessionReferenceResolver.listCandidates 不存在，@ 会话搜索保持上游行为`)
    return () => {}
  }
  const patched = async function patchedListCandidates(
    this: SessionResolverLike,
    agent: unknown,
    query?: string,
    limit?: number,
    signal?: AbortSignal,
  ): Promise<readonly RankedSessionCandidate[]> {
    // 上游先跑：它负责校验参数、列出会话、更新候选索引（标题投影的零 IO 读取也在这里）。
    const strict = await original.apply(this, [agent, query, limit, signal])
    const text = typeof query === 'string' ? query : ''
    if (text.trim() === '' || signal?.aborted === true) return strict
    const index = this.candidateIndex ?? raw.candidateIndex
    if (index === undefined || typeof index.search !== 'function') return strict
    const items = index.search('')
    if (items.length === 0) return strict
    const config = this.config ?? raw.config
    const effectiveLimit = Number.isSafeInteger(limit) && (limit as number) > 0
      ? (limit as number)
      : (typeof config?.candidateLimit === 'number' ? config.candidateLimit : DEFAULT_CANDIDATE_LIMIT)
    const targetCwd = (agent as AgentLike | undefined)?.session?.header?.cwd
    const ranked = rankSessionCandidates(items, text, targetCwd, effectiveLimit)
    if (ranked.length === 0) return strict
    // 兜底：本插件没重新命中的上游候选补在后面，集合只增不减。
    const seen = new Set(ranked.map(candidate => candidate.sessionId))
    const merged = [...ranked]
    for (const candidate of strict) {
      if (merged.length >= effectiveLimit) break
      if (seen.has(candidate.sessionId)) continue
      merged.push(candidate)
    }
    return merged
  }
  raw.listCandidates = patched as SessionResolverLike['listCandidates']
  return () => {
    if (raw.listCandidates === (patched as unknown as SessionResolverLike['listCandidates'])) {
      raw.listCandidates = original
    } else {
      diagnostics.warn(`${LOG_PREFIX} sessionReferenceResolver.listCandidates 已被其它补丁替换，跳过还原`)
    }
  }
}
