/**
 * `MailService.watchInbox` 与宿主端 INBOX watcher：用内存假 IMAP 验证
 *   - 首个订阅者启动独立 IDLE 连接（autoIdle 开启），最后一个退订 logout / close；
 *   - watcher 连接 config 带 disableAutoIdle:false / autoIdleDelay；主连接 config 不变；
 *   - 初始计数快照、exists 新邮件事件、计数去重、计数减少后再增加仍广播；
 *   - 轮询 NOOP 兜底与已发事件去重、自定义 pollIntervalMs；
 *   - 有界退避重连（error / close 同时到达不产生多个定时器）、重连成功后重新发快照；
 *   - 账户未配置不建连接、保存启动 / 清除停止 / 再保存重启；close 清理与幂等；
 *   - watcher 不随主连接空闲断开，也不做任何 FETCH / SEARCH / 标记操作。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createMailService } from '../src/host/mail-service.ts'
import {
  DEFAULT_WATCH_AUTO_IDLE_DELAY_MS,
  DEFAULT_WATCH_LOGOUT_TIMEOUT_MS,
  DEFAULT_WATCH_POLL_INTERVAL_MS,
  DEFAULT_WATCH_STABLE_WINDOW_MS,
  InboxWatcher,
  reconnectDelayMs,
} from '../src/host/inbox-watcher.ts'
import { ACCOUNT_RECORD_KEY, INBOX_PATH } from '../src/protocol.ts'
import { createFakeServer, createMemoryCredentials } from './qa/fake-imap.mjs'

const SECRET = 'qq-auth-code-WATCH-secret-1'
const ACCOUNT = { address: 'watch-user@qq.com', authCode: SECRET, displayName: '监听用户' }

async function waitFor(predicate, label, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(5)
  }
  throw new Error(`等待超时：${label}`)
}

/**
 * 建一个带 watcher 能力的假 IMAP 环境：
 * 在 `test/qa/fake-imap.mjs` 的假服务器之上补充 watcher 连接用到的
 * `mailboxOpen` / `noop`，并逐连接记录调用与配置。
 */
function makeHarness(options = {}) {
  const server = createFakeServer()
  server.addFolder('INBOX', { name: '收件箱' })
  server.addFolder('Drafts', { name: '草稿箱' })
  server.addFolder('Sent', { name: '已发送' })
  const baseFactory = server.createImapFactory()
  const extras = []
  const factory = (config) => {
    const client = baseFactory(config)
    const extra = {
      config: { ...config },
      createdAt: Date.now(),
      mailboxOpenCalls: [],
      noopCalls: 0,
      noopAt: [],
      logoutCalls: 0,
      closeCalls: 0,
      folderPath: null,
      client,
    }
    extras.push(extra)

    const originalLogout = client.logout.bind(client)
    client.logout = async () => {
      extra.logoutCalls += 1
      return await originalLogout()
    }
    const originalClose = client.close.bind(client)
    client.close = () => {
      extra.closeCalls += 1
      return originalClose()
    }
    client.mailboxOpen = async (path) => {
      extra.mailboxOpenCalls.push(path)
      const folder = server.folderOf(path)
      if (folder === undefined) {
        const error = new Error(`Mailbox does not exist: ${path}`)
        error.mailboxMissing = true
        throw error
      }
      extra.folderPath = path
      client.mailbox = { exists: folder.messages.size }
      return { path, exists: folder.messages.size }
    }
    client.noop = async () => {
      extra.noopCalls += 1
      extra.noopAt.push(Date.now())
      // 模拟服务器对 NOOP 的响应：只更新 mailbox.exists，不一定推送 exists 事件。
      if (extra.folderPath !== null) {
        const folder = server.folderOf(extra.folderPath)
        if (folder !== undefined) client.mailbox = { exists: folder.messages.size }
      }
    }
    return client
  }

  const credentials = options.credentials ?? createMemoryCredentials({
    [ACCOUNT_RECORD_KEY]: {
      kind: 'grant',
      payload: { ...ACCOUNT, updatedAt: '2026-12-15T00:00:00.000Z' },
    },
  })
  const warnings = []
  const service = createMailService({
    credentials,
    env: {},
    now: () => new Date('2026-12-15T08:00:00.000Z'),
    onWarn: (message) => warnings.push(message),
    imapFactory: factory,
    smtpFactory: server.createSmtpFactory(),
    idleTimeoutMs: options.idleTimeoutMs ?? 0,
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_WATCH_POLL_INTERVAL_MS,
    watchAutoIdleDelayMs: options.watchAutoIdleDelayMs ?? DEFAULT_WATCH_AUTO_IDLE_DELAY_MS,
    watchReconnectBaseMs: options.watchReconnectBaseMs ?? 30,
    watchReconnectMaxMs: options.watchReconnectMaxMs ?? 80,
  })
  return { server, extras, credentials, warnings, service }
}

/** 模拟服务器推送 EXISTS：更新 mailbox.exists 并 emit exists（带 path/count/prevCount）。 */
function emitExists(extra, server, path = INBOX_PATH) {
  const folder = server.folderOf(path)
  const count = folder.messages.size
  const previous = typeof extra.client.mailbox === 'object' && extra.client.mailbox !== null
    ? extra.client.mailbox.exists ?? 0
    : 0
  extra.client.mailbox = { exists: count }
  extra.client.emit('exists', { path, count, prevCount: previous })
}

