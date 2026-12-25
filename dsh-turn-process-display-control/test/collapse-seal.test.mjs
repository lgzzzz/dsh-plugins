/**
 * 封口：目标轮次判定、组头显示、组体恢复、幂等与清理。
 *
 * 只构造假 DOM；不装桥、不发按键。封口的 CSS 语义由 `SEAL_CSS` 文本断言，真实几何
 * 由 docs/dsh-turn-process-display-control/01-collapse-steps.md 里的 CDP 验证覆盖。
 */
import {
  clearSeals,
  FLAT_ATTRIBUTE,
  FROZEN_ATTRIBUTE,
  installCollapseSeal,
  LIVE_ATTRIBUTE,
  LOCK_ATTRIBUTE,
  SEAL_ATTRIBUTE,
  SEAL_CSS,
  sealableGroups,
  sealGroups,
  setGroupTitleProvider,
  STATIC_TITLE_ATTRIBUTE,
  STYLE_ID,
  supportsSeal,
  TAIL_ATTRIBUTE,
} from '../src/collapse-seal.ts'
import { check, checkTrue, FakeElement, finish } from './collapse-helpers.mjs'

/**
 * 一个过程组：组头容器 + 组体 + 组内容（成员直接挂在 `[data-step-process-content]` 下）。
 * `activity=false` 时没有组标题按钮；`content=false` 时不渲染组内容。
 * `live=true` 复刻“这一组还在输出”：上游 `TextShimmer active={!closed}` 会在组标题里留
 * `data-shimmer`，跑完之后标记消失。`frozen=true` / `tail=true` 预置冻结 / tail 标记。
 */
function group({
  turn = '1',
  flat = true,
  sealed = false,
  hidden = true,
  activity = true,
  expanded = 'false',
  live = false,
  tail = false,
  content = true,
  members = 1,
  frozen = false,
  streaming = [],
} = {}) {
  const root = new FakeElement('div', {
    'data-step-process': '',
    'data-chat-turn': turn,
    ...(flat ? { [FLAT_ATTRIBUTE]: 'true' } : {}),
    ...(sealed ? { [SEAL_ATTRIBUTE]: '' } : {}),
    ...(tail ? { [TAIL_ATTRIBUTE]: '' } : {}),
  })
  const header = root.append(new FakeElement('div', hidden ? { hidden: '' } : {}))
  if (live) header.append(new FakeElement('span', { [LIVE_ATTRIBUTE]: '' }))
  if (activity) header.append(new FakeElement('button', { 'data-process-activity': 'commands', 'aria-expanded': expanded }))
  const body = root.append(new FakeElement('div', { 'data-step-process-body': '' }))
  let contentEl = null
  const memberEls = []
  if (content) {
    contentEl = body.append(new FakeElement('div', { 'data-step-process-content': '', 'data-chat-flow': '' }))
    for (let index = 0; index < members; index += 1) {
      const member = contentEl.append(new FakeElement('div', { 'data-chat-flow-key': `${turn}:body:${index}` }))
      if (streaming.includes(index)) member.setAttribute('data-streaming', '')
      if (frozen) member.setAttribute(FROZEN_ATTRIBUTE, '')
      memberEls.push(member)
    }
  }
  return { root, header, body, content: contentEl, members: memberEls }
}

/** 给组内容追加一个新成员（未冻结、默认非流式）。 */
function addMember(group, key) {
  const member = group.content.append(new FakeElement('div', { 'data-chat-flow-key': key }))
  group.members.push(member)
  return member
}

/** 移除组头里的流式标记（组跑完）。 */
function removeShimmer(group) {
  for (const child of [...group.header.children]) {
    if (child.hasAttribute?.(LIVE_ATTRIBUTE)) child.remove()
  }
}

/**
 * 一个轮次过程标题行。
 *
 * `unfoldable` 复刻穿插输入的轮次：上游 `hasContent=false`，按钮渲染成 disabled 且
 * 完全不写 `aria-expanded`（见 ChatNodeSeat `hasContent: !interleavedInput && …`）。
 */
function turnHeader(scroll, { turn = '1', locked = true, expanded = true, unfoldable = false } = {}) {
  const row = scroll.append(new FakeElement('div', { 'data-chat-turn': turn, 'data-chat-flow-kind': 'turn-process' }))
  const button = row.append(new FakeElement('button', {
    'data-turn-process': turn,
    ...(unfoldable ? {} : { 'aria-expanded': String(expanded) }),
    ...(locked ? { [LOCK_ATTRIBUTE]: '' } : {}),
  }))
  if (unfoldable) button.disabled = true
  return button
}

/** 标题自身没有轮次值、只能靠最近的 `[data-chat-turn]` 推断时用的标题行。 */
function turnHeaderWithoutOwnTurn(scroll, { turn = '1' } = {}) {
  const row = scroll.append(new FakeElement('div', { 'data-chat-turn': turn, 'data-chat-flow-kind': 'turn-process' }))
  return row.append(new FakeElement('button', { 'data-turn-process': '', 'aria-expanded': 'true' }))
}

/** 一个主会话滚动口。 */
function scroll() {
  return new FakeElement('div', { 'data-conversation-scroll': '' })
}

