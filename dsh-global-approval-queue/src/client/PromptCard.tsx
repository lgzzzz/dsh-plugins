/**
 * `shell.overlay` 里的全局等待卡片：把 DSH 的工具审批（`kind === 'approval'`）与
 * approval-intent question（`kind === 'question'` 且 `intent.kind === 'approval'`，例如 CUA
 * 应用 / 系统输入授权）跨所有会话合并，并加上 sudo 提示（1 秒轮询 `/root-password-api/pending`），
 * 一次只显示队首。
 *
 * — sudo 提示：显示目标、目录、模型用途、工作区、主智能体 / 子智能体行与**完整命令**；用户确认或输入
 *   sudo 密码。密码只存在于本地 React 状态和一次 POST 请求体里，不写 storage、不写草稿、不打印日志。
 * — 工具审批：固定标题「确认工具调用」，依次显示主智能体 / 子智能体行、远程主机、工作区、工具名、本地化原因与
 *   从关联 `tool/call` 读到的完整命令 / 参数（命令块不设标题，参数区不显示「工具参数」标题）；调用
 *   `PendingApproval.answer('allowed-once' | 'rejected')` 作答，不复制也不改写宿主审批。
 * — approval-intent question：按上游共享审批卡字段渲染标题 / 描述 / subject / warning / remember /
 *   倒计时，并显示主智能体 / 子智能体行；通过 `PendingQuestion.answer({ answers: [{ id, selected }] })` 作答。
 *
 * 所有卡片都不显示「请求来源」标题：主智能体行是主智能体会话的标题，子智能体行是创建子智能体时
 * 生成的标签（缺失时退回会话标题）；「工作区」行是主智能体会话所属的 DSH Workspace 标题，取不到时
 * 不显示。sudo 与 approval-intent question 卡的顺序为工作区 → 主智能体 → 子智能体；工具审批卡
 * 依次为主智能体 → 子智能体 → 远程主机 → 工作区 → 工具，工作区紧邻工具行上方；远程主机行只在
 * 审批所属会话的 `workingDirectoryHost` 投影非空且工具绑定执行主机时显示（值为 host id）。
 *
 * 没有候选时返回 `null`。卡片通过 `useDocumentPortal` 挂到 document.body。每张卡成为队首时先进入
 * 2 秒只读冷却（首帧无截止点即锁定，截止点在提交后的 effect 里起算；鼠标和键盘都不作答）；
 * 冷却结束后 document 捕获阶段只接管 Enter（同意 / 提交）与 Esc（拒绝 / 取消），并在前台卡片上
 * 拦下 Tab（不移动 / 不循环焦点）；Space 只在会激活按钮 / 复选框 / summary 时被拦下。
 */
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type FormEvent,
  type ReactElement,
  type ReactNode,
} from 'react'
import {
  ANSWER_PATH,
  MAX_PASSWORD_LENGTH,
  PENDING_PATH,
  type PendingResponse,
  type PromptAction,
  type PromptView,
} from '../protocol.ts'
// 类型声明合并：approval 的 PendingApproval / conversation 的 conversation facet 等。
import type {} from '@deepseek-ai/dsh-client-ui-approval/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  ISessions,
  SessionListState,
  SessionReference,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionPendingInteraction } from '@deepseek-ai/dsh-client-ui-session/client'
import type { Translate } from './locale.ts'
import { ApprovalArguments } from './ApprovalArguments.tsx'
import {
  blocksImeTailNative,
  cooldownRemaining,
  createCompositionGuard,
  enterActivationAllowed,
  isCooldownLocked,
  isTopmostModal,
  keyDirective,
  monotonicNow,
  MODAL_SELECTOR,
  spaceTargetKind,
  syncCardCooldown,
  type CardCooldown,
} from './approval-guard.ts'
import {
  buildAnswer,
  formatRemaining,
  isInsecureTransport,
  remainingMs,
  sortPrompts,
} from './model.ts'
import {
  approvalFallbackToolCallFromEntries,
  approvalIntentAnswer,
  approvalIntentQuestionItem,
  approvalArguments,
  approvalReasonText,
  approvalRequester,
  approvalToolCallFromEntries,
  collectAllApprovals,
  commandOfToolCall,
  collectQueue,
  createApprovalAnswerGate,
  EMPTY_QUEUE_ORDER,
  isExecutionHostTool,
  orderQueue,
  remoteHostOf,
  requesterDisplay,
  sourceWorkspaceOf,
  watchApprovalToolCall,
  type ApprovalAnswerGate,
  type ApprovalDecision,
  type ApprovalDisplayReason,
  type ApprovalIntentQuestionLike,
  type ApprovalQuestionItem,
  type ApprovalQuestionSnapshot,
  type ApprovalQuestionWarning,
  type ApprovalToolCall,
  type PendingDomainLike,
  type QueueOrderState,
  type RemoteHost,
  type RequesterDisplay,
  type WorkspaceItemLike,
} from './queue.ts'

/** 文档 portal 组件的最小形状（由 `useDocumentPortal` 返回）。 */
type PortalComponent = ComponentType<{ children?: ReactNode }>

/** 队列观察源的最小形状（`HostObservable` / `ObservableSnapshot` 都满足）。 */
interface SnapshotSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** 工作区列表快照的最小形状（`WorkspaceSnapshot` 的结构子集）。 */
interface WorkspaceListSnapshot {
  readonly items: readonly WorkspaceItemLike[]
}

/** 卡片 props：翻译函数、标准 `useDocumentPortal` 座位与宿主注入的队列观察源。 */
export interface PromptCardProps {
  readonly t: Translate
  readonly useDocumentPortal?: () => PortalComponent | null
  /** 所有会话的最高优先级待处理交互（跨会话审批就在这里）。 */
  readonly pendingInteractions: SnapshotSource<ReadonlyMap<SessionListState['ids'][number], SessionPendingInteraction>>
  /** `uiSession` 的内部待处理域；用于找回被同会话更高优先级交互遮住的审批。 */
  readonly pendingDomains?: readonly PendingDomainLike[]
  /** 会话列表快照，用于解析审批的来源会话与代理。 */
  readonly sessionList: SnapshotSource<SessionListState>
  /** 工作区列表快照（`ctx.workspaces.list`），用于解析主智能体会话所属的「工作区」。 */
  readonly workspaceList: SnapshotSource<WorkspaceListSnapshot>
  /** 会话控制服务；只在审批卡显示期间按需 retain 会话读取对应 tool/call 的命令。 */
  readonly sessions: ISessions
  /** 解析审批 displayReason 的本地化文案（`ctx.locale.resolveText`）。 */
  readonly resolveText: (text: ApprovalDisplayReason) => string
}