const READ_ONLY_METHODS = ['fetch', 'fetchOne', 'search', 'messageFlagsAdd', 'messageFlagsRemove', 'append']

/* ------------------------------------------------------------------ 生命周期 */

test('watchInbox：首个订阅启动独立 IDLE 连接、初始快照、多订阅共用、最后退订 logout/close', async () => {
  const app = makeHarness({ watchAutoIdleDelayMs: 1000 })
  app.server.addMessage('INBOX', {})
  app.server.addMessage('INBOX', {})
  const eventsA = []
  const eventsB = []
  let offA
  let offB
  try {
    offA = app.service.watchInbox((event) => eventsA.push(event))
    await waitFor(
      () => app.extras.length === 1 && app.extras[0].mailboxOpenCalls.length === 1,
      'watcher 连接并选中 INBOX',
    )
    assert.equal(app.server.connections.length, 1)
    // watcher 连接 config：autoIdle 开启 + 短延迟，其余仍固定 QQ TLS 参数。
    assert.deepEqual(app.server.configs.imap[0], {
      host: 'imap.qq.com',
      port: 993,
      secure: true,
      user: ACCOUNT.address,
      pass: SECRET,
      disableAutoIdle: false,
      autoIdleDelay: 1000,
    })
    assert.deepEqual(app.extras[0].mailboxOpenCalls, [INBOX_PATH])

    // 初始快照：连接成功即广播当前计数。
    await waitFor(() => eventsA.length === 1, '初始快照')
    assert.deepEqual(eventsA[0], {
      type: 'inbox',
      folder: 'INBOX',
      count: 2,
      at: '2026-12-15T08:00:00.000Z',
      reason: 'snapshot',
    })

    // 第二个订阅者共用 watcher 连接，不重复快照。
    offB = app.service.watchInbox((event) => eventsB.push(event))
    assert.equal(app.server.connections.length, 1)
    await delay(30)
    assert.equal(eventsB.length, 0, '后加入的订阅者只接收之后的事件')

    // 主连接仍用原有 5 字段 config（不含 autoIdle 新字段），与 watcher 连接相互独立。
    await app.service.listFolders()
    assert.equal(app.server.connections.length, 2, '主连接独立于 watcher 连接')
    assert.deepEqual(app.server.configs.imap[1], {
      host: 'imap.qq.com',
      port: 993,
      secure: true,
      user: ACCOUNT.address,
      pass: SECRET,
    })
    assert.equal(Object.hasOwn(app.server.configs.imap[1], 'disableAutoIdle'), false)

    // 新邮件事件：所有订阅者都收到同一份事件。
    app.server.addMessage('INBOX', {})
    emitExists(app.extras[0], app.server)
    await waitFor(() => eventsA.length === 2 && eventsB.length === 1, '两个订阅者都收到新邮件事件')
    assert.equal(eventsA[1].count, 3)
    assert.equal(eventsA[1].reason, 'new')
    assert.deepEqual(eventsB[0], eventsA[1])

    // 退订其中一个（重复退订幂等）仍保持监听。
    offA()
    offA()
    await delay(20)
    assert.equal(app.extras[0].client.usable, true)
    assert.equal(app.extras[0].closeCalls, 0)

    // 最后一个退订：logout + close，且不再重连。
    offB()
    await waitFor(
      () => app.extras[0].closeCalls >= 1 && app.extras[0].client.closed === true,
      'watcher 连接 logout 并 close',
    )
    assert.ok(app.extras[0].logoutCalls >= 1, '停止 watcher 应先 logout')
    assert.equal(app.extras[0].client.usable, false)
    await delay(100)
    assert.equal(app.server.connections.length, 2, '退订后不应重连或新建 watcher 连接')

    // watcher 只 SELECT + 等待事件，不做 FETCH / SEARCH / 标记。
    assert.equal(
      app.server.imapCalls.some((call) => READ_ONLY_METHODS.includes(call.method)),
      false,
      'watcher 不应读取或标记邮件',
    )
  } finally {
    offA?.()
    offB?.()
    await app.service.close()
  }
})

test('watcher 独立于主连接：主连接空闲自动断开不影响监听连接', async () => {
  const app = makeHarness({ idleTimeoutMs: 25 })
  app.server.addMessage('INBOX', {})
  const events = []
  let off
  try {
    await app.service.listFolders()
    off = app.service.watchInbox((event) => events.push(event))
    await waitFor(() => app.extras.length === 2 && events.length === 1, 'watcher 连接并快照')
    const main = app.server.connections[0]
    const watcher = app.extras[1]
    assert.notEqual(watcher.client, main, 'watcher 必须使用独立连接')
    assert.equal(main.usable, true)

    // 主连接空闲超时自动断开。
    await waitFor(() => main.usable === false, '主连接空闲断开')
    assert.equal(watcher.client.usable, true, 'watcher 连接不应随主连接断开')
    assert.ok(watcher.logoutCalls === 0)

    app.server.addMessage('INBOX', {})
    emitExists(watcher, app.server)
    await waitFor(() => events.length === 2, '主连接断开后仍收到新邮件事件')
    assert.equal(events[1].count, 2)
  } finally {
    off?.()
    await app.service.close()
  }
})

