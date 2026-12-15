import test from 'node:test'
import assert from 'node:assert/strict'
import { AccountStore, createAccountStore, ACCOUNT_CREDENTIAL_KEY } from '../src/host/account.ts'
import { EmailError } from '../src/host/errors.ts'
import {
  ACCOUNT_RECORD_KEY,
  QQ_IMAP_HOST,
  QQ_IMAP_PORT,
  QQ_SMTP_HOST,
  QQ_SMTP_PORT,
} from '../src/protocol.ts'

class MemoryCredentialStore {
  constructor(initial = []) {
    this.records = new Map(initial)
    this.calls = []
    this.failRead = null
    this.failModify = null
    this.failDelete = null
  }

  async readRecord(key) {
    this.calls.push(['read', key])
    if (this.failRead) throw this.failRead
    return this.records.get(key)
  }

  async modifyRecord(key, mutate) {
    this.calls.push(['modify', key])
    if (this.failModify) throw this.failModify
    const current = this.records.get(key)
    const next = await mutate(current)
    if (next !== undefined) this.records.set(key, next)
    return next ?? current
  }

  async deleteRecord(key) {
    this.calls.push(['delete', key])
    if (this.failDelete) throw this.failDelete
    this.records.delete(key)
  }
}

const FIXED_NOW = () => new Date('2026-01-02T03:04:05.000Z')

test('未配置时账户摘要为空，永不出现授权码字段', async () => {
  const store = new MemoryCredentialStore()
  const accounts = createAccountStore({ credentials: store, env: {}, now: FIXED_NOW })
  const summary = await accounts.summary()
  assert.deepEqual(summary, {
    configured: false,
    address: '',
    displayName: '',
    authCodeSet: false,
    source: 'none',
    imapHost: QQ_IMAP_HOST,
    imapPort: QQ_IMAP_PORT,
    smtpHost: QQ_SMTP_HOST,
    smtpPort: QQ_SMTP_PORT,
  })
  assert.equal(QQ_IMAP_HOST, 'imap.qq.com')
  assert.equal(QQ_IMAP_PORT, 993)
  assert.equal(QQ_SMTP_HOST, 'smtp.qq.com')
  assert.equal(QQ_SMTP_PORT, 465)
  assert.equal(await accounts.resolve(), null)
  const serialized = JSON.stringify(summary)
  assert.equal(serialized.includes('"authCode"'), false)
  assert.equal(ACCOUNT_CREDENTIAL_KEY, ACCOUNT_RECORD_KEY)
})