console.log('--- S① 目标：所有轮次的平铺组（非平铺 / 已封口 / 无组头都不算）---')
{
  const root = scroll()
  turnHeader(root, { turn: '1' })
  turnHeader(root, { turn: '2' })
  const oldFlat = group({ turn: '1' })
  const oldGrouped = group({ turn: '1', flat: false })
  const latest = group({ turn: '2' })
  const grouped = group({ turn: '2', flat: false })
  const sealed = group({ turn: '2', sealed: true })
  const noActivity = group({ turn: '2', activity: false })
  for (const item of [oldFlat, oldGrouped, latest, grouped, sealed, noActivity]) root.append(item.root)
  const groups = sealableGroups(root)
  check('旧轮与最新一轮的平铺组都收', groups.length, 2)
  checkTrue('按渲染顺序返回', groups[0] === oldFlat.root && groups[1] === latest.root)
}

console.log('--- S①b 多个轮次同时平铺（通知 / 重启续写触发的新一轮）：一次按键收干净 ---')
{
  // 上游“下一条输入才折起”的策略会让上一轮与新轮同时是平铺态；中间隔着一行用户消息。
  const root = scroll()
  const oldHeader = turnHeader(root, { turn: '1' })
  const oldFirst = group({ turn: '1' })
  const oldSecond = group({ turn: '1' })
  root.append(oldFirst.root)
  root.append(oldSecond.root)
  root.append(new FakeElement('div', { 'data-chat-turn': '2', 'data-chat-flow-kind': 'user' }))
  turnHeader(root, { turn: '2' })
  const nextFirst = group({ turn: '2' })
  root.append(nextFirst.root)
  const groups = sealableGroups(root)
  check('两个轮次的三个平铺组一次收完', groups.length, 3)
  checkTrue('两轮都覆盖', groups.includes(oldFirst.root) && groups.includes(oldSecond.root) && groups.includes(nextFirst.root))
  check('封口三个', sealGroups(groups), 3)
  check('再按一次无事可做', sealableGroups(root).length, 0)
  check('旧轮标题保持原样', oldHeader.getAttribute('aria-expanded'), 'true')
}

console.log('--- S② 目标不要求锁标记：穿插输入的轮次也能封口 ---')
{
  // 穿插输入：标题 disabled、上游不写 aria-expanded（hasContent=false），锁定器不接管。
  const interleaved = scroll()
  turnHeader(interleaved, { turn: '1', locked: false, unfoldable: true })
  const flat = group({ turn: '1' })
  interleaved.append(flat.root)
  check('穿插输入的轮次也封口', sealableGroups(interleaved).length, 1)

  // 锁定器这一代没写成功（没有锁标记，但标题仍展开）：同样封口。
  const unlocked = scroll()
  turnHeader(unlocked, { turn: '1', locked: false })
  unlocked.append(group({ turn: '1' }).root)
  check('没有锁也封口', sealableGroups(unlocked).length, 1)

  // 上游已经把整轮折起（aria-expanded=false）：正文不在屏上，不再封口。
  const folded = scroll()
  turnHeader(folded, { turn: '1', expanded: false })
  folded.append(group({ turn: '1' }).root)
  check('上游已折时不封', sealableGroups(folded).length, 0)

  // 多个轮次时逐轮判断：折起的那轮跳过，展开的那轮照常封。
  const mixed = scroll()
  turnHeader(mixed, { turn: '1', expanded: false })
  const foldedGroup = group({ turn: '1' })
  mixed.append(foldedGroup.root)
  turnHeader(mixed, { turn: '2' })
  const openGroup = group({ turn: '2' })
  mixed.append(openGroup.root)
  const kept = sealableGroups(mixed)
  checkTrue('只封仍展开的那一轮', kept.length === 1 && kept[0] === openGroup.root)

  // 标题自己没有轮次值时退回最近的 [data-chat-turn]。
  const inherited = scroll()
  turnHeaderWithoutOwnTurn(inherited, { turn: '1' })
  inherited.append(group({ turn: '1' }).root)
  check('轮次值退回祖先标记', sealableGroups(inherited).length, 1)

  check('没有轮次标题', sealableGroups(scroll()).length, 0)
}

console.log('--- S③ 同一轮多个组：全部封口 ---')
{
  const root = scroll()
  turnHeader(root, { turn: '1' })
  const a = group({ turn: '1' })
  const b = group({ turn: '1' })
  root.append(a.root)
  root.append(b.root)
  check('两个组', sealableGroups(root).length, 2)
}

console.log('--- S④ 应用：写标记、移除组头 hidden、幂等 ---')
{
  const root = scroll()
  turnHeader(root, { turn: '1' })
  const first = group({ turn: '1' })
  const second = group({ turn: '1' })
  root.append(first.root)
  root.append(second.root)
  check('封口两个', sealGroups(sealableGroups(root)), 2)
  check('组根有标记', [first.root.hasAttribute(SEAL_ATTRIBUTE), second.root.hasAttribute(SEAL_ATTRIBUTE)], [true, true])
  check('组头 hidden 被移除', [first.header.hasAttribute('hidden'), second.header.hasAttribute('hidden')], [false, false])
  check('组体未被改动', first.body.hasAttribute('hidden'), false)
  check('再次封口不再计数', sealGroups(sealableGroups(root)), 0)
  check('直接重复调用也幂等', sealGroups([first.root, second.root]), 0)
}

