/**
 * `⌘⌥.`（macOS）/ `Ctrl+Alt+.`（Windows、Linux）折叠当前会话里已展开的工作步骤。
 *
 * 工作步骤在上游有两层开合：外层是轮次过程 `[data-turn-process]`（“已完成，用时 …”
 * 整块）与过程组标题 `[data-process-activity]`（“执行了命令、已读取文件”），内层是
 * 单步详情（工具行 / 思考行 / 命令输出，`[data-disclosure-row]`、`[data-expandable]`）。
 * 一次按键先收所有展开的外层，把整段过程一起收起；没有外层展开项时，才退到内层详情，覆盖
 * “完全展开”模式与手动展开的详情。
 *
 * 折叠动作与点击这些标题完全一致：合成一次 click，让上游自己的 `useDisclosure()` /
 * 轮次过程 store 收口，本插件不复制状态。上游的标题点击会先 `focus()` 自己，快捷键路径
 * 不需要抢走 composer / 终端里的键盘，所以点击期间临时把目标元素的 `focus()` 置空，
 * 结束后恢复原属性（不是改原型）。
 *
 * 作用范围跟着按键落点走：主视图里的按键收主会话；落在右栏会话页（子智能体会话、拖进右栏的
 * 会话）里的按键只收那一页的会话，不隔空折叠背后的主会话。落点认不出会话时回退到主会话，
 * 保持原来的行为。右栏的自动锁定（`pin.ts`）仍是主会话专属，这里只扩展快捷键。
 *
 * 本包同时维护轮次过程的锁标记（`data-turn-process-locked`，见 `pin.ts`）：带锁的标题不参与
 * 折叠；同一按还会把仍在平铺的明细**封口**成立即呈现的历史轮次组头形态（见
 * `collapse-seal.ts`），使折叠结果与“下一条消息发送过来之后”完全一致。运行中轮次最后一个
 * 仍在流式输出的过程组，只有存在更早、非流式、尚未冻结的旧成员时才收成 tail 组头：除最后
 * 一个成员与仍在流式输出的成员外，这些旧成员冻结；最后 / 流式成员继续可见并更新，之后新追加
 * 的成员接在组头后继续可见；再次按键只冻结新变成旧且已不流式的成员，组结束（`data-shimmer`
 * 消失）后自动回到普通封口。没有已结束旧成员时不封口、不显示组头（避免点开为空）。
 *
 * 落在 `.xterm` 内的按键到不了固定输入通道（终端在自己的 textarea 处理器里
 * `stopPropagation()`），因此另装捕获阶段的 window `keydown`，在事件进入终端前判定并吞掉；
 * 两条路径共用同一份准入与目标收集。
 *
 * 折叠前先在滚动口上采集阅读位置，点击后按 `reading-anchor.ts` 的规则补滚动：阅读线
 * （视口上边界下 1px）以下第一个折叠后仍可见的行保持原位；它原本在视口外时，把它本身
 * 放到阅读线下 3px。上游折叠动画在跑或会话跟随尾部时不做补偿。
 *
 * 上游锚点与已知边界见 docs/dsh-turn-process-display-control.md 与
 * docs/dsh-turn-process-display-control/01-collapse-steps.md。
 */
import { captureContext, captureGesture, composedElement, terminalTarget } from './capture.ts'
import { bindingKeycaps, fixedRowOwns } from './binding.ts'
import { PIN_ATTRIBUTE, SCROLL_SELECTOR, conversationRoots } from './anchors.ts'
import { sealGroups, sealableGroups } from './collapse-seal.ts'
import {
  applyReadingAnchor,
  planReadingAnchor,
  STEP_DETAIL_SCOPE,
  type ReadingPlan,
} from './reading-anchor.ts'
import { isKeydown, name, warn, type KeydownInput } from './runtime.ts'
import type {
  ShortcutContext,
  ShortcutFixedCommand,
  ShortcutGesture,
  Shortcuts,
} from '@deepseek-ai/dsh-client-shortcuts/client'
import type { ShortcutCommandId, ShortcutPlatform } from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type { Context } from '@deepseek-ai/cordis'

