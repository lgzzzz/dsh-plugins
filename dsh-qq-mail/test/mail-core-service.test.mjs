import test from 'node:test'
import assert from 'node:assert/strict'
import { createMailService } from '../src/host/mail-service.ts'
import { EmailError } from '../src/host/errors.ts'
import { isSelectableMailbox, pickFolderPath } from '../src/host/folders.ts'
import { parseRawMail } from '../src/host/mime.ts'
import { ACCOUNT_RECORD_KEY } from '../src/protocol.ts'

// ---------------------------------------------------------------------------
// 假凭据库 / 假 IMAP / 假 SMTP
// ---------------------------------------------------------------------------

class MemoryCredentialStore {
  constructor() {
    this.records = new Map()
  }

  async readRecord(key) {
    return this.records.get(key)
  }

  async modifyRecord(key, mutate) {
    const current = this.records.get(key)
    const next = await mutate(current)
    if (next !== undefined) this.records.set(key, next)
    return next ?? current
  }

  async deleteRecord(key) {
    this.records.delete(key)
  }
}

const b64 = value => Buffer.from(value).toString('base64')
const encodeWord = value => `=?UTF-8?B?${b64(value)}?=`

function countUnseen(folder) {
  let count = 0
  for (const message of folder.messages.values()) {
    if (!message.flags.has('\\Seen')) count += 1
  }
  return count
}

function parseUidList(range) {
  if (Array.isArray(range)) return range.map(Number)
  if (typeof range === 'number') return [range]
  const out = []
  for (const part of String(range).split(',')) {
    const [start, end] = part.split(':').map(Number)
    if (Number.isFinite(end)) for (let uid = start; uid <= end; uid += 1) out.push(uid)
    else if (Number.isFinite(start)) out.push(start)
  }
  return out
}

function parseSeqRange(range, list) {
  if (Array.isArray(range)) return range.map(n => list[n - 1]).filter(Boolean)
  const text = String(range)
  if (text === '1:*') return [...list]
  if (text === '*') return list.length > 0 ? [list[list.length - 1]] : []
  const match = /^(\d+):(\d+|\*)$/.exec(text)
  if (match) {
    const start = Math.max(1, Number(match[1]))
    const end = match[2] === '*' ? list.length : Math.min(list.length, Number(match[2]))
    if (start > end) return []
    return list.slice(start - 1, end)
  }
  const index = Number(text)
  return Number.isFinite(index) && list[index - 1] ? [list[index - 1]] : []
}

function messageMatchesNeedle(message, needle) {
  if (!needle) return true
  const envelope = message.envelope ?? {}
  const subject = String(envelope.subject ?? '').toLowerCase()
  if (subject.includes(needle)) return true
  for (const entry of [...(envelope.from ?? []), ...(envelope.to ?? [])]) {
    if (String(entry.name ?? '').toLowerCase().includes(needle)) return true
    if (String(entry.address ?? '').toLowerCase().includes(needle)) return true
  }
  return String(message.bodyText ?? '').toLowerCase().includes(needle)
}

class FakeImap {
  constructor(config) {
    this.config = config
    this.usable = false
    this.mailbox = false
    this.listeners = new Map()
    this.folders = new Map()
    this.selected = null
    this.calls = []
    this.appendCalls = []
    this.moveCalls = []
    this.deleteCalls = []
    this.connectCount = 0
    this.logoutCount = 0
    this.closeCount = 0
    this.connectError = null
    this.listStatusMode = 'ok'
    this.listDelayMs = 0
    this.searchHandler = null
    this.searchResult = undefined
    this.failFetch = null
    this.appendError = null
    this.deleteError = null
    this.moveError = null
    this.flagAddReturnsFalse = false
    this.omitAppendUid = false
    this.omitAppendUidAndSeq = false
    this.appendUidOnly = false
    this.appendUidValidity = undefined
    this.mailboxUidValidity = 7n
    this.appendReturnsFalse = false
    this.logoutImpl = null
    this.statusThrowFor = new Set()
    this.moveMissingReturnsFalse = false
    this.omitMoveUid = false
    this.activeOps = 0
    this.maxActiveOps = 0
  }

  on(event, listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, [])
    this.listeners.get(event).push(listener)
    return this
  }

  emit(event, ...args) {
    for (const listener of this.listeners.get(event) ?? []) listener(...args)
  }

  async enter() {
    this.activeOps += 1
    this.maxActiveOps = Math.max(this.maxActiveOps, this.activeOps)
    if (this.listDelayMs > 0) await new Promise(resolve => setTimeout(resolve, this.listDelayMs))
  }

  exit() {
    this.activeOps -= 1
  }

  addFolder(path, options = {}) {
    const folder = {
      path,
      name: options.name ?? path,
      delimiter: options.delimiter ?? '/',
      specialUse: options.specialUse,
      flags: new Set(options.flags ?? []),
      uidNext: options.uidNext ?? 1,
      messages: new Map(),
    }
    this.folders.set(path, folder)
    return folder
  }

  addMessage(path, message) {
    const folder = this.folders.get(path)
    if (!folder) throw new Error(`no folder ${path}`)
    const uid = message.uid ?? folder.uidNext
    folder.uidNext = Math.max(folder.uidNext, uid + 1)
    const full = {
      uid,
      flags: new Set(message.flags ?? []),
      envelope: message.envelope,
      internalDate: message.internalDate ?? new Date('2024-01-01T00:00:00.000Z'),
      size: message.size ?? (message.source ? message.source.length : 100),
      bodyStructure: message.bodyStructure,
      source: message.source,
      bodyText: message.bodyText,
    }
    folder.messages.set(uid, full)
    return uid
  }

  messages(path) {
    return [...this.folders.get(path).messages.values()].sort((a, b) => a.uid - b.uid)
  }

  selectedFolder() {
    if (!this.selected) {
      const error = new Error('No mailbox selected')
      error.code = 'NoMailboxSelected'
      throw error
    }
    return this.folders.get(this.selected)
  }

  async connect() {
    this.calls.push('connect')
    this.connectCount += 1
    if (this.connectError) throw this.connectError
    this.usable = true
  }

  async logout() {
    this.calls.push('logout')
    this.logoutCount += 1
    if (typeof this.logoutImpl === 'function') {
      await this.logoutImpl()
      return
    }
    this.usable = false
    this.selected = null
    this.mailbox = false
    this.emit('close')
  }

  close() {
    this.calls.push('close')
    this.closeCount += 1
    this.usable = false
    this.selected = null
    this.mailbox = false
  }

  async list(options) {
    this.calls.push(['list', options])
    if (options?.statusQuery && this.listStatusMode === 'error') {
      const error = new Error('LIST-STATUS not supported')
      error.responseStatus = 'BAD'
      throw error
    }
    await this.enter()
    try {
      const entries = []
      for (const folder of this.folders.values()) {
        const entry = {
          path: folder.path,
          name: folder.name,
          delimiter: folder.delimiter,
          specialUse: folder.specialUse,
          flags: new Set(folder.flags),
        }
        if (options?.statusQuery && this.listStatusMode !== 'omit') {
          entry.status = { messages: folder.messages.size, unseen: countUnseen(folder) }
        }
        entries.push(entry)
      }
      return entries
    } finally {
      this.exit()
    }
  }

  async status(path, query) {
    this.calls.push(['status', path, query])
    if (this.statusThrowFor.has(path)) throw new Error(`STATUS failed: ${path}`)
    const folder = this.folders.get(path)
    if (!folder) return false
    return { path, messages: folder.messages.size, unseen: countUnseen(folder) }
  }

  async getMailboxLock(path) {
    this.calls.push(['lock', path])
    const folder = this.folders.get(path)
    if (!folder) {
      const error = new Error(`Mailbox doesn't exist: ${path}`)
      error.mailboxMissing = true
      throw error
    }
    this.selected = path
    this.mailbox = { exists: folder.messages.size, uidValidity: this.mailboxUidValidity }
    let released = false
    return {
      path,
      release: () => {
        if (released) return
        released = true
        if (this.selected === path) {
          this.selected = null
          this.mailbox = false
        }
      },
    }
  }

  project(message, query) {
    const out = { uid: message.uid }
    if (query?.flags) out.flags = new Set(message.flags)
    if (query?.envelope) out.envelope = message.envelope
    if (query?.internalDate) out.internalDate = message.internalDate
    if (query?.size) out.size = message.size
    if (query?.bodyStructure && message.bodyStructure !== undefined) out.bodyStructure = message.bodyStructure
    if (query?.source && message.source !== undefined) out.source = message.source
    return out
  }

  async fetchOne(seq, query, options) {
    this.calls.push(['fetchOne', seq, query, options])
    if (this.failFetch) {
      const error = this.failFetch
      this.failFetch = null
      throw error
    }
    const folder = this.selectedFolder()
    const list = this.messages(folder.path)
    let message
    if (options?.uid) message = folder.messages.get(Number(seq))
    else if (seq === '*') message = list[list.length - 1]
    else message = list[Number(seq) - 1]
    if (!message) return false
    return this.project(message, query ?? {})
  }

  async *fetch(range, query, options) {
    this.calls.push(['fetch', range, query, options])
    if (this.failFetch) {
      const error = this.failFetch
      this.failFetch = null
      throw error
    }
    await this.enter()
    try {
      const folder = this.selectedFolder()
      const list = this.messages(folder.path)
      let picked
      if (options?.uid) {
        const wanted = new Set(parseUidList(range))
        picked = list.filter(message => wanted.has(message.uid))
      } else {
        picked = parseSeqRange(range, list)
      }
      for (const message of picked) yield this.project(message, query ?? {})
    } finally {
      this.exit()
    }
  }

  async search(query, options) {
    this.calls.push(['search', query, options])
    if (typeof this.searchHandler === 'function') return this.searchHandler(query, options, this)
    if (this.searchResult !== undefined) return this.searchResult
    const folder = this.selectedFolder()
    let list = this.messages(folder.path)
    if (query?.seen === false) list = list.filter(message => !message.flags.has('\\Seen'))
    if (Array.isArray(query?.or)) {
      const needle = String(query.or.find(clause => typeof clause.subject === 'string')?.subject ?? '').toLowerCase()
      list = list.filter(message => messageMatchesNeedle(message, needle))
    }
    return list.map(message => message.uid)
  }

  async append(path, content, flags, idate) {
    const raw = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(String(content))
    this.appendCalls.push({ path, raw, flags: [...(flags ?? [])], idate })
    this.calls.push(['append', path, flags])
    if (this.appendError) {
      const error = this.appendError
      this.appendError = null
      throw error
    }
    if (this.appendReturnsFalse) return false
    const folder = this.folders.get(path)
    if (!folder) {
      const error = new Error(`NONEXISTENT mailbox ${path}`)
      error.mailboxMissing = true
      throw error
    }
    const uid = folder.uidNext
    folder.uidNext += 1
    folder.messages.set(uid, {
      uid,
      flags: new Set(flags ?? []),
      envelope: undefined,
      internalDate: idate,
      size: raw.length,
      bodyStructure: undefined,
      source: raw,
      bodyText: undefined,
    })
    if (this.omitAppendUidAndSeq) return {}
    if (this.omitAppendUid) {
      return {
        seq: folder.messages.size,
        ...(this.appendUidValidity === undefined ? {} : { uidValidity: this.appendUidValidity }),
      }
    }
    if (this.appendUidOnly) return { uid }
    return { uid, uidValidity: 1n }
  }

  targetMessage(folder, range, options) {
    if (options?.uid) {
      const uid = Array.isArray(range) ? Number(range[0]) : Number(range)
      return folder.messages.get(uid)
    }
    const list = this.messages(folder.path)
    return parseSeqRange(range, list)[0]
  }

  async messageFlagsAdd(range, flags, options) {
    this.calls.push(['flagsAdd', range, flags, options])
    if (this.flagAddReturnsFalse) return false
    const folder = this.selectedFolder()
    const message = this.targetMessage(folder, range, options)
    if (message) for (const flag of flags) message.flags.add(flag)
    return true
  }

  async messageFlagsRemove(range, flags, options) {
    this.calls.push(['flagsRemove', range, flags, options])
    const folder = this.selectedFolder()
    const message = this.targetMessage(folder, range, options)
    if (message) for (const flag of flags) message.flags.delete(flag)
    return true
  }

  async messageDelete(range, options) {
    this.deleteCalls.push({ range, options })
    this.calls.push(['delete', range, options])
    if (this.deleteError) {
      const error = this.deleteError
      this.deleteError = null
      throw error
    }
    const folder = this.selectedFolder()
    if (options?.uid) folder.messages.delete(Number(range))
    return true
  }

  async messageMove(range, destination, options) {
    this.moveCalls.push({ range, destination, options })
    this.calls.push(['move', range, destination, options])
    if (this.moveError) {
      const error = this.moveError
      this.moveError = null
      throw error
    }
    const source = this.selectedFolder()
    const dest = this.folders.get(destination)
    if (!dest) {
      if (this.moveMissingReturnsFalse) return false
      const error = new Error(`NONEXISTENT mailbox ${destination}`)
      error.mailboxMissing = true
      error.responseText = `NONEXISTENT ${destination}`
      throw error
    }
    const uid = Number(range)
    const message = source.messages.get(uid)
    if (!message) return { uidMap: new Map() }
    source.messages.delete(uid)
    const newUid = dest.uidNext
    dest.uidNext += 1
    dest.messages.set(newUid, { ...message, uid: newUid, flags: new Set(message.flags) })
    return this.omitMoveUid ? {} : { uidMap: new Map([[uid, newUid]]) }
  }
}

