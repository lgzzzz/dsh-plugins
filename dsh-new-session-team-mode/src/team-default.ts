/**
 * 「团队协作」默认值的纯逻辑：哪些会话该按默认值开启、一条事件是不是模式写入。
 *
 * 独立成文件是为了让 `node test/*.test.mjs` 能直接 import（Node 的类型擦除），
 * 宿主装配（`index.ts`）只负责读服务、发事件与保存配置。
 */
import type { SessionStartSource } from '@deepseek-ai/dsh-agent'
import type { SessionEvent } from '@deepseek-ai/dsh-session/types'
// 空类型导入(不引入任何名字):加载 `team/mode` 对 `SessionEventMap` 的声明。
import type {} from '@deepseek-ai/dsh-agent-team/types'

/** 判定「新会话要不要按默认值开启团队协作」的输入。 */
export interface DefaultDecisionInput {
  /** 保存下来的默认值是否开启。 */
  readonly preference: boolean
  /** 这次会话从哪来：新建、恢复、清空或压缩。 */
  readonly source: SessionStartSource
  /** 这是子代理会话（Host 会以 `TEAM_LEAD_REQUIRED` 拒绝写入）。 */
  readonly subagent: boolean
  /** 这个会话还没有任何一轮对话。 */
  readonly blank: boolean
  /** 会话自己已经记下了开启。 */
  readonly alreadyEnabled: boolean
}

/**
 * 是否在新会话上补写 `team/mode: true`。
 *
 * 只认两种「新会话」：
 *
 *   - `startup`：Host 新建的会话，日志里不可能有模式选择；
 *   - `resume` 且仍为空白的会话：从磁盘恢复的「新会话」（客户端复用空白会话、
 *     重启后回到空白页面都会走这里），没有开始过对话就不算历史选择。
 *
 * 恢复一段有历史对话的会话、清空上下文与压缩都不在范围内：它们带着自己的模式，
 * 不该被默认值改写。
 *
 * @param input - 默认值、会话来源与会话现状。
 * @returns 是否补写开启。
 */
export function shouldEnableDefault(input: DefaultDecisionInput): boolean {
  if (!input.preference || input.subagent || input.alreadyEnabled) return false
  if (input.source === 'startup') return true
  return input.source === 'resume' && input.blank
}

/**
 * 读一条会话事件里的团队模式写入。
 *
 * `team/mode` 只会由 `agentTeams.setEnabled` 追加到根会话，因此非该类型的事件
 * 一律返回 undefined，调用方据此忽略。
 *
 * @param event - 任意会话事件。
 * @returns 写入的开启状态，或 undefined（不是模式写入）。
 */
export function teamModeOf(event: SessionEvent): boolean | undefined {
  return event.type === 'team/mode' ? event.data.enabled : undefined
}
