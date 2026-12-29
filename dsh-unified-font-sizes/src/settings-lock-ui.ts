/**
 * 浏览器半部：把设置页「字号大小」行的增大 / 减小箭头按钮禁用。
 *
 * 宿主半部（包根 `settings-lock.ts`）持续把字号回写成 14；这里负责让通用设置页上
 * 这一行表现为不可操作（不隐藏行），停用插件后恢复可编辑。外观、语言与代码 / 终端
 * 字号行不受影响。
 *
 * 定位只依赖结构，不依赖本地化文案或 CSS Module 的哈希类名：
 *
 *   - 通用设置槽容器：`[data-slot="settings.general.item"]`；
 *   - 槽的直接子元素里带 `[data-slot-item]`、且 `data-plugin="@deepseek-ai/dsh-client-ui-theme"`
 *     的项有两个：外观（themeCube 按钮，无 `aria-expanded`）与字号行（唯一的
 *     `button[aria-expanded]` 展开按钮）；
 *   - 展开按钮的父元素（control）内恰好 3 个 button：2 个箭头 + 展开按钮。代码 /
 *     终端字号行没有展开按钮，它们的箭头在各自的 control 里，不在候选内。
 *
 * 命中后：禁用 2 个箭头（property + attribute）并加 `data-dsh-font-size-settings-locked`
 * 标记；用 `installStyleTag` 注入一条小样式（锁定的按钮 cursor: default、降低不透明度）。
 * `document` 捕获阶段监听 click 作为 React 重渲染间隙的兜底；`MutationObserver` 观察
 * 整棵文档，按 ~16ms 合并后重跑同步（设置页打开 / 重渲染 / 多视图都覆盖）。卸载时断开
 * 观察、清定时器、移除监听与样式，对仍连接的已标记箭头移除 disabled 与标记。
 */
import { installStyleTag } from 'dsh-dom-anchor-utils/style.ts'
import type { StyleDocumentLike } from 'dsh-dom-anchor-utils/style.ts'
import { name } from './runtime.ts'

/** 通用设置槽的槽键。 */
export const GENERAL_SLOT_KEY = 'settings.general.item'

/** 槽容器选择器。 */
export const GENERAL_SLOT_SELECTOR = `[data-slot="${GENERAL_SLOT_KEY}"]`

/** 槽位渲染器给每个条目锚点加的直接子包装属性。 */
export const SLOT_ITEM_ATTRIBUTE = 'data-slot-item'

/** 槽位渲染器给每个条目锚点写的提供方包名属性。 */
export const PLUGIN_ATTRIBUTE = 'data-plugin'

/** 上游 `ui-theme` 的包名（loader 条目名，写进 `data-plugin`）。 */
export const THEME_PLUGIN_ID = '@deepseek-ai/dsh-client-ui-theme'

/** 兼容按短包名写入 `data-plugin` 的测试 / 开发组合。 */
export const THEME_PLUGIN_IDS: readonly string[] = [THEME_PLUGIN_ID, 'dsh-client-ui-theme']

/** 字号行的展开按钮选择器（`aria-expanded`）。 */
export const EXPANDER_BUTTON_SELECTOR = 'button[aria-expanded]'

/** 字号行里应有的展开按钮数（代码 / 终端字号行不带展开按钮）。 */
export const EXPANDER_BUTTON_COUNT = 1

/** 展开按钮所在 control（父元素）里应有的 button 总数：2 个箭头 + 展开按钮。 */
export const CONTROL_BUTTON_COUNT = 3

/** 要禁用的箭头按钮数。 */
export const ARROW_BUTTON_COUNT = 2

/** 本插件加在锁定箭头上的标记属性。 */
export const LOCK_ATTRIBUTE = 'data-dsh-font-size-settings-locked'

/** 注入的样式：锁定的按钮不再显示可点的手势，并降低不透明度。 */
export const LOCK_CSS = `[${LOCK_ATTRIBUTE}] { cursor: default; opacity: 0.55; }`

/** MutationObserver 回调的合并间隔（毫秒，约一帧）。 */
export const SYNC_DELAY_MS = 16

/** 测试接缝：元素的最小形状。 */
export interface SettingsLockElement {
  readonly parent?: SettingsLockElement | null
  readonly parentElement?: SettingsLockElement | null
  readonly children?: ArrayLike<SettingsLockElement>
  readonly isConnected?: boolean
  disabled?: boolean
  getAttribute?(name: string): string | null
  hasAttribute?(name: string): boolean
  setAttribute?(name: string, value: string): void
  removeAttribute?(name: string): void
  querySelectorAll?(selector: string): ArrayLike<SettingsLockElement>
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

/** 该槽项是否由上游 `ui-theme` 提供（`data-plugin` 写的是 loader 条目名 / 包名）。 */
function isThemeItem(item: SettingsLockElement): boolean {
  const plugin = getAttribute(item, PLUGIN_ATTRIBUTE)
  return plugin !== null && THEME_PLUGIN_IDS.includes(plugin)
}

/** 兼容真实 DOM 的 `parentElement` 与测试接缝的 `parent`。 */
function parentOf(element: SettingsLockElement): SettingsLockElement | null {
  try {
    const parent = element.parentElement ?? element.parent ?? null
    return parent !== null && typeof parent === 'object' ? parent : null
  } catch {
    return null
  }
}

/**
 * 找出需要禁用的字号行箭头按钮。
 *
 * 只看结构：通用设置槽的直接子 `[data-slot-item]` 里，`data-plugin` 为上游 `ui-theme`
 * 且含 `button[aria-expanded]` 的项必须恰好 1 个；该项的展开按钮必须恰好 1 个，且它的
 * 父元素（control）里恰好 3 个 button（2 个箭头 + 展开按钮），否则跳过该槽。外观行没有
 * `aria-expanded`，代码 / 终端字号行没有展开按钮，因此都不会命中。
 * @param doc - 目标文档。
 * @returns 命中项里的箭头按钮列表。
 */
export function findFontSizeArrowButtons(doc: SettingsLockDocument): SettingsLockElement[] {
  const found: SettingsLockElement[] = []
  if (typeof doc.querySelectorAll !== 'function') return found
  let slots: ArrayLike<SettingsLockElement>
  try {
    slots = doc.querySelectorAll(GENERAL_SLOT_SELECTOR)
  } catch {
    return found
  }
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i]
    const children = slot?.children
    if (children === undefined || children === null) continue

