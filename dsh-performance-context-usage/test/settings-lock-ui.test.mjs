/**
 * 客户端设置页锁定 UI：只按结构锁定 display 槽里 `data-plugin="@deepseek-ai/dsh-client-ui-chat"`
 * 且恰好 1 个菜单按钮的 performance-usage 行；禁用 + 标记、点击捕获兜底、菜单收起、
 * 重渲染重标记、卸载清理、歧义时跳过，以及与 turn-process-control 三按钮锁互不干扰。
 *
 * 用 dom-helpers.mjs 的 FakeElement / FakeDocument / FakeObserver；定时器用真实 setTimeout。
 */
import {
  CHAT_PLUGIN_ID,
  DISPLAY_SLOT_KEY,
  DISPLAY_SLOT_SELECTOR,
  LOCK_ATTRIBUTE,
  LOCK_CSS,
  OPTION_BUTTON_SELECTOR,
  PERFORMANCE_USAGE_BUTTONS,
  PLUGIN_ATTRIBUTE,
  SLOT_ITEM_ATTRIBUTE,
  SYNC_DELAY_MS,
  findPerformanceUsageButtons,
  installSettingsLockUi,
} from '../src/settings-lock-ui.ts'
import { FakeDocument, FakeElement, FakeObserver } from './dom-helpers.mjs'
import { check, checkTrue, finish } from './helpers.mjs'

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

/** 带样式容器与假 MutationObserver 的假 document。 */
function makeDoc({ withObserver = true } = {}) {
  FakeObserver.reset()
  const root = new FakeElement('html')
  return new FakeDocument({ root, withObserver })
}

function addDisplaySlot(root) {
  return root.append(new FakeElement('div', { 'data-slot': DISPLAY_SLOT_KEY }))
}

/** 往容器里加一个槽项（默认 ui-chat 的 N 菜单按钮行）。 */
function addMenuRow(container, { count = 1, plugin = CHAT_PLUGIN_ID, expandedFirst = false, text = '' } = {}) {
  const item = container.append(new FakeElement('div', {
    [PLUGIN_ATTRIBUTE]: plugin,
    [SLOT_ITEM_ATTRIBUTE]: '',
  }))
  if (text !== '') item.textContent = text
  const buttons = []
  for (let i = 0; i < count; i += 1) {
    const row = item.append(new FakeElement('div'))
    const button = row.append(new FakeElement('button', {
      type: 'button',
      'aria-haspopup': 'menu',
      'aria-expanded': String(expandedFirst && i === 0),
    }))
    if (expandedFirst && i === 0) {
      button.onClick = (self) => self.setAttribute('aria-expanded', 'false')
    }
    buttons.push(button)
  }
  return { item, buttons }
}

/** 一个没有菜单按钮的开关行（developer-tools / action-cards 的 Switch）。 */
function addSwitchRow(container, plugin) {
  const item = container.append(new FakeElement('div', {
    [PLUGIN_ATTRIBUTE]: plugin,
    [SLOT_ITEM_ATTRIBUTE]: '',
  }))
  item.append(new FakeElement('button', { type: 'button', role: 'switch', 'aria-checked': 'false' }))
  return item
}

/** 往一项里重建成 count 个菜单按钮（模拟 React 重渲染换节点）。 */
function replaceMenuButtons(item, count) {
  for (const row of [...item.children]) row.remove()
  const buttons = []
  for (let i = 0; i < count; i += 1) {
    const row = item.append(new FakeElement('div'))
    buttons.push(row.append(new FakeElement('button', {
      type: 'button',
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
    })))
  }
  return buttons
}

/** 捕获阶段 click 事件的最小形状。 */
function clickEvent(target) {
  const event = {
    target,
    prevented: 0,
    stopped: 0,
    preventDefault() { event.prevented += 1 },
    stopPropagation() { event.stopped += 1 },
  }
  return event
}