class FakeSmtp {
  constructor(config) {
    this.config = config
    this.sent = []
    this.verifyCount = 0
    this.closeCount = 0
    this.verifyError = null
    this.sendError = null
    this.sendInfo = null
  }

  async sendMail(message) {
    if (this.sendError) throw this.sendError
    const raw = Buffer.isBuffer(message.raw) ? Buffer.from(message.raw) : Buffer.from(String(message.raw))
    this.sent.push({ envelope: structuredClone(message.envelope), raw })
    if (this.sendInfo) return this.sendInfo
    return { accepted: [...message.envelope.to], rejected: [], response: '250 2.0.0 OK queued' }
  }

  async verify() {
    this.verifyCount += 1
    if (this.verifyError) throw this.verifyError
    return true
  }

  close() {
    this.closeCount += 1
  }
}

const STORED_ACCOUNT = {
  kind: 'grant',
  payload: {
    address: 'me@qq.com',
    authCode: 'auth-secret-code-1',
    displayName: '我',
    updatedAt: '2026-01-01T00:00:00.000Z',
  },
}

function createHarness(options = {}) {
  const store = new MemoryCredentialStore()
  if (options.account !== false) store.records.set(ACCOUNT_RECORD_KEY, structuredClone(STORED_ACCOUNT))
  const state = { imaps: [], smtps: [], warnings: [], imapConfigs: [], smtpConfigs: [] }
  // 先建好「主」假连接，测试可以在第一次操作前就往里塞文件夹；factory 被调用时才把它
  // 挂进 state，之后重连会创建新的实例。
  const primaryImap = new FakeImap({})
  const primarySmtp = new FakeSmtp({})
  let primaryImapUsed = false
  let primarySmtpUsed = false
  const service = createMailService({
    credentials: store,
    env: options.env ?? {},
    now: options.now ?? (() => new Date('2026-01-02T03:04:05.000Z')),
    onWarn: message => state.warnings.push(message),
    idleTimeoutMs: options.idleTimeoutMs ?? 60_000,
    ...(options.logoutTimeoutMs === undefined ? {} : { logoutTimeoutMs: options.logoutTimeoutMs }),
    ...(options.maxInboundMessageBytes === undefined ? {} : { maxInboundMessageBytes: options.maxInboundMessageBytes }),
    ...(options.searchFallbackMaxMessages === undefined ? {} : { searchFallbackMaxMessages: options.searchFallbackMaxMessages }),
    ...(options.searchFallbackMaxSourceBytes === undefined ? {} : { searchFallbackMaxSourceBytes: options.searchFallbackMaxSourceBytes }),
    imapFactory: config => {
      let imap
      if (!primaryImapUsed) {
        primaryImapUsed = true
        primaryImap.config = config
        imap = primaryImap
      } else {
        imap = new FakeImap(config)
        // 重连后的新连接继承主连接里预置的文件夹 / 邮件，模拟服务器端数据仍在。
        for (const folder of primaryImap.folders.values()) {
          const copy = imap.addFolder(folder.path, {
            name: folder.name,
            delimiter: folder.delimiter,
            specialUse: folder.specialUse,
            flags: [...folder.flags],
            uidNext: folder.uidNext,
          })
          for (const message of folder.messages.values()) {
            copy.messages.set(message.uid, { ...message, flags: new Set(message.flags) })
          }
        }
      }
      state.imaps.push(imap)
      state.imapConfigs.push(config)
      return imap
    },
    smtpFactory: config => {
      let smtp
      if (!primarySmtpUsed) {
        primarySmtpUsed = true
        primarySmtp.config = config
        smtp = primarySmtp
      } else {
        smtp = new FakeSmtp(config)
      }
      state.smtps.push(smtp)
      state.smtpConfigs.push(config)
      return smtp
    },
  })
  return {
    service,
    store,
    state,
    get imap() {
      return state.imaps.at(-1) ?? primaryImap
    },
    get smtp() {
      return state.smtps.at(-1) ?? primarySmtp
    },
  }
}

async function expectEmailError(promise, code, status) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof EmailError, `expected EmailError, got ${String(error)}`)
    assert.equal(error.code, code)
    if (status !== undefined) assert.equal(error.status, status)
    return true
  })
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

function plainMime({ from, to, subject, text, messageId, date, inReplyTo, references }) {
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    ...(date ? [`Date: ${date}`] : []),
    ...(messageId ? [`Message-ID: ${messageId}`] : []),
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []),
    ...(references ? [`References: ${references}`] : []),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    text,
  ].join('\r\n')
}

function richMime({ replyTo = 'reply@example.com' } = {}) {
  const attachmentName = encodeWord('说明.txt')
  return [
    `From: ${encodeWord('张三')} <sender@example.com>`,
    'To: me@qq.com, other@example.com',
    `Cc: ${encodeWord('抄送人')} <cc@example.com>`,
    ...(replyTo ? [`Reply-To: ${replyTo}`] : []),
    `Subject: ${encodeWord('测试主题')}`,
    'Date: Tue, 02 Jan 2024 03:04:05 +0000',
    'Message-ID: <orig@example.com>',
    'In-Reply-To: <parent@example.com>',
    'References: <root@example.com> <parent@example.com>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="mix"',
    '',
    '--mix',
    'Content-Type: multipart/related; boundary="rel"',
    '',
    '--rel',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    '<p onclick="evil()">你好 <a href="javascript:alert(1)">bad</a> <a href="https://example.com">good</a></p><img src="cid:pic1@x">',
    '--rel',
    'Content-Type: image/png; name="pic.png"',
    'Content-Transfer-Encoding: base64',
    'Content-ID: <pic1@x>',
    'Content-Disposition: inline; filename="pic.png"',
    '',
    'iVBORw0KGgo=',
    '--rel--',
    '--mix',
    `Content-Type: text/plain; name="${attachmentName}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${attachmentName}"`,
    '',
    b64('附件正文'),
    '--mix--',
    '',
  ].join('\r\n')
}

function envelope({ subject = '', from = [{ name: '发件人', address: 'sender@example.com' }], to = [{ name: '', address: 'me@qq.com' }], date = new Date('2024-01-02T03:04:05.000Z') } = {}) {
  return { subject, from, to, date }
}

// ---------------------------------------------------------------------------
// 未配置 / 连接测试
// ---------------------------------------------------------------------------

test('未配置账户时所有操作抛 NOT_CONFIGURED，摘要不泄露授权码', async () => {
  const h = createHarness({ account: false })
  const summary = await h.service.accountSummary()
  assert.equal(summary.configured, false)
  assert.equal(summary.source, 'none')
  assert.equal(JSON.stringify(summary).includes('authCode"'), false)
  assert.equal(h.state.imaps.length, 0)
  await expectEmailError(h.service.listFolders(), 'NOT_CONFIGURED', 400)
  await expectEmailError(h.service.listMessages({}), 'NOT_CONFIGURED', 400)
  await expectEmailError(h.service.readMessage('INBOX', 1), 'NOT_CONFIGURED', 400)
  await expectEmailError(h.service.send({ to: 'a@example.com', text: 'hi' }), 'NOT_CONFIGURED', 400)
  assert.equal(h.state.imaps.length, 0)
})

test('testConnection：分别报告 IMAP / SMTP，使用 QQ 固定地址与账户授权码，错误不泄露授权码', async () => {
  const h = createHarness()
  const ok = await h.service.testConnection()
  assert.equal(ok.ok, true)
  assert.equal(ok.imap.ok, true)
  assert.equal(ok.smtp.ok, true)
  assert.match(ok.imap.message, /成功/)
  assert.match(ok.smtp.message, /成功/)
  assert.deepEqual(h.state.imapConfigs[0], {
    host: 'imap.qq.com',
    port: 993,
    secure: true,
    user: 'me@qq.com',
    pass: 'auth-secret-code-1',
  })
  assert.deepEqual(h.state.smtpConfigs[0], {
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    user: 'me@qq.com',
    pass: 'auth-secret-code-1',
  })
  assert.ok(h.imap.logoutCount >= 1)
  assert.ok(h.smtp.closeCount >= 1)
  // 测试连接不使用池化连接
  const before = h.state.imaps.length
  await h.service.listFolders()
  assert.equal(h.state.imaps.length, before + 1)

  const failing = createHarness()
  failing.imap.connectError = Object.assign(new Error('AUTHENTICATIONFAILED auth-secret-code-1'), { authenticationFailed: true })
  failing.smtp.verifyError = Object.assign(new Error('535 auth failed for auth-secret-code-1'), { code: 'EAUTH', responseCode: 535 })
  const bad = await failing.service.testConnection()
  assert.equal(bad.ok, false)
  assert.equal(bad.imap.ok, false)
  assert.equal(bad.smtp.ok, false)
  assert.equal(bad.imap.message.includes('auth-secret-code-1'), false)
  assert.equal(bad.smtp.message.includes('auth-secret-code-1'), false)
  assert.match(bad.imap.message, /授权码/)
  assert.match(bad.smtp.message, /授权码/)

  const unconfigured = createHarness({ account: false })
  const missing = await unconfigured.service.testConnection()
  assert.equal(missing.ok, false)
  assert.equal(missing.imap.ok, false)
  assert.equal(missing.smtp.ok, false)
  assert.equal(unconfigured.state.imaps.length, 0)

  await expectEmailError(h.service.testConnection({ address: 'not-an-email', authCode: '' }), 'INVALID_INPUT', 400)
  await expectEmailError(unconfigured.service.testConnection({ address: 'me@qq.com', authCode: '   ' }), 'INVALID_INPUT', 400)

  // 传入表单值时：授权码留空沿用旧值；填新值时使用新值
  const keepOld = await h.service.testConnection({ address: 'other@qq.com', authCode: '' })
  assert.equal(keepOld.ok, true)
  assert.equal(h.state.imapConfigs.at(-1).user, 'other@qq.com')
  assert.equal(h.state.imapConfigs.at(-1).pass, 'auth-secret-code-1')
  const newCode = await h.service.testConnection({ address: 'new@qq.com', authCode: 'new-auth-code' })
  assert.equal(newCode.ok, true)
  assert.equal(h.state.imapConfigs.at(-1).pass, 'new-auth-code')
  assert.equal(JSON.stringify(newCode).includes('new-auth-code'), false)
})

// ---------------------------------------------------------------------------
// 文件夹
// ---------------------------------------------------------------------------

function seedFolders(imap) {
  imap.addFolder('INBOX', { specialUse: '\\Inbox', flags: ['\\Inbox'] })
  imap.addFolder('Sent Messages', { name: 'Sent Messages' })
  imap.addFolder('Drafts', { specialUse: '\\Drafts' })
  imap.addFolder('Deleted Messages', { name: 'Deleted Messages' })
  imap.addFolder('Junk', { specialUse: '\\Junk' })
  imap.addFolder('Archive', { specialUse: '\\Archive' })
  imap.addFolder('Custom', { name: 'Custom' })
  imap.addFolder('Alpha', { name: 'Alpha' })
  for (let i = 1; i <= 4; i += 1) {
    imap.addMessage('INBOX', { uid: i, flags: i === 1 ? [] : ['\\Seen'], envelope: envelope({ subject: `inbox ${i}` }) })
  }
  imap.addMessage('Sent Messages', { uid: 1, flags: ['\\Seen'], envelope: envelope({ subject: 's1' }) })
  imap.addMessage('Drafts', { uid: 1, flags: ['\\Draft'], envelope: envelope({ subject: 'd1' }) })
  imap.addMessage('Deleted Messages', { uid: 1, flags: ['\\Seen'], envelope: envelope({ subject: 't1' }) })
  imap.addMessage('Junk', { uid: 1, flags: [], envelope: envelope({ subject: 'j1' }) })
  imap.addMessage('Custom', { uid: 1, flags: [], envelope: envelope({ subject: 'c1' }) })
  imap.addMessage('Custom', { uid: 2, flags: [], envelope: envelope({ subject: 'c2' }) })
  imap.addMessage('Custom', { uid: 3, flags: ['\\Seen'], envelope: envelope({ subject: 'c3' }) })
}

