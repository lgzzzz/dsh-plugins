/**
 * 全局等待队列的纯逻辑：把 `sudo_bash` 的 sudo 提示与 `uiSession.pendingInteractions` 里的
 * 工具审批合并成一条队列，一次只显示队首。
 *
 * 这里不依赖 DOM 或 React，也不引用任何 DSH 包的运行时值（仅 type-only 导入），
 * Node 测试可以直接导入验证。真实的 `PendingApproval` 与 `SessionListState` 通过结构子集
 * 参与类型检查，不复制也不改写宿主审批。
 */
import type { PromptRequester, PromptView } from '../protocol.ts'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
// 触发 `SessionProjectionMap.subagentCatalog` 的模块声明合并（只用于读显示名）。
import type {} from '@deepseek-ai/dsh-subagent/client'

/** 用户在一条工具审批上做的决定（与 dsh-client-ui-approval 的 ApprovalDecision 逐字一致）。 */
export type ApprovalDecision = 'allowed-once' | 'rejected'

/** 审批的本地化展示文案：`en` 必填，其余语言可缺省。 */
export interface ApprovalDisplayReason {
  readonly en: string
  readonly [locale: string]: string
}

/**
 * 统一队列只依赖 `PendingApproval` 的结构子集：显示与排队用 kind/key/sessionId/toolName，
 * 作答只用 answerable/answer。真实的 `PendingApproval` 实例天然满足。
 */
export interface ApprovalLike {
  readonly kind: 'approval'
  readonly key: string
  readonly sessionId: string
  readonly toolName: string
  readonly callId?: unknown
  readonly reason?: string
  readonly displayReason?: ApprovalDisplayReason
  readonly answerable: boolean
  answer(outcome: ApprovalDecision): Promise<void>
}

/** 本地化展示文本：`en` 必填，其余语言可缺省。 */
export type ApprovalLocalizedText = ApprovalDisplayReason

/** 可挂在 approval-intent question 上的风险文案（上游 CUA 应用授权用固定文案补上）。 */
export interface ApprovalQuestionWarning {
  readonly label?: string
  readonly title: string
  readonly detail: string
}

/** 审批意图 question 的 intent 字段（`kind === 'approval'`）。 */
export interface ApprovalQuestionIntent {
  readonly kind: 'approval'
  readonly approve: string
  readonly reject: string
  readonly remember?: { readonly approve: string; readonly reject: string }
  readonly subject?: { readonly name: string; readonly icon?: string }
  readonly display?: {
    readonly question: ApprovalLocalizedText
    readonly detail?: ApprovalLocalizedText
    readonly approve?: ApprovalLocalizedText
  }
  /** 前向兼容：未来第三方 intent 可附带与 CUA 相同的风险说明结构。 */
  readonly warning?: ApprovalQuestionWarning
}

/** `PendingQuestion.questions` 中一个问题的结构子集。 */
export interface ApprovalQuestionItem {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: boolean
  readonly intent?: ApprovalQuestionIntent
}

/** 问题卡片的响应式快照子集（用于倒计时与可作答状态）。 */
export interface ApprovalQuestionSnapshot {
  readonly state?: string
  readonly waitState?: string
  readonly countdown?: { readonly remainingMs: number; readonly running: boolean }
  readonly autoReject?: { readonly remainingMs: number; readonly hold: () => void }
  readonly channel: 'waterfall' | 'rpc' | 'none'
  readonly closed: boolean
}

/**
 * 一个 `kind: 'question'` 且 `intent.kind === 'approval'` 的待处理问题。
 * 与上游 ApplicationApproval 一样只接管单问题批次，以保留精确的回答语义。
 */
export interface ApprovalIntentQuestionLike {
  readonly kind: 'question'
  readonly key: string
  readonly sessionId: string
  readonly questions: readonly ApprovalQuestionItem[]
  getSnapshot(): ApprovalQuestionSnapshot
  subscribe(listener: () => void): () => void
  answer(answer: { readonly answers: readonly { readonly id: string; readonly selected: readonly string[] }[] }): Promise<void>
}

/** 统一队列可处理的审批类交互：工具审批，或 approval-intent question。 */
export type ApprovalInteraction = ApprovalLike | ApprovalIntentQuestionLike

/** 统一队列中的一项：一条 sudo 提示，或一条审批类交互。 */
export type QueueItem<TApproval extends ApprovalInteraction = ApprovalInteraction> =
  | QueueItemBase & { readonly source: 'sudo'; readonly prompt: PromptView }
  | QueueItemBase & { readonly source: 'approval'; readonly approval: TApproval }

/** 队列内唯一的稳定键。 */
export interface QueueItemBase {
  readonly key: string
}

/**
 * sudo 提示在合并队列里的键。
 * @param id - PromptView.id（每次提示随机生成）。
 * @returns 带来源前缀的队列键。
 */
export function sudoQueueKey(id: string): string {
  return `sudo:${id}`
}

