/**
 * 让本机工作区的顶层会话可以列出并切换到远程执行主机，并为远程 bash 提供逐次审批与自动提权。
 *
 * 授权（保留原行为）：只在会话的 allowed hosts 恰好是 `[{kind: 'local'}]` 时，同步补写为
 * `[{kind: 'local'}, ...config.hosts]`；不改当前执行主机，不覆盖远程工作区、
 * 子代理 / 派生会话、seeded fork、用户或其它插件已写入的列表。写入失败只记告警，
 * 不阻断会话创建。
 *
 * 远程 bash（host !== undefined）：门禁适用于任何会话（远程工作区、子代理、seeded fork、
 * 其它方式获得远程主机的会话）中绑定到远程执行主机的官方 `bash` 调用；每次调用先由本插件的
 * `tools/pre-execute` ask 经官方
 * `approval/request` 卡片请用户逐次审批（reason 前缀 `dsh-exec-host-access:`，绝不用官方
 * `escalate sandbox to ` 前缀，因此不会被 dsh-restart-without-approval 等自动审批认领）。
 * 会话审批策略为 `never` 时，pre-execute 在调用 `approval.request` 前临时把会话策略租成 `ask`、
 * 返回后恢复 `never`（按会话引用计数），让本插件的 gate 仍能弹出审批卡；不改长期策略。
 * 用户允许后，`tools/execute` 对根调用用 `ctx.tools.execute` 无 log 合成重派发，参数注入
 * `sandbox_permissions: 'danger-full-access'` 与本插件的 justification；合成调用内部的官方
 * 沙箱升级审批只对该 callId 自动回 `allowed-once`（用户已经批准过外层）；若会话策略为 `never`
 * 且当前沙箱模式不是 `danger-full-access`，合成批次期间同样临时租用 `ask`。PTC 嵌套调用不重派发，
 * 改为临时给父执行令牌注册 `danger-full-access` 并在 finally 恢复。不改会话沙箱模式、不持久授权；
 * 本地 bash、非 bash、主机切换与 sudo_bash 均不改。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
// 仅类型：`ctx.execHostPolicy` 服务契约与 AllowedHost 来自 dsh-exec-host-policy。
import type { AllowedHost } from '@deepseek-ai/dsh-exec-host-policy'
// 仅类型：`ctx.tools`、tools/pre-execute、tools/execute 与工具决定 / 结果类型。
import type {
  PreToolDecision,
  ToolDispatchExecution,
  ToolExecution,
  ToolExecutionResult,
} from '@deepseek-ai/dsh-tools'
// 仅类型：`ctx.approval` 服务与 approval/request 事件 / ApprovalOutcome。
import type {} from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome, ApprovalRequestEvent } from '@deepseek-ai/dsh-user-approval/types'
// 仅类型：`ctx.sandboxPolicy` 服务契约与沙箱模式类型。
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import type { SandboxMode } from '@deepseek-ai/dsh-sandbox'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { grantIfLocalOnly, targetHosts } from './src/access.ts'
import { resolveConfig } from './src/config.ts'
import {
  ASK_PREFIX,
  DANGER_FULL_ACCESS,
  bashSupportsEscalation,
  errorResult,
  isActiveOfficialEscalation,
  justificationFor,
  manualDenialMessage,
  remoteAskDecision,
  remoteAskText,
  remoteBashOf,
  syntheticCall,
  syntheticTargetMatches,
  syntheticTargetOf,
  type RemoteBashInfo,
  type SyntheticTarget,
} from './src/remote-command.ts'

export { Config } from './src/config.ts'

/** 插件 id：patch 行、日志前缀都用它。 */
export const name = 'dsh-exec-host-access'

/** 需要官方执行主机策略服务提供 allowed hosts 与本地主机别名。 */
export const inject = ['execHostPolicy']

/** 等待本插件审批的 callId 记录上限（拒绝后 wrapper 不会运行，靠 FIFO 防止无限增长）。 */
const MAX_GATE_RECORDS = 256

