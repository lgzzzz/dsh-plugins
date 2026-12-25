/**
 * `⌘⌥.` / `Ctrl+Alt+.` 折叠后的“封口”：把仍在平铺明细的轮次即时呈现成历史轮次的组头形态。
 *
 * 上游「详细」模式的两种形态由 `deferCollapse` 决定：最新一个 exchange 平铺（组根带
 * `data-group-expanded-mode`，组头容器是普通 `hidden`，组体可见、成员逐行平铺）；更早的轮次
 * 分组（没有该标记，组头可见、组体 `hidden="until-found"`）。发下一条消息后上一轮从前者变成
 * 后者，在 `pin.ts` 把轮次过程锁成展开之后，那正是用户看到的“折叠样式”。本模块让快捷键在
 * 折叠的同一批动作里**立即**切到同一形态，而不是等下一轮消息。
 *
 * 两种时机都走同一条规则：回合已结束的轮次，过程组全部收成组头；回合还在跑的轮次，已跑完的
 * 组照常收成组头。最后一个仍在流式输出的组只有在它还有至少一个更早、非流式、尚未冻结的旧成员
 * 时才收成 **tail 组头**——组头保持可见、组体继续显示；如果只有当前流式成员、所有成员都带流式
 * 标记、或只有最后成员（没有已结束旧成员可概括），则跳过不封口、不显示组头（避免点开为空）。
 * 封口时把组内容（`[data-step-process-content]` 的直接子元素）里**除最后一个成员、
 * 以及子树内带流式标记（`STREAMING_MEMBER_SELECTOR`）的成员之外**的更早旧成员逐个写
 * `data-dsh-collapse-frozen` 冻结：最后一个 / 仍在流式输出的成员保持可见，继续流式追加；
 * 组头收起时 CSS 只隐藏这些冻结的旧成员，之后新追加的成员（尚无冻结标记）继续显示在组头之后。
 * 再次按键会冻结上次封口之后新变成“更早且不在流式输出”的成员（最后成员永远保留，不参与
 * 冻结，也不会因此无限成为候选）。组不再流式（`data-shimmer` 消失）后，tail 规则自动失效，
 * 回到普通封口（组体隐藏，除非组头展开），不需要观察器。流式组找不到组内容、或没有任何可冻结的
 * 更早旧成员时跳过，不吞后续输出，也不显示空组头。
 *
 * 流式封口时组头标题改为静态（注入了组标题 provider 时）：组仍流式期间在组头按钮上写
 * `data-dsh-collapse-static-title`，CSS 隐藏上游的动态标题文本并用 `::after` 显示该静态摘要
 * （只概括已结束步骤，动态状态由仍可见的活跃成员自己的行内标题显示）；`data-shimmer` 消失后
 * 这些规则不再命中，上游自己渲染静态标题。
 *
 * 纯展示层，不改 React 状态、store、设置或消息数据：对“作用域里所有仍是平铺态的组”生效，
 * 轮次取自这些组自己的 `data-chat-turn`。不只看最新一轮：上游在“下一条输入折起”的策略下会把
 * 上一轮也留在平铺态（例如新一轮由通知 / 重启续写触发时），若按轮次过滤，一次按键只能收掉其中
 * 一段，得再按一次才收干净；按键的语义本来就是“收所有过程组”，所以这里逐轮判断：
 * 标题 `aria-expanded="false"`（上游已把整轮折起）的轮次跳过；运行中的轮次没有标题，最后一个
 * 流式组按上面的 tail 规则处理。
 * **不要求锁标记，也不要求有轮次过程标题**：穿插输入的轮次被上游标成 `hasContent=false`，标题
 * 渲染成 `disabled` 且不带 `aria-expanded`；运行中的轮次根本没有标题，锁定器与点击路径都跳过
 * 这两种标题，只有封口能把摊开的明细收成组头。组根写 `data-dsh-collapse-sealed`（普通封口）、
 * 流式封口再写 `data-dsh-collapse-tail`；并移除组头容器的 `hidden`（避免下一条消息到达时
 * `useMotionHidden` 把它当成“从隐藏到显示”跑一次 reveal 动画）；组头始终是上游自己的按钮，
 * 开合状态与语义不受影响。
 *
 * 封口随 `data-group-expanded-mode` 消失（下一轮消息到达）自动失效：CSS 选择器同时要求平铺标记，
 * React 切到分组态后本模块的规则不再命中，组头 / 组体交回上游。卸载时把仍处于平铺态的组头
 * `hidden` 写回，并移除 `data-dsh-collapse-sealed` / `data-dsh-collapse-tail` 与作用域内所有
 * `data-dsh-collapse-frozen`，以及 `<style>`。
 *
 * 与阅读位置补偿的配合：先在封口前采集 `planReadingAnchor`，再 `sealGroups`、点击标题，最后在
 * 微任务里补 `scrollTop`——封口本身会明显改变高度，必须参与补偿。
 *
 * 上游锚点与失败模式见 docs/dsh-turn-process-display-control.md 与
 * docs/dsh-turn-process-display-control/01-collapse-steps.md。
 */