/**
 * 审批在合并队列里的键。
 * @param sessionId - 审批所属会话。
 * @param key - PendingApproval.key（宿主审批域内的一次性渲染标识）。
 * @returns 带来源前缀与会话的队列键。
 */
export function approvalQueueKey(sessionId: string, key: string): string {
  return `approval:${sessionId}:${key}`
}

/**
 * 取一个 question 的 approval-intent 项：仅接受与上游 ApplicationApproval 相同的单问题批次。
 * @param question - 待处理的 question 交互（结构未知时也安全）。
 * @returns approval-intent 项，否则 null。
 */
export function approvalIntentQuestionItem(question: unknown): ApprovalQuestionItem | null {
  if (typeof question !== 'object' || question === null) return null
  const questions = (question as { readonly questions?: unknown }).questions
  if (!Array.isArray(questions) || questions.length !== 1) return null
  const item = questions[0] as { readonly intent?: unknown } | undefined
  if (typeof item !== 'object' || item === null) return null
  const intent = item.intent
  if (typeof intent !== 'object' || intent === null) return null
  return (intent as { readonly kind?: unknown }).kind === 'approval'
    ? item as ApprovalQuestionItem
    : null
}

/** 判断一个待处理交互是否是 approval-intent question。 */
export function isApprovalIntentQuestion(interaction: unknown): interaction is ApprovalIntentQuestionLike {
  if (typeof interaction !== 'object' || interaction === null) return false
  if ((interaction as { readonly kind?: unknown }).kind !== 'question') return false
  return approvalIntentQuestionItem(interaction) !== null
}

/**
 * 构造一个 approval-intent question 的回答批次：写回调用方给出的原始选项标签
 * （不是本地化的按钮文案）。记住选择时用 `remember` 的持久标签。
 * @param item - approval-intent 问题项。
 * @param outcome - 允许或拒绝。
 * @param remembered - 是否勾选了记住选择。
 * @returns 可交给 `PendingQuestion.answer` 的批次；无有效选项标签时返回 null。
 */
export function approvalIntentAnswer(
  item: ApprovalQuestionItem,
  outcome: 'allow' | 'reject',
  remembered: boolean,
): { readonly answers: readonly { readonly id: string; readonly selected: readonly string[] }[] } | null {
  const intent = item.intent
  if (intent === undefined || intent.kind !== 'approval') return null
  const remember = intent.remember
  const selected = outcome === 'allow'
    ? remembered && remember !== undefined ? remember.approve : intent.approve
    : remembered && remember !== undefined ? remember.reject : intent.reject
  if (typeof selected !== 'string' || selected.length === 0) return null
  return { answers: [{ id: item.id, selected: [selected] }] }
}

/** 把未知的待处理交互收窄为两种可进入全局队列的审批类交互之一。 */
function approvalInteractionOf(interaction: unknown): ApprovalInteraction | null {
  if (typeof interaction !== 'object' || interaction === null) return null
  const kind = (interaction as { readonly kind?: unknown }).kind
  if (kind === 'approval') return interaction as ApprovalLike
  if (isApprovalIntentQuestion(interaction)) return interaction
  return null
}

/**
 * 从待处理交互中挑出工具审批（kind === 'approval'）和 approval-intent question
 * （kind === 'question' 且 intent.kind === 'approval'）；plan-review、普通 question 等不参与。
 * @param pending - 待处理交互集合（或任意迭代器）。
 * @returns 审批类交互数组；顺序保持输入顺序。
 */
export function collectApprovals(pending: Iterable<unknown>): ApprovalInteraction[] {
  const interactions: ApprovalInteraction[] = []
  for (const interaction of pending) {
    const approval = approvalInteractionOf(interaction)
    if (approval !== null) interactions.push(approval)
  }
  return interactions
}

/** `uiSession` 内部待处理交互域的只读形状（用于找回被同会话更高优先级遮住的审批）。 */
export interface PendingDomainLike {
  valuesSnapshot?: () => readonly unknown[]
}

/**
 * 收集全部审批类交互。`uiSession.pendingInteractions` 每个会话只暴露优先级最高的一个
 * （question 高于 approval），所以同时存在 approval 与 approval-intent question 时会漏项。
 * 这里以公开快照为主，并在运行时能从 `uiSession.pendingDomains` 读到全部域时补齐被遮住的项；
 * 结构不符时安全退回公开快照。调用方需要在每次渲染时重新读取（现有 1 秒轮询会触发重渲染）。
 * @param selected - `pendingInteractions` 快照的 values。
 * @param domains - `uiSession` 的待处理交互域（可选）。
 * @returns 去重后的审批类交互数组。
 */
export function collectAllApprovals(
  selected: Iterable<unknown>,
  domains?: readonly PendingDomainLike[],
): ApprovalInteraction[] {
  const seen = new Map<string, unknown>()
  const add = (interaction: unknown): void => {
    if (typeof interaction !== 'object' || interaction === null) return
    const key = (interaction as { readonly key?: unknown }).key
    if (typeof key === 'string' && key.length > 0) seen.set(key, interaction)
  }
  for (const interaction of selected) add(interaction)
  if (Array.isArray(domains)) {
    for (const domain of domains) {
      try {
        const values = domain?.valuesSnapshot?.()
        if (Array.isArray(values)) for (const interaction of values) add(interaction)
      } catch {
        // 私有结构的形状变了：继续使用公开快照，不影响队列其它部分。
      }
    }
  }
  return collectApprovals(seen.values())
}