/* ------------------------------------------------------------------ 事件与去重 */

test('exists 事件：计数增加才广播、同计数去重、减少后再增加仍广播；不 FETCH 不标记', async () => {
  const app = makeHarness()
  app.server.addMessage('INBOX', {})
  const events = []
  let off
  try {
    off = app.service.watchInbox((event) => events.push(event))
    await waitFor(() => events.length === 1 && app.extras.length === 1, '初始快照')
    const watcher = app.extras[0]
    assert.equal(events[0].count, 1)

    // 新邮件到达 -> exists 推送 count 增加。
    app.server.addMessage('INBOX', {})
    emitExists(watcher, app.server)
    await waitFor(() => events.length === 2, '计数增加事件')
    assert.deepEqual(events[1], {
      type: 'inbox',
      folder: 'INBOX',
      count: 2,
      at: '2026-12-15T08:00:00.000Z',
      reason: 'new',
    })

    // 相同计数重复推送（或服务器重发）应去重。
    emitExists(watcher, app.server)
    emitExists(watcher, app.server)
    await delay(40)
    assert.equal(events.length, 2, '同计数事件应去重')

    // 计数减少（邮件被删 / 移走）不广播；之后再增加仍算新邮件。
    const folder = app.server.folderOf('INBOX')
    const victim = [...folder.messages.keys()][0]
    folder.messages.delete(victim)
    emitExists(watcher, app.server)
    await delay(40)
    assert.equal(events.length, 2, '计数减少不应广播')
    app.server.addMessage('INBOX', {})
    emitExists(watcher, app.server)
    await waitFor(() => events.length === 3, '计数再次增加')
    assert.equal(events[2].count, 2)

    // 只 SELECT 并监听；无 FETCH / SEARCH / 标记，也没有触发轮询。
    assert.equal(watcher.noopCalls, 0, '默认 60 秒轮询不应在测试时间内触发')
    assert.equal(
      app.server.imapCalls.some((call) => READ_ONLY_METHODS.includes(call.method)),
      false,
      'watcher 不应读取或标记邮件',
    )
    for (const event of events) {
      assert.deepEqual(Object.keys(event).sort(), ['at', 'count', 'folder', 'reason', 'type'])
    }
  } finally {
    off?.()
    await app.service.close()
  }
})

/* ------------------------------------------------------------------ 轮询兜底 */

test('轮询兜底：NOOP 后比较 mailbox.exists 广播新计数，并与已发 exists 事件去重', async () => {
  const app = makeHarness({ pollIntervalMs: 25 })
  app.server.addMessage('INBOX', {})
  const events = []
  let off
  try {
    off = app.service.watchInbox((event) => events.push(event))
    await waitFor(() => events.length === 1 && app.extras.length === 1, '初始快照')
    const watcher = app.extras[0]

    // 不推送 exists 事件，只在服务器上新增邮件；NOOP 兜底应发现计数增加。
    app.server.addMessage('INBOX', {})
    await waitFor(() => events.length === 2, '轮询兜底发现新邮件')
    assert.equal(events[1].count, 2)
    assert.equal(events[1].reason, 'new')
    assert.ok(watcher.noopCalls >= 1, '应调用 client.noop()')

    // 继续轮询：计数不变时不重复广播。
    const noopsAtEvent = watcher.noopCalls
    await waitFor(() => watcher.noopCalls >= noopsAtEvent + 1, '继续轮询')
    await delay(30)
    assert.equal(events.length, 2, 'NOOP 读到相同计数不应重复广播')

    // exists 已广播的计数，随后 NOOP 读到同一计数应去重。
    app.server.addMessage('INBOX', {})
    emitExists(watcher, app.server)
    await waitFor(() => events.length === 3, 'exists 事件')
    assert.equal(events[2].count, 3)
    assert.equal(events[2].reason, 'new')
    const noopsAfterExists = watcher.noopCalls
    await waitFor(() => watcher.noopCalls >= noopsAfterExists + 1, 'exists 后继续轮询')
    await delay(30)
    assert.equal(events.length, 3, 'exists 已广播的计数应被 NOOP 去重')

    assert.equal(app.server.imapCalls.some((call) => call.method === 'fetch'), false, 'NOOP 轮询不拉邮件')
  } finally {
    off?.()
    await app.service.close()
  }
})

test('自定义 pollIntervalMs：按配置间隔 NOOP；默认 60000 时不会立刻轮询', async () => {
  assert.equal(DEFAULT_WATCH_POLL_INTERVAL_MS, 60_000)
  const custom = makeHarness({ pollIntervalMs: 30 })
  custom.server.addMessage('INBOX', {})
  const events = []
  let offCustom
  try {
    offCustom = custom.service.watchInbox((event) => events.push(event))
    await waitFor(() => events.length === 1 && custom.extras.length === 1, '初始快照')
    await waitFor(() => custom.extras[0].noopCalls >= 2, '按自定义间隔连续 NOOP', 1500)
    const [first, second] = custom.extras[0].noopAt
    assert.ok(second - first >= 20, `NOOP 间隔应接近自定义 30ms（实际 ${second - first}ms）`)
    assert.equal(events.length, 1, '计数没变化不应广播')
  } finally {
    offCustom?.()
    await custom.service.close()
  }

  const defaults = makeHarness({ pollIntervalMs: undefined })
  defaults.server.addMessage('INBOX', {})
  const defaultEvents = []
  let offDefault
  try {
    offDefault = defaults.service.watchInbox((event) => defaultEvents.push(event))
    await waitFor(() => defaultEvents.length === 1 && defaults.extras.length === 1, '默认间隔初始快照')
    await delay(100)
    assert.equal(defaults.extras[0].noopCalls, 0, '默认 60 秒间隔内不应触发 NOOP')
  } finally {
    offDefault?.()
    await defaults.service.close()
  }
})

