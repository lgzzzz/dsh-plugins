/**
 * 语音输入桥：`Ctrl+Alt+/`（macOS `⌘⌥/`）先消费并聚焦主视图输入框，再点上游语音输入槽
 * 的按钮（空闲态麦克风触发 / setup，recording 时录音栏第二颗按钮停止并识别；其它展开阶段不点）。
 * 覆盖 start / stop、非 recording 展开阶段 no-op、作用域隔离、准入否决、目标解析失败、缺槽降级、
 * 终端捕获与卸载释放。
 */
import {
  applyPlugin,
  captureWarnings,
  check,
  checkTrue,
  domBody,
  FakeCtx,
  FakeElement,
  fakeDocument,
  fakeKeyEvent,
  fakeSessions,
  fakeShortcuts,
  fakeSidebar,
  fakeUiSession,
  finish,
  gesture,
  harness,
  keydown,
  session,
  shortcutContext,
  UNUSED_PRESS,
  VOICE_INPUT_ID,
  VOICE_INPUT_MAC_PRESS,
  VOICE_INPUT_PRESS,
  withWindowDom,
} from './focus-helpers.mjs'

/** 装一份假 document，用完还原。 */
function withDocument(root) {
  const previous = globalThis.document
  globalThis.document = fakeDocument({ root })
  return () => {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
}

/** 一条主视图（或 embedded）会话内容根。 */
function contentRoot(parent, sessionId, variant = 'main') {
  return parent.append(new FakeElement('div', {
    'data-conversation-content': '',
    'data-conversation-variant': variant,
    'data-conversation-session': sessionId,
  }))
}

/** 内容根里的语音活动槽。 */
function activitySlot(content) {
  return content.append(new FakeElement('div', { 'data-slot': 'conversation.input.activity' }))
}

/** 槽内空闲态:麦克风触发按钮在前,setup 对话框按钮在后。 */
function idleSlot(slot) {
  const trigger = slot.append(new FakeElement('button'))
  const setup = slot.append(new FakeElement('div', { 'data-setup-dialog': '' }))
  const setupButton = setup.append(new FakeElement('button'))
  return { trigger, setupButton }
}

/** 槽内展开态的录音栏:第一个按钮是取消 / 放弃,第二个按钮是停止并识别。 */
function expandedSlot(slot, phase = 'recording') {
  const row = slot.append(new FakeElement('div', { 'data-voice-activity': phase }))
  const cancel = row.append(new FakeElement('button'))
  row.append(new FakeElement('span'))
  const stop = row.append(new FakeElement('button'))
  return { row, cancel, stop }
}

/** 一段终端 DOM:`.xterm` 与它自己的 helper textarea。 */
function terminalDom(parent) {
  const pane = parent.append(new FakeElement('section', { 'data-dockkit-pane': 'p1' }))
  const screen = pane.append(new FakeElement('div', { class: 'xterm' }))
  const textarea = screen.append(new FakeElement('textarea', { class: 'xterm-helper-textarea' }))
  return { pane, screen, textarea, path: [textarea, screen, pane, parent] }
}

/** 一个可聚焦的假 facade:`conversation.input.for()` 返回它,focus() 计数。 */
function focusingFacade() {
  const facade = { calls: 0, focus() { facade.calls += 1 } }
  return facade
}

/** 装配"语音槽可操作 + 输入面可聚焦"的场景(其余服务走默认)。 */
function voiceHarness({ facade = focusingFacade(), conversation, ...options } = {}) {
  const value = conversation === undefined ? { input: { for: () => facade } } : conversation
  return { facade, ...harness({ conversation: value, ...options }) }
}

console.log('--- V⑦ 开始:按一次先消费、聚焦主视图输入框,再点语音槽第一个按钮(触发/setup) ---')
{
  const root = new FakeElement('div')
  const main = contentRoot(root, 's1')
  const slot = activitySlot(main)
  const trigger = slot.append(new FakeElement('button'))
  const setup = slot.append(new FakeElement('div', { 'data-setup-dialog': '' }))
  const setupButton = setup.append(new FakeElement('button'))
  const restore = withDocument(root)
  try {
    const order = []
    const facade = {
      calls: 0,
      focus() {
        facade.calls += 1
        order.push('focus')
      },
    }
    const originalClick = trigger.click.bind(trigger)
    trigger.click = () => {
      order.push('click')
      originalClick()
    }
    const { facade: sameFacade, shortcuts } = voiceHarness({ facade })
    checkTrue('输入面 facade 原样来自 conversation.input.for', sameFacade === facade)
    const press = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
    const rawConsume = press.input.consume
    press.input.consume = () => {
      order.push('consume')
      rawConsume()
    }
    shortcuts.emit(press.input)
    check('按键已消费', press.consumed.count, 1)
    check('输入面聚焦一次', facade.calls, 1)
    check('触发按钮点一次', trigger.clickCount, 1)
    check('setup 对话框按钮未点', setupButton.clickCount, 0)
    check('顺序:消费 → 聚焦 → 切换', order, ['consume', 'focus', 'click'])
  } finally {
    restore()
  }
}

console.log('--- V⑧ 再按一次:recording 时点录音栏第二个按钮(停止并识别),不点第一个取消 ---')
{
  const root = new FakeElement('div')
  const main = contentRoot(root, 's1')
  const slot = activitySlot(main)
  const { trigger } = idleSlot(slot)
  const restore = withDocument(root)
  try {
    const { facade, shortcuts } = voiceHarness()
    shortcuts.emit(keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody })).input)
    check('第一按:聚焦并触发麦克风', [facade.calls, trigger.clickCount], [1, 1])

    // 上游展开录音栏后重渲槽位:原来的触发按钮被录音栏替换。
    slot.children = []
    const { cancel, stop } = expandedSlot(slot, 'recording')
    const second = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
    shortcuts.emit(second.input)
    check('第二按:已消费', second.consumed.count, 1)
    check('第二按:再聚焦一次', facade.calls, 2)
    check('第二按:点停止并识别一次', stop.clickCount, 1)
    check('第二按:绝不点第一个取消按钮', cancel.clickCount, 0)
    check('第一按的触发按钮没有再次被点', trigger.clickCount, 1)
  } finally {
    restore()
  }
}