/**
 * 把 sudo 提示与审批合并成候选列表（不排序；排序见 {@link orderQueue}）。
 * 同一键只保留一份，避免同一次快照重复计数。
 * @param prompts - 轮询得到的 sudo 提示（任意顺序）。
 * @param approvals - 从 pendingInteractions 收集的审批。
 * @returns 带稳定键的候选。
 */
export function collectQueue<TApproval extends ApprovalInteraction>(
  prompts: readonly PromptView[],
  approvals: readonly TApproval[],
): QueueItem<TApproval>[] {
  const items = new Map<string, QueueItem<TApproval>>()
  for (const prompt of prompts) {
    const key = sudoQueueKey(prompt.id)
    items.set(key, { key, source: 'sudo', prompt })
  }
  for (const approval of approvals) {
    const key = approvalQueueKey(approval.sessionId, approval.key)
    items.set(key, { key, source: 'approval', approval })
  }
  return [...items.values()]
}

/** 跨渲染保留的到队状态：已见队列键 → 本页首次发现时分配的递增序号（越小越靠前）。 */
export interface QueueOrderState {
  readonly ranks: Readonly<Record<string, number>>
  readonly nextRank: number
}

/** 初始（空）到队状态。 */
export const EMPTY_QUEUE_ORDER: QueueOrderState = { ranks: {}, nextRank: 0 }

/** 一次排序的结果：新状态、排好序的候选与队首。 */
export interface OrderedQueue<TApproval extends ApprovalInteraction> {
  readonly state: QueueOrderState
  readonly items: readonly QueueItem<TApproval>[]
  readonly head: QueueItem<TApproval> | null
}

/** 同一批新候选里的排序时间：sudo 用宿主给的 createdAt，审批用发现时刻 `now`。 */
function batchTime(item: QueueItem<ApprovalInteraction>, now: number): number {
  return item.source === 'sudo' ? item.prompt.createdAt : now
}

