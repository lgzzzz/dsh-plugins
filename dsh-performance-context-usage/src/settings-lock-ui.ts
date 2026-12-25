/**
 * 浏览器半部：把设置页「性能与用量」行的下拉选项按钮禁用。
 *
 * 宿主半部（包根 `settings-lock.ts`）持续把 `ui-chat.performanceUsage` 回写成
 * `detailed`；这里负责让设置页上的对应控件表现为不可操作（不隐藏行），停用插件后恢复可编辑。
 *
 * 定位只依赖结构，不依赖本地化文案或 CSS Module 的哈希类名：
 *
 *   - 设置显示分组槽容器：`[data-slot="settings.general.group.display.item"]`；
 *   - 其直接子元素里带 `[data-slot-item]`、且 `data-plugin="@deepseek-ai/dsh-client-ui-chat"`
 *     的项：上游 `ui-chat` 在这个槽里恰好注册两行——`transcript-view`（3 个
 *     `button[aria-haspopup="menu"]`）与 `performance-usage`（1 个）；
 *   - 其中恰好 1 个选项按钮的项就是 `performance-usage`。同槽的 `permission` /
 *     `action-cards` / `developer-tools` 来自其它包（`data-plugin` 不同），
 *     `transcript-view` 的 3 个按钮留给 `dsh-turn-process-display-control` 的锁；`link-opening`
 *     在 interaction 槽，也不在候选内。
 *
 * 命中后：若菜单已经打开（`aria-expanded="true"`）先点一次收起，再设置 `disabled`
 * （property + attribute）与 `data-dsh-stats-ttft-settings-locked` 标记；用
 * `installStyleTag` 注入一条小样式（锁定的按钮 cursor: default、降低不透明度）。
 * `document` 捕获阶段监听 click 作为 React 重渲染间隙的兜底；`MutationObserver`
 * 观察整棵文档，按 ~16ms 合并后重跑同步（设置页打开 / 重渲染 / 多视图都覆盖）。
 * 卸载时断开观察、清定时器、移除监听与样式，对仍连接的已标记按钮移除 disabled 与标记。
 */
import { installStyleTag } from './style-tag.ts'
import type { StyleDocumentLike } from './style-tag.ts'
import { name } from './runtime.ts'

/** 设置页显示分组槽的槽键。 */
export const DISPLAY_SLOT_KEY = 'settings.general.group.display.item'

/** 槽容器选择器。 */
export const DISPLAY_SLOT_SELECTOR = `[data-slot="${DISPLAY_SLOT_KEY}"]`

/** 槽位渲染器给每个条目锚点加的直接子包装属性。 */
export const SLOT_ITEM_ATTRIBUTE = 'data-slot-item'

/** 槽位渲染器给每个条目锚点写的提供方包名属性。 */
export const PLUGIN_ATTRIBUTE = 'data-plugin'

/** 上游 `ui-chat` 的包名（loader 条目名，写进 `data-plugin`）。 */
export const CHAT_PLUGIN_ID = '@deepseek-ai/dsh-client-ui-chat'

/** 兼容按短包名写入 `data-plugin` 的测试 / 开发组合。 */
export const CHAT_PLUGIN_IDS: readonly string[] = [CHAT_PLUGIN_ID, 'dsh-client-ui-chat']

/** 上游 `PreferenceRow` 的选项按钮选择器（`aria-haspopup="menu"`）。 */
export const OPTION_BUTTON_SELECTOR = 'button[aria-haspopup="menu"]'

/** `performance-usage` 行里应有的选项按钮数（`PerformanceUsageRow` 只有 1 个 `PreferenceRow`）。 */
export const PERFORMANCE_USAGE_BUTTONS = 1

/** 本插件加在锁定按钮上的标记属性。 */
export const LOCK_ATTRIBUTE = 'data-dsh-stats-ttft-settings-locked'

/** 注入的样式：锁定的按钮不再显示可点的手势，并降低不透明度。 */
export const LOCK_CSS = `[${LOCK_ATTRIBUTE}] { cursor: default; opacity: 0.55; }`

