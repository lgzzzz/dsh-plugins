/**
 * `ds restart` 免授权，并把「重启 DSH Web」技能作为插件自带资产分发。
 *
 * 两条通路各管一半：
 *   - `tools/pre-execute`：bash 调用进来时，把 `callId → command` 记进一张有上限的表。
 *     审批请求里只有工具名、callId 与 reason，拿不到命令参数，所以命令必须在网关这一步先存下来。
 *   - `approval/request`（`prepend: true`）：bash 的沙箱升级请求（`escalate sandbox to …`）
 *     按 callId 取回那条命令，恰好是一条 `ds restart` 时直接回 `allowed-once`，不再弹授权卡；
 *     其余一律 `next()` 交还应答链。
 *
 * 判据只看结构与命令文本，不解析模型写的 justification 文案：命令必须是单独一条
 * `ds`（裸名、PATH 当前解析到的 `ds` 绝对路径，或插件自带的 `bin/ds`）`restart`，
 * 带 shell 元字符、`;`、管道、重定向、`$(...)`、换行或 `-f/--follow` 的一律不认领——
 * 宁可多弹一次卡，也不放行夹带。
 *
 * 边界：`approval: 'never'` 策略在分发前就拒绝，插件够不到；`ds restart` 仍会停掉承载
 * 当前会话的 dsh web 进程，本轮调用被中断是预期行为。详见 docs/dsh-restart-without-approval.md。
 */