/** 与运行环境的 locale 无关的稳定字符串比较（用于同批 tie-break）。 */
function compareText(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/**
 * 按「本页首次发现 / 到队顺序」排序：已在队列里的候选保留原位置（新来的不会抢占当前队首），
 * 本批新候选排到队尾；同一批内部 sudo 按 createdAt、审批按队列键做确定性 tie-break。
 * 已消失的键保留自己的序号记录，短暂被更高优先级交互遮住后又出现的审批不会被当成新到队。
 * @param state - 上一次的到队状态（首次传 {@link EMPTY_QUEUE_ORDER}）。
 * @param items - 本批候选（来自 {@link collectQueue}）。
 * @param now - 本次观察的本地时刻（毫秒时间戳）。
 * @returns 新状态（没有新键时就是原对象）、排序后的候选与队首。
 */
export function orderQueue<TApproval extends ApprovalInteraction>(
  state: QueueOrderState,
  items: readonly QueueItem<TApproval>[],
  now: number,
): OrderedQueue<TApproval> {
  const ranks: Record<string, number> = { ...state.ranks }
  let nextRank = state.nextRank
  const fresh = items.filter(item => ranks[item.key] === undefined)
  if (fresh.length > 0) {
    const orderedFresh = [...fresh].sort((left, right) => {
      const delta = batchTime(left, now) - batchTime(right, now)
      return delta !== 0 ? delta : compareText(left.key, right.key)
    })
    for (const item of orderedFresh) {
      ranks[item.key] = nextRank
      nextRank += 1
    }
  }
  const sorted = [...items].sort((left, right) =>
    (ranks[left.key] as number) - (ranks[right.key] as number) || compareText(left.key, right.key))
  return {
    state: fresh.length === 0 ? state : { ranks, nextRank },
    items: sorted,
    head: sorted[0] ?? null,
  }
}

/**
 * 审批作答去重闸门：同一个队列键在「进行中 / 已转发」时只调用一次 `PendingApproval.answer`。
 * 转发失败（例如它刚被别处作答、已经 settled）会解除闸门，让用户能在它仍被显示时重试。
 * @returns 带 `answer` / `has` 的闸门。
 */
export interface ApprovalAnswerGate {
  /**
   * 向宿主转发一次决定。
   * @param approval - 当前队首的审批。
   * @param outcome - 允许一次或拒绝。
   * @returns 转发 Promise；已在进行中、已转发或不可作答时返回 undefined。
   */
  answer(approval: ApprovalLike, outcome: ApprovalDecision): Promise<void> | undefined
  /** 该审批是否已经转发过（进行中或已完成）。 */
  has(approval: ApprovalLike): boolean
}

/**
 * 新建一个审批作答去重闸门。
 * @returns 新闸门。
 */
export function createApprovalAnswerGate(): ApprovalAnswerGate {
  const started = new Set<string>()
  const keyOf = (approval: ApprovalLike): string => approvalQueueKey(approval.sessionId, approval.key)
  return {
    has: approval => started.has(keyOf(approval)),
    answer(approval, outcome) {
      const key = keyOf(approval)
      if (started.has(key) || !approval.answerable) return undefined
      started.add(key)
      let pending: Promise<void>
      try {
        pending = approval.answer(outcome)
      } catch (error) {
        started.delete(key)
        throw error
      }
      return pending.catch((error: unknown) => {
        started.delete(key)
        throw error
      })
    },
  }
}

/** 审批原因文案的来源：displayReason（本地化映射）优先，reason 兜底。 */
export interface ApprovalReasonSource {
  readonly reason?: string | undefined
  readonly displayReason?: ApprovalDisplayReason | undefined
}

/**
 * 审批的展示文本：优先用当前语言解析 displayReason，其次原来的 reason，最后兜底文案。
 * @param approval - 审批（或其结构子集）。
 * @param resolveText - 本地化解析函数（`ctx.locale.resolveText`）。
 * @param fallback - 两者都取不到时的文案。
 * @returns 要显示的文本。
 */
export function approvalReasonText(
  approval: ApprovalReasonSource,
  resolveText: (text: ApprovalDisplayReason) => string,
  fallback: string,
): string {
  if (approval.displayReason !== undefined) {
    try {
      const text = resolveText(approval.displayReason)
      if (text.length > 0) return text
    } catch {
      // 解析失败时退回 reason / 兜底，不能让卡片因此打不开。
    }
  }
  if (typeof approval.reason === 'string' && approval.reason.trim().length > 0) return approval.reason
  return fallback
}

/** 非空字符串归一化：其余一律视为「没有」。 */
function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/**
 * 会话 id 的短形式（标题缺失时显示）。
 * @param sessionId - 完整会话 id。
 * @returns 短 id；很短的 id 原样返回。
 */
export function shortSessionId(sessionId: string): string {
  return sessionId.length <= 12 ? sessionId : `${sessionId.slice(0, 8)}…`
}

/** 卡片上展示的请求来源：会话标题（或短 id）与代理标签所需的字段。 */
export interface RequesterDisplay {
  readonly sessionId: string
  /** 会话标题；没有标题时是短 id（子智能体标签缺失时也用它兜底）。 */
  readonly sessionLabel: string
  readonly agentKind: 'main' | 'subagent'
  /** 子代理名（取不到时省略；UI 会退回「子代理」）。 */
  readonly agentName?: string
  /** 子智能体创建时生成的标签（subagent 工具的 description）；主智能体与取不到时省略。 */
  readonly subagentLabel?: string
  /** 子代理的父会话标题（或短 id）；主会话与取不到时省略。 */
  readonly parentSessionLabel?: string
  /** 子代理的父会话 id；主会话与取不到时省略。 */
  readonly parentSessionId?: string
}

/**
 * 把 PromptView.requester（或客户端推导出的 requester）变成可显示的标签数据。
 * 可选的 `list` 只用来补缺失的会话标题 / 子代理名 / 子智能体创建标签；已有字段优先。
 * 子智能体标签缺失时会再读一次会话列表（不依赖标题 / 名字是否已经存在）；主智能体不带标签。
 * @param requester - 请求来源；null 表示宿主没拿到。
 * @param list - 会话列表快照（可选）。
 * @returns 显示数据；requester 为 null 时返回 null。
 */
export function requesterDisplay(
  requester: PromptRequester | null | undefined,
  list?: SessionListState,
): RequesterDisplay | null {
  if (requester === null || requester === undefined) return null
  let sessionTitle = nonEmpty(requester.sessionTitle)
  let agentName = nonEmpty(requester.agentName)
  const isSubagent = requester.agentKind === 'subagent'
  let subagentLabel = isSubagent ? nonEmpty(requester.subagentLabel) : undefined
  if (list !== undefined
    && (sessionTitle === undefined || agentName === undefined || (isSubagent && subagentLabel === undefined))) {
    const derived = approvalRequester(requester.sessionId, list)
    sessionTitle ??= nonEmpty(derived.sessionTitle)
    agentName ??= nonEmpty(derived.agentName)
    if (isSubagent) subagentLabel ??= nonEmpty(derived.subagentLabel)
  }
  let parentSessionLabel: string | undefined
  if (requester.parentSessionId !== undefined) {
    const parent = list?.byId[requester.parentSessionId as SessionKey]
    parentSessionLabel = nonEmpty(parent?.title) ?? nonEmpty(parent?.displayTitle) ?? shortSessionId(requester.parentSessionId)
  }
  return {
    sessionId: requester.sessionId,
    sessionLabel: sessionTitle ?? shortSessionId(requester.sessionId),
    agentKind: requester.agentKind,
    ...(agentName === undefined ? {} : { agentName }),
    ...(subagentLabel === undefined ? {} : { subagentLabel }),
    ...(parentSessionLabel === undefined ? {} : { parentSessionLabel }),
    ...(requester.parentSessionId === undefined ? {} : { parentSessionId: requester.parentSessionId }),
  }
}

/** 工作区列表项的结构子集（`WorkspaceView` 的显示字段）。 */
export interface WorkspaceItemLike {
  readonly workspaceId?: string
  readonly title?: string
  readonly path?: string
  readonly sessionIds?: readonly string[]
}

/** 推导工作区所需的请求者字段（`PromptRequester` 与 `RequesterDisplay` 都满足）。 */
export interface RequesterWorkspaceSource {
  readonly sessionId: string
  readonly agentKind: 'main' | 'subagent'
  readonly parentSessionId?: string | undefined
}

/** 请求的主智能体会话所属的工作区（用于「工作区」一行）。 */
export interface SourceWorkspace {
  readonly workspaceId?: string
  /** 展示标题：工作区 title；为空时是 path 的末段或原 path。 */
  readonly title: string
}

/**
 * 工作区的可展示标题：title 优先；为空时退 path 的末段，根路径 / 没有末段时退原 path。
 * 两者都取不到时返回 undefined（调用方不渲染工作区，绝不编造）。
 * @param workspace - 工作区列表项。
 * @returns 可展示标题，或 undefined。
 */
function workspaceDisplayTitle(workspace: WorkspaceItemLike): string | undefined {
  const title = nonEmpty(workspace.title)
  if (title !== undefined) return title
  const rawPath = nonEmpty(workspace.path)
  if (rawPath === undefined) return undefined
  const path = rawPath.trim()
  const parts = path.split(/[\\/]/).filter(part => part.length > 0)
  return parts.length > 0 ? parts[parts.length - 1] : path
}

/**
 * 由会话推导「工作区」：主智能体取自己的会话，子智能体先取其父会话（即「主智能体」行），
 * 父会话找不到归属时再试请求会话本身。按工作区列表顺序在 `sessionIds` 中找归属；工作区 title
 * 为空时用 path 末段 / 原 path 兜底。没有 requester、列表未到、会话未归组等情况返回 null
 * （卡片不渲染工作区行）。
 * @param requester - 请求来源（`PromptRequester`，或 `requesterDisplay` 的结果）。
 * @param workspaces - `ctx.workspaces.list` 快照的 items。
 * @returns 找到的工作区，或 null。
 */
export function sourceWorkspaceOf(
  requester: RequesterWorkspaceSource | null | undefined,
  workspaces: readonly WorkspaceItemLike[] | null | undefined,
): SourceWorkspace | null {
  if (requester === null || requester === undefined) return null
  if (!Array.isArray(workspaces)) return null
  const candidates = requester.agentKind === 'subagent'
    ? [requester.parentSessionId, requester.sessionId]
    : [requester.sessionId]
  for (const candidate of candidates) {
    const sessionId = nonEmpty(candidate)
    if (sessionId === undefined) continue
    for (const workspace of workspaces) {
      if (typeof workspace !== 'object' || workspace === null) continue
      if (!Array.isArray(workspace.sessionIds)) continue
      if (!workspace.sessionIds.some((id: unknown) => typeof id === 'string' && id === sessionId)) continue
      const title = workspaceDisplayTitle(workspace)
      if (title === undefined) continue
      const workspaceId = nonEmpty(workspace.workspaceId)
      return {
        ...(workspaceId === undefined ? {} : { workspaceId }),
        title,
      }
    }
  }
  return null
}

/** 父会话 subagentCatalog 里的一个条目（只取显示名用到的字段）。 */
interface CatalogEntryLike {
  readonly id: string
  readonly name?: string
  readonly label?: string
}

/** `SessionListState` 的 byId / projectionsBySession 都用 SessionId 作键。 */
type SessionKey = Extract<keyof SessionListState['byId'], string>

/** 在一个父会话的 subagentCatalog 里找某个子会话的条目。 */
function catalogEntryOf(list: SessionListState, parentId: string, sessionId: string): CatalogEntryLike | undefined {
  const entries = list.projectionsBySession[parentId as SessionKey]?.values.subagentCatalog
  return entries?.find(entry => entry.id === sessionId) as CatalogEntryLike | undefined
}

/** 在会话列表的所有 subagentCatalog 里找某个子会话（summary 缺席时的兜底）。 */
function locateCatalogEntry(list: SessionListState, sessionId: string): { parentId: string; entry: CatalogEntryLike } | undefined {
  for (const [parentId, snapshot] of Object.entries(list.projectionsBySession)) {
    const entry = snapshot?.values.subagentCatalog?.find(candidate => candidate.id === sessionId)
    if (entry !== undefined) return { parentId, entry: entry as CatalogEntryLike }
  }
  return undefined
}

/**
 * 客户端从 `sessions.list` 推导一条审批的 requester（审批对象只带 sessionId）。
 * 会话标题取 title，再退 displayTitle，再退短 id；子代理名取父会话 subagentCatalog 的
 * name / label，再退会话标题；子智能体创建标签取子会话 `subagent` identity 投影的 label，
 * 其次同一 catalog 条目的 label（不使用 name / 会话标题）。
 * @param sessionId - 审批所属会话。
 * @param list - 会话列表快照；缺席时只用短 id。
 * @returns 可展示的 requester。
 */
export function approvalRequester(sessionId: string, list: SessionListState | undefined): PromptRequester {
  const summary = list?.byId[sessionId as SessionKey]
  const located = list === undefined ? undefined : locateCatalogEntry(list, sessionId)
  const parentSessionId = summary?.parentId ?? located?.parentId
  const isSubagent = summary?.origin === 'subagent' || located !== undefined
  const title = nonEmpty(summary?.title) ?? nonEmpty(summary?.displayTitle)
  const sessionTitle = title !== undefined && title !== sessionId ? title : undefined
  const agentName = isSubagent
    ? nonEmpty(located?.entry.name) ?? nonEmpty(located?.entry.label) ?? nonEmpty(summary?.title)
    : undefined
  // 创建标签只认 identity 投影的 label，其次同一条目的 catalog label；不拿 name / 会话标题充当标签。
  const subagentLabel = isSubagent
    ? nonEmpty(summary?.projectionValues?.subagent?.label) ?? nonEmpty(located?.entry.label)
    : undefined
  return {
    sessionId,
    ...(sessionTitle === undefined ? {} : { sessionTitle }),
    ...(agentName === undefined ? {} : { agentName }),
    ...(subagentLabel === undefined ? {} : { subagentLabel }),
    agentKind: isSubagent ? 'subagent' : 'main',
    ...(isSubagent && parentSessionId !== undefined ? { parentSessionId } : {}),
  }
}

/**
 * 读一次 tool/call 的参数并取「完整命令」：`terminal_send` 取 `text`，其他工具（如 `bash`）取
 * `command`——与 dsh-client-ui-chat 的 ApprovalCommand 同口径。非对象、坏 JSON、缺失或空串都返回 null。
 * @param toolName - tool/call 事件里的工具名。
 * @param argsRaw - 事件里未解析的 arguments JSON 字符串。
 * @returns 命令文本，或 null。
 */
export function commandOfToolCall(toolName: string, argsRaw: string): string | null {
  try {
    const parsed: unknown = JSON.parse(argsRaw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const args = parsed as Record<string, unknown>
    const value = toolName === 'terminal_send' ? args.text : args.command
    return typeof value === 'string' && value.length > 0 ? value : null
  } catch {
    return null
  }
}

/** 工具审批所属会话当前选中的远程执行主机（`workingDirectoryHost` 投影的结构子集）。 */
export interface RemoteHost {
  readonly id: string
  readonly cwd?: string
}

/**
 * 从 `workingDirectoryHost` 投影快照安全解析远程执行主机。
 * 本地机器（投影为 null / undefined）、非对象、缺 id 或空 id 返回 null；
 * cwd 仅在是非空字符串时附带（可选，非字符串不影响 host id）。
 * @param value - `session.projections.faceOf('workingDirectoryHost').getSnapshot()` 的值。
 * @returns 主机 id 与可选 cwd；不是远程主机时返回 null。
 */
export function remoteHostOf(value: unknown): RemoteHost | null {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
    const id: unknown = Reflect.get(value, 'id')
    if (typeof id !== 'string' || id.length === 0) return null
    const cwd: unknown = Reflect.get(value, 'cwd')
    return typeof cwd === 'string' && cwd.length > 0 ? { id, cwd } : { id }
  } catch {
    return null
  }
}

/**
 * 绑定到执行主机的工具名（字面量）：这些工具在会话选中远程主机时由 `exec.host` 绑定运行。
 * 不含 `terminal_send`、`bash_persistent` / `pwsh_persistent`、`db_*`、`plugin_manager` 等本地或独立工具。
 */
const EXECUTION_HOST_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'pwsh',
  'run_code',
  'sudo_bash',
  'read',
  'write',
  'edit',
  'apply_patch',
  'grep',
  'glob',
  'read_image',
])

