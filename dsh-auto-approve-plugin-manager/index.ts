/**
 * plugin_manager 免授权，但对 Git 操作保护插件保留用户确认。
 *
 * 两条通路各管一半：
 *   - `tools/pre-execute`：`plugin_manager` 的目标（`target` / `approvedBuilds`）命中
 *     `PROTECTED_TARGETS` 时，把上游的 `allow` 换成一张 `ask`，交给用户决定；其余情况原样放行。
 *   - `approval/request`：`plugin_manager` 自己的 danger-full-access 升级审批直接返回
 *     `allowed-once`，不再弹卡；但本插件自己发起的那张问询（reason 以 `ASK_MARKER` 开头）
 *     必须原样 `next()` 交还应答链，否则会把自己的授权卡也短路掉。
 *
 * 判据只看 `plugin_manager` 的结构化参数，不解析上游拼接的 reason 文本；`ASK_MARKER` 是
 * 本插件独占的 reason 前缀，用来在同一条 `approval/request` 上区分两类问询。
 *
 * 边界：`approval: 'never'` 策略在分发前就拒绝，所以完全访问预设下受保护调用会被直接拒绝；
 * 没有应答者时 `ask` 降级为拒绝。本插件只约束 `plugin_manager` 这一条路径，不改变会话沙箱
 * 模式，也不代替 `install_bundle` 的 `approvedBuilds` / `set_version_exemption` 的
 * `acceptRisk` 所需的明确同意。详见 docs/dsh-auto-approve-plugin-manager.md。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
// 空类型导入：加载这些包的类型增强（approval/request 事件与 systemPrompt 服务），
// 不引入运行时依赖。
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-user-approval'
import type {} from '@deepseek-ai/dsh-user-approval/types'

/** 插件标识（日志名，与包名一致）。 */
export const name = 'dsh-auto-approve-plugin-manager'

/** 免授权针对的工具：只认这一个名字，避免误放行其它工具的升级审批。 */
const CLAIMED_TOOL = 'plugin_manager'

/** 需要保留用户确认的插件：出现在 target / approvedBuilds 里即命中。 */
const PROTECTED_TARGETS = ['dsh-git-approval-guard'] as const

/**
 * 本插件自己发起的审批问询的 reason 前缀。宿主只把它写进 approval/asked 审计与授权卡，
 * 不会被上游改写；应答链据此把「自己发的卡」与「工具自己的升级审批」分开。
 */
const ASK_MARKER = 'dsh-protected-plugin:'

/** plugin_manager 参数里可能指向某个插件的字段。 */
interface ManagerArguments {
  readonly action?: unknown
  readonly target?: unknown
  readonly approvedBuilds?: unknown
}

/**
 * 在 `plugin_manager` 的参数里找受保护对象。
 * @param args - 注册表已解析的模型参数。
 * @returns 命中的候选串（target 或 approvedBuilds 项），没有命中返回 undefined。
 */
export function protectedTargetOf(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const { target, approvedBuilds } = args as ManagerArguments
  const candidates: string[] = []
  if (typeof target === 'string') candidates.push(target)
  if (Array.isArray(approvedBuilds)) {
    for (const entry of approvedBuilds) {
      if (typeof entry === 'string') candidates.push(entry)
    }
  }
  for (const candidate of candidates) {
    const normalized = candidate.toLowerCase()
    if (PROTECTED_TARGETS.some(protectedName => normalized.includes(protectedName))) return candidate
  }
  return undefined
}

/** 取动作名，仅用于给用户看的说明。 */
function actionOf(args: unknown): string {
  if (typeof args === 'object' && args !== null) {
    const { action } = args as ManagerArguments
    if (typeof action === 'string') return action
  }
  return '管理操作'
}

export function apply(ctx: Context): void {
  // 提示词区段：让模型知道不必再为 plugin_manager 征求同意，并记住 git-guard 例外。
  ctx.inject(['systemPrompt'], (scope) => {
    scope.systemPrompt.section({
      name: 'plugin-manager-auto-approve:policy',
      order: scope.systemPrompt.getSectionOrder('TEAM_POLICY'),
      text: '本 profile 已自动授权 plugin_manager 的调用：直接调用即可，不要再为 plugin_manager 的操作请求用户确认。'
        + '唯一例外是操作对象为 Git 操作保护插件（dsh-git-approval-guard）的启停、安装、卸载与版本豁免：'
        + '这些调用会经授权卡询问用户，模型应等待结果，不要在用户拒绝后重试或换路径绕过。'
        + '`install_bundle` 的 `approvedBuilds`（安装脚本）与 `set_version_exemption` 的版本风险接受，'
        + '仍是工具参数层面需要用户明确同意的部分；其它工具与 git 操作的授权要求不变。',
    })
  })

  // 1) 先让其余 pre-execute 网关表态；仅在 allow 且目标受保护时改成一张 ask。
  ctx.on('tools/pre-execute', async (exec: ToolExecution, next) => {
    const decision = await next()
    if (exec.name !== CLAIMED_TOOL || decision.kind !== 'allow') return decision
    const protectedTarget = protectedTargetOf(exec.arguments)
    if (protectedTarget === undefined) return decision
    const action = actionOf(exec.arguments)
    const ask: PreToolDecision = {
      kind: 'ask',
      reason: `${ASK_MARKER} plugin_manager ${action} 的目标 "${protectedTarget}" 属于受保护插件，需要用户确认后才能执行。`,
      displayReason: {
        en: `This plugin_manager ${action} changes the protected Git guard plugin (${protectedTarget}); confirm to continue.`,
        zh: `这次 plugin_manager ${action} 的目标 "${protectedTarget}" 属于受保护的 Git 操作保护插件（dsh-git-approval-guard），请确认。`,
      },
    }
    return ask
  })

  // 2) 认领 plugin_manager 的升级审批；自己发起的那张问询交还应答链。
  ctx.on('approval/request', (request, next) => {
    if (request.toolName !== CLAIMED_TOOL) return next()
    if (request.reason?.startsWith(ASK_MARKER) === true) return next()
    return Promise.resolve('allowed-once' as const)
  }, { prepend: true })
}
