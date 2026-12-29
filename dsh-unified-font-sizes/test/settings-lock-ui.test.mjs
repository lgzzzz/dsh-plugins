/**
 * 客户端设置页锁定 UI：只按结构锁定通用设置槽里 ui-theme 字号行的 2 个箭头
 * （2 箭头 + 唯一展开按钮所在 control）；禁用 + 标记、点击捕获兜底、重渲染重贴、
 * 卸载清理；外观 / 语言 / 代码与终端字号行不受影响。
 *
 * 用 dom-helpers.mjs 的 FakeElement / FakeDocument / FakeObserver；定时器用真实 setTimeout。
 */
import {
  ARROW_BUTTON_COUNT,
  CONTROL_BUTTON_COUNT,
  EXPANDER_BUTTON_COUNT,
  EXPANDER_BUTTON_SELECTOR,
  GENERAL_SLOT_KEY,
  GENERAL_SLOT_SELECTOR,
  LOCK_ATTRIBUTE,
  LOCK_CSS,
  PLUGIN_ATTRIBUTE,
  SLOT_ITEM_ATTRIBUTE,
  SYNC_DELAY_MS,
  THEME_PLUGIN_ID,
  THEME_PLUGIN_IDS,
  findFontSizeArrowButtons,
  installSettingsLockUi,
} from '../src/settings-lock-ui.ts'
import { apply } from '../src/client.ts'
import { FakeDocument, FakeElement, FakeObserver } from './dom-helpers.mjs'

let failures = 0
function check(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  const ok = a === e
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${e},实得 ${a}`}`)
}
function checkTrue(label, value) {
  check(label, value === true, true)
}

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

/** 带样式容器与假 MutationObserver 的假 document。 */
function makeDoc({ withObserver = true } = {}) {
  FakeObserver.reset()
  return new FakeDocument({ root: new FakeElement('html'), withObserver })
}

/** 通用设置槽容器。 */
function addSlot(root) {
  return root.append(new FakeElement('div', { 'data-slot': GENERAL_SLOT_KEY }))
}

/** 槽的直接子项（`[data-slot-item]`，可选 `data-plugin`）。 */
function addItem(container, plugin) {
  const attributes = { [SLOT_ITEM_ATTRIBUTE]: '' }
  if (plugin !== undefined) attributes[PLUGIN_ATTRIBUTE] = plugin
  return container.append(new FakeElement('div', attributes))
}

/** 外观行：themeCube 按钮，没有 aria-expanded。 */
function addAppearanceRow(slot, { plugin = THEME_PLUGIN_ID } = {}) {
  const item = addItem(slot, plugin)
  const group = item.append(new FakeElement('div'))
  const row = group.append(new FakeElement('div'))
  const control = row.append(new FakeElement('div'))
  const buttons = [0, 1, 2].map((index) => control.append(new FakeElement('button', {
    type: 'button',
    'aria-pressed': String(index === 0),
  })))
  return { item, buttons }
}

/** 一行字号控件的箭头组：stepper > span.arrows > button × 2。 */
function addArrowButtons(control) {
  const stepper = control.append(new FakeElement('div'))
  stepper.append(new FakeElement('span'))
  const arrows = stepper.append(new FakeElement('span'))
  return [
    arrows.append(new FakeElement('button', { type: 'button', 'aria-label': 'increase' })),
    arrows.append(new FakeElement('button', { type: 'button', 'aria-label': 'decrease' })),
  ]
}

/** 展开区里没有展开按钮的字号行（代码 / 终端字号）。 */
function addInlineSizeRow(container) {
  const row = container.append(new FakeElement('div'))
  const control = row.append(new FakeElement('div'))
  const arrows = addArrowButtons(control)
  control.append(new FakeElement('span'))
  return { row, control, arrows }
}