/* ------------------------------------------------------------------ 重连 */

test('有界退避重连：error/close 同时到达只重连一次；失败退避重试；恢复后重发快照', async () => {
  assert.equal(reconnectDelayMs(1, 1000, 30_000), 1000)
  assert.equal(reconnectDelayMs(2, 1000, 30_000), 2000)
  assert.equal(reconnectDelayMs(3, 1000, 30_000), 4000)
  assert.equal(reconnectDelayMs(5, 1000, 30_000), 16_000)
  assert.equal(reconnectDelayMs(6, 1000, 30_000), 30_000)
  assert.equal(reconnectDelayMs(99, 1000, 30_000), 30_000, '退避必须有上限')
  assert.equal(reconnectDelayMs(2, 25, 60), 50)
  assert.equal(reconnectDelayMs(3, 25, 60), 60)

  const app = makeHarness({
    pollIntervalMs: 60_000,
    watchReconnectBaseMs: 25,
    watchReconnectMaxMs: 60,
  })
  app.server.addMessage('INBOX', {})
  const events = []
  let off
  try {
    off = app.service.watchInbox((event) => events.push(event))
    await waitFor(() => events.length === 1 && app.extras.length === 1, '初始快照')
    assert.equal(events[0].count, 1)
    assert.equal(events[0].reason, 'snapshot')

    // 断线期间新邮件到达。
    app.server.addMessage('INBOX', {})
    app.server.state.connectError = new Error('network down')
    const first = app.extras[0]
    // 同一次断连同时抛出 error 与 close：只能触发一次重连（一个定时器、一次连接尝试）。
    first.client.emit('error', new Error('socket reset'))
    first.client.emit('close')
    await waitFor(() => app.extras.length === 2, '第一次重连尝试')
    await delay(10)
    assert.equal(app.extras.length, 2, 'error + close 不应产生多个重连定时器或连接')
    // 第一次重连失败后按退避继续（25ms -> 50ms）。
    await waitFor(() => app.extras.length === 3, '退避后的第二次重连尝试')
    assert.ok(
      app.extras[2].createdAt - app.extras[1].createdAt >= 35,
      `退避应增长（实际 ${app.extras[2].createdAt - app.extras[1].createdAt}ms）`,
    )

    // 清除连接错误：下一次重试成功，应重新发送当前计数快照。
    app.server.state.connectError = null
    await waitFor(() => app.extras.length === 4, '恢复连接')
    await waitFor(() => events.length === 2, '重连成功后的计数快照')
    assert.equal(events[1].count, 2, '重连快照应包含断线期间到达的新邮件')
    assert.equal(events[1].reason, 'snapshot', '重连成功只发快照，不应误报为新邮件')
    assert.equal(app.extras[3].mailboxOpenCalls[0], INBOX_PATH)

    // 单独的 close 事件同样触发重连。
    app.extras[3].client.emit('close')
    await waitFor(() => app.extras.length === 5, 'close 触发重连')
    await waitFor(() => events.length === 3, 'close 重连后的快照')
    assert.equal(events[2].count, 2)
    assert.equal(events[2].reason, 'snapshot')

    // 稳定后不再有多余连接（无重复重连定时器）。
    await delay(120)
    assert.equal(app.extras.length, 5, '不应有重复重连定时器产生额外连接')
    assert.equal(events.length, 3)
  } finally {
    off?.()
    app.server.state.connectError = null
    await app.service.close()
  }
})

/* ------------------------------------------------------------------ 账户与关闭 */

