/**
 * 手机端轮次按钮的 DOM 控制器：挂载位置（浮动层 / 输入栏槽位宿主）、置灰规则、点击路径、
 * React 重排后的回位、竖屏切换与卸载。
 *
 * 用假 DOM 复刻 ChatView 的浮动层（`div.frame` > `[data-chat-flow]` + 轨道 `nav`），断言：
 * 每个聊天视图只挂一份控件；默认挂浮动层第一个子节点（sticky 的前提），手机竖屏挂输入栏
 * conversation.input.left 槽位宿主；上一轮 / 下一轮点的是相邻刻度、折叠按钮调用插件服务、
 * 服务消失 / 到边界 / 没有当前轮时置灰。
 *
 * 真实媒体条件与样式级联由 dsh-lock-layout 的 cascade 测试在 Chrome 里验证。
 */
import { readFileSync } from 'node:fs'
import { COLLAPSE_SERVICE_NAME as CONSUMER_SERVICE_NAME } from '../src/collapse.ts'
import { installTurnControls } from '../src/turn-controls.ts'
import { TurnControlsSeat } from '../src/turn-controls-seat.ts'
import { COLLAPSE_SERVICE_NAME as PROVIDER_SERVICE_NAME } from '../../dsh-turn-process-display-control/src/service.ts'
import {
  CHAT_COLUMN_QUERY,
  CHAT_FRAME_SELECTOR,
  CONTROLS_ATTRIBUTE,
  CONTROLS_SEAT_ATTRIBUTE,
  CONTROLS_SEAT_SELECTOR,
  CONVERSATION_CONTENT_SELECTOR,
  RAIL_QUERY,
} from '../src/rail.ts'

let failures = 0
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures += 1
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — 期望 ${JSON.stringify(expected)},实得 ${JSON.stringify(actual)}`}`)
}

const DICT = {
  'turn.group': '轮次',
  'turn.previous': '上一轮',
  'turn.collapse': '折叠中间步骤',
  'turn.next': '下一轮',
}

/** 假元素：只实现控制器用到的成员。 */
class FakeElement {
  constructor(tag) {
    this.tag = tag
    this.parent = null
    this.children = []
    this.attrs = new Map()
    this.listeners = new Map()
    this.disabled = false
    this.innerHTML = ''
    this.className = ''
    this.isConnected = true
    this.removed = false
  }

  setAttribute(name, value) { this.attrs.set(name, String(value)) }
  hasAttribute(name) { return this.attrs.has(name) }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null }

  appendChild(child) {
    child.parent = this
    this.children.push(child)
    return child
  }

  insertBefore(child, reference) {
    child.parent = this
    const index = reference === null || reference === undefined ? -1 : this.children.indexOf(reference)
    if (index < 0) this.children.push(child)
    else this.children.splice(index, 0, child)
    return child
  }

  get firstElementChild() { return this.children[0] ?? null }

  remove() {
    this.removed = true
    this.isConnected = false
    if (this.parent !== null) this.parent.children = this.parent.children.filter(child => child !== this)
  }

  addEventListener(type, listener) {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }

  click() {
    for (const listener of this.listeners.get('click') ?? []) listener()
  }

  closest(selector) {
    for (let node = this; node !== null; node = node.parent) {
      if (matches(node, selector)) return node
    }
    return null
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null }

  querySelectorAll(selector) {
    const found = []
    const walk = (node) => {
      for (const child of node.children) {
        if (matches(child, selector)) found.push(child)
        walk(child)
      }
    }
    walk(this)
    return found
  }
}

/** 只认控制器用到的那几个选择器。 */
function matches(element, selector) {
  if (selector === RAIL_QUERY) return element.rail === true
  if (selector === CHAT_COLUMN_QUERY) return element.hasAttribute('data-chat-flow')
  if (selector === CHAT_FRAME_SELECTOR) return element.className.includes('_frame')
  if (selector === CONVERSATION_CONTENT_SELECTOR) return element.hasAttribute('data-conversation-content')
  if (selector === CONTROLS_SEAT_SELECTOR) return element.hasAttribute(CONTROLS_SEAT_ATTRIBUTE)
  if (selector === `[${CONTROLS_ATTRIBUTE}]`) return element.hasAttribute(CONTROLS_ATTRIBUTE)
  if (selector === 'button[data-index]') return element.tag === 'button' && element.hasAttribute('data-index')
  return false
}

/** 假文档：查询从 body 往下走。 */
class FakeDocument {
  constructor(body) { this.body = body }
  createElement(tag) { return new FakeElement(tag) }
  querySelectorAll(selector) { return this.body.querySelectorAll(selector) }
}