console.log('--- V⑧b 非 recording 展开阶段:不点任何按钮,仍聚焦输入框并消费按键 ---')
{
  for (const phase of ['requesting', 'transcribing', 'feedback', 'unknown-phase']) {
    const root = new FakeElement('div')
    const slot = activitySlot(contentRoot(root, 's1'))
    const { cancel, stop, row } = expandedSlot(slot, phase)
    const extra = row.append(new FakeElement('button'))
    const restore = withDocument(root)
    try {
      const { facade, shortcuts } = voiceHarness()
      const press = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
      shortcuts.emit(press.input)
      check(`${phase}:仍聚焦输入框`, facade.calls, 1)
      check(`${phase}:仍消费按键`, press.consumed.count, 1)
      check(`${phase}:不点任何按钮(含取消与其它)`, [cancel.clickCount, stop.clickCount, extra.clickCount], [0, 0, 0])
    } finally {
      restore()
    }
  }
}

console.log('--- V⑨ 作用域隔离:只点主视图会话内容根里的槽,右栏 / embedded / 其它会话不误点 ---')
{
  const root = new FakeElement('div')
  const sidebar = root.append(new FakeElement('div', { 'data-sidebar-right-session': 's1' }))
  const sidebarTrigger = activitySlot(sidebar).append(new FakeElement('button'))
  const embeddedSlot = activitySlot(contentRoot(root, 's1', 'embedded'))
  const embeddedTrigger = embeddedSlot.append(new FakeElement('button'))
  const mainSlot = activitySlot(contentRoot(root, 's1'))
  const { trigger: mainTrigger } = idleSlot(mainSlot)
  const otherSlot = activitySlot(contentRoot(root, 's2'))
  const otherTrigger = otherSlot.append(new FakeElement('button'))
  const restore = withDocument(root)
  try {
    const { facade, shortcuts } = voiceHarness()
    shortcuts.emit(keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody })).input)
    check('聚焦主视图输入面', facade.calls, 1)
    check('只点主视图 s1 的按钮', [mainTrigger.clickCount, sidebarTrigger.clickCount, embeddedTrigger.clickCount, otherTrigger.clickCount], [1, 0, 0, 0])
  } finally {
    restore()
  }

  // 右栏与 embedded 有同名槽、但没有主视图 s1 内容根:只聚焦输入框,不误点任何按钮。
  const onlyOthersRoot = new FakeElement('div')
  const onlySidebar = onlyOthersRoot.append(new FakeElement('div', { 'data-sidebar-right-session': 's1' }))
  const onlySidebarTrigger = activitySlot(onlySidebar).append(new FakeElement('button'))
  const onlyEmbeddedSlot = activitySlot(contentRoot(onlyOthersRoot, 's1', 'embedded'))
  const onlyEmbeddedTrigger = onlyEmbeddedSlot.append(new FakeElement('button'))
  const onlyOtherSlot = activitySlot(contentRoot(onlyOthersRoot, 's2'))
  const onlyOtherTrigger = onlyOtherSlot.append(new FakeElement('button'))
  const otherRestore = withDocument(onlyOthersRoot)
  try {
    const { facade, shortcuts } = voiceHarness()
    const press = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
    shortcuts.emit(press.input)
    check('没有主视图内容根时仍聚焦', facade.calls, 1)
    check('没有主视图内容根时仍消费', press.consumed.count, 1)
    check('右栏 / embedded / 其它会话都没被点', [onlySidebarTrigger.clickCount, onlyEmbeddedTrigger.clickCount, onlyOtherTrigger.clickCount], [0, 0, 0])
  } finally {
    otherRestore()
  }
}