test('listFolders：按用途固定排序、含未读/总数，优先 LIST-STATUS，失败时降级逐文件夹 STATUS', async () => {
  const h = createHarness()
  seedFolders(h.imap)
  const folders = await h.service.listFolders()
  assert.deepEqual(folders.map(folder => folder.path), [
    'INBOX', 'Drafts', 'Sent Messages', 'Deleted Messages', 'Junk', 'Archive', 'Alpha', 'Custom',
  ])
  assert.deepEqual(folders.map(folder => folder.role), [
    'inbox', 'drafts', 'sent', 'trash', 'junk', 'archive', 'other', 'other',
  ])
  const inbox = folders[0]
  assert.equal(inbox.name, 'INBOX')
  assert.equal(inbox.delimiter, '/')
  assert.equal(inbox.total, 4)
  assert.equal(inbox.unread, 1)
  assert.equal(folders.find(folder => folder.path === 'Sent Messages').unread, 0)
  assert.equal(folders.find(folder => folder.path === 'Custom').total, 3)
  assert.equal(folders.find(folder => folder.path === 'Custom').unread, 2)
  const listCall = h.imap.calls.find(call => Array.isArray(call) && call[0] === 'list')
  assert.deepEqual(listCall[1], { statusQuery: { messages: true, unseen: true } })
  assert.equal(h.imap.calls.some(call => Array.isArray(call) && call[0] === 'status'), false)

  // 服务器忽略 statusQuery：退化为逐文件夹 STATUS
  const omit = createHarness()
  seedFolders(omit.imap)
  omit.imap.listStatusMode = 'omit'
  const omitFolders = await omit.service.listFolders()
  assert.equal(omitFolders.find(folder => folder.path === 'INBOX').unread, 1)
  assert.ok(omit.imap.calls.some(call => Array.isArray(call) && call[0] === 'status'))

  // 服务器拒绝 LIST-STATUS：退回普通 LIST 再 STATUS
  const errorH = createHarness()
  seedFolders(errorH.imap)
  errorH.imap.listStatusMode = 'error'
  const errorFolders = await errorH.service.listFolders()
  assert.equal(errorFolders.length, 8)
  assert.equal(errorH.imap.calls.filter(call => Array.isArray(call) && call[0] === 'list').length, 2)
  assert.equal(errorH.imap.calls.filter(call => Array.isArray(call) && call[0] === 'status').length, 8)
})

test('连接惰性建立、复用、空闲自动断开并重连；close 幂等', async () => {
  const h = createHarness({ idleTimeoutMs: 25 })
  seedFolders(h.imap)
  assert.equal(h.state.imaps.length, 0)
  await h.service.listFolders()
  assert.equal(h.state.imaps.length, 1)
  assert.equal(h.imap.connectCount, 1)
  await h.service.listFolders()
  assert.equal(h.state.imaps.length, 1)
  assert.equal(h.imap.connectCount, 1)

  await delay(80)
  assert.ok(h.imap.logoutCount >= 1)
  assert.equal(h.imap.usable, false)
  await h.service.listFolders()
  assert.equal(h.state.imaps.length, 2)
  assert.ok(h.state.imaps[1].connectCount === 1)

  await h.service.close()
  await h.service.close()
  assert.equal(h.state.imaps[1].logoutCount, 1)
})

test('IMAP 操作串行执行', async () => {
  const h = createHarness()
  seedFolders(h.imap)
  h.imap.listDelayMs = 15
  const [a, b, c] = await Promise.all([
    h.service.listFolders(),
    h.service.listFolders(),
    h.service.listMessages({ folder: 'INBOX' }),
  ])
  assert.equal(a.length, 8)
  assert.equal(b.length, 8)
  assert.equal(c.total, 4)
  assert.equal(h.imap.maxActiveOps, 1)
  assert.equal(h.state.imaps.length, 1)
})

// ---------------------------------------------------------------------------
// 列表
// ---------------------------------------------------------------------------

function seedInbox(imap) {
  imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  const attachStructure = { type: 'multipart/mixed', childNodes: [
    { type: 'text/plain', disposition: undefined },
    { type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'a.pdf' }, parameters: { name: 'a.pdf' } },
  ] }
  const inlineStructure = { type: 'multipart/related', childNodes: [
    { type: 'text/html', disposition: undefined },
    { type: 'image/png', disposition: 'inline', parameters: { name: 'pic.png' }, id: '<pic@x>' },
  ] }
  const filenameStructure = { type: 'multipart/mixed', childNodes: [
    { type: 'text/plain' },
    { type: 'application/octet-stream', parameters: { name: 'doc.bin' } },
  ] }
  imap.addMessage('INBOX', {
    uid: 1,
    flags: ['\\Seen'],
    envelope: envelope({ subject: 'one', from: [{ name: 'One', address: 'one@example.com' }], date: new Date('2024-01-01T00:00:00.000Z') }),
    size: 101,
  })
  imap.addMessage('INBOX', {
    uid: 2,
    flags: [],
    envelope: envelope({ subject: 'two', date: null }),
    internalDate: new Date('2024-01-03T12:00:00.000Z'),
    size: 102,
  })
  imap.addMessage('INBOX', {
    uid: 3,
    flags: ['\\Flagged', '\\Answered'],
    envelope: envelope({ subject: 'three' }),
    size: 103,
  })
  imap.addMessage('INBOX', { uid: 4, flags: [], envelope: envelope({ subject: 'four' }), size: 104 })
  imap.addMessage('INBOX', { uid: 5, flags: [], envelope: envelope({ subject: 'five' }), size: 105, bodyStructure: attachStructure })
  imap.addMessage('INBOX', { uid: 6, flags: [], envelope: envelope({ subject: 'six' }), size: 106, bodyStructure: inlineStructure })
  imap.addMessage('INBOX', { uid: 7, flags: [], envelope: envelope({ subject: 'seven' }), size: 107, bodyStructure: filenameStructure })
}

test('listMessages：默认最新在前、分页、字段齐全、hasAttachments 从 bodyStructure 推导', async () => {
  const h = createHarness()
  seedInbox(h.imap)
  const page = await h.service.listMessages({})
  assert.equal(page.folder, 'INBOX')
  assert.equal(page.total, 7)
  assert.equal(page.matched, 7)
  assert.equal(page.offset, 0)
  assert.equal(page.limit, 25)
  assert.deepEqual(page.messages.map(message => message.uid), [7, 6, 5, 4, 3, 2, 1])

  const first = page.messages.find(message => message.uid === 7)
  assert.equal(first.folder, 'INBOX')
  assert.equal(first.subject, 'seven')
  assert.deepEqual(first.from, [{ name: '发件人', address: 'sender@example.com' }])
  assert.deepEqual(first.to, [{ name: '', address: 'me@qq.com' }])
  assert.equal(first.date, '2024-01-02T03:04:05.000Z')
  assert.equal(first.seen, false)
  assert.equal(first.flagged, false)
  assert.equal(first.answered, false)
  assert.equal(first.hasAttachments, true)
  assert.equal(first.size, 107)
  assert.equal(first.text, undefined)
  assert.equal(first.html, undefined)

  const five = page.messages.find(message => message.uid === 5)
  assert.equal(five.hasAttachments, true)
  const six = page.messages.find(message => message.uid === 6)
  assert.equal(six.hasAttachments, false, 'inline 图片不算附件')
  const three = page.messages.find(message => message.uid === 3)
  assert.equal(three.flagged, true)
  assert.equal(three.answered, true)
  const one = page.messages.find(message => message.uid === 1)
  assert.equal(one.seen, true)
  const two = page.messages.find(message => message.uid === 2)
  assert.equal(two.date, '2024-01-03T12:00:00.000Z', '信封无日期时回退 internalDate')

  // 列表不拉正文
  for (const call of h.imap.calls) {
    if (Array.isArray(call) && (call[0] === 'fetch' || call[0] === 'fetchOne')) {
      assert.notEqual(call[0] === 'fetch' ? call[2]?.source : call[2]?.source, true)
    }
  }

  const second = await h.service.listMessages({ limit: 2, offset: 2 })
  assert.deepEqual(second.messages.map(message => message.uid), [5, 4])
  assert.equal(second.total, 7)
  assert.equal(second.matched, 7)
  assert.equal(second.limit, 2)
  assert.equal(second.offset, 2)

  const last = await h.service.listMessages({ limit: 2, offset: 6 })
  assert.deepEqual(last.messages.map(message => message.uid), [1])
  const beyond = await h.service.listMessages({ limit: 2, offset: 99 })
  assert.deepEqual(beyond.messages, [])
  assert.equal(beyond.matched, 7)

  const clamped = await h.service.listMessages({ limit: 1000 })
  assert.equal(clamped.limit, 100)

  await expectEmailError(h.service.listMessages({ limit: 0 }), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.listMessages({ limit: -3 }), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.listMessages({ limit: 'abc' }), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.listMessages({ offset: -1 }), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.listMessages({ query: 123 }), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.listMessages({ folder: 'Nope' }), 'FOLDER_NOT_FOUND', 400)
  await expectEmailError(h.service.listMessages({ folder: 42 }), 'INVALID_INPUT', 400)
})

test('listMessages：unreadOnly / query 走 IMAP 搜索并准确分页', async () => {
  const h = createHarness()
  const imap = h.imap
  imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  const fixtures = [
    { uid: 1, subject: '发票通知', from: '财务 <finance@example.com>', text: '本月发票已开具', seen: false },
    { uid: 2, subject: '会议安排', from: '张三 <zhang@example.com>', text: '明天开会', seen: true },
    { uid: 3, subject: '发票提醒', from: '李四 <li@example.com>', text: '请查收', seen: false },
    { uid: 4, subject: 'Newsletter', from: 'news@example.com', text: '本周发票资讯汇总', seen: false },
    { uid: 5, subject: 'Hello', from: 'Alice <alice@example.com>', text: 'nothing here', seen: true },
    { uid: 6, subject: '发票归档', from: '王五 <wang@example.com>', text: 'done', seen: false, flagged: true },
  ]
  for (const fixture of fixtures) {
    const [rawName, rawAddress] = /(.+?) <(.+)>/.exec(fixture.from) ?? [fixture.from, fixture.from, '']
    const name = rawAddress === '' ? '' : rawName
    const address = rawAddress === '' ? fixture.from : rawAddress
    const source = Buffer.from(plainMime({
      from: name ? `${encodeWord(name)} <${address}>` : address,
      to: 'me@qq.com',
      subject: encodeWord(fixture.subject),
      text: fixture.text,
      messageId: `<m${fixture.uid}@example.com>`,
    }), 'utf8')
    imap.addMessage('INBOX', {
      uid: fixture.uid,
      flags: [...(fixture.seen ? ['\\Seen'] : []), ...(fixture.flagged ? ['\\Flagged'] : [])],
      envelope: envelope({ subject: fixture.subject, from: [{ name, address }] }),
      source,
      bodyText: fixture.text,
    })
  }
  imap.searchHandler = (query, options) => {
    assert.deepEqual(options, { uid: true })
    let list = imap.messages('INBOX')
    if (query.seen === false) list = list.filter(message => !message.flags.has('\\Seen'))
    if (Array.isArray(query.or)) {
      const needle = query.or.find(clause => typeof clause.subject === 'string').subject.toLowerCase()
      list = list.filter(message => messageMatchesNeedle(message, needle))
    }
    return list.map(message => message.uid)
  }

  const unread = await h.service.listMessages({ unreadOnly: true })
  assert.equal(unread.total, 6)
  assert.equal(unread.matched, 4)
  assert.deepEqual(unread.messages.map(message => message.uid), [6, 4, 3, 1])
  const searchCall = imap.calls.find(call => Array.isArray(call) && call[0] === 'search')
  assert.deepEqual(searchCall[1], { seen: false })

  const queried = await h.service.listMessages({ query: '发票' })
  assert.equal(queried.total, 6)
  assert.equal(queried.matched, 4)
  assert.deepEqual(queried.messages.map(message => message.uid), [6, 4, 3, 1])
  assert.deepEqual(searchCall[1], { seen: false })
  const queryCall = imap.calls.filter(call => Array.isArray(call) && call[0] === 'search').at(-1)
  assert.deepEqual(queryCall[1], { or: [{ subject: '发票' }, { from: '发票' }, { body: '发票' }] })

  const paged = await h.service.listMessages({ query: '发票', limit: 2, offset: 1 })
  assert.equal(paged.matched, 4)
  assert.deepEqual(paged.messages.map(message => message.uid), [4, 3])

  const both = await h.service.listMessages({ query: '发票', unreadOnly: true })
  assert.equal(both.matched, 4)
  assert.deepEqual(both.messages.map(message => message.uid), [6, 4, 3, 1])

  // 搜索无结果
  imap.searchHandler = () => []
  const empty = await h.service.listMessages({ query: '不存在' })
  assert.equal(empty.matched, 0)
  assert.deepEqual(empty.messages, [])
  assert.equal(empty.total, 6)
})