export { conversationRoots }

/**
 * 本桥挂载并跟随的固定行 id。
 *
 * 历史兼容 id：沿用旧插件 `dsh-turn-process-collapse` 的行 id，用户已有的按键覆盖按这个 id
 * 记录；插件合并改名后不要跟着改，否则旧覆盖会静默失效。
 */
export const COLLAPSE_STEPS_ID: ShortcutCommandId = 'dsh-turn-process-collapse.collapse-steps' as ShortcutCommandId

/** `primary+alt+.`（macOS 上即 `⌘⌥.`，Windows/Linux 上即 `Ctrl+Alt+.`）。 */
export const COLLAPSE_STEPS_BINDING: ShortcutFixedCommand['bindings'][number] = {
  code: 'Period',
  modifiers: ['primary', 'alt'],
}

/** 本插件挂载的固定行：占用按键并声明动作；键帽按平台格式化。 */
export function collapseStepsCommand(platform: ShortcutPlatform): ShortcutFixedCommand {
  return {
    id: COLLAPSE_STEPS_ID,
    label: () => '折叠中间步骤',
    keys: bindingKeycaps(COLLAPSE_STEPS_BINDING, platform, '.'),
    bindings: [COLLAPSE_STEPS_BINDING],
    group: 'application',
  }
}

/**
 * 这次按键能否执行折叠：不处理长按、输入法组合、已被前面的处理器消费的按键；
 * 模态层打开时让给弹窗。
 */
export function collapseStepsEligible(gesture: ShortcutGesture, context: ShortcutContext): boolean {
  return !gesture.repeat
    && !gesture.composing
    && !gesture.defaultPrevented
    && context.modal === null
}

/**
 * 轮次级过程控制：`data-turn-process` 只出现在它的开合按钮上。
 * 标题带 `data-turn-process-locked` 时由锁定器维护，这里跳过它们
 * （否则刚折就被重新打开，会闪一下）。
 */
const TURN_PROCESS_SELECTOR = '[data-turn-process]'

/** 过程组标题：`data-process-activity` 只出现在组标题按钮上。 */
const PROCESS_GROUP_SELECTOR = '[data-process-activity]'

/** 单步详情：思考行 / 工具行用前者，命令输出用后者。 */
const STEP_DETAIL_SELECTORS = ['[data-disclosure-row]', '[data-expandable]'] as const

/**
 * 右栏里的会话页：dockkit 的停靠页与浮窗页。
 *
 * 子智能体会话、拖进右栏的普通会话都渲染在这些页里，每页自带一份
 * `[data-conversation-scroll]`；主视图不在 dockkit 页里。
 */
export const SIDEBAR_PANE_SELECTOR = '[data-dockkit-pane], [data-dockkit-float]'

/** 右栏根：按键落在右栏标题 / 空白上时，用它在整栏里找可见会话。 */
export const SIDEBAR_SESSION_SELECTOR = '[data-sidebar-right-session]'

/** 会话内容盒：主视图与右栏会话各一份，滚动口与 composer 都装在它里面。 */
export const CONVERSATION_CONTENT_SELECTOR = '[data-conversation-content]'

/** 被上游收起的页 / 标签不作为折叠目标。 */
const HIDDEN_SELECTOR = '[hidden]'

/** 是否处于展开态。 */
function isExpanded(element: Element): boolean {
  return element.getAttribute('aria-expanded') === 'true'
}

/** 是否被上游标记为不可操作（轮次级过程在运行中 / 无内容时是 disabled）。 */
function isDisabled(element: Element): boolean {
  if (element.getAttribute('aria-disabled') === 'true') return true
  return (element as { disabled?: unknown }).disabled === true
}