console.log('--- S⑤ 组头不可用时整组跳过（不藏内容） ---')
{
  const root = scroll()
  turnHeader(root, { turn: '1' })
  const noActivity = group({ turn: '1', activity: false })
  root.append(noActivity.root)
  check('不进入目标', sealableGroups(root), [])
  check('直接调用也不写标记', sealGroups([noActivity.root]), 0)
  check('组体没有被 CSS 误藏（标记不存在）', noActivity.root.hasAttribute(SEAL_ATTRIBUTE), false)
}

console.log('--- S⑥ 清理：仍平铺的写回 hidden，已分组的只移标记 ---')
{
  const root = scroll()
  turnHeader(root, { turn: '1' })
  const flat = group({ turn: '1' })
  const nowGrouped = group({ turn: '1', flat: false, hidden: false })
  root.append(flat.root)
  root.append(nowGrouped.root)
  sealGroups([flat.root, nowGrouped.root])
  check('清理两个', clearSeals(root), 2)
  check('平铺组恢复 hidden', flat.header.hasAttribute('hidden'), true)
  check('平铺组移除标记', flat.root.hasAttribute(SEAL_ATTRIBUTE), false)
  check('已分组组不写回 hidden', nowGrouped.header.hasAttribute('hidden'), false)
  check('已分组组移除标记', nowGrouped.root.hasAttribute(SEAL_ATTRIBUTE), false)
  check('再次清理为空', clearSeals(root), 0)
}

console.log('--- S⑦ CSS 契约：普通封口 + 流式 tail + 静态标题两段规则 ---')
{
  const rules = SEAL_CSS.split('\n')
  check('规则条数', rules.length, 7)
  checkTrue('隐藏组体要求组头存在', SEAL_CSS.includes(':has(> div > [data-process-activity]) > [data-step-process-body]'))
  checkTrue('组头展开时放回组体', SEAL_CSS.includes('[aria-expanded="true"]) > [data-step-process-body]'))
  checkTrue('组头 hidden 兜底显示', SEAL_CSS.includes('> div[hidden]:has([data-process-activity])'))
  checkTrue('全部带平铺标记', rules.every((line) => line.includes(`[${FLAT_ATTRIBUTE}]`)))
  checkTrue('全部带封口标记', rules.every((line) => line.includes(`[${SEAL_ATTRIBUTE}]`)))
  const tailRules = rules.filter((line) => line.includes(`[${TAIL_ATTRIBUTE}]`))
  check('带 tail 标记的规则四段（可见 + 冻结 + 静态标题两段）', tailRules.length, 4)
  checkTrue('流式 tail 规则都要求 shimmer', tailRules.every((line) => line.includes(':has([data-shimmer])')))
  checkTrue('流式 tail 组体保持可见', rules.includes('[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]) > [data-step-process-body] { display: block !important; }'))
  checkTrue('组头收起时只隐藏冻结旧成员', rules.includes('[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]):has(> div > [data-process-activity][aria-expanded="false"]) [data-step-process-content] > [data-dsh-collapse-frozen] { display: none !important; }'))
  checkTrue('组头展开时不命中冻结隐藏规则（保留展开可回看）', !rules.some((line) => line.includes('data-dsh-collapse-frozen') && line.includes('[aria-expanded="true"]')))
  const staticHide = '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]) > div > [data-process-activity][data-dsh-collapse-static-title] > :not(:first-child) { display: none !important; }'
  const staticShow = '[data-step-process][data-group-expanded-mode][data-dsh-collapse-sealed][data-dsh-collapse-tail]:has([data-shimmer]) > div > [data-process-activity][data-dsh-collapse-static-title]::after { content: attr(data-dsh-collapse-static-title); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }'
  checkTrue('静态标题规则：隐藏上游动态标题文本', rules.includes(staticHide))
  checkTrue('静态标题规则：::after 显示静态标题', rules.includes(staticShow))
  const staticRules = rules.filter((line) => line.includes(STATIC_TITLE_ATTRIBUTE))
  check('静态标题规则两段', staticRules.length, 2)
  checkTrue('静态标题规则仅在 sealed + tail + shimmer 下生效', staticRules.every((line) => line.includes(`[${SEAL_ATTRIBUTE}]`) && line.includes(`[${TAIL_ATTRIBUTE}]`) && line.includes(':has([data-shimmer])')))
  checkTrue('静态标题隐藏规则保留第一个 leading 节点', staticHide.includes('> :not(:first-child)'))
  checkTrue('静态标题内容取属性值', staticShow.includes('content: attr(data-dsh-collapse-static-title)'))
  checkTrue('支持 :has 时启用', supportsSeal())
}

