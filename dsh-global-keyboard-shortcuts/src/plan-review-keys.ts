/**
 * `Enter` 同意计划执行（plan-review 卡片）。
 *
 * plan 模式里 `exit_plan_mode` 把计划交给用户审批：提问包把这条请求识别成
 * `plan-review` 意图，用 `[data-plan-review-key]` 的决定卡片顶替 composer。卡片上只有
 * 「要求修改」与「同意执行」两个按钮，`Enter` 没有绑定任何地方——焦点退回 `<body>` 时这一按
 * 无人认领，用户必须把鼠标移到按钮上。
 *
 * 本模块把裸 `Enter` 接成「同意执行」，走与卡片按钮 `onClick` 完全相同的那条作答路径：
 * `PendingQuestion.answer({ answers: [{ id, selected: [approve] }] })`；被继续（`rpc`）的请求
 * 与面板一样在作答后 `dismiss()` 收掉面板。
 *
 * 投递路径只有一条：window 捕获阶段的 `keydown` 监听。它早于一切本地控件：焦点停在过程卡片上
 * 时，卡片自己的 `keydown` 会先 `preventDefault()` 再折叠，冒泡到 window 的固定通道就看不到
 * 这一按了；捕获阶段在它之前判定并吞掉这一按。
 *
 * 让位（不动作、不消费）：焦点落在卡片自己的可激活元素上（两个按钮、侧栏「查看全文」），
 * `Enter` 归那个控件自己（按钮原生点击、`Require changes` 的取消语义）；`editable`（别的文本
 * 控件）、终端、模态层一律不接手；全屏右栏浮层盖住这张卡片时，这一按归它（`Esc` 关栏桥）。
 *
 * 机制与边界见 docs/dsh-global-keyboard-shortcuts/05-approval-key-bridge.md 第 5.12 节。
 */
import { captureContext, captureGesture, pressElement } from './capture.ts'
import { fullscreenSidebarShown } from './fullscreen-dismiss.ts'
import { suppressFocusRing } from './focus-ring.ts'
import { mainViewSessionId, name, warn, type SessionId } from './runtime.ts'
import type { ShortcutContext, ShortcutGesture } from '@deepseek-ai/dsh-client-shortcuts/client'
import type {ISessions} from '@deepseek-ai/dsh-api-session-controller/client'
import type {PendingQuestion} from '@deepseek-ai/dsh-client-ui-user-questions/client'
import type {SessionPendingInteraction, UiSessionService} from '@deepseek-ai/dsh-client-ui-session/client'
// 会话状态表由独立包提供;只在 `UiSessionService`(`ctx.uiSession`)上可见。
import type {SessionStatusSnapshot} from '@deepseek-ai/dsh-client-ui-session-status/client'
import type {Context} from '@deepseek-ai/cordis'

/** 计划评审卡片的根节点；`Esc` 取消桥读同一份标记。 */
const PLAN_CARD_SELECTOR = '[data-plan-review-key]'

/** 自带 `Enter` / 点击语义的元素：落在卡片内的这些元素上时，本桥让位。 */
const ACTIVATABLE_SELECTOR = 'button, a[href], input, textarea, select, [role="button"], [contenteditable="true"], [contenteditable=""]'

/** 计划卡片上的一次批准决定：回填答案的问题 id 与选项标签。 */
export interface PlanApproval {
  /** 被审阅问题的 id，原样回填进答案。 */
  readonly questionId: string
  /** 提问方声明的同意选项标签；答案必须逐字带上它。 */
  readonly label: string
}

/**
 * 该按键能否在无 DOM 焦点时同意计划执行：`Enter`、首次、未消费、无修饰键、
 * `modal === null`，且 `region === 'page'`（不在文本控件或终端内）。
 */
export function planApproveEligible(gesture: ShortcutGesture, context: ShortcutContext): boolean {
  return gesture.code === 'Enter'
    && !gesture.repeat
    && !gesture.composing
    && !gesture.defaultPrevented
    && !gesture.control
    && !gesture.alt
    && !gesture.shift
    && !gesture.meta
    && context.modal === null
    && context.region === 'page'
}

/**
 * 目标是否落在计划评审卡片的可激活元素上：是则这一按归那个控件自己（按钮原生点击、
 * 卡片内文本控件的输入），本桥让位。
 */
export function planCardOwnsPress(target: Element | null): boolean {
  if (target === null || typeof target.closest !== 'function') return false
  const card = target.closest(PLAN_CARD_SELECTOR)
  if (card === null) return false
  const activatable = target.closest(ACTIVATABLE_SELECTOR)
  if (activatable === null) return false
  return activatable.closest(PLAN_CARD_SELECTOR) === card
}

/**
 * 把一条待答问题收窄为可批准的计划：单题、`plan-review` 意图、带计划正文、单选，
 * 且声明出来的同意标签确实是自己选项之一。
 * @param pending - 已发布的问题卡片。
 * @returns 批准决定；不构成计划评审时返回 undefined。
 */