/** 收集当前展开的轮次级过程与过程组标题。 */
function openOuterSteps(root: ParentNode): Element[] {
  const found = new Set<Element>()
  for (const element of root.querySelectorAll(TURN_PROCESS_SELECTOR)) {
    // 锁定展开的标题不归快捷键管：折了也会被锁定器重新展开。
    if (element.hasAttribute(PIN_ATTRIBUTE)) continue
    if (isExpanded(element) && !isDisabled(element)) found.add(element)
  }
  for (const element of root.querySelectorAll(PROCESS_GROUP_SELECTOR)) {
    if (element.closest('[data-step-process]') === null) continue
    if (isExpanded(element) && !isDisabled(element)) found.add(element)
  }
  return [...found]
}

/** 收集展开的单步详情（过程组内，或“完全展开”模式下直接挂在工具 / 助手步骤下）。 */
function openStepDetails(root: ParentNode): Element[] {
  const found = new Set<Element>()
  for (const selector of STEP_DETAIL_SELECTORS) {
    for (const element of root.querySelectorAll(selector)) {
      if (!isExpanded(element) || isDisabled(element)) continue
      if (element.closest(STEP_DETAIL_SCOPE) === null) continue
      found.add(element)
    }
  }
  return [...found]
}

/**
 * 一次按键要折叠的目标。外层有展开项时只返回外层，避免整段收起的同一按又把
 * 隐藏的单步详情逐个点一遍；外层已经收起后再按，才落到单步详情。
 */
export function collapseStepTargets(root: ParentNode): Element[] {
  const outer = openOuterSteps(root)
  return outer.length > 0 ? outer : openStepDetails(root)
}

/**
 * 一个元素是否还能被看到：被 `[hidden]` 祖先收起的、或量出来没有尺寸的会话页都不算。
 *
 * 尺寸读不到（假 DOM、已卸载元素）时只按标记判断，不把测试里的最小元素当成隐藏。
 * @param element - 候选滚动口。
 * @returns 是否可见。
 */
function visibleScroll(element: Element): boolean {
  if (element.closest(HIDDEN_SELECTOR) !== null) return false
  const measure = (element as { getBoundingClientRect?: () => DOMRect }).getBoundingClientRect
  if (typeof measure !== 'function') return true
  try {
    const box = measure.call(element)
    if (box === null || typeof box !== 'object') return true
    const width = box.width
    const height = box.height
    if (!Number.isFinite(width) || !Number.isFinite(height)) return true
    return width > 0 && height > 0
  } catch {
    return true
  }
}

/** 一个作用域里可见的消息滚动口。 */
function visibleScrollsIn(scope: Element): Element[] {
  if (typeof scope.querySelectorAll !== 'function') return []
  const found: Element[] = []
  for (const element of scope.querySelectorAll(SCROLL_SELECTOR)) {
    if (visibleScroll(element)) found.push(element)
  }
  return found
}

/**
 * 这次按键该收哪份会话的中间步骤。
 *
 * 按键落点决定作用域：落点本身在消息滚动口里就直接收它；落在右栏会话页里只收该页；
 * 落在右栏标题 / 空白上收右栏里可见的会话；落在会话内容盒（如 composer）里收它所属的
 * 会话。落点认不出会话（左栏、页面其它地方、没有 DOM 目标）时回退到主会话，不让按键在
 * 无关区域静默失效。
 * @param target - 固定通道 / 捕获阶段给出的按键落点；没有时按主会话处理。
 * @param doc - 文档（测试可注入假 document）。
 * @returns 要折叠的滚动口，可能是空数组（主会话槽位缺席且不止一个滚动口）。
 */
