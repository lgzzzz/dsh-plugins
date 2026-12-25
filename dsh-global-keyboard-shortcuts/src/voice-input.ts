/**
 * `⌘⌥/`(macOS) / `Ctrl+Alt+/`(Windows、Linux)先聚焦主视图输入框，再切换上游语音输入。
 *
 * 固定行 `dsh-keyboard-bridge.voice-input`(group `input`)声明逻辑组合 `primary+alt+Slash`，
 * 注册表按平台展开成 `meta+alt` / `control+alt`，键帽同平台格式化。固定行的存在即占用；
 * 按键能否动作由 `fixedRowOwns` 判断。准入与聚焦输入框键同口径：模态层、长按、组字中、
 * 已被消费的按键不动作、不消费；终端内的落点由 window 捕获阶段接管(同 `focus-composer`)。
 *
 * 目标分两步，均走真实上游 UI：
 *
 *   1. 经 `resolveComposerTarget(sessions)` 解析主视图 Session 与它的 `SessionInput`，先
 *      `focus()` 把键盘交回 composer；
 *   2. 只在主视图会话的 `[data-conversation-content][data-conversation-variant="main"]
 *      [data-conversation-session="<id>"]` 下找 `[data-slot="conversation.input.activity"]`：
 *      - 没有展开行：点槽内第一个按钮(麦克风触发 / setup)；
 *      - 展开行 `data-voice-activity="recording"`：点录音栏第二个按钮(停止并识别，上游
 *        `finish()` 停止录音并开始转写，成功后插入草稿并回到空闲)，绝不点第一个取消按钮；
 *      - 展开行取值为 `requesting` / `transcribing` / `feedback` 或未知值：不点任何按钮(no-op，
 *        仍已聚焦输入框并消费按键)；
 *      - recording 但找不到第二个按钮：不点、不回退第一个按钮；槽或按钮缺席时只聚焦输入框。
 *
 * 不调用语音服务的任何方法，也不复制录音 / 转写业务逻辑；点击的是上游插件渲染的按钮。
 *
 * 机制与依赖见 docs/dsh-global-keyboard-shortcuts/03-fixed-input-and-pane-keys.md，
 * 契约与边界见 docs/dsh-global-keyboard-shortcuts/06-boundaries-and-contracts.md。
 */
import { captureContext, captureGesture, composedElement, terminalTarget } from './capture.ts'
import { bindingKeycaps, fixedRowOwns } from './binding.ts'
import {
  focusComposerEligible,
  focusComposerTerminalEligible,
  resolveComposerTarget,
} from './focus-composer.ts'
import { isKeydown, name, warn, type KeydownInput, type SessionId } from './runtime.ts'
import type { ComposerTarget } from './focus-composer.ts'
import type {
  ShortcutContext,
  ShortcutFixedCommand,
  ShortcutGesture,
  Shortcuts,
} from '@deepseek-ai/dsh-client-shortcuts/client'
import type {ShortcutCommandId, ShortcutPlatform} from '@deepseek-ai/dsh-client-shortcuts/protocol'
import type {ISessions} from '@deepseek-ai/dsh-api-session-controller/client'
import type {Context} from '@deepseek-ai/cordis'

/** 本桥挂载的固定行 id。 */
export const VOICE_INPUT_ID: ShortcutCommandId = 'dsh-keyboard-bridge.voice-input' as ShortcutCommandId

/** 固定行占用的逻辑物理组合：`primary+alt+/`（macOS 上即 `⌘⌥/`，Windows/Linux 上即 `Ctrl+Alt+/`）。 */
export const VOICE_INPUT_BINDING: ShortcutFixedCommand['bindings'][number] = {
  code: 'Slash',
  modifiers: ['primary', 'alt'],
}

/** 主视图（区别于 embedded / 右栏）会话内容根的选择器；session 属性在运行时另比对。 */
export const MAIN_CONVERSATION_SELECTOR = '[data-conversation-content][data-conversation-variant="main"]'

