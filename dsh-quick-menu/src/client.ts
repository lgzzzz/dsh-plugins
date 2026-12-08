/**
 * 浏览器半部：一条固定键 + 一张快捷菜单 + 注册进设置页的列表编辑器。
 *
 *   - **快捷菜单**：`primary+alt+U`（macOS `⌘⌥U`，Windows / Linux `Ctrl+Alt+U`）弹出。顶部两行是
 *     作用于**当前主视图会话**的「新建工作树」「团队协作」开关（`remote.forgePanel` /
 *     `remote.agentTeams`，成功也不关浮层）；接着是**左侧栏的全部入口**（`sidebar.panellist` 的
 *     注册项：插件、自动化任务、代码评审、分流路由、反向代理……随已装插件自动出现），
 *     `Enter` / 点击一行把中央栏切到那个面板（`layout.selectPanel`）；最后是本插件设置里保存
 *     的模型列表，`Enter` / 点击一行切换当前会话使用的模型（`session.selectModel`），成功后
 *     关闭浮层，失败则把 Host 的错误留在浮层底部。
 *   - **筛选**：浮层打开后焦点就在顶部的输入框里，直接打字（中文或英文）按模糊匹配
 *     留下命中的行，候选顺序不变；`Esc` 先清筛选，再退回 / 关闭。查询词状态与匹配规则在
 *     `search.ts`。
 *   - **设置页**：注册进 `settings.section`（「快捷菜单」）。列表从 Host 模型目录里按提供方
 *     浏览、添加，也能删除；写入走 `ctx.configForms.get('dsh-quick-menu')` 的
 *     `mutate({ op: 'set', path: ['models'] })`，整份列表原子替换。
 *
 * 浮层交互与 `dsh-workspace-quick-switch` 同一套（一屏 10 行、窗口连续滑动、滚轮一格一行、
 * `←` / `→` 滑一整屏、两端绕回），状态规则在 `palette.ts`，候选投影在 `model.ts`，两行快捷
 * 操作的事实收窄与文案在 `actions.ts`。浮层关掉（`Esc` 关闭或切换成功）后把键盘交还当前
 * 会话的输入框：浮层打开时它占着焦点，关掉后不交还，焦点就落到 `body` 上了。
 *
 * 四条通路：
 *
 *   - **固定行**注册在快捷键服务里（group `application`），占据 `primary+alt+U`，存在本身就是
 *     占用；按键经 `observeFixedInput` 的固定通道送达，命中时立刻 `consume()`（适配器就是
 *     `preventDefault`）—— 固定行只占住组合键，上游不会替它消费。
 *   - **浮层**注册进 `shell.overlay`；业务 props（浮层状态、数据快照、文案）只由 `options.inject`
 *     交出来。
 *   - **左侧栏入口**从槽位表读（`sidebar.panellist` 的 `id` / `order` / `label`），导航走
 *     `layout.selectPanel`；`layout` 比本插件晚到位也能补上，缺席时入口行整族不出现。
 *   - **浮层内的按键**由本插件在 document 捕获阶段取走（Esc / Enter / ↑ / ↓ / ← / →）。
 *   - **打字**直接落进浮层顶部的输入框，输入框内容一变就重投影（见 `search.ts`）；
 *     浮层内没有别的输入框，所以不需要区分「正在输入 / 正在导航」两种模式。
 *   - **打开键的捕获兜底**：另挂一条 window 捕获阶段 keydown，命中就吞掉这一按并开浮层。
 *     它覆盖 composer、设置页与终端（终端会 stopPropagation，固定通道的 window 冒泡收不到），
 *     捕获先跑，所以固定通道不会收到同一按、不会开两次。
 *
 * 内核所需的 `slots` / `shortcuts` 是启动即有；`configForms`、`sessions`、`remote.session`、
 * `remote.forgePanel`、`remote.agentTeams` 各经等待子 fiber 接上（设置文档、会话目录、远程链路
 * 都可能比本插件晚到位）。服务缺席时浮层照常能开，只是没有候选 / 工作树行隐藏 / 团队行写明
 * 不可用 / 执行时给出可读错误。
 */
import {
  EMPTY_TEAM_FACTS,
  EMPTY_WORKTREE_FACTS,
  actionOfKey,
  checkoutStateOf,
  firstModelRowIndex,
  quickActionRows,
  sameTeamFacts,
  sameWorktreeFacts,
  teamFacts,
  worktreeFacts,
  type CheckoutState,
  type QuickAction,
  type TeamFacts,
  type WorktreeFacts,
} from './actions.ts'
import { name } from './runtime.ts'
import {
  MODEL_SWITCH_BINDING,
  MODEL_SWITCH_ID,
  bindingPress,
  clampIndex,
  createPaletteStore,
  inRange,
  modelSwitchKeys,
  type ModelSwitchGesture,
  type PaletteStore,
  type QuickSwitchPlatform,
} from './palette.ts'
import {
  addChoice,
  choiceKey,
  choicePresentation,
  choiceRows,
  currentChoiceIndex,
  effortChoices,
  effortRows,
  findCatalogModel,
  initialEffortIndex,
  orderCatalogGroups,
  readChoices,
  removeChoice,
  selectionOfChoice,
  selectionOfEffort,
  type EffortChoice,
  type ModelChoice,
  type ModelSelectionLike,
} from './model.ts'
import {
  createModelDataStore,
  describeRemoteFailure,
  messageOf,
  type ModelDataStore,
  type PaletteStage,
} from './model-data.ts'
import { panelOfKey, panelRows, type PanelEntry } from './panels.ts'
import { createQueryStore, filterRows } from './search.ts'
import { PALETTE_CSS, SETTINGS_CSS } from './styles.ts'
import {
  ModelOverlay,
  ModelSettingsSection,
  type SettingsActions,
} from './components.tsx'
import { NS, en, modelTextsOf, panelTextsOf, quickActionTextsOf, translateZh, zh } from './locales.ts'
import { effortView, modelView } from './views.ts'

