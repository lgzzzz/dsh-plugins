/**
 * 折叠中间步骤的客户端服务：名字与注册、折叠委托（与固定键同一份实现）、没有目标时返回 0。
 *
 * 断言只到「按名字拿到实例」与「调用实例等价于按键」两层，折叠细节由
 * collapse-targets / collapse-bridge / collapse-reading 覆盖。
 */
import { TurnProcessCollapseService } from '../src/service.ts'
import { COLLAPSE_SERVICE_NAME } from '../src/service.ts'
import { check, FakeElement, finish, withWindowDom } from './collapse-helpers.mjs'

/** 一个带主会话槽位与滚动口的假页面（与 collapse-bridge 同一形状）。 */
function mainScroll() {
  const app = new FakeElement('div')
  const main = app.append(new FakeElement('div', { 'data-slot': 'main.conversation' }))
  const scroll = main.append(new FakeElement('div', { 'data-conversation-scroll': '' }))
  return { app, main, scroll }
}

/** 一个会“点击自己 → 收起自己”的上游标题替身。 */
function clickable(element) {
  element.clicks = 0
  element.click = () => {
    element.clicks += 1
    element.setAttribute('aria-expanded', 'false')
  }
  return element
}

console.log('--- S① 注册：名字与实例 ---')
{
  const provided = []
  const ctx = { reflect: { provide: (name, value) => { provided.push({ name, value }) } } }
  const service = new TurnProcessCollapseService(ctx)
  check('服务名', COLLAPSE_SERVICE_NAME, 'turnProcessDisplayControl')
  check('实例名', service.name, COLLAPSE_SERVICE_NAME)
  check('注册在当前上下文', provided.map(entry => entry.name), [COLLAPSE_SERVICE_NAME])
  check('注册的就是这个实例', provided[0]?.value === service, true)
}

console.log('--- S② 折叠委托：与固定键共用 collapseCurrentConversation ---')
{
  const { app, scroll } = mainScroll()
  const turn = clickable(scroll.append(new FakeElement('button', { 'data-turn-process': '1', 'aria-expanded': 'true' })))
  const groupRoot = scroll.append(new FakeElement('div', { 'data-step-process': '' }))
  const group = clickable(groupRoot.append(new FakeElement('button', { 'data-process-activity': 'commands', 'aria-expanded': 'true' })))
  const detailRoot = scroll.append(new FakeElement('div', { 'data-chat-flow-kind': 'tool-call' }))
  const detail = clickable(detailRoot.append(new FakeElement('div', { 'data-disclosure-row': '', 'aria-expanded': 'true' })))
  const dom = withWindowDom({ root: app })
  try {
    const service = new TurnProcessCollapseService({ reflect: { provide: () => {} } })
    check('按一次折了两个外层', service.collapse(null), 2)
    check('外层都点了', [turn.clicks, group.clicks], [1, 1])
    check('被外层遮住的单步详情不点', detail.clicks, 0)
    check('外层已收起', [turn.getAttribute('aria-expanded'), group.getAttribute('aria-expanded')], ['false', 'false'])
    check('再折一次落到单步详情', service.collapse(null), 1)
    check('单步详情已收起', detail.clicks, 1)
    check('没有可折目标时返回 0', service.collapse(null), 0)
  } finally {
    dom.restore()
  }
}

finish()