test('listMessages：IMAP 搜索不可用时本地降级并准确计数（含正文搜索）', async () => {
  const h = createHarness()
  const imap = h.imap
  imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  const fixtures = [
    { uid: 1, subject: '发票通知', from: '财务 <finance@example.com>', text: '本月发票已开具', seen: false },
    { uid: 2, subject: '会议安排', from: '张三 <zhang@example.com>', text: '明天开会', seen: true },
    { uid: 3, subject: '发票提醒', from: '李四 <li@example.com>', text: '请查收', seen: false },
    { uid: 4, subject: 'Newsletter', from: 'news@example.com', text: '本周发票资讯汇总', seen: false },
    { uid: 5, subject: 'Hello', from: 'Alice <alice@example.com>', text: 'nothing here', seen: true },
    { uid: 6, subject: '发票归档', from: '王五 <wang@example.com>', text: 'done', seen: false, flagged: true },
  ]
  for (const fixture of fixtures) {
    const [, rawName, rawAddress] = /(.+?) <(.+)>/.exec(fixture.from) ?? [fixture.from, '', fixture.from]
    const source = Buffer.from(plainMime({
      from: fixture.from,
      to: 'me@qq.com',
      subject: encodeWord(fixture.subject),
      text: fixture.text,
      messageId: `<m${fixture.uid}@example.com>`,
    }), 'utf8')
    imap.addMessage('INBOX', {
      uid: fixture.uid,
      flags: [...(fixture.seen ? ['\\Seen'] : []), ...(fixture.flagged ? ['\\Flagged'] : [])],
      envelope: envelope({ subject: fixture.subject, from: [{ name: rawName, address: rawAddress }] }),
      source,
    })
  }
  imap.searchResult = false

  const unread = await h.service.listMessages({ unreadOnly: true })
  assert.equal(unread.total, 6)
  assert.equal(unread.matched, 4)
  assert.deepEqual(unread.messages.map(message => message.uid), [6, 4, 3, 1])
  // unreadOnly 无 query 的降级不需要正文
  for (const call of imap.calls) {
    if (Array.isArray(call) && call[0] === 'fetch') assert.notEqual(call[2]?.source, true)
  }

  const queried = await h.service.listMessages({ query: '发票' })
  assert.equal(queried.matched, 4)
  assert.deepEqual(queried.messages.map(message => message.uid), [6, 4, 3, 1])
  // 正文命中：uid 4 主题不含「发票」，正文含
  const paged = await h.service.listMessages({ query: '发票', limit: 2, offset: 2 })
  assert.equal(paged.matched, 4)
  assert.deepEqual(paged.messages.map(message => message.uid), [3, 1])

  imap.searchResult = undefined
  imap.searchHandler = () => false
  const bySender = await h.service.listMessages({ query: 'zhang' })
  assert.equal(bySender.matched, 1)
  assert.deepEqual(bySender.messages.map(message => message.uid), [2])

  const combined = await h.service.listMessages({ query: '发票', unreadOnly: true })
  assert.equal(combined.matched, 4)
  assert.deepEqual(combined.messages.map(message => message.uid), [6, 4, 3, 1])

  const none = await h.service.listMessages({ query: '绝对没有的词' })
  assert.equal(none.matched, 0)
  assert.deepEqual(none.messages, [])

  // 搜索抛连接错误时不能悄悄降级
  imap.searchHandler = () => {
    throw Object.assign(new Error('socket closed'), { code: 'NoConnection' })
  }
  await expectEmailError(h.service.listMessages({ query: '发票' }), 'IMAP_ERROR', 502)
})

// ---------------------------------------------------------------------------
// 读取与附件
// ---------------------------------------------------------------------------

function seedRichInbox(imap) {
  imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  imap.addMessage('INBOX', { uid: 10, flags: [], source: Buffer.from(richMime(), 'utf8') })
  imap.addMessage('INBOX', {
    uid: 11,
    flags: ['\\Seen'],
    source: Buffer.from(plainMime({ from: 'a@example.com', to: 'me@qq.com', subject: 'plain', text: '纯文本正文' }), 'utf8'),
  })
}

