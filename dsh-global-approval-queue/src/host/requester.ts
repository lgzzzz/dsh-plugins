/**
 * 从 `sudo_bash` 的 `exec.agent` 读出发起请求的会话与代理。
 *
 * 这些信息只用于在提示卡片上标明「是谁发起的 sudo」。每一项读取都是可选的：
 * 投影服务 / subagents 服务可能缺席，标题可能还没生成，代理可能没有名字；
 * 任何一次查找抛错都只让对应字段缺失，绝不影响工具本身。连 agent 都没有时返回 null。
 */
import type { PromptRequester } from '../protocol.ts'

/** 读取 DSH 可选服务所需的最小 Context 形状；宿主的 `HostContext` 自然满足。 */
export interface RequesterLookups {
  get(name: string): unknown
}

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

/** 读 session title 投影；服务缺席 / 投影缺失 / 抛错都得到 undefined。 */
function titleOf(lookups: RequesterLookups, session: unknown): string | undefined {
  if (session === undefined) return undefined
  try {
    const service = lookups.get('sessionProjections')
    if (!isRecord(service) || typeof service.getProjections !== 'function') return undefined
    const snapshot = service.getProjections(session, ['title'])
    if (!isRecord(snapshot)) return undefined
    const values = snapshot.values
    if (!isRecord(values)) return undefined
    return nonEmptyString(values.title)
  } catch {
    return undefined
  }
}

/**
 * 读子智能体创建标签：`subagent` identity 投影的 label（来自 subagent 工具的 description）。
 * 服务缺席 / 投影缺失 / 抛错都得到 undefined。
 */
function subagentLabelOf(lookups: RequesterLookups, session: unknown): string | undefined {
  if (session === undefined) return undefined
  try {
    const service = lookups.get('sessionProjections')
    if (!isRecord(service) || typeof service.getProjections !== 'function') return undefined
    const snapshot = service.getProjections(session, ['subagent'])
    if (!isRecord(snapshot)) return undefined
    const values = snapshot.values
    if (!isRecord(values)) return undefined
    const identity = values.subagent
    if (!isRecord(identity)) return undefined
    return nonEmptyString(identity.label)
  } catch {
    return undefined
  }
}

/** 读 subagents 服务给出的代理名；服务缺席 / 抛错都得到 undefined。 */
function nameOf(lookups: RequesterLookups, agent: unknown): string | undefined {
  try {
    const service = lookups.get('subagents')
    if (!isRecord(service) || typeof service.namesOf !== 'function') return undefined
    const names = service.namesOf(agent)
    if (!isRecord(names)) return undefined
    return nonEmptyString(names.self)
  } catch {
    return undefined
  }
}

/**
 * 描述发起一次 `sudo_bash` 的会话与代理。
 * @param agent - 工具执行上下文里的 `exec.agent`；缺失时返回 null。
 * @param lookups - 用 `get(name)` 读可选服务的最小 Context（通常是宿主 `ctx`）。
 * @returns 可展示的请求者信息；`sessionId` 必须能取到，否则返回 null。
 */
export function describeRequester(agent: unknown, lookups: RequesterLookups): PromptRequester | null {
  if (!isRecord(agent)) return null
  const session = sessionOf(agent)
  const header = headerOf(session)
  const sessionId = idOf(agent) ?? header.id ?? sessionIdOf(session)
  if (sessionId === undefined) return null
  const agentKind: 'main' | 'subagent' = header.origin === 'subagent' ? 'subagent' : 'main'
  const sessionTitle = titleOf(lookups, session)
  const agentName = nameOf(lookups, agent)
  const subagentLabel = agentKind === 'subagent' ? subagentLabelOf(lookups, session) : undefined
  const parentSessionId = agentKind === 'subagent' ? header.parentSession : undefined
  return {
    sessionId,
    ...(sessionTitle === undefined ? {} : { sessionTitle }),
    ...(agentName === undefined ? {} : { agentName }),
    agentKind,
    ...(subagentLabel === undefined ? {} : { subagentLabel }),
    ...(parentSessionId === undefined ? {} : { parentSessionId }),
  }
}