/** MutationObserver 回调的合并间隔（毫秒，约一帧）。 */
export const SYNC_DELAY_MS = 16

/** 测试接缝：元素的最小形状。 */
export interface SettingsLockElement {
  readonly parent?: SettingsLockElement | null
  readonly children?: ArrayLike<SettingsLockElement>
  readonly isConnected?: boolean
  disabled?: boolean
  getAttribute?(name: string): string | null
  hasAttribute?(name: string): boolean
  setAttribute?(name: string, value: string): void
  removeAttribute?(name: string): void
  querySelectorAll?(selector: string): ArrayLike<SettingsLockElement>
  click?(): void
  closest?(selector: string): unknown
}

/** 测试接缝：window 上用到的最小形状。 */
export interface SettingsLockWindow {
  readonly MutationObserver?: unknown
  readonly setTimeout?: (handler: () => void, timeout?: number) => unknown
  readonly clearTimeout?: (id: unknown) => void
}

/** 测试接缝：document 的最小形状。 */
export interface SettingsLockDocument {
  readonly documentElement?: SettingsLockElement | null
  readonly head?: unknown
  readonly defaultView?: SettingsLockWindow | null
  querySelectorAll?(selector: string): ArrayLike<SettingsLockElement>
  createElement?(tag: string): unknown
  addEventListener?(type: string, listener: (event: unknown) => void, capture?: boolean): void
  removeEventListener?(type: string, listener: (event: unknown) => void, capture?: boolean): void
}

interface ObserverLike {
  observe(target: unknown, options: Record<string, unknown>): void
  disconnect(): void
}

type ObserverCtor = new (callback: () => void) => ObserverLike

function hasAttribute(element: SettingsLockElement, name: string): boolean {
  try {
    return element.hasAttribute?.(name) === true
  } catch {
    return false
  }
}

function getAttribute(element: SettingsLockElement, name: string): string | null {
  try {
    return element.getAttribute?.(name) ?? null
  } catch {
    return null
  }
}

/** 该槽项是否由上游 `ui-chat` 提供（`data-plugin` 写的是 loader 条目名 / 包名）。 */
function isChatItem(item: SettingsLockElement): boolean {
  const plugin = getAttribute(item, PLUGIN_ATTRIBUTE)
  return plugin !== null && CHAT_PLUGIN_IDS.includes(plugin)
}

/**
 * 找出需要禁用的「性能与用量」选项按钮。
 *
 * 只看结构：display 槽的直接子 `[data-slot-item]` 里，`data-plugin` 为上游 `ui-chat`
 * 且恰好有 1 个 `button[aria-haspopup="menu"]` 的项就是 `performance-usage`。
 * 同槽里同一插件还有 3 个按钮的 `transcript-view` 行（留给 turn-process-control），
 * 其它插件的单按钮行（permission 等）因 `data-plugin` 不同而不命中。一个槽里若出现
 * 多行 ui-chat 单按钮项，视为结构歧义并跳过该槽，避免误锁别的行。
 * @param doc - 目标文档。
 * @returns 命中项里的按钮列表。
 */
export function findPerformanceUsageButtons(doc: SettingsLockDocument): SettingsLockElement[] {
  const found: SettingsLockElement[] = []
  if (typeof doc.querySelectorAll !== 'function') return found
  let slots: ArrayLike<SettingsLockElement>
  try {
    slots = doc.querySelectorAll(DISPLAY_SLOT_SELECTOR)
  } catch {
    return found
  }
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]
    const children = slot?.children
    if (children === undefined || children === null) continue
    const candidates: SettingsLockElement[] = []
    for (let j = 0; j < children.length; j++) {
      const item = children[j]
      if (item === undefined || item === null) continue
      if (!hasAttribute(item, SLOT_ITEM_ATTRIBUTE)) continue
      if (!isChatItem(item)) continue
      if (typeof item.querySelectorAll !== 'function') continue
      let buttons: ArrayLike<SettingsLockElement>
      try {
        buttons = item.querySelectorAll(OPTION_BUTTON_SELECTOR)
      } catch {
        continue
      }
      if (buttons.length !== PERFORMANCE_USAGE_BUTTONS) continue
      const button = buttons[0]
      if (button !== undefined && button !== null) candidates.push(button)
    }
    if (candidates.length === 1) found.push(candidates[0])
  }
  return found
}