test('readMessage：解析 MIME、HTML 消毒、cid 内联、附件索引、默认标已读', async () => {
  const h = createHarness()
  seedRichInbox(h.imap)
  const detail = await h.service.readMessage('INBOX', 10)
  assert.equal(detail.uid, 10)
  assert.equal(detail.folder, 'INBOX')
  assert.equal(detail.subject, '测试主题')
  assert.deepEqual(detail.from, [{ name: '张三', address: 'sender@example.com' }])
  assert.deepEqual(detail.to, [
    { name: '', address: 'me@qq.com' },
    { name: '', address: 'other@example.com' },
  ])
  assert.deepEqual(detail.cc, [{ name: '抄送人', address: 'cc@example.com' }])
  assert.deepEqual(detail.replyTo, [{ name: '', address: 'reply@example.com' }])
  assert.equal(detail.messageId, '<orig@example.com>')
  assert.equal(detail.inReplyTo, '<parent@example.com>')
  assert.deepEqual(detail.references, ['<root@example.com>', '<parent@example.com>'])
  assert.equal(detail.date, '2024-01-02T03:04:05.000Z')
  assert.equal(detail.seen, true)
  assert.equal(detail.hasAttachments, true)
  assert.equal(detail.attachments.length, 2)
  assert.deepEqual(detail.attachments[0], { index: 0, filename: 'pic.png', contentType: 'image/png', size: 8, inline: true })
  assert.deepEqual(detail.attachments[1], { index: 1, filename: '说明.txt', contentType: 'text/plain', size: 12, inline: false })
  assert.ok(detail.html)
  assert.equal(/<script|onclick|javascript:/i.test(detail.html), false)
  assert.equal(/cid:/i.test(detail.html), false)
  assert.match(detail.html, /src="data:image\/png;base64,/i)
  assert.match(detail.html, /target="_blank"[^>]*rel="noopener noreferrer"/)
  assert.ok(detail.text.includes('你好'))
  assert.equal(h.imap.messages('INBOX').find(message => message.uid === 10).flags.has('\\Seen'), true)
  assert.ok(h.imap.calls.some(call => Array.isArray(call) && call[0] === 'flagsAdd' && call[1] === '10'))

  // markSeen: false 不改变已读状态
  h.imap.addMessage('INBOX', { uid: 12, flags: [], source: Buffer.from(plainMime({ from: 'a@example.com', to: 'me@qq.com', subject: 'unread', text: '未读正文' }), 'utf8') })
  const unread = await h.service.readMessage('INBOX', 12, { markSeen: false })
  assert.equal(unread.seen, false)
  assert.equal(h.imap.messages('INBOX').find(message => message.uid === 12).flags.has('\\Seen'), false)

  // 平板附件与 HTML-only 文本
  const plain = await h.service.readMessage('INBOX', 11)
  assert.equal(plain.html, null)
  assert.equal(plain.text.replace(/\r\n/g, '\n'), '纯文本正文')

  // 标记已读失败
  h.imap.addMessage('INBOX', { uid: 13, flags: [], source: Buffer.from(plainMime({ from: 'a@example.com', to: 'me@qq.com', subject: 'x', text: 'y' }), 'utf8') })
  h.imap.flagAddReturnsFalse = true
  await expectEmailError(h.service.readMessage('INBOX', 13), 'IMAP_ERROR', 502)

  await expectEmailError(h.service.readMessage('INBOX', 999), 'NOT_FOUND', 404)
  await expectEmailError(h.service.readMessage('Nope', 10), 'FOLDER_NOT_FOUND', 400)
  await expectEmailError(h.service.readMessage('INBOX', 0), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.readMessage('INBOX', 'abc'), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.readMessage('', 10), 'INVALID_INPUT', 400)
})

test('readAttachment：按稳定 index 重新拉取并返回原始字节；缺失抛 NOT_FOUND', async () => {
  const h = createHarness()
  seedRichInbox(h.imap)
  const inline = await h.service.readAttachment('INBOX', 10, 0)
  assert.equal(inline.filename, 'pic.png')
  assert.equal(inline.contentType, 'image/png')
  assert.equal(inline.content.toString('base64'), 'iVBORw0KGgo=')
  const attachment = await h.service.readAttachment('INBOX', 10, 1)
  assert.equal(attachment.filename, '说明.txt')
  assert.equal(attachment.content.toString('utf8'), '附件正文')

  // 读取附件不应把邮件标为已读
  assert.equal(h.imap.messages('INBOX').find(message => message.uid === 10).flags.has('\\Seen'), false)
  await expectEmailError(h.service.readAttachment('INBOX', 10, 2), 'NOT_FOUND', 404)
  await expectEmailError(h.service.readAttachment('INBOX', 10, -1), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.readAttachment('INBOX', 999, 0), 'NOT_FOUND', 404)
  await expectEmailError(h.service.readAttachment('Nope', 10, 0), 'FOLDER_NOT_FOUND', 400)
})

// ---------------------------------------------------------------------------
// 回复 / 转发 / 草稿
// ---------------------------------------------------------------------------

function seedDraftFolders(imap) {
  imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  imap.addFolder('Drafts', { specialUse: '\\Drafts' })
  imap.addFolder('Sent Messages', { name: 'Sent Messages' })
}

test('prepareReply：reply / replyAll / forward 收件人与引用头，markSeen 不生效', async () => {
  const h = createHarness()
  seedDraftFolders(h.imap)
  h.imap.addMessage('INBOX', { uid: 10, flags: [], source: Buffer.from(richMime({ replyTo: null }), 'utf8') })

  const reply = await h.service.prepareReply({ folder: 'INBOX', uid: 10, mode: 'reply' })
  assert.equal(reply.to, '张三 <sender@example.com>')
  assert.equal(reply.cc, '')
  assert.equal(reply.subject, 'Re: 测试主题')
  assert.equal(reply.inReplyTo, '<orig@example.com>')
  assert.deepEqual(reply.references, ['<root@example.com>', '<parent@example.com>', '<orig@example.com>'])
  assert.deepEqual(reply.source, { folder: 'INBOX', uid: 10, messageId: '<orig@example.com>' })
  assert.match(reply.text, /原始邮件/)
  assert.match(reply.text, /发件人: 张三 <sender@example\.com>/)
  assert.match(reply.text, /收件人: me@qq\.com, other@example\.com/)
  assert.match(reply.text, /抄送: 抄送人 <cc@example\.com>/)
  assert.match(reply.text, /主题: 测试主题/)
  assert.match(reply.text, /^> 你好/m)
  // 生成回复不应标记已读、也不应写草稿
  assert.equal(h.imap.messages('INBOX').find(message => message.uid === 10).flags.has('\\Seen'), false)
  assert.equal(h.imap.appendCalls.length, 0)

  const replyAll = await h.service.prepareReply({ folder: 'INBOX', uid: 10, mode: 'replyAll' })
  assert.equal(replyAll.to, '张三 <sender@example.com>')
  assert.equal(replyAll.cc, 'other@example.com, 抄送人 <cc@example.com>')
  assert.equal(replyAll.cc.includes('me@qq.com'), false)

  const forward = await h.service.prepareReply({ folder: 'INBOX', uid: 10, mode: 'forward' })
  assert.equal(forward.to, '')
  assert.equal(forward.cc, '')
  assert.equal(forward.subject, 'Fwd: 测试主题')
  assert.equal(forward.inReplyTo, null)
  assert.deepEqual(forward.references, [])
  assert.match(forward.text, /转发邮件/)

  const english = await h.service.prepareReply({ folder: 'INBOX', uid: 10, mode: 'reply', locale: 'en' })
  assert.match(english.text, /-----Original Message-----/)
  assert.match(english.text, /From: 张三 <sender@example\.com>/)
  assert.match(english.text, /Subject: 测试主题/)

  await expectEmailError(h.service.prepareReply({ folder: 'INBOX', uid: 999, mode: 'reply' }), 'NOT_FOUND', 404)
  await expectEmailError(h.service.prepareReply({ folder: 'INBOX', uid: 10, mode: 'bogus' }), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.prepareReply({ folder: 'INBOX', uid: 10, mode: 'reply', locale: 'fr' }), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.prepareReply({ folder: 'Nope', uid: 10, mode: 'reply' }), 'FOLDER_NOT_FOUND', 400)
})

test('回复两步：prepareReply + saveDraft 把用户新写内容拼在引用前并保存真实 IMAP 草稿（支持更新）', async () => {
  const h = createHarness()
  seedDraftFolders(h.imap)
  h.imap.addMessage('INBOX', { uid: 10, flags: [], source: Buffer.from(richMime({ replyTo: null }), 'utf8') })

  assert.equal(h.service.createReplyDraft, undefined, '未使用的 createReplyDraft 应已移除')
  const reply = await h.service.prepareReply({ folder: 'INBOX', uid: 10, mode: 'reply', text: '收到，我来处理。' })
  const saved = await h.service.saveDraft({
    to: reply.to,
    cc: reply.cc,
    bcc: reply.bcc,
    subject: reply.subject,
    text: reply.text,
    attachments: reply.attachments,
    inReplyTo: reply.inReplyTo,
    references: reply.references,
  })
  assert.equal(saved.folder, 'Drafts')
  assert.equal(typeof saved.uid, 'number')
  assert.equal(saved.replacedUid, null)
  assert.deepEqual(saved.warnings, [])
  assert.equal(h.imap.appendCalls.length, 1)
  assert.equal(h.imap.appendCalls[0].path, 'Drafts')
  assert.deepEqual(h.imap.appendCalls[0].flags, ['\\Draft', '\\Seen'])
  const rawText = h.imap.appendCalls[0].raw.toString('utf8')
  assert.match(rawText, /^In-Reply-To: <orig@example\.com>/mi)
  assert.match(rawText, /^References: <root@example\.com> <parent@example\.com> <orig@example\.com>/mi)
  const parsed = await parseRawMail(h.imap.appendCalls[0].raw)
  assert.equal(parsed.subject, 'Re: 测试主题')
  assert.deepEqual(parsed.to, [{ name: '张三', address: 'sender@example.com' }])
  assert.match(parsed.text, /^收到，我来处理。\r?\n\r?\n------------------ 原始邮件 ------------------/m)
  // 原邮件仍未读
  assert.equal(h.imap.messages('INBOX').find(message => message.uid === 10).flags.has('\\Seen'), false)

  const forward = await h.service.prepareReply({
    folder: 'INBOX', uid: 10, mode: 'forward', text: '转发一下', locale: 'en',
  })
  const updated = await h.service.saveDraft({
    to: forward.to,
    cc: forward.cc,
    bcc: forward.bcc,
    subject: forward.subject,
    text: forward.text,
    attachments: forward.attachments,
    inReplyTo: forward.inReplyTo,
    references: forward.references,
    draftUid: saved.uid,
  })
  assert.equal(updated.replacedUid, saved.uid)
  assert.notEqual(updated.uid, saved.uid)
  assert.equal(h.imap.messages('Drafts').length, 1)
  const latest = h.imap.messages('Drafts')[0]
  assert.equal(latest.uid, updated.uid)
  const updatedParsed = await parseRawMail(latest.source)
  assert.equal(updatedParsed.subject, 'Fwd: 测试主题')
  assert.deepEqual(updatedParsed.to, [])
  assert.match(updatedParsed.text, /Forwarded message/)
})

test('saveDraft / readDraft：字段、附件 base64、Bcc、引用头往返；更新先追加后删除；删除失败只记 warning', async () => {
  const h = createHarness()
  seedDraftFolders(h.imap)
  const saved = await h.service.saveDraft({
    to: '张三 <zhang@example.com>',
    cc: 'cc@example.com',
    bcc: 'secret@example.com',
    subject: '中文草稿',
    text: '草稿正文\n第二行',
    attachments: [{ filename: '中文附件.txt', contentType: 'text/plain', dataBase64: b64('草稿附件') }],
    inReplyTo: '<orig@example.com>',
    references: ['<root@example.com>', '<orig@example.com>'],
  })
  assert.equal(saved.folder, 'Drafts')
  assert.equal(saved.replacedUid, null)
  assert.deepEqual(saved.warnings, [])
  assert.equal(h.imap.messages('Drafts').length, 1)
  const draftUid = saved.uid

  const draft = await h.service.readDraft('Drafts', draftUid)
  assert.equal(draft.draftUid, draftUid)
  assert.equal(draft.folder, 'Drafts')
  assert.equal(draft.to, '张三 <zhang@example.com>')
  assert.equal(draft.cc, 'cc@example.com')
  assert.equal(draft.bcc, 'secret@example.com')
  assert.equal(draft.subject, '中文草稿')
  assert.equal(draft.text.replace(/\r\n/g, '\n'), '草稿正文\n第二行')
  assert.equal(draft.inReplyTo, '<orig@example.com>')
  assert.deepEqual(draft.references, ['<root@example.com>', '<orig@example.com>'])
  assert.equal(draft.attachments.length, 1)
  assert.equal(draft.attachments[0].filename, '中文附件.txt')
  assert.equal(draft.attachments[0].contentType, 'text/plain')
  assert.equal(Buffer.from(draft.attachments[0].dataBase64, 'base64').toString('utf8'), '草稿附件')

  // 不传 folder 时解析草稿箱
  const byDefault = await h.service.readDraft('', draftUid)
  assert.equal(byDefault.draftUid, draftUid)
  assert.equal(byDefault.subject, '中文草稿')

  // 更新：先追加新副本再删除旧 uid
  const callsBefore = h.imap.calls.length
  const updated = await h.service.saveDraft({
    draftUid,
    to: '张三 <zhang@example.com>',
    subject: '更新后的草稿',
    text: '更新后的正文',
  })
  assert.notEqual(updated.uid, draftUid)
  assert.equal(updated.replacedUid, draftUid)
  assert.deepEqual(updated.warnings, [])
  const slice = h.imap.calls.slice(callsBefore)
  const appendIndex = slice.findIndex(call => Array.isArray(call) && call[0] === 'append')
  const deleteIndex = slice.findIndex(call => Array.isArray(call) && call[0] === 'delete')
  assert.ok(appendIndex >= 0 && deleteIndex > appendIndex, '先追加新副本再删除旧草稿')
  assert.equal(h.imap.messages('Drafts').length, 1)
  assert.equal(h.imap.messages('Drafts')[0].uid, updated.uid)
  const updatedDraft = await h.service.readDraft('Drafts', updated.uid)
  assert.equal(updatedDraft.subject, '更新后的草稿')
  assert.equal(updatedDraft.text.replace(/\r\n/g, '\n'), '更新后的正文')

  // 更新时删除旧草稿失败：新草稿保留、旧草稿保留、warning，不能丢内容
  h.imap.deleteError = new Error('delete failed')
  const partial = await h.service.saveDraft({
    draftUid: updated.uid,
    to: '张三 <zhang@example.com>',
    subject: '删除旧稿失败的更新',
    text: '新内容仍在',
  })
  assert.notEqual(partial.uid, updated.uid)
  assert.equal(partial.replacedUid, null)
  assert.equal(partial.warnings.length, 1)
  assert.match(partial.warnings[0], /旧草稿/)
  assert.equal(h.state.warnings.length, 1)
  assert.equal(h.imap.messages('Drafts').length, 2)
  assert.equal((await h.service.readDraft('Drafts', updated.uid)).subject, '更新后的草稿')
  assert.equal((await h.service.readDraft('Drafts', partial.uid)).subject, '删除旧稿失败的更新')

  await expectEmailError(h.service.readDraft('Drafts', 999), 'NOT_FOUND', 404)
  await expectEmailError(h.service.saveDraft({ to: 'a@example.com', text: 'x', attachments: [{ filename: 'x.txt', dataBase64: '!!!' }] }), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.saveDraft({ to: 'bad-address', text: 'x' }), 'INVALID_INPUT', 400)

  const noDrafts = createHarness()
  noDrafts.imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  await expectEmailError(noDrafts.service.saveDraft({ to: 'a@example.com', text: 'x' }), 'FOLDER_NOT_FOUND', 400)
  await expectEmailError(noDrafts.service.readDraft('', 1), 'FOLDER_NOT_FOUND', 400)
})

// ---------------------------------------------------------------------------
// 发送
// ---------------------------------------------------------------------------

test('send：Bcc 只进信封、中文附件、Sent 追加同一份 MIME（\\Seen）', async () => {
  const h = createHarness()
  seedDraftFolders(h.imap)
  const result = await h.service.send({
    to: '张三 <zhang@example.com>',
    cc: 'cc@example.com',
    bcc: 'hidden@example.com',
    subject: '中文主题',
    text: '正文内容',
    attachments: [{ filename: '中文.txt', dataBase64: b64('附件内容') }],
  })
  assert.match(result.messageId, /^<[0-9a-f-]+@qq\.com>$/)
  assert.deepEqual(result.accepted, ['zhang@example.com', 'cc@example.com', 'hidden@example.com'])
  assert.deepEqual(result.rejected, [])
  assert.equal(result.response, '250 2.0.0 OK queued')
  assert.equal(result.savedToSent, true)
  assert.equal(result.sentFolder, 'Sent Messages')
  assert.equal(result.draftDeleted, false)
  assert.deepEqual(result.warnings, [])

  assert.equal(h.smtp.sent.length, 1)
  const sentMessage = h.smtp.sent[0]
  assert.equal(sentMessage.envelope.from, 'me@qq.com')
  assert.deepEqual(sentMessage.envelope.to, ['zhang@example.com', 'cc@example.com', 'hidden@example.com'])
  const rawText = sentMessage.raw.toString('utf8')
  assert.equal(/^Bcc:/mi.test(rawText), false)
  assert.equal(rawText.includes('hidden@example.com'), false)
  const parsed = await parseRawMail(sentMessage.raw)
  assert.equal(parsed.subject, '中文主题')
  assert.deepEqual(parsed.bcc, [])
  assert.equal(parsed.attachments[0].filename, '中文.txt')
  assert.equal(parsed.attachments[0].content.toString(), '附件内容')
  assert.equal(parsed.messageId, result.messageId)
  assert.deepEqual(h.state.smtpConfigs[0], {
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    user: 'me@qq.com',
    pass: 'auth-secret-code-1',
  })

  // 同一份 MIME 追加到 Sent（\Seen）
  assert.equal(h.imap.appendCalls.length, 1)
  assert.equal(h.imap.appendCalls[0].path, 'Sent Messages')
  assert.deepEqual(h.imap.appendCalls[0].flags, ['\\Seen'])
  assert.equal(Buffer.compare(h.imap.appendCalls[0].raw, sentMessage.raw), 0)
  assert.equal(h.imap.messages('Sent Messages').length, 1)
  assert.equal(h.imap.messages('Sent Messages')[0].flags.has('\\Seen'), true)

  // saveToSent: false 不追加
  const noSave = await h.service.send({ to: 'a@example.com', text: 'hi', saveToSent: false })
  assert.equal(noSave.savedToSent, false)
  assert.equal(noSave.sentFolder, null)
  assert.equal(noSave.draftDeleted, false)
  assert.deepEqual(noSave.warnings, [])
  assert.equal(h.imap.appendCalls.length, 1)
})

test('send：Sent 追加失败只记 warning，不把已发送说成失败；缺失 Sent 文件夹同理', async () => {
  const h = createHarness()
  seedDraftFolders(h.imap)
  h.imap.appendError = new Error('append failed')
  const result = await h.service.send({ to: 'a@example.com', subject: 's', text: 't' })
  assert.equal(result.accepted.length, 1)
  assert.equal(result.savedToSent, false)
  assert.equal(result.sentFolder, null)
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /已发送/)
  assert.equal(h.state.warnings.length, 1)
  assert.equal(h.smtp.sent.length, 1)

  const noSent = createHarness()
  noSent.imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  noSent.imap.addFolder('Drafts', { specialUse: '\\Drafts' })
  const result2 = await noSent.service.send({ to: 'a@example.com', text: 't' })
  assert.equal(result2.accepted.length, 1)
  assert.equal(result2.savedToSent, false)
  assert.equal(result2.sentFolder, null)
  assert.equal(result2.warnings.length, 1)
  assert.match(result2.warnings[0], /已发送/)
})