console.log('--- V⑩ 让位:模态 / 终端冒泡 / repeat / 组字 / 已消费 / 别的键不动作、不消费 ---')
{
  const cases = [
    ['模态层之上', VOICE_INPUT_PRESS, { modal: 'settings' }, {}],
    ['终端内(留给捕获路径)', VOICE_INPUT_PRESS, { region: 'terminal' }, {}],
    ['长按重复', VOICE_INPUT_PRESS, {}, { repeat: true }],
    ['组字中', VOICE_INPUT_PRESS, {}, { composing: true }],
    ['已被消费', VOICE_INPUT_PRESS, {}, { defaultPrevented: true }],
    ['别的组合键', UNUSED_PRESS, {}, {}],
    ['裸 /', gesture('Slash'), {}, {}],
    ['Ctrl+/', gesture('Slash', { control: true }), {}, {}],
    ['多按 Shift', gesture('Slash', { control: true, alt: true, shift: true }), {}, {}],
    ['多按 Meta', gesture('Slash', { control: true, alt: true, meta: true }), {}, {}],
  ]
  for (const [label, pressGesture, context, overrides] of cases) {
    const root = new FakeElement('div')
    const slot = activitySlot(contentRoot(root, 's1'))
    const trigger = idleSlot(slot).trigger
    const restore = withDocument(root)
    try {
      const { facade, shortcuts } = voiceHarness()
      const eventGesture = pressGesture === VOICE_INPUT_PRESS
        ? gesture('Slash', { control: true, alt: true, ...overrides })
        : pressGesture
      const press = keydown(eventGesture, shortcutContext({ target: domBody, ...context }))
      shortcuts.emit(press.input)
      check(`${label}:不聚焦`, facade.calls, 0)
      check(`${label}:不点按钮`, trigger.clickCount, 0)
      check(`${label}:不消费`, press.consumed.count, 0)
    } finally {
      restore()
    }
  }
}

