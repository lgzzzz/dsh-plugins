/**
 * 合并产物装配：单一 `lib/client.js` 同时提供 TTFT 遮蔽、上下文 Token 控件与设置行锁。
 *
 * 装配后按账本遮蔽 `conversation.composer.dock#activity` 并注册上下文条目（order 10）与样式；
 * 包装层把按钮第一段追加成「N 轮 N 步 · 2.3秒」（无样本 / 投影缺席时不追加、不显示 `0秒`）；
 * 上下文条目渲染 `300K/500K` 读数；设置页 `performance-usage` 行被禁用；
 * 源项消失时撤回遮蔽，卸载时摘掉订阅、注册、样式与锁 UI。
 *
 * 运行：`node test/artifact-client.test.mjs`（或 pnpm test 跑全部）。
 */
import {
  FakeSlots,
  STATS_ID,
  STATS_SLOT,
  check,
  checkFalse,
  checkIncludes,
  checkTrue,
  finish,
  loadClientArtifact,
  platformRequire,
  pluginRoot,
} from './helpers.mjs'
import { FakeDocument, FakeElement, FakeObserver } from './dom-helpers.mjs'
import { LOCK_ATTRIBUTE } from '../src/settings-lock-ui.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const React = platformRequire('react')
const { renderToStaticMarkup } = platformRequire('react-dom/server')

console.log('--- A 产物注册与导出 ---')
const registration = loadClientArtifact()
check('模块 id', registration.id, 'dsh-performance-context-usage')
const plugin = registration.factory((specifier) => platformRequire(specifier))
check('导出 name', plugin.name, 'dsh-performance-context-usage')
check('导出 inject', plugin.inject, ['slots'])
checkTrue('apply 是函数', typeof plugin.apply === 'function')
check('没有 slots 时 apply 安全返回', plugin.apply({ get: () => undefined }), undefined)

{
  const rawSource = readFileSync(join(pluginRoot, 'lib', 'client.js'), 'utf8')
  checkFalse('不写原文备份', rawSource.includes('.dsh-context-meter-tokens.orig'))
  checkFalse('不含旧宿主补丁函数', rawSource.includes('installContextMeterPatch'))
  checkFalse('不调用 clientPath', rawSource.includes('clientPath'))
}

console.log('--- B 合并装配：遮蔽 activity + 上下文条目 + 设置行锁 ---')
const DICT = {
  'stats.counts': (params) => `${params.turns} 轮 ${params.steps} 步`,
  'message.tokensPerSecond': (params) => `${params.tps} tok/s`,
  'stats.dialog.title': '会话统计',
  'duration.compactSeconds': (params) => `${params.seconds}秒`,
  'duration.compactMinutes': (params) => `${params.minutes}分${params.seconds}秒`,
  'context.aria': (params) => `上下文已用 ${params.percent}`,
  'context.used': '上下文已用',
  'context.system': '系统提示词',
  'context.tools': '工具定义',
  'context.messages': '对话消息',
  'number.thousand': (params) => `${params.value}K`,
  'number.million': (params) => `${params.value}M`,
}

function fakeT(key, params = {}) {
  const entry = DICT[key]
  if (entry === undefined) return key
  return typeof entry === 'function' ? entry(params) : entry
}

/** 上游 ActivityPill 的替身：把三段译文渲染出来，方便断言只有第一段被改写。 */
function StubActivity(props) {
  const t = props.t
  return React.createElement(
    'span',
    { 'data-stub': '' },
    t('stats.counts', { turns: 12, steps: 34 }),
    '|',
    t('message.tokensPerSecond', { tps: '45.0' }),
    '|',
    t('stats.dialog.title'),
  )
}

const injectFace = () => ({ hooks: { performanceUsage: () => 'detailed' } })
const source = {
  component: StubActivity,
  options: { id: STATS_ID, order: 0 },
  locale: 'chat',
  inject: injectFace,
}

