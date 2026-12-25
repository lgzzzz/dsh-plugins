/**
 * task-25 新邮件通知：reason 过滤、reducer（显示/刷新/关闭/打开）、文案（不显示邮件数量）、
 * 可选系统通知（仅已授权、不请求权限、失败静默降级）、订阅清理与静态入口契约。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  INITIAL_NOTIFIER_STATE,
  deliverSystemNotification,
  notificationBody,
  notifierReducer,
  shouldNotify,
} from '../src/client/notifier-state.ts'
import * as notifierState from '../src/client/notifier-state.ts'
import { parseInboxEvent, subscribeMailEvents } from '../src/client/mail-events.ts'
import { dictionaries } from '../src/client/locale.ts'

const CLIENT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'client')
const ZH = dictionaries().zh
const EN = dictionaries().en
const tZh = key => ZH[key] ?? key
const tEn = key => EN[key] ?? key
const HAS_CJK = /[\u3400-\u9fff\uf900-\ufaff]/

function readClient(name) {
  return readFileSync(join(CLIENT_DIR, name), 'utf8')
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
}

function event(overrides = {}) {
  return {
    type: 'inbox',
    folder: 'INBOX',
    count: 5,
    at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

test('notifierReducer：仅 reason=new 显示并更新，snapshot / 缺失 reason / null 不触发；open/dismiss 清除', () => {
  assert.deepEqual(INITIAL_NOTIFIER_STATE, { notice: null, serial: 0 })
  assert.equal('NOTIFY_AUTO_DISMISS_MS' in notifierState, false, '不应再有自动消失时间常量')

  const initial = INITIAL_NOTIFIER_STATE
  const snapshot = event({ reason: 'snapshot' })
  const legacy = event()
  const fresh = event({ reason: 'new' })
  for (const ignored of [snapshot, legacy, null, undefined]) {
    assert.equal(shouldNotify(ignored), false)
    assert.equal(
      notifierReducer(initial, { type: 'inbox', event: ignored }),
      initial,
      'snapshot / 旧宿主 / 重连信号不得打开通知',
    )
  }
  assert.equal(shouldNotify(fresh), true)
  assert.equal(shouldNotify(event({ reason: 'other' })), false)

  const shown = notifierReducer(initial, { type: 'inbox', event: fresh })
  assert.deepEqual(shown, { serial: 1, notice: { serial: 1 } })

  // 显示期间再来一封新邮件：递增 serial（标识通知刷新），不叠加卡片，也不保存邮件数量。
  const updated = notifierReducer(shown, { type: 'inbox', event: event({ reason: 'new', count: 9 }) })
  assert.deepEqual(updated, { serial: 2, notice: { serial: 2 } })
  assert.equal('count' in updated.notice, false, '通知状态不应保留邮件数量')
  // snapshot 不覆盖当前通知内容。
  assert.equal(
    notifierReducer(updated, { type: 'inbox', event: event({ reason: 'snapshot', count: 99 }) }),
    updated,
  )
  // 通知持续存在，只能由 dismiss / open 清除。
  assert.deepEqual(updated.notice, { serial: 2 })

  const dismissed = notifierReducer(updated, { type: 'dismiss' })
  assert.deepEqual(dismissed, { serial: 2, notice: null })
  assert.equal(notifierReducer(dismissed, { type: 'dismiss' }), dismissed, '重复关闭不改变状态')
  assert.equal(notifierReducer(dismissed, { type: 'open' }), dismissed)
  const opened = notifierReducer(updated, { type: 'open' })
  assert.deepEqual(opened, { serial: 2, notice: null }, '打开邮箱后清除通知并保留 serial')

  const next = notifierReducer(dismissed, { type: 'inbox', event: event({ reason: 'new', count: 12 }) })
  assert.deepEqual(next, { serial: 3, notice: { serial: 3 } })
})

test('通知文案：中英词条齐全，正文只提示有新邮件，不含数量占位与数字', () => {
  for (const key of ['notify.title', 'notify.body', 'notify.openMailbox', 'notify.close']) {
    assert.equal(typeof ZH[key], 'string')
    assert.equal(typeof EN[key], 'string')
    assert.ok(ZH[key].trim() !== '' && EN[key].trim() !== '')
  }
  assert.equal(ZH['notify.title'], '收到新邮件')
  assert.equal(EN['notify.title'], 'New mail')
  assert.equal(ZH['notify.body'], '你有新邮件')
  assert.equal(EN['notify.body'], 'You have new mail')
  for (const body of [ZH['notify.body'], EN['notify.body']]) {
    assert.ok(!body.includes('{count}'), '通知正文不得含 {count} 占位')
    assert.ok(!/\{\w+\}/.test(body), '通知正文不应含占位符')
    assert.ok(!/\d/.test(body), '通知正文不得含数字邮件计数')
  }
  assert.ok(!HAS_CJK.test(EN['notify.title']) && !HAS_CJK.test(EN['notify.body']))

  assert.equal(notificationBody(tZh), ZH['notify.body'])
  assert.equal(notificationBody(tEn), EN['notify.body'])
  assert.ok(!notificationBody(tEn).includes('{') && !/\d/.test(notificationBody(tEn)))
})

test('deliverSystemNotification：仅在 permission=granted 时构造系统通知，不授权/不可用/抛错静默降级', () => {
  class FakeNotification {
    static permission = 'granted'
    static created = []
    constructor(title, options) {
      FakeNotification.created.push({ title, options })
    }
  }
  assert.equal(deliverSystemNotification('t', 'b', {}), false)
  assert.equal(deliverSystemNotification('t', 'b', { Notification: undefined }), false)

  FakeNotification.permission = 'default'
  assert.equal(deliverSystemNotification('t', 'b', { Notification: FakeNotification }), false)
  assert.deepEqual(FakeNotification.created, [], '未授权时不得创建系统通知')
  FakeNotification.permission = 'denied'
  assert.equal(deliverSystemNotification('t', 'b', { Notification: FakeNotification }), false)
  assert.deepEqual(FakeNotification.created, [])

  FakeNotification.permission = 'granted'
  assert.equal(
    deliverSystemNotification('New mail', 'You have new mail', { Notification: FakeNotification }),
    true,
  )
  assert.deepEqual(FakeNotification.created, [
    { title: 'New mail', options: { body: 'You have new mail' } },
  ])

  class ThrowingNotification {
    static permission = 'granted'
    constructor() {
      throw new Error('blocked')
    }
  }
  assert.equal(
    deliverSystemNotification('t', 'b', { Notification: ThrowingNotification }),
    false,
    '系统通知构造失败应静默降级',
  )
})

test('通知事件流：SSE 的 reason=new 触发 reducer/系统通知，snapshot/旧宿主/重连 null 忽略，关闭订阅后不再触发', () => {
  class FakeEventSource {
    constructor(url) {
      this.url = url
      this.listeners = new Map()
      this.closeCalls = 0
    }
    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set())
      this.listeners.get(type).add(listener)
    }
    removeEventListener(type, listener) {
      this.listeners.get(type)?.delete(listener)
    }
    close() {
      this.closeCalls += 1
    }
    emit(type, payload) {
      for (const listener of [...(this.listeners.get(type) ?? [])]) listener(payload)
    }
  }
  const instances = []
  const createEventSource = url => {
    const source = new FakeEventSource(url)
    instances.push(source)
    return source
  }
  let state = INITIAL_NOTIFIER_STATE
  const created = []
  class FakeNotification {
    static permission = 'granted'
    constructor(title, options) {
      created.push({ title, options })
    }
  }
  const close = subscribeMailEvents((inboxEvent) => {
    if (inboxEvent !== null && inboxEvent.reason === 'new') {
      deliverSystemNotification(
        tEn('notify.title'),
        notificationBody(tEn),
        { Notification: FakeNotification },
      )
    }
    state = notifierReducer(state, { type: 'inbox', event: inboxEvent })
  }, { createEventSource })

  assert.equal(instances.length, 1)
  const source = instances[0]
  source.emit('open')
  source.emit('message', { data: JSON.stringify(event({ reason: 'snapshot', count: 20 })) })
  source.emit('message', { data: JSON.stringify(event({ count: 20 })) })
  assert.deepEqual(state, INITIAL_NOTIFIER_STATE, 'snapshot 与旧宿主事件不提示')
  assert.deepEqual(created, [])

  source.emit('message', { data: JSON.stringify(event({ reason: 'new', count: 21 })) })
  assert.deepEqual(state, { serial: 1, notice: { serial: 1 } })
  assert.deepEqual(created, [{ title: 'New mail', options: { body: 'You have new mail' } }])

  // 重连 open 触发 null 刷新，不提示也不清掉当前通知。
  source.emit('open')
  source.emit('message', { data: JSON.stringify(event({ reason: 'new', count: 22 })) })
  assert.deepEqual(state, { serial: 2, notice: { serial: 2 } })
  assert.deepEqual(
    created[1],
    { title: 'New mail', options: { body: 'You have new mail' } },
    '邮件总数变化不改变通知正文',
  )

  state = notifierReducer(state, { type: 'open' })
  assert.deepEqual(state, { serial: 2, notice: null })
  close()
  assert.equal(source.closeCalls, 1)
  source.emit('message', { data: JSON.stringify(event({ reason: 'new', count: 23 })) })
  assert.deepEqual(state, { serial: 2, notice: null }, '关闭订阅后不得继续通知')
  assert.equal(created.length, 2)
})

test('静态契约：全局 shell.overlay 注册、layout 打开邮箱、单次 SSE 订阅与清理、键盘可操作、无裸网络/危险调用', () => {
  const client = stripComments(readClient('client.tsx'))
  const notifier = stripComments(readClient('MailNotifier.tsx'))
  const state = stripComments(readClient('notifier-state.ts'))
  const css = stripComments(readClient('MailNotifier.module.css'))

  // 入口：注册到 shell.overlay，带 LocaleProvider，打开邮箱走 layout.selectPanel('email')。
  assert.match(client, /export const inject = \[[^\]]*'slots'[^\]]*'locale'[^\]]*'layout'[^\]]*\]/)
  assert.ok(client.includes("ctx.slots.inject('shell.overlay'"))
  assert.match(client, /name:\s*'shell\.overlay',\s*id:\s*'email\.notifier'/)
  assert.ok(client.includes('<LocaleProvider face={face}>'))
  assert.ok(client.includes('<MailNotifier onOpenMailbox='))
  assert.ok(client.includes('ctx.layout.selectPanel(PANEL_ID as MainPanelId)'))

  // 组件：SSE 只订阅一次，卸载关闭；只对 reason=new 触发；状态由 reducer 管理。
  assert.equal((notifier.match(/subscribeMailEvents\(/g) ?? []).length, 1)
  assert.match(
    notifier,
    /useEffect\(\(\) => \{[\s\S]*?subscribeMailEvents\([\s\S]*?return \(\) => \{ close\(\) \}[\s\S]*?\}, \[\]\)/,
    'SSE 订阅应只在挂载时建立并在卸载时关闭',
  )
  assert.ok(notifier.includes("event !== null && event.reason === 'new'"))
  assert.ok(notifier.includes('notifierReducer') && notifier.includes('notificationBody'))
  assert.ok(notifier.includes('deliverSystemNotification'))
  assert.ok(!notifier.includes('event.count') && !notifier.includes('notice.count'), '通知组件不应把邮件数量传进通知')
  assert.ok(!state.includes('event.count') && !state.includes('notice.count'), '通知状态与正文不应读取或保存邮件数量')
  assert.ok(!notifier.includes('NOTIFY_AUTO_DISMISS_MS'), '组件不应引用自动消失常量')
  assert.ok(!notifier.includes('setTimeout') && !notifier.includes('clearTimeout'), '通知不得自动消失，不应有计时器')
  assert.ok(!state.includes('NOTIFY_AUTO_DISMISS_MS'), '状态模块不应再有自动消失常量')
  assert.ok(!state.includes('setTimeout') && !state.includes('clearTimeout'), '状态模块不应包含计时逻辑')
  assert.ok(notifier.includes("dispatch({ type: 'open' })") && notifier.includes("dispatch({ type: 'dismiss' })"))

  // 可访问性与键盘：status/live region，打开/关闭均为可用原生 button（经 Button 组件）。
  assert.ok(notifier.includes('role="status"'))
  assert.ok(notifier.includes('aria-live="polite"'))
  assert.ok(notifier.includes('aria-atomic="true"'))
  assert.ok(notifier.includes("t('notify.title')"))
  assert.ok(notifier.includes("t('notify.openMailbox')"))
  assert.ok(notifier.includes("t('notify.close')"))
  assert.ok(notifier.includes('aria-label={t(\'notify.close\')}'))
  assert.ok(notifier.includes('<Button'))

  // 权限与安全：不在未授权时主动请求系统通知权限；没有裸 fetch/EventSource/危险 DOM。
  assert.ok(state.includes("NotificationCtor.permission === 'granted'"))
  assert.ok(state.includes("permission === 'granted'"))
  assert.ok(!state.includes('requestPermission') && !notifier.includes('requestPermission'))
  for (const forbidden of ['fetch(', 'new EventSource', 'dangerouslySetInnerHTML', 'document.body', 'localStorage', 'window.confirm', 'window.alert']) {
    assert.ok(!notifier.includes(forbidden), `MailNotifier 不应出现 ${forbidden}`)
  }

  // CSS：仅主题令牌（client-static 另行扫描全部 CSS）、定位窗口顶部居中且不挡底层页面。
  assert.ok(css.includes('position: fixed'))
  assert.ok(css.includes('top: 40px'))
  assert.ok(css.includes('left: 50%'))
  assert.ok(css.includes('transform: translateX(-50%)'))
  assert.ok(css.includes('pointer-events: auto'))
  assert.ok(css.includes('width: min(360px, calc(100vw - 32px))'))
  assert.ok(css.includes('--dsw-alias-bg-layer-2'))
  assert.ok(css.includes('@media (max-width: 520px)'))
  assert.ok(!/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(css), '通知 CSS 不得硬编码颜色')
})

test('parseInboxEvent 对通知 reason 的兼容：旧宿主无 reason 不误报，new/snapshot 保留', () => {
  const legacy = parseInboxEvent(JSON.stringify(event()))
  assert.ok(legacy !== null && legacy.reason === undefined)
  assert.deepEqual(parseInboxEvent(JSON.stringify(event({ reason: 'new' }))), event({ reason: 'new' }))
  assert.deepEqual(parseInboxEvent(JSON.stringify(event({ reason: 'snapshot' }))), event({ reason: 'snapshot' }))
  assert.equal(parseInboxEvent(JSON.stringify(event({ reason: 'nope' }))), null)
})