/** 往已存在的槽项里填字号行结构：group > row > control > stepper + 展开按钮。 */
function fillFontSizeRow(item, { expanded = false } = {}) {
  const group = item.append(new FakeElement('div'))
  const row = group.append(new FakeElement('div'))
  const rowText = row.append(new FakeElement('div'))
  rowText.append(new FakeElement('div'))
  const control = row.append(new FakeElement('div'))
  const arrows = addArrowButtons(control)
  control.append(new FakeElement('span'))
  const expander = control.append(new FakeElement('button', {
    type: 'button',
    'aria-expanded': String(expanded),
    'aria-controls': 'font-region',
  }))
  let code = null
  let terminal = null
  if (expanded) {
    const region = group.append(new FakeElement('div', { id: 'font-region' }))
    const family = region.append(new FakeElement('div'))
    family.append(new FakeElement('button', { type: 'button' }))
    code = addInlineSizeRow(region)
    terminal = addInlineSizeRow(region)
  }
  return { group, row, control, arrows, expander, code, terminal }
}

/** 通用设置槽里的 ui-theme 字号行。 */
function addFontSizeRow(slot, { plugin = THEME_PLUGIN_ID, expanded = false } = {}) {
  const item = addItem(slot, plugin)
  return { item, ...fillFontSizeRow(item, { expanded }) }
}

/** 其它插件的语言行（自带 aria-expanded 按钮也不应被锁）。 */
function addLanguageRow(slot, { plugin = '@deepseek-ai/dsh-client-ui-language' } = {}) {
  const item = addItem(slot, plugin)
  const group = item.append(new FakeElement('div'))
  const control = group.append(new FakeElement('div'))
  const buttons = [
    control.append(new FakeElement('button', { type: 'button', 'aria-expanded': 'false' })),
    control.append(new FakeElement('button', { type: 'button' })),
    control.append(new FakeElement('button', { type: 'button' })),
  ]
  return { item, buttons }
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

console.log('--- T1 选择器与样式常量（不依赖文案 / 哈希类名） ---')
{
  check('通用设置槽键', GENERAL_SLOT_KEY, 'settings.general.item')
  check('通用设置槽容器选择器', GENERAL_SLOT_SELECTOR, '[data-slot="settings.general.item"]')
  check('槽项属性', SLOT_ITEM_ATTRIBUTE, 'data-slot-item')
  check('提供方属性', PLUGIN_ATTRIBUTE, 'data-plugin')
  check('ui-theme 包名锚点', THEME_PLUGIN_ID, '@deepseek-ai/dsh-client-ui-theme')
  check('展开按钮选择器', EXPANDER_BUTTON_SELECTOR, 'button[aria-expanded]')
  check('展开按钮数', EXPANDER_BUTTON_COUNT, 1)
  check('control 内 button 总数', CONTROL_BUTTON_COUNT, 3)
  check('箭头按钮数', ARROW_BUTTON_COUNT, 2)
  check('锁定标记属性', LOCK_ATTRIBUTE, 'data-dsh-font-size-settings-locked')
  check('锁定样式', LOCK_CSS, '[data-dsh-font-size-settings-locked] { cursor: default; opacity: 0.55; }')
  check('同步延迟', SYNC_DELAY_MS, 16)
  checkTrue('短包名也兼容', THEME_PLUGIN_IDS.includes('dsh-client-ui-theme'))
  checkTrue('定位只用 data 属性与标签，不用类名', ![GENERAL_SLOT_SELECTOR, EXPANDER_BUTTON_SELECTOR, PLUGIN_ATTRIBUTE]
    .some((selector) => /(^|[\s,>+~])\./.test(selector) || selector.includes('[class')))
  checkTrue('选择器不含本地化文案', !/[\u4e00-\u9fff]/.test(
    [GENERAL_SLOT_SELECTOR, EXPANDER_BUTTON_SELECTOR, PLUGIN_ATTRIBUTE, LOCK_ATTRIBUTE].join(' ')))
  checkTrue('样式不隐藏行', !/display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0\s*[;}]/.test(LOCK_CSS))
}