/** 设置页：display 槽里同时有 transcript-view（3 按钮）与 performance-usage（1 按钮）。 */
function makeSettingsDoc() {
  const root = new FakeElement('html')
  const doc = new FakeDocument({ root, withObserver: true })
  const slot = root.append(new FakeElement('div', { 'data-slot': 'settings.general.group.display.item' }))
  const transcript = slot.append(new FakeElement('div', {
    'data-plugin': '@deepseek-ai/dsh-client-ui-chat',
    'data-slot-item': '',
  }))
  for (let i = 0; i < 3; i += 1) {
    transcript.append(new FakeElement('button', { type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false' }))
  }
  const performance = slot.append(new FakeElement('div', {
    'data-plugin': '@deepseek-ai/dsh-client-ui-chat',
    'data-slot-item': '',
  }))
  const performanceButton = performance.append(new FakeElement('button', {
    type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
  }))
  const permission = slot.append(new FakeElement('div', {
    'data-plugin': '@deepseek-ai/dsh-client-ui-permission-presets',
    'data-slot-item': '',
  }))
  const permissionButton = permission.append(new FakeElement('button', {
    type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': 'false',
  }))
  return { doc, performanceButton, transcript, permissionButton }
}

const { doc, performanceButton, transcript, permissionButton } = makeSettingsDoc()
const slots = new FakeSlots()
slots.setEntries(STATS_SLOT, [source])
const effects = []
const ctx = {
  get: (name) => (name === 'slots' ? slots : undefined),
  effect(callback) {
    const disposeEffect = callback()
    if (typeof disposeEffect === 'function') effects.push(disposeEffect)
    return disposeEffect
  },
}

const previousDocument = globalThis.document
globalThis.document = doc
let disposeSlots
plugin.apply(ctx)

check('两个注入都等 dock 槽', slots.injections.map((item) => item.key), [STATS_SLOT, STATS_SLOT])
check('设置锁 UI 已挂上 ctx.effect', effects.length, 1)
check('apply 时不注册（等槽声明）', slots.registrations.length, 0)

disposeSlots = slots.declare()
check('槽声明后注册遮蔽项与上下文条目', slots.registrations.length, 2)

const shadowReg = slots.registrations.find((item) => item.options.id === STATS_ID)
check('遮蔽项 id', shadowReg?.options.id, 'activity')
check('遮蔽项保持 order', shadowReg?.options.order, 0)
check('遮蔽项 priority 取源项减一', shadowReg?.options.priority, -1)
check('遮蔽项保持 locale', shadowReg?.options.locale, 'chat')
checkTrue('遮蔽项 inject 透传', shadowReg?.options.inject === injectFace)
checkFalse('源组件被包装', shadowReg?.component === StubActivity)

const meterReg = slots.registrations.find((item) => item.options.id === 'dsh-context-meter-tokens')
check('上下文条目 id', meterReg?.options.id, 'dsh-context-meter-tokens')
check('上下文条目 order 10', meterReg?.options.order, 10)
check('上下文条目复用 conversation 字典', meterReg?.options.locale, 'conversation')
check('上下文条目在 dock 槽', meterReg?.options.name, STATS_SLOT)
checkTrue('上下文条目组件是函数', typeof meterReg?.component === 'function')

check('安装两条插件样式（上下文 CSS + 设置锁 CSS）', doc.head.nodes.length, 2)
check('两条样式都标插件名', doc.head.nodes.map((node) => node.dataset?.plugin), ['dsh-performance-context-usage', 'dsh-performance-context-usage'])
checkTrue('上下文样式含隐藏上游规则',
  doc.head.nodes.some((node) => node.textContent.includes('[data-composer-dock]:has([data-dsh-context-meter-tokens])')))
checkTrue('隐藏规则排除自身',
  doc.head.nodes.some((node) => node.textContent.includes(':not([data-dsh-context-meter-tokens])')))
checkTrue('上下文样式含插件前缀类名',
  doc.head.nodes.some((node) => node.textContent.includes('dsh-context-meter-tokens__root')))
checkTrue('设置锁样式锚定标记',
  doc.head.nodes.some((node) => node.textContent.includes(`[${LOCK_ATTRIBUTE}]`)))

check('performance-usage 按钮被禁用并标记', [performanceButton.disabled, performanceButton.hasAttribute('disabled'), performanceButton.hasAttribute(LOCK_ATTRIBUTE)], [true, true, true])
check('transcript-view 三按钮不被误锁', transcript.children.some((button) => button.disabled === true), false)
check('permission 单按钮行不被误锁', permissionButton.disabled !== true, true)

const Wrapped = shadowReg.component
const render = (props) => renderToStaticMarkup(React.createElement(Wrapped, props))

const detailedProps = {
  t: fakeT,
  useProjection: () => ({
    turns: 12,
    steps: 34,
    llmMs: 0,
    toolMs: 0,
    ttftMs: 6900,
    ttftSteps: 3,
    decodeMs: 1000,
    decodeTokens: 45,
  }),
}

console.log('--- C 按钮读数（TTFT） ---')
{
  const html = render(detailedProps)
  checkIncludes('第一段追加纯时长', html, '12 轮 34 步 · 2.3秒')
  checkFalse('不出现「首 token」标签', html.includes('首 token'))
  checkIncludes('输出速度原样', html, '45.0 tok/s')
  checkIncludes('其它译文原样', html, '会话统计')
}

console.log('--- D 无样本与投影缺席 ---')
{
  const html = render({ ...detailedProps, useProjection: () => ({ ttftMs: 0, ttftSteps: 0 }) })
  checkIncludes('无样本时保持原读数', html, '12 轮 34 步|')
  checkFalse('无样本时不含已有样本的时长', html.includes('2.3秒'))
  checkFalse('无样本时不显示 0秒', html.includes('0秒'))

  const absent = render({ ...detailedProps, useProjection: () => undefined })
  checkIncludes('投影缺席时保持原读数', absent, '12 轮 34 步|')
  checkFalse('投影缺席时不追加时长', absent.includes('2.3秒'))
  checkFalse('投影缺席时不显示 0秒', absent.includes('0秒'))

  const withoutSeat = render({ t: fakeT })
  checkIncludes('useProjection 座位缺席时保持原读数', withoutSeat, '12 轮 34 步|')
  checkFalse('useProjection 座位缺席时不追加时长', withoutSeat.includes('2.3秒'))
}

console.log('--- E 上下文 Token 控件渲染（同一产物） ---')
{
  const Portal = ({ children }) => React.createElement('div', { 'data-portal': '' }, children)
  const html = renderToStaticMarkup(React.createElement(meterReg.component, {
    t: fakeT,
    useProjection: (key) => {
      if (key === 'contextPressure') return { projectedTokens: 300_000, contextWindow: 500_000 }
      if (key === 'contextBreakdown') return { systemTokens: 20_000, toolsTokens: 80_000, messageTokens: 200_000 }
      return undefined
    },
    useDocumentPortal: () => Portal,
  }))
  checkIncludes('读数为 300K/500K', html, '>300K/500K<')
  checkFalse('按钮文字不含百分比', html.includes('>60%<'))
  checkIncludes('aria-label 同步 Token 数', html, 'aria-label="上下文已用 300K/500K"')
  checkIncludes('圆环保留', html, '<svg')
  checkIncludes('根节点带插件标记', html, 'data-dsh-context-meter-tokens=""')
  checkIncludes('按钮带 dialog 语义', html, 'aria-haspopup="dialog"')

  const absent = renderToStaticMarkup(React.createElement(meterReg.component, {
    t: fakeT,
    useProjection: () => undefined,
    useDocumentPortal: () => Portal,
  }))
  check('无投影时不渲染上下文控件', absent, '')
}

console.log('--- F 撤回、卸载与锁 UI 清理 ---')
{
  // 模拟源项从账本消失（只移除遮蔽项，保留上下文条目）：订阅者重扫后应撤回遮蔽。
  slots.setEntries(STATS_SLOT, slots.entries(STATS_SLOT).filter((entry) => entry !== shadowReg.entry))
  check('源项消失后撤回遮蔽', slots.entries(STATS_SLOT).some((entry) => entry.component === shadowReg.component), false)
  checkTrue('上下文条目仍在', slots.entries(STATS_SLOT).some((entry) => entry.options.id === 'dsh-context-meter-tokens'))

  const observer = FakeObserver.last()
  disposeSlots()
  check('卸载后订阅已摘', slots.subscribers.length, 0)
  check('卸载后上下文条目已注销', slots.entries(STATS_SLOT).some((entry) => entry.options.id === 'dsh-context-meter-tokens'), false)
  check('槽卸载移除上下文样式，但设置锁样式仍在', doc.head.nodes.length, 1)

  for (const disposeEffect of effects.splice(0)) disposeEffect()
  check('效果清理后设置锁样式也移除', doc.head.nodes.length, 0)
  check('设置锁观察器断开', observer.disconnected, true)
  check('设置锁恢复按钮', [performanceButton.disabled, performanceButton.hasAttribute('disabled'), performanceButton.hasAttribute(LOCK_ATTRIBUTE)], [false, false, false])
  check('transcript-view 三按钮保持原样', transcript.children.some((button) => button.disabled === true), false)
  check('permission 单按钮保持原样', permissionButton.disabled !== true, true)
}

if (previousDocument === undefined) delete globalThis.document
else globalThis.document = previousDocument

finish()
