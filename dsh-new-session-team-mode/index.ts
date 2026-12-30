/**
 * 宿主半部：让新会话行上的「团队协作」开关成为跨会话的持久默认，并在团队模式开启时注入分工提示词。
 *
 * 前两条行为真源都是会话日志里的 `team/mode` 事件：
 *
 *   - **记住选择**：任何根会话写入 `team/mode`（hero 开关、⌘⌥U 菜单、输入框模型菜单里的
 *     团队协作项写的是同一个事件），就把同一个值写进本插件的 `defaultEnabled` 配置；
 *   - **新会话沿用**：`agent/created` 里，新建（`startup`）与恢复后仍空白的会话，
 *     在默认值为真且自己还没有模式选择时补一条 `team/mode: true`；
 *   - **同步上游**：上游 0.4.1 的 `dsh-agent-team` 已内置 `defaultEnabled`，并在新根会话上
 *     按它自动开启。本插件保存自己的默认值时，把 profile 里 `agent-team` 行的
 *     `defaultEnabled` 同步为同一值（保留 `maxTasks` 等其它字段），避免关闭一次后上游
 *     又把新会话打开；
 *   - **角色提示词**：团队模式开启时注入 `agent-team-hero-toggle:team-role` 区段，要求 Lead 只负责调度、实际任务
 *     由其他团队成员执行；模式关闭时区段文本为空。
 *
 * 配置字段标了 `volatile()`：写回时运行中的实例直接读到新值，不重挂本插件、也不动
 * 浏览器半部。写回走 `configEditor`（改 profile patch）；没有 `configEditor` 的
 * profile 只提醒一次，开关仍按会话生效，只是默认值不跨重启保留。
 *
 * 保存失败、上游同步失败或补写失败都只记日志、不向上抛：前者不该挡住开关本身，
 * 后者更不该让会话创建失败。上游行不存在或值已相同时跳过，不写文件。键位、边界与
 * 验证方式见 docs/dsh-new-session-team-mode.md。
 */
import z from '@deepseek-ai/schemastery'
import type { Context, Volatile } from '@deepseek-ai/cordis'
// 仅类型：`ctx.configEditor` 的服务契约与条目列表 / 多行编辑。
import type { ConfigEditor } from '@deepseek-ai/dsh-config-editor'
// 仅类型：`agent/created` 事件负载、`agents` 服务与 `Agent` 类型。
import type { Agent } from '@deepseek-ai/dsh-agent'
// 仅类型：`ctx.agentTeams` 服务。
import type {} from '@deepseek-ai/dsh-agent-team'
// 仅类型：`team/mode` 的负载声明（`shouldEnableDefault` 与 `teamModeOf` 用到）。
import type {} from '@deepseek-ai/dsh-agent-team/types'
// 仅类型：`systemPrompt` 服务与组装上下文上的 `agent`。
import type {} from '@deepseek-ai/dsh-system-prompt'
import { shouldEnableDefault, teamModeOf } from './src/team-default.ts'
import { TEAM_ROLE_PROMPT, TEAM_ROLE_SECTION } from './src/team-prompt.ts'

/** 插件 id：patch 行、日志前缀、配置命名空间与客户端 bundle 名都用它。 */
export const name = 'dsh-new-session-team-mode'

/** 上游 agent-team 行的标识：profile 里按行 id 或包名找到它。 */
const UPSTREAM_TEAM_ENTRY_ID = 'agent-team'
const UPSTREAM_TEAM_ENTRY_NAME = '@deepseek-ai/dsh-agent-team'

/** 本插件的 Host 配置。 */
export interface HostConfig {
  /**
   * 新会话默认是否开启团队协作。
   *
   * 由每次 `team/mode` 写入同步成最新选择：开启一次之后，新建的会话都带上；
   * 直到某次再把它关掉。`volatile()` 让保存不重挂插件。
   */
  readonly defaultEnabled: Volatile<boolean>
}

/** 即时配置 schema：一条跨会话的默认值，运行中可原地更新。 */
export const Config = z.object({
  defaultEnabled: z.boolean().default(false).volatile(),
})

/**
 * 把异常收敛成一行可读文案。
 *
 * @param cause - 任意抛出值。
 * @returns 异常消息或字符串化结果。
 */
function reasonOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

/**
 * 会话是否还没有开始过对话（与上游 `blank` 判定同源）。
 *
 * `agents` 走 `ctx.get()` 而不是属性访问：本插件不声明 `inject`，属性访问会被
 * cordis 直接抛错；服务缺席时返回 undefined，调用方按「不知道」处理。
 *
 * @param ctx - 宿主 Context。
 * @param agent - 刚创建或恢复的会话代理。
 * @returns 没有任何一轮对话时为 true，读不到会话边界时为 undefined。
 */
function isBlank(ctx: Context, agent: Agent): boolean | undefined {
  const agents = ctx.get('agents')
  if (agents === undefined) return undefined
  const boundary = agents.turnBoundaryOf(agent.session)
  return boundary.openTurnStartSeq === null && boundary.lastTurn === 0
}

/**
 * 装配宿主半部：跟随模式写入保存默认值，并在新会话上补写开启。
 *
 * @param ctx - 宿主 Context。
 * @param config - 本行的 `defaultEnabled` 配置（`volatile()` 引用）。
 */
