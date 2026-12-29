/**
 * 从 `sudo_bash` 的 `exec.agent` 读出发起请求的会话（仅用于解析卡片上的「工作区」一行）。
 *
 * 只读取会话 id 与（仅子会话才有的）父会话 id，不读取任何用于展示的会话或智能体信息。
 * 每一项读取都是可选的：任何一次读取抛错都只让对应字段缺失，绝不影响工具本身。
 * 连 agent 都没有时返回 null。
 */
import type { PromptRequester } from '../protocol.ts'

/** 判断普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 只接受非空字符串；其余都视为「没有」。 */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** 读取 agent 的 session；异常视为缺失。 */
function sessionOf(agent: Record<string, unknown>): unknown {
  try {
    return agent.session
  } catch {
    return undefined
  }
}

/** 读取 agent.id；getter 抛错视为缺失。 */
function idOf(agent: Record<string, unknown>): string | undefined {
  try {
    return nonEmptyString(agent.id)
  } catch {
    return undefined
  }
}

/** 读取 session.id 作为 header.id 缺席时的兜底。 */
function sessionIdOf(session: unknown): string | undefined {
  try {
    return isRecord(session) ? nonEmptyString(session.id) : undefined
  } catch {
    return undefined
  }
}

/** 从 session.header 取 id / origin / parentSession；任何异常或缺字段都只省略对应项。 */
function headerOf(session: unknown): { id?: string; origin?: string; parentSession?: string } {
  try {
    if (!isRecord(session)) return {}
    const header = session.header
    if (!isRecord(header)) return {}
    const id = nonEmptyString(header.id)
    const origin = nonEmptyString(header.origin)
    const parentSession = nonEmptyString(header.parentSession)
    return {
      ...(id === undefined ? {} : { id }),
      ...(origin === undefined ? {} : { origin }),
      ...(parentSession === undefined ? {} : { parentSession }),
    }
  } catch {
    return {}
  }
}

/**
 * 描述发起一次 `sudo_bash` 的会话（只用于解析工作区）。
 * @param agent - 工具执行上下文里的 `exec.agent`；缺失时返回 null。
 * @returns 会话 id 与子会话的父会话 id；`sessionId` 必须能取到，否则返回 null。
 */
export function describeRequester(agent: unknown): PromptRequester | null {
  if (!isRecord(agent)) return null
  const session = sessionOf(agent)
  const header = headerOf(session)
  const sessionId = idOf(agent) ?? header.id ?? sessionIdOf(session)
  if (sessionId === undefined) return null
  const parentSessionId = header.origin === 'subagent' ? header.parentSession : undefined
  return {
    sessionId,
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
  }
}
