/**
 * 浏览器半部：给 `@` / `/` 候选源加一轮宽松的补充筛选。
 *
 * 上游每个触发源（`/command`、`/skill`、`@plugin` ……）自己决定怎么过滤：`/` 走共享文本
 * 索引，子序列必须从词首起步，描述也不参与；`@plugin` 只做大小写不敏感的连续子串。
 * 这里在**不新增触发源、不改上游代码**的前提下包一层：先用原文查询走上游拿「直出结果」，
 * 再用空查询拿到该源的完整候选池，用本插件的宽松打分（任意位置起跳的缩写 + 描述子串）
 * 补上上游漏掉的条目，追加在直出结果后面。
 *
 * 空查询一定走上游原样返回（`/` 的分区行、`@` 的目录列举都靠它），所以这里只改「已经
 * 开始输入」之后的结果。候选池来自上游自己的缓存（命令目录、技能目录、插件清单），
 * 每个源都已经按击键频率在为上游服务，不会产生新的磁盘遍历或额外 RPC。
 *
 * `@reference`（文件 / 会话）不在这里包：它的文件与会话匹配在宿主半部，客户端再包一层
 * 只会把同一份 RPC 打两遍。
 */

import type { Diagnostics } from './cordis.ts'
import { rawServiceOf } from './cordis.ts'
import { queryTerms, scoreFields } from './search.ts'

/** 浏览器控制台里的诊断前缀。 */
const LOG_PREFIX = '[dsh-fuzzy-trigger-search]'

/** 每次击键最多补多少条候选：补太多会把直出结果压出可视区。 */
const MAX_EXTRAS = 12

/** 菜单候选（结构取自输入触发契约，只用到显示与搜索相关的字段）。 */
export interface MenuCandidate {
  /** 候选身份：选择载荷，也是与直出结果去重的键。 */
  readonly name: string
  /** 显示标题；缺省时用名字。 */
  readonly label?: string
  /** 行尾说明；本插件把它作为只收连续子串的搜索字段。 */
  readonly description?: string
  /** 需要行尾内联参数的命令才有；内联位置下上游会过滤掉这些行。 */
  readonly hint?: string
  /** 分区标题；补进来的行按调用方决定是否去掉。 */
  readonly section?: string
  readonly [extra: string]: unknown
}

/** 候选请求（字段取自输入触发契约）。 */
export interface CandidateRequest {
  /** 触发字符与光标之间的文本。 */
  readonly query: string
  /** `@` 引号路径是否未闭合。 */
  readonly quoted?: boolean
  /** 触发词位于草稿开头还是行内。 */
  readonly position: 'leading' | 'inline'
  /** 本菜单是否由一次目录下钻打开。 */
  readonly drilled: boolean
  /** 查询被替换 / 菜单关闭时取消。 */
  readonly signal: AbortSignal
}

/** 一个触发源的会话投影；本插件只透传。 */
export interface ClientSessionContext {
  readonly sessionId: string
}

/** 一个输入触发源；本插件只包 `candidates`，其余回调原样透传。 */
export interface TriggerSource {
  readonly trigger: '@' | '/'
  readonly name: string
  /** 菜单是否渲染源标题行；决定补进来的行要不要保留分区标题。 */
  readonly showGroupTitle?: boolean
  candidates(
    session: ClientSessionContext,
    request: CandidateRequest,
  ): Promise<readonly MenuCandidate[]>
  readonly [extra: string]: unknown
}

/** `ctx.inputTriggers` 的运行期形状（名册是 TS private，产物里是普通属性）。 */
interface TriggerServiceLike {
  registerSource(source: TriggerSource): () => void
  readonly live?: { readonly sources?: TriggerSource[] }
  readonly [extra: string]: unknown
}

/** 浏览器根上下文里本插件用到的两项。 */
interface ClientContextLike {
  readonly inputTriggers: TriggerServiceLike
  effect(callback: () => (() => void) | void, label?: string): (() => void) | void
}

/** Cordis 服务注入：等输入触发服务就位后再装补丁。 */
export const inject = ['inputTriggers']

/**
 * 判断是否跳过某个源：`@reference` 的文件 / 会话匹配由宿主半部负责。
 * @param source - 触发源。
 * @returns 是否跳过包装。
 */
function skipSource(source: TriggerSource): boolean {
  return source.trigger === '@' && source.name === 'reference'
}

/**
 * 去掉候选的分区标题，避免补进来的行在列表中间插入新的小标题。
 * @param candidate - 原候选。
 * @returns 去掉 `section` 的候选。
 */
function withoutSection(candidate: MenuCandidate): MenuCandidate {
  const { section: _section, ...rest } = candidate
  return rest
}

