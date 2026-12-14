/**
 * `⌘⌥.` / `Ctrl+Alt+.` 折叠后的“封口”：把仍在平铺明细的轮次即时呈现成历史轮次的组头形态。
 *
 * 上游「详细」模式的两种形态由 `deferCollapse` 决定：最新一个 exchange 平铺（组根带
 * `data-group-expanded-mode`，组头容器是普通 `hidden`，组体可见、成员逐行平铺）；更早的轮次
 * 分组（没有该标记，组头可见、组体 `hidden="until-found"`）。发下一条消息后上一轮从前者变成
 * 后者，在 `pin.ts` 把轮次过程锁成展开之后，那正是用户看到的“折叠样式”。本模块让快捷键在
 * 折叠的同一批动作里**立即**切到同一形态，而不是等下一轮消息。
 *
 * 两种时机都走同一条规则：回合已结束的轮次，过程组全部收成组头；回合还在跑的轮次只收已经跑完
 * 的过程组，组标题带流式标记的那一组（正在输出）保留可见——长回合不用等它结束就能把已输出完毕
 * 的部分收起来。
 *
 * 纯展示层，不改 React 状态、store、设置或消息数据：对“作用域里所有仍是平铺态的组”生效，
 * 轮次取自这些组自己的 `data-chat-turn`。不只看最新一轮：上游在“下一条输入折起”的策略下会把
 * 上一轮也留在平铺态（例如新一轮由通知 / 重启续写触发时），若按轮次过滤，一次按键只能收掉其中
 * 一段，得再按一次才收干净；按键的语义本来就是“收所有过程组”，所以这里逐轮判断：
 * 标题 `aria-expanded="false"`（上游已把整轮折起）的轮次跳过，运行中的轮次留下正在输出的那一组。
 * **不要求锁标记，也不要求有轮次过程标题**：穿插输入的轮次被上游标成 `hasContent=false`，标题
 * 渲染成 `disabled` 且不带 `aria-expanded`；运行中的轮次根本没有标题，锁定器与点击路径都跳过
 * 这两种标题，只有封口能把摊开的明细收成组头。组根写 `data-dsh-collapse-sealed`，并移除组头容器
 * 的 `hidden`（避免下一条消息到达时 `useMotionHidden` 把它当成“从隐藏到显示”跑一次 reveal
 * 动画）；组头始终是上游自己的按钮，开合状态与语义不受影响。
 *
 * 封口随 `data-group-expanded-mode` 消失（下一轮消息到达）自动失效：CSS 选择器同时要求平铺标记，
 * React 切到分组态后本模块的规则不再命中，组头 / 组体交回上游。卸载时把仍处于平铺态的组头
 * `hidden` 写回，并移除标记与 `<style>`。
 *
 * 与阅读位置补偿的配合：先在封口前采集 `planReadingAnchor`，再 `sealGroups`、点击标题，最后在
 * 微任务里补 `scrollTop`——封口本身会明显改变高度，必须参与补偿。
 *
 * 上游锚点与失败模式见 docs/dsh-turn-process-collapse/01-collapse-steps.md。
 */
import { PIN_ATTRIBUTE } from 'dsh-turn-process-utils/anchors.ts'
import { name } from './runtime.ts'
import type { Context } from '@deepseek-ai/cordis'

/** 封口标记；写在 `[data-step-process]` 组根上。 */
export const SEAL_ATTRIBUTE = 'data-dsh-collapse-sealed'

/** 由 `pin.ts` 写在轮次过程标题上的锁标记（保留导出，供锁定器与测试复用）。 */
export const LOCK_ATTRIBUTE = PIN_ATTRIBUTE

/** 平铺模式的组根标记；分组态没有它。 */
export const FLAT_ATTRIBUTE = 'data-group-expanded-mode'

/** 轮次过程标题（锁标记挂在这里）。 */
export const TURN_HEADER_SELECTOR = '[data-turn-process]'

/** 标题上的轮次值：上游 `data-turn-process={node.data.turn}` 把轮次号直接写在属性上。 */
export const TURN_ATTRIBUTE = 'data-turn-process'

/** 组根上的轮次号：上游 `data-chat-turn={turn}`。 */
export const CHAT_TURN_ATTRIBUTE = 'data-chat-turn'

/**
 * 未跑完的过程组的流式标记：组标题用 `TextShimmer active={!closed}` 渲染，只有还在输出的
 * 那一组带 `data-shimmer`；组跑完（下一组开始或本轮结束）标记就消失。
 */
export const LIVE_ATTRIBUTE = 'data-shimmer'

/** 过程组根。 */
export const GROUP_SELECTOR = '[data-step-process]'

/** 过程组标题按钮。 */
export const ACTIVITY_SELECTOR = '[data-process-activity]'

/** 组体。 */
export const GROUP_BODY_SELECTOR = '[data-step-process-body]'