export function apply(ctx: Context, config: HostConfig): void {
  /** 保存排队：配置编辑按到达顺序串行，后一次选择覆盖前一次。 */
  let writes: Promise<void> = Promise.resolve()
  /** 不能保存时只提醒一次，免得每次开关都刷一条同样的告警。 */
  let unwritable = false
  /** 上游同步失败时按原因去重，免得同一条失败每次开关都刷一遍。 */
  const upstreamWarned = new Set<string>()

  /**
   * 把上游 `agent-team.defaultEnabled` 同步为同一值。
   *
   * 上游 `dsh-agent-team` 按该配置在新根会话上自动开启，因此只改本插件默认值会让
   * 「关闭一次」在下个新会话里被上游重新打开。保留行内其它字段（如 `maxTasks`）；
   * 上游行不存在或值已相同时跳过，失败只记日志、不向上抛。
   *
   * @param editor - 当前 profile 的配置编辑器。
   * @param enabled - 刚保存的默认值。
   */
  const syncUpstream = async (editor: ConfigEditor, enabled: boolean): Promise<void> => {
    try {
      const entry = editor.entries().find(candidate =>
        candidate.options.id === UPSTREAM_TEAM_ENTRY_ID || candidate.options.name === UPSTREAM_TEAM_ENTRY_NAME,
      )
      if (entry === undefined) return
      const current = entry.options.config as Record<string, unknown> | undefined
      // 上游配置已经是同一个值：跳过这次写文件。
      if (current?.defaultEnabled === enabled) return
      await editor.edit(entry, config => ({ ...config, defaultEnabled: enabled }))
    } catch (error: unknown) {
      const reason = reasonOf(error)
      if (upstreamWarned.has(reason)) return
      upstreamWarned.add(reason)
      ctx.logger.warn(`[${name}] 同步上游 agent-team.defaultEnabled 失败：${reason}`)
    }
  }

  /**
   * 把一次模式写入保存成默认值。
   *
   * @param enabled - 刚写入的模式。
   */
  const persist = (enabled: boolean): void => {
    writes = writes.then(async () => {
      const entry = ctx.fiber.entry
      const editor = ctx.get('configEditor')
      if (entry === undefined || editor === undefined) {
        if (unwritable) return
        unwritable = true
        ctx.logger.warn(`[${name}] 当前 profile 不支持保存插件配置（缺少 configEditor），团队协作默认值无法跨重启保留`)
        return
      }
      await editor.edit(entry, current => ({ ...current, defaultEnabled: enabled }))
      await syncUpstream(editor, enabled)
    }).catch((error: unknown) => {
      ctx.logger.warn(`[${name}] 保存团队协作默认值失败：${reasonOf(error)}`)
    })
  }

  // 任何根会话的模式写入都是「最新选择」：hero 开关、⌘⌥U 菜单与输入框模型菜单里的
  // 团队协作项最终都落到 `agentTeams.setEnabled`，写出同一种 `team/mode` 事件。
  ctx.on('session/event', (_session, event) => {
    const enabled = teamModeOf(event)
    if (enabled === undefined || enabled === config.defaultEnabled.get()) return
    persist(enabled)
  }, { global: true })

  // 新会话沿用默认值。`agent/created` 的监听是串行的，补写发生在首个回合之前；
  // 读取模式或写入失败都只跳过，不让会话创建失败。
  ctx.on('agent/created', async ({ agent, source, signal }) => {
    try {
      const preference = config.defaultEnabled.get()
      if (!preference) return
      const teams = ctx.get('agentTeams')
      if (teams === undefined) return
      let alreadyEnabled: boolean
      try {
        alreadyEnabled = teams.isEnabled(agent)
      } catch {
        // 独立恢复的子代理没有活跃根，读不到模式；交给下面的子代理判定排除。
        alreadyEnabled = false
      }
      if (!shouldEnableDefault({
        preference,
        source,
        subagent: agent.session.header.origin === 'subagent',
        blank: isBlank(ctx, agent) === true,
        alreadyEnabled,
      })) return
      await teams.setEnabled(agent, true, signal)
    } catch (error: unknown) {
      // 这一层兜住整个监听：会话创建不能被本插件的默认值逻辑拖垮。
      ctx.logger.warn(`[${name}] 按默认值开启团队协作失败：${reasonOf(error)}`)
    }
  })

  // 团队模式开启时，为根与整个会话树内每个成员注入同一段分工提示词；关闭时区段文本为空，
  // 不进入系统提示词。模式切换在每次组装时重新读取，无需重挂插件。
  ctx.inject(['systemPrompt'], (scope) => {
    scope.effect(() => scope.systemPrompt.section({
      name: TEAM_ROLE_SECTION,
      order: scope.systemPrompt.getSectionOrder('TEAM_POLICY') + 1,
      retirement: 'The team role guidance is no longer available.',
      text: ({ agent }) => {
        if (agent === undefined) return ''
        try {
          return ctx.get('agentTeams')?.isEnabled(agent) === true ? TEAM_ROLE_PROMPT : ''
        } catch {
          // 独立恢复的子代理没有活跃根，读不到模式时不注入。
          return ''
        }
      },
    }), `${name}: team role prompt`)
  })
}
