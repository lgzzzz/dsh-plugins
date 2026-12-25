/**
 * 计划评审键桥:`Enter` 同意计划执行。覆盖无焦点批准、卡片内按钮的让位、准入否决、
 * 归属歧义、作答失败、rpc 作答后收卡片、全屏浮层让位与卸载复位。
 */
import { check, checkTrue, domComposer, FakeElement, fakeDocument, fakeKeyEvent, fakeWindow, finish, harness, planReviewPending, PLAN_REVIEW_KEY, sleep, statusWith, fakeUiSession } from './focus-helpers.mjs'

/** 装配一个"主视图 s1 正挂着一条计划评审"的场景。 */
function withPending(pending, options = {}) {
  return harness({ ...options, uiSession: fakeUiSession({ status: statusWith('s1', pending) }) })
}

/**
 * 置入假 document / 假 window(计划评审捕获钩子装在 window 上),用完即还原。
 * `emit` 只调用与 `phase` 相符的那批监听(默认捕获阶段)。
 */
function withDom({ app, activeElement = null, window = fakeWindow() } = {}) {
  const previousDocument = globalThis.document
  const previousWindow = globalThis.window
  globalThis.document = fakeDocument({ root: app, activeElement })
  globalThis.window = window
  return {
    window,
    restore() {
      if (previousDocument === undefined) delete globalThis.document
      else globalThis.document = previousDocument
      if (previousWindow === undefined) delete globalThis.window
      else globalThis.window = previousWindow
    },
  }
}

/** 一张空的页面根;计划评审卡片按需挂进去。 */
function page() {
  return new FakeElement('div', { 'data-app': '' })
}

/** 一次无焦点的裸 `Enter`(路径上只有页面根)。 */
function enterOn(app, overrides = {}) {
  return fakeKeyEvent({ path: [app], code: 'Enter', ...overrides })
}

console.log('--- P① 无焦点:Enter 同意计划执行 ---')
{
  const app = page()
  const dom = withDom({ app })
  const pending = planReviewPending()
  withPending(pending)
  try {
    const press = enterOn(app)
    dom.window.emit(press)
    check('Enter → 回填同意选项', pending.answers, [{ answers: [{ id: 'plan-review', selected: ['Approve'] }] }])
    check('Enter 被吞', [press.prevented, press.stopped], [1, 1])
    check('waterfall 通道:作答后面板留在原处', pending.dismissals, 0)
  } finally {
    dom.restore()
  }
}

console.log('--- P② 卡片内的按钮先掌权:Enter 归那个控件的原生动作 ---')
{
  const app = page()
  const card = app.append(new FakeElement('div', { 'data-plan-review-key': PLAN_REVIEW_KEY }))
  const button = card.append(new FakeElement('button'))
  const text = card.append(new FakeElement('section'))
  const dom = withDom({ app })
  const pending = planReviewPending()
  withPending(pending)
  try {
    const onButton = fakeKeyEvent({ path: [button], code: 'Enter' })
    dom.window.emit(onButton)
    check('焦点在「同意执行 / 要求修改」按钮上:不代点', pending.answers, [])
    check('焦点在按钮上:不消费', [onButton.prevented, onButton.stopped], [0, 0])

    // 卡片内的非可激活区域(摘要文字)没有自己的 Enter 语义,这一按仍归本桥。
    const onText = fakeKeyEvent({ path: [text], code: 'Enter' })
    dom.window.emit(onText)
    check('卡片内非可激活区域:照常批准', pending.answers, [{ answers: [{ id: 'plan-review', selected: ['Approve'] }] }])
    check('卡片内非可激活区域:被吞', [onText.prevented, onText.stopped], [1, 1])
  } finally {
    dom.restore()
  }
}

console.log('--- P③ 准入否决:终端 / 文本控件 / 模态 / 长按 / 组字 / 修饰键 ---')
{
  const cases = [
    ['终端内', { path: null, region: 'terminal' }],
    ['别的文本控件', { path: () => [], region: 'editable' }],
    ['长按重复', { repeat: true }],
    ['组字中', { isComposing: true }],
    ['Ctrl+Enter', { ctrlKey: true }],
    ['Alt+Enter', { altKey: true }],
    ['Shift+Enter', { shiftKey: true }],
    ['Meta+Enter', { metaKey: true }],
  ]
  for (const [label, overrides] of cases) {
    const app = page()
    const dom = withDom({ app })
    const pending = planReviewPending()
    withPending(pending)
    try {
      const event = overrides.path === null
        ? fakeKeyEvent({ path: [app.append(new FakeElement('div', { class: 'xterm' })), app], code: 'Enter' })
        : enterOn(app, overrides)
      if (overrides.region === 'editable') event.composedPath = () => [domComposer]
      dom.window.emit(event)
      check(`${label}:不批准`, pending.answers, [])
      check(`${label}:不消费`, [event.prevented, event.stopped], [0, 0])
    } finally {
      dom.restore()
    }
  }
}

console.log('--- P④ 模态层打开:这一按归模态层 ---')
{
  const app = page()
  app.append(new FakeElement('div', { role: 'dialog', 'aria-modal': 'true' }))
  const dom = withDom({ app })
  const pending = planReviewPending()
  withPending(pending)
  try {
    const press = enterOn(app)
    dom.window.emit(press)
    check('模态层之上不批准', pending.answers, [])
    check('模态层之上不消费', [press.prevented, press.stopped], [0, 0])
  } finally {
    dom.restore()
  }
}