console.log('--- T2 真实结构：只锁文本字号行的 2 个箭头 ---')
{
  const doc = makeDoc()
  const root = doc.documentElement
  const slot = addSlot(root)
  const appearance = addAppearanceRow(slot)
  const fontSize = addFontSizeRow(slot, { expanded: true })
  const language = addLanguageRow(slot)
  // 其它槽里的同构 ui-theme 行不应被锁。
  const otherSlot = root.append(new FakeElement('div', { 'data-slot': 'settings.general.group.display.item' }))
  const foreign = addFontSizeRow(otherSlot)

  const dispose = installSettingsLockUi(doc)
  const arrows = findFontSizeArrowButtons(doc)
  check('命中恰好 2 个箭头', arrows.length, 2)
  checkTrue('命中的就是文本字号行的 2 个箭头',
    arrows[0] === fontSize.arrows[0] && arrows[1] === fontSize.arrows[1])
  check('文本字号行 2 个箭头被禁用并标记', fontSize.arrows.map(isLocked), [true, true])
  check('展开按钮不被禁用、不加标记', [isLocked(fontSize.expander), isRestored(fontSize.expander)], [false, true])
  check('外观行按钮不受影响', appearance.buttons.some((b) => b.disabled === true || b.hasAttribute(LOCK_ATTRIBUTE)), false)
  check('语言行按钮不受影响', language.buttons.some((b) => b.disabled === true || b.hasAttribute(LOCK_ATTRIBUTE)), false)
  check('展开区里的代码字号行箭头不受影响', fontSize.code.arrows.map(isLocked), [false, false])
  check('展开区里的终端字号行箭头不受影响', fontSize.terminal.arrows.map(isLocked), [false, false])
  check('其它槽里的同构行不受影响', foreign.arrows.map(isLocked), [false, false])
  check('不隐藏行：字号项仍在原地', [fontSize.item.removed, fontSize.item.parent === slot], [false, true])

  check('只注入一条样式', doc.head.nodes.length, 1)
  check('样式 data-plugin 是插件名', doc.head.nodes[0]?.dataset?.plugin, 'dsh-unified-font-sizes')
  check('样式内容', doc.head.nodes[0]?.textContent, LOCK_CSS)
  const observer = FakeObserver.last()
  checkTrue('观察 document.documentElement', observer.observed[0]?.target === doc.documentElement)
  check('观察 childList + subtree + attributes', [
    observer.observed[0]?.options?.childList,
    observer.observed[0]?.options?.subtree,
    observer.observed[0]?.options?.attributes,
  ], [true, true, true])
  check('attributes 过滤表', observer.observed[0]?.options?.attributeFilter, [
    'disabled', 'aria-expanded', 'data-slot', 'data-plugin', 'data-slot-item', LOCK_ATTRIBUTE,
  ])
  check('注册了捕获阶段的 click 监听',
    doc.listeners.some((item) => item.type === 'click' && item.capture === true), true)

  dispose()
  check('卸载后 2 个箭头恢复', fontSize.arrows.map(isRestored), [true, true])
  check('卸载后展开按钮保持原样', isRestored(fontSize.expander), true)
  check('展开区里的代码 / 终端箭头保持原样', [
    fontSize.code.arrows.every(isRestored), fontSize.terminal.arrows.every(isRestored),
  ], [true, true])
  check('卸载移除样式', doc.head.nodes.length, 0)
  check('卸载移除 click 监听', doc.listeners.length, 0)
  checkTrue('卸载断开观察', observer.disconnected === true)
}

console.log('--- T3 短包名 data-plugin 也命中 ---')
{
  const doc = makeDoc()
  const slot = addSlot(doc.documentElement)
  const short = addFontSizeRow(slot, { plugin: 'dsh-client-ui-theme' })
  const dispose = installSettingsLockUi(doc)
  check('短包名行被锁', short.arrows.map(isLocked), [true, true])
  check('短包名行展开按钮不被锁', isLocked(short.expander), false)
  dispose()
  check('卸载恢复', short.arrows.map(isRestored), [true, true])
}