import { PIN_ATTRIBUTE } from './anchors.ts'
import type { GroupTitleProvider } from './group-title.ts'
import { name } from './runtime.ts'
import type { Context } from '@deepseek-ai/cordis'

/** 封口标记；写在 `[data-step-process]` 组根上。 */
export const SEAL_ATTRIBUTE = 'data-dsh-collapse-sealed'

/** 流式 tail 封口标记；写在 `[data-step-process]` 组根上，只在组仍流式时参与 CSS。 */
export const TAIL_ATTRIBUTE = 'data-dsh-collapse-tail'

/** 冻结成员标记；写在流式封口时 `[data-step-process-content]` 的直接子元素上。 */
export const FROZEN_ATTRIBUTE = 'data-dsh-collapse-frozen'

/** 流式组头静态标题属性；写在组头 `[data-process-activity]` 按钮上，值即静态标题文本。 */
export const STATIC_TITLE_ATTRIBUTE = 'data-dsh-collapse-static-title'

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

/** 组内容（成员包装的直接父元素）。 */
export const GROUP_CONTENT_SELECTOR = '[data-step-process-content]'

/**
 * 成员正在流式输出的标记（成员自身或子树内命中任一即算）：ReasoningRow / ToolRow /
 * CommandStatusRow / ProgramCallRow / bash-sample 的 `data-state="running" | "preparing"`、
 * ReasoningRow summary 与 AssistantMarkdown 的 `data-streaming`、TerminalBlock 的
 * `data-running`。流式封口时带这些标记的成员不作为旧内容冻结。
 */
export const STREAMING_MEMBER_SELECTOR = '[data-streaming], [data-running], [data-state="running"], [data-state="preparing"]'

/** 注入样式的标识（`data-plugin-css`）。 */
export const STYLE_ID = 'dsh-turn-process-display-control/collapse-seal.css'

/** 当前注入的组标题 provider；未注入时为 null，流式封口只移除静态标题属性。 */
let titleProvider: GroupTitleProvider | null = null

/**
 * 设置 / 清除组标题 provider（client 在 locale + uiConversation 就绪后设置，卸载置 null）。
 * @param provider - 标题 provider，或 null。
 */
export function setGroupTitleProvider(provider: GroupTitleProvider | null): void {
  titleProvider = provider
}

/**
 * 封口样式。七段都要求「平铺 + 已封口」：
 *
 * - 隐藏组体；组头展开时放回组体；
 * - 流式 tail 组（带 `data-dsh-collapse-tail` 且组头里仍有 `[data-shimmer]`）：组体保持可见；
 *   组头收起（`aria-expanded="false"`）时只隐藏冻结的旧成员（`data-dsh-collapse-frozen`），
 *   最后一个 / 仍在流式输出而未被冻结的成员与新追加的成员继续显示在组头之后；组头展开时
 *   不命中冻结隐藏规则，可回看旧成员；组结束后 shimmer 消失，这两段自动不再命中，回到普通封口；
 * - 组头容器若被上游重新写回 `hidden`，仍然显示（正常情况下 JS 已移除该属性）。
 * - 流式 tail 组且组头按钮带静态标题属性时：隐藏上游动态标题（只保留第一个 leading 图标 /
 *   箭头节点），用 `::after` 显示 `data-dsh-collapse-static-title` 的静态摘要；
 *
 * 隐藏组体与恢复组体的两段都要求组头容器里存在 `[data-process-activity]`：结构变化时宁可
 * 不封口，也不能让组体被藏起来而组头又显示不出来。
 */