test('保存账户写入 grant 记录，摘要不回显授权码，authCode 留空沿用旧值', async () => {
  const store = new MemoryCredentialStore()
  const accounts = new AccountStore({ credentials: store, env: {}, now: FIXED_NOW })
  const first = await accounts.save({ address: ' me@qq.com ', authCode: ' secret-auth-code-1 ', displayName: ' 我的邮箱 ' })
  assert.equal(first.configured, true)
  assert.equal(first.address, 'me@qq.com')
  assert.equal(first.displayName, '我的邮箱')
  assert.equal(first.authCodeSet, true)
  assert.equal(first.source, 'credentials')
  assert.equal(JSON.stringify(first).includes('secret-auth-code-1'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(first, 'authCode'), false)

  const record = store.records.get(ACCOUNT_RECORD_KEY)
  assert.equal(record.kind, 'grant')
  assert.deepEqual(record.payload, {
    address: 'me@qq.com',
    authCode: 'secret-auth-code-1',
    displayName: '我的邮箱',
    updatedAt: '2026-01-02T03:04:05.000Z',
  })

  const second = await accounts.save({ address: 'me@qq.com', authCode: '   ', displayName: '新名字' })
  assert.equal(second.displayName, '新名字')
  assert.equal(JSON.stringify(second).includes('secret-auth-code-1'), false)
  assert.equal(store.records.get(ACCOUNT_RECORD_KEY).payload.authCode, 'secret-auth-code-1')
  assert.equal(store.records.get(ACCOUNT_RECORD_KEY).payload.displayName, '新名字')

  // displayName 省略时保留旧值
  const third = await accounts.save({ address: 'me@qq.com' })
  assert.equal(third.displayName, '新名字')
  assert.equal(store.records.get(ACCOUNT_RECORD_KEY).payload.authCode, 'secret-auth-code-1')

  const resolved = await accounts.resolve()
  assert.equal(resolved.address, 'me@qq.com')
  assert.equal(resolved.authCode, 'secret-auth-code-1')
  assert.equal(resolved.source, 'credentials')
})

test('首次保存没有授权码且无环境变量时拒绝，已有环境变量时可保存地址而不复制秘密', async () => {
  const emptyStore = new MemoryCredentialStore()
  const none = new AccountStore({ credentials: emptyStore, env: {}, now: FIXED_NOW })
  await assert.rejects(
    () => none.save({ address: 'me@qq.com', authCode: '' }),
    error => error instanceof EmailError && error.code === 'INVALID_INPUT' && /授权码/.test(error.message),
  )
  assert.equal(emptyStore.records.size, 0)

  const envStore = new MemoryCredentialStore()
  const envAccounts = new AccountStore({
    credentials: envStore,
    env: { DSH_EMAIL_ADDRESS: 'env@qq.com', DSH_EMAIL_AUTH_CODE: 'env-code-999', DSH_EMAIL_DISPLAY_NAME: '环境用户' },
    now: FIXED_NOW,
  })
  const saved = await envAccounts.save({ address: 'saved@qq.com', displayName: '保存用户' })
  assert.equal(saved.address, 'saved@qq.com')
  assert.equal(saved.source, 'environment')
  assert.equal(saved.authCodeSet, true)
  const payload = envStore.records.get(ACCOUNT_RECORD_KEY).payload
  assert.equal(payload.authCode, '')
  assert.equal(JSON.stringify(payload).includes('env-code-999'), false)
  assert.equal((await envAccounts.resolve()).authCode, 'env-code-999')
})

test('环境变量回退可独立提供账户；凭据记录完整时来源为 credentials', async () => {
  const store = new MemoryCredentialStore()
  const accounts = new AccountStore({
    credentials: store,
    env: {
      DSH_EMAIL_ADDRESS: 'env@qq.com',
      DSH_EMAIL_AUTH_CODE: 'env-secret-code',
      DSH_EMAIL_DISPLAY_NAME: '环境显示名',
    },
    now: FIXED_NOW,
  })
  const summary = await accounts.summary()
  assert.equal(summary.configured, true)
  assert.equal(summary.source, 'environment')
  assert.equal(summary.address, 'env@qq.com')
  assert.equal(summary.displayName, '环境显示名')
  assert.equal(summary.authCodeSet, true)
  assert.equal(JSON.stringify(summary).includes('env-secret-code'), false)

  store.records.set(ACCOUNT_RECORD_KEY, {
    kind: 'grant',
    payload: { address: 'cred@qq.com', authCode: 'cred-secret-code', displayName: '', updatedAt: '2026-01-01T00:00:00.000Z' },
  })
  const preferred = await accounts.summary()
  assert.equal(preferred.address, 'cred@qq.com')
  assert.equal(preferred.source, 'credentials')
  // 记录里 displayName 为空时回退环境变量
  assert.equal(preferred.displayName, '环境显示名')
})

test('clear 删除记录，环境变量回退仍可生效；非法输入与存储错误归一成 EmailError', async () => {
  const store = new MemoryCredentialStore()
  const accounts = new AccountStore({ credentials: store, env: {}, now: FIXED_NOW })
  await accounts.save({ address: 'me@qq.com', authCode: 'secret-auth-code-2' })
  const cleared = await accounts.clear()
  assert.equal(cleared.configured, false)
  assert.equal(cleared.source, 'none')
  assert.equal(store.records.size, 0)
  assert.ok(store.calls.some(([operation, key]) => operation === 'delete' && key === ACCOUNT_RECORD_KEY))

  await assert.rejects(
    () => accounts.save({ address: 'not-an-address', authCode: 'x' }),
    error => error instanceof EmailError && error.code === 'INVALID_INPUT',
  )
  await assert.rejects(
    () => accounts.save({ address: '', authCode: 'x' }),
    error => error instanceof EmailError && error.code === 'INVALID_INPUT',
  )

  store.failModify = new Error('disk is read-only; pass secret-auth-code-3 leaked')
  await assert.rejects(
    () => accounts.save({ address: 'me@qq.com', authCode: 'secret-auth-code-3' }),
    error => {
      assert.ok(error instanceof EmailError)
      assert.equal(error.code, 'STORAGE_ERROR')
      assert.equal(error.message.includes('secret-auth-code-3'), false)
      return true
    },
  )
  store.failDelete = new Error('boom')
  await assert.rejects(
    () => accounts.clear(),
    error => error instanceof EmailError && error.code === 'STORAGE_ERROR',
  )
})

test('损坏的凭据记录被视为未配置而不是崩溃', async () => {
  const store = new MemoryCredentialStore()
  store.records.set(ACCOUNT_RECORD_KEY, { kind: 'grant', payload: 'garbage' })
  const accounts = new AccountStore({ credentials: store, env: {}, now: FIXED_NOW })
  const summary = await accounts.summary()
  assert.equal(summary.configured, false)
  assert.equal(summary.source, 'none')
  assert.equal(await accounts.resolve(), null)
})