test('账户生命周期：未配置不建连接；有订阅时保存启动、清除停止、再保存重启', async () => {
  const credentials = createMemoryCredentials()
  const app = makeHarness({
    credentials,
    watchReconnectBaseMs: 20,
    watchReconnectMaxMs: 40,
  })
  app.server.addMessage('INBOX', {})
  const events = []
  let off
  try {
    // 未配置账户：订阅也不建连接。
    off = app.service.watchInbox((event) => events.push(event))
    await delay(80)
    assert.equal(app.server.connections.length, 0, '未配置账户不应建立 watcher 连接')
    assert.equal(events.length, 0)

    // 保存账户 -> 启动 watcher 并发送快照。
    await app.service.saveAccount({ address: ACCOUNT.address, authCode: SECRET, displayName: '监听用户' })
    await waitFor(() => app.extras.length === 1 && events.length === 1, '保存账户后启动 watcher')
    assert.deepEqual(app.extras[0].config, {
      host: 'imap.qq.com',
      port: 993,
      secure: true,
      user: ACCOUNT.address,
      pass: SECRET,
      disableAutoIdle: false,
      autoIdleDelay: 1000,
    })
    assert.equal(events[0].count, 1)
    assert.equal(events[0].reason, 'snapshot')

    // 清除账户 -> 关闭 watcher，且不重连。
    const first = app.extras[0]
    await app.service.clearAccount()
    await waitFor(
      () => first.closeCalls >= 1 && first.client.closed === true,
      '清除账户后关闭 watcher',
    )
    await delay(100)
    assert.equal(app.extras.length, 1, '清除账户后不应重连或新建 watcher')
    assert.equal(events.length, 1)

    // 再次保存新账户 -> 重启 watcher，用新凭据连接并发送新快照。
    app.server.addMessage('INBOX', {})
    await app.service.saveAccount({
      address: 'other-watch@qq.com',
      authCode: 'new-watch-secret',
      displayName: '新用户',
    })
    await waitFor(() => app.extras.length === 2 && events.length === 2, '保存新账户后重启 watcher')
    assert.equal(app.server.configs.imap[1].user, 'other-watch@qq.com')
    assert.equal(app.server.configs.imap[1].pass, 'new-watch-secret')
    assert.equal(app.server.configs.imap[1].disableAutoIdle, false)
    assert.equal(events[1].count, 2)
    assert.equal(events[1].reason, 'snapshot')
  } finally {
    off?.()
    await app.service.close()
  }
})

test('close 清理：停止 watcher 连接与定时器、幂等；无订阅者时保存/清除不建连接', async () => {
  const app = makeHarness({
    pollIntervalMs: 20,
    watchReconnectBaseMs: 20,
    watchReconnectMaxMs: 40,
  })
  app.server.addMessage('INBOX', {})
  let off
  try {
    // 无订阅者时保存 / 清除账户不应建立 watcher 连接。
    await app.service.saveAccount({ address: 'nosub@qq.com', authCode: 'nosub-secret', displayName: '无订阅' })
    await app.service.clearAccount()
    assert.equal(app.server.connections.length, 0, '无订阅者时不应建立 watcher 连接')

    // 有订阅者服务运行后 close：断开 watcher、清定时器。
    await app.service.saveAccount({ address: ACCOUNT.address, authCode: SECRET, displayName: '监听用户' })
    const events = []
    off = app.service.watchInbox((event) => events.push(event))
    await waitFor(() => app.extras.length === 1 && events.length === 1, 'watcher 启动')
    const watcher = app.extras[0]
    await app.service.close()
    await waitFor(
      () => watcher.closeCalls >= 1 && watcher.client.closed === true,
      'close 关闭 watcher 连接',
    )
    assert.ok(watcher.logoutCalls >= 1)
    assert.equal(watcher.client.usable, false)
    await delay(120)
    assert.equal(app.extras.length, 1, 'close 后不应重连')
    assert.equal(events.length, 1, 'close 后不应再有事件写入')

    // 幂等：再次 close 与退订都不抛错。
    await app.service.close()
    off()
    off = undefined
    assert.equal(app.server.connections.length, 1)
  } finally {
    off?.()
    await app.service.close()
  }
})

/* ------------------------------------------------------------------ 关闭超时 / 退订重订 / 退避稳定窗口 */

/** 直接构造 InboxWatcher 用的极简假连接工厂（观察超时、重连与脱敏）。 */
function createDirectWatcher(options = {}) {
  const records = []
  const factory = (config) => {
    const listeners = new Map()
    const record = {
      config,
      connectCalls: 0,
      mailboxOpenCalls: [],
      noopCalls: 0,
      logoutCalls: 0,
      closeCalls: 0,
      closed: false,
      usable: false,
      mailbox: false,
      connectImpl: options.connect ?? (async (r) => { r.usable = true }),
      logoutImpl: options.logout ?? (async (r) => { r.usable = false }),
      noopImpl: options.noop ?? (async () => {}),
      client: null,
    }
    const client = {
      get usable() { return record.usable },
      set usable(value) { record.usable = value },
      get mailbox() { return record.mailbox },
      set mailbox(value) { record.mailbox = value },
      on(event, listener) {
        const set = listeners.get(event) ?? new Set()
        set.add(listener)
        listeners.set(event, set)
        return client
      },
      emit(event, ...args) {
        for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
      },
      async connect() {
        record.connectCalls += 1
        await record.connectImpl(record)
      },
      async mailboxOpen(path) {
        record.mailboxOpenCalls.push(path)
        client.mailbox = { exists: options.count ?? 0 }
        return { path, exists: options.count ?? 0 }
      },
      async noop() {
        record.noopCalls += 1
        await record.noopImpl(record)
      },
      async logout() {
        record.logoutCalls += 1
        await record.logoutImpl(record)
      },
      close() {
        record.closeCalls += 1
        record.closed = true
        record.usable = false
      },
    }
    record.client = client
    records.push(record)
    return client
  }
  const warnings = []
  const watcher = new InboxWatcher({
    imapFactory: factory,
    resolveAccount: options.resolveAccount ?? (async () => ACCOUNT),
    now: () => new Date('2026-12-15T08:00:00.000Z'),
    onWarn: (message) => warnings.push(message),
    pollIntervalMs: options.pollIntervalMs ?? 10_000,
    autoIdleDelayMs: 10,
    reconnectBaseMs: options.reconnectBaseMs ?? 10,
    reconnectMaxMs: options.reconnectMaxMs ?? 40,
    logoutTimeoutMs: options.logoutTimeoutMs ?? 30,
    stableWindowMs: options.stableWindowMs ?? 10_000,
  })
  return { watcher, records, warnings }
}