console.log('--- S⑧ 运行中的轮次（还没有过程标题）：最后一组流式组也封口，最后/流式成员不冻结 ---')
{
  // 长回合运行中：没有 [data-turn-process] 标题，三组平铺，最后一组仍在输出。
  const running = scroll()
  const done1 = group({ turn: '1' })
  const done2 = group({ turn: '1' })
  // live 组三个成员：A、B 已完成，C 正在输出（带 data-streaming）。
  const live = group({ turn: '1', live: true, members: 3, streaming: [2] })
  for (const item of [done1, done2, live]) running.append(item.root)
  const targets = sealableGroups(running)
  check('三组（含正在输出的一组）都进入目标', [targets.length, targets[0] === done1.root, targets[1] === done2.root, targets[2] === live.root], [3, true, true, true])
  check('封口三组（发生变化的组数）', sealGroups(targets), 3)
  check('三组都有封口标记', [done1, done2, live].map((item) => item.root.hasAttribute(SEAL_ATTRIBUTE)), [true, true, true])
  check('只有流式组带 tail 标记', [done1.root.hasAttribute(TAIL_ATTRIBUTE), done2.root.hasAttribute(TAIL_ATTRIBUTE), live.root.hasAttribute(TAIL_ATTRIBUTE)], [false, false, true])
  check('流式组里更早的 A、B 冻结', [live.members[0].hasAttribute(FROZEN_ATTRIBUTE), live.members[1].hasAttribute(FROZEN_ATTRIBUTE)], [true, true])
  check('仍在流式输出的 C 不冻结（保留为可见尾部）', live.members[2].hasAttribute(FROZEN_ATTRIBUTE), false)
  check('非流式组的成员不被冻结', done1.members.map((member) => member.hasAttribute(FROZEN_ATTRIBUTE)), [false])
  check('三组组头都从 hidden 放出', [done1.header.hasAttribute('hidden'), done2.header.hasAttribute('hidden'), live.header.hasAttribute('hidden')], [false, false, false])
  check('流式组 tail 规则所需锚点在 DOM 里', live.root.querySelector('[data-step-process-content]') !== null, true)
  check('无新成员时再按没有候选', sealableGroups(running).length, 0)
  check('无新成员时再封返回 0', sealGroups(sealableGroups(running)), 0)
}

console.log('--- S⑧b 流式 tail 组追加新成员：只冻结变成旧成员且已不流式的 C，保留最后一个 D ---')
{
  const root = scroll()
  turnHeader(root, { turn: '1' })
  // A 已完成，B 仍在流式输出（最后一个成员）。
  const live = group({ turn: '1', live: true, members: 2, streaming: [1] })
  root.append(live.root)
  check('首次封口', sealGroups(sealableGroups(root)), 1)
  const [oldA, oldB] = live.members
  check('首次只冻结更早且非流式的 A', [oldA.hasAttribute(FROZEN_ATTRIBUTE), oldB.hasAttribute(FROZEN_ATTRIBUTE)], [true, false])

  // D 追加后 B 不再最后，但仍带流式标记：不可冻结，也不应成为重复候选。
  const d = addMember(live, 'D')
  check('B 仍带流式标记时不进重复候选', sealableGroups(root).length, 0)
  check('B 仍带流式标记时不冻结任何新成员', (sealGroups([live.root]), [oldA.hasAttribute(FROZEN_ATTRIBUTE), oldB.hasAttribute(FROZEN_ATTRIBUTE), d.hasAttribute(FROZEN_ATTRIBUTE)]), [true, false, false])

  // B 的输出结束（流式标记消失）：B 成为可冻结的更早成员，D 仍是最后一个保留未冻结。
  oldB.removeAttribute('data-streaming')
  const candidates = sealableGroups(root)
  check('B 停止流式后再次返回该组', candidates.length === 1 && candidates[0] === live.root, true)
  check('再次封口计 1 个变化组', sealGroups(candidates), 1)
  check('再次封口只冻结 B，D 保持未冻结', [oldA.hasAttribute(FROZEN_ATTRIBUTE), oldB.hasAttribute(FROZEN_ATTRIBUTE), d.hasAttribute(FROZEN_ATTRIBUTE)], [true, true, false])
  check('没有可冻结的未冻结成员后不再返回', sealableGroups(root).length, 0)
  check('没有可冻结的成员后返回 0', sealGroups([live.root]), 0)
  check('直接对已封口组重复调用也不重复计数', sealGroups([live.root]), 0)

  // 再追加 E：D 变成更早且非流式的未冻结成员，再按只冻结 D，E 保留。
  const e = addMember(live, 'E')
  check('追加 E 后再次返回', sealableGroups(root)[0] === live.root, true)
  check('再封口计 1', sealGroups(sealableGroups(root)), 1)
  check('D 被冻结、E 保持未冻结', [d.hasAttribute(FROZEN_ATTRIBUTE), e.hasAttribute(FROZEN_ATTRIBUTE)], [true, false])
  check('全部可冻结成员已冻结后归零', sealGroups(sealableGroups(root)), 0)
}