/**
 * 合并直出结果与宽松补充结果（纯函数，测试直接驱动）。
 *
 * 直出结果保持上游顺序在前；补充结果按本插件得分排序、最多 {@link MAX_EXTRAS} 条，
 * 追加在后面。重复候选按 `name` 去掉。
 * @param direct - 上游按原查询返回的候选。
 * @param pool - 上游按空查询返回的完整候选池。
 * @param query - 用户输入的查询词。
 * @param position - 触发词位置；内联时过滤需要参数的命令行。
 * @param stripSections - 是否去掉补充结果的分区标题（源自己有标题行时去掉）。
 * @returns 合并后的候选。
 */
export function mergeCandidates(
  direct: readonly MenuCandidate[],
  pool: readonly MenuCandidate[],
  query: string,
  position: CandidateRequest['position'],
  stripSections: boolean,
): readonly MenuCandidate[] {
  const terms = queryTerms(query)
  if (terms.length === 0) return direct
  const seen = new Set(direct.map(candidate => candidate.name))
  const extras: { readonly candidate: MenuCandidate; readonly score: number; readonly order: number }[] = []
  let order = 0
  for (const candidate of pool) {
    order += 1
    if (seen.has(candidate.name)) continue
    if (position !== 'leading' && candidate.hint !== undefined) continue
    const score = scoreFields({
      fuzzy: [candidate.name, candidate.label],
      substring: [candidate.description],
    }, terms)
    if (score === undefined) continue
    extras.push({ candidate, score, order })
  }
  extras.sort((left, right) => right.score - left.score || left.order - right.order)
  const picked = extras.slice(0, MAX_EXTRAS).map(({ candidate }) =>
    stripSections ? withoutSection(candidate) : candidate)
  return [...direct, ...picked]
}

/**
 * 包住一个触发源的 `candidates`：直出结果 + 空查询候选池的宽松补充。
 * @param source - 触发源。
 * @param restores - 收集还原函数。
 * @param diagnostics - 诊断输出。
 * @param warned - 每类告警只报一次。
 */
function wrapSource(
  source: TriggerSource,
  restores: (() => void)[],
  diagnostics: Diagnostics,
  warned: Set<string>,
): void {
  const original = source.candidates
  if (typeof original !== 'function') return
  const patched = async function patchedCandidates(
    this: TriggerSource,
    session: ClientSessionContext,
    request: CandidateRequest,
  ): Promise<readonly MenuCandidate[]> {
    const direct = await original.apply(this, [session, request])
    if (request.query.trim() === '' || request.signal.aborted) return direct
    let pool: readonly MenuCandidate[]
    try {
      // 空查询走上游自己的缓存（目录 / 技能表 / 插件清单），等价于「该源本来就有哪些条目」。
      pool = await original.apply(this, [session, { ...request, query: '' }])
    } catch (error) {
      const message = `候选池读取失败（${source.trigger}${source.name}）：${String(error)}`
      if (!warned.has(message)) {
        warned.add(message)
        diagnostics.warn(`${LOG_PREFIX} ${message}`)
      }
      return direct
    }
    if (request.signal.aborted) return direct
    return mergeCandidates(direct, pool, request.query, request.position, source.showGroupTitle !== false)
  }
  source.candidates = patched
  restores.push(() => {
    if (source.candidates === patched) source.candidates = original
  })
}

/**
 * 安装浏览器半部：包住触发源名册并拦截后续注册。
 *
 * 名册是输入触发服务的内部状态，没有公开的枚举接口；这是唯一能同时覆盖「已注册」与
 * 「之后注册」两类源的位置。名册读不到时只记一条告警，页面其余功能不受影响。
 * @param ctx - 浏览器根上下文。
 */
export function apply(ctx: ClientContextLike): void {
  ctx.effect(() => {
    const raw = rawServiceOf(ctx.inputTriggers) as TriggerServiceLike & Record<string, unknown>
    const sources = raw.live?.sources
    if (!Array.isArray(sources)) {
      console.warn(`${LOG_PREFIX} 取不到触发源名册，@ / 候选不补充宽松匹配`)
      return
    }
    const originalRegister = raw.registerSource
    if (typeof originalRegister !== 'function') return
    const restores: (() => void)[] = []
    const touched = new WeakSet<object>()
    const warned = new Set<string>()
    const wrap = (source: TriggerSource): void => {
      if (typeof source !== 'object' || source === null) return
      if (touched.has(source) || skipSource(source)) return
      try {
        wrapSource(source, restores, console, warned)
      } catch (error) {
        console.warn(`${LOG_PREFIX} 包装 ${source.trigger}${source.name} 失败：`, error)
        return
      }
      touched.add(source)
    }
    const patchedRegister = function patchedRegisterSource(source: TriggerSource): () => void {
      wrap(source)
      return originalRegister.call(raw, source)
    }
    raw.registerSource = patchedRegister
    for (const source of [...sources]) wrap(source)
    return () => {
      if (raw.registerSource === patchedRegister) raw.registerSource = originalRegister
      for (const restore of restores.reverse()) restore()
    }
  }, 'dsh-fuzzy-trigger-search: 触发源候选')
}