// 上游类型：服务面与数据契约全部直接用包导出的名字，本文件不再自己重写一份同名形状。
import type { Context } from '@deepseek-ai/cordis'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult, RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
import type { ModelCatalog } from '@deepseek-ai/dsh-api-settings-controller/types'
import type { ModelSelectionProjection } from '@deepseek-ai/dsh-agent/types'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ForgePanelState } from '@deepseek-ai/dsh-experimental-client-ui-forge/types'
import type { ShortcutFixedCommand, Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { IConversation } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { ConfigForm, ConfigForms, ConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SettingsPathOpView } from '@deepseek-ai/dsh-settings/types'
// 空类型导入：只为加载上游包的模块增强，不产生任何运行时导入 —— `Context.remote` 与
// `remote.models` / `remote.session` / `remote.forgePanel` / `remote.agentTeams` 四个命名空间、
// ui-layout 声明的 `shell.overlay` 槽位键、`retainedBy.mainView` 计数、`agentTeam` 投影键。
// （`settings.section` 键、`modelSelection` 投影键随上面同包的命名导入生效。）
import type {} from '@deepseek-ai/dsh-api-gateway/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/remote'
import type {} from '@deepseek-ai/dsh-api-settings-controller/remote'
import type {} from '@deepseek-ai/dsh-experimental-client-ui-forge/remote'
import type {} from '@deepseek-ai/dsh-agent-team/remote'
import type {} from '@deepseek-ai/dsh-agent-team/types'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { ILayout, MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'

export { name }
export { paletteAction } from './palette.ts'

/** 浮层依赖的三个客户端服务；slots / shortcuts 任一缺席就整体不安装，locale 缺席时退回简体中文。 */
export const inject = ['slots', 'shortcuts', 'locale']

/** 设置页的分区 id（也用于图标寻址）。 */
export const SETTINGS_SECTION_ID = name

/** 设置页在导航里的顺序：排在「模型」（10）与「插件」（900）之间，靠后但不垫底。 */
export const SETTINGS_SECTION_ORDER = 70

/** 本插件在 profile 里的条目 id —— 也就是设置命名空间 / `configForms.get` 的键。 */
export const CONFIG_ENTRY_ID = name

/**
 * 目录已经在手上时，两次自动刷新之间的最小间隔。
 *
 * 一次 `remote.models.catalog()` 在 Host 上要重建整份目录（每个提供方一次模型列表、
 * 每个模型一次 `resolveModelInfo`，其中含网络请求），所以打开浮层这种高频动作不能每次都发；
 * 设置页的「刷新模型目录」用 `force` 跳过去抖。
 */
const CATALOG_FRESH_MS = 60_000

/** 安装一条样式表（浮层 + 设置页）。 */
function installStyleTag(): () => void {
  if (typeof document === 'undefined') return () => {}
  const tag = document.createElement('style')
  tag.dataset.plugin = name
  tag.textContent = `${PALETTE_CSS}\n${SETTINGS_CSS}`
  document.head.appendChild(tag)
  return () => tag.remove()
}

/** 输出一行带插件前缀的诊断。 */
function warn(message: string, detail?: unknown): void {
  if (detail === undefined) console.warn(`[${name}] ${message}`)
  else console.warn(`[${name}] ${message}`, detail)
}

/** 从注入面读 locale 服务（字典注册与翻译）。 */
function readLocale(scope: Context): Context['locale'] | undefined {
  const value = scope.get('locale')
  if (typeof value !== 'object' || value === null) return undefined
  if (typeof value.bind !== 'function' || typeof value.register !== 'function') return undefined
  return value as Context['locale']
}

/**
 * 固定输入读数里的按键事实；不是 keydown 或没有 gesture 时返回 undefined。
 * @param input - 固定输入读数。
 */
function fixedGesture(input: unknown): ModelSwitchGesture | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const candidate = input as { readonly type?: unknown; readonly gesture?: unknown }
  if (candidate.type !== 'keydown') return undefined
  // 固定通道读数是不透明的线上值：只按上游手势类型取字段，形状不合的字段在读取处按 undefined 处理。
  const gesture = candidate.gesture as ModelSwitchGesture | undefined
  return gesture === null ? undefined : gesture
}

/**
 * 这次固定输入是否归模型浮层。
 *
 * 组合完全匹配（macOS `⌘⌥U`，其余平台 `Ctrl+Alt+U`）、不是组字 / 长按 / 已被消费的输入，
 * 且对应的固定行真的还挂在目录里（被别的注册者挤掉时这一按就「无主」）。
 * @param shortcuts - 快捷键目录面。
 * @param platform - 接收输入的设备平台。
 * @param gesture - 按键事实（KeyboardEvent 或固定通道读数结构上都满足）。
 * @returns 是否归本插件。
 */
export function ownedModelSwitch(
  shortcuts: Shortcuts,
  platform: QuickSwitchPlatform,
  gesture: ModelSwitchGesture | undefined,
): boolean {
  if (gesture === undefined) return false
  if (gesture.composing === true || gesture.repeat === true || gesture.defaultPrevented === true) return false
  if (!bindingPress(platform, MODEL_SWITCH_BINDING, gesture)) return false
  const rows = shortcuts.fixedCatalog?.getSnapshot()
  return rows === undefined || rows.some((row) => row.id === MODEL_SWITCH_ID)
}

/** 与上游键盘适配器一致：isComposing、旧 keyCode 229、AltGraph 都算组合输入。 */
function isComposingEvent(event: KeyboardEvent): boolean {
  if (event.isComposing === true) return true
  if (event.keyCode === 229) return true
  return typeof event.getModifierState === 'function' && event.getModifierState('AltGraph') === true
}

/** 从一次原生 keydown 里取出本插件要读的手势事实（捕获阶段 `defaultPrevented` 恒为 false）。 */
function keyGesture(event: KeyboardEvent): ModelSwitchGesture {
  return {
    code: event.code,
    control: event.ctrlKey,
    alt: event.altKey,
    shift: event.shiftKey,
    meta: event.metaKey,
    repeat: event.repeat,
    composing: isComposingEvent(event),
    defaultPrevented: false,
  }
}

/**
 * 把这次固定输入收归本插件：调用适配器交出来的 `consume`（它就是 `event.preventDefault()`）。
 *
 * 固定行只「占住」组合键，上游不会替它消费；不消费的话平台会把同一次组合键再执行一遍自己的
 * 快捷键。消费必须发生在按键派发的同一拍里，而固定通道本来就是同步回调。
 * @param input - 固定输入读数；没有 `consume` 的替身输入直接跳过。
 */
function consumeFixedInput(input: unknown): void {
  if (typeof input !== 'object' || input === null) return
  const face = input as { readonly consume?: unknown }
  if (typeof face.consume === 'function') (face.consume as () => void)()
}

/**
 * 从注入面读槽位表。
 *
 * 读数用 `ctx.get` 取（`Context` 之上由 ui-renderer 声明的 `slots` 面），先做运行时形状检查
 * 再交给上游类型：服务缺席时调用方整块不安装，而不是让浮层带着半个槽位表跑。
 * @param scope - 当前等待子 fiber 的客户端上下文。
 * @returns `SlotRegistry`，或服务不可用时的 undefined。
 */
function readSlots(scope: Context): SlotRegistry | undefined {
  const value = scope.get('slots')
  if (typeof value !== 'object' || value === null) return undefined
  const face = value as Partial<SlotRegistry>
  if (typeof face.inject !== 'function' || typeof face.register !== 'function') return undefined
  return face as SlotRegistry
}

/**
 * 从注入面读快捷键目录。
 * @param scope - 当前客户端上下文。
 * @returns `Shortcuts`，或服务不可用时的 undefined。
 */
function readShortcuts(scope: Context): Shortcuts | undefined {
  const value = scope.get('shortcuts')
  if (typeof value !== 'object' || value === null) return undefined
  const face = value as Partial<Shortcuts>
  if (typeof face.registerFixed !== 'function' || typeof face.observeFixedInput !== 'function') return undefined
  return face as Shortcuts
}

/**
 * 从注入面读设置表单服务。
 * @param scope - 当前客户端上下文。
 * @returns `ConfigForms`，或服务不可用时的 undefined。
 */
function readConfigForms(scope: Context): ConfigForms | undefined {
  const value = scope.get('configForms')
  if (typeof value !== 'object' || value === null) return undefined
  const face = value as Partial<ConfigForms>
  if (typeof face.get !== 'function') return undefined
  return face as ConfigForms
}

/**
 * 从注入面读会话目录。
 * @param scope - 当前客户端上下文。
 * @returns `ctx.sessions` 的公开面，或服务不可用时的 undefined。
 */
function readSessions(scope: Context): Context['sessions'] | undefined {
  const value = scope.get('sessions')
  if (typeof value !== 'object' || value === null) return undefined
  const face = value as Partial<Context['sessions']>
  if (face.list === undefined || typeof face.list.getSnapshot !== 'function') return undefined
  return face as Context['sessions']
}

/**
 * 从注入面读远程服务。
 * @param scope - 当前客户端上下文。
 * @returns 上游 `Context['remote']` 面，或服务不可用时的 undefined。
 */
function readRemote(scope: Context): Context['remote'] | undefined {
  const value = scope.get('remote')
  if (typeof value !== 'object' || value === null) return undefined
  return value as Context['remote']
}

/**
 * 左侧栏面板按钮所在的槽位键（由 ui-sidebar 声明；每个注册项的 `id` 与 `main` 槽的 key 同名）。
 *
 * 本插件不把 ui-sidebar 变成依赖，只按这个公开槽位的注册项形状读（`id` / `order` / `label`），
 * 缺注册项时入口族为空。
 */
const PANEL_SLOT = 'sidebar.panellist'

/** 槽位表里一条列表注册项的只读形状（`StoredEntry` 的 `options` 子集）。 */
interface PanelRegistration {
  readonly options: {
    readonly id?: string
    readonly order?: number
    readonly label?: string | (() => string)
  }
}

/** 只读的入口注册项枚举面；`entriesOfSlot` 缺席时退回 `entries`。 */
interface PanelSlotReader {
  entriesOfSlot?(key: string): readonly PanelRegistration[]
  entries?(key: string): readonly PanelRegistration[]
}

/**
 * 从注入面读布局服务。
 *
 * 入口行确认后要调 `layout.selectPanel`，当前面板角标要读 `panelInfo`；两者缺一就不算可用。
 * @param scope - 当前客户端上下文。
 * @returns `ILayout`，或服务不可用时的 undefined。
 */
function readLayout(scope: Context): ILayout | undefined {
  const value = scope.get('layout')
  if (typeof value !== 'object' || value === null) return undefined
  const face = value as Partial<ILayout>
  const info = face.panelInfo
  if (typeof face.selectPanel !== 'function') return undefined
  if (info === undefined || typeof info.getSnapshot !== 'function' || typeof info.subscribe !== 'function') return undefined
  return face as ILayout
}

/**
 * 把 `sidebar.panellist` 的注册项收窄成入口。
 *
 * 只认有非空字符串 `id` 的项（列表槽位的 `id` 必填）；名字优先用注册的 `label`（可能是按当前
 * 语言现算的 thunk，抛错时退回 id），`order` 缺席按 0，排序稳定、同序保持注册顺序，id 重复
 * 时保留先注册的那一项，避免浮层里出现两个相同的行 key。
 * @param slots - 槽位表。
 * @returns 已排序的入口。
 */
function readPanelEntries(slots: SlotRegistry): PanelEntry[] {
  const reader = slots as unknown as PanelSlotReader
  const rows = typeof reader.entriesOfSlot === 'function'
    ? reader.entriesOfSlot(PANEL_SLOT)
    : typeof reader.entries === 'function'
      ? reader.entries(PANEL_SLOT)
      : []
  const seen = new Set<string>()
  const entries: PanelEntry[] = []
  for (const row of rows) {
    const id = row.options.id
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue
    seen.add(id)
    const raw = row.options.label
    let label: unknown
    try {
      label = typeof raw === 'function' ? raw() : raw
    } catch {
      label = undefined
    }
    entries.push({
      id,
      label: typeof label === 'string' && label !== '' ? label : id,
      order: row.options.order ?? 0,
    })
  }
  // 同 order 保持注册顺序（sort 自 ES2019 起稳定，这里仍显式按原下标兜底）。
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => left.entry.order - right.entry.order || left.index - right.index)
    .map(({ entry }) => entry)
}