console.log('--- S⑧c 流式组缺组内容：跳过不吞输出；无 shimmer 后不再作为重复折叠候选，也不冻结新成员 ---')
{
  const missing = scroll()
  const noContent = group({ turn: '1', live: true, content: false })
  missing.append(noContent.root)
  check('缺 data-step-process-content 的流式组不进候选', sealableGroups(missing).length, 0)
  check('经由候选封口时不会被写标记', sealGroups(sealableGroups(missing)), 0)
  check('没有被写 SEAL', noContent.root.hasAttribute(SEAL_ATTRIBUTE), false)
  check('没有被写 TAIL', noContent.root.hasAttribute(TAIL_ATTRIBUTE), false)

  const root = scroll()
  const live = group({ turn: '1', live: true, members: 2 })
  root.append(live.root)
  check('先封口', sealGroups(sealableGroups(root)), 1)
  check('最后一个成员 B 未冻结', live.members[1].hasAttribute(FROZEN_ATTRIBUTE), false)
  // 移除流式标记（组跑完）；即使之后追加了未冻结成员，也不再作为重复折叠候选。
  removeShimmer(live)
  const late = addMember(live, 'late')
  check('无 shimmer 后不再返回已封口 tail 组', sealableGroups(root).length, 0)
  check('无 shimmer 后不冻结变旧的 B 或新成员', (sealGroups(sealableGroups(root)), [live.members[1].hasAttribute(FROZEN_ATTRIBUTE), late.hasAttribute(FROZEN_ATTRIBUTE)]), [false, false])
  check('组仍有封口标记', live.root.hasAttribute(SEAL_ATTRIBUTE), true)
}

console.log('--- S⑧d 已封口但无 TAIL 的流式组跳过；仅一个流式成员（无已结束旧成员）时不封口、不显示组头 ---')
{
  const root = scroll()
  const sealedNoTail = group({ turn: '1', sealed: true, live: true, hidden: false, members: 2 })
  root.append(sealedNoTail.root)
  check('已封口无 TAIL 的流式组不进候选', sealableGroups(root).length, 0)
  check('其成员不被冻结', [sealedNoTail.members[0].hasAttribute(FROZEN_ATTRIBUTE), sealedNoTail.members[1].hasAttribute(FROZEN_ATTRIBUTE)], [false, false])

  setGroupTitleProvider({ titleFor: () => '不应写入' })
  try {
    const onlyLive = scroll()
    const live = group({ turn: '1', live: true, members: 1, streaming: [0] })
    onlyLive.append(live.root)
    const button = live.header.querySelector('[data-process-activity]')
    check('仅一个流式成员（无已结束旧成员）不进候选', sealableGroups(onlyLive).length, 0)
    check('经由候选封口返回 0', sealGroups(sealableGroups(onlyLive)), 0)
    check('直接调用 sealGroups([组]) 也返回 0', sealGroups([live.root]), 0)
    check('无 SEAL / TAIL / 静态标题，组头仍 hidden', [live.root.hasAttribute(SEAL_ATTRIBUTE), live.root.hasAttribute(TAIL_ATTRIBUTE), button.hasAttribute(STATIC_TITLE_ATTRIBUTE), live.header.hasAttribute('hidden')], [false, false, false, true])
    check('成员不冻结', live.members[0].hasAttribute(FROZEN_ATTRIBUTE), false)
    check('后续不再候选/不再计数', [sealableGroups(onlyLive).length, sealGroups([live.root])], [0, 0])
  } finally {
    setGroupTitleProvider(null)
  }
}

console.log('--- S⑧e 有轮次标题时：流式组照样封口并冻结旧成员；disabled 标题仍整轮封口 ---')
{
  // 回合结束后（有标题）：即使残留流式标记也按整轮全部收，避免永远收不起来。
  const closed = scroll()
  turnHeader(closed, { turn: '1' })
  const closedFirst = group({ turn: '1' })
  const closedLast = group({ turn: '1', live: true, members: 2, streaming: [1] })
  closed.append(closedFirst.root)
  closed.append(closedLast.root)
  check('有标题时两组都进候选', sealableGroups(closed).length, 2)
  check('两组都封口', sealGroups(sealableGroups(closed)), 2)
  check('残留 shimmer 的最后一组仍写 tail 并只冻结更早的非流式成员', [closedLast.root.hasAttribute(TAIL_ATTRIBUTE), closedLast.members[0].hasAttribute(FROZEN_ATTRIBUTE), closedLast.members[1].hasAttribute(FROZEN_ATTRIBUTE)], [true, true, false])
  check('无 shimmer 的第一组不写 tail', closedFirst.root.hasAttribute(TAIL_ATTRIBUTE), false)

  // 完全展开模式 / 已中止的轮次：标题 disabled 但仍是“已结束”，整轮封口。
  const disabledTurn = scroll()
  const disabledHeader = turnHeader(disabledTurn, { turn: '1' })
  disabledHeader.disabled = true
  disabledTurn.append(group({ turn: '1' }).root)
  check('disabled 标题仍按整轮封口', sealableGroups(disabledTurn).length, 1)
}

console.log('--- S⑧f 重复折叠候选要求：SEAL+TAIL、流式、平铺、freezableMembers 中有未冻结成员 ---')
{
  // 非平铺的已封口 tail 组跳过。
  const grouped = scroll()
  turnHeader(grouped, { turn: '1' })
  const notFlat = group({ turn: '1', flat: false, sealed: true, tail: true, live: true, hidden: false, members: 2 })
  grouped.append(notFlat.root)
  check('非平铺组不进重复折叠候选', sealableGroups(grouped).length, 0)

  // 已封口 tail 组（平铺、流式）但可冻结成员全已冻结：跳过（最后一个永远排除，不能无限候选）。
  const frozenAll = scroll()
  turnHeader(frozenAll, { turn: '1' })
  const allFrozen = group({ turn: '1', sealed: true, tail: true, live: true, hidden: false, frozen: true, members: 2 })
  frozenAll.append(allFrozen.root)
  check('成员全已冻结时不进候选', sealableGroups(frozenAll).length, 0)

  // 同一轮有已封口 tail 组与新平铺组：两者都按顺序返回。
  const mixed = scroll()
  turnHeader(mixed, { turn: '1' })
  const tailGroup = group({ turn: '1', sealed: true, tail: true, live: true, hidden: false, members: 2 })
  const freshGroup = group({ turn: '1' })
  mixed.append(tailGroup.root)
  mixed.append(freshGroup.root)
  const candidates = sealableGroups(mixed)
  check('按渲染顺序返回 tail 组与新组', [candidates.length, candidates[0] === tailGroup.root, candidates[1] === freshGroup.root], [2, true, true])
}