/**
 * 该工具是否属于绑定执行主机的工具（用于决定工具审批卡是否显示「远程主机」行）。
 * @param name - 审批的 `toolName`（字面工具名，不含远程前缀）。
 * @returns 属于绑定工具时为 true。
 */
export function isExecutionHostTool(name: string): boolean {
  return EXECUTION_HOST_TOOLS.has(name)
}

/** 审批卡上单个参数值最多展示的字符数；命令块不走这个截断，仍显示完整命令。 */
export const MAX_APPROVAL_ARGUMENT_CHARS = 8000

/**
 * 工具审批卡参数区不显示的顶层参数名：它们是模型附带的审批说明 / 沙箱与理由 /
 * 命令超时，不是用户需要核对的工具参数。只过滤顶层键；嵌套对象里的同名字段照常显示。
 */
export const HIDDEN_APPROVAL_ARGUMENT_KEYS: readonly string[] = Object.freeze([
  'description',
  'sandbox_permissions',
  'justification',
  'timeoutMs',
])

/** 一条可展示的工具调用参数（键 + 已格式化文本）。 */
export interface ApprovalArgumentRow {
  /** 参数名；无法解析参数时是占位用的 `arguments`。 */
  readonly key: string
  /** 已按上限截断、可直接渲染的文本。 */
  readonly text: string
  /** 是否用保留换行的块（`pre`）展示（多行文本、结构化值、原始参数）。 */
  readonly block: boolean
  /** 文本是否超过 {@link MAX_APPROVAL_ARGUMENT_CHARS}。 */
  readonly truncated: boolean
  /** 截断前的原始字符数（未截断时等于 `text.length`）。 */
  readonly totalChars: number
}

