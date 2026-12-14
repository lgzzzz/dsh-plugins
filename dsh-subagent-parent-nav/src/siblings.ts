/**
 * 同级行的纯计算：从当前会话出发，列出「同一个直接父会话下的全部子智能体」，**包括当前会话自己**。
 *
 * 数据来源与上游标题栏的血缘切换器一致，取的是**父会话的** `subagentCatalog` 投影——
 * 那是唯一一处「父会话点名了自己的全部直接子智能体」的地方：
 *   1. 先按 `lineage.ts` 的同一条优先级认出当前会话的直接父会话；
 *   2. 再读该父会话已持有的 `subagentCatalog` 投影，逐条取出子会话；
 *   3. 标出哪一行是当前会话，去掉外部执行（它没有本地会话可跳转），并按 id 去重。
 *
 * **顺序与父会话面板「子智能体」一栏逐行一致**：这一栏在 0.3 起是注册到
 * `ctx.sessionPanelActivities` 的活动 `subagents`，顺序由上游 `ui-subagent` 的
 * `subagentActivities` 给每个活动算出的 `status` / `time` 再经会话面板的
 * `groupActivityItems` 排出——未结束的（运行中）排前面、按这一回合的开始时间倒序；
 * 已结束的按最后一回合的结束时间倒序，拿不到时按会话最近更新时间（最后一回合正常关闭的）
 * 或它与目录创建时间中较晚的那个；并列的保持目录顺序。于是「从主智能体面板点进某个
 * 子智能体」之后，同级一栏里这一行仍落在它刚才所在的位置，两处看到的顺序是同一份。
 *
 * 父会话的投影可能还没被这个 Client 读过（页面重开后直接落在子会话里就是这样）：此时
 * 这里交出 `catalogLoaded: false`，由调用方决定要不要催一次投影读取。本模块不做 IO，
 * 这样「有没有同级可显示」能在纯函数里测清楚。
 */
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SubagentCatalogEntry, SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
// 类型导入（不引入任何名字）：加载会话状态表的 `SessionStatusSnapshot` 类型。
// 组件那边的空类型导入负责把 `useSessionStatus` 标准 props 合并进来。
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import { parentOf } from './lineage.ts'