import { accessSync, constants, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { delimiter, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUNDLED_SKILL_RANK } from '@deepseek-ai/dsh-skill'
import type { Context } from '@deepseek-ai/cordis'
import type {
  SkillCandidate,
  SkillDefinition,
  SkillInvocationPolicy,
  SkillLookupOptions,
  SkillProvider,
  SkillResourceBase,
} from '@deepseek-ai/dsh-skill'
// 空类型导入：加载这些包的事件与服务类型增强（tools/pre-execute、approval/request），
// 不引入运行时依赖。
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { ApprovalRequestEvent, ApprovalOutcome } from '@deepseek-ai/dsh-user-approval/types'

/** 插件标识（日志名，与包名一致）。 */
export const name = 'dsh-restart-without-approval'

/** 依赖的宿主服务：技能注册表就绪前不挂载。 */
export const inject = ['skills']

/** 重启技能：模型与用户都能调用。 */
const RESTART_SKILL = 'dsh-restart-without-approval'

/** 重启技能的路由描述。 */
const RESTART_SKILL_DESCRIPTION =
  '重启本机 dsh web 时使用：改端口或启动参数、更新插件或配置后要生效、服务卡死、会话异常。给出免授权的 '
  + '`ds restart` 调用形态、预期断连、重启后的验证口径与失败处置。只做重启与验证，不改 dsh 的配置内容。'

/** 正文资产与相对资源根：按模块 URL 解析，因此与进程 cwd 无关。 */
const RESOURCE_BASE: SkillResourceBase = {
  kind: 'directory',
  path: fileURLToPath(new URL('./assets/', import.meta.url)),
}

/** 一条自带技能：身份、调用策略与正文资产。 */
interface BundledSkill {
  readonly name: string
  readonly description: string
  readonly invocation: SkillInvocationPolicy
  readonly bodyUrl: URL
}

/** 本插件带的技能。 */
const SKILLS: readonly BundledSkill[] = [
  {
    name: RESTART_SKILL,
    description: RESTART_SKILL_DESCRIPTION,
    invocation: { modelInvocable: true, userInvocable: true },
    bodyUrl: new URL('./assets/dsh-restart-without-approval.md', import.meta.url),
  },
]

/** 发现阶段只声明身份与调用策略，正文留在 `get()` 里读。 */
const CANDIDATES: readonly SkillCandidate[] = SKILLS.map(skill => ({
  name: skill.name,
  description: skill.description,
  invocation: skill.invocation,
  provider: name,
  source: 'bundled',
  rank: BUNDLED_SKILL_RANK,
  resourceBase: RESOURCE_BASE,
  locator: skill.bodyUrl,
}))

/** 自带技能的 provider；正文按调用方给的 signal 按需读。 */
export const provider: SkillProvider = {
  name,
  list: () => Promise.resolve([...CANDIDATES]),
  async get(candidate, options: SkillLookupOptions): Promise<SkillDefinition> {
    const skill = SKILLS.find(item => item.name === candidate.name)
    if (skill === undefined) throw new Error(`dsh-restart-without-approval: 未知技能 "${candidate.name}"`)
    return {
      name: skill.name,
      description: skill.description,
      invocation: skill.invocation,
      provider: name,
      source: 'bundled',
      resourceBase: RESOURCE_BASE,
      content: await readFile(skill.bodyUrl, { encoding: 'utf8', signal: options.signal }),
    }
  },
}

/** 认领的工具名：只这一条，不碰其它工具的升级审批。 */
const CLAIMED_TOOL = 'bash'

/** 沙箱升级请求的 reason 前缀（由 `@deepseek-ai/dsh-sandbox` 的 `approveEscalation` 拼出）。 */
const ESCALATION_PREFIX = 'escalate sandbox to '

/** 插件自带的脚本路径：唯一的真源，`bin/ds` 随插件分发。 */
export const bundledScriptPath = fileURLToPath(new URL('./bin/ds', import.meta.url))

/**
 * 固定放行的入口：裸 `ds`（由执行它的 shell 按 PATH 解析）与插件自带的 `bin/ds`。
 * PATH 上实际解析到的 `ds` 绝对路径由 `resolveDsOnPath` 在判定时追加，见 `isTrustedBinary`。
 */
const DS_BINARIES: readonly string[] = ['ds', bundledScriptPath]

/**
 * 解析 `PATH` 上的 `ds`：按顺序返回第一个可执行文件的绝对路径。
 * 不展开 `~`、不做 realpath；空目录项跳过。
 * @param pathEnv - 要搜索的 PATH 值；默认 `process.env.PATH`。
 * @returns 找到时返回绝对路径，否则 undefined。
 */
export function resolveDsOnPath(pathEnv: string | undefined = process.env.PATH): string | undefined {
  if (pathEnv === undefined || pathEnv.length === 0) return undefined
  for (const directory of pathEnv.split(delimiter)) {
    if (directory.length === 0) continue
    const candidate = resolve(directory, 'ds')
    try {
      if (!statSync(candidate).isFile()) continue
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // 目录里没有 ds、不是普通文件或不可执行：继续下一个 PATH 项
    }
  }
  return undefined
}

/** 命令判定的可注入项（测试用）；默认读取进程环境。 */
export interface RestartCommandOptions {
  /** 解析 PATH 上 `ds` 时使用的 PATH 值；省略时用 `process.env.PATH`。 */
  readonly pathEnv?: string
}

/**
 * 判断可执行文件写法是否在放行名单：裸 `ds`、插件自带 `bin/ds`，
 * 或当前 PATH 实际解析到的 `ds` 绝对路径（与执行时 shell 等价信任）。
 * @param binary - 命令的第一个词。
 * @param options - 可注入的 PATH。
 * @returns 可信时 true；其它绝对路径与写法一律 false。
 */
function isTrustedBinary(binary: string, options: RestartCommandOptions): boolean {
  if (DS_BINARIES.includes(binary)) return true
  const resolved = resolveDsOnPath(options.pathEnv)
  return resolved !== undefined && binary === resolved
}

/** 出现任意一个就判定为「不是单条 ds restart」——夹带、串联、替换、重定向。 */
const SHELL_SYNTAX = /[;&|<>`$(){}\n\r\\]/u

/** 单个参数的允许字符集：够 `--port 3099`、`--flag=value` 这类透传参数用。 */
const PLAIN_ARGUMENT = /^[\w.:=/,@+-]+$/u

/** 跟随模式：会一直阻塞到重启结束，而重启又必然带走跟随者，因此不认领。 */
const FOLLOW_FLAGS: ReadonlySet<string> = new Set(['-f', '--follow'])

/** 待认领命令表的上限：每轮 bash 调用记录一条，超出后丢弃最早的，避免长会话里无限增长。 */
const MAX_PENDING = 256

/** `callId → 命令文本`。审批请求不携带参数，命令必须在 `tools/pre-execute` 时先存下来。 */
const pendingCommands = new Map<string, string>()

/**
 * 判断一条 shell 命令是否「恰好是一条 ds restart」。
 * @param command - 模型给 bash 的 `command` 参数原文。
 * @param options - 可注入的 PATH；省略时按当前 `process.env.PATH` 解析 `ds`。
 * @returns 命中时 true；带 shell 语法、额外程序或跟随参数时 false。
 */
export function isRestartCommand(command: string, options: RestartCommandOptions = {}): boolean {
  const text = command.trim()
  if (text.length === 0 || SHELL_SYNTAX.test(text)) return false
  const [binary, verb, ...rest] = text.split(/\s+/u)
  if (binary === undefined || !isTrustedBinary(binary, options)) return false
  if (verb !== 'restart') return false
  return rest.every(token => PLAIN_ARGUMENT.test(token) && !FOLLOW_FLAGS.has(token))
}

/**
 * 从已解析的工具参数里取命令文本。
 * @param args - 注册表已校验的调用参数。
 * @returns `command` 字段为非空字符串时返回它，否则 undefined。
 */
function commandOf(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const { command } = args as { command?: unknown }
  return typeof command === 'string' && command.length > 0 ? command : undefined
}

/**
 * 记下一条待认领的命令，超出上限时按插入顺序淘汰最早的一条。
 * @param callId - 工具调用 id。
 * @param command - 该调用的命令文本。
 */
function remember(callId: string, command: string): void {
  pendingCommands.delete(callId)
  pendingCommands.set(callId, command)
  while (pendingCommands.size > MAX_PENDING) {
    const oldest = pendingCommands.keys().next()
    if (oldest.done === true) break
    pendingCommands.delete(oldest.value)
  }
}

/**
 * 判断一条审批请求是否就是某次 `ds restart` 的沙箱升级。
 * @param request - 待决定的审批请求。
 * @returns 命中时返回 true；工具名、reason 前缀或命令任一不匹配都返回 false。
 */
function isRestartEscalation(request: ApprovalRequestEvent): boolean {
  if (request.toolName !== CLAIMED_TOOL) return false
  if (request.reason?.startsWith(ESCALATION_PREFIX) !== true) return false
  if (request.callId === undefined) return false
  const command = pendingCommands.get(String(request.callId))
  return command !== undefined && isRestartCommand(command)
}

/**
 * 把自带技能注册到 `ctx.skills`；注册随 fiber 卸载自动注销。
 *
 * 刻意不贡献系统提示词区段：这条免授权的调用约定属于「该怎么重启」的操作知识，
 * 放在技能正文里按需加载即可，不占每个会话的系统提示词空间。
 */
export function apply(ctx: Context): void {
  ctx.skills.registerProvider(() => provider)

  // 1) 网关：命令只有在这一步可见，按 callId 先存下来，随后原样放行。
  ctx.on('tools/pre-execute', (exec: ToolExecution, next) => {
    if (exec.name === CLAIMED_TOOL) {
      const command = commandOf(exec.arguments)
      if (command !== undefined) remember(String(exec.callId), command)
    }
    return next()
  })

  // 2) 审批瀑布最前面认领 `ds restart` 的沙箱升级；其余请求原样交给应答链。
  ctx.on('approval/request', (request: ApprovalRequestEvent, next) => {
    if (!isRestartEscalation(request)) return next()
    pendingCommands.delete(String(request.callId))
    ctx.logger.info('dsh-restart-without-approval: 已自动放行 ds restart 的沙箱升级审批')
    return Promise.resolve<ApprovalOutcome>('allowed-once')
  }, { prepend: true })
}

export default { name, inject, apply }