console.log('--- P⑤ 归属歧义:主视图不唯一 / 计划评审属于别的会话 ---')
{
  const ambiguous = planReviewPending()
  const app = page()
  const dom = withDom({ app })
  withPending(ambiguous, {
    summary: {
      s1: { id: 's1', running: true, retainedBy: { mainView: 1 } },
      s2: { id: 's2', running: true, retainedBy: { mainView: 1 } },
    },
  })
  try {
    const press = enterOn(app)
    dom.window.emit(press)
    check('切换中(两个主视图)不批准', ambiguous.answers, [])
    check('切换中不消费', [press.prevented, press.stopped], [0, 0])
  } finally {
    dom.restore()
  }

  const background = planReviewPending()
  const app2 = page()
  const dom2 = withDom({ app: app2 })
  harness({
    summary: {
      s1: { id: 's1', running: true, retainedBy: { mainView: 1 } },
      s2: { id: 's2', running: true, retainedBy: {} },
    },
    uiSession: fakeUiSession({ status: statusWith('s2', background) }),
  })
  try {
    const press = enterOn(app2)
    dom2.window.emit(press)
    check('别的会话的计划评审不批准', background.answers, [])
    check('别的会话的计划评审不消费', [press.prevented, press.stopped], [0, 0])
  } finally {
    dom2.restore()
  }
}

console.log('--- P⑥ 全屏右栏浮层盖住卡片:这一按归关栏桥 ---')
{
  const app = page()
  app.append(new FakeElement('div', { 'data-sidebar-right-panel': 'fullscreen', 'data-sidebar-right-open': '' }))
  const dom = withDom({ app })
  const pending = planReviewPending()
  withPending(pending)
  try {
    const press = enterOn(app)
    dom.window.emit(press)
    check('全屏时不批准', pending.answers, [])
    check('全屏时不消费', [press.prevented, press.stopped], [0, 0])
  } finally {
    dom.restore()
  }
}

console.log('--- P⑦ 没有作答通道 / 已关闭:不抢这一按 ---')
{
  // 测试替身没有内部状态,直接改写快照方法的返回值来模拟上游的两种读数。
  const snapshotOf = (channel, closed) => () => ({ state: 'open', waitState: 'counting', countdown: undefined, channel, closed })
  for (const [label, pending] of [
    ['waterfall 未挂上', planReviewPending({ channel: 'none' })],
    ['卡片已关闭', Object.assign(planReviewPending(), { snapshot: snapshotOf('waterfall', true) })],
  ]) {
    const app = page()
    const dom = withDom({ app })
    withPending(pending)
    try {
      const press = enterOn(app)
      dom.window.emit(press)
      check(`${label}:不批准`, pending.answers, [])
      check(`${label}:不消费`, [press.prevented, press.stopped], [0, 0])
    } finally {
      dom.restore()
    }
  }
}

console.log('--- P⑧ rpc 通道:作答后收掉面板 ---')
{
  const app = page()
  const dom = withDom({ app })
  const pending = planReviewPending({ channel: 'rpc' })
  withPending(pending)
  try {
    dom.window.emit(enterOn(app))
    await sleep(1)
    check('rpc 作答后收面板', pending.dismissals, 1)
  } finally {
    dom.restore()
  }
}

console.log('--- P⑨ 失败模式:作答失败告警、不吞后续按键 ---')
{
  const app = page()
  const dom = withDom({ app })
  const pending = planReviewPending({ onAnswer: () => Promise.reject(new Error('通道已关闭')) })
  withPending(pending)
  const warnings = []
  const original = console.warn
  console.warn = (...args) => { warnings.push(args.map(String).join(' ')) }
  try {
    const press = enterOn(app)
    dom.window.emit(press)
    await sleep(1)
    check('作答尝试只发一次', pending.answers.length, 1)
    checkTrue('作答失败有告警', warnings.some((text) => text.includes('plan review') && text.includes('was not approved')))
    check('失败后没有收面板的假动作', pending.dismissals, 0)
  } finally {
    console.warn = original
    dom.restore()
  }
}

console.log('--- P⑩ 卸载复位:摘掉捕获钩子后 Enter 不再批准 ---')
{
  const app = page()
  const dom = withDom({ app })
  const pending = planReviewPending()
  const { ctx } = withPending(pending)
  try {
    const effect = ctx.effects.find((entry) => entry.label === 'dsh-global-keyboard-shortcuts: plan review keys')
    checkTrue('登记了计划评审捕获钩子', effect !== undefined)
    effect.dispose()
    const press = enterOn(app)
    dom.window.emit(press)
    check('卸载后不再批准', pending.answers, [])
    check('卸载后不再消费', [press.prevented, press.stopped], [0, 0])
  } finally {
    dom.restore()
  }
}

console.log('--- P⑪ 缺 uiSession:桥不安装,也不告警 ---')
{
  const app = page()
  const dom = withDom({ app })
  const { ctx, warnings } = harness({ withUiSession: false })
  try {
    check('缺 uiSession 不登记计划评审钩子', ctx.effects.some((entry) => entry.label === 'dsh-global-keyboard-shortcuts: plan review keys'), false)
    check('缺 uiSession 不告警', warnings, [])
  } finally {
    dom.restore()
  }
}

finish()
