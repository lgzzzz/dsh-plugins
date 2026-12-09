/**
 * 跳过提问或取消提问后立即停止当前回合。
 *
 * 上游把用户的这两种动作都当成一次普通的工具结果：`ask_user_question` 成功返回一批
 * 空答案（`selected: []`、无 `custom`），或者用户关掉提问卡时工具以 `ASK_CANCELLED`
 * 失败；回合照旧继续，模型在下一步看到这条结果后自行决定做什么。本插件把两种结果都
 * 升级成「用户中止」——当前回合立即结束，会话保持打开，用户下一条提示词作为新回合
 * 执行，与授权卡上点「拒绝」后 `dsh-approval-reject-stops-turn` 的效果一致。
 *
 * 只挂 `session/event`，按四类事件判定：
 *   - `tool/call`：记下 `ask_user_question` 的调用 id；只有这些调用的结果算提问结果，
 *     别的工具即使返回同形 payload 也不停回合。
 *   - `tool/result`：结果属于记下的调用，且整批问题全被跳过、或错误码是
 *     `ASK_CANCELLED` 时停回合。
 *   - `user/message`：定时提问的迟到答案以 `user-question-reply` steer 进智能体，
 *     整批跳过时同样停回合（回合已结束时 `Agent.cancel` 是空操作）。
 *   - `turn/end`：清空该会话残留的调用记录。
 *
 * 停回合不能放在 `tool/result` 的同步发布窗口里：此时嵌套 append 会抛错。故晚一个
 * 微任务调用 `Agent.cancel({ kind: 'user' }, { keepInbox: true })`，与用户点「停止」
 * 同一条通路。
 */
import type { Context } from '@deepseek-ai/cordis'
// 空类型导入：加载 `agents` 服务与 `Agent.cancel` 的类型声明；不引入运行时导入。
import type {} from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
// 空类型导入：加载 `user-question-reply` 消息来源与迟到答案 payload 的类型声明。
import type {} from '@deepseek-ai/dsh-user-questions/types'

/** 插件标识（日志名，与包名一致）。 */
export const name = 'dsh-question-skip-stops-turn'

/** 停回合需要 `agents` 服务；它不在时插件不装载（没有 Agent 也就没有提问）。 */
export const inject = ['agents']

/** 模型侧提问工具名：只有它的结果按「回答问题」判定。 */
export const ASK_TOOL = 'ask_user_question'

/** 用户关掉提问卡时 client 抛给 Host 的错误码。 */
export const CANCELLED_CODE = 'ASK_CANCELLED'

/** 迟到答案消息正文里的 payload kind。 */
export const REPLY_KIND = 'answer_to_pending_question'

/** 在途提问调用：SessionId → 调用 id 集合。 */
export type AskCalls = Map<Session['id'], Set<string>>

/** 工具结果内容块里本插件读到的字段。 */
export interface ContentPart {
  readonly type: string
  readonly text?: string
}

/** 工具结果的形状（`tool/result` 的消息体与 `tool/ptc-dispatch` 共用）。 */
export interface ToolOutcome {
  readonly content?: readonly ContentPart[]
  readonly isError?: boolean
  readonly error?: { readonly code?: string }
}

/**
 * 记下一个在途提问调用。
 * @param calls - 当前插件的调用表。
 * @param sessionId - 发起提问的会话。
 * @param callId - 提问工具调用的 id。
 */
export function markAskCall(calls: AskCalls, sessionId: Session['id'], callId: string): void {
  const ids = calls.get(sessionId) ?? new Set<string>()
  ids.add(callId)
  calls.set(sessionId, ids)
}

/**
 * 丢掉某个会话的全部调用记录（回合结束时调用）。
 * @param calls - 当前插件的调用表。
 * @param sessionId - 刚结束回合的会话。
 */
export function forgetAskCalls(calls: AskCalls, sessionId: Session['id']): void {
  calls.delete(sessionId)
}

/**
 * 认领一个已记下的提问调用；只认一次。
 * @param calls - 当前插件的调用表。
 * @param sessionId - 结果所属会话。
 * @param callId - 结果指向的调用 id。
 * @returns 这条结果是否属于一个在途的提问调用。
 */