/** 从事件目标解析出 `button[aria-haspopup="menu"]`；目标可能是按钮里的 svg 等子节点。 */
function resolveOptionButton(target: unknown): SettingsLockElement | null {
  if (target === null || typeof target !== 'object') return null
  const node = target as SettingsLockElement & { tag?: string; tagName?: string }
  if (typeof node.closest === 'function') {
    try {
      const hit = node.closest(OPTION_BUTTON_SELECTOR)
      if (hit !== null && hit !== undefined && typeof hit === 'object') return hit as SettingsLockElement
    } catch {
      // 落到父链回溯。
    }
  }
  let current: SettingsLockElement | null | undefined = node
  while (current !== null && current !== undefined) {
    const tag = (current as { tag?: string; tagName?: string }).tag
      ?? (current as { tagName?: string }).tagName
    if (typeof tag === 'string' && tag.toLowerCase() === 'button') {
      if (getAttribute(current, 'aria-haspopup') === 'menu') return current
    }
    current = current.parent ?? null
  }
  return null
}

/** 按钮是否属于 display 槽下、`data-plugin` 为 ui-chat 且恰好 1 个选项按钮的项。 */
function isPerformanceUsageButton(button: SettingsLockElement): boolean {
  let item: SettingsLockElement | null | undefined = button.parent ?? null
  while (item !== null && item !== undefined && !hasAttribute(item, SLOT_ITEM_ATTRIBUTE)) {
    item = item.parent ?? null
  }
  if (item === null || item === undefined) return false
  if (!isChatItem(item)) return false
  const slot = item.parent ?? null
  if (slot === null || slot === undefined) return false
  if (getAttribute(slot, 'data-slot') !== DISPLAY_SLOT_KEY) return false
  if (typeof item.querySelectorAll !== 'function') return false
  try {
    const buttons = item.querySelectorAll(OPTION_BUTTON_SELECTOR)
    return buttons.length === PERFORMANCE_USAGE_BUTTONS && buttons[0] === button
  } catch {
    return false
  }
}

/** 没有 `isConnected` 的测试接缝按仍连接处理；真实 DOM 总是布尔值。 */
function isStillConnected(element: SettingsLockElement): boolean {
  return typeof element.isConnected === 'boolean' ? element.isConnected : true
}

/** 撤掉本插件对单个按钮做的禁用与标记（卸载 / 不再命中时）。 */
function restoreButton(button: SettingsLockElement): void {
  try {
    if (button.disabled === true || hasAttribute(button, 'disabled')) {
      try {
        button.disabled = false
      } catch {
        // 只读属性：忽略，继续尝试移除 attribute。
      }
      button.removeAttribute?.('disabled')
    }
    if (hasAttribute(button, LOCK_ATTRIBUTE)) button.removeAttribute?.(LOCK_ATTRIBUTE)
  } catch {
    // 受限 DOM：忽略单个按钮的清理失败。
  }
}

/**
 * 安装设置页锁定 UI。
 * @param doc - 目标文档；默认取全局 `document`，不存在时返回空卸载函数。
 * @returns 卸载函数（`ctx.effect` 的清理）。
 */
