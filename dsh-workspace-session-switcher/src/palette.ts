/**
 * 快速切换浮层的纯状态层:固定分页、页内循环、翻页时的页内位置保留,以及浮层自己那份可变状态。
 *
 * 两条浮层(工作区 / 会话)共用这一份:状态只关心「候选数组 + 选中下标 + 页号」,候选元素的形状由
 * 渲染方决定(本插件里两张浮层都用 {@link PaletteRow}),`createPaletteStore` 的泛型参数就是它。
 *
 * 一页固定列出 {@link PAGE_SIZE} 行:第 1 页是 1–10,第 2 页是 11–20,末页只显示余下的项。
 * `↑` / `↓` 只在当前页内首尾循环;`←` / `→` 翻一整页并保留页内相对位置,目标页不足时夹到末项。
 * 到首页 / 末页继续翻页时停住(不环状回头)。
 *
 * 这里不碰 React(连类型也不 import)、不碰 DOM、也不读任何上游服务 —— `client.ts` 把上游快照
 * 喂进来、把动作接出去,所以这一层可以在没有任何前端依赖的 Node 里被直接加载,测试直接驱动规则。
 * 上游只以 `import type` 出现(擦除后不留下任何运行时依赖)。
 *
 * 候选顺序就是传进来的顺序:上游 Workspace 控制器的 `list` 快照已经是宿主的持久显示顺序
 * (`follow()` 的 order 增量跟随它),也就是左侧栏 Workspace 分组的顺序;会话候选的顺序由
 * `sessions.ts` 按左侧栏的「单列表 + 最近更新 + 隐藏已归档」投影。
 */
import type { ShortcutBinding, ShortcutGesture, ShortcutPlatform } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/client'

/** 浮层一页最多列出的行数;更多候选用 ← / → 翻页。 */
export const PAGE_SIZE = 10

/** 工作区浮层的固定行 id(占用 `⌘⌥M` / `Ctrl+Alt+M`,并出现在快捷键目录里)。 */
export const QUICK_SWITCH_ID = 'dsh-workspace-quick-switch.quick-switch'

/** 会话浮层的固定行 id(占用 `⌘⌥I` / `Ctrl+Alt+I`,并出现在快捷键目录里)。 */
export const SESSION_SWITCH_ID = 'dsh-workspace-quick-switch.session-switch'

/**
 * 工作区浮层的逻辑组合:`primary+alt+M`。
 *
 * `primary` 是注册表认的逻辑主修饰键:macOS 上展开成 `meta`(`⌘⌥M`),Windows/Linux 上
 * 展开成 `control`(`Ctrl+Alt+M`)——同一份声明,两端各是各的键。
 */
export const QUICK_SWITCH_BINDING = {
  code: 'KeyM',
  modifiers: ['primary', 'alt'],
} as const satisfies ShortcutBinding

/** 会话浮层的逻辑组合:`primary+alt+I`(macOS `⌘⌥I`,Windows/Linux `Ctrl+Alt+I`)。 */
export const SESSION_SWITCH_BINDING = {
  code: 'KeyI',
  modifiers: ['primary', 'alt'],
} as const satisfies ShortcutBinding

/** `primary` 在给定平台上展开成的物理修饰键。 */
export function primaryModifier(platform: ShortcutPlatform): 'meta' | 'control' {
  return platform === 'macos' ? 'meta' : 'control'
}

/**
 * 固定行在给定平台上显示的键帽。
 *
 * 固定行目录的 `keys` 是直接给 UI 用的标签(注册表只规范化 `bindings`、不动 `keys`),
 * 所以要自己按平台把 `primary` 落成 `⌘`(macOS)或 `Ctrl`(其它平台)。
 * @param platform - 接收输入的设备平台。
 * @returns 固定行的三个键帽。
 */
export function quickSwitchKeys(platform: ShortcutPlatform): string[] {
  return platform === 'macos' ? ['⌘', '⌥', 'M'] : ['Ctrl', 'Alt', 'M']
}

/**
 * 会话浮层固定行的键帽(与 {@link quickSwitchKeys} 同一套平台规则)。
 * @param platform - 接收输入的设备平台。
 * @returns 固定行的三个键帽。
 */
export function sessionSwitchKeys(platform: ShortcutPlatform): string[] {
  return platform === 'macos' ? ['⌘', '⌥', 'I'] : ['Ctrl', 'Alt', 'I']
}

/**
 * 这次按键是否就是给定逻辑组合在给定平台上的物理形态。
 *
 * 要求修饰键集合**完全相等**:`primary` 落成 `meta`(macOS)或 `control`(其余),
 * `alt` / `shift` 原样;多按或漏按任何一个都不算。
 * @param platform - 接收输入的设备平台。
 * @param binding - 固定行声明的逻辑组合。
 * @param gesture - 按键事实。
 * @returns 完全匹配时为 true。
 */