/**
 * 安装「固定行 + 浮层 + 设置页」。
 *
 * 只等 `slots` / `shortcuts`；`sessions` / `configForms` / `remote` 通过等待子 fiber 接上。
 * @param ctx - 客户端上下文。
 */
export function apply(ctx: Context): void {
  ctx.inject(inject, (scope) => {
    const slots = readSlots(scope)
    if (slots === undefined) return
    const shortcuts = readShortcuts(scope)
    if (shortcuts === undefined) {
      warn('shortcuts 服务不可用：固定行与快捷键输入未安装')
      return
    }

    // `primary` 按平台展开：macOS 上是 meta（⌘⌥U），其余平台是 control（Ctrl+Alt+U）。
    const platform: QuickSwitchPlatform = shortcuts.platform ?? 'windows'

    // 可见文案走 Client locale；字典登记在 scope 上，随插件 fiber 卸载一起撤回。
    // locale 服务缺席（受限环境 / 测试桩）时退回简体中文字典。
    const locale = readLocale(scope)
    if (locale !== undefined) {
      scope.effect(() => locale.register(NS, { zh, en }), `${name}: dictionaries`)
    }
    const t = locale === undefined ? translateZh : locale.bind(NS)
    const quickActionTexts = quickActionTextsOf(t)
    const modelTexts = modelTextsOf(t)
    const panelTexts = panelTextsOf(t)
    const modelPaletteView = modelView(t)
    const effortPaletteView = effortView(t)

    const data = createModelDataStore()
    const palette = createPaletteStore()
    /** 顶部那个筛选输入框里的查询词；过滤在行投影里做，浮层本身仍是「给什么列什么」。 */
    const query = createQueryStore()
    let form: ConfigForm<unknown> | undefined
    // `remote.models` / `remote.session` 是生成出来的命名空间：没在 fiber 的 inject 里声明就
    // 直接读会抛「cannot get property "remote.models" without inject」，所以先等子 fiber 把它接上。
    // 模型目录由设置控制器的 `remote.models` 提供，模型选择仍在 `remote.session`。
    let modelsRemote: Context['remote']['models'] | undefined
    let sessionRemote: Context['remote']['session'] | undefined
    // 快捷操作的两条链路各自晚到：forge 面板负责工作树请求与 Git 检查，团队服务负责 agentTeam 开关。
    let forgePanelRemote: Context['remote']['forgePanel'] | undefined
    let agentTeamsRemote: Context['remote']['agentTeams'] | undefined
    // 左侧栏入口：整份从 `sidebar.panellist` 读，跟随注册 / 语言 / 当前面板变化；`layout`
    // 缺席时这一族整块不出现（没有可导航的目标）。
    let layoutRemote: ILayout | undefined
    let panelEntries: readonly PanelEntry[] = []
    /** 导航到左侧栏入口后关浮层时不要再把焦点抢回 composer（画面已经不在会话上）。 */
    let skipComposerFocus = false
    // 只为「当前目录是不是 Git 仓库」与工作树请求维持一条 forge 面板状态流；会话切换时换一条。
    let forgePanelStream: RemoteStreamHandle<ForgePanelState, never> | undefined
    let forgePanelStreamSession: SessionId | null = null
    /**
     * 写入成功后的乐观读数。旧投影可能在响应之后才追上：在它变成我们写入的目标之前，
     * 用它挡住旧值，否则关闭浮层再打开会把开关显示回旧状态。推来第三种值说明别处又改过
     * 设置，这时撤掉覆盖、交给新读数。
     */
    let worktreeOverride: {
      readonly sessionId: SessionId
      readonly baseline: WorktreeFacts
      readonly target: WorktreeFacts
    } | null = null
    let teamOverride: {
      readonly sessionId: SessionId
      readonly baseline: TeamFacts
      readonly target: TeamFacts
    } | null = null
    let catalogInFlight: Promise<void> | undefined
    /** 最近一次目录加载成功的时刻；`0` 表示还没成功过。 */
    let catalogLoadedAt = 0
    // 浮层的两步：先选模型，确认后再把候选换成这个模型的思考等级。
    let stage: PaletteStage = 'models'
    let stageChoice: ModelChoice | null = null
    let stageEfforts: readonly EffortChoice[] = []
    /** 第二步是从哪一行模型进来的（行的稳定 key）：退回时按它找回选中行。 */
    let stageModelKey: string | null = null
    /**
     * 浮层代次：每次打开、关闭、或从思考等级退回模型列表都 +1。
     *
     * 一次确认请求可能跨过「用户关掉浮层又重开」：回来时只看 `open` 分不清这是不是同一次
     * 打开，就会把用户刚重开的那张浮层关掉。代次只在「打开 / 关闭 / 退回」时变，
     * 同一会话里的正常成功不会失效。
     */
    let paletteEpoch = 0
    /** 模型切换请求的代次：只有最后一次请求有权清 pending / 写结果。 */
    let selectEpoch = 0
    /**
     * 刚打开浮层时的落点，用来把晚到的数据补成用户想要的位置。
     *
     * `key` 是打开那一刻选中行的稳定 key（一行都没有时为 null）；`awaiting` 表示打开时还找不到
     * 「当前」模型 —— 设置列表 / 模型目录 / 会话投影可能还没到位，也可能它确实不在列表里。
     * 数据到位、用户又没动过选中行、也没在筛选时，选中行自动补到「当前」模型上。
     */
    let initialPlacement: { readonly key: string | null; readonly awaiting: boolean } | null = null

    /** 把设置里保存的列表读进数据快照。 */
    const refreshChoices = (): void => {
      const entry = form
      if (entry === undefined) {
        data.set({ choices: [], configStatus: 'unavailable', writable: false })
        return
      }
      const snapshot: ConfigFormSnapshot<unknown> = entry.getSnapshot()
      data.set({
        choices: readChoices(snapshot.value),
        configStatus: snapshot.status,
        writable: snapshot.writable === true,
      })
    }

    /** 会话切换时丢弃上一条会话的乐观覆盖。 */
    const clearActionOverrides = (): void => {
      worktreeOverride = null
      teamOverride = null
    }

    /**
     * 把面板流 / 会话目录推来的工作树状态与刚写入的目标对齐。
     *
     * 写前旧值（baseline）或「未知」都保留目标；写成目标后撤掉覆盖；第三种值代表别处改过，
     * 直接采用新读数。
     * @param observed - 这一次推来的工作树事实。
     * @returns 浮层应显示的事实。
     */
    const reconcileWorktree = (observed: WorktreeFacts | null): WorktreeFacts | null => {
      const override = worktreeOverride
      if (override === null) return observed
      // 第二道防线：覆盖只对写入它的那条会话有效。第一道在 runQuickAction 收尾时
      // （会话已切走的响应整条丢弃）；这里再挡一次「覆盖晚到、当前会话已经换了」。
      if (override.sessionId !== data.getSnapshot().sessionId) {
        worktreeOverride = null
        return observed
      }
      const current = observed ?? EMPTY_WORKTREE_FACTS
      if (sameWorktreeFacts(current, override.target)) {
        worktreeOverride = null
        return observed
      }
      if (sameWorktreeFacts(current, override.baseline)) return override.target
      worktreeOverride = null
      return observed
    }

    /**
     * 把会话目录推来的团队状态与刚写入的目标对齐（规则同 {@link reconcileWorktree}）。
     * @param observed - 这一次推来的团队事实。
     * @returns 浮层应显示的事实。
     */
    const reconcileTeam = (observed: TeamFacts | null): TeamFacts | null => {
      const override = teamOverride
      if (override === null) return observed
      // 同 reconcileWorktree：会话已经换了就丢弃上一条会话的覆盖读数。
      if (override.sessionId !== data.getSnapshot().sessionId) {
        teamOverride = null
        return observed
      }
      const current = observed ?? EMPTY_TEAM_FACTS
      if (sameTeamFacts(current, override.target)) {
        teamOverride = null
        return observed
      }
      if (sameTeamFacts(current, override.baseline)) return override.target
      teamOverride = null
      return observed
    }

    /**
     * 为「当前目录是不是 Git 仓库」维持一条 forge 面板状态流。
     *
     * 同时读 `checkout.state` 与 `worktree`：`none` 时工作树那一行整行隐藏，工作树行与
     * hero 勾选框读同一份 `worktree.request` / `worktree.created`。会话切换就换一条流；
     * 流断开时保留最后一次读数（不把 Git 仓库误判成非仓库）。
     * @param sessionId - 当前主视图会话；没有会话时为 null。
     */
    const startForgeFollow = (sessionId: SessionId | null): void => {
      forgePanelStream?.dispose()
      forgePanelStream = undefined
      forgePanelStreamSession = sessionId
      data.set({
        checkout: null,
        worktree: worktreeOverride?.sessionId === sessionId ? worktreeOverride.target : null,
      })
      if (sessionId === null) return
      const remote = forgePanelRemote
      const follow = remote?.follow
      if (remote === undefined || typeof follow !== 'function') return
      let stream: RemoteStreamHandle<ForgePanelState, never>
      try {
        stream = follow.call(remote, sessionId)
      } catch {
        return
      }
      forgePanelStream = stream
      void (async () => {
        try {
          for await (const frame of stream) {
            if (forgePanelStream !== stream) return
            const checkout = checkoutStateOf(frame)
            const worktree = worktreeFacts(frame.worktree)
            const patch: { checkout?: CheckoutState; worktree?: WorktreeFacts | null } = {}
            if (checkout !== null && checkout !== data.getSnapshot().checkout) patch.checkout = checkout
            if (worktree !== null) {
              const next = reconcileWorktree(worktree)
              if (!sameWorktreeFacts(next, data.getSnapshot().worktree)) patch.worktree = next
            }
            if (Object.keys(patch).length > 0) data.set(patch)
          }
        } catch {
          // 链路断开：保留最后一次读数，工作树行不因一次断线而消失。
        } finally {
          if (forgePanelStream === stream) forgePanelStream = undefined
        }
      })()
    }

    /**
     * 会话变化时换一条面板流；没变就不重复订阅。
     * @param sessionId - 当前主视图会话；没有会话时为 null。
     */
    const syncForgeFollow = (sessionId: SessionId | null): void => {
      if (forgePanelStreamSession === sessionId) return
      startForgeFollow(sessionId)
    }

    /**
     * 读主视图会话与它的当前选择 / 两个快捷操作的状态投影。
     * @returns 会话 id；没有打开的会话时为 null。
     */
    const refreshSession = (): SessionId | null => {
      const previousId = data.getSnapshot().sessionId
      const sessions = readSessions(scope)
      const snapshot: SessionListState | undefined = sessions?.list.getSnapshot()
      if (snapshot === undefined) {
        clearActionOverrides()
        data.set({ sessionId: null, current: null, worktree: null, team: null, actionPending: null, pending: false })
        syncForgeFollow(null)
        return null
      }
      const id = snapshot.ids.find((candidate) => (snapshot.byId[candidate]?.retainedBy?.mainView ?? 0) > 0)
      if (id === undefined) {
        clearActionOverrides()
        data.set({ sessionId: null, current: null, worktree: null, team: null, actionPending: null, pending: false })
        syncForgeFollow(null)
        return null
      }
      // 换会话时旧会话的乐观覆盖与进行中的快捷操作都必须丢掉；同一会话重读时保留，直到
      // 投影追上或出现新值。进行中的模型切换由 selectChoice 自己按会话收尾（见那里的守卫）。
      const changed = previousId !== id
      if (changed) clearActionOverrides()
      const summary: SessionSummary | undefined = snapshot.byId[id]
      const values = summary?.projectionValues
      const projection: ModelSelectionProjection | undefined = values?.modelSelection
      // 工作树改由 forge 面板流提供（见 startForgeFollow）；会话目录只负责团队投影。
      data.set({
        sessionId: id,
        current: projection?.next ?? projection?.lastUsed ?? null,
        team: reconcileTeam(teamFacts(values?.agentTeam)),
        ...(changed ? { actionPending: null, pending: false } : {}),
      })
      syncForgeFollow(id)
      return id
    }

    /**
     * 退出浮层后把键盘交还当前主视图会话的输入框。
     *
     * 浮层打开时把自己的面板聚焦了（见 {@link ModelOverlay}），面板一移除焦点就落到 `body`，
     * 下一次输入没有落点。上游会话输入面公开的 `focus()` 正是为这种调用方准备的：它把键盘与
     * 上次的选区一起交还给 composer。没有会话、会话目录或 `conversation` 服务缺席
     * （组合里没装会话 UI，本来就没有输入框）时静默跳过。
     */
    const focusComposer = (): void => {
      // 中央栏停在别的面板上时没有可见的输入框：把焦点塞进去只会落在隐藏的 composer 里。
      if (layoutRemote !== undefined && layoutRemote.panelInfo.getSnapshot().activePanelId !== null) return
      const sessionId = data.getSnapshot().sessionId
      if (sessionId === null) return
      const sessions = readSessions(scope)
      if (sessions === undefined || typeof sessions.scope !== 'function') return
      const actx = sessions.scope(sessionId)
      if (actx === undefined) return
      const conversation: IConversation | undefined = actx.get('conversation')
      const resolver = conversation?.input
      if (resolver === undefined || typeof resolver.for !== 'function') return
      try {
        resolver.for(actx).focus()
      } catch (error) {
        // 会话正在换代时 `for()` 会抛：这一次关闭已经结束，不把异常留给调用方。
        warn('退出浮层后无法把焦点交还输入框：', error)
      }
    }

    /**
     * 把晚到的数据补成「打开时就想落在当前模型上」。
     *
     * 打开浮层时设置列表 / 模型目录 / 会话投影可能还没到位，那时找不到「当前」模型，选中行只能
     * 先落在第一行模型（或第一行操作）上。它们到位后，只要用户没动过选中行、也没在筛选，就把
     * 选中行补到「当前」模型上 —— 「打开后光标停在当前使用的模型上」在数据晚到时也成立。
     */
    const placeOnCurrentModel = (): void => {
      const placement = initialPlacement
      if (placement === null || !placement.awaiting || stage !== 'models') return
      const snapshot = palette.getSnapshot()
      if (!snapshot.open) return
      const activeKey = inRange(snapshot.activeIndex, snapshot.entries.length)
        ? snapshot.entries[snapshot.activeIndex]?.key ?? null
        : null
      // 用户已经自己移动过选中行（点了一行 / 按了方向键）：以用户为准，不再把光标拉回去。
      if (placement.key !== null && activeKey !== placement.key) {
        initialPlacement = null
        return
      }
      // 正在筛选：选中行归筛选结果（第一条命中），补位会把它从命中行上挪走。
      if (query.getSnapshot() !== '') return
      const target = currentChoiceIndex(snapshot.entries)
      if (target < 0) return
      // 「当前」可能只是目录里的默认值（会话自己的选择还没到）：先不落子，等会话投影来了再补。
      if (data.getSnapshot().current === null) return
      palette.select(target)
      initialPlacement = null
    }

    /**
     * 把「操作 + 列表 + 目录 + 当前选择」投影成浮层行。
     *
     * 两行快捷操作排在模型前面；重投影时按 key 找回原来选中的行，避免前插操作行后选中行
     * 从某个模型跳到「新建工作树」上。数据晚到时再把选中行补到「当前」模型（见
     * {@link placeOnCurrentModel}）。
     */
    const syncRows = (): void => {
      const state = data.getSnapshot()
      const current = state.current ?? state.defaultSelection
      const actions = quickActionRows({
        sessionOpen: state.sessionId !== null,
        worktreeAvailable: forgePanelRemote !== undefined,
        teamAvailable: agentTeamsRemote !== undefined,
        worktree: state.worktree,
        team: state.team,
        checkout: state.checkout,
      }, quickActionTexts)
      // 入口行排在快捷操作之后、模型之前：没有会话时也能用它们导航，选中行仍落在「当前」模型上。
      const panels = layoutRemote === undefined
        ? []
        : panelRows(panelEntries, layoutRemote.panelInfo.getSnapshot().activePanelId ?? null, panelTexts)
      const models = choiceRows(state.choices, state.catalog, current, {
        catalogReady: state.catalogStatus === 'ready',
        texts: modelTexts,
      })
      // 过滤只改「留下谁」，顺序仍是快捷操作 → 左侧栏入口 → 模型。
      const rows = filterRows([...actions, ...panels, ...models], query.getSnapshot())
      const before = palette.getSnapshot()
      const activeKey = before.open && inRange(before.activeIndex, before.entries.length)
        ? before.entries[before.activeIndex]?.key
        : undefined
      palette.sync(rows)
      if (activeKey !== undefined) {
        const index = rows.findIndex((row) => row.key === activeKey)
        if (index >= 0 && index !== palette.getSnapshot().activeIndex) palette.select(index)
      }
      placeOnCurrentModel()
    }

    /**
     * 重读 `sidebar.panellist` 的注册项并重投影：注册变化、语言切换（`label` 可能是 thunk）
     * 与 layout 晚到时都走这里。
     */
    const refreshPanels = (): void => {
      panelEntries = readPanelEntries(slots)
      syncRows()
    }

    /** 手里是否已经有一份可用的目录（`ready` 但一组提供方都没有也算：那是「加载过、确实为空」）。 */
    const hasCatalog = (): boolean => {
      const state = data.getSnapshot()
      return state.catalogStatus === 'ready' || state.groups.length > 0 || state.catalog.length > 0
    }

    /**
     * 拉一次 Host 模型目录；并发调用共用同一次请求。
     *
     * 已经有目录时只做**后台刷新**：`catalogStatus` 留在 `ready`，等着它的路径（确认模型、行
     * 投影）继续用上一次的读数，刷新结果到了再原地换。只有一份目录都没有时才进入 `loading`
     * 并让调用方等 —— 那时没有旧读数可用，等是唯一的选择。
     *
     * 后台刷新失败保留上一次目录，只把原因写进 `catalogError`：一次网络抖动不该让「目录外」
     * 角标消失、也不该让浮层把可用模型显示成不可用。
     * @param options - `force` 为 true 时忽略 {@link CATALOG_FRESH_MS}（设置页的手动刷新）。
     * @returns 这一次请求的完成；被去抖跳过或服务缺席时立刻完成。
     */
    const loadCatalog = (options: { readonly force?: boolean } = {}): Promise<void> => {
      if (catalogInFlight !== undefined) return catalogInFlight
      const background = hasCatalog()
      const fetchCatalog = modelsRemote?.catalog
      if (modelsRemote === undefined || typeof fetchCatalog !== 'function') {
        // 已经有目录时链路断开的说法由 `remote.models` 的释放回调负责，这里不改写可用目录。
        if (background) return Promise.resolve()
        data.set({ catalogStatus: 'error', catalogError: t('errCatalogUnavailable') })
        return Promise.resolve()
      }
      if (background && options.force !== true && Date.now() - catalogLoadedAt < CATALOG_FRESH_MS) {
        return Promise.resolve()
      }
      data.set(background ? { catalogRefreshing: true } : { catalogStatus: 'loading', catalogError: null })
      const operation = (async (): Promise<void> => {
        try {
          const response: RemoteResult<ModelCatalog> = await fetchCatalog.call(modelsRemote)
          if (!response.ok) {
            const message = describeRemoteFailure(response.error)
            data.set(background
              ? { catalogError: message }
              : { catalogStatus: 'error', catalogError: message })
            return
          }
          // 成功值就是上游 `ModelCatalog`：分组、失败与默认选择都按它自己的字段读。
          const catalog = response.value
          catalogLoadedAt = Date.now()
          data.set({
            catalogStatus: 'ready',
            catalogError: null,
            groups: catalog.groups ?? [],
            failures: catalog.failures ?? [],
            defaultSelection: catalog.default ?? null,
          })
        } catch (error) {
          const message = messageOf(error)
          data.set(background
            ? { catalogError: message }
            : { catalogStatus: 'error', catalogError: message })
        }
      })().finally(() => {
        if (catalogInFlight === operation) catalogInFlight = undefined
        // 后台刷新的收尾只清标记；成功路径已经写过一次，这里按需补一次。
        if (background && data.getSnapshot().catalogRefreshing) data.set({ catalogRefreshing: false })
      })
      catalogInFlight = operation
      return operation
    }

    /**
     * 给当前会话切换模型。
     *
     * 请求跨过一次用户切会话时，回包只属于旧会话：清掉 `pending` 就走，不写 `current`、
     * 不把 Host 的旧错误留在新会话上，也不让调用方关掉浮层。
     * @param choice - 选中行对应的模型。
     * @returns 是否成功（失败原因写进 `error`，浮层保持打开）。
     */
    const selectChoice = async (choice: ModelChoice): Promise<boolean> => {
      if (data.getSnapshot().pending) return false
      const sessionId = refreshSession()
      if (sessionId === null) {
        data.set({ error: t('errNoSessionSwitch') })
        return false
      }
      const selectModel = sessionRemote?.selectModel
      if (sessionRemote === undefined || typeof selectModel !== 'function') {
        data.set({ error: t('errSelectUnavailable') })
        return false
      }
      const requestEpoch = selectEpoch + 1
      selectEpoch = requestEpoch
      /** 只有最后一次请求可以清 pending / 写结果；换会话后新请求不能被旧回包清掉。 */
      const settle = (patch: Parameters<typeof data.set>[0]): void => {
        if (selectEpoch === requestEpoch) data.set(patch)
      }
      data.set({ pending: true, error: null })
      /** 这次回包是否还落在发起请求的会话上。 */
      const stillCurrent = (): boolean => data.getSnapshot().sessionId === sessionId
      try {
        const request = { sessionId, ...selectionOfChoice(choice) }
        const response = await selectModel.call(sessionRemote, request)
        if (!stillCurrent()) {
          settle({ pending: false })
          return false
        }
        if (!response.ok) {
          settle({ pending: false, error: t('errSwitchFailed', { message: describeRemoteFailure(response.error) }) })
          return false
        }
        const selected = response.value?.selected ?? selectionOfChoice(choice)
        settle({ pending: false, error: null, current: selected })
        return true
      } catch (error) {
        if (!stillCurrent()) {
          settle({ pending: false })
          return false
        }
        settle({ pending: false, error: t('errSwitchFailed', { message: messageOf(error) }) })
        return false
      }
    }

    /**
     * 这次异步快捷操作的响应是否仍属于发起它的会话与这一次操作。
     *
     * 用户可能在等 Host 回包时切走会话（这一次动作也可能已被服务撤下 / 别的写入取代）：
     * 那时结果只属于旧会话，写进当前会话就会把别人的状态盖掉。
     * @param sessionId - 发起请求时记下的会话。
     * @param action - 发起请求时的快捷操作。
     * @returns 仍可写回时为 true。
     */
    const actionResponseIsCurrent = (sessionId: SessionId, action: QuickAction): boolean => {
      const current = data.getSnapshot()
      return current.sessionId === sessionId && current.actionPending === action
    }

    /**
     * 丢弃属于旧会话 / 已被取代的快捷操作响应：不动 `team` / `worktree` / `error`，
     * 也不动 `actionPending`（换会话时它已由 refreshSession 清掉；如果新会话已经发起
     * 同一个 action，旧回包更不能把它清掉），只重投影一次行。
     */
    const dropStaleActionResponse = (): void => {
      syncRows()
    }

    /**
     * 执行浮层顶部的一行快捷操作。
     *
     * 与模型确认的区别：成功与否都**不关闭浮层** —— 用户可以接着按 `↑` / `↓` 去切另一个开关，
     * 最后按 `Esc` 回到输入框；失败原因留在浮层底部。
     * @param action - 选中的快捷操作。
     */
    const runQuickAction = async (action: QuickAction): Promise<void> => {
      const state = data.getSnapshot()
      if (state.pending || state.actionPending !== null) return
      // 写入成功后的乐观读数由 worktreeOverride / teamOverride 挡住迟到的旧投影（见
      // reconcileWorktree / reconcileTeam），所以这里可以不重读：重读只会把刚写入的状态
      // 盖回旧值，连按第二次就会把「取消」又变成一次「请求」。会话切换由目录订阅负责刷新。
      const sessionId = state.sessionId ?? refreshSession()
      if (sessionId === null) {
        data.set({ error: t('errNoSessionAction') })
        return
      }
      const facts = data.getSnapshot().worktree
      if (action === 'worktree') {
        if (facts !== null && facts.created !== null) {
          data.set({ error: t('errWorktreeExists', { detail: facts.created.branch ?? facts.created.path ?? t('errWorktreeCreated') }) })
          return
        }
        const remote = forgePanelRemote
        const request = remote?.requestWorktree
        const cancel = remote?.cancelWorktree
        if (remote === undefined || typeof request !== 'function' || typeof cancel !== 'function') {
          data.set({ error: t('errWorktreeUnavailable') })
          return
        }
        const pending = facts !== null && facts.request !== null
        data.set({ actionPending: action, error: null })
        syncRows()
        try {
          // 远程签名的第三个实参是工作树分支名(`name`):这里的快捷操作按 HEAD 创建、
          // 不指定名字,与上游 forge 面板的调用一致传 null。
          const result = pending
            ? await cancel.call(remote, sessionId)
            : await request.call(remote, sessionId, null, null)
          // 回包先对会话：等 Host 的这段时间里用户可能已经切走（refreshSession 会把
          // actionPending 清掉）；不属于当前会话的结果整条丢弃，不写状态、不设覆盖。
          if (!actionResponseIsCurrent(sessionId, action)) {
            dropStaleActionResponse()
            return
          }
          if (!result.ok) {
            data.set({
              actionPending: null,
              error: t('errActionFailed', { action: pending ? t('worktreeCancel') : t('worktreeTitle'), message: describeRemoteFailure(result.error) }),
            })
          } else {
            // 面板流会随后推同一份状态；先按写入结果更新，避免等待一拍才看到角标变化。
            const target: WorktreeFacts = {
              request: pending ? null : { from: null },
              created: facts?.created ?? null,
            }
            worktreeOverride = { sessionId, baseline: facts ?? EMPTY_WORKTREE_FACTS, target }
            data.set({ actionPending: null, worktree: target })
          }
        } catch (error) {
          if (!actionResponseIsCurrent(sessionId, action)) {
            dropStaleActionResponse()
            return
          }
          data.set({
            actionPending: null,
            error: t('errActionFailed', { action: pending ? t('worktreeCancel') : t('worktreeTitle'), message: messageOf(error) }),
          })
        }
        syncRows()
        return
      }
      const team = data.getSnapshot().team
      const remote = agentTeamsRemote
      const setEnabled = remote?.setEnabled
      if (remote === undefined || typeof setEnabled !== 'function') {
        data.set({ error: t('errTeamUnavailable') })
        return
      }
      const next = !(team?.enabled ?? false)
      data.set({ actionPending: action, error: null })
      syncRows()
      try {
        const result = await setEnabled.call(remote, sessionId, next)
        // 同工作树：会话已经切走就不把团队状态 / 错误写进新会话。
        if (!actionResponseIsCurrent(sessionId, action)) {
          dropStaleActionResponse()
          return
        }
        if (!result.ok) {
          data.set({ actionPending: null, error: t('errTeamSaveFailed', { message: describeRemoteFailure(result.error) }) })
        } else {
          const target: TeamFacts = { enabled: next }
          teamOverride = { sessionId, baseline: team ?? EMPTY_TEAM_FACTS, target }
          data.set({ actionPending: null, team: target })
        }
      } catch (error) {
        if (!actionResponseIsCurrent(sessionId, action)) {
          dropStaleActionResponse()
          return
        }
        data.set({ actionPending: null, error: t('errTeamSaveFailed', { message: messageOf(error) }) })
      }
      syncRows()
    }

    /** 把当前步骤的候选重新投影进浮层（目录 / 当前选择变化时都走这里）。 */
    const projectPalette = (): void => {
      if (stage === 'efforts' && stageChoice !== null) {
        palette.sync(filterRows(
          effortRows(stageChoice, stageEfforts, data.getSnapshot().current),
          query.getSnapshot(),
        ))
        return
      }
      syncRows()
    }

    /** 关掉浮层并退回第一步（成功切换或外部关闭都走这里）。 */
    const closePalette = (): void => {
      paletteEpoch += 1
      palette.close()
      stage = 'models'
      stageChoice = null
      stageEfforts = []
      stageModelKey = null
      initialPlacement = null
      if (data.getSnapshot().stage !== 'models') data.set({ stage: 'models', stageModel: null })
    }

    /**
     * 切到左侧栏的某个入口（与点那枚侧栏按钮等价，走 `layout.selectPanel`）。
     *
     * 成功后关掉浮层，但**不**把焦点交还 composer —— 画面已经不在会话上了，抢焦点会把键盘
     * 塞进看不见的输入框。失败（面板在投影与确认之间被卸载 / `layout` 刚好断开）把原因留在
     * 浮层里，浮层不关，和模型切换失败同一个处理方式。
     * @param id - 入口对应的面板 id（也就是 `main` 槽的 key）。
     */
    const openPanel = (id: string): void => {
      const layout = layoutRemote
      if (layout === undefined) {
        data.set({ error: t('errPanelUnavailable') })
        return
      }
      try {
        layout.selectPanel(id as MainPanelId)
      } catch (error) {
        data.set({ error: t('errPanelOpen', { message: messageOf(error) }) })
        return
      }
      skipComposerFocus = true
      closePalette()
    }

    /**
     * 进入第二步：候选换成这个模型的思考等级，并选中目录里最大的一档。
     * @param choice - 选中的模型。
     * @param efforts - 这个模型公布的思考等级。
     * @param modelKey - 确认的那一行模型的稳定 key（退回时按它找回选中行）。
     */
    const enterEfforts = (choice: ModelChoice, efforts: readonly EffortChoice[], modelKey: string): void => {
      stage = 'efforts'
      stageChoice = choice
      stageEfforts = efforts
      stageModelKey = modelKey
      // 第二步是思考等级，不再是「落在当前模型上」那件事：补位只对模型列表有效。
      initialPlacement = null
      // 上一屏的词是拿来找模型的，留着会把思考等级过滤没了；进入第二步从没有筛选词开始。
      query.clear()
      const current = data.getSnapshot().current
      data.set({ stage: 'efforts', stageModel: { provider: choice.provider, model: choice.model }, error: null })
      palette.sync(filterRows(effortRows(choice, efforts, current), query.getSnapshot()))
      palette.open(() => {
        void confirmEffort()
      }, initialEffortIndex(efforts))
    }

    /** 确认模型行：这个模型公布了思考等级就进入第二步，否则直接切换。 */
    const confirmModel = async (): Promise<void> => {
      const snapshot = palette.getSnapshot()
      const index = clampIndex(snapshot.activeIndex, snapshot.entries.length)
      const row = index < 0 ? undefined : snapshot.entries[index]
      if (row === undefined) return
      const action = actionOfKey(row.key)
      if (action !== null) {
        await runQuickAction(action)
        return
      }
      const panelId = panelOfKey(row.key)
      if (panelId !== null) {
        openPanel(panelId)
        return
      }
      const choice = data.getSnapshot().choices.find((candidate) => choiceKey(candidate) === row.key)
      if (choice === undefined) return
      // 在 await 前记下这次确认属于哪一代浮层 / 哪条会话：等待期间用户关掉或重开浮层时，
      // 成功返回也不能把用户刚打开的那张关掉（同一会话里的正常成功不受影响）。
      const epoch = paletteEpoch
      const sessionId = data.getSnapshot().sessionId
      // 一份目录都没有时才等：不知道这个模型有没有思考等级，就不能贸然跳过第二步。
      // 已经有目录（哪怕正在后台刷新）就直接用上一次的读数 —— 刷新不该把 Enter 卡住。
      const state = data.getSnapshot()
      if (state.catalog.length === 0 && state.groups.length === 0
        && (state.catalogStatus === 'idle' || state.catalogStatus === 'loading')) {
        await loadCatalog()
      }
      // 等目录期间用户可能已经切会话或关掉/重开浮层：这次确认只属于发起时的会话与那一代浮层。
      if (epoch !== paletteEpoch || data.getSnapshot().sessionId !== sessionId) return
      const efforts = effortChoices(findCatalogModel(data.getSnapshot().catalog, choice), modelTexts)
      if (efforts.length === 0) {
        const selected = await selectChoice(choice)
        if (selected && epoch === paletteEpoch && data.getSnapshot().sessionId === sessionId) closePalette()
        return
      }
      enterEfforts(choice, efforts, row.key)
    }

    /** 确认思考等级行：把「模型 + 强度」一起写给 Host。 */
    const confirmEffort = async (): Promise<void> => {
      if (stage !== 'efforts' || stageChoice === null) return
      const snapshot = palette.getSnapshot()
      const index = clampIndex(snapshot.activeIndex, snapshot.entries.length)
      const effort = index < 0 ? undefined : stageEfforts[index]
      if (effort === undefined) return
      // 同 confirmModel：成功只关掉发起这次确认的那一代浮层。
      const epoch = paletteEpoch
      const sessionId = data.getSnapshot().sessionId
      const selected = await selectChoice(selectionOfEffort(stageChoice, effort))
      if (selected && epoch === paletteEpoch && data.getSnapshot().sessionId === sessionId) closePalette()
    }

    /** 第二步按 Esc：退回模型列表，并回到刚才确认的那一行。 */
    const backToModels = (): void => {
      if (stage !== 'efforts') return
      // 退回也是一代新的浮层：第二步在途的确认回来时不能再关掉这张列表。
      paletteEpoch += 1
      stage = 'models'
      stageChoice = null
      stageEfforts = []
      data.set({ stage: 'models', stageModel: null })
      syncRows()
      // 按稳定 key 找回来：进入第二步时清过筛选，用当时的候选下标会落到别的行上。
      const rows = palette.getSnapshot().entries
      const found = stageModelKey === null ? -1 : rows.findIndex((row) => row.key === stageModelKey)
      stageModelKey = null
      // 退回的是「刚才确认的那一行」，不是「当前模型」：用户已经选过一次，不再补位。
      initialPlacement = null
      palette.open(() => {
        void confirmModel()
      }, found >= 0 ? found : Math.max(0, firstModelRowIndex(rows)))
    }

    /** 打开浮层：总是从模型列表开始，对齐到「当前」那一行，并顺手刷新会话与目录。 */
    const openPalette = (): void => {
      // 重开就是新一代：上一次打开时在途的确认成功返回后不能关掉这一张。
      paletteEpoch += 1
      stage = 'models'
      stageChoice = null
      stageEfforts = []
      stageModelKey = null
      // 每次打开都从没有筛选词开始（上一次可能是带着词被 `Esc` 关掉的）。
      query.clear()
      data.set({ error: null, stage: 'models', stageModel: null })
      const sessionId = refreshSession()
      syncRows()
      const rows = palette.getSnapshot().entries
      const currentIndex = currentChoiceIndex(rows)
      let index = currentIndex
      // 没有「当前」模型时落在第一行模型上，不要把选中行停在快捷操作上导致回车误触。
      if (index < 0) index = firstModelRowIndex(rows)
      const openIndex = index < 0 ? 0 : index
      // 打开时还找不到「当前」模型（设置列表 / 目录 / 会话投影没到位，或它确实不在列表里），
      // 或者只找到目录的默认值、会话自己的选择还没到：记下当时的落点，数据晚到时由
      // {@link placeOnCurrentModel} 补到「当前」模型上。
      initialPlacement = {
        key: rows[openIndex]?.key ?? null,
        awaiting: currentIndex < 0 || data.getSnapshot().current === null,
      }
      palette.open(() => {
        void confirmModel()
      }, openIndex)
      if (sessionId === null) {
        data.set({ error: t('errNoSessionSwitch') })
      }
      // 有目录时这是一次后台刷新（不回落到 loading、去抖），确认模型不必等它回来。
      void loadCatalog()
    }

    /**
     * 整份替换设置里的列表。
     * @param next - 新列表。
     * @returns Host 是否接受。
     */
    const writeChoices = async (next: readonly ModelChoice[]): Promise<boolean> => {
      const entry = form
      if (entry === undefined) {
        data.set({ writeError: t('errSettingsUnavailable') })
        return false
      }
      data.set({ writing: true, writeError: null })
      try {
        const value = next.map((choice) => ({
          provider: choice.provider,
          model: choice.model,
          ...choice.reasoningEffort === undefined ? {} : { reasoningEffort: choice.reasoningEffort },
        }))
        // 上游 `SettingsPathOpView['value']` 是 `JsonValue`：可选字段在类型层是 `string | undefined`，
        // 但条件展开让它在值对象里缺席，运行期仍是合法 JSON，边界处一次性收窄。
        const ops: readonly SettingsPathOpView[] = [{ op: 'set', path: ['models'], value: value as unknown as JsonValue }]
        const accepted = await entry.mutate(ops)
        if (!accepted) data.set({ writeError: t('errSettingsRejected') })
        return accepted
      } catch (error) {
        data.set({ writeError: t('errSaveFailed', { message: messageOf(error) }) })
        return false
      } finally {
        data.set({ writing: false })
      }
    }

    const actions: SettingsActions = {
      // 设置页的刷新是用户手动发起的：跳过打开浮层用的新鲜度窗口，真正向 Host 要一次。
      loadCatalog: () => loadCatalog({ force: true }),
      async add(choice) {
        const current = data.getSnapshot().choices
        const next = addChoice(current, choice)
        if (next === current) return
        await writeChoices(next)
      },
      async remove(choice) {
        const current = data.getSnapshot().choices
        const next = removeChoice(current, choice)
        if (next === current) return
        await writeChoices(next)
      },
    }

    // 数据一变就重投影当前步骤的浮层行（设置里增删、目录加载完成、当前会话切换都会走到这里）。
    scope.effect(() => data.subscribe(projectPalette), `${name}: row projection`)
    // 输入框里每敲一下都重投影，选中行回到筛选后的第一行（词变了，原来那一行可能已经不在）。
    // 清空筛选则回到「当前」模型，和打开浮层时的落点一致；第二步（思考等级）仍从第一行开始。
    scope.effect(() => query.subscribe(() => {
      projectPalette()
      const snapshot = palette.getSnapshot()
      if (snapshot.entries.length === 0) return
      if (query.getSnapshot() === '' && stage === 'models') {
        const current = currentChoiceIndex(snapshot.entries)
        const firstModel = firstModelRowIndex(snapshot.entries)
        palette.select(current >= 0 ? current : firstModel >= 0 ? firstModel : 0)
        return
      }
      palette.select(0)
    }), `${name}: query`)
    // 关掉浮层就把键盘交还输入框。按 store 的「开 → 关」边沿统一收口，而不是在每条关闭路径
    // （Esc 直接 store.close()、切换成功后 closePalette()）各写一遍：两步之间退回 / 重开都不算关闭。
    scope.effect(() => {
      let open = palette.getSnapshot().open
      return palette.subscribe(() => {
        const next = palette.getSnapshot().open
        if (open && !next) {
          // 浮层已经关了：晚到的数据不该再把光标挪到别处。
          initialPlacement = null
          // 入口导航后的关闭不抢焦点（见 openPanel）：那一拍画面已经切到别的面板。
          if (skipComposerFocus) skipComposerFocus = false
          else focusComposer()
        }
        open = next
      })
    }, `${name}: composer focus after close`)
    scope.effect(installStyleTag, `${name}: styles`)

    // 固定行要先挂载，固定输入观察者才读得到它。
    scope.effect(() => {
      const command: ShortcutFixedCommand = {
        id: MODEL_SWITCH_ID,
        label: () => t('fixedLabel'),
        keys: modelSwitchKeys(platform),
        bindings: [MODEL_SWITCH_BINDING],
        group: 'application',
      }
      try {
        return shortcuts.registerFixed(command)
      } catch (error) {
        warn(`固定行注册失败（${command.keys.join('+')} 未占用）：`, error)
        // 没注册成功就没有要撤的东西；effect 契约要求交回一个清理函数，给个空动作。
        return () => {}
      }
    }, `${name}: model switch fixed row`)

    scope.effect(
      () => shortcuts.observeFixedInput((input) => {
        if (!ownedModelSwitch(shortcuts, platform, fixedGesture(input))) return
        // 先收归本插件，再开浮层：consume() 一调用，平台就不会把同一次组合键再执行一遍。
        consumeFixedInput(input)
        openPalette()
      }),
      `${name}: model switch key`,
    )

    // 全局捕获那一半：固定通道挂在 window 冒泡上，页面里任何一处 stopPropagation（终端、
    // 模态、编辑器）都会让它收不到。这里在 window 捕获阶段先判定，命中就吞掉这一按再开浮层；
    // 捕获先跑并 stopPropagation，固定通道收不到同一按，所以不会开两次。聚焦在 composer、
    // 设置页或终端里都一样生效。
    scope.effect(() => {
      if (typeof window === 'undefined') return () => {}
      const onKeydown = (event: KeyboardEvent): void => {
        if (event.type !== 'keydown') return
        if (!ownedModelSwitch(shortcuts, platform, keyGesture(event))) return
        event.preventDefault()
        event.stopPropagation()
        openPalette()
      }
      window.addEventListener('keydown', onKeydown, true)
      return () => window.removeEventListener('keydown', onKeydown, true)
    }, `${name}: model switch capture`)

    // 左侧栏入口：槽位注册变化与语言切换都要重读（`label` 可能是按 locale 现算的 thunk），
    // 当前面板换了只重投影行（角标跟着走）。`layout` 缺席时整族不出现，晚到也能补上。
    scope.effect(() => {
      const subscribe = slots.subscribe
      if (typeof subscribe !== 'function') return () => {}
      const listen = subscribe as unknown as (key: string, listener: () => void) => () => void
      return listen.call(slots, PANEL_SLOT, refreshPanels)
    }, `${name}: sidebar entries`)

    scope.effect(() => {
      if (locale === undefined || typeof locale.subscribe !== 'function') return () => {}
      return locale.subscribe(refreshPanels)
    }, `${name}: sidebar entry labels`)

    scope.inject(['layout'], (inner) => {
      const face = readLayout(inner)
      if (face === undefined) return
      layoutRemote = face
      refreshPanels()
      inner.effect(
        () => face.panelInfo.subscribe(() => syncRows()),
        `${name}: active panel`,
      )
      inner.effect(() => () => {
        if (layoutRemote !== face) return
        layoutRemote = undefined
        syncRows()
      }, `${name}: layout release`)
    })

    // 浮层：注册进 shell.overlay，等 ui-layout 声明该槽。
    scope.effect(() => {
      let disposeOverlay: (() => void) | undefined
      slots.inject('shell.overlay', () => {
        disposeOverlay = slots.register(
          {
            name: 'shell.overlay',
            id: name,
            order: 70,
            // 业务 props 只能由 inject 交出来：渲染器对条目做的是 jsx(entry.component, props)。
            inject: () => ({ store: palette, data, query, view: modelPaletteView, effortView: effortPaletteView, onBack: backToModels, t }),
          },
          ModelOverlay,
        )
        return () => {
          disposeOverlay?.()
          disposeOverlay = undefined
        }
      })
      return () => {
        disposeOverlay?.()
      }
    }, `${name}: model overlay`)

    // 设置页：注册进 settings.section（由 ui-settings-general 声明）。
    scope.effect(() => {
      let disposeSection: (() => void) | undefined
      slots.inject('settings.section', () => {
        disposeSection = slots.register(
          {
            name: 'settings.section',
            id: SETTINGS_SECTION_ID,
            order: SETTINGS_SECTION_ORDER,
            label: () => t('settingsLabel'),
            inject: () => ({ data, actions, t }),
          },
          ModelSettingsSection,
        )
        return () => {
          disposeSection?.()
          disposeSection = undefined
        }
      })
      return () => {
        disposeSection?.()
      }
    }, `${name}: model settings section`)

    // 设置文档晚到也能补上：configForms 一就位就读命名空间，并跟随它的快照。
    scope.inject(['configForms'], (inner) => {
      const forms = readConfigForms(inner)
      if (forms === undefined) return
      let entry: ConfigForm<unknown>
      try {
        entry = forms.get(CONFIG_ENTRY_ID)
      } catch (error) {
        warn(`读取设置命名空间失败：${messageOf(error)}`)
        return
      }
      form = entry
      inner.effect(() => () => {
        if (form !== entry) return
        form = undefined
        // 服务被撤下时不要把旧列表留在界面上：下一次打开浮层会读到一个空列表。
        refreshChoices()
      }, `${name}: config form release`)
      const publish = (): void => {
        refreshChoices()
      }
      publish()
      inner.effect(() => entry.subscribe(publish), `${name}: config form subscription`)
    })

    // 远程命名空间晚到也能补上：模型目录走 `remote.models`，模型选择走 `remote.session`。
    // 只 `scope.get('remote')` 不够 —— 命名空间是带 inject 守卫的生成访问器。
    scope.inject(['remote', 'remote.models'], (inner) => {
      const remote = readRemote(inner)
      const models = remote?.models
      if (models === undefined) return
      modelsRemote = models
      inner.effect(() => () => {
        if (modelsRemote !== models) return
        modelsRemote = undefined
        // 链路被撤下时别把旧目录当成可用：下一次打开浮层会重新走失败提示。
        data.set({
          catalogStatus: 'error',
          catalogRefreshing: false,
          catalogError: t('errCatalogDisconnected'),
        })
      }, `${name}: remote models release`)
      // 设置页/浮层可能先因为链路未就绪落到 error：链路一到就补拉一次。新链路可能换了一份
      // 目录（Host 换代），所以这一拉跳过去抖，不拿旧窗口里的读数当数。
      if (data.getSnapshot().catalogStatus !== 'ready') void loadCatalog({ force: true })
    })

    scope.inject(['remote', 'remote.session'], (inner) => {
      const remote = readRemote(inner)
      const session = remote?.session
      if (session === undefined) return
      sessionRemote = session
      inner.effect(() => () => {
        if (sessionRemote !== session) return
        sessionRemote = undefined
      }, `${name}: remote session release`)
    })

    // 工作树快捷操作走 forge 面板；链路晚到或没装 forge 时整行隐藏（没有 Git 检查就无从判断）。
    scope.inject(['remote', 'remote.forgePanel'], (inner) => {
      const remote = readRemote(inner)
      const panel = remote?.forgePanel
      if (panel === undefined) return
      forgePanelRemote = panel
      startForgeFollow(data.getSnapshot().sessionId)
      inner.effect(() => () => {
        if (forgePanelRemote !== panel) return
        forgePanelRemote = undefined
        forgePanelStream?.dispose()
        forgePanelStream = undefined
        forgePanelStreamSession = null
        worktreeOverride = null
        data.set({ actionPending: null, checkout: null, worktree: null })
        syncRows()
      }, `${name}: forge panel release`)
      syncRows()
    })

    // 团队协作快捷操作走 agentTeams；同样允许晚到，缺席时只是行上写明不可用。
    scope.inject(['remote', 'remote.agentTeams'], (inner) => {
      const remote = readRemote(inner)
      const agentTeams = remote?.agentTeams
      if (agentTeams === undefined) return
      agentTeamsRemote = agentTeams
      inner.effect(() => () => {
        if (agentTeamsRemote !== agentTeams) return
        agentTeamsRemote = undefined
        teamOverride = null
        data.set({ actionPending: null, team: null })
        syncRows()
      }, `${name}: agent teams release`)
      syncRows()
    })

    // 会话目录晚到也能补上：主视图会话与 `modelSelection` 投影都从这里来。
    scope.inject(['sessions'], (inner) => {
      const sessions = readSessions(inner)
      if (sessions === undefined) return
      refreshSession()
      if (typeof sessions.list.subscribe === 'function') {
        inner.effect(() => sessions.list.subscribe(refreshSession), `${name}: session selection`)
      }
    })

    // 首次读：configForms 若比本插件晚到位，这里先落一个「不可用」，等子 fiber 再改。
    refreshChoices()
  })
}

/** 测试与产物检查用的再导出：组件与浮层文案仍从入口取。 */
export { ModelOverlay, ModelSettingsSection } from './components.tsx'
export type { OverlayProps, SettingsActions, SettingsProps } from './components.tsx'
export {
  EFFORT_VIEW,
  MODEL_VIEW,
  PALETTE_OPTION_ATTR,
  PALETTE_QUERY_ATTR,
  PALETTE_ROOT_ATTR,
  SETTINGS_ROOT_ATTR,
  countLabel,
  effortView,
  listDomId,
  modelView,
  optionDomId,
  paletteCountLabel,
} from './views.ts'