test('send：SMTP 失败抛 SMTP_ERROR，不删除草稿、不追加 Sent，且消息脱敏', async () => {
  const h = createHarness()
  seedDraftFolders(h.imap)
  const draft = await h.service.saveDraft({ to: 'a@example.com', subject: '草稿', text: '草稿正文' })
  h.smtp.sendError = Object.assign(new Error('535 authentication failed for auth-secret-code-1'), { code: 'EAUTH', responseCode: 535 })
  await assert.rejects(
    () => h.service.send({ draftUid: draft.uid }),
    error => {
      assert.ok(error instanceof EmailError)
      assert.equal(error.code, 'SMTP_ERROR')
      assert.equal(error.status, 502)
      assert.equal(error.message.includes('auth-secret-code-1'), false)
      assert.match(error.message, /授权码|登录失败/)
      return true
    },
  )
  assert.equal(h.imap.appendCalls.filter(call => call.path === 'Sent Messages').length, 0)
  assert.equal(h.imap.messages('Drafts').length, 1, '发送失败不能删除草稿')
  assert.ok(h.smtp.closeCount >= 1)

  // 普通 SMTP 错误同样脱敏
  const h2 = createHarness()
  seedDraftFolders(h2.imap)
  h2.smtp.sendError = new Error('connect ECONNREFUSED while using auth-secret-code-1')
  await assert.rejects(
    () => h2.service.send({ to: 'a@example.com', text: 't' }),
    error => {
      assert.ok(error instanceof EmailError)
      assert.equal(error.code, 'SMTP_ERROR')
      assert.equal(error.message.includes('auth-secret-code-1'), false)
      assert.match(error.message, /发送邮件失败/)
      return true
    },
  )

  // 所有收件人被拒
  const h3 = createHarness()
  seedDraftFolders(h3.imap)
  h3.smtp.sendInfo = { accepted: [], rejected: ['bad@example.com'], response: '550 rejected' }
  await assert.rejects(
    () => h3.service.send({ to: 'bad@example.com', text: 't' }),
    error => error instanceof EmailError && error.code === 'SMTP_ERROR' && /拒绝/.test(error.message),
  )
  assert.equal(h3.imap.appendCalls.length, 0)

  const h4 = createHarness()
  seedDraftFolders(h4.imap)
  await expectEmailError(h4.service.send({ to: '', text: 'x' }), 'INVALID_INPUT', 400)
  await expectEmailError(h4.service.send({ to: 'bad', text: 'x' }), 'INVALID_INPUT', 400)
})

test('send：带 draftUid 只发草稿内容并在成功后删除草稿；删除失败只记 warning', async () => {
  const h = createHarness()
  seedDraftFolders(h.imap)
  const draft = await h.service.saveDraft({
    to: '张三 <zhang@example.com>',
    cc: 'cc@example.com',
    bcc: 'hidden@example.com',
    subject: '草稿主题',
    text: '草稿正文',
    attachments: [{ filename: '草稿附件.txt', dataBase64: b64('附件') }],
  })
  h.imap.appendCalls.length = 0
  const result = await h.service.send({ draftUid: draft.uid })
  assert.equal(result.savedToSent, true)
  assert.equal(result.sentFolder, 'Sent Messages')
  assert.equal(result.draftDeleted, true)
  assert.deepEqual(result.warnings, [])
  assert.equal(h.imap.messages('Drafts').length, 0)
  assert.equal(h.smtp.sent.length, 1)
  const rawText = h.smtp.sent[0].raw.toString('utf8')
  assert.equal(/^Bcc:/mi.test(rawText), false)
  assert.equal(rawText.includes('hidden@example.com'), false)
  assert.deepEqual(h.smtp.sent[0].envelope.to, ['zhang@example.com', 'cc@example.com', 'hidden@example.com'])
  const parsed = await parseRawMail(h.smtp.sent[0].raw)
  assert.equal(parsed.subject, '草稿主题')
  assert.ok(parsed.text.includes('草稿正文'))
  assert.equal(parsed.attachments[0].filename, '草稿附件.txt')

  // 删除草稿失败：已发送仍然成功，只记 warning
  const h2 = createHarness()
  seedDraftFolders(h2.imap)
  const draft2 = await h2.service.saveDraft({ to: 'a@example.com', subject: 's', text: 't' })
  h2.imap.deleteError = new Error('delete draft failed')
  const result2 = await h2.service.send({ draftUid: draft2.uid })
  assert.equal(result2.draftDeleted, false)
  assert.equal(result2.savedToSent, true)
  assert.equal(result2.warnings.length, 1)
  assert.match(result2.warnings[0], /草稿/)
  assert.equal(h2.imap.messages('Drafts').length, 1)
  assert.equal(h2.smtp.sent.length, 1)

  // 发送不存在的草稿 -> NOT_FOUND
  const h3 = createHarness()
  seedDraftFolders(h3.imap)
  await expectEmailError(h3.service.send({ draftUid: 999 }), 'NOT_FOUND', 404)
  assert.equal(h3.smtp.sent.length, 0)
})

test('send：draftUid 目标无 \\Draft 时跳过删除并返回现有 warning；带 \\Draft 才删除', async () => {
  // 无 \Draft 标记：发送成功但不得删除该消息，使用现有 warning 文案。
  const h = createHarness()
  seedDraftFolders(h.imap)
  const notDraftUid = 5000
  h.imap.addMessage('Drafts', {
    uid: notDraftUid,
    flags: [],
    envelope: envelope({ subject: '不是草稿' }),
    source: Buffer.from(plainMime({
      from: 'me@qq.com',
      to: 'a@example.com',
      subject: '不是草稿',
      text: '正文',
    }), 'utf8'),
  })
  const skipped = await h.service.send({ draftUid: notDraftUid })
  assert.equal(skipped.savedToSent, true)
  assert.equal(skipped.draftDeleted, false)
  assert.deepEqual(skipped.warnings, [
    `邮件已发送，但服务器草稿未能删除（UID ${notDraftUid}），请手动清理`,
  ])
  assert.equal(h.smtp.sent.length, 1)
  assert.equal(h.imap.messages('Drafts').some(message => message.uid === notDraftUid), true)
  assert.equal(h.imap.deleteCalls.some(call => Number(call.range) === notDraftUid), false, '无 \\Draft 不得调用 messageDelete')
  const checked = h.imap.calls.find(call =>
    Array.isArray(call) && call[0] === 'fetchOne' && call[1] === String(notDraftUid)
      && call[2]?.flags === true && call[2]?.source === undefined)
  assert.ok(checked, '删除前应读取目标 flags 以校验 \\Draft')
  assert.deepEqual(checked[2], { uid: true, flags: true })
  assert.deepEqual(checked[3], { uid: true })

  // 带 \Draft：删除前同样 fetchOne 校验，随后正常删除。
  const ok = createHarness()
  seedDraftFolders(ok.imap)
  const draft = await ok.service.saveDraft({ to: 'a@example.com', subject: '草稿', text: '正文' })
  ok.imap.calls.length = 0
  ok.imap.deleteCalls.length = 0
  const sent = await ok.service.send({ draftUid: draft.uid })
  assert.equal(sent.draftDeleted, true)
  assert.deepEqual(sent.warnings, [])
  assert.equal(ok.imap.messages('Drafts').some(message => message.uid === draft.uid), false)
  assert.equal(ok.imap.deleteCalls.length, 1)
  const verified = ok.imap.calls.find(call =>
    Array.isArray(call) && call[0] === 'fetchOne' && call[1] === String(draft.uid)
      && call[2]?.flags === true && call[2]?.source === undefined)
  assert.ok(verified, '删除草稿前应校验 \\Draft 标记')
  const fetchIndex = ok.imap.calls.indexOf(verified)
  const deleteIndex = ok.imap.calls.findIndex(call => Array.isArray(call) && call[0] === 'delete' && call[1] === String(draft.uid))
  assert.ok(deleteIndex > fetchIndex, '先校验再删除')
})

// ---------------------------------------------------------------------------
// 更新邮件
// ---------------------------------------------------------------------------

function seedUpdateFolders(imap) {
  imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  imap.addFolder('Deleted Messages', { name: 'Deleted Messages', uidNext: 100 })
  imap.addFolder('Archive', { specialUse: '\\Archive', uidNext: 200 })
  imap.addMessage('INBOX', { uid: 1, flags: [], envelope: envelope({ subject: 'one' }), source: Buffer.from(plainMime({ from: 'a@example.com', to: 'me@qq.com', subject: 'one', text: 'one body' }), 'utf8') })
  imap.addMessage('INBOX', { uid: 2, flags: [], envelope: envelope({ subject: 'two' }), source: Buffer.from(plainMime({ from: 'b@example.com', to: 'me@qq.com', subject: 'two', text: 'two body' }), 'utf8') })
  imap.addMessage('INBOX', { uid: 3, flags: [], envelope: envelope({ subject: 'three' }), source: Buffer.from(plainMime({ from: 'c@example.com', to: 'me@qq.com', subject: 'three', text: 'three body' }), 'utf8') })
}

test('updateMessage：标记已读/未读/星标，删除优先移入垃圾箱、已在垃圾箱则永久删除，移动与错误码', async () => {
  const h = createHarness()
  seedUpdateFolders(h.imap)

  const readResult = await h.service.updateMessage({ folder: 'INBOX', uid: 1, action: 'markRead' })
  assert.deepEqual(readResult, { action: 'markRead', folder: 'INBOX', uid: 1, movedTo: null, deleted: false })
  assert.equal(h.imap.messages('INBOX').find(message => message.uid === 1).flags.has('\\Seen'), true)
  await h.service.updateMessage({ folder: 'INBOX', uid: 1, action: 'markUnread' })
  assert.equal(h.imap.messages('INBOX').find(message => message.uid === 1).flags.has('\\Seen'), false)
  await h.service.updateMessage({ folder: 'INBOX', uid: 1, action: 'flag' })
  assert.equal(h.imap.messages('INBOX').find(message => message.uid === 1).flags.has('\\Flagged'), true)
  await h.service.updateMessage({ folder: 'INBOX', uid: 1, action: 'unflag' })
  assert.equal(h.imap.messages('INBOX').find(message => message.uid === 1).flags.has('\\Flagged'), false)

  // 删除（未在垃圾箱）-> 移入垃圾箱
  const movedToTrash = await h.service.updateMessage({ folder: 'INBOX', uid: 1, action: 'delete' })
  assert.deepEqual(movedToTrash, { action: 'delete', folder: 'Deleted Messages', uid: 100, movedTo: 'Deleted Messages', deleted: false })
  assert.equal(h.imap.messages('INBOX').some(message => message.uid === 1), false)
  assert.equal(h.imap.messages('Deleted Messages').length, 1)
  assert.equal(h.imap.messages('Deleted Messages')[0].uid, 100)
  assert.equal(h.imap.moveCalls.length, 1)
  assert.deepEqual(h.imap.moveCalls[0], { range: '1', destination: 'Deleted Messages', options: { uid: true } })

  // 已在垃圾箱 -> 永久删除
  const permanent = await h.service.updateMessage({ folder: 'Deleted Messages', uid: 100, action: 'delete' })
  assert.deepEqual(permanent, { action: 'delete', folder: 'Deleted Messages', uid: 100, movedTo: null, deleted: true })
  assert.equal(h.imap.messages('Deleted Messages').length, 0)

  // 移动到指定文件夹
  const moved = await h.service.updateMessage({ folder: 'INBOX', uid: 2, action: 'move', targetFolder: 'Archive' })
  assert.deepEqual(moved, { action: 'move', folder: 'Archive', uid: 200, movedTo: 'Archive', deleted: false })
  assert.equal(h.imap.messages('Archive').length, 1)
  assert.deepEqual(h.imap.messages('INBOX').map(message => message.uid), [3])

  await expectEmailError(h.service.updateMessage({ folder: 'INBOX', uid: 99, action: 'markRead' }), 'NOT_FOUND', 404)
  await expectEmailError(h.service.updateMessage({ folder: 'Nope', uid: 1, action: 'markRead' }), 'FOLDER_NOT_FOUND', 400)
  await expectEmailError(h.service.updateMessage({ folder: 'INBOX', uid: 1, action: 'move' }), 'INVALID_INPUT', 400)
  await expectEmailError(h.service.updateMessage({ folder: 'INBOX', uid: 3, action: 'move', targetFolder: 'Missing' }), 'FOLDER_NOT_FOUND', 400)
  await expectEmailError(h.service.updateMessage({ folder: 'INBOX', uid: 3, action: 'explode' }), 'INVALID_INPUT', 400)

  // 没有垃圾箱文件夹时直接永久删除
  const noTrash = createHarness()
  noTrash.imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  noTrash.imap.addMessage('INBOX', { uid: 1, flags: [], source: Buffer.from(plainMime({ from: 'a@example.com', to: 'me@qq.com', subject: 'x', text: 'x' }), 'utf8') })
  const del = await noTrash.service.updateMessage({ folder: 'INBOX', uid: 1, action: 'delete' })
  assert.deepEqual(del, { action: 'delete', folder: 'INBOX', uid: 1, movedTo: null, deleted: true })
  assert.equal(noTrash.imap.messages('INBOX').length, 0)
})