/** 卡片上当前的提示类型。 */
type CardKind = 'password' | 'confirm' | 'approval' | 'question'

/** 轮询间隔（毫秒）。 */
const POLL_MS = 1000
/** 回答请求的超时（毫秒）；超时后恢复输入并提示网络错误。 */
const ANSWER_TIMEOUT_MS = 30_000

/** 没有 approval-intent question 时 `useSyncExternalStore` 的稳定空观察源。 */
const NOOP_SUBSCRIBE = (_listener: () => void): (() => void) => () => {}
const EMPTY_QUESTION_SNAPSHOT: ApprovalQuestionSnapshot = { channel: 'none', closed: true }
const readEmptyQuestionSnapshot = (): ApprovalQuestionSnapshot => EMPTY_QUESTION_SNAPSHOT

/** 取当前页面是否经由非本机明文 HTTP 打开。 */
function pageUsesInsecureTransport(): boolean {
  return isInsecureTransport(window.location.protocol, window.location.hostname)
}

/**
 * 「主智能体」那一行的值：主智能体对应对话的标题（子代理请求时是其父会话的标题）。
 * @param info - requesterDisplay 的结果。
 * @returns 该行的值；子代理的父会话信息完全缺失时为 null。
 */
function mainAgentText(info: RequesterDisplay): string | null {
  if (info.agentKind !== 'subagent') return info.sessionLabel
  return info.parentSessionLabel ?? null
}

/**
 * 「子智能体」那一行的值：创建子智能体时生成的标签（subagent 工具的 description）。
 * 标签取不到时退回该子会话的会话标题（或短 id）；不显示代理名。
 * @param info - requesterDisplay 的结果。
 * @returns 该行的值；主智能体请求时为 null。
 */
function subAgentText(info: RequesterDisplay): string | null {
  return info.agentKind === 'subagent' ? info.subagentLabel ?? info.sessionLabel : null
}

/**
 * 取 approval-intent question 的风险说明：CUA 应用授权用上游固定文案，其它 intent 若有前向
 * 兼容的 `warning` 字段则按原样显示；结构不完整时不显示，避免渲染坏内容。
 * @param item - 当前 approval-intent question 项。
 * @param t - 翻译函数。
 * @returns 可展示的风险说明，或 null。
 */
function questionWarningOf(item: ApprovalQuestionItem, t: Translate): ApprovalQuestionWarning | null {
  if (item.id === 'cua-app-access') {
    return { label: t('approvalRisks'), title: t('cuaRiskTitle'), detail: t('cuaRiskNotice') }
  }
  const warning = item.intent?.warning
  if (warning === undefined
    || typeof warning.title !== 'string'
    || typeof warning.detail !== 'string'
    || warning.title.trim() === ''
    || warning.detail.trim() === '') return null
  return {
    ...(typeof warning.label === 'string' && warning.label.trim() !== ''
      ? { label: warning.label }
      : { label: t('approvalRisks') }),
    title: warning.title,
    detail: warning.detail,
  }
}

/**
 * 全局等待卡片（sudo 提示 + 工具审批的统一队列）。
 * @param props - 翻译函数、标准 portal 座位与注入的队列观察源。
 * @returns 卡片元素；队列为空时为 `null`。
 */