export function planApprovalOf(pending: PendingQuestion): PlanApproval | undefined {
  const questions = pending.questions
  if (questions.length !== 1) return undefined
  const question = questions[0]
  if (question === undefined) return undefined
  const intent = question.intent
  if (intent === undefined || intent.kind !== 'plan-review') return undefined
  if (question.detail === undefined || question.multiSelect === true) return undefined
  const label = intent.approve
  if (label === '') return undefined
  if (!(question.options ?? []).some(option => option.label === label)) return undefined
  return { questionId: question.id, label }
}

/**
 * 把已发布的 pending interaction 收窄为可批准的计划评审：`kind === 'plan-review'`、
 * `key` 为字符串、`questions` 是数组，且 `answer` / `snapshot` 都在。
 */
export function asAnswerablePlanReview(value: SessionPendingInteraction | undefined): PendingQuestion | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as unknown as {
    kind?: unknown
    key?: unknown
    questions?: unknown
    answer?: unknown
    snapshot?: unknown
  }
  if (candidate.kind !== 'plan-review') return undefined
  if (typeof candidate.key !== 'string') return undefined
  if (typeof candidate.answer !== 'function' || typeof candidate.snapshot !== 'function') return undefined
  if (!Array.isArray(candidate.questions)) return undefined
  const pending = candidate as unknown as PendingQuestion
  return planApprovalOf(pending) === undefined ? undefined : pending
}

/** 主视图为某个 Session 呈现的计划评审；没有则返回 undefined。 */
export function presentedPlanReview(
  sessionId: SessionId | undefined,
  statuses: SessionStatusSnapshot,
): PendingQuestion | undefined {
  if (sessionId === undefined) return undefined
  return asAnswerablePlanReview(statuses.get(sessionId)?.pendingInteraction)
}

/**
 * 安装计划评审的 `Enter` 同意桥：在 window 捕获阶段拦截按键。
 * 卡片本身是 Web 客户端功能，未挂载它的 Client 不会发布计划评审，此桥接保持为空操作。
 */
export function installPlanReviewBridge(ctx: Context): void {
  // 没有 window 就没有捕获阶段可挂：不登记任何效果，也不读待答状态。
  if (typeof window === 'undefined') return
  ctx.inject(['sessions', 'uiSession', 'uiSession:sessionStatus'], (scope) => {
    const sessions: ISessions = scope.sessions
    const uiSession: UiSessionService = scope.uiSession
    scope.effect(() => installPlanReviewCapture(sessions, uiSession), `${name}: plan review keys`)
  })
}

/**
 * 在 window 上以捕获阶段监听 keydown：早于任何本地控件取得该按键，命中时先
 * `preventDefault()` / `stopPropagation()` 再作答。
 */
function installPlanReviewCapture(
  sessions: ISessions,
  uiSession: UiSessionService,
): () => void {
  if (typeof window === 'undefined') return () => {}
  const onKeydown = (event: KeyboardEvent): void => {
    if (event.type !== 'keydown') return
    const target: Element | null = pressElement(event)
    if (!planApproveEligible(captureGesture(event), captureContext(target))) return
    // 卡片自己的可激活元素先掌权：按钮原生点击 / 文本控件输入。
    if (planCardOwnsPress(target)) return
    // 全屏右栏盖在待答交互之上：这一按归它（见 fullscreen-dismiss.ts）。
    if (fullscreenSidebarShown()) return
    const pending: PendingQuestion | undefined = presentedPlanReview(
      mainViewSessionId(sessions.list.getSnapshot()),
      uiSession.sessionStatus.getSnapshot(),
    )
    if (pending === undefined) return
    const approval: PlanApproval | undefined = planApprovalOf(pending)
    if (approval === undefined) return
    const snapshot = pending.snapshot()
    // 没有作答通道（waterfall 未挂上 / 请求已定局）时不接手这一按，让它照常无主。
    if (snapshot.closed || snapshot.channel === 'none') return
    // 先消费再作答：该按键不再传给浏览器，也不让持有焦点的控件同时生效。
    event.preventDefault()
    event.stopPropagation()
    suppressFocusRing(target)
    pending.answer({ answers: [{ id: approval.questionId, selected: [approval.label] }] })
      .then(() => {
        // 被继续的请求只能经 Remote 作答；与面板一样，作答后收掉面板。
        if (snapshot.channel !== 'rpc') return
        void pending.dismiss().catch((error: unknown) => {
          warn(`plan review ${pending.key} was approved but its panel was not closed:`, error)
        })
      })
      .catch((error: unknown) => {
        warn(`plan review ${pending.key} was not approved:`, error)
      })
  }
  window.addEventListener('keydown', onKeydown, true)
  return () => window.removeEventListener('keydown', onKeydown, true)
}
