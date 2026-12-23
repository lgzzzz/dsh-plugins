/**
 * 运行中的长回合：`⌘⌥.` 也会把最后一个仍在流式输出的过程组收成 tail 组头——组体保持可见，
 * 封口时只冻结更早、已不在流式输出的旧成员（排除最后一个成员与带流式标记的成员）；仍在输出
 * 的最后/流式成员不冻结、继续可见并更新，之后新追加的成员在组头收起时也继续显示。
 *
 * 上游只在本轮结束后才渲染 `[data-turn-process]` 标题，运行中的轮次没有标题、过程组
 * 处于平铺态；仍在输出的成员带流式标记（`data-streaming` / `data-state="running"` 等），
 * 整组的组标题带 `data-shimmer`（来自 `TextShimmer active={!closed}`），跑完后标记消失。
 * 首次按键收全部组（含仍在输出的那一组）；tail 组追加新成员后，变成旧成员且不再流式的成员
 * 才会被再次冻结（最后一个永远保留，流式成员继续排除）；`data-shimmer` 消失后自动回到普通
 * 封口，不再作为重复折叠候选。
 *
 * 本文件装配真实折叠桥，覆盖：首次按键（含 live）、追加新成员后再按、流式成员不冻结、
 * 移除 shimmer 后不再候选、回合结束后整轮封口，以及跟随尾部时折叠不抛错。
 */
import {
  FROZEN_ATTRIBUTE,
  LIVE_ATTRIBUTE,
  SEAL_ATTRIBUTE,
  setGroupTitleProvider,
  STATIC_TITLE_ATTRIBUTE,
  TAIL_ATTRIBUTE,
} from '../src/collapse-seal.ts'
import { installCollapseStepsBridge } from '../src/collapse-steps.ts'
import {
  captureWarnings,
  check,
  checkTrue,
  FakeCtx,
  FakeElement,
  fakeShortcuts,
  finish,
  gesture,
  keydown,
  shortcutContext,
  withWindowDom,
} from './collapse-helpers.mjs'

/** 一个带主会话槽位与滚动口的假页面。 */
function mainScroll() {
  const app = new FakeElement('div')
  const main = app.append(new FakeElement('div', { 'data-slot': 'main.conversation' }))
  const scroll = main.append(new FakeElement('div', { 'data-conversation-scroll': '' }))
  return { app, main, scroll }
}

/** 装配桥接（固定行 + 固定输入观察者 + 终端捕获）。 */
function bridgeHarness() {
  const shortcuts = fakeShortcuts({ platform: 'windows' })
  const ctx = new FakeCtx({ shortcuts })
  const warnings = captureWarnings(() => installCollapseStepsBridge(ctx))
  return { shortcuts, ctx, warnings }
}

/** 按一次 `Ctrl+Alt+.`。 */
function press(shortcuts) {
  const input = keydown(gesture('Period', { control: true, alt: true }), shortcutContext({ target: null }))
  shortcuts.emit(input.input)
  return input
}

/**
 * 一个平铺过程组：组头容器 hidden、组标题（可点开合）、组体、组内容（直接子元素是成员包装）。
 * @param scroll - 主会话滚动口。
 * @param options - 轮次、活动类型、是否仍在输出（组标题流式标记）、成员数、哪些成员下标带流式标记。
 * @returns 组根、组头容器、组标题按钮、组体、组内容与成员元素。
 */
function flatGroup(scroll, { turn = '1', activity = 'commands', live = false, memberCount = 2, streaming = [] } = {}) {
  const root = scroll.append(new FakeElement('div', {
    'data-step-process': '',
    'data-chat-turn': turn,
    'data-group-expanded-mode': 'true',
  }))
  const header = root.append(new FakeElement('div', { hidden: '' }))
  if (live) header.append(new FakeElement('span', { [LIVE_ATTRIBUTE]: '' }))
  const toggle = header.append(new FakeElement('button', { 'data-process-activity': activity, 'aria-expanded': 'false' }))
  const body = root.append(new FakeElement('div', { 'data-step-process-body': '' }))
  const content = body.append(new FakeElement('div', { 'data-step-process-content': '', 'data-chat-flow': '' }))
  const members = []
  for (let index = 0; index < memberCount; index += 1) {
    const member = content.append(new FakeElement('div', { 'data-chat-flow-key': `${turn}:${activity}:member:${index}` }))
    if (streaming.includes(index)) member.setAttribute('data-streaming', '')
    members.push(member)
  }
  return { root, header, toggle, body, content, members }
}

