/**
 * 同级行的纯计算：从当前会话出发，列出「同一个直接父会话下的全部子智能体」，**包括当前会话自己**。
 *
 * 数据来源与上游标题栏的血缘切换器一致，取的是**父会话的** `subagentCatalog` 投影——
 * 那是唯一一处「父会话点名了自己的全部直接子智能体」的地方：
 *   1. 先按 `lineage.ts` 的同一条优先级认出当前会话的直接父会话；
 *   2. 再读该父会话已持有的 `subagentCatalog` 投影，逐条取出子会话；
 *   3. 标出哪一行是当前会话，去掉外部执行（它没有本地会话可跳转），并按 id 去重。
 *
 * **顺序只跟父会话目录的事件顺序走**，也就是各子智能体的创建顺序。这一栏不做任何
 * 「运行中提前 / 最近活跃提前」的再排序：那种排序会让行随会话活动来回跳动，鼠标
 * 正要点的位置每一秒都可能换人。新出现的同级只追加在末尾，已有行的相对位置不动。
 *
 * 父会话的投影可能还没被这个 Client 读过（页面重开后直接落在子会话里就是这样）：此时
 * 这里交出 `catalogLoaded: false`，由调用方决定要不要催一次投影读取。本模块不做 IO，
 * 这样「有没有同级可显示」能在纯函数里测清楚。
 */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SubagentCatalogEntry, SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { parentOf } from './lineage.ts'

/** 「同级智能体」一栏里的一行。 */
export interface SiblingRow {
  /** 这个会话的 id；点这一行就切到它。 */
  readonly sessionId: SessionId
  /** 会话标题：创建标签优先，其次会话标题，再次子智能体名字，都没有就退回 id。 */
  readonly title: string
  /** 该会话此刻是否在运行；拿不到它的列表行时为 false。 */
  readonly running: boolean
  /** 父会话目录记下的创建方式。 */
  readonly mode: 'one-shot' | 'continuable' | 'unknown'
  /** 是否是当前正在看的那个会话；是的话这一行只标出位置，不提供跳转。 */
  readonly current: boolean
}

/** 计算同级所需的全部输入。 */
export interface SiblingInput {
  /** 当前会话。 */
  readonly sessionId: SessionId
  /** 当前会话的 `subagent` 地址（不是子会话时为空）。 */
  readonly address: SubagentAddress | null | undefined
  /** 会话列表行，按 id 索引。 */
  readonly summaries: SessionListState['byId']
  /** 已持有会话的投影快照，按父会话 id 索引。 */
  readonly projections: SessionListState['projectionsBySession']
}

/** 同级计算的结果。 */
export interface SiblingResult {
  /** 当前会话的直接父会话；根会话或本机认不出时为 undefined。 */
  readonly parentId: SessionId | undefined
  /**
   * 父会话的目录投影是否已经被这个 Client 读过。false 时 `rows` 必然为空，
   * 调用方可以催一次 `sessions.refreshProjections(parentId)` 再等快照更新。
   */
  readonly catalogLoaded: boolean
  /** 该父会话的全部子智能体，按创建顺序，含当前会话；没有时为空数组。 */
  readonly rows: readonly SiblingRow[]
}

/** 没有父会话时的固定返回值，避免每次渲染都新建对象。 */
const EMPTY: SiblingResult = { parentId: undefined, catalogLoaded: false, rows: [] }

/**
 * 认当前会话的直接父会话，与「主智能体」一栏用同一条依据链。
 *
 * @param input - 当前会话、它的地址、会话列表行与投影快照。
 * @returns 父会话 id；根会话或本机拿不到任何依据时为 undefined。
 */
export function siblingParentOf(input: SiblingInput): SessionId | undefined {
  return parentOf(input.sessionId, input.address, input.summaries, input.projections)
}

/**
 * 父会话目录里这一行该显示什么标题。
 *
 * 创建标签是人写下的意图，最贴近这一行在父会话里的叫法；会话标题由 Host 从对话里生成，
 * 通常也贴切；子智能体名字（`name`）是唯一名，适合在前两者都缺时兜底。
 *
 * @param entry - 父会话目录里的一行。
 * @param summary - 该子会话的会话列表行。
 * @returns 展示标题。
 */
function titleOf(
  entry: Exclude<SubagentCatalogEntry, { mode: 'external' }>,
  summary: SessionListState['byId'][SessionId] | undefined,
): string {
  const label = entry.label
  if (label !== undefined && label !== '') return label
  const title = summary?.title
  if (title !== undefined && title !== '') return title
  // 名字只记在版本 3 起的目录行上，历史行没有。
  const name = 'name' in entry ? entry.name : undefined
  return name !== undefined && name !== '' ? name : entry.id
}

/**
 * 从当前会话出发，列出同一父会话下的全部子智能体（含自己）。
 *
 * 行序就是父会话目录的事件顺序，也就是创建顺序，**不再排序**：运行状态变化、最近活跃
 * 时间变化都不影响行位置，避免鼠标下的行跳动。父会话认不出来、或目录还没读到时，
 * `rows` 为空。
 *
 * @param input - 当前会话、它的地址、会话列表行与投影快照。
 * @returns 父会话、目录是否已读，以及同级行（含当前会话）。
 */
export function siblingRows(input: SiblingInput): SiblingResult {
  const parentId = siblingParentOf(input)
  if (parentId === undefined) return EMPTY
  const catalog = input.projections[parentId]?.values?.subagentCatalog
  if (catalog === undefined) return { parentId, catalogLoaded: false, rows: [] }
  const seen = new Set<SessionId>()
  const rows: SiblingRow[] = []
  for (const entry of catalog) {
    // 外部执行没有本地子会话，跳过去只会落到空页面。
    if (entry.mode === 'external') continue
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    const summary = input.summaries[entry.id]
    rows.push({
      sessionId: entry.id,
      title: titleOf(entry, summary),
      running: summary?.running === true,
      mode: entry.mode,
      current: entry.id === input.sessionId,
    })
  }
  return { parentId, catalogLoaded: true, rows }
}
