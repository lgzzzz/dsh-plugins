/**
 * 客户端设置页锁定 UI：按结构定位三按钮项、禁用 + 标记、点击捕获兜底、
 * 菜单收起、重渲染重标记、卸载清理与缺少 DOM API 时的降级。
 *
 * 用 helpers.mjs 的 FakeElement / FakeDocument / FakeObserver；定时器用真实 setTimeout。
 */
import {
  DISPLAY_SLOT_KEY,
  DISPLAY_SLOT_SELECTOR,
  LOCK_ATTRIBUTE,
  LOCK_CSS,
  OPTION_BUTTON_SELECTOR,
  SLOT_ITEM_ATTRIBUTE,
  TRANSCRIPT_VIEW_BUTTONS,
  findTranscriptViewButtons,
  installSettingsLockUi,
} from '../src/settings-lock-ui.ts'
import {
  FakeDocument,
  FakeElement,
  FakeObserver,
  check,
  checkTrue,
  finish,
} from './helpers.mjs'

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

/** 带可用 <style> 容器与可选假 MutationObserver 的假 document。 */
function makeDoc({ withObserver = true } = {}) {
  FakeObserver.reset()
  const root = new FakeElement('html')
  const doc = new FakeDocument({ root, withObserver })
  doc.head.appendChild = (node) => {
    doc.head.nodes.push(node)
    node.parent = doc.head
    return node
  }
  doc.head.removeChild = (node) => {
    doc.head.nodes = doc.head.nodes.filter((item) => item !== node)
  }
  doc.defaultView = withObserver ? { MutationObserver: FakeObserver } : {}
  return doc
}

/** 加一个显示分组槽容器。 */
function addDisplaySlot(root) {
  return root.append(new FakeElement('div', { 'data-slot': DISPLAY_SLOT_KEY }))
}

