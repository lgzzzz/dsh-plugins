/**
 * 审批队列卡片的防误触守卫：每张卡成为队首后的统一 2 秒冷却，以及「键盘只认 Enter / Esc」
 * 的纯判定逻辑。
 *
 * 这里不依赖 React、不读 DOM 事件，方便 Node 单测；PromptCard 负责把 KeyboardEvent
 * 归一成 KeyFacts、检查前台模态，并按返回的指令作答。
 */

/** 每张卡成为队首（首次、直接切换或清空后重现）后至少不可操作的毫秒数。 */
export const CARD_COOLDOWN_MS = 2_000

/** 一次冷却：属于哪张卡（队首键）以及何时解除。 */
export interface CardCooldown {
  readonly key: string
  readonly until: number
}

/**
 * 同步当前卡片的冷却状态。
 *
 * - 同一个 key 保留原来的截止时间（轮询 / 重新渲染不会延长冷却）；
 * - 新出现的卡（首次、直接切到另一张卡、清空后重新出现）都从 now 起计满 2 秒；
 * - 没有卡片时清空，下一次出现仍重新计满 2 秒。
 *
 * 这里的 `current` 是上一张已计时的卡；组件只在提交后的 effect 里用当前队列状态调用它，
 * 因此首帧不会先启动计时，也不存在 render 阶段的时间漂移。
 */
export function syncCardCooldown(
  current: CardCooldown | null,
  key: string | null,
  now: number,
  duration = CARD_COOLDOWN_MS,
): CardCooldown | null {
  if (key === null) return null
  if (current !== null && current.key === key) return current
  return { key, until: now + duration }
}

/** 还剩多少毫秒冷却（永不为负）；没有冷却时为 0。 */
export function cooldownRemaining(current: CardCooldown | null, now: number): number {
  return current === null ? 0 : Math.max(0, current.until - now)
}

/** 这张卡在 now 时是否仍在冷却。 */
export function isCardCoolingDown(current: CardCooldown | null, key: string | null, now: number): boolean {
  return current !== null && key !== null && current.key === key && now < current.until
}

/**
 * 面向渲染 / 输入守卫的锁定判断：只要当前有卡片、但还没有属于这张卡的截止点，也视为锁定。
 *
 * 截止点在提交后的 effect 里才写入（首帧先锁定，避免 React 延迟提交把冷却时长吃掉），
 * 因此「没有匹配的截止点」和「已过期」必须区分开：前者锁定，后者放行。
 */
export function isCooldownLocked(current: CardCooldown | null, key: string | null, now: number): boolean {
  if (key === null) return false
  return current === null || current.key !== key || now < current.until
}