export function bindingPress(
  platform: ShortcutPlatform,
  binding: ShortcutBinding,
  gesture: ShortcutGesture,
): boolean {
  if (gesture.code !== binding.code) return false
  const wanted = new Set(binding.modifiers.map((modifier) => (modifier === 'primary' ? primaryModifier(platform) : modifier)))
  for (const modifier of ['control', 'alt', 'shift', 'meta'] as const) {
    if ((gesture[modifier] === true) !== wanted.has(modifier)) return false
  }
  return true
}

/**
 * 这次按键是否就是工作区浮层固定行在给定平台上占用的物理组合(`⌘⌥M` / `Ctrl+Alt+M`)。
 * @param platform - 接收输入的设备平台。
 * @param gesture - 按键事实。
 * @returns 完全匹配时为 true。
 */
export function quickSwitchPress(platform: ShortcutPlatform, gesture: ShortcutGesture): boolean {
  return bindingPress(platform, QUICK_SWITCH_BINDING, gesture)
}

/**
 * 这次按键是否就是会话浮层固定行在给定平台上占用的物理组合(`⌘⌥I` / `Ctrl+Alt+I`)。
 * @param platform - 接收输入的设备平台。
 * @param gesture - 按键事实。
 * @returns 完全匹配时为 true。
 */
export function sessionSwitchPress(platform: ShortcutPlatform, gesture: ShortcutGesture): boolean {
  return bindingPress(platform, SESSION_SWITCH_BINDING, gesture)
}

/**
 * 浮层里的一行 —— 工作区与会话共用这一份视图模型。
 *
 * `key` 是稳定身份(工作区 id / 会话 id),`title` 是主标题,`subtitle` 是第二行(路径 /
 * 「工作区 · 相对时间」);`current` 由渲染方画成「当前」角标,`badges` 是其余角标
 * (置顶 / 进行中之类),顺序即渲染顺序。
 */
export interface PaletteRow {
  readonly key: string
  readonly title: string
  readonly subtitle: string
  readonly current?: boolean
  readonly badges?: readonly string[]
}

/**
 * 一张浮层的静态文案。
 *
 * 两个浮层共用同一个组件,差异只在这份文案与候选来源上:工作区浮层的确认动作是「打开该
 * 工作区顺序第一的会话」,会话浮层是「打开选中的会话」。
 */
export interface PaletteView {
  /** 浮层标识(槽位注册 id)。 */
  readonly id: string
  /** 行 DOM id 的前缀;必须是合法的 CSS 标识符(`#…` 选择器要用它)。 */
  readonly domId: string
  /** 根节点的 DOM 标记属性名。 */
  readonly rootAttr: string
  /** 面板标题。 */
  readonly title: string
  /** 计数单位,如「个工作区」「个会话」。 */
  readonly unit: string
  /** 没有候选时标题右侧的文案。 */
  readonly emptyCount: string
  /** 空态主文案。 */
  readonly emptyHint: string
  /** 列表的 aria-label。 */
  readonly listLabel: string
  /** 底栏的确认提示,如「Enter 打开第一个会话」。 */
  readonly enterHint: string
}

/**
 * 浮层状态快照。
 *
 * `entries` 由渲染方从上游快照投影而来(工作区见 `paletteEntries`,会话见 `sessions.ts`),
 * **是全部候选**、不截断;`activeIndex` 是选中行在 `entries` 里的下标(`entries` 为空时固定为
 * -1);`offset` 是当前页第一行在 `entries` 里的下标 —— 始终是 {@link PAGE_SIZE} 的整数倍,
 * 末页不足一页时只显示余下的项(第 11 项起头时显示 11–20,而不是 2–11 这样的跨页窗口)。
 * `binding` 是本次打开时的动作:Enter / 点击都执行它(工作区是「打开该工作区顺序第一的
 * 会话」,会话是「打开选中的会话」)。
 *
 * 泛型参数是候选行的类型:store 只按长度与下标工作,不读候选的字段。
 */
export interface PaletteState<T = PaletteRow> {
  readonly open: boolean
  readonly entries: readonly T[]
  readonly activeIndex: number
  readonly offset: number
  readonly binding: (() => void) | null
}