export function takeAskCall(calls: AskCalls, sessionId: Session['id'], callId: string): boolean {
  const ids = calls.get(sessionId)
  if (ids === undefined || !ids.delete(callId)) return false
  if (ids.size === 0) calls.delete(sessionId)
  return true
}

/**
 * 读出一段 JSON 文本的单块内容；不是恰好一个文本块或不是 JSON 对象时返回 null。
 * @param content - 消息或结果的内容块。
 * @returns 解析得到的 JSON 对象。
 */
export function jsonObject(content: readonly ContentPart[]): Record<string, unknown> | null {
  const texts = content.filter(part => part.type === 'text' && typeof part.text === 'string')
  if (texts.length !== 1) return null
  try {
    const value: unknown = JSON.parse(texts[0]?.text ?? '')
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

/**
 * 判断一条答案是否「跳过」：没有选中任何选项，也没有写下自定义答案。
 * @param answer - 答案项（`{ id, selected, custom? }`）。
 * @returns 用户是否跳过了这个问题。
 */
export function isSkippedAnswer(answer: unknown): boolean {
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) return false
  const selected = (answer as { selected?: unknown }).selected
  if (!Array.isArray(selected) || selected.length !== 0) return false
  const custom = (answer as { custom?: unknown }).custom
  return custom === undefined || (typeof custom === 'string' && custom.trim() === '')
}

/**
 * 判断一批答案是否每个问题都被跳过（空批不算：服务保证每个问题恰好一条）。
 * @param answers - 结果或迟到答案里的 `answers` 字段。
 * @returns 整批是否都是跳过。
 */
export function skippedEveryAnswer(answers: unknown): boolean {
  return Array.isArray(answers) && answers.length > 0 && answers.every(isSkippedAnswer)
}

/**
 * 判断一条提问结果是否代表用户拒绝回答。
 * @param outcome - 提问工具的结果。
 * @returns 是否停回合。用户关掉提问卡（`ASK_CANCELLED`）与整批跳过都算拒绝；
 *   中止（`ASK_ABORTED`）、超时（`ASK_TIMED_OUT`）、任何真实答案都不算。
 */
export function isRefusedOutcome(outcome: ToolOutcome): boolean {
  if (outcome.error?.code === CANCELLED_CODE) return true
  if (outcome.isError === true) return false
  const value = jsonObject(outcome.content ?? [])
  return value !== null && skippedEveryAnswer(value.answers)
}

/**
 * 判断一条迟到答案消息是否整批跳过。
 * @param content - `user-question-reply` 消息的内容块。
 * @returns 是否停回合。
 */
export function isSkippedReply(content: readonly ContentPart[]): boolean {
  const value = jsonObject(content)
  return value !== null && value.kind === REPLY_KIND && skippedEveryAnswer(value.answers)
}

/**
 * 判断这条已提交事件是否该触发停止，命中时消费一条调用记录。
 * @param calls - 当前插件的调用表。
 * @param sessionId - 事件所属会话。
 * @param event - 刚提交的会话事件。
 * @returns 是否停止该会话的当前回合。
 */
export function takeStopDecision(calls: AskCalls, sessionId: Session['id'], event: SessionEvent): boolean {
  if (event.type === 'tool/result') {
    const callId = String(event.data.message.source.callId)
    if (!takeAskCall(calls, sessionId, callId)) return false
    return isRefusedOutcome({
      content: event.data.message.content,
      isError: event.data.message.isError,
      error: event.data.error,
    })
  }
  if (event.type === 'user/message') {
    if (event.data.source.kind !== 'user-question-reply') return false
    return isSkippedReply(event.data.content)
  }
  return false
}

/**
 * 安装「拒绝回答即停回合」。
 * @param ctx - 宿主半部的根上下文。
 */
export function apply(ctx: Context): void {
  const calls: AskCalls = new Map()

  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/end') {
      forgetAskCalls(calls, session.id)
      return
    }
    if (event.type === 'tool/call') {
      if (event.data.name === ASK_TOOL) markAskCall(calls, session.id, String(event.data.callId))
      return
    }
    if (!takeStopDecision(calls, session.id, event)) return
    const agent = ctx.agents.get(session.id)
    if (agent === undefined) return
    queueMicrotask(() => {
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      } catch (error: unknown) {
        ctx.logger.warn(`${name}: the declined question could not stop the turn: ${String(error)}`)
      }
    })
  })
}