export const SEAL_CSS = [
  '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed]:has(> div > [data-process-activity]) > [data-step-process-body] { display: none !important; }',
  '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed]:has(> div > [data-process-activity][aria-expanded="true"]) > [data-step-process-body] { display: block !important; }',
  '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed] > div[hidden]:has([data-process-activity]) { display: block !important; }',
  '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]) > [data-step-process-body] { display: block !important; }',
  '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]):has(> div > [data-process-activity][aria-expanded="false"]) [data-step-process-content] > [data-dsh-collapse-frozen] { display: none !important; }',
  '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]) > div > [data-process-activity][data-dsh-collapse-static-title] > :not(:first-child) { display: none !important; }',
  '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]) > div > [data-process-activity][data-dsh-collapse-static-title]::after { content: attr(data-dsh-collapse-static-title); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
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

/** 组内容元素（成员包装的直接父元素）；找不到时返回 null。 */
function groupContent(group: Element): Element | null {
  if (typeof group.querySelector !== 'function') return null
  return group.querySelector(GROUP_CONTENT_SELECTOR)
}

/** 成员本身或子树内是否带仍在流式输出的标记。 */
function isStreamingMember(member: Element): boolean {
  if (typeof member.matches === 'function' && member.matches(STREAMING_MEMBER_SELECTOR)) return true
  // 测试里的最小假元素没有 matches()，用 closest 是否命中自身兜底。
  if (typeof member.closest === 'function' && member.closest(STREAMING_MEMBER_SELECTOR) === member) return true
  return typeof member.querySelector === 'function' && member.querySelector(STREAMING_MEMBER_SELECTOR) !== null
}

/**
 * 组内容里当前可以冻结的旧成员：`[data-step-process-content]` 的直接元素子节点中，排除
 * 最后一个成员（最新 / 正在追加的尾部，保留可见）与子树内带流式标记的成员（仍在流式输出，
 * 不能当旧内容冻结），只返回其中尚无 `FROZEN_ATTRIBUTE` 的成员。
 * @param content - 组内容元素。
 * @returns 可冻结的成员数组（没有时为空）。
 */
export function freezableMembers(content: Element): Element[] {
  const children = content.children
  if (children === undefined || children === null) return []
  const members = Array.from(children)
  const freezable: Element[] = []
  for (let index = 0; index < members.length - 1; index += 1) {
    const member = members[index]
    if (typeof member.hasAttribute !== 'function' || typeof member.setAttribute !== 'function') continue
    if (member.hasAttribute(FROZEN_ATTRIBUTE)) continue
    if (isStreamingMember(member)) continue
    freezable.push(member)
  }
  return freezable
}

/**
 * 冻结流式组当前的旧成员：只给 `freezableMembers` 里尚未冻结的更早、非流式成员写
 * `FROZEN_ATTRIBUTE`。只有 0/1 个成员、全部是流式成员或都冻结过时可能一个新冻结都没有。
 * @returns 是否有新冻结的成员。
 */
function freezeMembers(group: Element): boolean {
  const content = groupContent(group)
  if (content === null) return false
  let froze = false
  for (const member of freezableMembers(content)) {
    member.setAttribute(FROZEN_ATTRIBUTE, '')
    froze = true
  }
  return froze
}

/** 组头按钮；找不到时返回 null。 */
function activityButton(header: Element): Element | null {
  if (typeof header.querySelector !== 'function') return null
  return header.querySelector(ACTIVITY_SELECTOR)
}

/** 移除组头按钮上的静态标题属性。 */
function removeStaticTitle(header: Element): void {
  const activity = activityButton(header)
  if (activity !== null && typeof activity.removeAttribute === 'function') {
    activity.removeAttribute(STATIC_TITLE_ATTRIBUTE)
  }
}

/**
 * 刷新流式组头按钮上的静态标题属性：provider 返回非空字符串时写入，否则移除；provider 缺失 /
 * 抛错都降级为移除属性，不阻断封口。
 */
function syncStaticTitle(header: Element, group: Element): void {
  const activity = activityButton(header)
  if (activity === null) return
  let title: string | null = null
  try {
    title = titleProvider?.titleFor(group) ?? null
  } catch {
    title = null
  }
  if (title !== null && title !== '') {
    if (typeof activity.setAttribute === 'function') activity.setAttribute(STATIC_TITLE_ATTRIBUTE, title)
  } else {
    removeStaticTitle(header)
  }
}

/**
 * 作用域里需要封口 / 继续冻结成员的平铺过程组根。
 *
 * 覆盖所有仍平铺的轮次，而不只是最新一轮：上游会同时把多个轮次留在平铺态（典型是
 * “下一条输入才折起”策略下，新一轮由通知 / 重启续写触发时，上一轮仍是平铺的）。按轮次
 * 过滤会让一次按键只收掉其中一段，得再按一次才收干净。逐轮判断：
 *
 * - 该轮上游已折起（标题 `aria-expanded="false"`）：跳过——正文不在屏上，封口没有意义；
 * - 其余处于平铺态、尚未封口、组头可用的组都进候选；流式组（组头里有 `data-shimmer`）必须能
 *   找到组内容，且 `freezableMembers(content)` 里至少要有一个更早、非流式、尚未冻结的旧成员，
 *   否则跳过（不封口、不显示组头，也不重复候选）；没有已结束旧成员时保持平铺，避免点开为空；
 * - 已封口的组只有同时带封口与 tail 标记、仍在流式且 `freezableMembers(content)` 里还有未冻结
 *   成员（更早、非流式、尚未冻结）时才再次返回（重复折叠）；已封口非流式、无 tail 或没有可
 *   冻结成员的组跳过——最后一个成员永远被排除，不会因此无限成为候选。
 *
 * 非平铺组跳过。轮次取自组根自己的 `data-chat-turn`，不依赖标题、也不依赖锁标记。
 * @param root - 会话滚动口。
 * @returns 组根列表（按渲染顺序；没有可封口 / 可继续冻结的平铺组时为空）。
 */
export function sealableGroups(root: ParentNode): Element[] {
  if (!supportsSeal()) return []
  const candidates: Element[] = []
  // 同一个轮次只查一次标题；`null` 表示运行中的轮次（还没有标题）。
  const headers = new Map<string, Element | null>()
  for (const group of root.querySelectorAll(GROUP_SELECTOR)) {
    if (!group.hasAttribute(FLAT_ATTRIBUTE)) continue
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
    const live = groupIsLive(group)
    if (live) {
      const content = groupContent(group)
      if (content === null) continue
      // 没有任何更早、非流式、尚未冻结的旧成员可概括：不封口、不重复候选（保持平铺，避免空组头）。
      if (freezableMembers(content).length === 0) continue
      if (!group.hasAttribute(SEAL_ATTRIBUTE)) {
        candidates.push(group)
        continue
      }
      // 已封口：只有流式 tail 组还有可冻结（非最后、不在流式输出）的未冻结成员时才需要再封一次。
      if (group.hasAttribute(TAIL_ATTRIBUTE)) candidates.push(group)
      continue
    }
    if (group.hasAttribute(SEAL_ATTRIBUTE)) continue
    candidates.push(group)
  }
  return candidates
}

/**
 * 封口：写标记、冻结流式组旧成员并移除组头容器的 `hidden`。
 *
 * - 未封口组写 `data-dsh-collapse-sealed`；
 * - 当前仍流式（组头有 `data-shimmer`）且平铺的组写 `data-dsh-collapse-tail`，并把
 *   `freezableMembers`（排除最后一个成员与仍在流式输出的成员）中尚未冻结的旧成员逐个冻结；
 * - 仍流式且平铺的组若找不到组内容或 `freezableMembers` 为空，整组跳过：不写 SEAL/TAIL、
 *   不移组头 `hidden`、不设静态标题（兜底防护，与 `sealableGroups` 的候选条件一致）；
 * 移除 `hidden` 是为了下一条消息到达时不再触发一次 reveal 动画：`useMotionHidden`
 * 只在 `hidden` 由真变假、且元素还带该属性时才跑高度动画。
 * @param groups - `sealableGroups` 的结果，或测试构造的组根。
 * @returns 发生变化的组数：新封口的组 + 有新冻结成员的 tail 组（同一组只计一次）；幂等，
 * 已封口且没有新增时返回 0。
 */
export function sealGroups(groups: readonly Element[] | undefined): number {
  if (groups === undefined) return 0
  let changed = 0
  for (const group of groups) {
    const header = headerContainer(group)
    if (header === null) continue
    const live = groupIsLive(group)
    const flat = group.hasAttribute(FLAT_ATTRIBUTE)
    if (live && flat) {
      const content = groupContent(group)
      // 没有已结束旧成员可冻结的流式组不封口：保持平铺原样，不写标记、不显示组头、不设静态标题。
      if (content === null || freezableMembers(content).length === 0) continue
    }
    let groupChanged = false
    if (!group.hasAttribute(SEAL_ATTRIBUTE)) {
      group.setAttribute(SEAL_ATTRIBUTE, '')
      groupChanged = true
    }
    if (live && flat) {
      if (!group.hasAttribute(TAIL_ATTRIBUTE)) group.setAttribute(TAIL_ATTRIBUTE, '')
      if (freezeMembers(group)) groupChanged = true
      syncStaticTitle(header, group)
    } else {
      // 组不再流式时静态标题属性已无视觉作用，顺手清掉；其他清理路径由 clearSeals 兜底。
      removeStaticTitle(header)
    }
    if (header.hasAttribute('hidden') && typeof header.removeAttribute === 'function') {
      header.removeAttribute('hidden')
    }
    if (groupChanged) changed += 1
  }
  return changed
}

/**
 * 撤掉封口：移除组根 SEAL 与 TAIL 标记、以及作用域内所有 FROZEN 标记；仍处于平铺态的组把
 * 组头 `hidden` 写回（恢复平铺形态），分组态的组只移除组根标记。
 * @param root - 作用域；省略时用 `document`。
 * @returns 清理的组数。
 */
export function clearSeals(root: ParentNode | undefined = typeof document === 'undefined' ? undefined : document): number {
  if (root === undefined || typeof root.querySelectorAll !== 'function') return 0
  let cleared = 0
  const groups = new Set<Element>()
  for (const selector of [`[${SEAL_ATTRIBUTE}]`, `[${TAIL_ATTRIBUTE}]`]) {
    for (const group of root.querySelectorAll(selector)) groups.add(group)
  }
  for (const group of groups) {
    if (group.hasAttribute(FLAT_ATTRIBUTE)) {
      const header = headerContainer(group)
      if (header !== null && !header.hasAttribute('hidden') && typeof header.setAttribute === 'function') {
        header.setAttribute('hidden', '')
      }
    }
    if (typeof group.removeAttribute === 'function') {
      group.removeAttribute(SEAL_ATTRIBUTE)
      group.removeAttribute(TAIL_ATTRIBUTE)
    }
    cleared += 1
  }
  for (const frozen of root.querySelectorAll(`[${FROZEN_ATTRIBUTE}]`)) {
    if (typeof frozen.removeAttribute === 'function') frozen.removeAttribute(FROZEN_ATTRIBUTE)
  }
  for (const activity of root.querySelectorAll(`[${STATIC_TITLE_ATTRIBUTE}]`)) {
    if (typeof activity.removeAttribute === 'function') activity.removeAttribute(STATIC_TITLE_ATTRIBUTE)
  }
  return cleared
}

/** 安装封口样式；卸载时连同仍生效的封口一起撤掉。 */
export function installCollapseSeal(ctx: Pick<Context, 'effect'>): void {
  ctx.effect(() => acquire(), `${name}: collapse seal style`)
}