export function collapseRoots(
  target?: Element | null,
  doc?: Document,
): Element[] {
  const main = (): Element[] => conversationRoots(doc)
  if (target === null || target === undefined || typeof target.closest !== 'function') return main()
  const scroll = target.closest(SCROLL_SELECTOR)
  if (scroll !== null) return [scroll]
  const scoped = (scope: Element | null): Element[] | undefined => {
    if (scope === null) return undefined
    const roots = visibleScrollsIn(scope)
    return roots.length > 0 ? roots : undefined
  }
  // 会话页里的按键只作用于这一页（终端、文件等没有会话的页不跨到旁边那一页）；
  // 落在右栏标题 / 空白上时作用于整栏；落在会话内容盒（如 composer）里时作用于该会话。
  const pane = target.closest(SIDEBAR_PANE_SELECTOR)
  if (pane !== null) return scoped(pane) ?? main()
  const sidebar = target.closest(SIDEBAR_SESSION_SELECTOR)
  if (sidebar !== null) return scoped(sidebar) ?? main()
  const content = target.closest(CONVERSATION_CONTENT_SELECTOR)
  if (content !== null) return scoped(content) ?? main()
  return main()
}

/** 一个会话滚动口和它这次要折叠 / 封口的对象。 */
export interface CollapseBatch {
  readonly root: Element
  readonly targets: readonly Element[]
  /** 本次要封口（平铺 → 历史轮次组头形态）或继续冻结新成员的过程组根。 */
  readonly seals: readonly Element[]
}

/** 这一批是否有事情可做：有展开项要折，或有平铺轮次要封口 / 流式 tail 组有新成员要冻结。 */
export function batchHasWork(batch: CollapseBatch): boolean {
  return batch.targets.length > 0 || (batch.seals?.length ?? 0) > 0
}

/** 本次按键要处理的折叠批次：每个滚动口一份，右侧会话页也算一份。 */
export function currentCollapseBatches(target?: Element | null): CollapseBatch[] {
  return collapseRoots(target).map((root) => ({
    root,
    targets: collapseStepTargets(root),
    seals: sealableGroups(root),
  }))
}

/** 本次按键要折叠的目标，已按 DOM 去重。 */
export function currentCollapseTargets(target?: Element | null): Element[] {
  const seen = new Set<Element>()
  for (const batch of currentCollapseBatches(target)) {
    for (const element of batch.targets) seen.add(element)
  }
  return [...seen]
}

/**
 * 点击一个目标，同时不让上游处理器把键盘抢走。
 *
 * 上游标题的 click 处理器会先 `currentTarget.focus()`；快捷键不是鼠标点击，
 * 焦点应该留在原处。临时把元素自身的 `focus` 覆盖成空函数，点击结束后按原样
 * 恢复：原本没有自有属性的删掉，原本有的写回原值。
 * @returns 目标是否有可调用的 `click()`。
 */
function clickWithoutFocus(element: Element): boolean {
  const clickable = element as Element & {
    click?: () => void
    focus?: (...args: unknown[]) => void
  }
  if (typeof clickable.click !== 'function') return false
  const hadOwnFocus = Object.prototype.hasOwnProperty.call(clickable, 'focus')
  const originalFocus = clickable.focus
  if (typeof originalFocus === 'function') {
    clickable.focus = () => {}
  }
  try {
    clickable.click()
    return true
  } finally {
    if (typeof originalFocus === 'function') {
      if (hadOwnFocus) clickable.focus = originalFocus
      else delete clickable.focus
    }
  }
}

/** 依次点击目标；返回实际尝试折叠的个数。 */
export function collapseSteps(targets: readonly Element[]): number {
  let collapsed = 0
  for (const target of targets) {
    try {
      if (clickWithoutFocus(target)) collapsed += 1
    } catch (error) {
      warn('折叠工作步骤失败：', error)
    }
  }
  return collapsed
}

/**
 * 折叠一份批次，并在折叠后按阅读线补偿滚动。
 *
 * 阅读位置必须在点击前采集：点击后行会被隐藏/重排，按新几何再找锚点就晚了。
 * 封口（把平铺组切成组头形态；流式 tail 组冻结旧成员、新成员接在组头后）与点击在同一批里
 * 完成，也参与补偿：封口本身会明显改变高度，只补偿点击会让阅读位置漂移。`sealGroups`
 * 返回发生变化的组数（含仅继续冻结新成员的 tail 组），重复按键也会触发补偿。补偿延到微任务：
 * 上游对合成点击的 React 提交发生在当前事件处理器返回之后，同步读几何还会看到折叠前的布局。
 * 补偿失败只告警，不影响已经完成的折叠与封口。
 */