/** 注入样式的标识（`data-plugin-css`）。 */
export const STYLE_ID = 'dsh-turn-process-collapse/collapse-seal.css'

/**
 * 封口样式。三段都要求「平铺 + 已封口」：
 *
 * - 隐藏组体；组头展开时放回组体；
 * - 组头容器若被上游重新写回 `hidden`，仍然显示（正常情况下 JS 已移除该属性）。
 *
 * 前两段都要求组头容器里存在 `[data-process-activity]`：结构变化时宁可不封口，
 * 也不能让组体被藏起来而组头又显示不出来。
 */
export const SEAL_CSS = [
  '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed]:has(> div > [data-process-activity]) > [data-step-process-body] { display: none !important; }',
  '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed]:has(> div > [data-process-activity][aria-expanded="true"]) > [data-step-process-body] { display: block !important; }',
  '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed] > div[hidden]:has([data-process-activity]) { display: block !important; }',
].join('\n')

/** 样式标签选择器；多个作用域共用一条。 */
const STYLE_SELECTOR = `style[data-plugin-css="${STYLE_ID}"]`

/** 当前持有该规则的安装数；多个作用域共享同一个 style 标签。 */
let holders = 0

/** 本模块插入的标签；复用到的标签不记在这里，卸载时不动它。 */
let inserted: HTMLStyleElement | undefined

/**
 * 认领样式：第一个持有者插入标签，之后的持有者共用它。
 * @returns 释放本次认领的函数（重复调用无副作用）。
 */
function acquire(): () => void {
  if (typeof document === 'undefined') return () => {}
  if (typeof document.createElement !== 'function' || typeof document.head?.append !== 'function') return () => {}
  if (holders === 0) {
    const existing = document.querySelector<HTMLStyleElement>(STYLE_SELECTOR)
    if (existing !== null) inserted = undefined
    else {
      const element = document.createElement('style')
      element.dataset.plugin = name
      element.dataset.pluginCss = STYLE_ID
      element.textContent = SEAL_CSS
      document.head.append(element)
      inserted = element
    }
  }
  holders += 1
  let released = false
  return () => {
    if (released) return
    released = true
    holders -= 1
    if (holders > 0) return
    inserted?.remove()
    inserted = undefined
    clearSeals(undefined)
  }
}

/**
 * 浏览器是否支持 `:has()`；不支持时封口会隐藏成员却显示不出组头，因此直接跳过。
 * 极简测试环境没有 `CSS` 全局，按支持处理。
 * @returns 是否可用。
 */
export function supportsSeal(): boolean {
  const css = (globalThis as { CSS?: { supports?: (condition: string) => boolean } }).CSS
  if (css === undefined || typeof css.supports !== 'function') return true
  try {
    return css.supports('selector(:has(*))')
  } catch {
    return false
  }
}

/** 组头的第一个子节点（承载 `[data-process-activity]` 的 div）。 */
function headerContainer(group: Element): Element | null {
  const children = group.children
  if (children === undefined || children === null) return null
  const first = children[0]
  if (first === undefined || first === null) return null
  if (typeof first.querySelector !== 'function') return null
  return first.querySelector(ACTIVITY_SELECTOR) === null ? null : first
}

/** 某个轮次的过程标题；运行中的轮次还没有这个节点（上游只在回合结束后渲染）。 */
function turnHeader(root: ParentNode, turn: string): Element | null {
  if (typeof root.querySelectorAll !== 'function') return null
  for (const header of root.querySelectorAll(TURN_HEADER_SELECTOR)) {
    const own = header.getAttribute(TURN_ATTRIBUTE)
    const value = own !== null && own !== ''
      ? own
      : typeof header.closest === 'function'
        ? header.closest(`[${CHAT_TURN_ATTRIBUTE}]`)?.getAttribute(CHAT_TURN_ATTRIBUTE) ?? null
        : null
    if (value === turn) return header
  }
  return null
}

/** 一个组是否还在输出：组标题里的流式标记（上游 `TextShimmer active={!closed}`）。 */
function groupIsLive(group: Element): boolean {
  const header = headerContainer(group)
  if (header === null || typeof header.querySelector !== 'function') return false
  return header.querySelector(`[${LIVE_ATTRIBUTE}]`) !== null
}

/** 一个待封口的组：组根、它所属的轮次，以及该轮次的过程标题（运行中的轮次没有）。 */
interface SealCandidate {
  readonly group: Element
  readonly turn: string
  readonly header: Element | null
}