console.log('--- V⑪ 目标解析失败:主视图不唯一 / scope 缺失 / 缺输入面 / for 抛错 → 不聚焦、不消费 ---')
{
  const noMain = voiceHarness({ summary: {} })
  const noMainPress = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
  noMain.shortcuts.emit(noMainPress.input)
  check('没有主视图不聚焦', noMain.facade.calls, 0)
  check('没有主视图不消费', noMainPress.consumed.count, 0)

  const ambiguous = voiceHarness({ summary: { s1: session('s1'), s2: session('s2') } })
  const ambiguousPress = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
  ambiguous.shortcuts.emit(ambiguousPress.input)
  check('两个主视图不聚焦', ambiguous.facade.calls, 0)
  check('两个主视图不消费', ambiguousPress.consumed.count, 0)

  // scope 解析不到:静默 no-op。
  const orphanSessions = fakeSessions({ summary: { s1: session('s1') } })
  const orphanCtx = new FakeCtx({ shortcuts: fakeShortcuts(), sessions: orphanSessions })
  captureWarnings(() => applyPlugin(orphanCtx))
  const orphanPress = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
  orphanCtx.services.shortcuts.emit(orphanPress.input)
  check('scope 缺失不消费', orphanPress.consumed.count, 0)

  const without = voiceHarness({ conversation: null })
  const missing = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
  const warnings = captureWarnings(() => without.shortcuts.emit(missing.input))
  check('缺 conversation.input 不聚焦', without.facade.calls, 0)
  check('缺 conversation.input 不消费', missing.consumed.count, 0)
  checkTrue('缺 conversation.input 告警', warnings.some((line) => line.includes('conversation input registry unavailable')))

  const malformed = voiceHarness({ conversation: { input: {} } })
  const malformedPress = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
  const malformedWarnings = captureWarnings(() => malformed.shortcuts.emit(malformedPress.input))
  check('缺 for() 不消费', malformedPress.consumed.count, 0)
  checkTrue('缺 for() 告警', malformedWarnings.some((line) => line.includes('conversation input registry unavailable')))

  const throwing = voiceHarness({ conversation: { input: { for: () => { throw new Error('boom') } } } })
  const broken = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
  const warnings2 = captureWarnings(() => throwing.shortcuts.emit(broken.input))
  check('for 抛错不聚焦', throwing.facade.calls, 0)
  check('for 抛错不消费', broken.consumed.count, 0)
  checkTrue('for 抛错告警', warnings2.some((line) => line.includes('composer focus target unavailable')))
}

console.log('--- V⑫ 缺槽 / 缺按钮降级:仍消费并聚焦输入框,不点按钮、不报错 ---')
{
  const cases = [
    ['没有主视图内容根', () => new FakeElement('div')],
    ['主视图缺活动槽', (root) => {
      contentRoot(root, 's1')
      return root
    }],
    ['活动槽缺按钮', (root) => {
      const slot = activitySlot(contentRoot(root, 's1'))
      slot.append(new FakeElement('span'))
      return root
    }],
    ['展开行缺按钮', (root) => {
      const slot = activitySlot(contentRoot(root, 's1'))
      slot.append(new FakeElement('div', { 'data-voice-activity': 'recording' }))
      slot.append(new FakeElement('button'))
      return root
    }],
  ]
  for (const [label, build] of cases) {
    const root = build(new FakeElement('div'))
    const restore = withDocument(root)
    try {
      const { facade, shortcuts } = voiceHarness()
      const press = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
      shortcuts.emit(press.input)
      check(`${label}:仍聚焦输入框`, facade.calls, 1)
      check(`${label}:仍消费按键`, press.consumed.count, 1)
    } finally {
      restore()
    }
  }

  // recording 展开行只有第一颗取消按钮(缺第二个停止并识别):不回退点取消、不报错。
  const missingStopRoot = new FakeElement('div')
  const missingStopSlot = activitySlot(contentRoot(missingStopRoot, 's1'))
  const missingStopRow = missingStopSlot.append(new FakeElement('div', { 'data-voice-activity': 'recording' }))
  const missingStopCancel = missingStopRow.append(new FakeElement('button'))
  const missingStopRestore = withDocument(missingStopRoot)
  try {
    const { facade, shortcuts } = voiceHarness()
    const press = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
    shortcuts.emit(press.input)
    check('recording 缺第二个按钮:仍聚焦输入框', facade.calls, 1)
    check('recording 缺第二个按钮:仍消费按键', press.consumed.count, 1)
    check('recording 缺第二个按钮:不回退点第一个取消', missingStopCancel.clickCount, 0)
  } finally {
    missingStopRestore()
  }
}