test('关闭超时：logout 挂起时 stop/close 在超时内返回并强制 client.close；refresh 不被旧 logout 阻塞', async () => {
  assert.equal(DEFAULT_WATCH_LOGOUT_TIMEOUT_MS >= 2000 && DEFAULT_WATCH_LOGOUT_TIMEOUT_MS <= 5000, true)
  assert.equal(DEFAULT_WATCH_STABLE_WINDOW_MS >= 60_000, true)
  const hangingLogout = () => new Promise(() => {})

  // stop（退订）在 logout 挂起时也按超时强制 close。
  const stopApp = createDirectWatcher({ logout: hangingLogout, logoutTimeoutMs: 30 })
  let offStop
  try {
    offStop = stopApp.watcher.subscribe(() => {})
    await waitFor(() => stopApp.records.length === 1 && stopApp.records[0].mailboxOpenCalls.length === 1, 'stop 用例连接')
    const started = Date.now()
    offStop()
    offStop = undefined
    await waitFor(() => stopApp.records[0].closeCalls === 1, 'logout 超时后强制 close', 1000)
    const elapsed = Date.now() - started
    assert.ok(elapsed < 500, `stop 应在 logout 超时附近收尾，实际 ${elapsed}ms`)
    assert.equal(stopApp.records[0].logoutCalls, 1)
    assert.equal(stopApp.records[0].closed, true)
  } finally {
    offStop?.()
    await stopApp.watcher.close()
  }

  // close 在 logout 挂起时等待上限后返回，并已调用 client.close。
  const closeApp = createDirectWatcher({ logout: hangingLogout, logoutTimeoutMs: 30 })
  try {
    closeApp.watcher.subscribe(() => {})
    await waitFor(() => closeApp.records.length === 1 && closeApp.records[0].mailboxOpenCalls.length === 1, 'close 用例连接')
    const started = Date.now()
    await closeApp.watcher.close()
    const elapsed = Date.now() - started
    assert.ok(elapsed < 500, `close 应在 logout 超时附近返回，实际 ${elapsed}ms`)
    assert.equal(closeApp.records[0].logoutCalls, 1)
    assert.equal(closeApp.records[0].closeCalls, 1)
    assert.equal(closeApp.records[0].closed, true)
  } finally {
    await closeApp.watcher.close()
  }

  // refresh 不被旧连接的挂起 logout 阻塞：立即摘除旧连接并启动新连接。
  const refreshApp = createDirectWatcher({ logout: hangingLogout, logoutTimeoutMs: 40 })
  let offRefresh
  try {
    offRefresh = refreshApp.watcher.subscribe(() => {})
    await waitFor(() => refreshApp.records.length === 1 && refreshApp.records[0].mailboxOpenCalls.length === 1, 'refresh 用例连接')
    const started = Date.now()
    await refreshApp.watcher.refresh()
    const elapsed = Date.now() - started
    assert.ok(elapsed < 25, `refresh 不应等待 logout，实际 ${elapsed}ms`)
    await waitFor(() => refreshApp.records.length === 2 && refreshApp.records[1].mailboxOpenCalls.length === 1, 'refresh 立即启动新连接')
    await waitFor(() => refreshApp.records[0].closeCalls === 1, '旧连接在 logout 超时后强制 close', 1000)
    assert.equal(refreshApp.records[1].closeCalls, 0)
    assert.equal(refreshApp.records[1].client.usable, true)
  } finally {
    offRefresh?.()
    await refreshApp.watcher.close()
  }
})

