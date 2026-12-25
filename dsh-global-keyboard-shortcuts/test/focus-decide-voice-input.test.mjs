/**
 * 语音输入纯决策：固定行声明（`primary+alt+/`，macOS 落成 `⌘⌥/`、Windows/Linux 落成
 * `Ctrl+Alt+/`）、平台键帽与归属、与聚焦输入框同口径的准入，以及主视图会话内
 * `conversation.input.activity` 槽的 start / stop DOM 计划、非 recording 展开阶段 no-op 与作用域隔离。
 */
import { fixedRowOwns } from '../src/binding.ts'
import {
  VOICE_INPUT_BINDING,
  VOICE_INPUT_ID,
  mainConversationContent,
  planVoiceInputToggle,
  toggleVoiceInput,
  voiceInputCommand,
  voiceInputEligible,
  voiceInputTerminalEligible,
} from '../src/voice-input.ts'
import {
  check,
  checkTrue,
  FakeElement,
  fakeDocument,
  finish,
  gesture,
  shortcutContext,
  VOICE_INPUT_FIXED_ROWS,
  VOICE_INPUT_MAC_FIXED_ROWS,
  VOICE_INPUT_MAC_PRESS,
  VOICE_INPUT_PRESS,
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

/** 槽内空闲态的麦克风触发按钮（后面再挂一个 setup 对话框按钮验证取第一个）。 */
function idleSlot(slot) {
  const trigger = slot.append(new FakeElement('button'))
  const setup = slot.append(new FakeElement('div', { 'data-setup-dialog': '' }))
  const setupButton = setup.append(new FakeElement('button'))
  return { trigger, setupButton }
}

/** 槽内展开态的录音栏：第一个按钮是取消 / 放弃，第二个按钮是停止并识别。 */
function expandedSlot(slot, phase = 'recording') {
  const row = slot.append(new FakeElement('div', { 'data-voice-activity': phase }))
  const cancel = row.append(new FakeElement('button'))
  row.append(new FakeElement('span'))
  const stop = row.append(new FakeElement('button'))
  return { row, cancel, stop }
}

console.log('--- V① 固定行本身:声明 primary+alt+/,键帽按平台落成,归 input 组 ---')
{
  const macos = voiceInputCommand('macos')
  const windows = voiceInputCommand('windows')
  const linux = voiceInputCommand('linux')
  check('固定行 id', macos.id, VOICE_INPUT_ID)
  check('固定行组合', macos.bindings[0], VOICE_INPUT_BINDING)
  check('macOS 显示键', macos.keys, ['⌘', '⌥', '/'])
  check('Windows 显示键', windows.keys, ['Ctrl', 'Alt', '/'])
  check('Linux 显示键', linux.keys, ['Ctrl', 'Alt', '/'])
  check('macOS 固定行名称', macos.label(), '语音输入')
  check('Windows 固定行名称', windows.label(), '语音输入')
  check('固定行分组', macos.group, 'input')
}

console.log('--- V② 固定行归属:各平台只认自己那一组物理键 ---')
{
  checkTrue('Windows:Ctrl+Alt+/ 命中', fixedRowOwns(VOICE_INPUT_FIXED_ROWS, VOICE_INPUT_ID, VOICE_INPUT_PRESS))
  checkTrue('macOS:⌘⌥/ 命中', fixedRowOwns(VOICE_INPUT_MAC_FIXED_ROWS, VOICE_INPUT_ID, VOICE_INPUT_MAC_PRESS))
  check('macOS:Ctrl+Alt+/ 不命中(那是 Windows 的键)', fixedRowOwns(VOICE_INPUT_MAC_FIXED_ROWS, VOICE_INPUT_ID, VOICE_INPUT_PRESS), false)
  check('Windows:⌘⌥/ 不命中(那是 macOS 的键)', fixedRowOwns(VOICE_INPUT_FIXED_ROWS, VOICE_INPUT_ID, VOICE_INPUT_MAC_PRESS), false)
  check('裸 / 不命中', fixedRowOwns(VOICE_INPUT_FIXED_ROWS, VOICE_INPUT_ID, gesture('Slash')), false)
  check('Ctrl+/ 不命中', fixedRowOwns(VOICE_INPUT_FIXED_ROWS, VOICE_INPUT_ID, gesture('Slash', { control: true })), false)
  check('Alt+/ 不命中', fixedRowOwns(VOICE_INPUT_FIXED_ROWS, VOICE_INPUT_ID, gesture('Slash', { alt: true })), false)
  check('Ctrl+Alt+Shift+/ 不命中', fixedRowOwns(VOICE_INPUT_FIXED_ROWS, VOICE_INPUT_ID, gesture('Slash', { control: true, alt: true, shift: true })), false)
  check('⌘⌥⇧/ 不命中', fixedRowOwns(VOICE_INPUT_MAC_FIXED_ROWS, VOICE_INPUT_ID, gesture('Slash', { meta: true, alt: true, shift: true })), false)
  check('别的键不命中', fixedRowOwns(VOICE_INPUT_FIXED_ROWS, VOICE_INPUT_ID, gesture('KeyU', { control: true, alt: true })), false)
  check('行未挂载不命中', fixedRowOwns([], VOICE_INPUT_ID, VOICE_INPUT_PRESS), false)
}

console.log('--- V③ 准入与聚焦输入框同口径:page/editable 准入,模态 / 终端 / repeat / 组字 / 已消费否决 ---')
{
  checkTrue('page 上准入', voiceInputEligible(VOICE_INPUT_PRESS, shortcutContext()))
  checkTrue('文本控件内也准入(先聚焦输入框再切语音)', voiceInputEligible(VOICE_INPUT_PRESS, shortcutContext({ region: 'editable' })))
  check('模态层之上否决', voiceInputEligible(VOICE_INPUT_PRESS, shortcutContext({ modal: 'settings' })), false)
  check('终端内冒泡否决', voiceInputEligible(VOICE_INPUT_PRESS, shortcutContext({ region: 'terminal' })), false)
  check('repeat 否决', voiceInputEligible(gesture('Slash', { control: true, alt: true, repeat: true }), shortcutContext()), false)
  check('组字中否决', voiceInputEligible(gesture('Slash', { control: true, alt: true, composing: true }), shortcutContext()), false)
  check('已被消费否决', voiceInputEligible(gesture('Slash', { control: true, alt: true, defaultPrevented: true }), shortcutContext()), false)
  check('捕获准入:终端目标放行', voiceInputTerminalEligible(VOICE_INPUT_PRESS, shortcutContext({ region: 'terminal' })), true)
  check('捕获准入:模态否决', voiceInputTerminalEligible(VOICE_INPUT_PRESS, shortcutContext({ modal: 'settings' })), false)
  check('捕获准入:repeat 否决', voiceInputTerminalEligible(gesture('Slash', { control: true, alt: true, repeat: true }), shortcutContext()), false)
  check('捕获准入:组字中否决', voiceInputTerminalEligible(gesture('Slash', { control: true, alt: true, composing: true }), shortcutContext()), false)
  // 准入只负责"能不能出手",具体键归固定行管。
  check('别的键同样准入(是否动作由固定行决定)', voiceInputEligible(gesture('Enter'), shortcutContext()), true)
}

console.log('--- V④ DOM 计划:空闲点第一个按钮(触发/setup),recording 点第二个按钮(停止并识别),其余展开阶段无计划 ---')
{
  // 没有 document 时不抛、不点任何东西。
  check('无文档时没有计划', planVoiceInputToggle('s1'), undefined)
  check('无文档时切换返回 false', toggleVoiceInput('s1'), false)

  const root = new FakeElement('div')
  const main = contentRoot(root, 's1')
  const slot = activitySlot(main)
  const trigger = slot.append(new FakeElement('button'))
  // 展开态用另一份内容根,与空闲态分开验证。
  const expandedMain = contentRoot(root, 's2')
  const expandedSlotRoot = activitySlot(expandedMain)
  const { cancel, stop } = expandedSlot(expandedSlotRoot, 'recording')

  const restore = withDocument(root)
  try {
    checkTrue('定位主视图会话内容根', mainConversationContent('s1') === main)
    check('不匹配的会话返回 null', mainConversationContent('s3'), null)

    const idlePlan = planVoiceInputToggle('s1')
    check('空闲态计划为 start', idlePlan?.action, 'start')
    checkTrue('空闲态指向槽内第一个按钮(触发)', idlePlan?.button === trigger)
    checkTrue('切换空闲态成功', toggleVoiceInput('s1') === true)
    check('触发了麦克风按钮', trigger.clickCount, 1)
    check('没有点展开态的按钮', [cancel.clickCount, stop.clickCount], [0, 0])

    const stopPlan = planVoiceInputToggle('s2')
    check('recording 计划为 stop', stopPlan?.action, 'stop')
    checkTrue('recording 指向录音栏第二个按钮(停止并识别)', stopPlan?.button === stop)
    checkTrue('切换 recording 成功', toggleVoiceInput('s2') === true)
    check('点了停止并识别按钮', stop.clickCount, 1)
    check('绝不点第一个取消按钮', cancel.clickCount, 0)
  } finally {
    restore()
  }

  // 只有 recording 点第二颗;其余展开阶段(含未知值)不点任何按钮。
  for (const phase of ['requesting', 'recording', 'transcribing', 'feedback', 'unknown-phase']) {
    const phaseRoot = new FakeElement('div')
    const phaseMain = contentRoot(phaseRoot, 's1')
    const phaseSlot = activitySlot(phaseMain)
    const { cancel, stop } = expandedSlot(phaseSlot, phase)
    const extra = phaseSlot.querySelector('[data-voice-activity]').append(new FakeElement('button'))
    const phaseRestore = withDocument(phaseRoot)
    try {
      const plan = planVoiceInputToggle('s1')
      if (phase === 'recording') {
        check(`${phase}:计划为 stop`, plan?.action, 'stop')
        checkTrue(`${phase}:指向录音栏第二个按钮`, plan?.button === stop)
        checkTrue(`${phase}:切换成功`, toggleVoiceInput('s1') === true)
        check(`${phase}:只点停止并识别`, [cancel.clickCount, stop.clickCount, extra.clickCount], [0, 1, 0])
      } else {
        check(`${phase}:没有计划`, plan, undefined)
        check(`${phase}:切换返回 false`, toggleVoiceInput('s1'), false)
        check(`${phase}:不点任何按钮`, [cancel.clickCount, stop.clickCount, extra.clickCount], [0, 0, 0])
      }
    } finally {
      phaseRestore()
    }
  }
}

console.log('--- V⑤ 作用域隔离:右栏 / embedded / 其它会话不误点 ---')
{
  const root = new FakeElement('div')
  // 右栏里的同名活动槽。
  const sidebar = root.append(new FakeElement('div', { 'data-sidebar-right-session': 's1' }))
  const sidebarSlot = activitySlot(sidebar)
  const sidebarTrigger = sidebarSlot.append(new FakeElement('button'))
  // embedded 会话内容(同一会话 id),同属 conversation.content 但 variant 不是 main。
  const embedded = contentRoot(root, 's1', 'embedded')
  const embeddedSlot = activitySlot(embedded)
  const embeddedTrigger = embeddedSlot.append(new FakeElement('button'))
  // 主视图 s1 与另一个会话的主视图 s2。
  const main = contentRoot(root, 's1')
  const mainSlot = activitySlot(main)
  const { trigger: mainTrigger } = idleSlot(mainSlot)
  const otherMain = contentRoot(root, 's2')
  const otherSlot = activitySlot(otherMain)
  const otherTrigger = otherSlot.append(new FakeElement('button'))

  const restore = withDocument(root)
  try {
    const plan = planVoiceInputToggle('s1')
    check('主视图 s1 计划为 start', plan?.action, 'start')
    checkTrue('只指向主视图 s1 的槽', plan?.button === mainTrigger)
    toggleVoiceInput('s1')
    check('只点主视图按钮', [mainTrigger.clickCount, embeddedTrigger.clickCount, sidebarTrigger.clickCount, otherTrigger.clickCount], [1, 0, 0, 0])
    checkTrue('主视图 s2 也各自隔离', planVoiceInputToggle('s2')?.button === otherTrigger)
  } finally {
    restore()
  }

  // 只有 embedded / 右栏 / 其它会话、没有主视图 s1 内容根时:没有计划、不误点。
  const onlyOthersRoot = new FakeElement('div')
  const onlySidebar = onlyOthersRoot.append(new FakeElement('div', { 'data-sidebar-right-session': 's1' }))
  const onlySidebarSlot = activitySlot(onlySidebar)
  const onlySidebarTrigger = onlySidebarSlot.append(new FakeElement('button'))
  const onlyEmbedded = contentRoot(onlyOthersRoot, 's1', 'embedded')
  const onlyEmbeddedSlot = activitySlot(onlyEmbedded)
  const onlyEmbeddedTrigger = onlyEmbeddedSlot.append(new FakeElement('button'))
  const onlyOther = contentRoot(onlyOthersRoot, 's2')
  const onlyOtherSlot = activitySlot(onlyOther)
  const onlyOtherTrigger = onlyOtherSlot.append(new FakeElement('button'))
  const otherRestore = withDocument(onlyOthersRoot)
  try {
    check('没有主视图 s1 内容根时没有计划', planVoiceInputToggle('s1'), undefined)
    check('没有主视图 s1 内容根时切换返回 false', toggleVoiceInput('s1'), false)
    check('三个作用域外按钮都没被点', [onlySidebarTrigger.clickCount, onlyEmbeddedTrigger.clickCount, onlyOtherTrigger.clickCount], [0, 0, 0])
  } finally {
    otherRestore()
  }
}

console.log('--- V⑥ 缺槽 / 缺按钮降级:返回 undefined、toggle 返回 false,不抛错 ---')
{
  const scenarios = [
    ['空文档', (root) => root],
    ['主视图无槽', (root) => contentRoot(root, 's1')],
    ['槽内无按钮', (root) => {
      const slot = activitySlot(contentRoot(root, 's1'))
      slot.append(new FakeElement('span'))
      return root
    }],
    ['展开行无按钮(不回退去点槽内其它按钮)', (root) => {
      const slot = activitySlot(contentRoot(root, 's1'))
      slot.append(new FakeElement('div', { 'data-voice-activity': 'recording' }))
      slot.append(new FakeElement('button'))
      return root
    }],
    ['recording 缺第二个按钮(不回退点第一个取消)', (root) => {
      const slot = activitySlot(contentRoot(root, 's1'))
      const row = slot.append(new FakeElement('div', { 'data-voice-activity': 'recording' }))
      row.append(new FakeElement('button'))
      return root
    }],
  ]
  for (const [label, build] of scenarios) {
    const root = build(new FakeElement('div'))
    const restore = withDocument(root)
    try {
      check(`${label}:没有计划`, planVoiceInputToggle('s1'), undefined)
      check(`${label}:切换返回 false`, toggleVoiceInput('s1'), false)
    } finally {
      restore()
    }
  }
}

finish()