console.log('--- V⑬ 终端捕获:在 .xterm 内按 Ctrl+Alt+/ / ⌘⌥/ 仍聚焦并切换,吞掉这一按 ---')
{
  const root = new FakeElement('div')
  const terminal = terminalDom(root)
  const slot = activitySlot(contentRoot(root, 's1'))
  const { trigger } = idleSlot(slot)
  const dom = withWindowDom({ root })
  try {
    const { facade } = voiceHarness()
    const event = fakeKeyEvent({ path: terminal.path, code: 'Slash', ctrlKey: true, altKey: true })
    dom.window.emit(event)
    check('终端内聚焦输入框', facade.calls, 1)
    check('终端内触发麦克风', trigger.clickCount, 1)
    check('终端内按键被吞', [event.prevented, event.stopped], [1, 1])

    // 终端内 recording 时再按一次:点第二颗停止并识别,不点第一颗取消。
    slot.children = []
    const { cancel, stop } = expandedSlot(slot, 'recording')
    const secondEvent = fakeKeyEvent({ path: terminal.path, code: 'Slash', ctrlKey: true, altKey: true })
    dom.window.emit(secondEvent)
    check('终端内第二按聚焦输入框', facade.calls, 2)
    check('终端内第二按点停止并识别', [stop.clickCount, cancel.clickCount], [1, 0])
    check('终端内第二按被吞', [secondEvent.prevented, secondEvent.stopped], [1, 1])
  } finally {
    dom.restore()
  }

  // macOS 口径:同一个窗口里只认 ⌘⌥/,`Ctrl+Alt+/` 原样留给终端。
  const macRoot = new FakeElement('div')
  const macTerminal = terminalDom(macRoot)
  const macSlot = activitySlot(contentRoot(macRoot, 's1'))
  const macTrigger = macSlot.append(new FakeElement('button'))
  const macDom = withWindowDom({ root: macRoot })
  try {
    const { facade } = voiceHarness({ platform: 'macos' })
    const ctrl = fakeKeyEvent({ path: macTerminal.path, code: 'Slash', ctrlKey: true, altKey: true })
    macDom.window.emit(ctrl)
    check('macOS 上 Ctrl+Alt+/ 不聚焦', facade.calls, 0)
    check('macOS 上 Ctrl+Alt+/ 不点按钮', macTrigger.clickCount, 0)
    check('macOS 上 Ctrl+Alt+/ 不吞事件', [ctrl.prevented, ctrl.stopped], [0, 0])
    const meta = fakeKeyEvent({ path: macTerminal.path, code: 'Slash', metaKey: true, altKey: true })
    macDom.window.emit(meta)
    check('macOS 上 ⌘⌥/ 聚焦', facade.calls, 1)
    check('macOS 上 ⌘⌥/ 点按钮', macTrigger.clickCount, 1)
    check('macOS 上 ⌘⌥/ 被吞', [meta.prevented, meta.stopped], [1, 1])
  } finally {
    macDom.restore()
  }

  // 终端内缺槽:仍聚焦并吞键,不点任何按钮。
  const bareRoot = new FakeElement('div')
  const bareTerminal = terminalDom(bareRoot)
  const bareDom = withWindowDom({ root: bareRoot })
  try {
    const { facade } = voiceHarness()
    const event = fakeKeyEvent({ path: bareTerminal.path, code: 'Slash', ctrlKey: true, altKey: true })
    bareDom.window.emit(event)
    check('终端内缺槽仍聚焦', facade.calls, 1)
    check('终端内缺槽仍吞键', [event.prevented, event.stopped], [1, 1])
  } finally {
    bareDom.restore()
  }
}