/** 装一层控制器；`service` 决定折叠按钮是否可用，`portrait` 模拟手机竖屏媒体条件。 */
function harness({ service = null, portrait = false } = {}) {
  const body = new FakeElement('body')
  const doc = new FakeDocument(body)
  let serviceValue = service
  let portraitValue = portrait
  let scheduled = null
  let scheduledId = null
  let nextId = 0
  const canceled = []
  let notify = null
  const controls = installTurnControls({
    doc,
    t: key => DICT[key],
    collapse: () => serviceValue,
    subscribe: (listener) => {
      notify = listener
      return () => { notify = null }
    },
    raf: (callback) => {
      scheduled = callback
      nextId += 1
      scheduledId = nextId
      return scheduledId
    },
    cancelRaf: (id) => {
      canceled.push(id)
      if (id === scheduledId) scheduled = null
      scheduledId = null
    },
    isPhonePortrait: () => portraitValue,
  })
  const flush = () => {
    const callback = scheduled
    scheduled = null
    if (callback !== null) callback()
  }
  const mutate = () => {
    if (notify !== null) notify()
    flush()
  }
  return {
    body,
    controls,
    mutate,
    flush,
    canceled,
    setService: (value) => { serviceValue = value },
    setPortrait: (value) => { portraitValue = value },
  }
}

/** 一个聊天视图：浮动层 > 正文列 + 轨道；轨道里挂 `turns` 个刻度，`current` 标当前轮。 */
function chat(body, { turns = [0, 1, 2], current = 1 } = {}) {
  const frame = body.appendChild(new FakeElement('div'))
  frame.className = 'Xabcd_frame'
  const root = frame.appendChild(new FakeElement('div'))
  root.className = 'Xabcd_root'
  const column = new FakeElement('div')
  column.setAttribute('data-chat-flow', '')
  root.appendChild(column)
  const rail = frame.appendChild(new FakeElement('nav'))
  rail.rail = true
  const marks = turns.map((index) => {
    const mark = new FakeElement('button')
    mark.setAttribute('data-index', String(index))
    if (index === current) mark.setAttribute('aria-current', 'true')
    mark.clicks = 0
    mark.click = () => { mark.clicks += 1 }
    rail.appendChild(mark)
    return mark
  })
  return { frame, root, column, rail, marks }
}

/** 带会话内容盒的聊天视图：`[data-conversation-content]` > frame（竖屏按它限定到同一会话找宿主）。 */
function chatInContent(body, options = {}) {
  const content = body.appendChild(new FakeElement('div'))
  content.setAttribute('data-conversation-content', '')
  return { ...chat(content, options), content }
}

/** 手机竖屏布局：会话内容盒里同时有 ChatView 浮动层和带 `conversation.input.left` 宿主的输入栏。 */
function chatWithSeat(body, options = {}) {
  const view = chatInContent(body, options)
  const composer = view.content.appendChild(new FakeElement('div'))
  const seat = composer.appendChild(new FakeElement('span'))
  seat.setAttribute(CONTROLS_SEAT_ATTRIBUTE, '')
  return { ...view, composer, seat }
}

/** 浮动层里的控件根。 */
function controlsRoot(frame) {
  return frame.children.find(child => child.hasAttribute(CONTROLS_ATTRIBUTE)) ?? null
}

/** 任意父节点里的控件根。 */
function anyControlsRoot(parent) {
  return parent.children.find(child => child.hasAttribute(CONTROLS_ATTRIBUTE)) ?? null
}

/** 控件根里的三枚按钮（顺序：上一轮 / 折叠 / 下一轮）。 */
function buttonsOf(root) {
  return root.children[0].children
}