console.log('--- S⑧g 流式成员标记的四种形态（自身/子树）都排除冻结；单个普通最后成员不封口 ---')
{
  const root = scroll()
  turnHeader(root, { turn: '1' })
  const live = group({ turn: '1', live: true, members: 6 })
  // 0 已完成；1 data-streaming；2 data-state=running；3 子树 data-running；4 data-state=preparing；5 最后一个（普通）。
  live.members[1].setAttribute('data-streaming', '')
  live.members[2].setAttribute('data-state', 'running')
  live.members[3].append(new FakeElement('span', { 'data-running': '' }))
  live.members[4].setAttribute('data-state', 'preparing')
  root.append(live.root)
  check('封口计 1', sealGroups(sealableGroups(root)), 1)
  check('只冻结最早已完成成员，四种流式形态与最后成员都不冻结', live.members.map((member) => member.hasAttribute(FROZEN_ATTRIBUTE)), [true, false, false, false, false, false])
  check('流式组仍有 SEAL+TAIL', [live.root.hasAttribute(SEAL_ATTRIBUTE), live.root.hasAttribute(TAIL_ATTRIBUTE)], [true, true])

  // 只有一个普通最后成员（无更早可冻结旧成员）：不进候选、不封口、不显示组头。
  const single = scroll()
  const only = group({ turn: '1', live: true, members: 1 })
  single.append(only.root)
  const onlyButton = only.header.querySelector('[data-process-activity]')
  setGroupTitleProvider({ titleFor: () => '不应写入' })
  try {
    check('单成员流式组不进候选', sealableGroups(single).length, 0)
    check('封口返回 0', sealGroups(sealableGroups(single)), 0)
    check('无 SEAL/TAIL/静态标题且组头仍 hidden', [only.root.hasAttribute(SEAL_ATTRIBUTE), only.root.hasAttribute(TAIL_ATTRIBUTE), onlyButton.hasAttribute(STATIC_TITLE_ATTRIBUTE), only.header.hasAttribute('hidden')], [false, false, false, true])
    check('直接调用 sealGroups 仍跳过且不移 hidden', [sealGroups([only.root]), only.header.hasAttribute('hidden')], [0, true])
    check('最后一个成员不冻结', only.members[0].hasAttribute(FROZEN_ATTRIBUTE), false)
  } finally {
    setGroupTitleProvider(null)
  }
}

console.log('--- S⑧h 全流式成员不封口；同会话只封已结束组；旧成员可冻结后再按才封口 ---')
{
  // 多成员但全部带流式标记（自身/子树）+ 最后成员：没有可冻结旧成员，不进候选、不封口。
  const allStreaming = scroll()
  const live = group({ turn: '1', live: true, members: 4 })
  live.members[0].setAttribute('data-streaming', '')
  live.members[1].setAttribute('data-state', 'running')
  live.members[2].append(new FakeElement('span', { 'data-running': '' }))
  live.members[3].append(new FakeElement('span', { 'data-state': 'preparing' }))
  allStreaming.append(live.root)
  const liveButton = live.header.querySelector('[data-process-activity]')
  setGroupTitleProvider({ titleFor: () => '不应写入' })
  try {
    check('全流式成员不进候选', sealableGroups(allStreaming).length, 0)
    check('sealGroups([组]) 返回 0', sealGroups([live.root]), 0)
    check('无 SEAL/TAIL/静态标题且组头仍 hidden', [live.root.hasAttribute(SEAL_ATTRIBUTE), live.root.hasAttribute(TAIL_ATTRIBUTE), liveButton.hasAttribute(STATIC_TITLE_ATTRIBUTE), live.header.hasAttribute('hidden')], [false, false, false, true])
    check('所有成员均未冻结', live.members.map((member) => member.hasAttribute(FROZEN_ATTRIBUTE)), [false, false, false, false])
  } finally {
    setGroupTitleProvider(null)
  }

  // 同会话另有已结束组：只封已结束组，流式空组跳过并保持 hidden。
  const mixed = scroll()
  turnHeader(mixed, { turn: '1' })
  const closed = group({ turn: '1' })
  const streamOnly = group({ turn: '1', live: true, members: 1, streaming: [0] })
  mixed.append(closed.root)
  mixed.append(streamOnly.root)
  const candidates = sealableGroups(mixed)
  check('只把已结束组放进候选', [candidates.length, candidates[0] === closed.root], [1, true])
  check('只封已结束组（变化组数 1）', sealGroups(candidates), 1)
  check('已结束组封口、组头显示', [closed.root.hasAttribute(SEAL_ATTRIBUTE), closed.header.hasAttribute('hidden')], [true, false])
  check('流式空组无标记、组头仍 hidden', [streamOnly.root.hasAttribute(SEAL_ATTRIBUTE), streamOnly.root.hasAttribute(TAIL_ATTRIBUTE), streamOnly.header.hasAttribute('hidden')], [false, false, true])
  check('全部处理完后再无候选', sealableGroups(mixed).length, 0)

  // 给单流式组追加新成员并把第一个成员的流式标记去掉：第一个变成可冻结旧成员，再封只冻结第一个。
  const later = scroll()
  const liveLater = group({ turn: '1', live: true, members: 1, streaming: [0] })
  later.append(liveLater.root)
  const first = liveLater.members[0]
  const appended = addMember(liveLater, 'D')
  check('追加新成员但第一个仍带流式标记：不进候选', sealableGroups(later).length, 0)
  first.removeAttribute('data-streaming')
  const retry = sealableGroups(later)
  check('第一个不再流式后进候选', retry.length === 1 && retry[0] === liveLater.root, true)
  check('再次封口计 1', sealGroups(retry), 1)
  check('只冻结旧的第一个，新成员保持未冻结', [first.hasAttribute(FROZEN_ATTRIBUTE), appended.hasAttribute(FROZEN_ATTRIBUTE)], [true, false])
  check('封口后带 SEAL+TAIL 且组头显示', [liveLater.root.hasAttribute(SEAL_ATTRIBUTE), liveLater.root.hasAttribute(TAIL_ATTRIBUTE), liveLater.header.hasAttribute('hidden')], [true, true, false])
  check('无新的可冻结成员后不再候选', sealableGroups(later).length, 0)
}