/** 给组内容追加一个新成员（未冻结、默认非流式）。 */
function addMember(group, key, { streaming = false } = {}) {
  const member = group.content.append(new FakeElement('div', { 'data-chat-flow-key': key }))
  if (streaming) member.setAttribute('data-streaming', '')
  group.members.push(member)
  return member
}

/** 已结束轮次的轮次过程标题（运行中的轮次没有这个节点）。 */
function closedHeader(scroll, { turn = '1' } = {}) {
  const row = scroll.append(new FakeElement('div', { 'data-chat-turn': turn, 'data-chat-flow-kind': 'turn-process' }))
  return row.append(new FakeElement('button', {
    'data-turn-process': turn,
    'aria-expanded': 'true',
    'data-turn-process-locked': '',
  }))
}

/** 移除组头里的流式标记（组跑完）。 */
function removeShimmer(group) {
  for (const child of [...group.header.children]) {
    if (child.hasAttribute?.(LIVE_ATTRIBUTE)) child.remove()
  }
}

console.log('--- R① 运行中：首次按键收全部三组（含 live），live 带 tail，只冻结更早且非流式成员 ---')
{
  const { app, scroll } = mainScroll()
  const done1 = flatGroup(scroll, { activity: 'commands' })
  const done2 = flatGroup(scroll, { activity: 'read' })
  // live 组三成员：A、B 已完成，C 仍在输出（带 data-streaming，且是最后一个成员）。
  const live = flatGroup(scroll, { activity: 'edit', live: true, memberCount: 3, streaming: [2] })
  const dom = withWindowDom({ root: app })
  try {
    setGroupTitleProvider({ titleFor: () => '已读取文件并执行了命令' })
    const { shortcuts } = bridgeHarness()
    const press1 = press(shortcuts)
    check('这一按被消费', press1.consumed.count, 1)
    check('三组全部封口（含正在输出的组）', [done1.root.hasAttribute(SEAL_ATTRIBUTE), done2.root.hasAttribute(SEAL_ATTRIBUTE), live.root.hasAttribute(SEAL_ATTRIBUTE)], [true, true, true])
    check('仅流式组带 tail 标记', [done1.root.hasAttribute(TAIL_ATTRIBUTE), done2.root.hasAttribute(TAIL_ATTRIBUTE), live.root.hasAttribute(TAIL_ATTRIBUTE)], [false, false, true])
    check('三组组头都从 hidden 放出', [done1.header.hasAttribute('hidden'), done2.header.hasAttribute('hidden'), live.header.hasAttribute('hidden')], [false, false, false])
    check('live 组更早的 A、B 冻结', [live.members[0].hasAttribute(FROZEN_ATTRIBUTE), live.members[1].hasAttribute(FROZEN_ATTRIBUTE)], [true, true])
    check('仍在流式输出的最后成员 C 不冻结（保持可见尾部）', live.members[2].hasAttribute(FROZEN_ATTRIBUTE), false)
    check('非流式组成员不被冻结', done1.members.map((member) => member.hasAttribute(FROZEN_ATTRIBUTE)), [false, false])
    check('live 组头按钮带静态标题（活跃成员动态行仍可见）', live.toggle.getAttribute(STATIC_TITLE_ATTRIBUTE), '已读取文件并执行了命令')

    const press2 = press(shortcuts)
    check('无新成员时再按不动作', press2.consumed.count, 0)
  } finally {
    setGroupTitleProvider(null)
    dom.restore()
  }
}