    // 先找含 aria-expanded 按钮的 ui-theme 项：必须恰好 1 个，否则视为歧义跳过该槽。
    const expandedItems: SettingsLockElement[] = []
    for (let j = 0; j < children.length; j++) {
      const item = children[j]
      if (item === undefined || item === null) continue
      if (!hasAttribute(item, SLOT_ITEM_ATTRIBUTE)) continue
      if (!isThemeItem(item)) continue
      if (typeof item.querySelectorAll !== 'function') continue
      let expanders: ArrayLike<SettingsLockElement>
      try {
        expanders = item.querySelectorAll(EXPANDER_BUTTON_SELECTOR)
      } catch {
        continue
      }
      if (expanders.length > 0) expandedItems.push(item)
    }
    if (expandedItems.length !== 1) continue

    const item = expandedItems[0]
    if (typeof item.querySelectorAll !== 'function') continue
    let expanders: ArrayLike<SettingsLockElement>
    try {
      expanders = item.querySelectorAll(EXPANDER_BUTTON_SELECTOR)
    } catch {
      continue
    }
    if (expanders.length !== EXPANDER_BUTTON_COUNT) continue
    const expander = expanders[0]
    if (expander === undefined || expander === null) continue

    const control = parentOf(expander)
    if (control === null || typeof control.querySelectorAll !== 'function') continue
    let controlButtons: ArrayLike<SettingsLockElement>
    try {
      controlButtons = control.querySelectorAll('button')
    } catch {
      continue
    }
    if (controlButtons.length !== CONTROL_BUTTON_COUNT) continue

    const arrows: SettingsLockElement[] = []
    let hasExpander = false
    for (let k = 0; k < controlButtons.length; k++) {
      const button = controlButtons[k]
      if (button === undefined || button === null) continue
      if (button === expander) {
        hasExpander = true
        continue
      }
      arrows.push(button)
    }
    if (!hasExpander || arrows.length !== ARROW_BUTTON_COUNT) continue

    found.push(...arrows)
  }
  return found
}

/** 从事件目标解析出最近的 button；目标可能是按钮里的 svg 等子节点。 */
function resolveButton(target: unknown): SettingsLockElement | null {
  if (target === null || typeof target !== 'object') return null
  const node = target as SettingsLockElement
  if (typeof node.closest === 'function') {
    try {
      const hit = node.closest('button')
      if (hit !== null && hit !== undefined && typeof hit === 'object') return hit as SettingsLockElement
    } catch {
      // 落到父链回溯。
    }
  }
  let current: SettingsLockElement | null | undefined = node
  while (current !== null && current !== undefined) {
    const tag = (current as { tag?: string; tagName?: string }).tag
      ?? (current as { tagName?: string }).tagName
    if (typeof tag === 'string' && tag.toLowerCase() === 'button') return current
    current = current.parent ?? null
  }
  return null
}

/** 按钮是否是当前结构下字号行的箭头按钮。 */
function isFontSizeArrowButton(button: SettingsLockElement, doc: SettingsLockDocument): boolean {
  try {
    return findFontSizeArrowButtons(doc).some((arrow) => arrow === button)
  } catch {
    return false
  }
}

/** 没有 `isConnected` 的测试接缝按仍连接处理；真实 DOM 总是布尔值。 */
function isStillConnected(element: SettingsLockElement): boolean {
  return typeof element.isConnected === 'boolean' ? element.isConnected : true
}

/** 撤掉本插件对单个箭头的禁用与标记（卸载 / 不再命中时）。 */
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
      targets = findFontSizeArrowButtons(doc)
    } catch {
      return
    }
    const targetSet = new Set(targets)
    // 不再命中（或已被 React 换掉）的箭头：恢复可编辑并停止跟踪。
    for (const button of Array.from(tracked)) {
      if (targetSet.has(button)) continue
      tracked.delete(button)
      restoreButton(button)
    }
    // 命中的箭头：每次同步都确保 disabled / 标记仍在（React 重渲染会重置属性）。
    for (const button of targets) lockButton(button)
  }

  const onClick = (event: unknown): void => {
    if (disposed) return
    if (event === null || typeof event !== 'object') return
    const record = event as {
      target?: unknown
      preventDefault?: () => void
      stopPropagation?: () => void
    }
    const button = resolveButton(record.target)
    if (button === null) return
    if (!isFontSizeArrowButton(button, doc)) return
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
