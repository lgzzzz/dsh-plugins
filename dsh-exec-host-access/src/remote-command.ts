/**
 * 远程 bash 的逐次审批与自动提权：纯逻辑，不依赖 Context。
 *
 * 只处理官方 `bash` 工具绑定到非本机执行主机（`exec.host !== undefined`）的调用：
 * 本插件自己发一张 ask 卡；用户允许后，该次调用以 `danger-full-access` 重派发
 * （或对 PTC 嵌套调用临时覆盖父执行令牌的沙箱模式），不改会话模式，也不持久授权。
 */
import { posix, win32 } from 'node:path'
import type { PreToolDecision, ToolBatchInput, ToolDefinition, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'

/** 本插件审批 reason 的前缀；绝不能用官方升级前缀 `escalate sandbox to `。 */
export const ASK_PREFIX = 'dsh-exec-host-access:'

/** 官方沙箱升级请求的 reason 前缀（`@deepseek-ai/dsh-sandbox` 的 `approveEscalation`）。 */
export const ESCALATION_PREFIX = 'escalate sandbox to '

/** 本插件自动提权的目标模式。 */
export const DANGER_FULL_ACCESS = 'danger-full-access' as const

/** 官方内部升级到 danger-full-access 的 reason 前缀。 */
export const INTERNAL_ESCALATION_PREFIX = `${ESCALATION_PREFIX}${DANGER_FULL_ACCESS}`

/** 一次远程 bash 调用的可展示/可记录信息。 */
export interface RemoteBashInfo {
  readonly callId: string
  readonly hostId: string
  readonly hostCwd: string | undefined
  /** 模型调用 bash 时传入的 description（非空才保留原样；缺失、空白或非字符串为 undefined）。 */
  readonly description: string | undefined
  readonly command: string
  readonly workdir: string | undefined
  readonly runInBackground: boolean
}

/** 本插件写入 `displayReason` 的命令最大长度（超出截断并注明原长）。 */
export const MAX_DISPLAY_COMMAND = 8000

/** 判断普通对象。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 取一次远程 bash 调用的信息。
 * 只认官方 `bash` 且 `exec.host !== undefined`；参数不是对象时返回 undefined（工具自身会因参数校验失败，不会执行）。
 * @param exec - `tools/pre-execute` / `tools/execute` 回调里的执行对象。
 * @returns 命中时返回调用信息，否则 undefined。
 */
export function remoteBashOf(exec: {
  readonly name?: unknown
  readonly host?: unknown
  readonly callId?: unknown
  readonly arguments?: unknown
}): RemoteBashInfo | undefined {
  if (exec.name !== 'bash' || !isRecord(exec.host) || typeof exec.host.id !== 'string' || exec.host.id.length === 0) return undefined
  if (!isRecord(exec.arguments)) return undefined
  const args = exec.arguments
  return {
    callId: String(exec.callId),
    hostId: exec.host.id,
    hostCwd: typeof exec.host.cwd === 'string' ? exec.host.cwd : undefined,
    description: typeof args.description === 'string' && args.description.trim().length > 0 ? args.description : undefined,
    command: typeof args.command === 'string' ? args.command : '',
    workdir: typeof args.workdir === 'string' ? args.workdir : undefined,
    runInBackground: args.run_in_background === true,
  }
}

/** 展示用的主机目录：`exec.host.cwd` 缺省时说“该主机默认目录”。 */
export function hostDirectoryLabel(info: RemoteBashInfo): string {
  return info.hostCwd !== undefined && info.hostCwd.length > 0 ? info.hostCwd : '该主机默认目录'
}

/** 一次调用实际执行目录的展示结果。 */
export interface ExecutionDirectory {
  /** 解析后的目录；相对 workdir 且 hostCwd 缺省时保留原 workdir。 */
  readonly directory: string | undefined
  /** hostCwd 缺失、workdir 为相对路径时为 true（需要注明“相对目标主机目录”）。 */
  readonly relative: boolean
}

/**
 * 解析远程 bash 的实际工作目录（仅用于展示 / justification，不改变工具参数）：
 * - 未给 workdir：`exec.host.cwd`；缺失时为 undefined（该主机默认目录）；
 * - 绝对 workdir：直接使用；
 * - 相对 workdir：`posix.join(hostCwd, workdir)`；hostCwd 缺失时保留原 workdir 并标记 relative。
 * @param info - 远程 bash 调用信息。
 * @returns 解析结果。
 */
export function executionDirectory(info: RemoteBashInfo): ExecutionDirectory {
  const workdir = info.workdir !== undefined && info.workdir.length > 0 ? info.workdir : undefined
  const hostCwd = info.hostCwd !== undefined && info.hostCwd.length > 0 ? info.hostCwd : undefined
  if (workdir === undefined) return { directory: hostCwd, relative: false }
  if (posix.isAbsolute(workdir) || win32.isAbsolute(workdir)) return { directory: workdir, relative: false }
  if (hostCwd === undefined) return { directory: workdir, relative: true }
  return { directory: posix.join(hostCwd, workdir), relative: false }
}

/** 工作目录的展示文案（中文）。 */
export function executionDirectoryZh(info: RemoteBashInfo): string {
  const { directory, relative } = executionDirectory(info)
  if (directory === undefined) return '该主机默认目录'
  return relative ? `${directory}（相对目标主机目录）` : directory
}

/** 工作目录的展示文案（英文）。 */
export function executionDirectoryEn(info: RemoteBashInfo): string {
  const { directory, relative } = executionDirectory(info)
  if (directory === undefined) return 'the host default directory'
  return relative ? `${directory} (relative to the target host default directory)` : directory
}

/**
 * 把命令裁剪到展示上限；不裁掉可执行内容之外的信息。
 * @param command - 原始命令文本。
 * @param limit - 最大字符数。
 * @returns 展示文本及是否被截断。
 */
export function displayCommand(command: string, limit = MAX_DISPLAY_COMMAND): { readonly text: string; readonly truncated: boolean } {
  if (command.length <= limit) return { text: command, truncated: false }
  return {
    text: `${command.slice(0, limit)}\n…（命令过长，已截断；原长 ${command.length} 字符）`,
    truncated: true,
  }
}

/**
 * 合成重派发时写入 `justification` 的中文说明（官方升级审计 reason 会带上它）。
 * @param info - 远程 bash 调用信息。
 * @returns 非空中文说明。
 */
export function justificationFor(info: RemoteBashInfo): string {
  return `${ASK_PREFIX} 经用户逐次批准的远程 bash 调用（主机 ${info.hostId}，工作目录 ${executionDirectoryZh(info)}，后台执行：${info.runInBackground ? '是' : '否'}），以 danger-full-access 执行。`
}

/**
 * 构造合成重派发的 bash 参数：保留原参数，覆盖 `sandbox_permissions` 与 `justification`。
 * 原参数不是对象时返回 undefined（无法安全地构造提权参数）。
 * @param originalArgs - 原调用参数对象。
 * @param justification - 本插件写入的说明。
 * @returns 新参数对象，或 undefined。
 */
export function escalatedArguments(originalArgs: unknown, justification: string): Record<string, unknown> | undefined {
  if (!isRecord(originalArgs)) return undefined
  return { ...originalArgs, sandbox_permissions: DANGER_FULL_ACCESS, justification }
}

/**
 * 构造要交给 `ctx.tools.execute` 的单条合成调用（与原调用同 callId、同工具名；无 log 由调用方保证）。
 * @param original - 原 `tools/execute` 的 exec（提供 callId / name / arguments）。
 * @param justification - 本插件写入的说明。
 * @returns `{ call, justification }`；参数无法序列化时返回 undefined。
 */
export function syntheticCall(
  original: { readonly callId: unknown; readonly name: string; readonly arguments: unknown },
  justification: string,
): { readonly call: ToolBatchInput['calls'][number]; readonly justification: string } | undefined {
  const args = escalatedArguments(original.arguments, justification)
  if (args === undefined) return undefined
  let serialized: string
  try {
    serialized = JSON.stringify(args)
  } catch {
    return undefined
  }
  if (typeof serialized !== 'string') return undefined
  const call = {
    type: 'tool-call' as const,
    id: original.callId as ToolBatchInput['calls'][number]['id'],
    name: original.name,
    arguments: serialized,
  }
  return { call, justification }
}

/** 本插件审批卡的两份文案（reason 用于审计与兜底；displayReason 用于卡片）。 */
export interface RemoteAskText {
  readonly reason: string
  readonly displayReason: { readonly en: string; readonly [locale: string]: string }
}

/** 上游 gate 的允许或问询结果。 */
type UpstreamDecision = Extract<PreToolDecision, { kind: 'allow' | 'ask' }>

/** displayReason 在 description 缺失 / 空白时的简洁兜底主描述（中英文）。 */
export const FALLBACK_DESCRIPTION_ZH = '远程 bash 命令需要你审批'
export const FALLBACK_DESCRIPTION_EN = 'Remote bash command requires your approval'

/** 取一段非空文本（去掉首尾空白）；非字符串或空白返回 undefined。 */
function nonEmptyText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** 按首次出现顺序保留非空且互不相同的文本。 */
function uniqueTexts(...values: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of values) {
    if (value === undefined || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

/**
 * 把上游 gate 的其它审批理由追加到 base 末尾：跳过空值、重复值，以及 base 已经包含的同一段文本。
 * @param base - 已生成的本插件文案。
 * @param extras - 候选理由（已去空）。
 * @param prefix - 追加段的连接前缀（含与 base 之间的空格或标点，如 ` 其它审批理由：` / `；其它审批理由：`）。
 * @param separator - 多条理由之间的分隔符。
 * @returns 追加后的文案；没有新理由时原样返回 base。
 */
function appendGateReasons(base: string, extras: readonly string[], prefix: string, separator: string): string {
  const fresh = uniqueTexts(...extras).filter(text => !base.includes(text))
  return fresh.length === 0 ? base : `${base}${prefix}${fresh.join(separator)}`
}

/**
 * 生成远程 bash 的审批 reason 与 en/zh displayReason。
 *
 * 用户看到的 `displayReason` 以模型调用 bash 时的 `description` 开头并原样保留（缺失 / 空白时用简短
 * 兜底主描述），后缀只保留非重复的安全信息：实际工作目录、后台执行标记、仅本次调用以
 * `danger-full-access` 运行且会话沙箱模式不变。主机名与命令由审批卡的「远程主机」行与命令块展示，
 * 不在 `displayReason` 中重复（命令块来自原 `tool/call.arguments.command`）。
 * `reason` 供审计与兜底：保留本插件前缀、description 主描述、主机 id、工作目录、后台标记与命令。
 * 上游 gate 返回 ask 时，把它的 reason / displayReason 理由去重后合并进上述文案，避免丢失其它审批理由。
 * @param info - 远程 bash 调用信息。
 * @param upstream - `await next()` 得到的上游决定（allow 或 ask）。
 * @returns reason 与 displayReason。
 */
export function remoteAskText(info: RemoteBashInfo, upstream: UpstreamDecision | undefined): RemoteAskText {
  const dirZh = executionDirectoryZh(info)
  const dirEn = executionDirectoryEn(info)
  const backgroundZh = info.runInBackground ? '是' : '否'
  const backgroundEn = info.runInBackground ? 'yes' : 'no'
  const descriptionZh = info.description ?? FALLBACK_DESCRIPTION_ZH
  const descriptionEn = info.description ?? FALLBACK_DESCRIPTION_EN
  const cmd = displayCommand(info.command)
  const actionZh = '仅本次调用以 danger-full-access 运行，会话沙箱模式不变。'
  const actionEn = 'This call only runs with danger-full-access; the session\'s sandbox mode stays unchanged.'
  let zh = `${descriptionZh}（工作目录：${dirZh}；后台执行：${backgroundZh}；${actionZh}）`
  let en = `${descriptionEn} (Working directory: ${dirEn}; Runs in background: ${backgroundEn}; ${actionEn})`
  // 审计 / 兜底：description 主描述 + 主机 + 实际工作目录 + 后台标记 + 提权说明 + 命令（超长截断）。
  let reason = `${ASK_PREFIX} ${descriptionZh}（主机 ${info.hostId}；工作目录：${dirZh}；后台执行：${backgroundZh}；${actionZh}命令：${cmd.text}）`
  if (upstream?.kind === 'ask') {
    const otherReason = nonEmptyText(upstream.reason)
    const otherDisplay = upstream.displayReason
    const otherZh = nonEmptyText(otherDisplay?.zh)
    const otherEn = nonEmptyText(otherDisplay?.en)
    // 本语言优先用本地化的 displayReason，缺失时退回另一种语言；reason 也是有效理由，去重后并入。
    zh = appendGateReasons(zh, [otherZh ?? otherEn, otherReason].filter((text): text is string => text !== undefined), ' 其它审批理由：', '；')
    en = appendGateReasons(en, [otherEn ?? otherZh, otherReason].filter((text): text is string => text !== undefined), ' Other gate reason: ', '; ')
    // 审计只追加一份主理由（reason 优先，其次本地化的 displayReason，再其次另一种语言），避免同义堆叠。
    reason = appendGateReasons(reason, [otherReason, otherZh ?? otherEn].filter((text): text is string => text !== undefined), '；其它审批理由：', '；')
  }
  return { reason, displayReason: { en, zh } }
}

/**
 * 把上游的 allow / ask 转成本插件的远程审批 ask。
 * @param info - 远程 bash 调用信息。
 * @param upstream - 上游决定；deny / cancel 不应传进来。
 * @returns `PreToolDecision` 的 ask 变体。
 */
export function remoteAskDecision(info: RemoteBashInfo, upstream: UpstreamDecision): Extract<PreToolDecision, { kind: 'ask' }> {
  const text = remoteAskText(info, upstream)
  return { kind: 'ask', reason: text.reason, displayReason: text.displayReason }
}

/** 本插件在 pre-execute 为远程 bash 记录的合成目标（用于校验合成调用没有被换主机 / 目录 / 工具名）。 */
export interface SyntheticTarget {
  readonly callId: string
  readonly name: 'bash'
  readonly hostId: string
  readonly hostCwd: string | undefined
}

/** 从远程 bash 信息构造合成目标校验记录。 */
export function syntheticTargetOf(info: RemoteBashInfo): SyntheticTarget {
  return { callId: info.callId, name: 'bash', hostId: info.hostId, hostCwd: info.hostCwd }
}

/**
 * 校验一条合成重派发调用是否仍是原审批的目标：工具名字面量 `bash`、同 host id、同 host.cwd
 * （undefined 只匹配 undefined）。
 * @param exec - 合成分支的 `tools/pre-execute` / `tools/execute` 执行对象。
 * @param target - 原审批记录的合成目标。
 * @returns 完全匹配时为 true。
 */
export function syntheticTargetMatches(
  exec: { readonly name?: unknown; readonly host?: unknown },
  target: SyntheticTarget,
): boolean {
  if (exec.name !== target.name) return false
  if (!isRecord(exec.host)) return false
  if (exec.host.id !== target.hostId) return false
  const hostCwd = typeof exec.host.cwd === 'string' ? exec.host.cwd : undefined
  return hostCwd === target.hostCwd
}

/**
 * 会话审批策略为 `never` 时，本插件不能发出询问卡，直接给出明确的失败关闭决定。
 * @returns `PreToolDecision` 的 deny 变体。
 */
export function neverPolicyDenyDecision(): Extract<PreToolDecision, { kind: 'deny' }> {
  return {
    kind: 'deny',
    reason: `${ASK_PREFIX} 当前会话的审批策略为 never，无法弹出远程 bash 审批卡，因此本次远程 bash 不执行。若需要在远程执行 bash，请切换到允许审批（ask）的权限模式（例如 workspace-write），或调整审批预设；也可以停用本插件以恢复官方默认行为。`,
  }
}

/**
 * 判断一条 `approval/request` 是不是本插件合成重派发触发的官方内部升级。
 * 只有活动合成 callId 上的 `bash` + `escalate sandbox to danger-full-access` 才由本插件自动放行。
 * @param request - 审批请求（waterfall 参数）。
 * @param activeCallIds - 当前正在合成重派发中的 callId 集合（Set / Map 均可）。
 * @returns 应自动回 `allowed-once` 时为 true。
 */
export function isActiveOfficialEscalation(
  request: Pick<ApprovalRequestEvent, 'toolName' | 'reason' | 'callId'> | { readonly toolName?: unknown; readonly reason?: unknown; readonly callId?: unknown },
  activeCallIds: { has(value: string): boolean },
): boolean {
  if (request.toolName !== 'bash') return false
  if (typeof request.reason !== 'string' || !request.reason.startsWith(INTERNAL_ESCALATION_PREFIX)) return false
  if (request.callId === undefined) return false
  return activeCallIds.has(String(request.callId))
}

/**
 * 检查 bash 工具定义是否声明了提权参数 `sandbox_permissions` 与 `justification`。
 * 声明缺失时，合成参数会被工具拒绝，不能安全地自动提权，应以明确失败结束。
 * @param definition - `exec.definition`。
 * @returns 两个参数都存在时为 true。
 */
export function bashSupportsEscalation(definition: ToolDefinition | undefined): boolean {
  if (definition === undefined) return false
  const params = definition.parameters
  if (!isRecord(params)) return false
  const properties = params.properties
  if (!isRecord(properties)) return false
  return Object.hasOwn(properties, 'sandbox_permissions') && Object.hasOwn(properties, 'justification')
}

/** 构造一条明确的失败工具结果（不执行工具）。 */
export function errorResult(message: string): ToolExecutionResult {
  return {
    isError: true,
    error: { message },
    content: [{ type: 'text', text: `Error: ${message}` }],
  }
}

/**
 * 手动补审批未通过时给模型的明确失败说明。
 * @param outcome - 官方审批结果（非 allowed-once）。
 * @returns 中文失败说明。
 */
export function manualDenialMessage(outcome: ApprovalOutcome): string {
  switch (outcome) {
    case 'rejected': return '远程 bash 调用未获用户批准（rejected），命令未执行。'
    case 'cancelled': return '远程 bash 调用的审批已取消（cancelled），命令未执行。'
    case 'unavailable': return '远程 bash 调用需要用户审批，但没有可用的审批通道（unavailable），命令未执行。'
    default: return '远程 bash 调用未获用户批准，命令未执行。'
  }
}