/** 解析后的工具调用参数视图。 */
export interface ApprovalArgumentView {
  /** 可展示的参数行，保留 JSON 里的键顺序（已去掉顶层隐藏键）。 */
  readonly rows: readonly ApprovalArgumentRow[]
  /** 参数不是 JSON 对象（坏 JSON、数组、标量等），仅显示原始文本。 */
  readonly rawFallback: boolean
  /** 参数 JSON 无法解析。 */
  readonly malformed: boolean
  /** 原始参数是空对象或空字符串（仅此才显示「（无参数）」）；隐藏键过滤后没有行时为 false。 */
  readonly empty: boolean
}

/**
 * 按展示上限截断参数文本。
 * @param key - 参数名。
 * @param text - 完整展示文本。
 * @param block - 是否使用块展示。
 * @returns 可渲染的参数行。
 */
function argumentRow(key: string, text: string, block: boolean): ApprovalArgumentRow {
  const totalChars = text.length
  const truncated = totalChars > MAX_APPROVAL_ARGUMENT_CHARS
  return {
    key,
    text: truncated ? text.slice(0, MAX_APPROVAL_ARGUMENT_CHARS) : text,
    block,
    truncated,
    totalChars,
  }
}

/**
 * 格式化一个 JSON 参数值：字符串原样显示（空串显示为 `""`），对象 / 数组缩进为 JSON，
 * 布尔、数字、null 显示为字面量。含换行的字符串用块展示。
 * @param key - 参数名。
 * @param value - JSON 解析后的值。
 * @returns 可展示的参数行。
 */