test('断线时 logout 失败或挂起仍安排重连；退订后立即重订无永久双连接', async () => {
  // logout 失败仍按退避重连。
  const failing = createDirectWatcher({
    logout: async () => { throw new Error(`logout failed ${SECRET}`) },
    reconnectBaseMs: 10,
    reconnectMaxMs: 20,
    logoutTimeoutMs: 50,
  })
  let offFailing
  try {
    offFailing = failing.watcher.subscribe(() => {})
    await waitFor(() => failing.records.length === 1 && failing.records[0].mailboxOpenCalls.length === 1, '首个连接')
    failing.records[0].client.emit('error', new Error(`socket error ${SECRET}`))
    await waitFor(() => failing.records.length === 2 && failing.records[1].mailboxOpenCalls.length === 1, 'logout 失败后仍重连')
    await waitFor(() => failing.records[0].closeCalls === 1, '旧连接仍被 close')
    assert.equal(failing.records[0].logoutCalls, 1)
    assert.ok(failing.warnings.some((message) => message.includes('关闭新邮件监听连接失败')))
    assert.ok(failing.warnings.every((message) => !message.includes(SECRET)), '告警不得包含授权码')
  } finally {
    offFailing?.()
    await failing.watcher.close()
  }

  // logout 挂起时重连也不被阻塞（旧连接在后台超时关闭）。
  const hanging = createDirectWatcher({
    reconnectBaseMs: 10,
    reconnectMaxMs: 20,
    logoutTimeoutMs: 80,
  })
  let offHanging
  try {
    offHanging = hanging.watcher.subscribe(() => {})
    await waitFor(() => hanging.records.length === 1 && hanging.records[0].mailboxOpenCalls.length === 1, '挂起用例首个连接')
    hanging.records[0].logoutImpl = () => new Promise(() => {})
    const started = Date.now()
    hanging.records[0].client.emit('close')
    await waitFor(() => hanging.records.length === 2 && hanging.records[1].mailboxOpenCalls.length === 1, 'logout 挂起时仍快速重连', 1000)
    assert.ok(Date.now() - started < 60, '重连不应等待 logout 超时')
    await waitFor(() => hanging.records[0].closeCalls === 1, '旧连接超时后强制 close', 1000)
  } finally {
    offHanging?.()
    await hanging.watcher.close()
  }

  // 退订后立即重新订阅：旧连接失去所有权并在有界时间内关闭，新连接不被旧 logout 阻塞，无泄漏。
  const rejoin = createDirectWatcher({ logoutTimeoutMs: 100 })
  let offA
  let offB
  try {
    offA = rejoin.watcher.subscribe(() => {})
    await waitFor(() => rejoin.records.length === 1 && rejoin.records[0].mailboxOpenCalls.length === 1, '重订前连接')
    rejoin.records[0].logoutImpl = async () => {
      await delay(35)
      rejoin.records[0].usable = false
    }
    offA()
    offA = undefined
    offB = rejoin.watcher.subscribe(() => {})
    await waitFor(() => rejoin.records.length === 2 && rejoin.records[1].mailboxOpenCalls.length === 1, '重新订阅立即启动新连接')
    await waitFor(() => rejoin.records[0].closeCalls === 1, '旧连接关闭')
    assert.equal(rejoin.records[0].closed, true)
    assert.equal(rejoin.records[1].closeCalls, 0)
    assert.equal(rejoin.records[1].client.usable, true)
    await delay(80)
    assert.equal(rejoin.records.length, 2, '不应产生额外 watcher 连接')
    assert.equal(rejoin.records[1].closeCalls, 0, '新连接保持存活')
  } finally {
    offA?.()
    offB?.()
    await rejoin.watcher.close()
  }
})

test('MailService 的 saveAccount / clearAccount / close 不被挂起的 watcher logout 长时间拖住', async () => {
  const app = makeHarness({ pollIntervalMs: 10_000 })
  app.server.addMessage('INBOX', {})
  let off
  try {
    off = app.service.watchInbox(() => {})
    await waitFor(() => app.extras.length === 1 && app.extras[0].mailboxOpenCalls.length === 1, 'watcher 启动')
    app.extras[0].client.logout = () => {
      app.extras[0].logoutCalls += 1
      return new Promise(() => {})
    }
    const saveStarted = Date.now()
    await app.service.saveAccount({ address: ACCOUNT.address, authCode: SECRET, displayName: '监听用户' })
    assert.ok(Date.now() - saveStarted < 500, 'saveAccount 不应等待挂起的 watcher logout')
    await waitFor(() => app.extras.length === 2 && app.extras[1].mailboxOpenCalls.length === 1, '保存后新 watcher 启动')
    // 旧连接在默认 logout 超时（2s）后强制关闭，结束后台定时器。
    await waitFor(() => app.extras[0].closeCalls >= 1, '旧 watcher 超时关闭', 3500)

    app.extras[1].client.logout = () => {
      app.extras[1].logoutCalls += 1
      return new Promise(() => {})
    }
    const clearStarted = Date.now()
    await app.service.clearAccount()
    assert.ok(Date.now() - clearStarted < 500, 'clearAccount 不应等待挂起的 watcher logout')
    await waitFor(() => app.extras[1].closeCalls >= 1, '清除后旧 watcher 超时关闭', 3500)
  } finally {
    off?.()
    await app.service.close()
  }

  // close 本身有上限：挂起 logout 时按超时返回并强制 close。
  const closing = makeHarness({ pollIntervalMs: 10_000 })
  closing.server.addMessage('INBOX', {})
  closing.service.watchInbox(() => {})
  await waitFor(() => closing.extras.length === 1 && closing.extras[0].mailboxOpenCalls.length === 1, 'close 用例 watcher 启动')
  closing.extras[0].client.logout = () => {
    closing.extras[0].logoutCalls += 1
    return new Promise(() => {})
  }
  const closeStarted = Date.now()
  await closing.service.close()
  const closeElapsed = Date.now() - closeStarted
  assert.ok(closeElapsed < 3000, `service.close 应在 logout 超时内有界返回，实际 ${closeElapsed}ms`)
  assert.equal(closing.extras[0].closeCalls, 1)
  assert.equal(closing.extras[0].client.closed, true)
})

