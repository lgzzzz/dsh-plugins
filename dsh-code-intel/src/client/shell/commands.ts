/**
 * 命令可用性：页头按钮、更多菜单与快捷键共用同一份判定。
 *
 * 纯函数，输入是连接、服务状态、能力、编辑器就绪与光标信息，输出每条命令是否启用
 * 以及禁用原因的本地化词条键；组件只需把结果映射到 `disabled` / `title`。
 */
import type { CodeIntelKey } from '../locale.ts'
import type { ServerCapabilities, ServerState } from '../../shared/protocol.ts'

/** 页面上的命令标识。 */
export type CommandId =
  | 'gotoDefinition'
  | 'references'
  | 'outline'
  | 'problems'
  | 'reload'
  | 'restart'
  | 'copyPath'
  | 'preview'

/** 更多菜单中的命令标识（顺序即展示顺序中的前四项等）。 */
export type MenuCommandId = 'outline' | 'problems' | 'reload' | 'restart' | 'copyPath' | 'preview'

/** 禁用原因词条键。 */
export type ReasonKey = Extract<CodeIntelKey, `reason.${string}`>

/** 计算可用性所需的页面事实。 */
export interface CommandContext {
  /** WebSocket 当前是否处于 open。 */
  readonly connected: boolean
  /** 当前文件的语言服务状态；未收到时为 undefined。 */
  readonly serverState: ServerState | undefined
  /** 当前文件的语言服务能力；未就绪时按全 false 处理。 */
  readonly capabilities: ServerCapabilities | undefined
  /** 编辑器句柄是否已挂载可用。 */
  readonly editorReady: boolean
  /** 编辑器是否有可用光标位置。 */
  readonly hasCursor: boolean
  /** 文档文本是否已经到达（非 fileError/fileGone）。 */
  readonly hasDocument: boolean
  /** 内置 text 预览类型是否已注册（决定“用普通预览打开”是否出现）。 */
  readonly canPreview: boolean
  /** 是否解析出可复制的显示路径。 */
  readonly hasPath: boolean
}

/** 单条命令的可用性。 */
export interface CommandState {
  readonly enabled: boolean
  readonly reason?: ReasonKey
}

/** 所有命令的可用性。 */
export type CommandAvailability = Readonly<Record<CommandId, CommandState>>

/** 更多菜单条目的纯模型。 */
export interface MenuEntryModel {
  readonly id: MenuCommandId
  readonly labelKey: CodeIntelKey
  readonly enabled: boolean
  readonly reason?: ReasonKey
}

/** 更多菜单的本地化标签键。 */
export const MENU_LABEL_KEYS: Readonly<Record<MenuCommandId, CodeIntelKey>> = {
  outline: 'action.showOutline',
  problems: 'action.showProblems',
  reload: 'action.reload',
  restart: 'action.restartServer',
  copyPath: 'action.copyPath',
  preview: 'action.openPreview',
}

function enabled(): CommandState {
  return { enabled: true }
}

function disabled(reason: ReasonKey): CommandState {
  return { enabled: false, reason }
}

/** 语言服务网关：连接、就绪与能力。 */
function serverGate(context: CommandContext, capability: keyof ServerCapabilities | undefined): ReasonKey | undefined {
  if (!context.connected) return 'reason.disconnected'
  if (context.serverState !== 'ready') return 'reason.notReady'
  if (capability !== undefined && context.capabilities?.[capability] !== true) return 'reason.unsupported'
  return undefined
}

/**
 * 计算所有命令的可用性。
 * @param context - 当前页面事实。
 * @returns 每条命令的状态。
 */
export function commandAvailability(context: CommandContext): CommandAvailability {
  const definitionReason = !context.hasDocument
    ? 'reason.noDocument'
    : serverGate(context, 'definition') ?? (context.editorReady ? undefined : 'reason.editorNotReady')
  const referenceReason = !context.hasDocument
    ? 'reason.noDocument'
    : serverGate(context, 'references')
      ?? (context.editorReady ? undefined : 'reason.editorNotReady')
      ?? (context.hasCursor ? undefined : 'reason.noCursor')
  const outlineReason = !context.hasDocument
    ? 'reason.noDocument'
    : serverGate(context, 'documentSymbol')
  const reloadReason = context.connected ? undefined : 'reason.disconnected'
  const restartReason = !context.connected
    ? 'reason.disconnected'
    : context.hasDocument ? undefined : 'reason.noDocument'
  return {
    gotoDefinition: definitionReason === undefined ? enabled() : disabled(definitionReason),
    references: referenceReason === undefined ? enabled() : disabled(referenceReason),
    outline: outlineReason === undefined ? enabled() : disabled(outlineReason),
    problems: context.hasDocument ? enabled() : disabled('reason.noDocument'),
    reload: reloadReason === undefined ? enabled() : disabled(reloadReason),
    restart: restartReason === undefined ? enabled() : disabled(restartReason),
    copyPath: context.hasPath ? enabled() : disabled('reason.unavailable'),
    preview: context.canPreview ? enabled() : disabled('reason.unavailable'),
  }
}

/**
 * 构造更多菜单条目；“用普通预览打开”只在内置预览类型存在时出现。
 * @param context - 当前页面事实。
 * @returns 菜单条目模型（固定顺序）。
 */
export function buildMenuModel(context: CommandContext): readonly MenuEntryModel[] {
  const availability = commandAvailability(context)
  const ids: MenuCommandId[] = ['outline', 'problems', 'reload', 'restart', 'copyPath']
  if (context.canPreview) ids.push('preview')
  return ids.map((id) => {
    const state = availability[id]
    return state.reason === undefined
      ? { id, labelKey: MENU_LABEL_KEYS[id], enabled: state.enabled }
      : { id, labelKey: MENU_LABEL_KEYS[id], enabled: state.enabled, reason: state.reason }
  })
}