/** 临时把会话审批策略租成 `ask` 的按会话状态；`tainted` 表示租约期间发生外部权限/策略变更，释放时不能覆盖。 */
interface ApprovalAskLease {
  count: number
  tainted: boolean
  /** 租约前最近一次外部 approval/policy 的 source（如子会话委派的 `delegation`）。 */
  source: 'delegation' | undefined
}

/**
 * 记一条告警；日志服务本身抛错也不能让会话创建或插件装配失败。
 * @param ctx - 宿主 Context。
 * @param message - 中文说明。
 * @param error - 捕获到的异常。
 */
function warn(ctx: Context, message: string, error: unknown): void {
  const detail = error instanceof Error ? error.message : String(error)
  try {
    ctx.logger.warn(`[${name}] ${message}：${detail}`)
  } catch {
    // 记日志失败不向上抛：调用方位于会话创建与插件装配路径上。
  }
}

/**
 * 在 PTC 嵌套调用执行期间，把父执行令牌临时提升为 danger-full-access，结束后恢复。
 * 只影响该父执行令牌派生的嵌套工具调用；不改会话沙箱模式。
 * @param sandboxPolicy - 官方沙箱策略服务。
 * @param parentToken - `exec.parent.token`（外层执行的令牌）。
 * @param agent - 调用所属 Agent（可缺省）。
 * @param next - 继续执行当前嵌套调用。
 * @returns 嵌套调用的结果。
 */
async function runNestedWithParentOverride(
  sandboxPolicy: SandboxPolicyService,
  parentToken: symbol,
  agent: ToolDispatchExecution['agent'],
  next: () => Promise<ToolExecutionResult>,
): Promise<ToolExecutionResult> {
  const session = agent?.session
  const baseMode = (session === undefined ? sandboxPolicy.resolve({}) : sandboxPolicy.resolve({ session })).mode
  const parentMode = (session === undefined
    ? sandboxPolicy.resolve({ parent: parentToken })
    : sandboxPolicy.resolve({ session, parent: parentToken })).mode
  const previousParentMode: SandboxMode | undefined = parentMode !== baseMode ? parentMode : undefined
  const dispose = sandboxPolicy.registerExecutionMode(parentToken, DANGER_FULL_ACCESS)
  try {
    return await next()
  } finally {
    dispose()
    if (previousParentMode !== undefined) sandboxPolicy.registerExecutionMode(parentToken, previousParentMode)
  }
}

/**
 * 读当前会话的生效审批策略；approval 服务缺席或读取抛错时按 `ask` 处理（由 pipeline 自行失败关闭）。
 * @param scope - tools 子上下文（用 `get` 读可选 approval 服务）。
 * @param session - 调用所属会话；缺省时只看部署默认策略。
 * @returns 策略是否为 `never`。
 */
function approvalPolicyIsNever(scope: Context, session: Agent['session'] | undefined): boolean {
  try {
    const approval = scope.get('approval')
    if (approval === undefined || approval === null) return false
    const override = session !== undefined && typeof approval.overrideOf === 'function'
      ? approval.overrideOf(session)
      : undefined
    const policy = override ?? approval.config?.policy ?? 'ask'
    return policy === 'never'
  } catch {
    return false
  }
}

/**
 * 装配插件：校验配置，为已在运行的会话补写允许列表；并通过 tools 服务注册远程 bash 审批钩子。
 * @param ctx - 宿主 Context，已注入 `execHostPolicy`。
 * @param config - `cordis.patch.yml` 里这一行的 config；省略时使用默认主机。
 * @throws 配置不合法（重复 / 与本地别名冲突的主机 id、非绝对 cwd）时，不注册监听。
 */