test('告警脱敏：连接/NOOP/监听器/关闭/lost 异常中的授权码都不会进入 onWarn；无法取得 secret 时用固定文案', async () => {
  const connectFail = createDirectWatcher({
    connect: async () => { throw new Error(`connect failed authCode=${SECRET}`) },
    reconnectBaseMs: 1000,
    reconnectMaxMs: 1000,
    logoutTimeoutMs: 20,
  })
  let offConnect
  try {
    offConnect = connectFail.watcher.subscribe(() => {})
    await waitFor(() => connectFail.warnings.some((message) => message.includes('新邮件监听连接失败')), '连接失败告警')
    assert.ok(connectFail.warnings.every((message) => !message.includes(SECRET)))
  } finally {
    offConnect?.()
    await connectFail.watcher.close()
  }

  const runtime = createDirectWatcher({
    pollIntervalMs: 15,
    reconnectBaseMs: 40,
    reconnectMaxMs: 40,
    logoutTimeoutMs: 20,
  })
  let offRuntime
  try {
    offRuntime = runtime.watcher.subscribe(() => {
      throw new Error(`listener failed authCode=${SECRET}`)
    })
    await waitFor(() => runtime.records.length === 1 && runtime.records[0].mailboxOpenCalls.length === 1, '运行用例连接')
    runtime.records[0].noopImpl = async () => { throw new Error(`NOOP failed authCode=${SECRET}`) }
    runtime.records[0].logoutImpl = async () => { throw new Error(`logout failed authCode=${SECRET}`) }
    await waitFor(() => runtime.warnings.some((message) => message.includes('NOOP')), 'NOOP 失败告警')
    await waitFor(() => runtime.warnings.some((message) => message.includes('关闭新邮件监听连接失败')), '关闭失败告警')
    assert.ok(runtime.warnings.some((message) => message.includes('新邮件事件监听器抛错')), '监听器异常应告警且脱敏')

    // 重连后的连接 lost：error 事件 + logout 抛错都不泄露授权码。
    await waitFor(() => runtime.records.length === 2 && runtime.records[1].mailboxOpenCalls.length === 1, 'NOOP 失败后重连')
    runtime.records[1].logoutImpl = async () => { throw new Error(`logout failed authCode=${SECRET}`) }
    runtime.records[1].client.emit('error', new Error(`socket failed authCode=${SECRET}`))
    await waitFor(() => runtime.warnings.some((message) => message.includes('新邮件监听连接出错')), '连接出错告警')
    await waitFor(
      () => runtime.warnings.filter((message) => message.includes('关闭新邮件监听连接失败')).length >= 2,
      '第二次关闭失败告警',
    )
    assert.ok(runtime.warnings.every((message) => !message.includes(SECRET)), '所有告警都必须脱敏')
  } finally {
    offRuntime?.()
    await runtime.watcher.close()
  }

  // 无法获取 secret（账户解析失败）：只输出固定文案，不包含原始异常文本。
  const noSecret = createDirectWatcher({
    resolveAccount: async () => { throw new Error(`storage failed token=${SECRET}`) },
    reconnectBaseMs: 1000,
    reconnectMaxMs: 1000,
  })
  let offNoSecret
  try {
    offNoSecret = noSecret.watcher.subscribe(() => {})
    await waitFor(() => noSecret.warnings.length >= 1, '读取账户失败告警')
    assert.deepEqual(noSecret.warnings[0], '读取邮箱账户失败，无法监听新邮件')
    assert.ok(noSecret.warnings.every((message) => !message.includes(SECRET) && !message.includes('storage failed')))
  } finally {
    offNoSecret?.()
    await noSecret.watcher.close()
  }
})

test('退避稳定窗口：成功即断开时退避持续增长到上限；稳定运行后清零、再次失败恢复基数', async () => {
  const app = createDirectWatcher({
    reconnectBaseMs: 25,
    reconnectMaxMs: 100,
    stableWindowMs: 120,
    logoutTimeoutMs: 20,
  })
  let off
  try {
    off = app.watcher.subscribe(() => {})
    // 连续「连接成功即断开」：attempt 递增直到上限，不会被成功事件立即清零。
    for (const expected of [1, 2, 3, 4]) {
      const index = expected - 1
      await waitFor(() => app.records.length === expected && app.records[index].mailboxOpenCalls.length === 1, `第 ${expected} 次连接`)
      assert.equal(app.watcher.reconnectAttempt, expected === 1 ? 0 : expected - 1, `连接 ${expected} 成功后不应立即清零`)
      app.records[index].client.emit('close')
      assert.equal(app.watcher.reconnectAttempt, expected, `断开后应进入第 ${expected} 次退避`)
    }
    assert.equal(reconnectDelayMs(4, 25, 100), 100, '连续抖动后延迟达到上限')

    // 第 5 次连接保持稳定超过 stableWindowMs 后，attempt 清零。
    await waitFor(() => app.records.length === 5 && app.records[4].mailboxOpenCalls.length === 1, '第 5 次连接')
    await waitFor(() => app.watcher.reconnectAttempt === 0, '稳定窗口后清零退避', 1000)
    const started = Date.now()
    app.records[4].client.emit('close')
    assert.equal(app.watcher.reconnectAttempt, 1, '稳定后再次失败应恢复基数')
    await waitFor(() => app.records.length === 6 && app.records[5].mailboxOpenCalls.length === 1, '第 6 次连接')
    const elapsed = Date.now() - started
    assert.ok(elapsed < 100, `恢复基数后应比上限更快重连，实际 ${elapsed}ms`)
  } finally {
    off?.()
    await app.watcher.close()
  }
})