function collapseBatch(batch: CollapseBatch): number {
  if (!batchHasWork(batch)) return 0
  let plan: ReadingPlan | null = null
  try {
    plan = planReadingAnchor(batch.root)
  } catch (error) {
    warn('采集折叠前的阅读位置失败：', error)
  }
  const sealed = sealGroups(batch.seals ?? [])
  const collapsed = collapseSteps(batch.targets)
  if ((collapsed === 0 && sealed === 0) || plan === null) return collapsed
  const captured = plan
  const compensate = (): void => {
    try {
      applyReadingAnchor(captured)
    } catch (error) {
      warn('折叠后的阅读位置补偿失败：', error)
    }
  }
  if (typeof queueMicrotask === 'function') queueMicrotask(compensate)
  else void Promise.resolve().then(compensate)
  return collapsed
}

/** 依次折叠多份批次；返回折了几个。 */
export function collapseBatches(batches: readonly CollapseBatch[]): number {
  let collapsed = 0
  for (const batch of batches) collapsed += collapseBatch(batch)
  return collapsed
}

/** 折叠按键落点所在会话里能折叠的展开项；返回折了几个。 */
export function collapseCurrentConversation(target?: Element | null): number {
  return collapseBatches(currentCollapseBatches(target))
}

/** 固定通道投递的一次 keydown：只有确实有目标可折时才消费。 */
function handleCollapseStepsInput(shortcuts: Shortcuts, input: KeydownInput): void {
  if (!collapseStepsEligible(input.gesture, input.context)) return
  if (!fixedRowOwns(shortcuts.fixedCatalog.getSnapshot(), COLLAPSE_STEPS_ID, input.gesture)) return
  const batches = currentCollapseBatches(input.context.target)
  if (!batches.some(batchHasWork)) return
  // 先消费再动作：避免该按键再被页面内的输入控件处理。
  input.consume()
  collapseBatches(batches)
}

/** 桥接折叠中间步骤键：固定行 + 固定输入 + 终端捕获。 */
export function installCollapseStepsBridge(ctx: Context): void {
  ctx.inject(['shortcuts'], (scope) => {
    const shortcuts: Shortcuts = scope.shortcuts
    if (typeof shortcuts.observeFixedInput !== 'function') {
      warn('shortcuts service exposes no observeFixedInput; collapse-steps key not installed')
      return
    }
    // 固定行先挂载，观察者才读得到；两者同在一个 scope，按同序销毁。
    scope.effect(
      () => shortcuts.registerFixed(collapseStepsCommand(shortcuts.platform)),
      `${name}: collapse steps fixed row`,
    )
    scope.effect(
      () => shortcuts.observeFixedInput((input) => {
        if (!isKeydown(input)) return
        handleCollapseStepsInput(shortcuts, input)
      }),
      `${name}: collapse steps key`,
    )
    // 终端那一半：xterm 会截断冒泡，捕获阶段在这里先看到按键。命中且有目标可折时，
    // 阻止事件进入终端，再走同一份收集与点击逻辑。
    scope.effect(() => {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
        return () => {}
      }
      const onKeydown = (event: KeyboardEvent): void => {
        if (event.type !== 'keydown') return
        const element = composedElement(event)
        if (!terminalTarget(element)) return
        const gesture = captureGesture(event)
        if (!collapseStepsEligible(gesture, captureContext(element))) return
        if (!fixedRowOwns(shortcuts.fixedCatalog.getSnapshot(), COLLAPSE_STEPS_ID, gesture)) return
        const batches = currentCollapseBatches(element)
        if (!batches.some(batchHasWork)) return
        event.preventDefault()
        event.stopPropagation()
        collapseBatches(batches)
      }
      window.addEventListener('keydown', onKeydown, true)
      return () => window.removeEventListener('keydown', onKeydown, true)
    }, `${name}: collapse steps terminal capture`)
  })
}
