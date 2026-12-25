/**
 * 宿主半部补丁：`@` 文件候选改走宽松排序。
 *
 * 锚点是 `fileReferences` 服务实例上的 `list`（`LocalFileReferenceService.#list` 之上的一层
 * 公开方法）。补丁只改实例，不动原型，随本插件的 fiber 卸载还原；还原前核对当前方法仍是
 * 本次包装，避免覆盖别的插件后装的补丁。
 *
 * 不额外遍历：上游 `list` 已经建好本次查询要用的索引（`indexFor` 返回同一份条目），
 * 补丁只是拿这份条目重新排序，没有第二次磁盘遍历。查询为空或含 `/` 时原样交给上游
 * （空查询是根目录列举，含 `/` 是目录下钻，两边的语义与面包屑都由上游负责）。
 *
 * 索引已就绪且工作目录未变的常见路径里，补丁直接用缓存条目排序，不再让上游把同一份
 * 索引再排一遍：首字母键入时上游负责建索引，之后每次击键只有一次宽松排序。
 */

import type { Diagnostics } from './cordis.ts'
import { rawServiceOf } from './cordis.ts'
import { rankFileEntries, type FileEntry } from './file-rank.ts'

/** 诊断前缀：`dsh web` 的日志里能按它检索本插件的行。 */
const LOG_PREFIX = '[dsh-fuzzy-trigger-search]'

/** 上游默认的候选条数上限；只在 `config` 读不到时兜底。 */
const DEFAULT_MAX_RESULTS = 20

/**
 * 取消检查；包成函数，避免跨 `await` 的属性收窄把第二次判断当成恒假。
 * @param signal - 取消信号。
 * @returns 是否已经取消。
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** 上游 `LocalFileReferenceService` 补丁需要的运行期形状（TS private 字段在产物里仍是普通属性）。 */
interface FileReferenceServiceLike {
  list(agent: unknown, query: string, signal: AbortSignal): Promise<readonly FileEntry[]>
  readonly config?: { readonly maxResults?: number }
  readonly searches?: { get(agent: unknown): CachedSearch | undefined }
  readonly ctx?: { readonly workingDirectory?: { ensure(agent: unknown, signal?: AbortSignal): Promise<string> } }
}

/** 上游按 Agent 缓存的搜索器与它对应的工作目录。 */
interface CachedSearch {
  /** 这份索引对应的工作目录；变了说明上游会重建索引。 */
  readonly cwd?: string
  readonly search?: WorkspaceSearchLike
}

/** 上游 `WorkspaceFileSearch` 里补丁要用的两项。 */
interface WorkspaceSearchLike {
  /** 返回本次查询可用的索引条目；已就绪时同步返回，不会重新遍历。 */
  indexFor(signal?: AbortSignal): Promise<readonly FileEntry[]>
}

/**
 * 取已经就绪的索引条目；索引不存在、工作目录对不上时返回 undefined，由调用方走上游。
 *
 * 上游每次 `list` 都会 `workingDirectory.ensure` 后再比对缓存，这里照做；拿不到工作目录
 * 服务时保守地返回 undefined，让上游自己去判断缓存是否还有效。
 * @param service - 服务实例。
 * @param agent - 目标 Agent。
 * @param signal - 取消信号。
 * @returns 索引条目，或 undefined。
 */
async function warmEntries(
  service: FileReferenceServiceLike,
  agent: unknown,
  signal: AbortSignal,
): Promise<readonly FileEntry[] | undefined> {
  const cached = service.searches?.get(agent)
  const working = service.ctx?.workingDirectory
  if (cached?.search === undefined || typeof cached.search.indexFor !== 'function' || working === undefined) {
    return undefined
  }
  let cwd: string | undefined
  try {
    cwd = await working.ensure(agent, signal)
  } catch {
    return undefined
  }
  if (isAborted(signal) || cwd !== cached.cwd) return undefined
  try {
    return await cached.search.indexFor(signal)
  } catch {
    return undefined
  }
}

/**
 * 安装文件候选补丁。
 * @param service - `ctx.fileReferences`（代理视图或原始实例）。
 * @param diagnostics - 诊断输出。
 * @returns 卸载函数；锚点缺失时是空操作。
 */
export function installFileSearchPatch(service: unknown, diagnostics: Diagnostics = console): () => void {
  if (typeof service !== 'object' || service === null) {
    diagnostics.warn(`${LOG_PREFIX} fileReferences 服务不可用，@ 文件搜索保持上游行为`)
    return () => {}
  }
  const raw = rawServiceOf(service) as unknown as FileReferenceServiceLike & Record<string, unknown>
  const original = raw.list
  if (typeof original !== 'function') {
    diagnostics.warn(`${LOG_PREFIX} fileReferences.list 不存在，@ 文件搜索保持上游行为`)
    return () => {}
  }
  const patched = async function patchedList(
    this: FileReferenceServiceLike,
    agent: unknown,
    query: unknown,
    signal: AbortSignal,
  ): Promise<readonly FileEntry[]> {
    const text = typeof query === 'string' ? query : ''
    // 空查询是根目录列举，含 `/` 是目录下钻：两边的语义与面包屑都由上游负责。
    if (text.trim() === '' || text.includes('/')) return original.apply(this, [agent, text, signal])
    const service = this
    const warm = await warmEntries(service, agent, signal)
    const config = this.config ?? raw.config
    const maxResults = typeof config?.maxResults === 'number' ? config.maxResults : DEFAULT_MAX_RESULTS
    let strict: readonly FileEntry[] | undefined
    let entries = warm
    if (entries === undefined) {
      // 索引还没建（本会话首次键入）或工作目录变了：让上游准备索引并算出直出结果。
      strict = await original.apply(this, [agent, text, signal])
      if (isAborted(signal)) return strict
      const search = (this.searches ?? raw.searches)?.get(agent)?.search
      if (search !== undefined && typeof search.indexFor === 'function') {
        try {
          entries = await search.indexFor(signal)
        } catch {
          // 索引没建起来（遍历失败 / 取消）时不改变上游已经算出的结果。
          return strict
        }
      }
    }
    if (entries === undefined) return strict ?? original.apply(this, [agent, text, signal])
    if (isAborted(signal)) return strict ?? []
    const ranked = rankFileEntries(entries, text, maxResults, signal)
    if (ranked.length === 0) return strict ?? original.apply(this, [agent, text, signal])
    // 宽排序理论上覆盖上游的每一层命中；仍把上游结果里没出现的条目补在后面兜底。
    const seen = new Set(ranked.map(entry => entry.path))
    const merged = [...ranked, ...(strict ?? []).filter(entry => !seen.has(entry.path))]
    return merged.slice(0, maxResults)
  }
  raw.list = patched as FileReferenceServiceLike['list']
  return () => {
    if (raw.list === (patched as unknown as FileReferenceServiceLike['list'])) {
      raw.list = original
    } else {
      diagnostics.warn(`${LOG_PREFIX} fileReferences.list 已被其它补丁替换，跳过还原`)
    }
  }
}