const isLocked = (button) => button.disabled === true
  && button.hasAttribute('disabled')
  && button.hasAttribute(LOCK_ATTRIBUTE)

const isRestored = (button) => button.disabled !== true
  && !button.hasAttribute('disabled')
  && !button.hasAttribute(LOCK_ATTRIBUTE)

console.log('--- U1 选择器与样式常量（不依赖文案 / 哈希类名） ---')
{
  check('display 槽键', DISPLAY_SLOT_KEY, 'settings.general.group.display.item')
  check('display 槽容器选择器', DISPLAY_SLOT_SELECTOR, '[data-slot="settings.general.group.display.item"]')
  check('槽项属性', SLOT_ITEM_ATTRIBUTE, 'data-slot-item')
  check('提供方属性', PLUGIN_ATTRIBUTE, 'data-plugin')
  check('ui-chat 包名锚点', CHAT_PLUGIN_ID, '@deepseek-ai/dsh-client-ui-chat')
  check('选项按钮选择器', OPTION_BUTTON_SELECTOR, 'button[aria-haspopup="menu"]')
  check('performance-usage 行按钮数', PERFORMANCE_USAGE_BUTTONS, 1)
  check('锁定标记属性', LOCK_ATTRIBUTE, 'data-dsh-stats-ttft-settings-locked')
  checkTrue('样式含 cursor: default', LOCK_CSS.includes('cursor: default'))
  checkTrue('样式降低不透明度', LOCK_CSS.includes('opacity'))
  checkTrue('样式锚在锁定标记上', LOCK_CSS.includes(`[${LOCK_ATTRIBUTE}]`))
  check('同步延迟', SYNC_DELAY_MS, 16)
  checkTrue('选择器不依赖本地化文案', !DISPLAY_SLOT_SELECTOR.includes('performance')
    && !OPTION_BUTTON_SELECTOR.includes('performance')
    && !CHAT_PLUGIN_ID.includes('performance'))
}

console.log('--- U2 安装：只命中 display 槽里 ui-chat 的单菜单按钮行 ---')
{
  const doc = makeDoc()
  const root = doc.documentElement
  const slot = addDisplaySlot(root)
  const permission = addMenuRow(slot, { plugin: '@deepseek-ai/dsh-client-ui-permission-presets' })
  const transcript = addMenuRow(slot, { count: 3, text: '任意文案 A' })
  const twoButtonChat = addMenuRow(slot, { count: 2 })
  const performance = addMenuRow(slot, { count: 1, text: '任意文案 B' })
  const actionCards = addSwitchRow(slot, '@deepseek-ai/dsh-client-ui-action-cards')
  const developerTools = addSwitchRow(slot, '@deepseek-ai/dsh-client-ui-settings-general')
  const interaction = root.append(new FakeElement('div', { 'data-slot': 'settings.general.group.interaction.item' }))
  const linkOpening = addMenuRow(interaction, { count: 1 })
  const otherSlot = root.append(new FakeElement('div', { 'data-slot': 'some.other.slot' }))
  const foreign = addMenuRow(otherSlot, { count: 1 })

  const dispose = installSettingsLockUi(doc)
  check('结构定位只命中 1 个按钮', findPerformanceUsageButtons(doc).length, 1)
  checkTrue('命中的就是 performance-usage 的按钮', findPerformanceUsageButtons(doc)[0] === performance.buttons[0])
  check('performance-usage 按钮被禁用并标记', isLocked(performance.buttons[0]), true)
  check('三按钮 transcript-view 行不受影响', transcript.buttons.some(isLocked), false)
  check('同插件两按钮行不受影响', twoButtonChat.buttons.some(isLocked), false)
  check('permission 单按钮行（其它包）不受影响', isLocked(permission.buttons[0]), false)
  check('link-opening（interaction 槽）不受影响', isLocked(linkOpening.buttons[0]), false)
  check('其它槽里的 ui-chat 单按钮行不受影响', isLocked(foreign.buttons[0]), false)
  check('action-cards 开关行不受影响', actionCards.children.some((b) => b.disabled === true), false)
  check('developer-tools 开关行不受影响', developerTools.children.some((b) => b.disabled === true), false)
  check('不隐藏行：项仍在原地', [performance.item.removed, performance.item.parent === slot], [false, true])

  check('注入一条样式', doc.head.nodes.length, 1)
  check('样式 data-plugin 是插件名', doc.head.nodes[0]?.dataset?.plugin, 'dsh-performance-context-usage')
  check('样式内容', doc.head.nodes[0]?.textContent, LOCK_CSS)

  const observer = FakeObserver.last()
  checkTrue('观察 document.documentElement', observer.observed[0]?.target === doc.documentElement)
  check('观察 childList + subtree + attributes', [
    observer.observed[0]?.options?.childList,
    observer.observed[0]?.options?.subtree,
    observer.observed[0]?.options?.attributes,
  ], [true, true, true])
  check('注册了捕获阶段的 click 监听', doc.listeners.some((item) => item.type === 'click' && item.capture === true), true)

  dispose()
  check('卸载后 performance-usage 按钮恢复', isRestored(performance.buttons[0]), true)
  check('卸载移除样式', doc.head.nodes.length, 0)
  check('卸载移除 click 监听', doc.listeners.length, 0)
  checkTrue('卸载断开观察', observer.disconnected === true)
}