/** 往槽里加一个选项按钮项；默认 3 个按钮（模拟 TranscriptViewRow 的 3 个 PreferenceRow）。 */
function addOptionItem(slot, { count = 3, expandedFirst = false, text = '' } = {}) {
  const item = slot.append(new FakeElement('div', {
    'data-plugin': 'dsh-client-ui-chat',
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

/** 往一项里重建成 count 个按钮（模拟 React 重渲染换节点）。 */
function replaceButtons(item, count = 3) {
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
  check('选项按钮选择器', OPTION_BUTTON_SELECTOR, 'button[aria-haspopup="menu"]')
  check('命中项按钮数', TRANSCRIPT_VIEW_BUTTONS, 3)
  check('锁定标记属性', LOCK_ATTRIBUTE, 'data-turn-process-settings-locked')
  checkTrue('样式含 cursor: default', LOCK_CSS.includes('cursor: default'))
  checkTrue('样式降低不透明度', LOCK_CSS.includes('opacity'))
  checkTrue('样式锚在锁定标记上', LOCK_CSS.includes(`[${LOCK_ATTRIBUTE}]`))
  checkTrue('不依赖本地化文案', !DISPLAY_SLOT_SELECTOR.includes('transcript') && !OPTION_BUTTON_SELECTOR.includes('transcript'))
}

console.log('--- U2 安装：只命中 display 槽下恰好 3 个选项按钮的项（多视图覆盖） ---')
{
  const doc = makeDoc()
  const root = doc.documentElement
  const slot1 = addDisplaySlot(root)
  const transcript1 = addOptionItem(slot1, { text: '任意文案 A' })
  const single = addOptionItem(slot1, { count: 1 })
  const two = addOptionItem(slot1, { count: 2 })
  const slot2 = addDisplaySlot(root)
  const transcript2 = addOptionItem(slot2, { text: '任意文案 B' })
  const otherSlot = root.append(new FakeElement('div', { 'data-slot': 'some.other.slot' }))
  const foreign = addOptionItem(otherSlot, { count: 3 })

  const dispose = installSettingsLockUi(doc)
  const expectedButtons = [...transcript1.buttons, ...transcript2.buttons]
  check('结构定位命中两个视图的 6 个按钮', findTranscriptViewButtons(doc).length, 6)
  check('三按钮项全部禁用', expectedButtons.every(isLocked), true)
  check('禁用同时写了 property 与 attribute', expectedButtons.every((button) => button.disabled === true && button.hasAttribute('disabled')), true)
  check('单按钮项不受影响', isLocked(single.buttons[0]), false)
  check('两按钮项不被当成命中项', isLocked(two.buttons[0]), false)
  check('其它槽里的 3 按钮项不被命中', isLocked(foreign.buttons[0]), false)
  check('不隐藏行：项仍在原地', [transcript1.item.removed, transcript1.item.parent === slot1], [false, true])

  check('注入一条样式', doc.head.nodes.length, 1)
  check('样式 data-plugin 是插件名', doc.head.nodes[0]?.dataset?.plugin, 'dsh-turn-process-display-control')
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
}

console.log('--- U3 click 捕获拦截：命中项按钮与内部子节点拦截，其它放行，卸载后放行 ---')
{
  const doc = makeDoc()
  const root = doc.documentElement
  const slot = addDisplaySlot(root)
  const transcript = addOptionItem(slot)
  const single = addOptionItem(slot, { count: 1 })
  const outside = root.append(new FakeElement('button', { 'aria-haspopup': 'menu' }))
  const child = transcript.buttons[0].append(new FakeElement('svg'))

  const dispose = installSettingsLockUi(doc)

  let event = clickEvent(transcript.buttons[1])
  doc.dispatch('click', event)
  check('命中项按钮 click 被 preventDefault + stopPropagation', [event.prevented, event.stopped], [1, 1])

  event = clickEvent(child)
  doc.dispatch('click', event)
  check('按钮内子节点 click 也被拦截', [event.prevented, event.stopped], [1, 1])

  event = clickEvent(single.buttons[0])
  doc.dispatch('click', event)
  check('单按钮项放行', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(outside)
  doc.dispatch('click', event)
  check('槽外按钮放行', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(null)
  doc.dispatch('click', event)
  check('target 为空不抛错且不拦截', event.prevented, 0)

  dispose()
  check('卸载移除 click 监听', doc.listeners.length, 0)
  event = clickEvent(transcript.buttons[1])
  doc.dispatch('click', event)
  check('卸载后点击放行', [event.prevented, event.stopped], [0, 0])
}

console.log('--- U4 安装前菜单已打开：先点一次收起再禁用，重同步不重复点 ---')
{
  const doc = makeDoc()
  const slot = addDisplaySlot(doc.documentElement)
  const transcript = addOptionItem(slot, { expandedFirst: true })
  const first = transcript.buttons[0]
  check('安装前 aria-expanded=true', first.getAttribute('aria-expanded'), 'true')

  const dispose = installSettingsLockUi(doc)
  check('先触发一次点击收起菜单', first.clicks, 1)
  check('aria-expanded 回到 false', first.getAttribute('aria-expanded'), 'false')
  check('随后禁用并标记', isLocked(first), true)

  // 观察器再触发同步：已经标记的按钮不再点。
  FakeObserver.last().emit()
  await sleep(45)
  check('重同步不重复点击菜单', first.clicks, 1)
  check('仍保持锁定', isLocked(first), true)
  dispose()
}

console.log('--- U5 React 重渲染：属性被重置 / 节点被换掉后重新锁定 ---')
{
  const doc = makeDoc()
  const slot = addDisplaySlot(doc.documentElement)
  const transcript = addOptionItem(slot)
  const dispose = installSettingsLockUi(doc)
  const observer = FakeObserver.last()

  // React 在同一节点上重置 disabled 与标记属性。
  const middle = transcript.buttons[1]
  middle.disabled = false
  middle.removeAttribute('disabled')
  middle.removeAttribute(LOCK_ATTRIBUTE)
  check('模拟重渲染后被重置', isLocked(middle), false)

  observer.emit()
  await sleep(45)
  check('重渲染后重新禁用', [middle.disabled, middle.hasAttribute('disabled')], [true, true])
  check('重渲染后重新标记', middle.hasAttribute(LOCK_ATTRIBUTE), true)

  // React 换掉整项里的按钮节点。
  const fresh = replaceButtons(transcript.item, 3)
  observer.emit()
  await sleep(45)
  check('新节点全部重新锁定', fresh.every(isLocked), true)

  dispose()
}

console.log('--- U6 dispose：断观察、清定时器、移监听与样式，恢复仍连接的按钮 ---')
{
  const doc = makeDoc()
  const slot = addDisplaySlot(doc.documentElement)
  const transcript = addOptionItem(slot)
  const dispose = installSettingsLockUi(doc)
  const observer = FakeObserver.last()

  // 模拟其中一个已标记按钮已被移出文档（isConnected=false）：卸载不应触碰它。
  transcript.buttons[2].isConnected = false
  dispose()

  check('仍连接的按钮去掉 disabled property 与 attribute', [
    transcript.buttons[0].disabled,
    transcript.buttons[0].hasAttribute('disabled'),
    transcript.buttons[1].disabled,
    transcript.buttons[1].hasAttribute('disabled'),
  ], [false, false, false, false])
  check('仍连接的按钮去掉标记', [
    transcript.buttons[0].hasAttribute(LOCK_ATTRIBUTE),
    transcript.buttons[1].hasAttribute(LOCK_ATTRIBUTE),
  ], [false, false])
  check('已脱离文档的标记按钮不被触碰', [
    transcript.buttons[2].disabled,
    transcript.buttons[2].hasAttribute(LOCK_ATTRIBUTE),
  ], [true, true])
  check('断开 MutationObserver', observer.disconnected, true)
  check('移除注入的样式', doc.head.nodes[0]?.removed, true)
  check('移除 click 监听', doc.listeners.length, 0)

  // 卸载后 DOM 再变化也不会重新锁定。
  replaceButtons(transcript.item, 3)
  observer.emit()
  await sleep(45)
  check('卸载后重渲染不再锁定', findTranscriptViewButtons(doc).every(isRestored), true)
}

console.log('--- U7 缺少 DOM API / 无设置页时安全降级 ---')
{
  const noop = installSettingsLockUi(undefined)
  check('undefined 文档返回卸载函数', typeof noop, 'function')
  noop()
  const empty = installSettingsLockUi({})
  empty()
  check('空文档不抛错', true, true)
}
{
  const doc = makeDoc({ withObserver: false })
  const slot = addDisplaySlot(doc.documentElement)
  const transcript = addOptionItem(slot)
  let error = null
  let dispose = () => {}
  try {
    dispose = installSettingsLockUi(doc)
  } catch (caught) {
    error = caught
  }
  check('没有 MutationObserver 时不抛错', error, null)
  check('无观察器时仍立即锁定', transcript.buttons.every(isLocked), true)
  dispose()
  check('卸载恢复可编辑', transcript.buttons.every(isRestored), true)
}
{
  // 极简文档：没有 head / createElement / addEventListener / defaultView。
  const root = new FakeElement('html')
  const slot = addDisplaySlot(root)
  const transcript = addOptionItem(slot)
  const minimalDoc = {
    documentElement: root,
    querySelectorAll: (selector) => root.querySelectorAll(selector),
  }
  let error = null
  let dispose = () => {}
  try {
    dispose = installSettingsLockUi(minimalDoc)
  } catch (caught) {
    error = caught
  }
  check('极简文档不抛错', error, null)
  check('极简文档仍锁定按钮', transcript.buttons.every(isLocked), true)
  dispose()
  check('极简文档卸载不抛错', true, true)
}
{
  // 无设置页（没有 display 槽）时 no-op。
  const doc = makeDoc()
  doc.documentElement.append(new FakeElement('div', { 'data-slot': 'main.conversation' }))
  let error = null
  let dispose = () => {}
  try {
    dispose = installSettingsLockUi(doc)
  } catch (caught) {
    error = caught
  }
  check('无设置页不抛错', error, null)
  check('无设置页时没有命中按钮', findTranscriptViewButtons(doc).length, 0)
  check('无设置页时不写任何标记', doc.listeners.length, 1)
  dispose()
}
{
  // Node 测试环境没有全局 document：直接调用不抛错。
  let error = null
  try {
    const dispose = installSettingsLockUi()
    dispose()
  } catch (caught) {
    error = caught
  }
  check('无全局 document 安全降级', error, null)
}

finish()