function argumentValueRow(key: string, value: unknown): ApprovalArgumentRow {
  if (typeof value === 'string') {
    return argumentRow(key, value === '' ? '""' : value, value.includes('\n') || value.includes('\r'))
  }
  if (typeof value === 'boolean' || typeof value === 'number' || value === null) {
    return argumentRow(key, String(value), false)
  }
  const text = JSON.stringify(value, null, 2) ?? String(value)
  return argumentRow(key, text, text.includes('\n'))
}

/**
 * 把 tool/call 的原始 arguments JSON 变成审批卡可展示的键值行。坏 JSON 回退为原始文本；
 * 非对象 JSON 显示格式化值；空对象 / 空字符串视为无参数。顶层 description / sandbox_permissions /
 * justification / timeoutMs 不显示；过滤后没有剩余行时 empty 仍为 false，组件因此返回 null、不渲染参数区。
 * 嵌套对象里的同名字段保留。任何值超过展示上限都会截断并在结果里保留原长度，由 UI 标注。
 * @param argsRaw - tool/call 事件里的未解析 arguments 字符串。
 * @returns 参数视图。
 */
export function approvalArguments(argsRaw: string): ApprovalArgumentView {
  const raw = typeof argsRaw === 'string' ? argsRaw : ''
  if (raw.trim() === '') return { rows: [], rawFallback: false, malformed: false, empty: true }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { rows: [argumentRow('arguments', raw, true)], rawFallback: true, malformed: true, empty: false }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    const text = JSON.stringify(parsed, null, 2) ?? String(parsed)
    return { rows: [argumentRow('arguments', text, text.includes('\n'))], rawFallback: true, malformed: false, empty: false }
  }
  const entries = Object.entries(parsed as Record<string, unknown>)
  if (entries.length === 0) return { rows: [], rawFallback: false, malformed: false, empty: true }
  return {
    rows: entries
      .filter(([key]) => !HIDDEN_APPROVAL_ARGUMENT_KEYS.includes(key))
      .map(([key, value]) => argumentValueRow(key, value)),
    rawFallback: false,
    malformed: false,
    empty: false,
  }
}

/** 与审批 callId 对应的 tool/call 事件原始内容。 */
export interface ApprovalToolCall {
  /** tool/call 事件里的工具名。 */
  readonly name: string
  /** tool/call 事件里的原始 arguments 字符串（尚未解析）。 */
  readonly arguments: string
}

/**
 * 在会话事件窗口里找与审批 callId 对应的 tool/call。
 * 取不到（没有该 call、窗口未加载到、事件缺少字段）时返回 null。
 * @param entries - `eventSource.getSnapshot().entries`（结构子集）。
 * @param callId - PendingApproval.callId。
 * @returns 工具名与原始参数，或 null。
 */