console.log('--- R② 追加新成员：只冻结变旧且不再流式的成员；仍流式则不冻结；移除 shimmer 后不再消费 ---')
{
  const { app, scroll } = mainScroll()
  const done1 = flatGroup(scroll, { activity: 'commands' })
  // live 组两成员：A 已完成，B 仍在流式输出（最后一个）。
  const live = flatGroup(scroll, { activity: 'edit', live: true, memberCount: 2, streaming: [1] })
  const dom = withWindowDom({ root: app })
  try {
    const { shortcuts } = bridgeHarness()
    check('先收全部组（含 live）', press(shortcuts).consumed.count, 1)
    const [oldA, oldB] = live.members
    check('live 带 SEAL + TAIL', [live.root.hasAttribute(SEAL_ATTRIBUTE), live.root.hasAttribute(TAIL_ATTRIBUTE)], [true, true])
    check('首次只冻结 A，仍在流式的 B 不冻结', [oldA.hasAttribute(FROZEN_ATTRIBUTE), oldB.hasAttribute(FROZEN_ATTRIBUTE)], [true, false])

    // 追加 D：B 不再最后，但仍带流式标记 → 仍不可冻结，此按不应消费。
    const d = addMember(live, 'edit:new')
    const press2 = press(shortcuts)
    check('B 仍带流式标记时再按不消费', press2.consumed.count, 0)
    check('B 仍带流式标记时不冻结 B 或新成员 D', [oldB.hasAttribute(FROZEN_ATTRIBUTE), d.hasAttribute(FROZEN_ATTRIBUTE)], [false, false])

    // B 的输出结束（流式标记消失）：B 变成可冻结的更早成员，D 仍是最后一个保留。
    oldB.removeAttribute('data-streaming')
    const press3 = press(shortcuts)
    check('B 停止流式后再按被消费', press3.consumed.count, 1)
    check('只冻结变旧的 B，新成员 D 保持未冻结', [oldA.hasAttribute(FROZEN_ATTRIBUTE), oldB.hasAttribute(FROZEN_ATTRIBUTE), d.hasAttribute(FROZEN_ATTRIBUTE)], [true, true, false])
    check('没有可冻结成员后再次按不消费', press(shortcuts).consumed.count, 0)

    // 组跑完：上游撤掉组标题的流式标记。即使之后又追加未冻结成员，也不能再作为候选或冻结。
    removeShimmer(live)
    const late = addMember(live, 'edit:late')
    const press4 = press(shortcuts)
    check('移除 shimmer 后不再消费', press4.consumed.count, 0)
    check('移除 shimmer 后不冻结变旧的 D 或新成员', [d.hasAttribute(FROZEN_ATTRIBUTE), late.hasAttribute(FROZEN_ATTRIBUTE)], [false, false])
    check('普通封口标记仍在', live.root.hasAttribute(SEAL_ATTRIBUTE), true)
    check('done1 仍已封口', done1.root.hasAttribute(SEAL_ATTRIBUTE), true)
  } finally {
    dom.restore()
  }
}

console.log('--- R③ 回合结束后（出现轮次过程标题）：全部封口、流式组冻结更早成员、带锁标题不点开合 ---')
{
  const { app, scroll } = mainScroll()
  const done1 = flatGroup(scroll, { activity: 'commands' })
  const last = flatGroup(scroll, { activity: 'read', live: true, memberCount: 2, streaming: [1] })
  const header = closedHeader(scroll, { turn: '1' })
  const dom = withWindowDom({ root: app })
  try {
    const { shortcuts } = bridgeHarness()
    const press1 = press(shortcuts)
    check('这一按被消费', press1.consumed.count, 1)
    check('两组都封口（有标题时不看流式标记）', [done1.root.hasAttribute(SEAL_ATTRIBUTE), last.root.hasAttribute(SEAL_ATTRIBUTE)], [true, true])
    check('残留 shimmer 的最后一组写 tail 并只冻结更早的非流式成员', [last.root.hasAttribute(TAIL_ATTRIBUTE), last.members[0].hasAttribute(FROZEN_ATTRIBUTE), last.members[1].hasAttribute(FROZEN_ATTRIBUTE)], [true, true, false])
    check('带锁标题没有被点开合', [header.hasAttribute('data-turn-process-locked'), header.clicks, header.getAttribute('aria-expanded')], [true, 0, 'true'])
  } finally {
    dom.restore()
  }
}