console.log('--- V⑭ 终端捕获让位:非终端 / 模态 / repeat / 组字 / AltGr / 主视图不唯一 / 缺输入面不吞 ---')
{
  const root = new FakeElement('div')
  const terminal = terminalDom(root)
  const page = root.append(new FakeElement('div'))
  const slot = activitySlot(contentRoot(root, 's1'))
  const trigger = idleSlot(slot).trigger
  const dom = withWindowDom({ root })
  try {
    const { facade } = voiceHarness()
    const cases = [
      ['非终端落点', { path: [page, root] }],
      ['长按重复', { path: terminal.path, repeat: true }],
      ['组字中', { path: terminal.path, isComposing: true }],
      ['AltGr', { path: terminal.path, altGraph: true }],
      ['keyCode 229', { path: terminal.path, keyCode: 229 }],
      ['缺 Alt', { path: terminal.path, altKey: false }],
      ['多按 Shift', { path: terminal.path, shiftKey: true }],
      ['多按 Meta', { path: terminal.path, metaKey: true }],
    ]
    for (const [label, overrides] of cases) {
      const event = fakeKeyEvent({ code: 'Slash', ctrlKey: true, altKey: true, ...overrides })
      dom.window.emit(event)
      check(`${label}:不吞事件`, [event.prevented, event.stopped], [0, 0])
    }
    check('终端捕获被否决时一次也没聚焦', facade.calls, 0)
    check('终端捕获被否决时一次也没点按钮', trigger.clickCount, 0)
  } finally {
    dom.restore()
  }

  // 模态层之上:不动作、不吞。
  const modalRoot = new FakeElement('div')
  const modalTerminal = terminalDom(modalRoot)
  modalRoot.append(new FakeElement('div', { role: 'dialog', 'aria-modal': 'true' }))
  const modalSlot = activitySlot(contentRoot(modalRoot, 's1'))
  const modalTrigger = idleSlot(modalSlot).trigger
  const modalDom = withWindowDom({ root: modalRoot })
  try {
    const { facade } = voiceHarness()
    const event = fakeKeyEvent({ path: modalTerminal.path, code: 'Slash', ctrlKey: true, altKey: true })
    modalDom.window.emit(event)
    check('模态层之上不聚焦', facade.calls, 0)
    check('模态层之上不点按钮', modalTrigger.clickCount, 0)
    check('模态层之上不吞事件', [event.prevented, event.stopped], [0, 0])
  } finally {
    modalDom.restore()
  }

  // 主视图 Session 不唯一(切换中):不动作、不吞。
  const ambiguousRoot = new FakeElement('div')
  const ambiguousTerminal = terminalDom(ambiguousRoot)
  const ambiguousSlot = activitySlot(contentRoot(ambiguousRoot, 's1'))
  const ambiguousTrigger = idleSlot(ambiguousSlot).trigger
  const ambiguousDom = withWindowDom({ root: ambiguousRoot })
  try {
    const { facade } = voiceHarness({ summary: { s1: session('s1'), s2: session('s2') } })
    const event = fakeKeyEvent({ path: ambiguousTerminal.path, code: 'Slash', ctrlKey: true, altKey: true })
    ambiguousDom.window.emit(event)
    check('两个主视图不聚焦', facade.calls, 0)
    check('两个主视图不点按钮', ambiguousTrigger.clickCount, 0)
    check('两个主视图不吞事件', [event.prevented, event.stopped], [0, 0])
  } finally {
    ambiguousDom.restore()
  }

  // 输入面不可达:告警且不吞。
  const brokenRoot = new FakeElement('div')
  const brokenTerminal = terminalDom(brokenRoot)
  const brokenSlot = activitySlot(contentRoot(brokenRoot, 's1'))
  const brokenTrigger = idleSlot(brokenSlot).trigger
  const brokenDom = withWindowDom({ root: brokenRoot })
  try {
    const { facade } = voiceHarness({ conversation: null })
    const event = fakeKeyEvent({ path: brokenTerminal.path, code: 'Slash', ctrlKey: true, altKey: true })
    const warnings = captureWarnings(() => brokenDom.window.emit(event))
    checkTrue('缺 conversation.input 捕获路径告警', warnings.some((line) => line.includes('conversation input registry unavailable')))
    check('缺 conversation.input 不聚焦', facade.calls, 0)
    check('缺 conversation.input 不点按钮', brokenTrigger.clickCount, 0)
    check('缺 conversation.input 不吞事件', [event.prevented, event.stopped], [0, 0])
  } finally {
    brokenDom.restore()
  }
}