/**
 * 作用域里“上游仍呈现为展开”的轮次里，处于平铺态、尚未封口、且组头可用的组根。
 *
 * 覆盖所有仍平铺的轮次，而不只是最新一轮：上游会同时把多个轮次留在平铺态（典型是
 * “下一条输入才折起”策略下，新一轮由通知 / 重启续写触发时，上一轮仍是平铺的）。按轮次
 * 过滤会让一次按键只收掉其中一段，得再按一次才收干净。逐轮判断：
 *
 * - 该轮上游已折起（标题 `aria-expanded="false"`）：跳过——正文不在屏上，封口没有意义；
 * - 该轮还在运行（没有标题，上游 `TurnProcessNodeView` 只在 `turn.status === 'closed'` 时渲染）：
 *   只保留**正在输出的那一组**（组标题带流式标记），其余已跑完的组照常封口，长回合跑到一半
 *   按一次就能把已输出完毕的过程收成组头，尾部继续可读；
 * - 该轮已结束：全部封口，与“下一条消息到达之后”的形态一致。
 *
 * 轮次取自组根自己的 `data-chat-turn`，不依赖标题、也不依赖锁标记。
 * @param root - 会话滚动口。
 * @returns 组根列表（按渲染顺序；没有可封口的平铺组时为空）。
 */
export function sealableGroups(root: ParentNode): Element[] {
  if (!supportsSeal()) return []
  const candidates: SealCandidate[] = []
  // 同一个轮次只查一次标题；`null` 表示运行中的轮次（还没有标题）。
  const headers = new Map<string, Element | null>()
  for (const group of root.querySelectorAll(GROUP_SELECTOR)) {
    if (!group.hasAttribute(FLAT_ATTRIBUTE)) continue
    if (group.hasAttribute(SEAL_ATTRIBUTE)) continue
    if (headerContainer(group) === null) continue
    const turn = group.getAttribute(CHAT_TURN_ATTRIBUTE)
    if (turn === null || turn === '') continue
    let header = headers.get(turn)
    if (header === undefined) {
      header = turnHeader(root, turn)
      headers.set(turn, header)
    }
    // 上游已经把这一轮折起：正文不在屏上，封口没有意义，等它重新展开再说。
    if (header !== null && header.getAttribute('aria-expanded') === 'false') continue
    candidates.push({ group, turn, header })
  }
  if (candidates.length === 0) return []
  // 运行中的轮次：最后一组可能还在输出，保留可见；回合结束后（有标题）全部封口。
  const lastOfTurn = new Map<string, number>()
  for (let index = 0; index < candidates.length; index += 1) lastOfTurn.set(candidates[index].turn, index)
  const streaming = new Set<number>()
  for (const index of lastOfTurn.values()) {
    const candidate = candidates[index]
    if (candidate.header === null && groupIsLive(candidate.group)) streaming.add(index)
  }
  const groups: Element[] = []
  for (let index = 0; index < candidates.length; index += 1) {
    if (!streaming.has(index)) groups.push(candidates[index].group)
  }
  return groups
}

/**
 * 封口：写标记并移除组头容器的 `hidden`。
 *
 * 移除 `hidden` 是为了下一条消息到达时不再触发一次 reveal 动画：`useMotionHidden`
 * 只在 `hidden` 由真变假、且元素还带该属性时才跑高度动画。
 * @param groups - `sealableGroups` 的结果，或测试构造的组根。
 * @returns 实际封口的组数（幂等：已封口的组不重复计数）。
 */
export function sealGroups(groups: readonly Element[] | undefined): number {
  if (groups === undefined) return 0
  let sealed = 0
  for (const group of groups) {
    const header = headerContainer(group)
    if (header === null) continue
    if (!group.hasAttribute(SEAL_ATTRIBUTE)) {
      group.setAttribute(SEAL_ATTRIBUTE, '')
      sealed += 1
    }
    if (header.hasAttribute('hidden') && typeof header.removeAttribute === 'function') {
      header.removeAttribute('hidden')
    }
  }
  return sealed
}

/**
 * 撤掉封口：仍处于平铺态的组把组头 `hidden` 写回（恢复平铺形态），分组态的组只移除标记。
 * @param root - 作用域；省略时用 `document`。
 * @returns 清理的组数。
 */
export function clearSeals(root: ParentNode | undefined = typeof document === 'undefined' ? undefined : document): number {
  if (root === undefined || typeof root.querySelectorAll !== 'function') return 0
  let cleared = 0
  for (const group of root.querySelectorAll(`[${SEAL_ATTRIBUTE}]`)) {
    if (group.hasAttribute(FLAT_ATTRIBUTE)) {
      const header = headerContainer(group)
      if (header !== null && !header.hasAttribute('hidden') && typeof header.setAttribute === 'function') {
        header.setAttribute('hidden', '')
      }
    }
    group.removeAttribute(SEAL_ATTRIBUTE)
    cleared += 1
  }
  return cleared
}

/** 安装封口样式；卸载时连同仍生效的封口一起撤掉。 */
export function installCollapseSeal(ctx: Pick<Context, 'effect'>): void {
  ctx.effect(() => acquire(), `${name}: collapse seal style`)
}