console.log('--- R④ 跟随尾部时折叠：不抛错、照常消费、live 同样封口且最后/流式成员不冻结 ---')
{
  const { app, scroll } = mainScroll()
  const tail = scroll.append(new FakeElement('div', { 'data-chat-following-tail': '' }))
  const done1 = flatGroup(scroll, { activity: 'commands' })
  const live = flatGroup(scroll, { activity: 'commands', live: true, memberCount: 3, streaming: [2] })
  const dom = withWindowDom({ root: app })
  try {
    const { shortcuts, warnings } = bridgeHarness()
    const press1 = press(shortcuts)
    check('照常消费', press1.consumed.count, 1)
    check('跟随尾部时不告警', warnings.filter((warning) => warning.includes('阅读位置')).length, 0)
    checkTrue('尾部标记仍在', tail.hasAttribute('data-chat-following-tail'))
    check('live 组同样封口并带 tail', [live.root.hasAttribute(SEAL_ATTRIBUTE), live.root.hasAttribute(TAIL_ATTRIBUTE)], [true, true])
    check('live 更早成员冻结、最后流式成员保持未冻结', live.members.map((member) => member.hasAttribute(FROZEN_ATTRIBUTE)), [true, true, false])
    check('done1 也封口', done1.root.hasAttribute(SEAL_ATTRIBUTE), true)
  } finally {
    dom.restore()
  }
}

console.log('--- R⑤ 无已结束旧成员的流式组：按键不消费；追加新成员使旧成员可冻结后再按才封口 ---')
{
  const { app, scroll } = mainScroll()
  const live = flatGroup(scroll, { activity: 'edit', live: true, memberCount: 1, streaming: [0] })
  const dom = withWindowDom({ root: app })
  try {
    const { shortcuts } = bridgeHarness()
    const press1 = press(shortcuts)
    check('只有单个流式成员（无已结束旧成员）时按键不消费', press1.consumed.count, 0)
    check('未写 SEAL/TAIL，组头仍 hidden', [live.root.hasAttribute(SEAL_ATTRIBUTE), live.root.hasAttribute(TAIL_ATTRIBUTE), live.header.hasAttribute('hidden')], [false, false, true])
    check('成员未冻结', live.members[0].hasAttribute(FROZEN_ATTRIBUTE), false)

    // 第一个成员输出结束（去掉流式标记）并追加新成员：第一个成为可冻结旧成员。
    live.members[0].removeAttribute('data-streaming')
    const next = addMember(live, 'edit:second')
    const press2 = press(shortcuts)
    check('旧成员可冻结后再按被消费', press2.consumed.count, 1)
    check('封口并显示组头，带 SEAL+TAIL', [live.root.hasAttribute(SEAL_ATTRIBUTE), live.root.hasAttribute(TAIL_ATTRIBUTE), live.header.hasAttribute('hidden')], [true, true, false])
    check('只冻结第一个旧成员，第二个保持可见/未冻结', [live.members[0].hasAttribute(FROZEN_ATTRIBUTE), next.hasAttribute(FROZEN_ATTRIBUTE)], [true, false])
  } finally {
    dom.restore()
  }
}

console.log('--- R⑥ 同滚动口另有已结束组：第一次按只封已结束组，空流式组跳过 ---')
{
  const { app, scroll } = mainScroll()
  const done = flatGroup(scroll, { activity: 'commands' })
  const live = flatGroup(scroll, { activity: 'edit', live: true, memberCount: 1, streaming: [0] })
  const dom = withWindowDom({ root: app })
  try {
    const { shortcuts } = bridgeHarness()
    const press1 = press(shortcuts)
    check('这一按被消费（已结束组可封）', press1.consumed.count, 1)
    check('只封已结束组', [done.root.hasAttribute(SEAL_ATTRIBUTE), done.header.hasAttribute('hidden')], [true, false])
    check('流式空组不写 SEAL/TAIL、组头仍 hidden', [live.root.hasAttribute(SEAL_ATTRIBUTE), live.root.hasAttribute(TAIL_ATTRIBUTE), live.header.hasAttribute('hidden')], [false, false, true])
    check('流式成员不冻结', live.members[0].hasAttribute(FROZEN_ATTRIBUTE), false)

    const press2 = press(shortcuts)
    check('再按没有可做工作时不消费', press2.consumed.count, 0)
    check('流式空组仍保持无标记/hidden', [live.root.hasAttribute(SEAL_ATTRIBUTE), live.root.hasAttribute(TAIL_ATTRIBUTE), live.header.hasAttribute('hidden')], [false, false, true])
  } finally {
    dom.restore()
  }
}

finish()