console.log('--- V⑮ 卸载:固定行、观察者与终端捕获一起释放 ---')
{
  const root = new FakeElement('div')
  const terminal = terminalDom(root)
  const slot = activitySlot(contentRoot(root, 's1'))
  const { trigger } = idleSlot(slot)
  const dom = withWindowDom({ root })
  try {
    const { ctx, facade, shortcuts } = voiceHarness()
    checkTrue('挂载后固定行在录', shortcuts.fixedCatalog.getSnapshot().some((entry) => entry.id === VOICE_INPUT_ID))
    const before = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
    shortcuts.emit(before.input)
    check('卸载前固定通道聚焦并点按钮', [before.consumed.count, facade.calls, trigger.clickCount], [1, 1, 1])
    const beforeTerminal = fakeKeyEvent({ path: terminal.path, code: 'Slash', ctrlKey: true, altKey: true })
    dom.window.emit(beforeTerminal)
    check('卸载前终端捕获聚焦并点按钮', [beforeTerminal.prevented, beforeTerminal.stopped, facade.calls, trigger.clickCount], [1, 1, 2, 2])

    for (const effect of ctx.effects) {
      if (typeof effect.dispose === 'function') effect.dispose()
    }
    check('卸载后固定行离录', shortcuts.fixedCatalog.getSnapshot().some((entry) => entry.id === VOICE_INPUT_ID), false)
    check('卸载后 window 捕获监听清空', dom.window.listeners.size, 0)

    const after = keydown(VOICE_INPUT_PRESS, shortcutContext({ target: domBody }))
    shortcuts.emit(after.input)
    check('卸载后固定通道不再消费', after.consumed.count, 0)
    const afterTerminal = fakeKeyEvent({ path: terminal.path, code: 'Slash', ctrlKey: true, altKey: true })
    dom.window.emit(afterTerminal)
    check('卸载后终端事件不再被吞', [afterTerminal.prevented, afterTerminal.stopped], [0, 0])
    check('卸载后不再聚焦或点按钮', [facade.calls, trigger.clickCount], [2, 2])
  } finally {
    dom.restore()
  }
}

console.log('--- V⑯ 失败模式:缺 observeFixedInput 即告警、不挂固定行 ---')
{
  const bareShortcuts = { ...fakeShortcuts(), observeFixedInput: undefined }
  const bare = new FakeCtx({
    shortcuts: bareShortcuts,
    sidebarRight: fakeSidebar(),
    sessions: fakeSessions({ summary: { s1: session('s1') } }),
    uiSession: fakeUiSession(),
  })
  const warnings = captureWarnings(() => applyPlugin(bare))
  checkTrue('缺 observeFixedInput 时语音输入桥告警', warnings.some((line) => line.includes('voice-input key not installed')))
  check('缺 observeFixedInput 时没有登记语音输入固定行', bareShortcuts.fixedCatalog.getSnapshot().some((entry) => entry.id === VOICE_INPUT_ID), false)
  check('缺 observeFixedInput 时没有遗留效果', bare.effects.map((effect) => effect.label), [])
}

finish()