export function apply(ctx: Context, config: unknown): void {
  const { hosts } = resolveConfig(config, ctx.execHostPolicy.localAlias)
  const targets: readonly AllowedHost[] = targetHosts(hosts)
  if (targets.length <= 1) {
    ctx.logger.info(`[${name}] config.hosts 为空，不授予远程执行主机`)
  } else {
    ctx.logger.info(`[${name}] 远程执行主机：${hosts.map(host => `${host.id}（${host.cwd}）`).join('、')}`)

    const grant = (agent: Agent): undefined => {
      const result = grantIfLocalOnly(ctx.execHostPolicy, agent, targets)
      if (result.status === 'failed') {
        warn(ctx, `无法为会话 ${result.sessionId || '(未知)'} 写入执行主机访问列表`, result.error)
      }
      return undefined
    }

    // agent/created 是 serial 且被 await 的：本监听器不抛错，写入异常只记告警，不阻断会话创建。
    ctx.on('agent/created', ({ agent }) => grant(agent))

    // 装配前已在运行的会话不会再有 agent/created 事件，这里补一次。
    try {
      for (const agent of ctx.get('agents')?.list() ?? []) grant(agent)
    } catch (error: unknown) {
      warn(ctx, '无法枚举已有会话以补写执行主机访问列表', error)
    }
  }

  /** 按会话跟踪临时 ask 租约（引用计数）；最后一个释放时归还 never（若未被外部修改）。 */
  const askLeases = new WeakMap<Agent['session'], ApprovalAskLease>()
  /** 正在由本插件写 approval/policy 的会话：同步派发的 session/event 据此排除自身写入。 */
  const writingLeasePolicy = new Set<Agent['session']>()
  /** 最近一次外部 approval/policy 的 source（如委派写入的 delegation）；归还 never 时保留。 */
  const lastPolicySource = new WeakMap<Agent['session'], 'delegation'>()

  /** 写一条本插件自己的 approval/policy 事件，并在同步 session/event 派发期间排除自己。 */
  const appendLeasePolicy = (
    session: Agent['session'],
    data: { policy: 'ask' | 'never'; source?: 'delegation' },
  ): void => {
    writingLeasePolicy.add(session)
    try {
      session.append('approval/policy', data)
    } finally {
      writingLeasePolicy.delete(session)
    }
  }

  // 跟踪外部 approval/policy / permission/preset / sandbox/mode：租约活跃时标记 tainted（外部切换了权限，
  // 释放时不能覆盖）；同时记住最近一次 approval/policy 的 source，恢复 never 时带回。
  ctx.on('session/event', (session: Agent['session'], event: SessionEvent) => {
    if (writingLeasePolicy.has(session)) return
    if (event.type === 'approval/policy') {
      const source = event.data.source
      if (source === undefined) lastPolicySource.delete(session)
      else lastPolicySource.set(session, source)
      const lease = askLeases.get(session)
      if (lease !== undefined) lease.tainted = true
      return
    }
    // `permission/preset` 由 dsh-permission-presets 扩充 SessionEventMap；本插件不依赖该包，按字符串比较。
    const eventType: string = event.type
    if (eventType === 'permission/preset' || eventType === 'sandbox/mode') {
      const lease = askLeases.get(session)
      if (lease !== undefined) lease.tainted = true
    }
  })

  /** 构造一个幂等释放函数；仅当计数归零且租约未被外部修改时才把策略写回 never。 */
  const makeRelease = (session: Agent['session'], state: ApprovalAskLease): (() => void) => {
    let released = false
    return (): void => {
      if (released) return
      released = true
      const current = askLeases.get(session)
      if (current !== state) return
      state.count -= 1
      if (state.count > 0) return
      askLeases.delete(session)
      if (state.tainted) {
        warn(ctx, '租约期间会话权限被外部修改，释放租约时不写回 never（保留外部策略）', 'external change')
        return
      }
      try {
        appendLeasePolicy(session, state.source === undefined
          ? { policy: 'never' }
          : { policy: 'never', source: state.source })
      } catch (error: unknown) {
        warn(ctx, '恢复会话审批策略为 never 失败', error)
      }
    }
  }

  /**
   * 申请一个临时 `ask` 租约：首个租约写入 `approval/policy: ask`，后续只计数；
   * 返回幂等释放函数，最后一个释放时写回 `approval/policy: never`（保留原 source，除非租约期间被外部修改）。
   * 首个写入失败时抛错且不记租约（调用方失败关闭）；恢复写入失败只告警。
   */
  const leaseAskPolicy = (session: Agent['session']): (() => void) => {
    const existing = askLeases.get(session)
    if (existing !== undefined) {
      existing.count += 1
      return makeRelease(session, existing)
    }
    try {
      appendLeasePolicy(session, { policy: 'ask' })
    } catch (error: unknown) {
      warn(ctx, '临时把会话审批策略切换为 ask 失败', error)
      throw error
    }
    const state: ApprovalAskLease = { count: 1, tainted: false, source: lastPolicySource.get(session) }
    askLeases.set(session, state)
    return makeRelease(session, state)
  }

  // tools 服务就绪后注册远程 bash 钩子；子 fiber 随本插件卸载自动清理。
  ctx.inject(['tools'], (scope) => {
    /** 正在合成重派发中的 callId → 原审批的合成目标（校验工具名 / 主机 id / host.cwd）。 */
    const activeSynthetic = new Map<string, SyntheticTarget>()
    /** 合成批次为内部升级租用的 ask 租约释放器（按 callId）；自动放行后立即释放，finally 兜底。 */
    const syntheticAskReleases = new Map<string, () => void>()
    /** 本插件 pre-execute 已发出 ask 的 callId → 主机 id；wrapper 消费它以确认外层 gate 已获批。 */
    const gateAsked = new Map<string, string>()

    /** 判断当前是否按 `never` 路径处理：租约期间或会话有效策略为 `never`（需有 session）。 */
    const policyNeverFor = (session: Agent['session'] | undefined): boolean => {
      if (session === undefined) return false
      if (askLeases.has(session)) return true
      return approvalPolicyIsNever(scope, session)
    }

    /**
     * 在 `never` 策略下调用官方审批：临时租用 `ask` 让 ApprovalService 真正派发审批卡，
     * 结束后恢复 `never`。`approval` 服务缺席按异常抛出，由调用方失败关闭。
     */
    const requestApprovalInNeverPolicy = async (
      agent: Agent,
      request: Omit<ApprovalRequestEvent, 'agent'>,
    ): Promise<ApprovalOutcome> => {
      const approval = scope.get('approval')
      if (approval === undefined || approval === null) throw new Error('当前没有可用的审批服务')
      const release = leaseAskPolicy(agent.session)
      try {
        return await approval.request({ agent, ...request })
      } finally {
        release()
      }
    }

    const rememberGate = (info: RemoteBashInfo): void => {
      gateAsked.delete(info.callId)
      gateAsked.set(info.callId, info.hostId)
      while (gateAsked.size > MAX_GATE_RECORDS) {
        const oldest = gateAsked.keys().next()
        if (oldest.done === true) break
        gateAsked.delete(oldest.value)
      }
    }

    const takeGate = (info: RemoteBashInfo): boolean => {
      const hostId = gateAsked.get(info.callId)
      if (hostId === undefined) return false
      gateAsked.delete(info.callId)
      return hostId === info.hostId
    }

    /**
     * wrapper 发现外层 gate 没有记录（被其它 prepend 监听器短路）时，手动补一次本插件审批；
     * 非 `allowed-once` 一律失败关闭，不执行命令。
     */
    const manualApproval = async (exec: ToolDispatchExecution, info: RemoteBashInfo): Promise<ToolExecutionResult | undefined> => {
      const approval = scope.get('approval')
      if (approval === undefined || exec.agent === undefined) {
        return errorResult('远程 bash 调用需要用户审批，但当前没有可用的审批服务或调用没有所属 Agent；命令未执行。')
      }
      const text = remoteAskText(info, undefined)
      const request = {
        toolName: 'bash',
        callId: exec.callId,
        reason: text.reason,
        displayReason: text.displayReason,
        signal: exec.signal,
      }
      let outcome: ApprovalOutcome
      try {
        outcome = policyNeverFor(exec.agent.session)
          ? await requestApprovalInNeverPolicy(exec.agent, request)
          : await approval.request({ agent: exec.agent, ...request })
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error)
        return errorResult(`远程 bash 调用的审批请求失败：${detail}；命令未执行。`)
      }
      if (outcome === 'allowed-once') return undefined
      return errorResult(manualDenialMessage(outcome))
    }

    // 1) pre-execute：prepend 先于其它 gate。合成重派发的活动 callId 直接 allow（跳过重复策略 / 审批）；
    //    普通远程 bash 先 await next()：deny / cancel 原样返回，allow / ask 都换成本插件自己的 ask。
    scope.on('tools/pre-execute', async (exec: ToolExecution, next: () => Promise<PreToolDecision>): Promise<PreToolDecision> => {
      const callId = String(exec.callId)
      const expectedTarget = activeSynthetic.get(callId)
      if (expectedTarget !== undefined) {
        if (syntheticTargetMatches(exec, expectedTarget)) return { kind: 'allow' }
        return { kind: 'deny', reason: `${ASK_PREFIX} 合成远程 bash 调用的目标（工具名 / 主机 / 目录）与原审批不一致，已拒绝执行。` }
      }
      const info = remoteBashOf(exec)
      if (info === undefined) return await next()
      const upstream = await next()
      if (upstream.kind === 'deny' || upstream.kind === 'cancel') return upstream
      // 会话审批策略为 never（包括 danger-full-access 预设）时，临时租用 ask 弹出本插件的审批卡；
      // 获批记 gate 并直接 allow，由 wrapper 继续合成提权执行；非 allowed-once 失败关闭。
      if (policyNeverFor(exec.agent?.session)) {
        const agent = exec.agent
        if (agent === undefined || agent.session === undefined) {
          return { kind: 'deny', reason: `${ASK_PREFIX} 当前会话的审批策略为 never，且调用没有所属 Agent，无法弹出远程 bash 审批卡；命令未执行。` }
        }
        const text = remoteAskText(info, upstream)
        let outcome: ApprovalOutcome
        try {
          outcome = await requestApprovalInNeverPolicy(agent, {
            toolName: 'bash',
            callId: exec.callId,
            reason: text.reason,
            displayReason: text.displayReason,
            signal: exec.signal,
          })
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error)
          return { kind: 'deny', reason: `${ASK_PREFIX} 远程 bash 调用的审批请求失败：${detail}；命令未执行。` }
        }
        if (outcome === 'allowed-once') {
          rememberGate(info)
          return { kind: 'allow' }
        }
        if (outcome === 'cancelled') return { kind: 'cancel' }
        return { kind: 'deny', reason: `${ASK_PREFIX} ${manualDenialMessage(outcome)}` }
      }
      rememberGate(info)
      return remoteAskDecision(info, upstream)
    }, { prepend: true })

    // 2) approval/request：必须 prepend，才能排在官方 Web 审批转发（普通优先级）之前。
    //    只自动放行正在合成重派发 callId 上的官方 danger-full-access 升级（外层本插件 gate 已获批）；
    //    本插件自己的 gate ask、本地 ds restart、plugin_manager 及其它请求全部交还 next()。
    scope.on('approval/request', (request: ApprovalRequestEvent, next: () => Promise<ApprovalOutcome>): Promise<ApprovalOutcome> => {
      if (isActiveOfficialEscalation(request, activeSynthetic)) {
        const callId = request.callId === undefined ? undefined : String(request.callId)
        if (callId !== undefined) {
          const release = syntheticAskReleases.get(callId)
          if (release !== undefined) {
            syntheticAskReleases.delete(callId)
            // 自动放行后立刻归还策略，后续命令执行期间会话已回到 never；finally 仍幂等兜底。
            release()
          }
        }
        return Promise.resolve<ApprovalOutcome>('allowed-once')
      }
      // 本插件 gate ask 未被批准（拒绝 / 取消 / 无应答者）时清掉预记录，避免陈旧记录被同 callId 的后续调用复用。
      if (request.toolName === 'bash' && typeof request.reason === 'string' && request.reason.startsWith(ASK_PREFIX)) {
        return next().then((outcome) => {
          if (outcome !== 'allowed-once' && request.callId !== undefined) gateAsked.delete(String(request.callId))
          return outcome
        })
      }
      return next()
    }, { prepend: true })

    // 3) execute wrapper：只处理远程 bash。根调用合成重派发；PTC 嵌套临时覆盖 parent.token 的沙箱模式。
    scope.on('tools/execute', async (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> => {
      const callId = String(exec.callId)
      const expectedTarget = activeSynthetic.get(callId)
      if (expectedTarget !== undefined) {
        if (syntheticTargetMatches(exec, expectedTarget)) return await next()
        return errorResult(`${ASK_PREFIX} 合成远程 bash 调用的目标（工具名 / 主机 / 目录）与原审批不一致，未执行。`)
      }
      const info = remoteBashOf(exec)
      if (info === undefined) return await next()

      const gateRecorded = takeGate(info)
      const sandboxPolicy = scope.get('sandboxPolicy')
      if (sandboxPolicy !== undefined && !bashSupportsEscalation(exec.definition)) {
        return errorResult('当前 bash 工具不支持 sandbox 提权参数（sandbox_permissions / justification 缺失），无法在用户批准后以 danger-full-access 运行远程命令；命令未执行。')
      }
      if (!gateRecorded) {
        const manual = await manualApproval(exec, info)
        if (manual !== undefined) return manual
      }
      if (sandboxPolicy === undefined) return await next()

      if (exec.parent !== undefined) {
        return await runNestedWithParentOverride(sandboxPolicy, exec.parent.token, exec.agent, next)
      }

      const justification = justificationFor(info)
      const synthetic = syntheticCall(exec, justification)
      if (synthetic === undefined) {
        return errorResult('无法为远程 bash 构造提权参数（原参数不是对象或无法序列化）；命令未执行。')
      }
      activeSynthetic.set(callId, syntheticTargetOf(info))
      let releaseAskLease: (() => void) | undefined
      try {
        const session = exec.agent?.session
        // never 会话且沙箱模式不是 danger-full-access 时，合成调用的内部升级审批需要在 ask 策略下
        // 才能进入本插件的 approval/request 自动放行分支；批次期间临时租用 ask，finally 恢复。
        if (session !== undefined && policyNeverFor(session)
          && sandboxPolicy.resolve({ session }).mode !== DANGER_FULL_ACCESS) {
          try {
            releaseAskLease = leaseAskPolicy(session)
            syntheticAskReleases.set(callId, releaseAskLease)
          } catch (error: unknown) {
            const detail = error instanceof Error ? error.message : String(error)
            return errorResult(`无法临时切换会话审批策略以执行远程 bash 提权：${detail}；命令未执行。`)
          }
        }
        // 无 log：合成调用不写会话 tool/call、tool/result；审批卡用原 callId 关联原 bash 调用。
        const batch = await scope.tools.execute({
          calls: [synthetic.call],
          signal: exec.signal,
          ...(exec.agent !== undefined ? { agent: exec.agent } : {}),
          ...(exec.toolStep !== undefined ? { toolStep: exec.toolStep } : {}),
        })
        const settled = batch.results.find(item => String(item.callId) === callId)
        if (settled === undefined) {
          return errorResult('合成的远程 bash 调用没有返回对应 callId 的结果，未确认执行。')
        }
        const result = settled.result
        if (batch.additionalContexts.length > 0 && (result.additionalContexts?.length ?? 0) === 0) {
          return { ...result, additionalContexts: [...batch.additionalContexts] }
        }
        return result
      } finally {
        activeSynthetic.delete(callId)
        syntheticAskReleases.delete(callId)
        releaseAskLease?.()
      }
    })
  })
}