/** 输入区活动槽位的选择器（渲染器给每个槽位渲染的 `data-slot` 包装）。 */
export const VOICE_INPUT_SLOT_SELECTOR = '[data-slot="conversation.input.activity"]'

/** 语音输入展开后录音栏的标记（取消按钮在前，recording 时停止并识别按钮紧随其后）。 */
export const VOICE_ACTIVITY_SELECTOR = '[data-voice-activity]'

/** 录音中阶段的 `data-voice-activity` 取值：只有这一阶段的第二颗按钮才是停止并识别。 */
export const VOICE_RECORDING_PHASE = 'recording'

/** 槽内按钮；空闲取第一个（麦克风触发 / setup），recording 取第二个（停止并识别）。 */
export const VOICE_BUTTON_SELECTOR = 'button'

/** 固定行声明：占用按键并声明动作名称与分组；键帽按平台格式化。 */
export function voiceInputCommand(platform: ShortcutPlatform): ShortcutFixedCommand {
  return {
    id: VOICE_INPUT_ID,
    label: () => '语音输入',
    keys: bindingKeycaps(VOICE_INPUT_BINDING, platform, '/'),
    bindings: [VOICE_INPUT_BINDING],
    group: 'input',
  }
}

/** 无焦点准入：与聚焦输入框键同一份判定（模态 / 长按 / 组字 / 已消费 / 终端冒泡让位）。 */
export function voiceInputEligible(gesture: ShortcutGesture, context: ShortcutContext): boolean {
  return focusComposerEligible(gesture, context)
}

/** 捕获路径准入：终端目标放行、不读 `defaultPrevented`，其余与冒泡同一份判定。 */
export function voiceInputTerminalEligible(gesture: ShortcutGesture, context: ShortcutContext): boolean {
  return focusComposerTerminalEligible(gesture, context)
}

/**
 * 一次按键要切换语音输入的目标；固定行仍占用这一按且主视图输入面可达才返回。
 *
 * 两条投递路径（固定输入观察者与终端前的捕获拦截）共用本判定；准入由调用处判。
 */
export function voiceInputTarget(
  shortcuts: Shortcuts,
  sessions: ISessions,
  gesture: ShortcutGesture,
): ComposerTarget | undefined {
  if (!fixedRowOwns(shortcuts.fixedCatalog.getSnapshot(), VOICE_INPUT_ID, gesture)) return undefined
  return resolveComposerTarget(sessions)
}

/** 一次切换语音输入要点的上游按钮：开始（触发 / setup）或停止并识别（停止录音、开始转写）。 */
export interface VoiceTogglePlan {
  readonly action: 'start' | 'stop'
  readonly button: HTMLButtonElement
}

/**
 * 主视图该会话的内容根；没有文档、没有主视图内容或会话不匹配时返回 null。
 *
 * 只匹配 `data-conversation-variant="main"` 的根并核对 `data-conversation-session`，
 * 因此 embedded 会话、右栏内容与其它会话的槽位都不会被选中。
 */
export function mainConversationContent(sessionId: SessionId): Element | null {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return null
  for (const content of document.querySelectorAll(MAIN_CONVERSATION_SELECTOR)) {
    if (content.getAttribute('data-conversation-session') === sessionId) return content
  }
  return null
}

/**
 * 决定这一按点哪个上游按钮：
 *
 *   - 槽内没有展开行：点槽内第一个按钮（麦克风触发 / setup），返回 `action: 'start'`；
 *   - 展开行取值为 `recording`（`data-voice-activity="recording"`）：点录音栏第二个按钮（停止并识别，上游
 *     `finish()` 停止录音并开始转写），返回 `action: 'stop'`，绝不点第一个取消按钮；
 *   - 展开行取值为 `requesting` / `transcribing` / `feedback` 或未知值：不点任何按钮，返回 undefined；
 *   - recording 只有一颗按钮（缺第二个）时不回退点第一个，同样返回 undefined；
 *   - 缺少主视图内容 / 槽 / 按钮时返回 undefined（调用方仍已聚焦输入框并消费按键）。
 */