/** 浮层状态的动作面。 */
export interface PaletteStore<T = PaletteRow> {
  /** 当前快照;引用在未变化时保持稳定。 */
  getSnapshot(): PaletteState<T>
  /** 订阅状态变化;返回退订函数。 */
  subscribe(listener: () => void): () => void
  /** 打开浮层;`index` 指定初始选中行(默认第一行)。 */
  open(binding: () => void, index?: number): void
  /** 关闭浮层并清掉动作。 */
  close(): void
  /** 选中某一行并开在它所在的页;越界时收敛到最近的边界。 */
  select(index: number): void
  /**
   * 在当前页内移动选中行(`delta` 为 ±1),到页首 / 页尾时绕回本页另一端,不跨页。
   * 没有候选时不动。
   */
  move(delta: number): void
  /**
   * 翻页(`delta` 为 ±1),到首页 / 末页停住;新页选中与当前行相同页内位置的那一项,
   * 目标页不足该位置时夹到末项。
   */
  turn(delta: number): void
  /** 同步渲染方投影出来的候选;选中下标越出候选范围时退回第一行,当前页跟着重新对齐。 */
  sync(entries: readonly T[]): void
}

/**
 * 投影浮层候选:整份工作区按给定顺序排出(不截断),并把「当前工作区」标出来。
 *
 * 一页放 {@link PAGE_SIZE} 行,当前页切片由 {@link windowSlice} 在渲染时做 —— 候选本身保留
 * 完整长度,滚轮与 ← / → 才能翻到后面的工作区。
 * @param workspaces - 上游工作区,已经是左侧栏显示顺序。
 * @param activeId - 当前会话所属的工作区 id;没有则为 undefined。
 * @returns 浮层候选行。
 */
export function paletteEntries(
  workspaces: readonly WorkspaceView[],
  activeId: string | undefined,
): PaletteRow[] {
  return workspaces.map((workspace) => {
    const matched = activeId !== undefined && activeId !== '' && workspace.workspaceId === activeId
    return {
      key: workspace.workspaceId,
      title: workspace.title,
      subtitle: workspace.path,
      ...matched ? { current: true } : {},
    }
  })
}

/**
 * 「当前」那一条候选的下标(浮层打开时的初始选中行)。
 * @param entries - 浮层候选。
 * @returns 下标;没有带 `current` 的候选时为 -1。
 */
export function currentRowIndex(entries: readonly PaletteRow[]): number {
  return entries.findIndex((entry) => entry.current === true)
}

/**
 * 一个下标在给定长度里是否合法(0 ≤ index < length)。
 * @param index - 待检验的下标。
 * @param length - 候选数量。
 * @returns 合法时为 true。
 */
export function inRange(index: number, length: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < length
}

/**
 * 把下标收进合法范围:非整数取 0,越界取最近的边界;空候选固定为 -1。
 * @param index - 待收敛的下标。
 * @param length - 候选数量。
 * @returns 合法下标,或空候选时的 -1。
 */
export function clampIndex(index: number, length: number): number {
  if (length <= 0) return -1
  if (!Number.isInteger(index)) return 0
  if (index < 0) return 0
  if (index >= length) return length - 1
  return index
}

/** 把页大小收成非负整数;0 表示没有可分页的窗口。 */
function pageSpan(size: number): number {
  return Number.isFinite(size) ? Math.max(0, Math.trunc(size)) : 0
}

/**
 * 候选一共分几页;空候选或页大小非正时为 0。
 * @param length - 候选数量。
 * @param size - 一页几行。
 * @returns 页数。
 */
export function pageCount(length: number, size: number = PAGE_SIZE): number {
  if (!Number.isFinite(length) || length <= 0) return 0
  const span = pageSpan(size)
  if (span === 0) return 0
  return Math.ceil(Math.trunc(length) / span)
}

/**
 * 某个下标所在页的页首下标;下标无效或页大小为 0 时回退 0。
 * @param index - 候选下标(0 起)。
 * @param length - 候选数量。
 * @param size - 一页几行。
 * @returns 页首下标,始终是页大小的整数倍。
 */
export function pageOffset(index: number, length: number, size: number = PAGE_SIZE): number {
  const span = pageSpan(size)
  if (!inRange(index, length) || span === 0) return 0
  return Math.floor(index / span) * span
}

/**
 * 页内步进:从 `activeIndex` 走 `delta` 步,只在它所在的那一页里首尾绕回,不跨页。
 * @param activeIndex - 当前下标(可以是 -1/越界,按 `clampIndex` 收敛)。
 * @param delta - 位移,通常为 ±1。
 * @param length - 候选数量。
 * @param size - 一页几行。
 * @returns 新下标;没有候选时为 -1。
 */
export function stepIndex(
  activeIndex: number,
  delta: number,
  length: number,
  size: number = PAGE_SIZE,
): number {
  if (length <= 0) return -1
  const span = pageSpan(size)
  if (span === 0) return clampIndex(activeIndex, length)
  const current = clampIndex(activeIndex, length)
  const start = Math.floor(current / span) * span
  const pageLength = Math.min(span, length - start)
  const steps = Number.isFinite(delta) ? Math.trunc(delta) : 1
  return start + ((current - start + steps) % pageLength + pageLength) % pageLength
}