test('delete：缓存里没有垃圾箱时刷新列表，TTL 内新建 Trash 会移入而不是永久删除', async () => {
  const h = createHarness()
  h.imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  h.imap.addMessage('INBOX', {
    uid: 1,
    flags: [],
    envelope: envelope({ subject: 'one' }),
    source: Buffer.from(plainMime({ from: 'a@example.com', to: 'me@qq.com', subject: 'one', text: 'one body' }), 'utf8'),
  })
  h.imap.addMessage('INBOX', {
    uid: 2,
    flags: [],
    envelope: envelope({ subject: 'two' }),
    source: Buffer.from(plainMime({ from: 'b@example.com', to: 'me@qq.com', subject: 'two', text: 'two body' }), 'utf8'),
  })
  // 先让文件夹缓存记录一个没有 Trash 的世界。
  await h.service.listFolders()
  assert.equal(h.imap.calls.some(call => Array.isArray(call) && call[0] === 'list' && call[1]?.statusQuery), true, 'listFolders 已建立缓存')

  // TTL 内服务器新增垃圾箱；删除应刷新一次并移入，绝不能绕过垃圾箱永久删除。
  h.imap.addFolder('Trash', { specialUse: '\\Trash', uidNext: 50 })
  const moved = await h.service.updateMessage({ folder: 'INBOX', uid: 1, action: 'delete' })
  assert.deepEqual(moved, { action: 'delete', folder: 'Trash', uid: 50, movedTo: 'Trash', deleted: false })
  assert.equal(h.imap.messages('INBOX').some(message => message.uid === 1), false)
  assert.equal(h.imap.messages('Trash').length, 1)
  assert.equal(h.imap.messages('Trash')[0].uid, 50)
  assert.deepEqual(h.imap.moveCalls, [{ range: '1', destination: 'Trash', options: { uid: true } }])
  assert.equal(h.imap.deleteCalls.length, 0, '找到 Trash 后不得永久删除')

  // 刷新后的缓存包含 Trash：TTL 内再次删除直接移入，无需重复 LIST。
  const listCallsBefore = h.imap.calls.filter(call => Array.isArray(call) && call[0] === 'list').length
  const movedAgain = await h.service.updateMessage({ folder: 'INBOX', uid: 2, action: 'delete' })
  assert.equal(movedAgain.movedTo, 'Trash')
  assert.equal(movedAgain.deleted, false)
  assert.equal(h.imap.calls.filter(call => Array.isArray(call) && call[0] === 'list').length, listCallsBefore)
  assert.equal(h.imap.messages('INBOX').length, 0)
  assert.equal(h.imap.messages('Trash').length, 2)
  assert.equal(h.imap.deleteCalls.length, 0)
})

// ---------------------------------------------------------------------------
// 连接错误 / 账户变更 / 关闭
// ---------------------------------------------------------------------------

test('连接失败归一成 IMAP_ERROR 并脱敏；连接断开后下次操作自动重连', async () => {
  const h = createHarness()
  seedInbox(h.imap)
  h.imap.connectError = Object.assign(new Error('login failed for auth-secret-code-1'), { authenticationFailed: true })
  await assert.rejects(
    () => h.service.listFolders(),
    error => {
      assert.ok(error instanceof EmailError)
      assert.equal(error.code, 'IMAP_ERROR')
      assert.equal(error.status, 502)
      assert.equal(error.message.includes('auth-secret-code-1'), false)
      assert.match(error.message, /授权码/)
      return true
    },
  )
  assert.equal(h.state.imaps.length, 1)
  assert.ok(h.state.imaps[0].closeCount >= 1)

  // 下次操作新建连接
  h.imap.connectError = null
  const folders = await h.service.listFolders()
  assert.equal(folders.length, 1)
  assert.equal(h.state.imaps.length, 2)
  assert.equal(h.state.imaps[1].connectCount, 1)

  // 操作中连接断开：本次归一成 IMAP_ERROR，下次重连
  h.imap.failFetch = Object.assign(new Error('socket closed'), { code: 'NoConnection' })
  await expectEmailError(h.service.listMessages({ folder: 'INBOX' }), 'IMAP_ERROR', 502)
  assert.equal(h.state.imaps[1].usable, false)
  const recovered = await h.service.listMessages({ folder: 'INBOX' })
  assert.equal(recovered.total, 7)
  assert.equal(h.state.imaps.length, 3)
})

test('保存 / 清除账户会关闭旧 IMAP 与 SMTP 连接，下次操作使用新凭据', async () => {
  const h = createHarness()
  seedDraftFolders(h.imap)
  await h.service.listFolders()
  await h.service.send({ to: 'a@example.com', text: 't', saveToSent: false })
  const oldImap = h.state.imaps[0]
  const oldSmtp = h.state.smtps[0]
  assert.equal(oldImap.usable, true)

  const saved = await h.service.saveAccount({ address: 'new@qq.com', authCode: 'new-auth-code-2', displayName: '新账户' })
  assert.equal(saved.address, 'new@qq.com')
  assert.equal(saved.displayName, '新账户')
  assert.equal(saved.source, 'credentials')
  assert.equal(JSON.stringify(saved).includes('new-auth-code-2'), false)
  assert.ok(oldImap.logoutCount >= 1)
  assert.equal(oldImap.usable, false)
  assert.ok(oldSmtp.closeCount >= 1)
  assert.equal(h.store.records.get(ACCOUNT_RECORD_KEY).payload.authCode, 'new-auth-code-2')

  await h.service.listFolders()
  assert.equal(h.state.imaps.length, 2)
  assert.equal(h.state.imapConfigs[1].user, 'new@qq.com')
  assert.equal(h.state.imapConfigs[1].pass, 'new-auth-code-2')

  // 授权码留空沿用旧值
  await h.service.saveAccount({ address: 'new@qq.com', displayName: '改名' })
  assert.equal(h.store.records.get(ACCOUNT_RECORD_KEY).payload.authCode, 'new-auth-code-2')
  assert.equal(h.store.records.get(ACCOUNT_RECORD_KEY).payload.displayName, '改名')

  const cleared = await h.service.clearAccount()
  assert.equal(cleared.configured, false)
  assert.equal(cleared.source, 'none')
  assert.equal(h.store.records.has(ACCOUNT_RECORD_KEY), false)
  assert.equal(h.state.imaps.at(-1).usable, false)
  await expectEmailError(h.service.listFolders(), 'NOT_CONFIGURED', 400)
})

test('close 关闭 IMAP 与 SMTP 连接且幂等', async () => {
  const h = createHarness()
  seedDraftFolders(h.imap)
  await h.service.listFolders()
  await h.service.send({ to: 'a@example.com', text: 't', saveToSent: false })
  const imap = h.state.imaps[0]
  const smtp = h.state.smtps[0]
  await h.service.close()
  await h.service.close()
  assert.equal(imap.logoutCount, 1)
  assert.equal(smtp.closeCount, 1)
  assert.equal(imap.usable, false)
})

// ---------------------------------------------------------------------------
// task-22：可靠性 / 输入安全清理回归
// ---------------------------------------------------------------------------

test('listFolders：跳过 \\Noselect/\\NonExistent，单个 STATUS 失败不拖垮列表；pickFolderPath 排除不可选', async () => {
  const h = createHarness()
  seedFolders(h.imap)
  h.imap.addFolder('Ghost', { flags: ['\\Noselect'] })
  h.imap.addFolder('Gone', { flags: ['\\NonExistent'] })
  h.imap.listStatusMode = 'omit'
  h.imap.statusThrowFor.add('Archive')
  const folders = await h.service.listFolders()
  assert.equal(folders.some(folder => folder.path === 'Ghost' || folder.path === 'Gone'), false)
  const archive = folders.find(folder => folder.path === 'Archive')
  assert.ok(archive !== undefined)
  assert.equal(archive.total, 0)
  assert.equal(archive.unread, 0)
  assert.equal(
    h.imap.calls.some(call => Array.isArray(call) && call[0] === 'status' && call[1] === 'Ghost'),
    false,
    'Noselect 文件夹不应发 STATUS',
  )
  assert.equal(isSelectableMailbox({ path: 'X', flags: new Set(['\\Noselect']) }), false)
  assert.equal(isSelectableMailbox({ path: 'X', flags: new Set(['\\NonExistent']) }), false)
  assert.equal(isSelectableMailbox({ path: 'X', flags: new Set(['\\HasNoChildren']) }), true)
  const entries = [
    { path: 'Sent (noselect)', flags: ['\\Noselect'], specialUse: '\\Sent' },
    { path: 'Sent Real', flags: [], specialUse: '\\Sent' },
  ]
  assert.equal(pickFolderPath(entries, 'sent'), 'Sent Real')
})

test('主连接 logout 挂起：空闲断开、close、保存/清除账户按超时有界完成并强制 close', async () => {
  // close()
  const h = createHarness({ logoutTimeoutMs: 25 })
  seedFolders(h.imap)
  await h.service.listFolders()
  const first = h.imap
  first.logoutImpl = () => new Promise(() => {})
  const closeStarted = Date.now()
  await h.service.close()
  assert.ok(Date.now() - closeStarted < 500, 'close 不应被挂起的 logout 长时间拖住')
  assert.ok(first.closeCount >= 1)
  assert.equal(first.usable, false)

  // saveAccount / clearAccount
  const h2 = createHarness({ logoutTimeoutMs: 25 })
  seedFolders(h2.imap)
  await h2.service.listFolders()
  const beforeSave = h2.imap
  beforeSave.logoutImpl = () => new Promise(() => {})
  const saveStarted = Date.now()
  await h2.service.saveAccount({ address: 'me@qq.com', authCode: 'new-code', displayName: '我' })
  assert.ok(Date.now() - saveStarted < 500, 'saveAccount 不应被挂起的 logout 拖住')
  assert.ok(beforeSave.closeCount >= 1)
  await h2.service.listFolders()
  const beforeClear = h2.imap
  beforeClear.logoutImpl = () => new Promise(() => {})
  const clearStarted = Date.now()
  await h2.service.clearAccount()
  assert.ok(Date.now() - clearStarted < 500, 'clearAccount 不应被挂起的 logout 拖住')
  assert.ok(beforeClear.closeCount >= 1)

  // 空闲自动断开
  const h3 = createHarness({ idleTimeoutMs: 25, logoutTimeoutMs: 25 })
  seedFolders(h3.imap)
  await h3.service.listFolders()
  const idleImap = h3.imap
  idleImap.logoutImpl = () => new Promise(() => {})
  await delay(120)
  assert.ok(idleImap.closeCount >= 1, '空闲断开应在 logout 超时后强制 close')
  assert.equal(idleImap.usable, false)

  // testConnection 的临时 IMAP 连接收尾同样有界
  const h4 = createHarness({ logoutTimeoutMs: 25 })
  const testImap = h4.imap
  testImap.logoutImpl = () => new Promise(() => {})
  const testStarted = Date.now()
  const result = await h4.service.testConnection()
  assert.equal(result.imap.ok, true)
  assert.ok(Date.now() - testStarted < 500, 'testConnection 不应被挂起的 logout 拖住')
  assert.ok(testImap.closeCount >= 1)
})

