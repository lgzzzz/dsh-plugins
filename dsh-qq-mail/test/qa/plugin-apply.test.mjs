/**
 * QA 独立验收：插件装配（真实 `apply()`）与授权码安全边界。
 *
 * 用自建替身宿主 + 内存凭据服务跑真实装配：不触碰真实 QQ、不连网络。
 *   - apply 注册可被模型发现并加载的技能、门控 12 个工具（7 邮件 + 5 联系人）、/email-api 路由；初始无工具可见，无 always 旁路；
 *   - HTTP 与工具经真实 MailService 共用同一入口：未配置账户时都得到 NOT_CONFIGURED；
 *   - 授权码写入凭据记录 `dsh-email/qq`（kind grant），响应 / 错误 / 日志都不回显；
 *   - authCode 留空沿用旧值；环境变量回退；clear 删除记录；
 *   - 卸载时路由、技能与 include 都收回。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createFakeHost, fakeAgent, startApiServer, request } from '../qa-fake-host.mjs'
import { API_PREFIX, API_ROUTES, EMAIL_SKILL_MARKER, EMAIL_TOOL_NAMES, SKILL_NAME } from '../../src/protocol.ts'
import { apply } from '../../index.ts'

/** 内存凭据服务：结构满足 ctx.credentials（readRecord / modifyRecord / deleteRecord）。 */
function createFakeCredentials() {
  const records = new Map()
  return {
    records,
    async readRecord(key) {
      return records.get(key)
    },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next === undefined) records.delete(key)
      else records.set(key, next)
      return next
    },
    async deleteRecord(key) {
      records.delete(key)
    },
  }
}