export function planVoiceInputToggle(sessionId: SessionId): VoiceTogglePlan | undefined {
  const content = mainConversationContent(sessionId)
  if (content === null) return undefined
  const slot = content.querySelector(VOICE_INPUT_SLOT_SELECTOR)
  if (slot === null) return undefined
  const activity = slot.querySelector(VOICE_ACTIVITY_SELECTOR)
  if (activity === null) {
    const button = slot.querySelector(VOICE_BUTTON_SELECTOR)
    return button === null ? undefined : { action: 'start', button }
  }
  if (activity.getAttribute('data-voice-activity') !== VOICE_RECORDING_PHASE) return undefined
  const buttons = activity.querySelectorAll(VOICE_BUTTON_SELECTOR)
  const stop = buttons.length >= 2 ? buttons[1] : undefined
  return stop === undefined ? undefined : { action: 'stop', button: stop }
}

/** 执行切换：按 DOM 计划点上游按钮；没有可点的按钮（含非 recording 展开态）时返回 false（不抛错）。 */
export function toggleVoiceInput(sessionId: SessionId): boolean {
  const plan = planVoiceInputToggle(sessionId)
  if (plan === undefined) return false
  plan.button.click()
  return true
}

/** 注册语音输入按键：挂载固定行、监听固定按键输入，并另装终端捕获监听。 */
export function installVoiceInputBridge(ctx: Context): void {
  ctx.inject(['shortcuts', 'sessions'], (scope) => {
    const shortcuts: Shortcuts = scope.shortcuts
    const sessions: ISessions = scope.sessions
    if (typeof shortcuts.observeFixedInput !== 'function') {
      warn('shortcuts service exposes no observeFixedInput; voice-input key not installed')
      return
    }
    // 固定行要先挂载，观察者才读得到；两者同属一个 scope，按同样顺序销毁。
    scope.effect(() => shortcuts.registerFixed(voiceInputCommand(shortcuts.platform)), `${name}: voice input fixed row`)
    scope.effect(() => shortcuts.observeFixedInput((input) => {
      if (!isKeydown(input)) return
      handleVoiceInput(shortcuts, sessions, input)
    }), `${name}: voice input key`)
    // 终端那一半：捕获监听早于终端自己的 textarea 处理器，复用同一份判定。
    scope.effect(() => {
      if (typeof window === 'undefined') return () => {}
      const onKeydown = (event: KeyboardEvent): void => {
        if (event.type !== 'keydown') return
        const element = composedElement(event)
        if (!terminalTarget(element)) return
        const gesture = captureGesture(event)
        if (!voiceInputTerminalEligible(gesture, captureContext(element))) return
        const target = voiceInputTarget(shortcuts, sessions, gesture)
        if (target === undefined) return
        // 在终端自身处理器之前拦截：事件到此为止，xterm 既收不到该按键，也不会把它
        // 当成终端输入送进 shell。
        event.preventDefault()
        event.stopPropagation()
        focusAndToggle(target)
      }
      window.addEventListener('keydown', onKeydown, true)
      return () => window.removeEventListener('keydown', onKeydown, true)
    }, `${name}: voice input terminal capture`)
  })
}

/**
 * 处理固定通道投递的一次 keydown；只有解析出输入面 facade 时才消费按键。
 */
function handleVoiceInput(shortcuts: Shortcuts, sessions: ISessions, input: KeydownInput): void {
  if (!voiceInputEligible(input.gesture, input.context)) return
  const target = voiceInputTarget(shortcuts, sessions, input.gesture)
  if (target === undefined) return
  // 先消费再动作：该按键归本桥，不再进输入控件，也不触发冲突的内置命令。
  input.consume()
  focusAndToggle(target)
}

/**
 * 先聚焦输入框，再切换上游语音输入：空闲触发，recording 停止并识别，其余展开阶段不点按钮；
 * DOM 槽或按钮缺失时聚焦已完成、切换静默跳过。
 */
function focusAndToggle(target: ComposerTarget): void {
  target.facade.focus()
  toggleVoiceInput(target.sessionId)
}