/** 单调时钟，避免系统时钟被调整；没有 performance 时退回 Date.now。 */
export function monotonicNow(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

/** 键盘事件里本模块用到的字段（真实 KeyboardEvent 也满足）。 */
export interface KeyFacts {
  readonly key: string
  readonly code?: string
  readonly repeat?: boolean
  readonly isComposing?: boolean
  /** 由 compositionstart / compositionend / keyup 状态机给出的组合保护（含迟到收尾键）。 */
  readonly compositionGuard?: boolean
  readonly keyCode?: number
  readonly defaultPrevented?: boolean
  readonly ctrlKey?: boolean
  readonly altKey?: boolean
  readonly metaKey?: boolean
  readonly shiftKey?: boolean
}

/** 一个元素在 Space 语义下的类别。 */
export type SpaceTargetKind = 'text' | 'activation' | 'other'

/** 本插件对一次 keydown 的指令。 */
export type KeyDirective =
  | 'pass'    // 不拦：交给浏览器 / 其它处理器
  | 'block'   // 拦下但什么也不做
  | 'allow'   // Enter：同意 / 提交 / 确认
  | 'reject'  // Esc：拒绝 / 取消

/** 键位判定读取的当前状态。 */
export interface KeyState {
  readonly coolingDown: boolean
  readonly busy: boolean
  readonly spaceTarget: SpaceTargetKind
}

/** Enter 是否允许激活当前卡片（冷却 / 提交中 / sudo 提示已过期时都不允许）。 */
export function enterActivationAllowed(facts: {
  readonly coolingDown: boolean
  readonly busy: boolean
  readonly expired: boolean
}): boolean {
  return !facts.coolingDown && !facts.busy && !facts.expired
}

/**
 * 对一次已确定属于本卡片的 keydown 给出指令。
 *
 * - 只有无修饰键的 Enter / Esc 才有动作；带 Shift/Ctrl/Alt/Meta 的组合、长按重复、
 *   提交中、冷却中、输入法组合中或已被别的处理器消费的键都不作答（Enter / Esc 会被
 *   拦下，避免按钮、summary 与表单的浏览器原生激活）。Enter 始终表示同意 / 提交，
 *   Esc 始终表示拒绝 / 取消，不受焦点落在哪个控件上影响。
 * - Space 只拦激活型目标（按钮 / 复选框 / summary 等），文本输入框内的空格照常输入。
 * - Tab 在前台卡片上直接拦下（不移动焦点、不循环、不放它离开）；其它未列出的键放行。
 */
export function keyDirective(facts: KeyFacts, state: KeyState): KeyDirective {
  if (facts.defaultPrevented === true) return 'pass'
  if (facts.isComposing === true || facts.compositionGuard === true || facts.keyCode === 229) return 'pass'
  if (facts.key === 'Tab') return 'block'
  const modified = facts.ctrlKey === true || facts.altKey === true || facts.metaKey === true || facts.shiftKey === true
  if (facts.key === 'Enter') {
    if (modified || facts.repeat === true || state.coolingDown || state.busy) return 'block'
    return 'allow'
  }
  if (facts.key === 'Escape') {
    if (modified || facts.repeat === true || state.coolingDown || state.busy) return 'block'
    return 'reject'
  }
  if (facts.key === ' ' || facts.key === 'Spacebar' || facts.code === 'Space') {
    return state.spaceTarget === 'activation' ? 'block' : 'pass'
  }
  return 'pass'
}

/** IME 组合生命周期：覆盖 compositionend 之后浏览器补投的收尾 keydown（Safari / WebKit）。 */
export interface CompositionGuard {
  /** compositionstart：进入组合。 */
  start(): void
  /** compositionend：结束组合，但仍保护随后到来的迟到 keydown（只保护一次）。 */
  end(): void
  /** keyup：收尾键已释放。 */
  release(): void
  /** 窗口失焦：清空组合状态。 */
  blur(): void
  /** 这次 keydown 是否应让给 IME；调用即消费掉一次 compositionend 保护。 */
  guards(isComposing: boolean | undefined, keyCode: number | undefined): boolean
}

/** 创建与 DSH 的 observeComposition 相同口径的 IME 组合保护状态机。 */
export function createCompositionGuard(): CompositionGuard {
  let composing = false
  let ended = false
  return {
    start() { composing = true },
    end() { composing = false; ended = true },
    release() { ended = false },
    blur() { composing = false; ended = false },
    guards(isComposing, keyCode) {
      const guarded = composing || ended || isComposing === true || keyCode === 229
      ended = false
      return guarded
    },
  }
}

/**
 * compositionend 后迟到的收尾键仍让给 IME，但 Enter / Esc / Tab / Space 的原生默认动作
 * （表单提交、按钮激活、焦点移动）必须拦下；真正的组合中事件（isComposing / keyCode 229）
 * 不能拦，交给输入法处理。
 */
export function blocksImeTailNative(facts: KeyFacts, guarded: boolean): boolean {
  if (!guarded || facts.isComposing === true || facts.keyCode === 229) return false
  return facts.key === 'Enter' || facts.key === 'Escape' || facts.key === 'Tab'
    || facts.key === ' ' || facts.key === 'Spacebar' || facts.code === 'Space'
}

/** 兼容真实元素与测试夹具的最小元素面。 */
export interface ElementFace {
  readonly isContentEditable?: boolean
  readonly type?: string
  closest?(selector: string): ElementFace | null
}

/** 可以正常键入空格的 input 类型。 */
export function isTextInputType(type: string | undefined): boolean {
  return type === undefined || type === '' || type === 'text' || type === 'password'
    || type === 'search' || type === 'email' || type === 'url' || type === 'tel' || type === 'number'
}

/**
 * 判断 Space 落在这个目标上时应归类为文本输入、控件激活还是其它。
 * 按钮 / 复选框 / radio / summary / select 等会因 Space 触发原生行为，归为 activation；
 * 文本输入框（含密码、contenteditable）归为 text，允许正常输入空格。
 */
export function spaceTargetKind(target: ElementFace | null): SpaceTargetKind {
  if (target === null || typeof target !== 'object') return 'other'
  if (target.isContentEditable === true) return 'text'
  if (typeof target.closest !== 'function') return 'other'
  if (target.closest('textarea') !== null) return 'text'
  const input = target.closest('input')
  if (input !== null && input !== undefined) return isTextInputType(input.type) ? 'text' : 'activation'
  if (target.closest('select') !== null) return 'activation'
  if (target.closest(
    'button, a[href], summary, [role="button"], [role="checkbox"], [role="switch"], '
    + '[role="menuitem"], [role="tab"], [role="option"]',
  ) !== null) return 'activation'
  if (target.closest('[contenteditable=""], [contenteditable="true"]') !== null) return 'text'
  return 'other'
}

/** 与 DSH 模态判定相同的选择器；按文档顺序，最后一个是当前前台模态。 */
export const MODAL_SELECTOR = '[role="dialog"][aria-modal="true"], [data-menu-popup], [role="menu"]'

/** 这张卡是否处于前台（文档中最后一个模态就是它）；别的浮层后来居上时让出键盘。 */
export function isTopmostModal(root: unknown, modals: ArrayLike<unknown>): boolean {
  return root !== null && modals.length > 0 && modals[modals.length - 1] === root
}