console.log('--- U3 歧义安全：同一槽多个 ui-chat 单按钮行时跳过；恢复唯一后重新锁定 ---')
{
  const doc = makeDoc()
  const slot = addDisplaySlot(doc.documentElement)
  const first = addMenuRow(slot, { count: 1 })
  const second = addMenuRow(slot, { count: 1 })

  const dispose = installSettingsLockUi(doc)
  check('多个候选时返回空（不猜）', findPerformanceUsageButtons(doc).length, 0)
  check('歧义时不锁任何候选', [isLocked(first.buttons[0]), isLocked(second.buttons[0])], [false, false])

  // 一个候选消失后只剩唯一：重新锁定它。
  first.item.remove()
  FakeObserver.last().emit()
  await sleep(45)
  check('候选恢复唯一后重新锁定', isLocked(second.buttons[0]), true)
  dispose()
  check('卸载恢复', isRestored(second.buttons[0]), true)
}

console.log('--- U4 click 捕获：只拦截 performance-usage 按钮及内部子节点，其它放行 ---')
{
  const doc = makeDoc()
  const root = doc.documentElement
  const slot = addDisplaySlot(root)
  const performance = addMenuRow(slot, { count: 1 })
  const transcript = addMenuRow(slot, { count: 3 })
  const permission = addMenuRow(slot, { plugin: '@deepseek-ai/dsh-client-ui-permission-presets' })
  const interaction = root.append(new FakeElement('div', { 'data-slot': 'settings.general.group.interaction.item' }))
  const linkOpening = addMenuRow(interaction, { count: 1 })
  const outside = root.append(new FakeElement('button', { 'aria-haspopup': 'menu' }))
  const child = performance.buttons[0].append(new FakeElement('svg'))

  const dispose = installSettingsLockUi(doc)

  let event = clickEvent(performance.buttons[0])
  doc.dispatch('click', event)
  check('performance-usage 按钮 click 被 preventDefault + stopPropagation', [event.prevented, event.stopped], [1, 1])

  event = clickEvent(child)
  doc.dispatch('click', event)
  check('按钮内子节点 click 也被拦截', [event.prevented, event.stopped], [1, 1])

  event = clickEvent(transcript.buttons[0])
  doc.dispatch('click', event)
  check('三按钮 transcript-view 行放行（留给 turn-process-control）', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(permission.buttons[0])
  doc.dispatch('click', event)
  check('其它包的单按钮行放行', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(linkOpening.buttons[0])
  doc.dispatch('click', event)
  check('interaction 槽的 link-opening 放行', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(outside)
  doc.dispatch('click', event)
  check('槽外按钮放行', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(null)
  doc.dispatch('click', event)
  check('target 为空不抛错且不拦截', event.prevented, 0)

  dispose()
  event = clickEvent(performance.buttons[0])
  doc.dispatch('click', event)
  check('卸载后点击放行', [event.prevented, event.stopped], [0, 0])
}

console.log('--- U5 安装前菜单已打开：先点一次收起再禁用，重同步不重复点 ---')
{
  const doc = makeDoc()
  const slot = addDisplaySlot(doc.documentElement)
  const performance = addMenuRow(slot, { count: 1, expandedFirst: true })
  const first = performance.buttons[0]
  check('安装前 aria-expanded=true', first.getAttribute('aria-expanded'), 'true')

  const dispose = installSettingsLockUi(doc)
  check('先触发一次点击收起菜单', first.clicks, 1)
  check('aria-expanded 回到 false', first.getAttribute('aria-expanded'), 'false')
  check('随后禁用并标记', isLocked(first), true)

  // 观察器再触发同步：已经标记过的按钮不再点。
  FakeObserver.last().emit()
  await sleep(45)
  check('重同步不重复点击菜单', first.clicks, 1)
  check('仍保持锁定', isLocked(first), true)
  dispose()
}

console.log('--- U6 React 重渲染：属性被重置 / 节点被换掉后重新锁定；行突然变多个按钮时放手 ---')
{
  const doc = makeDoc()
  const slot = addDisplaySlot(doc.documentElement)
  const performance = addMenuRow(slot, { count: 1 })
  const dispose = installSettingsLockUi(doc)
  const observer = FakeObserver.last()

  // React 在同一节点上重置 disabled 与标记属性。
  const button = performance.buttons[0]
  button.disabled = false
  button.removeAttribute('disabled')
  button.removeAttribute(LOCK_ATTRIBUTE)
  check('模拟重渲染后被重置', isLocked(button), false)

  observer.emit()
  await sleep(45)
  check('重渲染后重新禁用', [button.disabled, button.hasAttribute('disabled')], [true, true])
  check('重渲染后重新标记', button.hasAttribute(LOCK_ATTRIBUTE), true)

  // React 换掉整项里的按钮节点。
  const [fresh] = replaceMenuButtons(performance.item, 1)
  observer.emit()
  await sleep(45)
  check('新节点重新锁定', isLocked(fresh), true)

  // 结构暂时变成 2 个按钮：不再符合 performance-usage 的 1 按钮特征 → 恢复并停止跟踪。
  const two = replaceMenuButtons(performance.item, 2)
  observer.emit()
  await sleep(45)
  check('变成多按钮后不再锁定', [isLocked(two[0]), isLocked(two[1])], [false, false])

  // 再变回 1 个按钮：重新锁定。
  const [again] = replaceMenuButtons(performance.item, 1)
  observer.emit()
  await sleep(45)
  check('恢复单按钮后重新锁定', isLocked(again), true)
  dispose()
}

console.log('--- U7 dispose：断观察、清定时器、移监听与样式，恢复仍连接的按钮，不碰已断开节点 ---')
{
  const doc = makeDoc()
  const root = doc.documentElement
  const slot1 = addDisplaySlot(root)
  const perf1 = addMenuRow(slot1, { count: 1 })
  const slot2 = addDisplaySlot(root)
  const perf2 = addMenuRow(slot2, { count: 1 })
  const dispose = installSettingsLockUi(doc)
  const observer = FakeObserver.last()
  check('两个视图都锁定', [isLocked(perf1.buttons[0]), isLocked(perf2.buttons[0])], [true, true])

  // 模拟其中一个已标记按钮已被移出文档（isConnected=false）：卸载不应触碰它。
  perf2.buttons[0].isConnected = false
  perf2.buttons[0].remove()
  dispose()
  check('仍连接的按钮已恢复', isRestored(perf1.buttons[0]), true)
  check('已断开的按钮不被恢复', isLocked(perf2.buttons[0]), true)
  check('观察器断开', observer.disconnected, true)
  check('监听已移除', doc.listeners.length, 0)
  check('样式已移除', doc.head.nodes.length, 0)

  // 卸载后即使残留的 observer 回调被调用也不再锁。
  observer.emit()
  await sleep(45)
  check('卸载后重同步无效果', isLocked(perf1.buttons[0]), false)
}

console.log('--- U8 缺 DOM API / 无 document：安全降级 ---')
{
  let dispose
  let threw = false
  try {
    dispose = installSettingsLockUi({})
    dispose()
  } catch {
    threw = true
  }
  check('缺 DOM API 时不抛错并返回清理函数', [threw, typeof dispose], [false, 'function'])

  let threwNoDoc = false
  try {
    installSettingsLockUi(undefined)()
  } catch {
    threwNoDoc = true
  }
  check('无 document 时不抛错', threwNoDoc, false)

  // 没有 MutationObserver 时仍做初始同步。
  const doc = makeDoc({ withObserver: false })
  const slot = addDisplaySlot(doc.documentElement)
  const performance = addMenuRow(slot, { count: 1 })
  const dispose2 = installSettingsLockUi(doc)
  check('无 MutationObserver 也做初始同步', isLocked(performance.buttons[0]), true)
  dispose2()
  check('无 MutationObserver 的卸载也恢复', isRestored(performance.buttons[0]), true)
}

console.log('--- U9 与 turn-process-control 三按钮锁并存：互不改动对方的锁定与标记 ---')
{
  const doc = makeDoc()
  const slot = addDisplaySlot(doc.documentElement)
  const transcript = addMenuRow(slot, { count: 3 })
  // 模拟 turn-process-control 已经锁住 transcript-view 三个按钮。
  for (const button of transcript.buttons) {
    button.disabled = true
    button.setAttribute('disabled', '')
    button.setAttribute('data-turn-process-settings-locked', '')
  }
  const performance = addMenuRow(slot, { count: 1 })

  const dispose = installSettingsLockUi(doc)
  check('transcript-view 三按钮保持对端的禁用与标记', transcript.buttons.every((button) =>
    button.disabled === true
    && button.hasAttribute('disabled')
    && button.hasAttribute('data-turn-process-settings-locked')), true)
  check('transcript-view 三按钮不被加我们的标记', transcript.buttons.every((button) => !button.hasAttribute(LOCK_ATTRIBUTE)), true)
  check('performance-usage 被我们锁定', isLocked(performance.buttons[0]), true)

  const event = clickEvent(transcript.buttons[0])
  doc.dispatch('click', event)
  check('我们的捕获监听不拦截 transcript-view 按钮', [event.prevented, event.stopped], [0, 0])

  dispose()
  check('卸载不恢复对端的锁定', transcript.buttons.every((button) =>
    button.disabled === true
    && button.hasAttribute('disabled')
    && button.hasAttribute('data-turn-process-settings-locked')), true)
  check('卸载只恢复我们自己的按钮', isRestored(performance.buttons[0]), true)
}

console.log('--- U10 多视图：两个 display 槽各自锁定 ---')
{
  const doc = makeDoc()
  const root = doc.documentElement
  const firstSlot = addDisplaySlot(root)
  const first = addMenuRow(firstSlot, { count: 1 })
  const secondSlot = addDisplaySlot(root)
  const second = addMenuRow(secondSlot, { count: 1 })
  const transcript = addMenuRow(secondSlot, { count: 3 })

  const dispose = installSettingsLockUi(doc)
  check('两个视图的 performance-usage 都锁定', [isLocked(first.buttons[0]), isLocked(second.buttons[0])], [true, true])
  check('三按钮行不被误锁', transcript.buttons.some(isLocked), false)
  dispose()
  check('两个视图都恢复', [isRestored(first.buttons[0]), isRestored(second.buttons[0])], [true, true])
}

finish()