check('服务名与提供方一致', CONSUMER_SERVICE_NAME, PROVIDER_SERVICE_NAME)
check('宿主查询限定在输入栏左槽位', CONTROLS_SEAT_SELECTOR, '[data-slot="conversation.input.left"] [data-turn-controls-seat]')
const clientSource = readFileSync(new URL('../src/client.ts', import.meta.url), 'utf8')
check('输入栏左槽位注册（name / id / order）', /name:\s*'conversation\.input\.left'[\s\S]{0,120}?id:\s*'turn-controls'[\s\S]{0,120}?order:\s*-10/.test(clientSource), true)
check('只在输入栏左槽位注入轮次控件', /slots\.inject\('conversation\.input\.left'/.test(clientSource), true)

console.log('--- C① 挂载：一个聊天视图一份控件，容器是浮动层第一个子节点 ---')
{
  const env = harness()
  const { frame } = chat(env.body)
  env.controls.sync()
  const root = controlsRoot(frame)
  check('挂上了控件根', root !== null, true)
  check('容器在浮动层第一个子节点', frame.children[0] === root, true)
  check('工具栏分组', [root.children[0].getAttribute('role'), root.children[0].getAttribute('aria-label')], ['toolbar', '轮次'])
  const buttons = buttonsOf(root)
  check('三个按钮的文案', buttons.map(button => button.getAttribute('aria-label')), ['上一轮', '折叠中间步骤', '下一轮'])
  check('按钮类型与动作键', buttons.map(button => [button.getAttribute('type'), button.getAttribute('data-turn-step')]), [
    ['button', 'previous'],
    ['button', 'collapse'],
    ['button', 'next'],
  ])
  env.controls.dispose()
}

console.log('--- C② 置灰：边界、没有当前轮、折叠服务缺席 ---')
{
  const env = harness()
  const first = chat(env.body, { turns: [0, 1, 2], current: 0 })
  env.controls.sync()
  let buttons = buttonsOf(controlsRoot(first.frame))
  check('首轮：上一轮置灰', [buttons[0].disabled, buttons[2].disabled], [true, false])

  const last = chat(env.body, { turns: [0, 1, 2], current: 2 })
  env.controls.sync()
  buttons = buttonsOf(controlsRoot(last.frame))
  check('末轮：下一轮置灰', [buttons[0].disabled, buttons[2].disabled], [false, true])

  const middle = chat(env.body, { turns: [0, 1, 2], current: 1 })
  env.controls.sync()
  buttons = buttonsOf(controlsRoot(middle.frame))
  check('中间轮：两头都可用', [buttons[0].disabled, buttons[2].disabled], [false, false])
  check('没有折叠服务：中间置灰', buttons[1].disabled, true)

  // 当前轮消失（例如滚动到两条消息之间）：两个方向都置灰。
  middle.marks[1].attrs.delete('aria-current')
  env.controls.sync()
  check('没有当前轮：两个方向都置灰', [buttons[0].disabled, buttons[2].disabled], [true, true])
  env.controls.dispose()
}

console.log('--- C③ 点击：上一轮 / 下一轮点相邻刻度，折叠调用服务 ---')
{
  const calls = []
  const service = { collapse: (target) => { calls.push(target); return 1 } }
  const env = harness({ service })
  const view = chat(env.body, { turns: [0, 1, 2], current: 1 })
  env.controls.sync()
  const root = controlsRoot(view.frame)
  const buttons = buttonsOf(root)
  check('有折叠服务：中间可用', buttons[1].disabled, false)

  buttons[2].click()
  check('下一轮点了后一个刻度', view.marks.map(mark => mark.clicks), [0, 0, 1])
  buttons[0].click()
  check('上一轮点了前一个刻度', view.marks.map(mark => mark.clicks), [1, 0, 1])

  buttons[1].click()
  check('折叠调用了服务一次', calls.length, 1)
  check('折叠交给的是按钮本身（目标决定会话）', calls[0] === buttons[1], true)

  env.setService(null)
  env.controls.sync()
  check('服务消失后中间置灰', buttons[1].disabled, true)
  const before = calls.length
  buttons[1].click()
  check('置灰后再点不再调用', calls.length, before)

  env.controls.dispose()
}

console.log('--- C④ 生命周期：React 重排回位、视图消失清理、多视图各一份 ---')
{
  const env = harness()
  const view = chat(env.body)
  env.controls.sync()
  const root = controlsRoot(view.frame)
  const foreign = new FakeElement('div')
  view.frame.insertBefore(foreign, view.frame.firstElementChild)
  check('控件被挤到第二个位置', view.frame.children[0] === foreign, true)
  env.controls.sync()
  check('同步后回到第一个位置', view.frame.children[0] === root, true)

  const second = chat(env.body, { turns: [0, 1], current: 0 })
  env.controls.sync()
  check('第二个视图也有自己的控件', controlsRoot(second.frame) !== null, true)
  check('两个视图互不共用容器', controlsRoot(view.frame) !== controlsRoot(second.frame), true)

  second.frame.remove()
  env.mutate()
  check('视图消失后控件被移除', root !== null && controlsRoot(view.frame) !== null, true)
  check('被移除的视图不再有控件根', second.frame.children.some(child => child.hasAttribute(CONTROLS_ATTRIBUTE)), false)

  env.controls.dispose()
  check('卸载后主视图也没有控件根', view.frame.children.some(child => child.hasAttribute(CONTROLS_ATTRIBUTE)), false)
}

console.log('--- C⑤ 卸载：停帧、断开通知 ---')
{
  const env = harness()
  chat(env.body)
  env.controls.sync()
  // 点击一次让控制器排一帧，再卸载：帧必须被取消，通知也必须断开。
  buttonsOf(controlsRoot(env.body.children[0]))[2].click()
  env.controls.dispose()
  check('卸载取消了待执行的那一帧', env.canceled.length, 1)
  check('卸载后不再有控件根', env.body.querySelectorAll('[data-turn-controls]').length, 0)
  env.mutate()
  check('卸载后通知已断开（再派发也不抛错、不重建）', env.body.querySelectorAll('[data-turn-controls]').length, 0)
}

console.log('--- C⑥ 手机竖屏：输入栏槽位宿主、竖屏切换与宿主重建 ---')
{
  const seatElement = TurnControlsSeat()
  check('槽位宿主组件是零布局 span', [seatElement.type, seatElement.props[CONTROLS_SEAT_ATTRIBUTE], seatElement.props.style?.display], ['span', '', 'contents'])

  const env = harness({ portrait: true })
  const view = chatWithSeat(env.body, { turns: [0, 1, 2], current: 1 })
  env.controls.sync()
  const root = anyControlsRoot(view.seat)
  check('竖屏挂进输入栏槽位宿主且是首子节点', root !== null && view.seat.children[0] === root, true)
  check('竖屏不挂 ChatView 浮动层', controlsRoot(view.frame), null)
  const buttons = root.children[0].children
  check('槽位宿主里仍是三枚按钮', buttons.map(button => [button.getAttribute('data-turn-step'), button.getAttribute('aria-label')]), [
    ['previous', '上一轮'],
    ['collapse', '折叠中间步骤'],
    ['next', '下一轮'],
  ])
  buttons[2].click()
  check('竖屏下一轮仍点相邻刻度', view.marks.map(mark => mark.clicks), [0, 0, 1])

  // 宿主要求保持首子节点：React 重排后同步放回。
  const foreign = new FakeElement('div')
  view.seat.insertBefore(foreign, view.seat.firstElementChild)
  env.controls.sync()
  check('槽位宿主里重排后回到首子节点', view.seat.children[0] === root, true)
  foreign.remove()

  // 转横屏 / 平板（仍是粗指针）：回到浮动层，槽位宿主清空。
  env.setPortrait(false)
  env.controls.sync()
  const frameRoot = controlsRoot(view.frame)
  check('转横屏后挂回浮动层首子节点', frameRoot !== null && view.frame.children[0] === frameRoot, true)
  check('转横屏后槽位宿主清空', view.seat.children.length, 0)

  // 再转回竖屏：从浮动层搬回槽位宿主。
  env.setPortrait(true)
  env.controls.sync()
  const seatRoot = anyControlsRoot(view.seat)
  check('转回竖屏后挂回槽位宿主', seatRoot !== null && view.seat.children[0] === seatRoot, true)
  check('转回竖屏后浮动层清空', controlsRoot(view.frame), null)
  env.controls.dispose()
  check('卸载后槽位宿主里没有控件根', view.seat.children.length, 0)

  // 竖屏但输入栏槽位尚未渲染：不退回浮动层；宿主出现后自动挂入，宿主替换后重挂。
  const lateEnv = harness({ portrait: true })
  const bare = chatInContent(lateEnv.body)
  lateEnv.controls.sync()
  check('竖屏没有槽位宿主时不退回浮动层', controlsRoot(bare.frame), null)
  const composer = bare.content.appendChild(new FakeElement('div'))
  const lateSeat = composer.appendChild(new FakeElement('span'))
  lateSeat.setAttribute(CONTROLS_SEAT_ATTRIBUTE, '')
  lateEnv.mutate()
  check('槽位宿主出现后自动挂入', anyControlsRoot(lateSeat) !== null, true)
  lateSeat.remove()
  const replacedSeat = composer.appendChild(new FakeElement('span'))
  replacedSeat.setAttribute(CONTROLS_SEAT_ATTRIBUTE, '')
  lateEnv.mutate()
  check('槽位宿主替换后重挂到新宿主', anyControlsRoot(replacedSeat) !== null, true)
  check('旧宿主没有残留按钮', lateSeat.children.length, 0)
  lateEnv.controls.dispose()
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exitCode = failures === 0 ? 0 : 1