console.log('--- T4 结构歧义或畸形时跳过，恢复唯一后重新锁定 ---')
{
  const doc = makeDoc()
  const root = doc.documentElement
  const slot = addSlot(root)
  const first = addFontSizeRow(slot)
  const second = addFontSizeRow(slot)

  const dispose = installSettingsLockUi(doc)
  const observer = FakeObserver.last()
  check('同一槽两个含 aria-expanded 的项时返回空（不猜）', findFontSizeArrowButtons(doc).length, 0)
  check('两个候选项的箭头都不锁', [first.arrows.some(isLocked), second.arrows.some(isLocked)], [false, false])

  // 去掉第二个候选后只剩唯一：重新锁定。
  second.item.remove()
  observer.emit()
  await sleep(45)
  check('候选恢复唯一后重新锁定', first.arrows.map(isLocked), [true, true])

  // 同槽外观项（无 aria-expanded）出现：不影响。
  const appearance = addAppearanceRow(slot)
  observer.emit()
  await sleep(45)
  check('外观项不影响字号行锁定', [first.arrows.map(isLocked), appearance.buttons.some(isLocked)], [[true, true], false])

  // 同一项出现第二个展开按钮：结构畸形，恢复并跳过。
  const extraExpander = first.control.append(new FakeElement('button', {
    type: 'button',
    'aria-expanded': 'false',
  }))
  observer.emit()
  await sleep(45)
  check('同一项两个展开按钮时跳过并恢复', first.arrows.map(isRestored), [true, true])
  extraExpander.remove()
  observer.emit()
  await sleep(45)
  check('恢复单个展开按钮后重新锁定', first.arrows.map(isLocked), [true, true])

  // control 里少一个箭头（button 总数 2）：跳过并恢复。
  const removedArrow = first.arrows[1]
  removedArrow.remove()
  observer.emit()
  await sleep(45)
  check('control 按钮数不是 3 时跳过并恢复', [isRestored(first.arrows[0]), isRestored(removedArrow)], [true, true])
  removedArrow.parent.append(removedArrow)
  observer.emit()
  await sleep(45)
  check('恢复 2 个箭头后重新锁定', first.arrows.map(isLocked), [true, true])

  // control 里多一个按钮（button 总数 4）：跳过并恢复。
  const extraButton = first.control.append(new FakeElement('button', { type: 'button' }))
  observer.emit()
  await sleep(45)
  check('control 按钮数 4 时跳过并恢复', first.arrows.map(isRestored), [true, true])
  extraButton.remove()
  observer.emit()
  await sleep(45)
  check('多按钮移除后重新锁定', first.arrows.map(isLocked), [true, true])

  dispose()
  check('卸载恢复', first.arrows.map(isRestored), [true, true])
}

console.log('--- T5 只看通用设置槽的直接子 [data-slot-item] ---')
{
  const doc = makeDoc()
  const root = doc.documentElement
  const slot = addSlot(root)
  // 嵌在容器里的 ui-theme 字号行（不是槽的直接子项）。
  const wrapper = slot.append(new FakeElement('div'))
  const nested = addFontSizeRow(wrapper)
  // 缺 data-slot-item 的项。
  const bare = addFontSizeRow(slot)
  bare.item.removeAttribute(SLOT_ITEM_ATTRIBUTE)
  // 其它槽里的同构行。
  const otherSlot = root.append(new FakeElement('div', { 'data-slot': 'some.other.slot' }))
  const foreign = addFontSizeRow(otherSlot)

  const dispose = installSettingsLockUi(doc)
  check('find 不命中嵌套 / 缺属性 / 其它槽的行', findFontSizeArrowButtons(doc).length, 0)
  check('嵌套项箭头不锁', nested.arrows.map(isLocked), [false, false])
  check('缺 data-slot-item 的项不锁', bare.arrows.map(isLocked), [false, false])
  check('其它槽的行不锁', foreign.arrows.map(isLocked), [false, false])
  dispose()
}

