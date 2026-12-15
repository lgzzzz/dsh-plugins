/**
 * QA 用的内存版 IMAP / SMTP 假服务器：实现 `transport.ts` 里 MailService 依赖的最小接口。
 *
 * 不连任何真实服务器；记录每次调用，方便断言：
 *   - 连接参数固定为 imap.qq.com:993 / smtp.qq.com:465（TLS），user=邮箱地址、pass=授权码；
 *   - 列表路径没有拉正文（fetch 查询不含 source）；搜索降级路径才拉 source；
 *   - 发送的 MIME（raw）与追加到已发送的是同一份；Bcc 只在 SMTP 信封；
 *   - 草稿先 APPEND 新副本再删除旧 UID；删除/追加失败的可注入行为。
 */

import { parseRawMail } from '../../src/host/mime.ts'

/**
 * 建一个假邮件服务器。
 * @param options - `now` 可固定时间；其余行为通过返回对象的 `state` 在测试中调整。
 */
export function createFakeServer(options = {}) {
  const folders = new Map()
  let nextUid = options.startUid ?? 100
  const state = {
    /** 让下一次/所有 IMAP connect 抛错（可含授权码，用于验证脱敏）。 */
    connectError: null,
    /** LIST-STATUS 抛错（非连接错误）→ 走 list() + status() 退路。 */
    listStatusUnsupported: false,
    /** search 抛 BAD（模拟服务器不支持搜索）→ 走本地全量过滤。 */
    searchUnsupported: false,
    /** search 返回 false → 同样走本地降级。 */
    searchReturnsFalse: false,
    /** 指定文件夹的 append 返回 false。 */
    appendShouldFailFor: null,
    /** messageDelete 返回 false。 */
    deleteShouldFail: false,
    /** messageFlagsAdd 返回 false。 */
    flagsAddShouldFail: false,
    /** SMTP verify 抛错。 */
    smtpVerifyError: null,
    /** SMTP verify 返回 false。 */
    smtpVerifyFalse: false,
    /** SMTP sendMail 抛错。 */
    smtpSendError: null,
    /** SMTP sendMail 的返回覆盖。 */
    smtpSendResult: null,
    /** IMAP fetchOne/fetch 抛错（非连接错误）。 */
    fetchError: null,
  }

  const imapCalls = []
  const smtpCalls = []
  const configs = { imap: [], smtp: [] }
  const connections = []
  let smtpClients = 0

  /** 添加一个文件夹。 */
  function addFolder(path, extra = {}) {
    folders.set(path, {
      path,
      name: extra.name ?? path,
      delimiter: extra.delimiter ?? '/',
      specialUse: extra.specialUse,
      flags: extra.flags ?? [],
      messages: new Map(),
    })
    return path
  }

  /** 往文件夹加一封邮件；`message` 除 uid 外按字段补齐。返回分配到的 uid。 */
  function addMessage(folderPath, message = {}) {
    const folder = folders.get(folderPath)
    if (folder === undefined) throw new Error(`fake 文件夹不存在：${folderPath}`)
    const uid = message.uid ?? nextUid++
    if (uid >= nextUid) nextUid = uid + 1
    const source = message.source === undefined ? undefined : Buffer.from(message.source)
    folder.messages.set(uid, {
      uid,
      flags: new Set(message.flags ?? []),
      envelope: message.envelope,
      internalDate: message.internalDate ?? message.envelope?.date ?? new Date('2026-12-15T08:00:00.000Z'),
      size: message.size ?? source?.length ?? 100,
      bodyStructure: message.bodyStructure,
      source,
    })
    return uid
  }

  /** 取某个文件夹的邮件（测试检查 append/delete/move 结果用）。 */
  function messagesOf(folderPath) {
    const folder = folders.get(folderPath)
    return folder ? [...folder.messages.values()].map((message) => ({ ...message, flags: new Set(message.flags) })) : []
  }

  function folderOf(path) {
    return folders.get(path)
  }

  function statusOf(folder) {
    let unseen = 0
    for (const message of folder.messages.values()) {
      if (!message.flags.has('\\Seen')) unseen += 1
    }
    return { messages: folder.messages.size, unseen }
  }

  /** 把 range（uid 或 seq）解析成 uid 列表。 */
  function resolveRange(range, folder, byUid) {
    const uids = [...folder.messages.keys()].sort((a, b) => a - b)
    if (uids.length === 0) return []
    const max = uids.at(-1)
    const maxSeq = uids.length
    const tokens = Array.isArray(range) ? range.map(String) : String(range).split(',')
    const numeric = new Set()
    for (const token of tokens) {
      const text = token.trim()
      if (text === '') continue
      if (text.includes(':')) {
        const [left, right] = text.split(':')
        const parse = (value, maxValue) => (value === '*' ? maxValue : Number(value))
        let a = parse(left, byUid ? max : maxSeq)
        let b = parse(right, byUid ? max : maxSeq)
        if (a > b) [a, b] = [b, a]
        for (let n = a; n <= b; n += 1) numeric.add(n)
      } else {
        numeric.add(text === '*' ? (byUid ? max : maxSeq) : Number(text))
      }
    }
    const out = []
    for (const value of numeric) {
      if (!Number.isInteger(value)) continue
      if (byUid) {
        if (folder.messages.has(value)) out.push(value)
      } else if (value >= 1 && value <= uids.length) {
        out.push(uids[value - 1])
      }
    }
    return [...new Set(out)].sort((a, b) => a - b)
  }

  function project(message, query) {
    const out = { uid: message.uid }
    if (query?.flags) out.flags = new Set(message.flags)
    if (query?.envelope) out.envelope = message.envelope
    if (query?.internalDate) out.internalDate = message.internalDate
    if (query?.size) out.size = message.size
    if (query?.bodyStructure) out.bodyStructure = message.bodyStructure
    if (query?.source) out.source = message.source
    return out
  }

  /** 一个 IMAP 连接：同一份内存数据，生命周期独立。 */
  function createImapClient(config) {
    configs.imap.push({ ...config })
    let currentPath = null
    const client = {
      usable: false,
      mailbox: false,
      closed: false,
      listeners: new Map(),
      on(event, listener) {
        if (!client.listeners.has(event)) client.listeners.set(event, new Set())
        client.listeners.get(event).add(listener)
        return client
      },
      emit(event, ...args) {
        for (const listener of client.listeners.get(event) ?? []) listener(...args)
      },
      async connect() {
        imapCalls.push({ method: 'connect' })
        if (state.connectError !== null) throw state.connectError
        client.usable = true
        return undefined
      },
      async logout() {
        imapCalls.push({ method: 'logout' })
        client.usable = false
        return undefined
      },
      close() {
        imapCalls.push({ method: 'close' })
        client.usable = false
        client.closed = true
      },
      async list(listOptions) {
        imapCalls.push({ method: 'list', withStatus: Boolean(listOptions?.statusQuery) })
        if (listOptions?.statusQuery && state.listStatusUnsupported) {
          const error = new Error('LIST-STATUS not supported')
          error.responseStatus = 'NO'
          throw error
        }
        return [...folders.values()].map((folder) => ({
          path: folder.path,
          name: folder.name,
          delimiter: folder.delimiter,
          ...(folder.specialUse === undefined ? {} : { specialUse: folder.specialUse }),
          flags: new Set(folder.flags),
          ...(listOptions?.statusQuery ? { status: statusOf(folder) } : {}),
        }))
      },
      async status(path, query) {
        imapCalls.push({ method: 'status', path })
        const folder = folders.get(path)
        if (folder === undefined) return false
        const counts = statusOf(folder)
        return { ...(query?.messages === false ? {} : { messages: counts.messages }), ...(query?.unseen === false ? {} : { unseen: counts.unseen }) }
      },
      async getMailboxLock(path) {
        imapCalls.push({ method: 'getMailboxLock', path })
        const folder = folders.get(path)
        if (folder === undefined) {
          const error = new Error(`Mailbox does not exist: ${path}`)
          error.mailboxMissing = true
          throw error
        }
        currentPath = path
        client.mailbox = { exists: folder.messages.size }
        return {
          release() {
            currentPath = null
            client.mailbox = false
          },
        }
      },
      async fetchOne(seqOrUid, query, fetchOptions) {
        imapCalls.push({ method: 'fetchOne', target: String(seqOrUid), query: { ...query }, uid: Boolean(fetchOptions?.uid), folder: currentPath })
        if (state.fetchError !== null) throw state.fetchError
        if (currentPath === null) throw new Error('No mailbox selected')
        const folder = folders.get(currentPath)
        const uids = [...folder.messages.keys()].sort((a, b) => a - b)
        const uid = fetchOptions?.uid
          ? Number(seqOrUid)
          : uids[Number(seqOrUid) - 1]
        const message = folder.messages.get(uid)
        return message === undefined ? false : project(message, query)
      },
      fetch(range, query, fetchOptions) {
        imapCalls.push({ method: 'fetch', range: String(range), query: { ...query }, uid: Boolean(fetchOptions?.uid), folder: currentPath })
        const folder = currentPath === null ? undefined : folders.get(currentPath)
        const byUid = Boolean(fetchOptions?.uid)
        const selected = folder === undefined ? [] : resolveRange(range, folder, byUid).map((uid) => folder.messages.get(uid))
        async function* iterate() {
          if (state.fetchError !== null) throw state.fetchError
          if (folder === undefined) throw new Error('No mailbox selected')
          for (const message of selected) {
            if (message !== undefined) yield project(message, query)
          }
        }
        return iterate()
      },
      async search(query, searchOptions) {
        imapCalls.push({ method: 'search', query: JSON.parse(JSON.stringify(query)), uid: Boolean(searchOptions?.uid), folder: currentPath })
        if (state.searchUnsupported) {
          const error = new Error('SEARCH not supported')
          error.responseStatus = 'BAD'
          throw error
        }
        if (state.searchReturnsFalse) return false
        if (currentPath === null) throw new Error('No mailbox selected')
        const folder = folders.get(currentPath)
        const uids = [...folder.messages.keys()].sort((a, b) => a - b)
        const matched = []
        for (const uid of uids) {
          const message = folder.messages.get(uid)
          if (query?.seen === false && message.flags.has('\\Seen')) continue
          const clauses = Array.isArray(query?.or) ? query.or : []
          if (clauses.length > 0) {
            let hit = false
            for (const clause of clauses) {
              if (typeof clause.subject === 'string'
                && (message.envelope?.subject ?? '').toLowerCase().includes(clause.subject.toLowerCase())) hit = true
              if (typeof clause.from === 'string') {
                const needle = clause.from.toLowerCase()
                const from = message.envelope?.from ?? []
                if (from.some((item) => `${item.name ?? ''} ${item.address ?? ''}`.toLowerCase().includes(needle))) hit = true
              }
              if (typeof clause.body === 'string' && message.source !== undefined) {
                try {
                  const parsed = await parseRawMail(message.source)
                  if (parsed.text.toLowerCase().includes(clause.body.toLowerCase())) hit = true
                } catch {
                  // 解析失败视为不匹配。
                }
              }
            }
            if (!hit) continue
          }
          matched.push(uid)
        }
        if (searchOptions?.uid) return matched
        return matched.map((uid) => uids.indexOf(uid) + 1)
      },
      async append(path, content, flags, idate) {
        imapCalls.push({ method: 'append', path, flags: [...(flags ?? [])], size: content.length })
        if (state.appendShouldFailFor === path) return false
        const folder = folders.get(path)
        if (folder === undefined) return false
        const uid = nextUid++
        folder.messages.set(uid, {
          uid,
          flags: new Set(flags ?? []),
          envelope: undefined,
          internalDate: idate ?? new Date(),
          size: content.length,
          bodyStructure: undefined,
          source: Buffer.from(content),
        })
        return { uid }
      },
      async messageFlagsAdd(range, flags, storeOptions) {
        imapCalls.push({ method: 'messageFlagsAdd', range: String(range), flags: [...flags], uid: Boolean(storeOptions?.uid) })
        if (state.flagsAddShouldFail) return false
        if (currentPath === null) return false
        const folder = folders.get(currentPath)
        for (const uid of resolveRange(range, folder, Boolean(storeOptions?.uid))) {
          const message = folder.messages.get(uid)
          for (const flag of flags) message.flags.add(flag)
        }
        return true
      },
      async messageFlagsRemove(range, flags, storeOptions) {
        imapCalls.push({ method: 'messageFlagsRemove', range: String(range), flags: [...flags], uid: Boolean(storeOptions?.uid) })
        if (currentPath === null) return false
        const folder = folders.get(currentPath)
        for (const uid of resolveRange(range, folder, Boolean(storeOptions?.uid))) {
          const message = folder.messages.get(uid)
          for (const flag of flags) message.flags.delete(flag)
        }
        return true
      },
      async messageDelete(range, storeOptions) {
        imapCalls.push({ method: 'messageDelete', range: String(range), uid: Boolean(storeOptions?.uid) })
        if (state.deleteShouldFail) return false
        if (currentPath === null) return false
        const folder = folders.get(currentPath)
        const removed = resolveRange(range, folder, Boolean(storeOptions?.uid))
        for (const uid of removed) folder.messages.delete(uid)
        return removed.length > 0
      },
      async messageMove(range, destination, storeOptions) {
        imapCalls.push({ method: 'messageMove', range: String(range), destination, uid: Boolean(storeOptions?.uid) })
        const source = currentPath === null ? undefined : folders.get(currentPath)
        const target = folders.get(destination)
        if (source === undefined) return false
        if (target === undefined) {
          const error = new Error(`NONEXISTENT mailbox: ${destination}`)
          error.mailboxMissing = true
          throw error
        }
        const uidMap = new Map()
        for (const uid of resolveRange(range, source, Boolean(storeOptions?.uid))) {
          const message = source.messages.get(uid)
          source.messages.delete(uid)
          const newUid = nextUid++
          target.messages.set(newUid, { ...message, uid: newUid })
          uidMap.set(uid, newUid)
        }
        return { uidMap }
      },
    }
    connections.push(client)
    return client
  }

  const smtp = {
    async sendMail(message) {
      smtpCalls.push({ method: 'sendMail', envelope: message.envelope, raw: Buffer.from(message.raw) })
      if (state.smtpSendError !== null) throw state.smtpSendError
      return state.smtpSendResult ?? { accepted: message.envelope.to, rejected: [], response: '250 OK' }
    },
    async verify() {
      smtpCalls.push({ method: 'verify' })
      if (state.smtpVerifyError !== null) throw state.smtpVerifyError
      if (state.smtpVerifyFalse) return false
      return true
    },
    close() {
      smtpCalls.push({ method: 'close' })
    },
  }

  function createSmtpClient(config) {
    configs.smtp.push({ ...config })
    smtpClients += 1
    return {
      sendMail: smtp.sendMail,
      verify: smtp.verify,
      close: smtp.close,
    }
  }

  return {
    state,
    folders,
    imapCalls,
    smtpCalls,
    configs,
    connections,
    addFolder,
    addMessage,
    messagesOf,
    folderOf,
    statusOf,
    createImapFactory: () => (config) => createImapClient(config),
    createSmtpFactory: () => (config) => createSmtpClient(config),
    get smtpClientCount() {
      return smtpClients
    },
  }
}

/** 内存凭据服务（与 plugin-apply 测试同形）。 */
export function createMemoryCredentials(initial) {
  const records = new Map(Object.entries(initial ?? {}))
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