export function installSettingsLockUi(
  doc: SettingsLockDocument | undefined = typeof document === 'undefined'
    ? undefined
    : document as unknown as SettingsLockDocument,
): () => void {
  if (doc === undefined || doc === null) return () => {}
  const view = doc.defaultView ?? undefined
  const Observer = (view?.MutationObserver
    ?? (globalThis as { MutationObserver?: unknown }).MutationObserver) as ObserverCtor | undefined
  const setTimer = (view?.setTimeout ?? setTimeout) as (handler: () => void, timeout?: number) => unknown
  const clearTimerFn = (view?.clearTimeout ?? clearTimeout) as (id: unknown) => void

  const tracked = new Set<SettingsLockElement>()
  let disposed = false
  let timer: unknown
  let observer: ObserverLike | undefined
  /** 正在由本插件程序化点击收起菜单时放行一次 click。 */
  let bypass = 0

  const removeStyle = (() => {
    try {
      return installStyleTag(doc as unknown as StyleDocumentLike, name, LOCK_CSS)
    } catch {
      return () => {}
    }
  })()

  const schedule = (): void => {
    if (disposed || timer !== undefined) return
    timer = setTimer(() => {
      timer = undefined
      sync()
    }, SYNC_DELAY_MS)
  }

  const lockButton = (button: SettingsLockElement): void => {
    // 安装前菜单已打开：先点一次收起（React onClick 切回 open=false），再禁用。
    // 已经标记过的按钮不再重复点，避免重同步时把菜单反复开关。
    if (!hasAttribute(button, LOCK_ATTRIBUTE) && getAttribute(button, 'aria-expanded') === 'true') {
      bypass += 1
      try {
        button.click?.()
      } catch {
        // 合成点击失败不影响后面的禁用。
      } finally {
        bypass -= 1
      }
    }
    if (button.disabled !== true) {
      try {
        button.disabled = true
      } catch {
        // 只读属性：继续补 attribute。
      }
    }
    if (!hasAttribute(button, 'disabled')) {
      try {
        button.setAttribute?.('disabled', '')
      } catch {
        // 受限 DOM：忽略。
      }
    }
    if (!hasAttribute(button, LOCK_ATTRIBUTE)) {
      try {
        button.setAttribute?.(LOCK_ATTRIBUTE, '')
      } catch {
        // 受限 DOM：忽略。
      }
    }
    tracked.add(button)
  }

  const sync = (): void => {
    if (disposed) return
    let targets: SettingsLockElement[]
    try {
      targets = findPerformanceUsageButtons(doc)
    } catch {
      return
    }
    const targetSet = new Set(targets)
    // 不再命中（或已被 React 换掉）的按钮：恢复可编辑并停止跟踪。
    for (const button of Array.from(tracked)) {
      if (targetSet.has(button)) continue
      tracked.delete(button)
      restoreButton(button)
    }
    // 命中的按钮：每次同步都确保 disabled / 标记仍在（React 重渲染会重置属性）。
    for (const button of targets) lockButton(button)
  }

  const onClick = (event: unknown): void => {
    if (disposed || bypass > 0) return
    if (event === null || typeof event !== 'object') return
    const record = event as {
      target?: unknown
      preventDefault?: () => void
      stopPropagation?: () => void
    }
    const button = resolveOptionButton(record.target)
    if (button === null) return
    if (!isPerformanceUsageButton(button)) return
    try {
      record.preventDefault?.()
      record.stopPropagation?.()
    } catch {
      // 受限事件对象：忽略。
    }
  }

  try {
    doc.addEventListener?.('click', onClick, true)
  } catch {
    // 缺 addEventListener 的测试环境：只靠 disabled 兜底。
  }

  if (typeof Observer === 'function') {
    const root = doc.documentElement
    if (root !== undefined && root !== null) {
      try {
        observer = new Observer(schedule)
        observer.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['disabled', 'aria-expanded', 'data-slot', 'data-plugin', 'data-slot-item', LOCK_ATTRIBUTE],
        })
      } catch {
        observer = undefined
      }
    }
  }

  // 初始同步：已打开的设置页立即锁定（不等待 MutationObserver 的回调）。
  sync()

  return () => {
    if (disposed) return
    disposed = true
    if (timer !== undefined) {
      try {
        clearTimerFn(timer)
      } catch {
        // 定时器已触发：忽略。
      }
      timer = undefined
    }
    try {
      observer?.disconnect()
    } catch {
      // 忽略。
    }
    observer = undefined
    try {
      doc.removeEventListener?.('click', onClick, true)
    } catch {
      // 忽略。
    }
    try {
      removeStyle()
    } catch {
      // 样式已被页面卸载带走：忽略。
    }
    for (const button of Array.from(tracked)) {
      if (isStillConnected(button)) restoreButton(button)
    }
    tracked.clear()
  }
}