/**
 * 窗口能到的最大页首下标(最后一页的起点;末页不足一页也不回退凑满)。
 *
 * 候选不足一页或为空时固定为 0。
 * @param length - 候选数量。
 * @param size - 一页几行。
 * @returns 最大页首下标。
 */
export function maxOffset(length: number, size: number = PAGE_SIZE): number {
  const count = pageCount(length, size)
  if (count === 0) return 0
  return (count - 1) * pageSpan(size)
}

/**
 * 把窗口起点收进合法范围并对齐到页首:非整数 / 负数取 0,越界收到最后一页的页首。
 * @param offset - 待收敛的起点。
 * @param length - 候选数量。
 * @param size - 一页几行。
 * @returns 合法页首下标。
 */
export function clampOffset(offset: number, length: number, size: number = PAGE_SIZE): number {
  return pageOffset(clampIndex(offset, length), length, size)
}

/**
 * 当前页在候选里的那一段(渲染一页用它)。
 * @param entries - 全部候选。
 * @param offset - 页首下标(越界按 `clampOffset` 收敛)。
 * @param size - 一页几行。
 * @returns 这一页的候选;末页不足一页时只剩余下的项。
 */
export function windowSlice<T>(entries: readonly T[], offset: number, size: number = PAGE_SIZE): T[] {
  const span = pageSpan(size)
  if (span === 0) return []
  const start = clampOffset(offset, entries.length, size)
  return entries.slice(start, start + span)
}

/** 空状态:关闭、没有候选、没有动作。 */
function emptyState<T>(): PaletteState<T> {
  return { open: false, entries: [], activeIndex: -1, offset: 0, binding: null }
}

/**
 * 造一个浮层状态存储。
 *
 * 通知按微任务批量合并:同一拍里的多次写入只通知一次,订阅者读到的永远是最后一次写入
 * 之后的快照(React 的 useSyncExternalStore 正是这样消费)。
 * @returns 存储。
 */
export function createPaletteStore<T = PaletteRow>(): PaletteStore<T> {
  let state: PaletteState<T> = emptyState<T>()
  const listeners = new Set<() => void>()
  let notifyScheduled = false

  const notify = (): void => {
    if (notifyScheduled) return
    notifyScheduled = true
    queueMicrotask(() => {
      notifyScheduled = false
      for (const listener of [...listeners]) listener()
    })
  }

  const commit = (next: PaletteState<T>): void => {
    state = next
    notify()
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    open(binding, index) {
      const wanted = index === undefined ? 0 : index
      const activeIndex = clampIndex(wanted, state.entries.length)
      // 打开时选中行可能落在后面(当前会话是第 90 个):直接开在它所在的那一页。
      const offset = pageOffset(activeIndex, state.entries.length)
      commit({ ...state, open: true, binding, activeIndex, offset })
    },
    close() {
      commit({ ...state, open: false, binding: null })
    },
    select(index) {
      const activeIndex = clampIndex(index, state.entries.length)
      const offset = pageOffset(activeIndex, state.entries.length)
      if (activeIndex === state.activeIndex && offset === state.offset) return
      commit({ ...state, activeIndex, offset })
    },
    move(delta) {
      if (state.entries.length === 0) return
      // 只在当前页内首尾绕回,不换页。
      const activeIndex = stepIndex(state.activeIndex, delta, state.entries.length)
      const offset = pageOffset(activeIndex, state.entries.length)
      if (activeIndex === state.activeIndex && offset === state.offset) return
      commit({ ...state, activeIndex, offset })
    },
    turn(delta) {
      const length = state.entries.length
      if (length === 0) return
      const count = pageCount(length)
      if (count <= 1) return
      const steps = Number.isFinite(delta) ? Math.trunc(delta) : 1
      if (steps === 0) return
      const current = clampIndex(state.activeIndex, length)
      const currentPage = Math.floor(current / PAGE_SIZE)
      const targetPage = Math.min(count - 1, Math.max(0, currentPage + steps))
      if (targetPage === currentPage) return
      const offset = targetPage * PAGE_SIZE
      // 保留页内相对位置(第几项);目标页不足时夹到它的最后一项,后续翻页从新位置继续。
      const local = current - currentPage * PAGE_SIZE
      const targetLength = Math.min(PAGE_SIZE, length - offset)
      const activeIndex = offset + Math.min(local, targetLength - 1)
      commit({ ...state, offset, activeIndex })
    },
    sync(entries) {
      const keep = inRange(state.activeIndex, entries.length)
      const activeIndex = keep ? state.activeIndex : entries.length > 0 ? 0 : -1
      // 选中下标保留时落在它现在所在的页;下标失效时回到第一页第一项。
      const offset = pageOffset(activeIndex, entries.length)
      commit({ ...state, entries, activeIndex, offset })
    },
  }
}