console.log('--- S⑨ 样式：只插一条、共用、卸载移除并清封口 ---')
{
  const makeDocument = () => {
    const doc = {
      head: {
        nodes: [],
        append(node) {
          doc.head.nodes.push(node)
          node.parent = doc.head
        },
      },
      createElement(tag) {
        return {
          tag,
          dataset: {},
          textContent: '',
          removed: false,
          remove() { this.removed = true },
        }
      },
      querySelector() { return null },
      querySelectorAll() { return [] },
    }
    return doc
  }
  const previous = globalThis.document
  const doc = makeDocument()
  globalThis.document = doc
  try {
    const effects = []
    const ctx = {
      effect(callback, label) {
        effects.push({ disposer: callback(), label })
      },
    }
    installCollapseSeal(ctx)
    installCollapseSeal(ctx)
    check('两个作用域共用一条样式', doc.head.nodes.length, 1)
    check('样式标识', doc.head.nodes[0]?.dataset?.pluginCss, STYLE_ID)
    check('样式所属插件', doc.head.nodes[0]?.dataset?.plugin, 'dsh-turn-process-display-control')
    check('样式内容', doc.head.nodes[0]?.textContent, SEAL_CSS)
    check('effect 标签', effects.map((item) => item.label), [
      'dsh-turn-process-display-control: collapse seal style',
      'dsh-turn-process-display-control: collapse seal style',
    ])

    effects[0].disposer()
    check('还有一个持有者时不移除', doc.head.nodes[0]?.removed, false)
    effects[1].disposer()
    check('最后一个持有者移除样式', doc.head.nodes[0]?.removed, true)
  } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
}

console.log('--- S⑩ 清理：tail / 冻结成员一并移除并恢复 hidden ---')
{
  const root = scroll()
  const live = group({ turn: '1', live: true, members: 3, streaming: [2] })
  root.append(live.root)
  check('封口流式组', sealGroups(sealableGroups(root)), 1)
  check('封口后带 TAIL，前两个成员冻结、流式最后成员不冻结', [live.root.hasAttribute(TAIL_ATTRIBUTE), ...live.members.map((member) => member.hasAttribute(FROZEN_ATTRIBUTE))], [true, true, true, false])
  check('清理一个组', clearSeals(root), 1)
  check('移除 SEAL', live.root.hasAttribute(SEAL_ATTRIBUTE), false)
  check('移除 TAIL', live.root.hasAttribute(TAIL_ATTRIBUTE), false)
  check('冻结成员全部解冻', live.members.map((member) => member.hasAttribute(FROZEN_ATTRIBUTE)), [false, false, false])
  check('平铺组头恢复 hidden', live.header.hasAttribute('hidden'), true)
  check('再次清理为空', clearSeals(root), 0)

  // 没有封口标记但残留 TAIL / FROZEN 的极端情形也能清掉。
  const stray = scroll()
  const strayRoot = new FakeElement('div', { 'data-step-process': '', [TAIL_ATTRIBUTE]: '' })
  const strayHeader = strayRoot.append(new FakeElement('div', {}))
  strayHeader.append(new FakeElement('button', { 'data-process-activity': 'commands', 'aria-expanded': 'false' }))
  const strayMember = strayRoot.append(new FakeElement('div', { 'data-step-process-content': '' }))
    .append(new FakeElement('div', { [FROZEN_ATTRIBUTE]: '' }))
  stray.append(strayRoot)
  check('孤立 TAIL / FROZEN 也能清理', clearSeals(stray), 1)
  check('孤立 TAIL 被移除', strayRoot.hasAttribute(TAIL_ATTRIBUTE), false)
  check('孤立 FROZEN 被移除', strayMember.hasAttribute(FROZEN_ATTRIBUTE), false)
  check('缺少平铺标记时不动组头 hidden', strayHeader.hasAttribute('hidden'), false)
}