export function PromptCard({
  t,
  useDocumentPortal,
  pendingInteractions,
  pendingDomains,
  sessionList,
  workspaceList,
  sessions,
  resolveText,
}: PromptCardProps): ReactElement | null {
  const [prompts, setPrompts] = useState<PromptView[]>([])
  const [receivedAt, setReceivedAt] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [password, setPassword] = useState('')
  const [revealed, setRevealed] = useState(false)
  /** 正在提交（或等待答案落定）的队列键；切换队首后新队首自然不再 busy。 */
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [offline, setOffline] = useState(false)
  /** 当前卡片的冷却截止点；只在提交后的 effect 里写入（见下方 effect）。 */
  const [cooldown, setCooldown] = useState<CardCooldown | null>(null)
  /** 仅用于在冷却到点时触发一次重渲染，让禁用状态及时解除。 */
  const [cooldownTick, setCooldownTick] = useState(0)
  /** 当前队首审批对应的 tool/call 原始参数（带审批键，避免切换队首时短暂显示旧参数）。 */
  const [toolCall, setToolCall] = useState<{ readonly approvalKey: string; readonly call: ApprovalToolCall } | null>(null)
  /** approval-intent question 的持久授权勾选状态（切换队首时清零）。 */
  const [remembered, setRemembered] = useState(false)
  /** 当前队首工具审批所属会话选中的远程执行主机（带审批键，避免切换队首时短暂显示旧主机）；本地为 null。 */
  const [remoteHost, setRemoteHost] = useState<{ readonly approvalKey: string; readonly host: RemoteHost } | null>(null)

  const cardRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const confirmRef = useRef<HTMLButtonElement>(null)
  const cancelRef = useRef<HTMLButtonElement>(null)
  const expiredRef = useRef(false)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  /** 已在本页提交 / 取消过的 sudo 提示 id；用于挡住回答之前发出的那一次轮询回包。 */
  const answeredRef = useRef<Set<string>>(new Set())
  /** 供 document 级键盘监听器读取的最新状态 / 动作，避免每次重挂监听。 */
  const busyRef = useRef(false)
  const sourceRef = useRef<'sudo' | 'approval' | 'question' | null>(null)
  const activeKeyRef = useRef<string | null>(null)
  /** 当前队首卡的冷却（key + 单调时间截止点）：渲染期按队首键同步，切卡 / 重新出现就重计。 */
  const cooldownRef = useRef<CardCooldown | null>(null)
  /** Enter 的统一入口（同意 / 提交 / 确认），由每轮渲染更新，键盘监听器读取最新状态。 */
  const enterRef = useRef<() => void>(() => {})
  const answerRef = useRef<(action: PromptAction) => void>(() => {})
  const approvalAnswerRef = useRef<(outcome: ApprovalDecision) => void>(() => {})
  const questionAnswerRef = useRef<(outcome: 'allow' | 'reject') => void>(() => {})
  const questionBusyRef = useRef<string | null>(null)
  /** 审批作答去重闸门（同一条审批只转发一次 `answer()`）。 */
  const gateRef = useRef<ApprovalAnswerGate | null>(null)
  /** 跨渲染保留的到队顺序（按本页首次发现）。 */
  const orderRef = useRef<QueueOrderState>(EMPTY_QUEUE_ORDER)
  const baseId = useId()
  const titleId = `${baseId}-title`
  const introId = `${baseId}-intro`
  const warningId = `${baseId}-warning`
  const insecureId = `${baseId}-insecure`
  const commandId = `${baseId}-command`
  const paramsId = `${baseId}-params`
  const lastErrorId = `${baseId}-last-error`

  // 订阅：所有会话的待处理交互（跨会话审批）与会话列表（解析请求来源）。
  const subscribePending = useCallback(
    (listener: () => void) => pendingInteractions.subscribe(listener),
    [pendingInteractions],
  )
  const readPending = useCallback(() => pendingInteractions.getSnapshot(), [pendingInteractions])
  const pendingMap = useSyncExternalStore(subscribePending, readPending, readPending)
  const subscribeSessions = useCallback(
    (listener: () => void) => sessionList.subscribe(listener),
    [sessionList],
  )
  const readSessions = useCallback(() => sessionList.getSnapshot(), [sessionList])
  const sessionSnapshot = useSyncExternalStore(subscribeSessions, readSessions, readSessions)
  const subscribeWorkspaces = useCallback(
    (listener: () => void) => workspaceList.subscribe(listener),
    [workspaceList],
  )
  const readWorkspaces = useCallback(() => workspaceList.getSnapshot(), [workspaceList])
  const workspaceSnapshot = useSyncExternalStore(subscribeWorkspaces, readWorkspaces, readWorkspaces)

  // 合并队列：sudo 提示 + 所有会话的审批类交互，按本页首次发现 / 到队顺序只取队首。
  // pendingInteractions 只暴露每会话最高优先级项，因此再读 pendingDomains 补齐被遮住的审批。
  const approvals = collectAllApprovals(pendingMap.values(), pendingDomains)
  const items = collectQueue(prompts, approvals)
  const queue = orderQueue(orderRef.current, items, Date.now())
  // 队列彻底空了就丢掉旧到队状态，避免长时间挂载后保留无用的键（也可能复用）。
  orderRef.current = queue.items.length === 0 ? EMPTY_QUEUE_ORDER : queue.state
  const current = queue.head
  const currentKey = current?.key ?? null
  const prompt = current?.source === 'sudo' ? current.prompt : null
  const interaction = current?.source === 'approval' ? current.approval : null
  const approval = interaction !== null && interaction.kind === 'approval' ? interaction : null
  const questionCandidate = interaction !== null && interaction.kind === 'question' ? interaction : null
  const questionItem = questionCandidate === null ? null : approvalIntentQuestionItem(questionCandidate)
  const questionApproval = questionCandidate !== null && questionItem !== null ? questionCandidate : null
  const kind: CardKind | null = prompt !== null
    ? prompt.kind
    : approval !== null
      ? 'approval'
      : questionApproval !== null ? 'question' : null
  const questionSnapshot = useSyncExternalStore(
    questionApproval?.subscribe ?? NOOP_SUBSCRIBE,
    questionApproval?.getSnapshot ?? readEmptyQuestionSnapshot,
    questionApproval?.getSnapshot ?? readEmptyQuestionSnapshot,
  )
  const questionAnswerable = questionApproval !== null
    && questionItem !== null
    && questionSnapshot.channel !== 'none'
    && !questionSnapshot.closed
  const open = current !== null
  const remaining = prompt === null ? 0 : remainingMs(prompt, receivedAt, now)
  const expired = prompt !== null && remaining <= 0
  expiredRef.current = expired
  const busy = currentKey !== null && busyKey === currentKey
  busyRef.current = busy
  sourceRef.current = prompt !== null
    ? 'sudo'
    : approval !== null
      ? 'approval'
      : questionApproval !== null ? 'question' : null
  activeKeyRef.current = currentKey
  // 冷却截止点只在提交后的 effect 里创建（见下面那个 effect）：当前卡片还没有匹配的截止点时
  // 一律视为锁定，所以首帧 / SSR 一定是锁定态，也不会因为并发渲染延迟提交而缩短冷却。
  // 同一个 key 已有截止点时不重新计时；任何新卡（首次、直接换卡、清空后重现）都计 2 秒。
  cooldownRef.current = cooldown
  const coolingDown = isCooldownLocked(cooldown, currentKey, monotonicNow())
  /** 事件 / 提交入口用实时时钟检查同一份冷却状态（不依赖可能滞后的渲染闭包）。 */
  const cooldownActive = (): boolean => isCooldownLocked(
    cooldownRef.current,
    activeKeyRef.current,
    monotonicNow(),
  )

  // 轮询：串行执行，回答前发出的回包不会把已结束的提示又带回来。
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined

    const tick = async (): Promise<void> => {
      if (stopped || controller !== undefined) return
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      const next = new AbortController()
      controller = next
      try {
        const response = await fetch(PENDING_PATH, {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
          headers: { accept: 'application/json' },
          signal: next.signal,
        })
        if (stopped) return
        if (response.status === 401 || response.status === 403) {
          // 非 owner 视角（或会话失效）不显示也不保留任何提示。
          setPrompts([])
          setOffline(false)
          return
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = await response.json() as PendingResponse
        if (stopped) return
        const raw = Array.isArray(data?.prompts) ? data.prompts : []
        const answered = answeredRef.current
        for (const id of [...answered]) {
          if (!raw.some(prompt => prompt.id === id)) answered.delete(id)
        }
        const list = sortPrompts(raw).filter(prompt => !answered.has(prompt.id))
        setPrompts(list)
        const stamp = Date.now()
        setReceivedAt(stamp)
        setNow(stamp)
        setOffline(false)
      } catch (caught) {
        if (stopped || next.signal.aborted) return
        void caught
        setOffline(true)
      } finally {
        if (controller === next) controller = undefined
        if (!stopped) timer = setTimeout(() => { void tick() }, POLL_MS)
      }
    }

    const refreshSoon = (): void => {
      if (document.visibilityState === 'visible') void tick()
    }
    void tick()
    document.addEventListener('visibilitychange', refreshSoon)
    window.addEventListener('focus', refreshSoon)
    window.addEventListener('online', refreshSoon)
    return () => {
      stopped = true
      if (timer !== undefined) clearTimeout(timer)
      controller?.abort()
      document.removeEventListener('visibilitychange', refreshSoon)
      window.removeEventListener('focus', refreshSoon)
      window.removeEventListener('online', refreshSoon)
    }
  }, [])

  // 切换队首（含 sudo ↔ 审批）时清空敏感状态 / 旧错误 / 旧 busy，并把焦点交给新的主控件。
  useEffect(() => {
    setPassword('')
    setRevealed(false)
    setError(null)
    setBusyKey(null)
    setRemembered(false)
    questionBusyRef.current = null
    if (currentKey === null) return
    const focusTimer = setTimeout(() => {
      if (expiredRef.current) {
        cancelRef.current?.focus({ preventScroll: true })
      } else if (kind === 'password' && inputRef.current !== null && !inputRef.current.disabled) {
        inputRef.current.focus({ preventScroll: true })
      } else if ((kind === 'confirm' || kind === 'approval' || kind === 'question') && confirmRef.current !== null && !confirmRef.current.disabled) {
        confirmRef.current.focus({ preventScroll: true })
      } else {
        cardRef.current?.focus({ preventScroll: true })
      }
    }, 0)
    return () => clearTimeout(focusTimer)
  }, [currentKey, kind])

  // 卡片打开期间记住之前的焦点，关闭时交还（通常是会话输入框）。
  useEffect(() => {
    if (!open) return
    const active = document.activeElement
    previousFocusRef.current = active instanceof HTMLElement ? active : null
    return () => {
      const previous = previousFocusRef.current
      previousFocusRef.current = null
      if (previous !== null && previous.isConnected) previous.focus({ preventScroll: true })
    }
  }, [open])

  // sudo 提示的倒计时每秒刷新；每轮轮询也会重置到服务器给的剩余时间。审批没有倒计时。
  useEffect(() => {
    if (prompt === null) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [currentKey, prompt === null])

  // 请求结束 / 失败 / 超时导致控件禁用时，如果焦点落到 body，交还给仍可操作的控件。
  useEffect(() => {
    if (currentKey === null) return
    if (expired) {
      if (!busy) cancelRef.current?.focus({ preventScroll: true })
      return
    }
    if (busy) return
    const root = cardRef.current
    if (root === null || root.contains(document.activeElement)) return
    if (kind === 'password' && inputRef.current !== null && !inputRef.current.disabled) {
      inputRef.current.focus({ preventScroll: true })
    } else if ((kind === 'confirm' || kind === 'approval' || kind === 'question') && confirmRef.current !== null && !confirmRef.current.disabled) {
      confirmRef.current.focus({ preventScroll: true })
    } else {
      root.focus({ preventScroll: true })
    }
  }, [busy, currentKey, kind, expired])

  // 冷却从提交 / 可见时起算：首帧没有匹配的截止点，isCooldownLocked 已把它当作锁定；
  // 这里在 effect（提交并绘制后）才写入截止点并触发重渲染。同一个 key 已有截止点时不动，
  // 因此轮询 / 重渲染不会延长；切到下一条或队列清空后重新出现都会拿到新的 2 秒。
  useEffect(() => {
    const stateKey = cooldown?.key ?? null
    if (stateKey === currentKey) return
    setCooldown(syncCardCooldown(cooldown, currentKey, monotonicNow()))
  }, [currentKey, cooldown])

  // 冷却结束的瞬间触发一次重渲染（按钮 / 输入框解除禁用、提示消失）；时钟用单调时间，
  // 每次到点后若仍未解锁（定时器偶发提前）会凭 cooldownTick 重新排一次。
  useEffect(() => {
    if (!coolingDown || cooldown === null || cooldown.key !== currentKey) return
    const remaining = cooldownRemaining(cooldown, monotonicNow())
    const timer = setTimeout(() => setCooldownTick(value => value + 1), Math.max(0, remaining) + 1)
    return () => clearTimeout(timer)
  }, [coolingDown, currentKey, cooldown, cooldownTick])

  // 冷却结束后把焦点交回主控件（密码卡片是输入框，其余是确认按钮），用户可立即输入或用
  // Enter / Esc；若焦点已经在卡片内其它控件上，或另一层模态盖在上面，则不抢焦点。
  // 所有程序化 focus 都带 preventScroll：长内容卡在窄屏下确认按钮可能位于滚动区下方，
  // 普通 focus() 会把卡片内部 scrollTop 拉走造成视觉跳动。
  const wasCoolingRef = useRef(true)
  useEffect(() => {
    const wasCooling = wasCoolingRef.current
    wasCoolingRef.current = coolingDown
    if (!wasCooling || coolingDown || currentKey === null) return
    const root = cardRef.current
    if (root === null) return
    if (!isTopmostModal(root, root.ownerDocument.querySelectorAll(MODAL_SELECTOR))) return
    const active = document.activeElement
    if (active !== null && active !== root && root.contains(active)) return
    if (prompt?.kind === 'password' && inputRef.current !== null && !inputRef.current.disabled) {
      inputRef.current.focus({ preventScroll: true })
    } else if ((prompt?.kind === 'confirm' || approval !== null || questionApproval !== null)
      && confirmRef.current !== null && !confirmRef.current.disabled) {
      confirmRef.current.focus({ preventScroll: true })
    } else {
      root.focus({ preventScroll: true })
    }
  }, [coolingDown, currentKey])

  // 审批卡显示期间短暂 retain 对应会话，从事件窗口里找该 callId 的 tool/call 取完整参数；
  // 审批请求与事件日志是两条链路：订阅 eventSource 直到解析出调用（可能稍后才 append），
  // 答完 / 换队首 / 卸载时停止观察并释放。取不到就只是不显示参数区，不影响作答。
  const approvalCallId = approval?.callId === undefined ? null : String(approval.callId)
  const approvalToolName = approval?.toolName ?? null
  const approvalSessionId = approval?.sessionId ?? null
  useEffect(() => {
    setToolCall(null)
    setRemoteHost(null)
    if (approvalSessionId === null || currentKey === null) return
    if (approvalCallId === null && approvalToolName === null) return
    let cancelled = false
    let reference: SessionReference | undefined
    let stopWatch: (() => void) | undefined
    let stopHost: (() => void) | undefined
    try {
      reference = sessions.retain(approvalSessionId as SessionListState['ids'][number], {
        source: 'dsh-global-approval-queue',
        facets: { conversation: true },
      })
    } catch {
      return
    }
    void reference.ready.then((binding) => {
      if (cancelled) return
      try {
        const face = binding.session.projections.faceOf('workingDirectoryHost')
        const publishHost = (): void => {
          if (cancelled) return
          const host = remoteHostOf(face.getSnapshot())
          setRemoteHost(host === null ? null : { approvalKey: currentKey, host })
        }
        const unsubscribe = face.subscribe(publishHost)
        stopHost = typeof unsubscribe === 'function' ? unsubscribe : undefined
        publishHost()
      } catch {
        // 投影缺失 / 不可读：不显示远程主机行，不影响下面的 tool/call 命令读取与作答。
      }
      const resolveCall = (entries: readonly unknown[]): ApprovalToolCall | null => approvalCallId !== null
        ? approvalToolCallFromEntries(entries, approvalCallId)
        : approvalToolName === null
          ? null
          : approvalFallbackToolCallFromEntries(entries, approvalToolName)
      stopWatch = watchApprovalToolCall(binding.eventSource, resolveCall, (found) => {
        if (!cancelled) setToolCall({ approvalKey: currentKey, call: found })
      })
    }).catch(() => {
      // 会话打不开 / 历史没加载到：不显示参数。
    })
    return () => {
      cancelled = true
      stopWatch?.()
      stopHost?.()
      reference?.release()
    }
  }, [currentKey, approvalSessionId, approvalCallId, approvalToolName, sessions])

  const submitAnswer = async (action: PromptAction): Promise<void> => {
    if (prompt === null || busy || currentKey === null || cooldownActive()) return
    if (expired && action !== 'cancel') return
    const key = currentKey
    const target = prompt
    const body = buildAnswer(target, action, password)
    if (body === null) return
    setBusyKey(key)
    setError(null)
    try {
      const response = await fetch(ANSWER_PATH, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
      })
      if (response.status === 401 || response.status === 403) {
        answeredRef.current.add(target.id)
        setPassword('')
        setRevealed(false)
        setPrompts(prev => prev.filter(item => item.id !== target.id))
        return
      }
      if (response.ok) {
        answeredRef.current.add(target.id)
        setPassword('')
        setRevealed(false)
        setPrompts(prev => prev.filter(item => item.id !== target.id))
        return
      }
      if (response.status === 404 || response.status === 409) {
        // 另一个标签页先回答了，或提示已超时；安静地撤下当前卡片。
        answeredRef.current.add(target.id)
        setPassword('')
        setRevealed(false)
        setPrompts(prev => prev.filter(item => item.id !== target.id))
        return
      }
      let message: string | null = null
      try {
        const failure = await response.json() as { error?: { message?: unknown } }
        if (typeof failure.error?.message === 'string') message = failure.error.message
      } catch {
        // 非 JSON 错误体：使用通用文案。
      }
      setError(message === null ? t('errorSubmit') : t('errorSubmitDetail', { message }))
    } catch {
      setError(t('errorNetwork'))
    } finally {
      setBusyKey(previous => (previous === key ? null : previous))
    }
  }
  answerRef.current = (action) => { void submitAnswer(action) }

  const submitApproval = (outcome: ApprovalDecision): void => {
    if (approval === null || busy || currentKey === null || cooldownActive()) return
    const key = currentKey
    const gate = gateRef.current ?? (gateRef.current = createApprovalAnswerGate())
    const answer = gate.answer(approval, outcome)
    if (answer === undefined) return
    setBusyKey(key)
    setError(null)
    void answer.then(() => {
      // 成功：宿主 listener 会把这条待处理审批从 pendingInteractions 里移除，队列自动前进。
    }, () => {
      if (activeKeyRef.current === key) setError(t('approvalFailed'))
    }).finally(() => {
      setBusyKey(previous => (previous === key ? null : previous))
    })
  }
  approvalAnswerRef.current = submitApproval

  const submitQuestionApproval = (outcome: 'allow' | 'reject'): void => {
    if (questionApproval === null || questionItem === null || currentKey === null || busy || cooldownActive()) return
    const snapshot = questionApproval.getSnapshot()
    if (snapshot.closed || snapshot.channel === 'none') return
    if (questionBusyRef.current === currentKey) return
    const answerBody = approvalIntentAnswer(questionItem, outcome, remembered)
    if (answerBody === null) return
    const key = currentKey
    questionBusyRef.current = key
    setBusyKey(key)
    setError(null)
    const fail = (): void => {
      if (questionBusyRef.current === key) questionBusyRef.current = null
      if (activeKeyRef.current === key) setError(t('approvalFailed'))
      setBusyKey(previous => (previous === key ? null : previous))
    }
    let answer: Promise<void>
    try {
      answer = questionApproval.answer(answerBody)
    } catch {
      fail()
      return
    }
    void answer.then(() => {
      // 成功：保持 busy 直到队列移除该卡片；队首切换时清空。
    }, fail)
  }
  questionAnswerRef.current = submitQuestionApproval

  // 键盘归属放在 document 捕获阶段：卡片处于前台时接管 Enter（同意 / 提交）、Esc（拒绝 /
  // 取消）与 Tab（拦下但不移动焦点，不做焦点循环 / 不让焦点离开）。其它键（包括带修饰键的
  // Enter / Esc）不放行原生激活：
  // 按钮、summary 与表单在带修饰键回车或空格时的默认动作由 keyDirective 拦下。浮层盖到本卡上方、
  // 别的处理器已消费（defaultPrevented）或 IME 组合中时，一律让出。
  useEffect(() => {
    if (currentKey === null) return
    const composition = createCompositionGuard()
    const onCompositionStart = (): void => { composition.start() }
    const onCompositionEnd = (): void => { composition.end() }
    const onWindowBlur = (): void => { composition.blur() }
    const onKeyDown = (event: KeyboardEvent): void => {
      const compositionGuard = composition.guards(event.isComposing, event.keyCode)
      if (event.defaultPrevented) return
      const root = cardRef.current
      if (root === null) return
      if (!isTopmostModal(root, root.ownerDocument.querySelectorAll(MODAL_SELECTOR))) return
      const target = event.target instanceof Element ? event.target : null
      const facts = {
        key: event.key,
        code: event.code,
        repeat: event.repeat,
        isComposing: event.isComposing,
        keyCode: event.keyCode,
        defaultPrevented: event.defaultPrevented,
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        compositionGuard,
      }
      const directive = keyDirective(facts, {
        coolingDown: cooldownActive(),
        busy: busyRef.current,
        spaceTarget: spaceTargetKind(target),
      })
      if (directive === 'pass') {
        // compositionend 后迟到的 Enter 等键不能走浏览器原生表单提交 / 按钮激活 / Tab 焦点移动；
        // 组合进行中的键（isComposing / keyCode 229）不拦，交还 IME。
        if (blocksImeTailNative(facts, compositionGuard)) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }
      event.preventDefault()
      event.stopPropagation()
      if (directive === 'allow') {
        enterRef.current()
        return
      }
      if (directive === 'reject') {
        if (sourceRef.current === 'question') questionAnswerRef.current('reject')
        else if (sourceRef.current === 'approval') approvalAnswerRef.current('rejected')
        else answerRef.current('cancel')
      }
    }
    // 有些浏览器的按钮 / 复选框激活发生在 keyup；只针对激活型目标再拦一次（文本输入框里的
    // 空格 / 回车照常输入），保证 Space 与带修饰键的 Enter 在任何情况下都不会触发决定或折叠。
    const onKeyUp = (event: KeyboardEvent): void => {
      composition.release()
      if (event.defaultPrevented || event.isComposing) return
      const isSpace = event.key === ' ' || event.key === 'Spacebar' || event.code === 'Space'
      if (!isSpace && event.key !== 'Enter') return
      const root = cardRef.current
      if (root === null) return
      if (!isTopmostModal(root, root.ownerDocument.querySelectorAll(MODAL_SELECTOR))) return
      const target = event.target instanceof Element ? event.target : null
      if (spaceTargetKind(target) !== 'activation') return
      event.preventDefault()
      event.stopPropagation()
    }
    document.addEventListener('compositionstart', onCompositionStart, true)
    document.addEventListener('compositionend', onCompositionEnd, true)
    window.addEventListener('blur', onWindowBlur)
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('keyup', onKeyUp, true)
    return () => {
      window.removeEventListener('blur', onWindowBlur)
      document.removeEventListener('compositionend', onCompositionEnd, true)
      document.removeEventListener('compositionstart', onCompositionStart, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('keyup', onKeyUp, true)
    }
  }, [currentKey])

  // Enter 的统一入口：队列队首无论是什么卡片都表示同意 / 提交 / 确认。守卫与按钮提交入口共用
  // 同一份「冷却中 / 提交中」判断；输入法组合中的 Enter 已在 keyDirective 里放行，不会到这里。
  const activateCurrent = (): void => {
    if (current === null || !enterActivationAllowed({ coolingDown: cooldownActive(), busy, expired })) return
    if (questionApproval !== null) {
      submitQuestionApproval('allow')
      return
    }
    if (approval !== null) {
      submitApproval('allowed-once')
      return
    }
    if (prompt === null) return
    if (prompt.kind === 'confirm') {
      void submitAnswer('confirm')
      return
    }
    if (password.length === 0) {
      setError(t('passwordRequired'))
      return
    }
    void submitAnswer('submit')
  }
  enterRef.current = activateCurrent

  const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    activateCurrent()
  }

  const Portal = useDocumentPortal?.() ?? null
  if (current === null) return null

  const targetText = prompt === null
    ? ''
    : prompt.hostLabel === null
      ? t('localTarget')
      : t('remoteTarget', { name: prompt.hostLabel })
  const intro = prompt === null
    ? ''
    : prompt.kind === 'password'
      ? t('introPassword', { user: prompt.user })
      : prompt.reason === 'root'
        ? t('introConfirmRoot', { target: targetText })
        : t('introConfirmPasswordless', { target: targetText })
  const reasonText = approval === null
    ? ''
    : approvalReasonText(approval, resolveText, t('approvalNoReason'))
  const activeToolCall = approval !== null && toolCall !== null && toolCall.approvalKey === currentKey
    ? toolCall.call
    : null
  const activeRemoteHost = approval !== null && remoteHost !== null && remoteHost.approvalKey === currentKey
    ? remoteHost.host
    : null
  const command = activeToolCall === null ? null : commandOfToolCall(activeToolCall.name, activeToolCall.arguments)
  const argumentView = activeToolCall === null ? null : approvalArguments(activeToolCall.arguments)
  const commandParameterKey = activeToolCall === null
    ? null
    : activeToolCall.name === 'terminal_send' ? 'text' : 'command'
  const requesterSessionId = approval?.sessionId ?? questionApproval?.sessionId ?? null
  const requesterSource = requesterSessionId !== null
    ? approvalRequester(requesterSessionId, sessionSnapshot)
    : prompt?.requester ?? null
  const requesterInfo = requesterDisplay(requesterSource, sessionSnapshot)
  const requesterWorkspace = sourceWorkspaceOf(requesterInfo, workspaceSnapshot.items)
  const requesterWorkspaceTitle = requesterWorkspace === null ? null : requesterWorkspace.title
  const requesterMainText = requesterInfo === null ? null : mainAgentText(requesterInfo)
  const requesterSubagentText = requesterInfo === null ? null : subAgentText(requesterInfo)
  /** 「远程主机」一行：仅工具审批、绑定执行主机的工具且所属会话选中远程主机时显示；值为 host id。 */
  const requesterRemoteHostRow = approval !== null && activeRemoteHost !== null && isExecutionHostTool(approval.toolName) ? (
    <>
      <span className="dsh-root-password-meta-label">{t('requesterRemoteHost')}</span>
      <span className="dsh-root-password-meta-value dsh-root-password-description">
        {activeRemoteHost.id}
      </span>
    </>
  ) : null
  /** 「工作区」一行：与主智能体行同样的 meta 样式；没有归属时不渲染。工具审批卡中紧邻工具行上方。 */
  const requesterWorkspaceRow = requesterWorkspaceTitle === null ? null : (
    <>
      <span className="dsh-root-password-meta-label">{t('requesterWorkspace')}</span>
      <span className="dsh-root-password-meta-value dsh-root-password-description">
        {requesterWorkspaceTitle}
      </span>
    </>
  )
  const questionText = (text: ApprovalDisplayReason | undefined): string | null => {
    if (text === undefined) return null
    try {
      const value = resolveText(text)
      return value.trim().length > 0 ? value : null
    } catch {
      return null
    }
  }
  const questionIntent = questionItem?.intent
  const questionTitle = questionItem === null
    ? ''
    : questionText(questionIntent?.display?.question) ?? questionItem.question
  const questionDescription = questionItem === null
    ? null
    : questionText(questionIntent?.display?.detail)
      ?? (questionItem.detail !== undefined && questionItem.detail.trim().length > 0 ? questionItem.detail : null)
  const questionAllowLabel = questionIntent === undefined
    ? t('approvalAllowOnce')
    : questionText(questionIntent.display?.approve)
      ?? (questionIntent.approve !== undefined && questionIntent.approve.length > 0
        ? questionIntent.approve
        : t('approvalAllowOnce'))
  const questionSubject = questionIntent?.subject !== undefined
    && typeof questionIntent.subject.name === 'string'
    && questionIntent.subject.name.trim() !== ''
    ? questionIntent.subject
    : null
  const questionRemember = questionIntent?.remember
  const questionRememberLabel = questionSubject !== null
    ? t('approvalRememberForApp')
    : t('approvalRememberChoice')
  const questionRejectLabel = questionSnapshot.autoReject !== undefined
    ? t('approvalRejectCountdown', {
      seconds: Math.max(0, Math.ceil(questionSnapshot.autoReject.remainingMs / 1000)),
    })
    : t('approvalReject')
  const questionWarning = questionItem === null ? null : questionWarningOf(questionItem, t)
  const queued = Math.max(0, queue.items.length - 1)
  const insecure = prompt !== null && prompt.kind === 'password' && pageUsesInsecureTransport()
  const hasLastError = prompt !== null && prompt.lastError !== null && prompt.lastError !== ''
  const primaryDisabled = busy
    || coolingDown
    || expired
    || (approval !== null && !approval.answerable)
    || (questionApproval !== null && !questionAnswerable)
    || (prompt !== null && prompt.kind === 'password' && password.length === 0)
  const hasParamsSection = argumentView !== null
    && (argumentView.empty || argumentView.rows.some(row => command === null || row.key !== commandParameterKey))
  // aria-describedby 按卡片内 DOM 阅读顺序列出：approval 的说明在 meta 之后、命令 / 参数之前；
  // sudo 的说明仍在最前；question 分支只引用描述。
  const describedBy = [
    introId,
    prompt !== null ? warningId : null,
    insecure ? insecureId : null,
    prompt !== null || command !== null ? commandId : null,
    hasParamsSection ? paramsId : null,
    hasLastError ? lastErrorId : null,
  ]
    .filter((id): id is string => id !== null)
    .join(' ')
  const cardDescribedBy = questionApproval !== null
    ? (questionDescription !== null ? introId : undefined)
    : describedBy

  /** 点击遮罩时把焦点留在卡片里（默认会落到 body）。 */
  const focusPrimary = (): void => {
    if (prompt?.kind === 'password' && inputRef.current !== null && !inputRef.current.disabled) {
      inputRef.current.focus({ preventScroll: true })
      return
    }
    if ((prompt?.kind === 'confirm' || approval !== null || questionApproval !== null)
      && confirmRef.current !== null && !confirmRef.current.disabled) {
      confirmRef.current.focus({ preventScroll: true })
      return
    }
    cardRef.current?.focus({ preventScroll: true })
  }

  /** 用户在 CUA / approval-intent 卡上移动 / 聚焦 / 按键时暂停仍由 Host 掌控的自动拒绝倒计时。 */
  const holdQuestionCountdown = (): void => {
    questionApproval?.getSnapshot().autoReject?.hold()
  }

  const overlay = (
    <div className="dsh-root-password-overlay" data-root-password-overlay="">
      <div
        className="dsh-root-password-backdrop"
        aria-hidden="true"
        onMouseDown={(event) => {
          event.preventDefault()
          focusPrimary()
        }}
      />
      <div
        ref={cardRef}
        className="dsh-root-password-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={cardDescribedBy}
        aria-busy={busy}
        aria-disabled={coolingDown ? 'true' : undefined}
        tabIndex={-1}
        data-root-password-card=""
        data-root-password-cooling={coolingDown ? 'true' : undefined}
        data-root-password-source={current.source}
        data-root-password-kind={questionApproval !== null ? 'question-approval' : approval !== null ? 'tool-approval' : undefined}
        onMouseMove={questionApproval === null ? undefined : holdQuestionCountdown}
        onFocusCapture={questionApproval === null ? undefined : holdQuestionCountdown}
        onKeyDownCapture={questionApproval === null ? undefined : holdQuestionCountdown}
        onClick={(event) => { event.stopPropagation() }}
      >
        <form className="dsh-root-password-form" onSubmit={onSubmit}>
          {questionApproval !== null ? (
            <div className="dsh-root-password-approval-strip" data-root-password-waiting="">
              <span className="dsh-root-password-approval-strip-dot" aria-hidden="true" />
              {t('approvalWaiting')}
            </div>
          ) : null}
          {questionApproval !== null && questionSubject !== null ? (
            <div className="dsh-root-password-subject">
              {questionSubject.icon !== undefined ? (
                <img src={questionSubject.icon} alt="" width={40} height={40} draggable={false} />
              ) : null}
              <strong>{questionSubject.name}</strong>
            </div>
          ) : null}
          <div className="dsh-root-password-head">
            <h2 id={titleId} className="dsh-root-password-title">
              {questionApproval !== null
                ? questionTitle
                : kind === 'approval'
                ? t('cardTitleApproval')
                : kind === 'password'
                  ? t('cardTitlePassword')
                  : t('cardTitleConfirm')}
            </h2>
            {prompt?.kind === 'password' ? (
              <span className="dsh-root-password-attempt">
                {t('attemptLabel', { attempt: prompt.attempt, max: prompt.maxAttempts })}
              </span>
            ) : null}
          </div>
          {questionApproval !== null ? (
            <>
              {questionWarning !== null ? (
                <details
                  className="dsh-root-password-intent-warning"
                  data-root-password-intent-warning=""
                  onClick={(event) => { if (cooldownActive()) event.preventDefault() }}
                >
                  <summary>{questionWarning.label ?? t('approvalRisks')}</summary>
                  <div className="dsh-root-password-intent-warning-title">{questionWarning.title}</div>
                  {questionWarning.detail.split('\n\n').map((paragraph, index) => (
                    <p key={String(index)}>{paragraph}</p>
                  ))}
                </details>
              ) : null}
              {questionDescription !== null ? (
                <p id={introId} className="dsh-root-password-intro">{questionDescription}</p>
              ) : null}
              {requesterInfo !== null ? (
                <div className="dsh-root-password-meta">
                  {requesterWorkspaceRow}
                  {requesterMainText !== null ? (
                    <>
                      <span className="dsh-root-password-meta-label">{t('requesterMain')}</span>
                      <span className="dsh-root-password-meta-value dsh-root-password-description">
                        {requesterMainText}
                      </span>
                    </>
                  ) : null}
                  {requesterSubagentText !== null ? (
                    <>
                      <span className="dsh-root-password-meta-label">{t('requesterSubagentLabel')}</span>
                      <span className="dsh-root-password-meta-value dsh-root-password-description">
                        {requesterSubagentText}
                      </span>
                    </>
                  ) : null}
                </div>
              ) : null}
              {questionRemember !== undefined ? (
                <label className="dsh-root-password-remember">
                  <input
                    type="checkbox"
                    checked={remembered}
                    disabled={busy || coolingDown || !questionAnswerable}
                    onChange={(event) => {
                      if (cooldownActive()) return
                      setRemembered(event.target.checked)
                    }}
                  />
                  <span>{questionRememberLabel}</span>
                </label>
              ) : null}
            </>
          ) : approval !== null ? (
            <>
              <div className="dsh-root-password-meta">
                {requesterMainText !== null ? (
                  <>
                    <span className="dsh-root-password-meta-label">{t('requesterMain')}</span>
                    <span className="dsh-root-password-meta-value dsh-root-password-description">
                      {requesterMainText}
                    </span>
                  </>
                ) : null}
                {requesterSubagentText !== null ? (
                  <>
                    <span className="dsh-root-password-meta-label">{t('requesterSubagentLabel')}</span>
                    <span className="dsh-root-password-meta-value dsh-root-password-description">
                      {requesterSubagentText}
                    </span>
                  </>
                ) : null}
                {requesterRemoteHostRow}
                {requesterWorkspaceRow}
                <span className="dsh-root-password-meta-label">{t('approvalToolLabel')}</span>
                <span className="dsh-root-password-meta-value">{approval.toolName}</span>
              </div>
              <p id={introId} className="dsh-root-password-intro">{reasonText}</p>
              {command !== null ? (
                <div className="dsh-root-password-field">
                  <pre id={commandId} className="dsh-root-password-command" tabIndex={0} data-root-password-command="">{command}</pre>
                </div>
              ) : null}
              <ApprovalArguments
                id={paramsId}
                view={argumentView}
                omitKey={command === null ? null : commandParameterKey}
                t={t}
              />
            </>
          ) : prompt !== null ? (
            <>
              <p id={introId} className="dsh-root-password-intro">{intro}</p>
              <p id={warningId} className="dsh-root-password-warning">{t('warning')}</p>
              {insecure ? <p id={insecureId} className="dsh-root-password-insecure">{t('insecure')}</p> : null}

              <div className="dsh-root-password-meta">
                <span className="dsh-root-password-meta-label">{t('targetLabel')}</span>
                <span className="dsh-root-password-meta-value">{targetText}</span>
                <span className="dsh-root-password-meta-label">{t('cwdLabel')}</span>
                <span className="dsh-root-password-meta-value">{prompt.cwd}</span>
                <span className="dsh-root-password-meta-label">{t('descriptionLabel')}</span>
                <span className="dsh-root-password-meta-value dsh-root-password-description">{prompt.description}</span>
                {requesterInfo !== null ? (
                  <>
                    {requesterWorkspaceRow}
                    {requesterMainText !== null ? (
                      <>
                        <span className="dsh-root-password-meta-label">{t('requesterMain')}</span>
                        <span className="dsh-root-password-meta-value dsh-root-password-description">
                          {requesterMainText}
                        </span>
                      </>
                    ) : null}
                    {requesterSubagentText !== null ? (
                      <>
                        <span className="dsh-root-password-meta-label">{t('requesterSubagentLabel')}</span>
                        <span className="dsh-root-password-meta-value dsh-root-password-description">
                          {requesterSubagentText}
                        </span>
                      </>
                    ) : null}
                  </>
                ) : null}
              </div>

              <div className="dsh-root-password-field">
                <div className="dsh-root-password-label">{t('commandLabel')}</div>
                <pre id={commandId} className="dsh-root-password-command" tabIndex={0} data-root-password-command="">{prompt.command}</pre>
              </div>

              {hasLastError ? (
                <p id={lastErrorId} className="dsh-root-password-last-error" role="alert">
                  {t('lastErrorLabel', { message: prompt.lastError })}
                </p>
              ) : null}

              {prompt.kind === 'password' ? (
                <div className="dsh-root-password-field">
                  <label className="dsh-root-password-label" htmlFor={`${baseId}-password`}>
                    {t('passwordLabel')}
                  </label>
                  <div className="dsh-root-password-input-row">
                    <input
                      ref={inputRef}
                      id={`${baseId}-password`}
                      className="dsh-root-password-input"
                      type={revealed ? 'text' : 'password'}
                      value={password}
                      maxLength={MAX_PASSWORD_LENGTH}
                      placeholder={t('passwordPlaceholder')}
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      disabled={busy || coolingDown || expired}
                      aria-invalid={error !== null}
                      onChange={(event) => {
                        setPassword(event.target.value)
                        if (error !== null) setError(null)
                      }}
                    />
                    <button
                      type="button"
                      className="dsh-root-password-eye"
                      aria-label={revealed ? t('hidePassword') : t('showPassword')}
                      aria-pressed={revealed}
                      disabled={busy || coolingDown || expired}
                      onClick={() => { setRevealed(value => !value) }}
                    >
                      {revealed ? t('hide') : t('show')}
                    </button>
                  </div>
                </div>
              ) : null}
            </>
          ) : null}

          {error !== null ? <p className="dsh-root-password-error" role="alert">{error}</p> : null}
          {offline ? <p className="dsh-root-password-offline" role="status">{t('offline')}</p> : null}

          {prompt !== null || queued > 0 ? (
            <div className="dsh-root-password-foot">
              {prompt !== null ? (
                <span
                  className={expired ? 'dsh-root-password-expired' : undefined}
                  role={expired ? 'status' : undefined}
                >
                  {expired ? t('expired') : t('remaining', { time: formatRemaining(remaining) })}
                </span>
              ) : null}
              {queued > 0 ? <span>{t('queued', { count: queued })}</span> : null}
            </div>
          ) : null}

          <div className="dsh-root-password-actions">
            <button
              ref={cancelRef}
              type="button"
              className="dsh-root-password-button"
              disabled={busy
                || coolingDown
                || (approval !== null && !approval.answerable)
                || (questionApproval !== null && !questionAnswerable)}
              onClick={() => {
                if (questionApproval !== null) submitQuestionApproval('reject')
                else if (approval !== null) submitApproval('rejected')
                else void submitAnswer('cancel')
              }}
            >
              {questionApproval !== null
                ? questionRejectLabel
                : approval !== null ? t('approvalReject') : t('cancel')}
            </button>
            <button
              ref={confirmRef}
              type="submit"
              className="dsh-root-password-button dsh-root-password-primary"
              disabled={primaryDisabled}
            >
              {busy
                ? t('submitting')
                : questionApproval !== null
                  ? questionAllowLabel
                  : approval !== null
                    ? t('approvalAllowOnce')
                    : prompt?.kind === 'password'
                      ? t('submit')
                      : t('confirm')}
            </button>
          </div>
        </form>
      </div>
    </div>
  )

  return Portal === null ? overlay : <Portal>{overlay}</Portal>
}