test('输入校验先于账户解析与 IMAP 连接：非法字段不建连接且错误码为 INVALID_INPUT', async () => {
  const unconfigured = createHarness({ account: false })
  await expectEmailError(unconfigured.service.saveDraft({ to: 'not-an-address', text: 'x' }), 'INVALID_INPUT', 400)
  await expectEmailError(unconfigured.service.send({ to: 'not-an-address', text: 'x' }), 'INVALID_INPUT', 400)
  await expectEmailError(
    unconfigured.service.send({
      to: 'a@example.com',
      text: 'x',
      attachments: [{ filename: 'a.txt', dataBase64: 'data:text/plain;base64,aGk=' }],
    }),
    'INVALID_INPUT',
    400,
  )
  await expectEmailError(unconfigured.service.prepareReply({ folder: 'INBOX', uid: 1, mode: 'bogus' }), 'INVALID_INPUT', 400)
  await expectEmailError(
    unconfigured.service.prepareReply({ folder: 'INBOX', uid: 1, mode: 'reply', locale: 'fr' }),
    'INVALID_INPUT',
    400,
  )
  assert.equal(unconfigured.state.imaps.length, 0)

  const configured = createHarness()
  seedFolders(configured.imap)
  await expectEmailError(configured.service.saveDraft({ to: 'not-an-address', text: 'x' }), 'INVALID_INPUT', 400)
  await expectEmailError(
    configured.service.send({
      to: 'a@example.com',
      text: 'x',
      attachments: [{ filename: 'a.txt', dataBase64: 'not base64' }],
    }),
    'INVALID_INPUT',
    400,
  )
  await expectEmailError(
    configured.service.prepareReply({ folder: 'INBOX', uid: 1, mode: 'reply', text: 42 }),
    'INVALID_INPUT',
    400,
  )
  assert.equal(configured.state.imaps.length, 0, '非法输入不应建立 IMAP 连接')
})

test('角色缓存：listFolders 刷新缓存；缓存路径缺失时失效并重试新路径（草稿/已发送/垃圾箱）', async () => {
  const h = createHarness()
  seedDraftFolders(h.imap)
  await h.service.saveDraft({ to: 'a@example.com', subject: 's', text: 't' })
  // 草稿箱改名：不先调 listFolders，旧缓存路径失效时应刷新重试。
  h.imap.folders.delete('Drafts')
  h.imap.addFolder('Drafts New', { specialUse: '\\Drafts' })
  const second = await h.service.saveDraft({ to: 'a@example.com', subject: 's2', text: 't2' })
  assert.equal(second.folder, 'Drafts New')

  // listFolders 刷新缓存后，发送不应再 LIST。
  h.imap.folders.delete('Sent Messages')
  h.imap.addFolder('Sent New', { specialUse: '\\Sent' })
  await h.service.listFolders()
  const listCallsAfterRefresh = h.imap.calls.filter(call => Array.isArray(call) && call[0] === 'list').length
  const sent = await h.service.send({ to: 'a@example.com', text: 'hi' })
  assert.equal(sent.savedToSent, true)
  assert.equal(sent.sentFolder, 'Sent New')
  assert.equal(
    h.imap.calls.filter(call => Array.isArray(call) && call[0] === 'list').length,
    listCallsAfterRefresh,
    'listFolders 应已刷新角色缓存，发送无需再次 LIST',
  )

  // 垃圾箱路径缓存失效：迁移失败后刷新一次缓存并重试新垃圾箱路径。
  const trash = createHarness()
  seedUpdateFolders(trash.imap)
  await trash.service.updateMessage({ folder: 'INBOX', uid: 1, action: 'delete' })
  trash.imap.folders.delete('Deleted Messages')
  trash.imap.addFolder('Trash New', { specialUse: '\\Trash' })
  trash.imap.addMessage('INBOX', {
    uid: 2,
    flags: [],
    envelope: envelope({ subject: 'two' }),
    source: Buffer.from(plainMime({ from: 'b@example.com', to: 'me@qq.com', subject: 'two', text: 'two body' }), 'utf8'),
  })
  const moved = await trash.service.updateMessage({ folder: 'INBOX', uid: 2, action: 'delete' })
  assert.equal(moved.movedTo, 'Trash New')
})

test('updateMessage 移动：ImapFlow 式返回 false 时映射 FOLDER_NOT_FOUND；缺 COPYUID 不伪造新 UID', async () => {
  const h = createHarness()
  seedUpdateFolders(h.imap)
  h.imap.moveMissingReturnsFalse = true
  await expectEmailError(
    h.service.updateMessage({ folder: 'INBOX', uid: 3, action: 'move', targetFolder: 'Missing' }),
    'FOLDER_NOT_FOUND',
    400,
  )
  h.imap.omitMoveUid = true
  const moved = await h.service.updateMessage({ folder: 'INBOX', uid: 2, action: 'move', targetFolder: 'Archive' })
  assert.equal(moved.uid, 0)
  assert.equal(moved.movedTo, 'Archive')
  assert.equal(h.imap.messages('Archive').some(message => message.uid === 2), false)
  const deleted = await h.service.updateMessage({ folder: 'INBOX', uid: 1, action: 'delete' })
  assert.equal(deleted.uid, 0)
  assert.equal(deleted.movedTo, 'Deleted Messages')
})

test('草稿替换边界：旧 UID 不存在或未带 \\Draft 不删、错误响应 warning；无 UID/UIDVALIDITY 的 APPEND 回退', async () => {
  const h = createHarness()
  seedDraftFolders(h.imap)
  await h.service.saveDraft({ to: 'a@example.com', subject: 's', text: '1' })
  const missingOld = await h.service.saveDraft({ to: 'a@example.com', subject: 's', text: '2', draftUid: 9999 })
  assert.equal(missingOld.replacedUid, null)
  assert.ok(missingOld.warnings.some(warning => warning.includes('已不存在')))
  assert.equal(h.imap.messages('Drafts').length, 2)

  h.imap.addMessage('Drafts', {
    uid: 5000,
    flags: [],
    envelope: envelope({ subject: 'not a draft' }),
    source: Buffer.from(plainMime({ from: 'a@example.com', to: 'me@qq.com', subject: 'not a draft', text: 'x' }), 'utf8'),
  })
  const notDraft = await h.service.saveDraft({ to: 'a@example.com', subject: 's', text: '3', draftUid: 5000 })
  assert.equal(notDraft.replacedUid, null)
  assert.ok(notDraft.warnings.some(warning => warning.includes('\\Draft')))
  assert.equal(h.imap.messages('Drafts').some(message => message.uid === 5000), true)

  // APPEND 只返回 seq：按 seq 回退解析 UID。
  const bySeq = createHarness()
  seedDraftFolders(bySeq.imap)
  bySeq.imap.omitAppendUid = true
  const savedBySeq = await bySeq.service.saveDraft({ to: 'a@example.com', subject: 's', text: 't' })
  assert.ok(bySeq.imap.messages('Drafts').some(message => message.uid === savedBySeq.uid))

  // APPEND 既无 uid 也无 seq：按草稿箱最新一封回退。
  const byLatest = createHarness()
  seedDraftFolders(byLatest.imap)
  byLatest.imap.omitAppendUidAndSeq = true
  const savedByLatest = await byLatest.service.saveDraft({ to: 'a@example.com', subject: 's', text: 't' })
  assert.ok(byLatest.imap.messages('Drafts').some(message => message.uid === savedByLatest.uid))

  // APPEND 有 uid 但无 uidValidity：仍接受 UID。
  const uidOnly = createHarness()
  seedDraftFolders(uidOnly.imap)
  uidOnly.imap.appendUidOnly = true
  const savedUidOnly = await uidOnly.service.saveDraft({ to: 'a@example.com', subject: 's', text: 't' })
  assert.ok(uidOnly.imap.messages('Drafts').some(message => message.uid === savedUidOnly.uid))

  // APPEND 返回的 UIDVALIDITY 与草稿箱不一致：拒绝并说明新草稿已追加。
  const mismatch = createHarness()
  seedDraftFolders(mismatch.imap)
  mismatch.imap.omitAppendUid = true
  mismatch.imap.appendUidValidity = 8n
  mismatch.imap.mailboxUidValidity = 7n
  await assert.rejects(
    mismatch.service.saveDraft({ to: 'a@example.com', subject: 's', text: 't' }),
    error => error instanceof EmailError && error.code === 'IMAP_ERROR' && /UIDVALIDITY/.test(error.message),
  )
})

test('入站大小上限：readMessage/readAttachment/readDraft 超限时在解析前拒绝；元数据缺失时拉取后复检', async () => {
  const h = createHarness({ maxInboundMessageBytes: 100 })
  seedRichInbox(h.imap)
  await expectEmailError(h.service.readMessage('INBOX', 10), 'IMAP_ERROR', 502)
  await expectEmailError(h.service.readAttachment('INBOX', 10, 0), 'IMAP_ERROR', 502)
  await expectEmailError(h.service.readDraft('INBOX', 10), 'IMAP_ERROR', 502)
  assert.equal(
    h.imap.calls.filter(call => Array.isArray(call) && call[0] === 'fetchOne' && call[2]?.source === true).length,
    0,
    '元数据 size 已超限时不应再拉取整封 source',
  )

  // 服务器未给出可靠 size：拉取后按实际 source 长度拒绝解析。
  const under = createHarness({ maxInboundMessageBytes: 100 })
  under.imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  under.imap.addMessage('INBOX', {
    uid: 1,
    size: 10,
    flags: [],
    envelope: envelope({ subject: 'underreported' }),
    source: Buffer.from(plainMime({ from: 'a@example.com', to: 'me@qq.com', subject: 'big', text: 'x'.repeat(200) }), 'utf8'),
  })
  await expectEmailError(under.service.readMessage('INBOX', 1), 'IMAP_ERROR', 502)
})

test('搜索降级上限：邮件数超限或需扫描正文总字节超限时报错，不把整文件夹拉入内存', async () => {
  const many = createHarness({ searchFallbackMaxMessages: 2 })
  many.imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  for (let uid = 1; uid <= 3; uid += 1) {
    many.imap.addMessage('INBOX', {
      uid,
      flags: [],
      envelope: envelope({ subject: `m${uid}` }),
      source: Buffer.from(plainMime({ from: 'a@example.com', to: 'me@qq.com', subject: `m${uid}`, text: 'body' }), 'utf8'),
    })
  }
  many.imap.searchResult = false
  await assert.rejects(
    many.service.listMessages({ query: 'nothing' }),
    error => error instanceof EmailError && error.code === 'IMAP_ERROR' && /超过上限/.test(error.message),
  )

  const bytes = createHarness({ searchFallbackMaxSourceBytes: 100 })
  bytes.imap.addFolder('INBOX', { specialUse: '\\Inbox' })
  for (let uid = 1; uid <= 2; uid += 1) {
    bytes.imap.addMessage('INBOX', {
      uid,
      flags: [],
      envelope: envelope({ subject: `m${uid}` }),
      source: Buffer.from(plainMime({ from: 'a@example.com', to: 'me@qq.com', subject: `m${uid}`, text: 'x'.repeat(200) }), 'utf8'),
    })
  }
  bytes.imap.searchResult = false
  await assert.rejects(
    bytes.service.listMessages({ query: 'nothing' }),
    error => error instanceof EmailError && error.code === 'IMAP_ERROR' && /总大小超过上限/.test(error.message),
  )
})

test('isConnectionFailure 识别 ImapFlow 的 ETIMEOUT/EConnectionClosed 等错误码并重连', async () => {
  const h = createHarness()
  seedFolders(h.imap)
  await h.service.listFolders()
  const first = h.imap
  first.failFetch = Object.assign(new Error('Socket timeout'), { code: 'ETIMEOUT' })
  await expectEmailError(h.service.listMessages({ folder: 'INBOX' }), 'IMAP_ERROR', 502)
  assert.ok(first.closeCount >= 1)
  await h.service.listFolders()
  assert.equal(h.state.imaps.length, 2)
})