export function approvalToolCallFromEntries(entries: readonly unknown[], callId: string): ApprovalToolCall | null {
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as { readonly type?: unknown; readonly event?: unknown }
    if (record.type !== 'event') continue
    if (typeof record.event !== 'object' || record.event === null) continue
    const event = record.event as { readonly type?: unknown; readonly data?: unknown }
    if (event.type !== 'tool/call') continue
    if (typeof event.data !== 'object' || event.data === null) continue
    const data = event.data as { readonly callId?: unknown; readonly name?: unknown; readonly arguments?: unknown }
    if (data.callId !== callId) continue
    if (typeof data.name !== 'string' || typeof data.arguments !== 'string') return null
    return { name: data.name, arguments: data.arguments }
  }
  return null
}

/**
 * 审批没有 callId 时的保守回退：在同一会话窗口里找同工具名、尚无 tool/result 的最近一次
 * tool/call。只在调用方明确没有 callId 时使用，避免正常审批被错误的 call 抢占。
 * @param entries - 会话事件窗口。
 * @param toolName - 审批工具名。
 * @returns 最近一个未结算的同名工具调用，或 null。
 */
export function approvalFallbackToolCallFromEntries(
  entries: readonly unknown[],
  toolName: string,
): ApprovalToolCall | null {
  const calls = new Map<string, ApprovalToolCall>()
  const settled = new Set<string>()
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as { readonly type?: unknown; readonly event?: unknown }
    if (record.type !== 'event' || typeof record.event !== 'object' || record.event === null) continue
    const event = record.event as { readonly type?: unknown; readonly data?: unknown }
    if (typeof event.data !== 'object' || event.data === null) continue
    const data = event.data as {
      readonly callId?: unknown
      readonly name?: unknown
      readonly arguments?: unknown
      readonly message?: unknown
    }
    if (event.type === 'tool/call') {
      if (data.name === toolName
        && typeof data.callId === 'string'
        && typeof data.arguments === 'string') {
        calls.set(data.callId, { name: data.name, arguments: data.arguments })
      }
      continue
    }
    if (event.type === 'tool/result') {
      const message = typeof data.message === 'object' && data.message !== null
        ? data.message as { readonly toolCallId?: unknown }
        : undefined
      const callId = message?.toolCallId ?? data.callId
      if (typeof callId === 'string') settled.add(callId)
    }
  }
  const live = [...calls.entries()].filter(([callId]) => !settled.has(callId))
  return live.length === 0 ? null : live[live.length - 1][1]
}

/** `SessionEventSource` 的最小观察面。 */
export interface ApprovalEventSourceLike {
  getSnapshot(): { readonly entries: readonly unknown[] }
  subscribe(listener: () => void): () => void
}

/**
 * 持续观察会话事件窗口，直到解析出目标 tool/call 或调用方清理。审批请求与事件日志是两条
 * 独立链路，审批可能先到、tool/call 之后才 append；只在 ready 时读一次快照会永久丢命令。
 * @param eventSource - `sessions.retain` 返回的 eventSource。
 * @param resolve - 从当前事件窗口解析 tool/call。
 * @param onFound - 找到后的回调（只会调用一次）。
 * @returns 停止订阅并释放监听的清理函数。
 */
export function watchApprovalToolCall(
  eventSource: ApprovalEventSourceLike,
  resolve: (entries: readonly unknown[]) => ApprovalToolCall | null,
  onFound: (call: ApprovalToolCall) => void,
): () => void {
  let stopped = false
  let unsubscribe: (() => void) | undefined
  const stop = (): void => {
    if (stopped) return
    stopped = true
    unsubscribe?.()
    unsubscribe = undefined
  }
  const scan = (): void => {
    if (stopped) return
    const found = resolve(eventSource.getSnapshot().entries)
    if (found === null) return
    stop()
    onFound(found)
  }
  const unsub = eventSource.subscribe(scan)
  unsubscribe = unsub
  if (stopped) {
    unsub()
    unsubscribe = undefined
  } else {
    scan()
  }
  return stop
}

/**
 * 在会话事件窗口里找与审批 callId 对应的 tool/call，并取出可展示的完整命令。
 * 取不到（没有该 call、窗口未加载到、坏 JSON、非命令类工具）时返回 null，卡片只是不显示命令。
 * @param entries - `eventSource.getSnapshot().entries`（结构子集）。
 * @param callId - PendingApproval.callId。
 * @returns 命令文本，或 null。
 */
export function approvalCommandFromEntries(entries: readonly unknown[], callId: string): string | null {
  const call = approvalToolCallFromEntries(entries, callId)
  return call === null ? null : commandOfToolCall(call.name, call.arguments)
}

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** root 提示卡显示审批时短暂 retain 会话，读一次对应 tool/call 的事件窗口。 */
    'dsh-global-approval-queue': unknown
  }
}