/** 清掉可能影响测试的邮箱环境变量（调用方负责恢复）。 */
function snapshotEnv() {
  const keys = ['DSH_EMAIL_ADDRESS', 'DSH_EMAIL_AUTH_CODE', 'DSH_EMAIL_DISPLAY_NAME']
  const saved = {}
  for (const key of keys) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
  return () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

/** 装配插件并起一个真实 HTTP 服务。 */
async function boot() {
  const credentials = createFakeCredentials()
  const host = createFakeHost({ ctx: { credentials } })
  apply(host.ctx)
  const server = await startApiServer(host.routes)
  const call = (path, options) =>
    request(server.base, path.startsWith(API_PREFIX) ? path : `${API_PREFIX}${path}`, options)
  return {
    credentials,
    host,
    server,
    call,
    async close() {
      await server.close()
      host.dispose()
    },
  }
}

test('apply 装配：技能、门控工具、/email-api 路由；初始不可见且卸载可收回', async () => {
  const restoreEnv = snapshotEnv()
  const app = await boot()
  try {
    // 注册内容。
    assert.equal(app.host.routes.length, 1)
    assert.equal(app.host.routes[0].kind, 'prefix')
    assert.equal(app.host.routes[0].path, '/email-api')
    assert.equal(app.host.routes[0].auth, 'required')
    assert.equal(app.host.skills.length, 1)
    assert.equal(app.host.skills[0].name, SKILL_NAME)
    assert.equal(app.host.included.length, 1)
    assert.equal(app.host.directTools.length, 0, '不应有绕过门控的直接工具注册')
    assert.deepEqual(
      app.host.included[0].getAll().map((definition) => definition.name),
      [...EMAIL_TOOL_NAMES],
    )

    // 初始对任何 Agent 都不可见。
    const fresh = fakeAgent()
    assert.equal(app.host.visible(fresh).size, 0)

    // 真实 HTTP（真实 MailService）：未配置账户时返回 NOT_CONFIGURED 信封。
    const account = await app.call(API_ROUTES.account)
    assert.equal(account.status, 200)
    assert.equal(account.json.ok, true)
    assert.equal(account.json.account.configured, false)
    assert.equal(account.json.account.source, 'none')
    assert.ok(!/"authCode"\s*:/.test(account.text))

    const folders = await app.call(API_ROUTES.folders)
    assert.equal(folders.status, 400)
    assert.equal(folders.json.ok, false)
    assert.equal(folders.json.error.code, 'NOT_CONFIGURED')
    assert.ok(!Object.hasOwn(folders.json.error, 'stack'))

    assert.equal(app.host.skills[0].invocation.modelInvocable, true, '技能应对模型目录可见')
    assert.equal(app.host.skills[0].invocation.userInvocable, true, '用户 /email 调用仍可用')

    // 模型调用 skill 成功且结果带 marker：只解锁该 Agent；用户 /email 注入同样解锁。
    const modelLoaded = fakeAgent()
    app.host.emit(
      'tools/result',
      { name: 'skill', arguments: { name: SKILL_NAME }, agent: modelLoaded },
      { isError: false, content: [{ type: 'text', text: `<skill_content name="${SKILL_NAME}">\n${EMAIL_SKILL_MARKER}\n</skill_content>` }] },
    )
    assert.equal(app.host.visible(modelLoaded).size, 12, '模型 skill 成功加载后解锁 12 个工具')
    assert.equal(app.host.visible(fresh).size, 0, '其它 Agent 不受影响')
    app.host.agents.set(fresh.id, fresh)
    app.host.emit('session/event', fresh.session, {
      type: 'user/message',
      data: {
        id: 'm-skill',
        role: 'user',
        content: [{ type: 'text', text: `<skill_content name="email">${EMAIL_SKILL_MARKER}</skill_content>` }],
        source: { kind: 'skill-invocation', name: SKILL_NAME, form: 'instructions' },
      },
    })
    assert.equal(app.host.visible(fresh).size, 12)
    const listFolders = app.host.included[0].getAll(fresh).find((definition) => definition.name === 'email_list_folders')
    await assert.rejects(
      listFolders.execute({}, { signal: new AbortController().signal, agent: fresh }),
      (error) => {
        assert.equal(error.name, 'EmailError')
        assert.equal(error.code, 'NOT_CONFIGURED')
        return true
      },
    )

    // 联系人 HTTP 与联系人工具走同一套真实 ContactService：未配置账户也得到 NOT_CONFIGURED（不访问网络）。
    const contacts = await app.call(API_ROUTES.contacts)
    assert.equal(contacts.status, 400)
    assert.equal(contacts.json.ok, false)
    assert.equal(contacts.json.error.code, 'NOT_CONFIGURED')
    const listContacts = app.host.included[0].getAll(fresh).find((definition) => definition.name === 'email_list_contacts')
    await assert.rejects(
      listContacts.execute({}, { signal: new AbortController().signal, agent: fresh }),
      (error) => {
        assert.equal(error.name, 'EmailError')
        assert.equal(error.code, 'NOT_CONFIGURED')
        return true
      },
    )

    // 成功路径响应信封（真实 HTTP + 真实服务）：/account/test 未配置时仍 200 返回结果对象。
    const tested = await app.call(API_ROUTES.accountTest, { method: 'POST', body: {} })
    assert.equal(tested.status, 200)
    assert.equal(tested.json.ok, true)
    assert.equal(typeof tested.json.result.ok, 'boolean')
    assert.equal(typeof tested.json.result.imap.ok, 'boolean')
    assert.equal(typeof tested.json.result.imap.message, 'string')
    assert.equal(typeof tested.json.result.smtp.ok, 'boolean')
    assert.equal(typeof tested.json.result.smtp.message, 'string')
  } finally {
    await app.close()
    restoreEnv()
  }
  assert.equal(app.host.routes.length, 0, '卸载后路由应撤销')
  assert.equal(app.host.skills.length, 0, '卸载后技能应撤销')
  assert.equal(app.host.included.length, 0, '卸载后 include 应撤销')
  assert.equal(app.host.listeners.get('tools/result')?.size ?? 0, 0, '卸载后 tools/result 监听应撤销')
})

test('授权码只进凭据服务：保存/读取/更新/清除都不回显，留空沿用旧值', async () => {
  const restoreEnv = snapshotEnv()
  const app = await boot()
  const secret = 'qq-auth-code-SECRET-abc123'
  try {
    // 初始保存：授权码写进凭据记录。
    const saved = await app.call(API_ROUTES.account, {
      method: 'POST',
      body: { address: 'user@qq.com', authCode: secret, displayName: '用户' },
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.ok, true)
    assert.equal(saved.json.account.configured, true)
    assert.equal(saved.json.account.address, 'user@qq.com')
    assert.equal(saved.json.account.displayName, '用户')
    assert.equal(saved.json.account.authCodeSet, true)
    assert.equal(saved.json.account.source, 'credentials')
    assert.ok(!saved.text.includes(secret), '保存响应不得包含授权码')
    assert.ok(!/"authCode"\s*:/.test(saved.text), '响应不得出现 authCode 字段')
    assert.equal(app.credentials.records.size, 1)
    const record = app.credentials.records.get('dsh-email/qq')
    assert.equal(record.kind, 'grant')
    assert.equal(record.payload.address, 'user@qq.com')
    assert.equal(record.payload.authCode, secret, '授权码应原样保存在凭据记录的 payload.authCode')
    assert.equal(record.payload.displayName, '用户')
    assert.equal(typeof record.payload.updatedAt, 'string')

    // 读取账户：安全视图无授权码。
    const summary = await app.call(API_ROUTES.account)
    assert.equal(summary.status, 200)
    assert.ok(!summary.text.includes(secret))
    assert.equal(summary.json.account.authCodeSet, true)
    assert.ok(!Object.hasOwn(summary.json.account, 'authCode'))

    // 只改显示名、授权码留空：沿用旧授权码。
    const renamed = await app.call(API_ROUTES.account, {
      method: 'POST',
      body: { address: 'user@qq.com', authCode: '', displayName: '新名字' },
    })
    assert.equal(renamed.status, 200)
    assert.equal(renamed.json.account.displayName, '新名字')
    assert.equal(renamed.json.account.authCodeSet, true)
    assert.ok(!renamed.text.includes(secret))
    assert.equal(app.credentials.records.get('dsh-email/qq').payload.authCode, secret, '留空应沿用旧授权码')

    // 完全不传 authCode 字段（更新地址）：仍沿用旧授权码。
    const addressChanged = await app.call(API_ROUTES.account, {
      method: 'POST',
      body: { address: 'other@qq.com' },
    })
    assert.equal(addressChanged.status, 200)
    assert.equal(addressChanged.json.account.address, 'other@qq.com')
    assert.equal(addressChanged.json.account.displayName, '新名字', '未传 displayName 应保留旧显示名')
    assert.equal(app.credentials.records.get('dsh-email/qq').payload.authCode, secret)

    // 未配置时首次保存必须给授权码。
    const cleared = await app.call(API_ROUTES.accountClear, { method: 'POST', body: {} })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.account.configured, false)
    assert.equal(app.credentials.records.size, 0, 'clear 应删除凭据记录')
    assert.ok(!cleared.text.includes(secret))

    const missingCode = await app.call(API_ROUTES.account, {
      method: 'POST',
      body: { address: 'user@qq.com' },
    })
    assert.equal(missingCode.status, 400)
    assert.equal(missingCode.json.ok, false)
    assert.equal(missingCode.json.error.code, 'INVALID_INPUT')
    assert.equal(app.credentials.records.size, 0)

    // 地址格式校验。
    const badAddress = await app.call(API_ROUTES.account, {
      method: 'POST',
      body: { address: '不是邮箱', authCode: secret },
    })
    assert.equal(badAddress.status, 400)
    assert.equal(badAddress.json.ok, false)
    assert.ok(!badAddress.text.includes(secret))

    // 所有日志都不含授权码。
    for (const entry of app.host.logs) {
      assert.ok(!JSON.stringify(entry).includes(secret), '日志不得包含授权码')
    }
  } finally {
    await app.close()
    restoreEnv()
  }
})

test('凭据服务报错时：回显给客户端的消息已脱敏，不含授权码', async () => {
  const restoreEnv = snapshotEnv()
  const app = await boot()
  const secret = 'qq-auth-code-LEAKCHECK-987'
  try {
    app.credentials.modifyRecord = async () => {
      throw new Error(`disk write failed while saving ${secret} (internal detail)`)
    }
    const failed = await app.call(API_ROUTES.account, {
      method: 'POST',
      body: { address: 'user@qq.com', authCode: secret },
    })
    assert.equal(failed.status, 500)
    assert.equal(failed.json.ok, false)
    assert.equal(failed.json.error.code, 'STORAGE_ERROR')
    assert.ok(!failed.text.includes(secret), '错误消息必须脱敏授权码')
    assert.ok(!failed.text.includes('stack'), '错误信封不含堆栈')
    for (const entry of app.host.logs) {
      assert.ok(!JSON.stringify(entry).includes(secret), '日志不得包含授权码')
    }
  } finally {
    await app.close()
    restoreEnv()
  }
})

test('环境变量回退：未保存凭据时使用 DSH_EMAIL_*；保存时留空授权码不把环境变量写进凭据', async () => {
  const restoreEnv = snapshotEnv()
  process.env.DSH_EMAIL_ADDRESS = 'env-user@qq.com'
  process.env.DSH_EMAIL_AUTH_CODE = 'env-auth-code-SECRET'
  process.env.DSH_EMAIL_DISPLAY_NAME = '环境用户'
  const app = await boot()
  try {
    const summary = await app.call(API_ROUTES.account)
    assert.equal(summary.status, 200)
    assert.equal(summary.json.account.configured, true)
    assert.equal(summary.json.account.address, 'env-user@qq.com')
    assert.equal(summary.json.account.displayName, '环境用户')
    assert.equal(summary.json.account.source, 'environment')
    assert.equal(summary.json.account.authCodeSet, true)
    assert.ok(!summary.text.includes('env-auth-code-SECRET'), '响应不得包含环境变量里的授权码')

    // 只保存显示名：不传授权码，成功且不复制环境变量里的授权码到凭据记录。
    const saved = await app.call(API_ROUTES.account, {
      method: 'POST',
      body: { address: 'env-user@qq.com', displayName: '面板名字' },
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.account.configured, true)
    assert.equal(saved.json.account.displayName, '面板名字')
    assert.equal(saved.json.account.source, 'environment')
    assert.ok(!saved.text.includes('env-auth-code-SECRET'))
    const record = app.credentials.records.get('dsh-email/qq')
    assert.equal(record.payload.authCode, '', '不应把环境变量授权码复制进凭据记录')
    assert.equal(typeof record.payload.updatedAt, 'string')

    // 清除已保存记录后仍由环境变量提供账户。
    const cleared = await app.call(API_ROUTES.accountClear, { method: 'POST', body: {} })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.json.account.configured, true)
    assert.equal(cleared.json.account.source, 'environment')
    assert.equal(app.credentials.records.size, 0)
    assert.ok(!cleared.text.includes('env-auth-code-SECRET'))
  } finally {
    await app.close()
    restoreEnv()
  }
})

test('真实 apply 注册的审批监听：仅发送/删除邮件（含批量）ask；完全权限免审批；其它工具放行', async () => {
  const restoreEnv = snapshotEnv()
  const host = createFakeHost({ ctx: { credentials: createFakeCredentials() } })
  apply(host.ctx)
  try {
    const listeners = [...(host.listeners.get('tools/pre-execute') ?? [])]
    assert.equal(listeners.length, 1, 'apply 应注册且只注册一个 pre-execute 监听')
    const listener = listeners[0]
    let nextCalls = 0
    const next = async () => {
      nextCalls += 1
      return { kind: 'allow' }
    }

    const send = await listener({ name: 'email_send', arguments: { to: 'a@qq.com', text: 'hi' } }, next)
    assert.equal(send.kind, 'ask')
    const batchSend = await listener(
      { name: 'email_send', arguments: { items: [{ to: 'a@qq.com', text: '1' }, { to: 'b@qq.com', text: '2' }] } },
      next,
    )
    assert.equal(batchSend.kind, 'ask')
    assert.match(batchSend.reason, /2 item\(s\)/)
    const del = await listener(
      { name: 'email_update_message', arguments: { folder: 'INBOX', uid: 1, action: 'delete' } },
      next,
    )
    assert.equal(del.kind, 'ask')
    const batchDel = await listener(
      {
        name: 'email_update_message',
        arguments: { items: [{ action: 'delete' }, { action: 'markRead' }, { action: 'delete' }] },
      },
      next,
    )
    assert.equal(batchDel.kind, 'ask')
    assert.match(batchDel.reason, /2 delete action\(s\) among 3 item\(s\)/)
    assert.equal(nextCalls, 0, '需要审批的调用不应直接放行')

    for (const [name, args] of [
      ['email_reply', { folder: 'INBOX', uid: 1, mode: 'reply' }],
      ['email_compose', { to: 'a@qq.com' }],
      ['email_update_message', { folder: 'INBOX', uid: 1, action: 'markRead' }],
      ['email_create_contact', { name: 'X' }],
      ['email_update_contact', { id: 'x' }],
      ['email_delete_contact', { id: 'x' }],
      ['email_read_message', { folder: 'INBOX', uid: 1 }],
    ]) {
      assert.deepEqual(await listener({ name, arguments: args }, next), { kind: 'allow' }, name)
    }
    assert.equal(nextCalls, 7)

    // DSH 完全权限：sandbox danger-full-access 且审批策略 never。
    host.services.set('sandboxPolicy', { resolve: () => ({ mode: 'danger-full-access' }) })
    host.services.set('approval', { config: { policy: 'ask' }, overrideOf: () => 'never' })
    const agent = fakeAgent()
    assert.deepEqual(
      await listener({ name: 'email_send', arguments: { to: 'a@qq.com', text: 'hi' }, agent }, next),
      { kind: 'allow' },
    )
    assert.deepEqual(
      await listener({ name: 'email_update_message', arguments: { folder: 'INBOX', uid: 1, action: 'delete' }, agent }, next),
      { kind: 'allow' },
    )
    assert.equal(nextCalls, 9)

    // 沙箱不满足时仍 ask。
    host.services.set('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
    assert.equal(
      (await listener({ name: 'email_send', arguments: { to: 'a@qq.com', text: 'hi' }, agent }, next)).kind,
      'ask',
    )
    // 无 Agent 时即使服务显示完全权限也不放行，且不读取权限服务。
    let resolveCalls = 0
    host.services.set('sandboxPolicy', {
      resolve: () => {
        resolveCalls += 1
        return { mode: 'danger-full-access' }
      },
    })
    assert.equal(
      (await listener({ name: 'email_send', arguments: { to: 'a@qq.com', text: 'hi' } }, next)).kind,
      'ask',
    )
    assert.equal(resolveCalls, 0)
  } finally {
    host.dispose()
    restoreEnv()
  }
})