console.log('--- S⑪ 组头静态标题：provider 注入 / 重复刷新 / null 降级 / 清理 ---')
{
  const root = scroll()
  turnHeader(root, { turn: '1' })
  const live = group({ turn: '1', live: true, members: 2 })
  root.append(live.root)
  const button = live.header.querySelector('[data-process-activity]')
  let title = '已完成分析'
  let calls = 0
  setGroupTitleProvider({
    titleFor: (target) => {
      calls += 1
      return target === live.root ? title : null
    },
  })
  try {
    check('首次封口', sealGroups(sealableGroups(root)), 1)
    check('live 组头按钮写入静态标题', button.getAttribute(STATIC_TITLE_ATTRIBUTE), '已完成分析')
    check('provider 按组调用一次', calls, 1)
    check('首个成员冻结、最后成员未冻结', live.members.map((member) => member.hasAttribute(FROZEN_ATTRIBUTE)), [true, false])

    title = '已读取文件并执行了命令'
    const d = addMember(live, 'D')
    check('重复按键冻结新可冻结成员', sealGroups(sealableGroups(root)), 1)
    check('重复按键刷新静态标题', button.getAttribute(STATIC_TITLE_ATTRIBUTE), '已读取文件并执行了命令')
    check('第二个成员被冻结、新成员未冻结', [live.members[1].hasAttribute(FROZEN_ATTRIBUTE), d.hasAttribute(FROZEN_ATTRIBUTE)], [true, false])

    // provider 返回 null：移除属性，但封口与冻结照常。
    setGroupTitleProvider({ titleFor: () => null })
    const e = addMember(live, 'E')
    check('provider 返回 null 时仍封口并冻结新的可冻结成员', sealGroups(sealableGroups(root)), 1)
    check('provider 返回 null 时移除静态标题属性', button.hasAttribute(STATIC_TITLE_ATTRIBUTE), false)
    check('D 被冻结、E 未冻结', [d.hasAttribute(FROZEN_ATTRIBUTE), e.hasAttribute(FROZEN_ATTRIBUTE)], [true, false])

    // 未注入 provider：不设属性也不抛错。
    setGroupTitleProvider(null)
    const noProvider = scroll()
    const live2 = group({ turn: '1', live: true, members: 2 })
    noProvider.append(live2.root)
    check('未注入 provider 仍封口', sealGroups(sealableGroups(noProvider)), 1)
    const button2 = live2.header.querySelector('[data-process-activity]')
    check('未注入 provider 不设静态标题属性', button2.hasAttribute(STATIC_TITLE_ATTRIBUTE), false)

    // 注入 provider 后对已有流式组重复按键：设置并刷新静态标题；clearSeals 清掉属性。
    setGroupTitleProvider({ titleFor: () => '已读取文件' })
    addMember(live2, 'F')
    check('注入 provider 后重复按键', sealGroups(sealableGroups(noProvider)), 1)
    check('静态标题写入', button2.getAttribute(STATIC_TITLE_ATTRIBUTE), '已读取文件')
    check('clearSeals 清掉静态标题属性', (clearSeals(noProvider), button2.hasAttribute(STATIC_TITLE_ATTRIBUTE)), false)

    // provider 抛错：降级为移除属性，不阻断封口。
    setGroupTitleProvider({ titleFor: () => { throw new Error('provider boom') } })
    const broken = scroll()
    const live3 = group({ turn: '1', live: true, members: 2 })
    broken.append(live3.root)
    check('provider 抛错仍封口', sealGroups(sealableGroups(broken)), 1)
    check('provider 抛错时不设静态标题且不抛错', live3.header.querySelector('[data-process-activity]').hasAttribute(STATIC_TITLE_ATTRIBUTE), false)

    // 组不再流式时由 sealGroups 顺手移除已有静态标题。
    setGroupTitleProvider({ titleFor: () => '旧静态标题' })
    const ended = scroll()
    const endedLive = group({ turn: '1', live: true, members: 2 })
    ended.append(endedLive.root)
    check('结束前封口设静态标题', sealGroups(sealableGroups(ended)), 1)
    const endedButton = endedLive.header.querySelector('[data-process-activity]')
    check('结束前标题已设', endedButton.getAttribute(STATIC_TITLE_ATTRIBUTE), '旧静态标题')
    removeShimmer(endedLive)
    sealGroups([endedLive.root])
    check('组不再流式时 sealGroups 移除静态标题', endedButton.hasAttribute(STATIC_TITLE_ATTRIBUTE), false)

    // 非流式（普通封口）组不写静态标题属性。
    setGroupTitleProvider({ titleFor: () => '不应写入' })
    const closed = scroll()
    turnHeader(closed, { turn: '1' })
    const normal = group({ turn: '1' })
    closed.append(normal.root)
    check('普通封口一组', sealGroups(sealableGroups(closed)), 1)
    check('非流式组不写静态标题属性', normal.header.querySelector('[data-process-activity]').hasAttribute(STATIC_TITLE_ATTRIBUTE), false)
  } finally {
    setGroupTitleProvider(null)
  }
}

finish()