console.log('--- T6 click 捕获兜底：只拦截字号行箭头及其子节点 ---')
{
  const doc = makeDoc()
  const root = doc.documentElement
  const slot = addSlot(root)
  const appearance = addAppearanceRow(slot)
  const fontSize = addFontSizeRow(slot, { expanded: true })
  const language = addLanguageRow(slot)
  const outside = root.append(new FakeElement('button', { type: 'button', 'aria-expanded': 'false' }))
  const icon = fontSize.arrows[0].append(new FakeElement('svg'))

  const dispose = installSettingsLockUi(doc)

  let event = clickEvent(fontSize.arrows[0])
  doc.dispatch('click', event)
  check('字号行箭头 click 被 preventDefault + stopPropagation', [event.prevented, event.stopped], [1, 1])

  event = clickEvent(icon)
  doc.dispatch('click', event)
  check('箭头内 svg 的 click 也被拦截', [event.prevented, event.stopped], [1, 1])

  event = clickEvent(fontSize.arrows[1])
  doc.dispatch('click', event)
  check('第二个箭头同样被拦截', [event.prevented, event.stopped], [1, 1])

  event = clickEvent(fontSize.expander)
  doc.dispatch('click', event)
  check('展开按钮 click 放行', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(fontSize.code.arrows[0])
  doc.dispatch('click', event)
  check('代码字号行箭头 click 放行', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(fontSize.terminal.arrows[0])
  doc.dispatch('click', event)
  check('终端字号行箭头 click 放行', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(appearance.buttons[0])
  doc.dispatch('click', event)
  check('外观按钮 click 放行', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(language.buttons[0])
  doc.dispatch('click', event)
  check('语言行按钮 click 放行', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(outside)
  doc.dispatch('click', event)
  check('槽外按钮 click 放行', [event.prevented, event.stopped], [0, 0])

  event = clickEvent(null)
  doc.dispatch('click', event)
  check('target 为空不抛错且不拦截', event.prevented, 0)

  dispose()
  event = clickEvent(fontSize.arrows[0])
  doc.dispatch('click', event)
  check('卸载后字号行箭头 click 放行', [event.prevented, event.stopped], [0, 0])
}

console.log('--- T7 设置页后打开 / React 重渲染：约 16ms 合并后重新贴锁 ---')
{
  const doc = makeDoc()
  const dispose = installSettingsLockUi(doc)
  const observer = FakeObserver.last()
  check('初始没有设置页时不锁任何按钮', findFontSizeArrowButtons(doc).length, 0)

  // 设置页后打开：槽与字号行作为新节点出现。
  const slot = addSlot(doc.documentElement)
  const fontSize = addFontSizeRow(slot)
  observer.emit()
  check('观察到新增节点后尚未同步（合并间隔）', fontSize.arrows.map(isLocked), [false, false])
  await sleep(45)
  check('槽出现后锁定字号行箭头', fontSize.arrows.map(isLocked), [true, true])

  // 同一节点上 React 重置 disabled 与标记属性。
  const button = fontSize.arrows[0]
  button.disabled = false
  button.removeAttribute('disabled')
  button.removeAttribute(LOCK_ATTRIBUTE)
  check('模拟重渲染后被重置', isLocked(button), false)
  observer.emit()
  check('同步不立即执行', isLocked(button), false)
  await sleep(45)
  check('重渲染后重新禁用', [button.disabled, button.hasAttribute('disabled')], [true, true])
  check('重渲染后重新标记', button.hasAttribute(LOCK_ATTRIBUTE), true)

  // React 换掉整行节点，并在展开区渲染出代码 / 终端字号行。
  for (const child of [...fontSize.item.children]) child.remove()
  const fresh = fillFontSizeRow(fontSize.item, { expanded: true })
  observer.emit()
  await sleep(45)
  check('新节点重新锁定', fresh.arrows.map(isLocked), [true, true])
  check('被换掉的旧箭头已恢复', isRestored(button), true)
  check('展开区新出现的代码 / 终端箭头不锁', [
    fresh.code.arrows.some((arrow) => arrow.disabled === true),
    fresh.terminal.arrows.some((arrow) => arrow.disabled === true),
  ], [false, false])

  // 结构暂时变成 1 个箭头：不再符合 2 箭头特征 → 恢复并停止跟踪。
  const removed = fresh.arrows[1]
  removed.remove()
  observer.emit()
  await sleep(45)
  check('结构不再符合时恢复', [isRestored(fresh.arrows[0]), isRestored(removed)], [true, true])

  // 再变回 2 个箭头：重新锁定。
  removed.parent.append(removed)
  observer.emit()
  await sleep(45)
  check('恢复结构后重新锁定', fresh.arrows.map(isLocked), [true, true])
  dispose()
  check('卸载恢复', fresh.arrows.map(isRestored), [true, true])
}

console.log('--- T8 dispose：断观察、清定时器、移监听与样式，恢复仍连接箭头，不碰已断开节点 ---')
{
  const doc = makeDoc()
  const root = doc.documentElement
  const slot1 = addSlot(root)
  const font1 = addFontSizeRow(slot1)
  const slot2 = addSlot(root)
  const font2 = addFontSizeRow(slot2)
  const dispose = installSettingsLockUi(doc)
  const observer = FakeObserver.last()
  check('两个视图都锁定', [font1.arrows.map(isLocked), font2.arrows.map(isLocked)], [[true, true], [true, true]])

  // 模拟其中一个已标记箭头已被移出文档（isConnected=false）：卸载不应触碰它。
  font2.arrows[1].isConnected = false
  font2.arrows[1].remove()
  dispose()
  check('仍连接的箭头已恢复', font1.arrows.map(isRestored), [true, true])
  check('同一行仍连接的另一个箭头已恢复', isRestored(font2.arrows[0]), true)
  check('已断开的箭头不被恢复', isLocked(font2.arrows[1]), true)
  check('观察器断开', observer.disconnected, true)
  check('监听已移除', doc.listeners.length, 0)
  check('样式已移除', doc.head.nodes.length, 0)

  // 卸载后即使残留的 observer 回调被调用也不再锁。
  observer.emit()
  await sleep(45)
  check('卸载后重同步无效果', isLocked(font1.arrows[0]), false)

  // 挂起的重同步在卸载时取消：不再执行、不把按钮锁回去。
  const doc3 = makeDoc()
  const slot3 = addSlot(doc3.documentElement)
  const font3 = addFontSizeRow(slot3)
  const dispose3 = installSettingsLockUi(doc3)
  const observer3 = FakeObserver.last()
  font3.arrows[0].disabled = false
  font3.arrows[0].removeAttribute(LOCK_ATTRIBUTE)
  observer3.emit()
  dispose3()
  check('挂起重同步时卸载立即恢复', isRestored(font3.arrows[0]), true)
  await sleep(45)
  check('卸载后挂起的重同步不再执行', isLocked(font3.arrows[0]), false)
}

console.log('--- T9 缺 DOM API / 无 document：安全降级 ---')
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
  const slot = addSlot(doc.documentElement)
  const font = addFontSizeRow(slot)
  const dispose2 = installSettingsLockUi(doc)
  check('无 MutationObserver 也做初始同步', font.arrows.map(isLocked), [true, true])
  dispose2()
  check('无 MutationObserver 的卸载也恢复', font.arrows.map(isRestored), [true, true])
}

console.log('--- T10 client.ts apply：一并安装并随 ctx.effect 清理 ---')
{
  const doc = makeDoc()
  const slot = addSlot(doc.documentElement)
  const font = addFontSizeRow(slot)
  const previousDocument = globalThis.document
  const disposers = []
  globalThis.document = doc
  try {
    apply({ effect: (install) => { disposers.push(install()) } })
    check('apply 后字号行箭头被锁', font.arrows.map(isLocked), [true, true])
    check('apply 注册了 3 个 effect', disposers.length, 3)
    check('锁样式已注入', doc.head.nodes.some((node) =>
      node?.dataset?.plugin === 'dsh-unified-font-sizes' && node.textContent === LOCK_CSS), true)
    for (const dispose of disposers) dispose()
    check('ctx.effect 清理后箭头恢复', font.arrows.map(isRestored), [true, true])
    check('ctx.effect 清理后样式全部移除', doc.head.nodes.length, 0)
  } finally {
    if (previousDocument === undefined) delete globalThis.document
    else globalThis.document = previousDocument
  }
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