/** 「同级智能体」一栏里的一行。 */
export interface SiblingRow {
  /** 这个会话的 id；点这一行就切到它。 */
  readonly sessionId: SessionId
  /** 会话标题：创建标签优先，其次会话标题，再次子智能体名字，都没有就退回 id。 */
  readonly title: string
  /**
   * 该会话此刻是否在运行。判定与父会话面板同一份依据：先看会话状态表
   * （`uiSession.sessionStatus`，孩子作为目录行时列表行可能不带实时运行位），
   * 再退回会话列表行；两者都没有时为 false。
   */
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
  /**
   * 会话状态表（`uiSession.sessionStatus`）。父会话面板的运行中判定就是
   * 「状态表优先、列表行兜底」，这里用同一份，两处的排序分档才不会分叉。
   */
  readonly statuses: SessionStatusSnapshot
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
  /** 该父会话的全部子智能体，按父会话面板的显示顺序，含当前会话；没有时为空数组。 */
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
 * 一行在父会话面板「子智能体」活动里的排序键（时间分量），逐条复算上游 `ui-subagent`
 * 的 `subagentActivities`（`SubagentCatalog.tsx`）给每个活动算出的 `time`：
 *
 *   - 运行中：`subagentTiming.active.since`（这一回合的开始时间），拿不到时用目录创建时间；
 *   - 已结束且最后一回合正常关闭（`subagentTiming.lastTurnCompleted === true`）：
 *     `subagentTiming.lastTurnEndedAt`，拿不到时用会话最近更新时间；
 *   - 其余（还没跑过、异常结束）：同样是 `lastTurnEndedAt`，拿不到时取会话最近更新时间
 *     与目录创建时间中较晚的那个。
 *
 * 上游只有「最后一回合正常关闭」这一档会略过创建时间；三种情形下的取值必须与它逐字一致，
 * 否则时间落在同两侧时同级栏与父会话面板会换位。
 *
 * @param row - 同级行（其中的 `running` 已按上游 `isRunning` 判过）。
 * @param summary - 该会话的列表行，缺行时按上游同样退回创建时间。
 * @param createdAt - 目录里记下的创建时间。
 * @returns 该行在上游活动列表里的 `time`。
 */
function activityTimeOf(
  row: SiblingRow,
  summary: SessionListState['byId'][SessionId] | undefined,
  createdAt: number,
): number {
  const timing = summary?.projectionValues?.subagentTiming
  if (row.running) return timing?.active?.since ?? createdAt
  const ended = timing?.lastTurnEndedAt
  if (ended !== undefined) return ended
  if (summary !== undefined && timing?.lastTurnCompleted === true) return summary.updatedAt
  return Math.max(summary?.updatedAt ?? 0, createdAt)
}

/**
 * 父会话面板「子智能体」一栏的显示顺序，复算上游 `ui-subagent` 活动 `subagents` 的排法：
 * `subagentActivities` 给出每项的 `status` 与 `time`，会话面板的 `groupActivityItems`
 * 再把它分进未结束 / 已结束两组——未结束的（这一栏里只有「运行中」）在前，组内按 `time`
 * 倒序；已结束的（完成、未运行）在后，同样按 `time` 倒序。
 *
 * 上游活动列表里还可能有 attention / waiting 两档未结束项，子智能体活动不会产生它们，
 * 所以这里的分组就是「运行中 / 其余」，组内只有时间一档。并列时 `Array.prototype.sort`
 * 稳定，保持输入顺序——即目录顺序，与上游按目录前序生成的 `time` 并列时的次序相同。
 *
 * 上游那一栏把外部执行也排在同一张表里；这一栏把它们过滤掉不影响其余行的相对次序，
 * 所以过滤后再排，得到的顺序与父会话面板里同一些行的顺序逐行相同。
 *
 * @param drafts - 同级行与它们各自在目录里的创建时间，按目录顺序。
 * @param summaries - 会话列表行。
 * @returns 与父会话面板同序的行。
 */
function orderLikeParentPanel(
  drafts: readonly { readonly row: SiblingRow; readonly createdAt: number }[],
  summaries: SiblingInput['summaries'],
): SiblingRow[] {
  const ongoing: { readonly row: SiblingRow; readonly at: number }[] = []
  const settled: { readonly row: SiblingRow; readonly at: number }[] = []
  for (const { row, createdAt } of drafts) {
    const item = { row, at: activityTimeOf(row, summaries[row.sessionId], createdAt) }
    if (row.running) ongoing.push(item)
    else settled.push(item)
  }
  const latestFirst = (left: { readonly at: number }, right: { readonly at: number }): number => right.at - left.at
  ongoing.sort(latestFirst)
  settled.sort(latestFirst)
  return [...ongoing, ...settled].map(item => item.row)
}

/**
 * 从当前会话出发，列出同一父会话下的全部子智能体（含自己）。
 *
 * 行序与父会话面板「子智能体」一栏一致（见 {@link orderLikeParentPanel}）。父会话认不出来、
 * 或目录还没读到时，`rows` 为空。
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
  const drafts: { row: SiblingRow; createdAt: number }[] = []
  for (const entry of catalog) {
    // 外部执行没有本地子会话，跳过去只会落到空页面。
    if (entry.mode === 'external') continue
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    const summary = input.summaries[entry.id]
    drafts.push({
      createdAt: entry.createdAt,
      row: {
        sessionId: entry.id,
        title: titleOf(entry, summary),
        // 上游 `SubagentCatalog.tsx` 的 `isRunning`（未导出）就是这个判据：状态表优先，
        // 列表行的 `running` 兜底；`deriveCatalogs` 与 `subagentActivities` 都用它。
        running: (input.statuses.get(entry.id)?.running ?? summary?.running) === true,
        mode: entry.mode,
        current: entry.id === input.sessionId,
      },
    })
  }
  return { parentId, catalogLoaded: true, rows: orderLikeParentPanel(drafts, input.summaries) }
}
